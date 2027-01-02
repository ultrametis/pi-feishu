import fs from "node:fs";
import path from "node:path";
import { ConfigStore, configFilePath, resolveHomeDir, type PiFeishuConfig } from "../config.js";
import { createRuntime, type PiFeishuRuntime } from "../runtime.js";
import type { PiProcessFactory } from "../pi/types.js";
import { createLogger, type Logger } from "../util/logger.js";
import { errorMessage } from "../util/text.js";
import {
  GatewayAlreadyRunningError,
  GatewayLock,
  gatewayLockPath,
  isProcessAlive,
  readGatewayLock,
  type GatewayLockInfo,
} from "./gateway-lock.js";
import type { FeishuTransport } from "./transport.js";

export type HostStatus = "idle" | "starting" | "running" | "stopped" | "blocked" | "unconfigured" | "error";

export interface HostSnapshot {
  status: HostStatus;
  homeDir: string;
  configFile: string;
  logFile: string;
  botName?: string;
  error?: string;
  holder?: GatewayLockInfo;
}

export type HostStartResult =
  | { ok: true; alreadyRunning: boolean; botName?: string }
  | { ok: false; reason: "unconfigured" | "blocked" | "error"; message: string; holder?: GatewayLockInfo };

export interface PiFeishuHostOptions {
  homeDir?: string;
  /** Shown in the lock file, e.g. "cli" or "pi". */
  source?: string;
  logger?: Logger;
  /** Test hooks / dependency injection. */
  transport?: FeishuTransport;
  processFactory?: PiProcessFactory;
  isProcessAlive?: (pid: number) => boolean;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function createGatewayFileLogger(logFile: string): Logger {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
      try {
        fs.renameSync(logFile, `${logFile}.1`);
      } catch {
        // A previous process may still hold the file on Windows; keep appending instead.
      }
    }
  } catch {
    // Logging must never prevent the gateway from starting.
  }
  return createLogger({
    level: "info",
    write: (line) => {
      try {
        fs.appendFileSync(logFile, `${line}\n`, "utf8");
      } catch {
        // best effort
      }
    },
  });
}

/**
 * Owns one gateway lifetime for a data directory: load config, take the single-instance lock,
 * start the runtime, and release everything on stop. Used by the in-Pi extension; the CLI can
 * use the same lifecycle so both installations share the lock.
 */
export class PiFeishuHost {
  readonly homeDir: string;
  readonly configFile: string;
  readonly logFile: string;

  private runtimeValue: PiFeishuRuntime | null = null;
  private lockValue: GatewayLock | null = null;
  private configValue: PiFeishuConfig | null = null;
  private loggerValue: Logger | null = null;
  private statusValue: HostStatus = "idle";
  private errorValue: string | undefined;
  private holderValue: GatewayLockInfo | undefined;
  private starting: Promise<HostStartResult> | null = null;

  constructor(private readonly options: PiFeishuHostOptions = {}) {
    this.homeDir = options.homeDir ?? resolveHomeDir();
    this.configFile = configFilePath(this.homeDir);
    this.logFile = path.join(this.homeDir, "gateway.log");
  }

  get runtime(): PiFeishuRuntime | null {
    return this.runtimeValue;
  }

  get config(): PiFeishuConfig | null {
    return this.configValue;
  }

  get isRunning(): boolean {
    return Boolean(this.runtimeValue);
  }

  get botName(): string | undefined {
    return this.runtimeValue?.transport.botName ?? this.configValue?.botName;
  }

  private alive(pid: number): boolean {
    return (this.options.isProcessAlive ?? isProcessAlive)(pid);
  }

  snapshot(): HostSnapshot {
    let status = this.statusValue;
    let holder = this.holderValue;
    let error = this.errorValue;

    if (status === "idle" || status === "stopped") {
      holder = undefined;
      error = undefined;
      if (!fs.existsSync(this.configFile)) {
        status = "unconfigured";
      } else {
        const existing = readGatewayLock(gatewayLockPath(this.homeDir));
        if (existing && this.alive(existing.pid)) {
          status = "blocked";
          holder = existing;
        }
      }
    }

    const botName = this.botName;
    return {
      status,
      homeDir: this.homeDir,
      configFile: this.configFile,
      logFile: this.logFile,
      ...(botName ? { botName } : {}),
      ...(error ? { error } : {}),
      ...(holder ? { holder } : {}),
    };
  }

  start(): Promise<HostStartResult> {
    if (this.starting) return this.starting;
    if (this.runtimeValue) {
      const botName = this.botName;
      return Promise.resolve({ ok: true, alreadyRunning: true, ...(botName ? { botName } : {}) });
    }
    const task = this.doStart();
    this.starting = task;
    void task.then(
      () => {
        if (this.starting === task) this.starting = null;
      },
      () => {
        if (this.starting === task) this.starting = null;
      },
    );
    return task;
  }

  private async doStart(): Promise<HostStartResult> {
    this.errorValue = undefined;
    this.holderValue = undefined;

    if (!fs.existsSync(this.configFile)) {
      this.statusValue = "unconfigured";
      return {
        ok: false,
        reason: "unconfigured",
        message: `尚未配置飞书机器人：未找到 ${this.configFile}。请先运行 /feishu setup 或 \`pi-feishu setup\`。`,
      };
    }

    this.statusValue = "starting";

    let configStore: ConfigStore;
    try {
      configStore = ConfigStore.load(this.configFile);
    } catch (error) {
      const message = errorMessage(error);
      this.statusValue = "error";
      this.errorValue = message;
      return { ok: false, reason: "error", message };
    }

    let lock: GatewayLock;
    try {
      lock = GatewayLock.acquire({
        homeDir: this.homeDir,
        ...(this.options.source ? { source: this.options.source } : {}),
        ...(this.options.isProcessAlive ? { isProcessAlive: this.options.isProcessAlive } : {}),
      });
    } catch (error) {
      if (error instanceof GatewayAlreadyRunningError) {
        this.holderValue = error.holder;
        this.statusValue = "blocked";
        return {
          ok: false,
          reason: "blocked",
          message: `飞书机器人已在另一个实例中运行（PID ${error.holder.pid}${error.holder.source ? `，${error.holder.source}` : ""}）。如需接管，请先停止该实例。`,
          holder: error.holder,
        };
      }
      const message = errorMessage(error);
      this.statusValue = "error";
      this.errorValue = message;
      return { ok: false, reason: "error", message };
    }

    let runtime: PiFeishuRuntime | null = null;
    try {
      const logger = this.options.logger ?? createGatewayFileLogger(this.logFile);
      this.loggerValue = logger;
      runtime = createRuntime(configStore, {
        logger,
        ...(this.options.transport ? { transport: this.options.transport } : {}),
        ...(this.options.processFactory ? { processFactory: this.options.processFactory } : {}),
      });
      await runtime.gateway.start();
      this.runtimeValue = runtime;
      this.lockValue = lock;
      this.configValue = configStore.data;
      this.statusValue = "running";
      this.holderValue = undefined;
      this.errorValue = undefined;
      const botName = runtime.transport.botName ?? configStore.data.botName;
      logger.info(`飞书机器人已上线：${botName ?? "(未命名)"}（${this.options.source ?? "unknown"}，PID ${process.pid}）`);
      return { ok: true, alreadyRunning: false, ...(botName ? { botName } : {}) };
    } catch (error) {
      const message = errorMessage(error);
      this.runtimeValue = null;
      this.lockValue = null;
      this.configValue = null;
      if (runtime) {
        try {
          await runtime.gateway.stop();
        } catch {
          // ignore cleanup errors
        }
      }
      lock.release();
      this.statusValue = "error";
      this.errorValue = message;
      return { ok: false, reason: "error", message };
    }
  }

  async stop(): Promise<void> {
    if (this.starting) {
      try {
        await this.starting;
      } catch {
        // ignore start failure
      }
    }
    const runtime = this.runtimeValue;
    const lock = this.lockValue;
    const logger = this.loggerValue;
    this.runtimeValue = null;
    this.lockValue = null;
    this.configValue = null;
    this.loggerValue = null;

    if (runtime) {
      try {
        await runtime.gateway.stop();
        logger?.info("飞书机器人已停止。");
      } catch (error) {
        logger?.warn(`停止飞书机器人时出错：${errorMessage(error)}`);
      }
    }
    lock?.release();
    if (this.statusValue === "running" || this.statusValue === "starting" || this.statusValue === "blocked" || this.statusValue === "error") {
      this.statusValue = "stopped";
      this.holderValue = undefined;
      this.errorValue = undefined;
    }
  }
}
