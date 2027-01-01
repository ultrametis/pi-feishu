import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import spawn from "cross-spawn";
import {
  PiRpcError,
  type ExtensionUiRequest,
  type PiAgentProcess,
  type PiProcessExit,
  type PiProcessOptions,
  type RpcCommandBody,
  type RpcResponse,
} from "./types.js";

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_STDERR_CHARS = 4000;

interface PendingRequest {
  command: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * cross-spawn on Windows launches through cmd.exe, so a missing executable first emits
 * "spawn" and only later an ENOENT error. Preflight with where.exe / fs so startup failures
 * are deterministic and immediate.
 */
function windowsPreflightError(command: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const hasSeparator = /[\\/]/.test(command) || /^[A-Za-z]:/.test(command);
  if (hasSeparator) {
    const base = path.resolve(cwd, command);
    const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    let exists = false;
    try {
      if (fs.existsSync(base) && fs.statSync(base).isFile()) exists = true;
    } catch {
      exists = false;
    }
    if (!exists) {
      exists = extensions.some((ext) => {
        const lower = `${base}${ext.toLowerCase()}`;
        const upper = `${base}${ext}`;
        try {
          return (fs.existsSync(lower) && fs.statSync(lower).isFile()) || (fs.existsSync(upper) && fs.statSync(upper).isFile());
        } catch {
          return false;
        }
      });
    }
    return exists ? undefined : `找不到可执行文件：${base}`;
  }
  const result = spawnSync("where", [command], { encoding: "utf8", windowsHide: true, timeout: 5000, env });
  if (result.status === 0) return undefined;
  return `在 PATH 中找不到命令：${command}`;
}

/**
 * Spawns `pi --mode rpc` and speaks strict JSONL over stdin/stdout.
 * Mirrors the framing rules documented in Pi's RPC docs: split only on LF,
 * never use readline (which also splits on U+2028/U+2029).
 */
export class PiRpcProcess implements PiAgentProcess {
  private child: ChildProcess | null = null;
  private decoder = new StringDecoder("utf8");
  private lineBuffer = "";
  private pending = new Map<string, PendingRequest>();
  private eventHandlers = new Set<(event: Record<string, unknown>) => void>();
  private exitHandlers = new Set<(info: PiProcessExit) => void>();
  private uiHandlers = new Set<(request: ExtensionUiRequest) => void>();
  private requestSeq = 0;
  private stderrTail = "";
  private exited = true;
  private expectedExit = false;
  private exitInfo: PiProcessExit | null = null;

  constructor(private readonly options: PiProcessOptions) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  isAlive(): boolean {
    return this.child !== null && !this.exited;
  }

  async start(): Promise<void> {
    if (this.child) throw new PiRpcError("Pi 进程已经启动");
    this.exited = false;
    this.expectedExit = false;
    this.exitInfo = null;
    this.decoder = new StringDecoder("utf8");
    this.lineBuffer = "";

    const fullEnv = { ...process.env, ...this.options.env };
    if (process.platform === "win32") {
      const problem = windowsPreflightError(this.options.command, this.options.cwd, fullEnv);
      if (problem) {
        this.exited = true;
        this.exitInfo = { code: null, signal: null, error: new Error(problem), expected: false };
        throw new PiRpcError(
          `无法启动 Pi（${this.options.command}）：${problem}。请确认已安装 pi 并在 PATH 中，或在配置中设置 piCommand。`,
        );
      }
    }

    let child: ChildProcess;
    try {
      child = spawn(this.options.command, this.options.args, {
        cwd: this.options.cwd,
        env: fullEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.exited = true;
      this.exitInfo = { code: null, signal: null, error: error instanceof Error ? error : new Error(String(error)), expected: false };
      throw new PiRpcError(`无法启动 Pi（${this.options.command}）：${this.exitInfo.error?.message ?? String(error)}`);
    }
    this.child = child;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.onStdoutChunk(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = `${this.stderrTail}${text}`.slice(-MAX_STDERR_CHARS);
      this.options.logger?.debug(`[pi:${child.pid ?? "?"}] ${text.trimEnd()}`);
    });
    child.stdin?.on("error", (error) => {
      // EPIPE during shutdown is expected; surface anything else through pending requests.
      if (!this.expectedExit) this.options.logger?.debug(`Pi stdin error: ${error.message}`);
    });
    child.on("error", (error) => {
      this.finishProcess(null, null, error);
    });
    child.on("exit", (code, signal) => {
      this.finishProcess(code, signal);
    });

    // A spawn failure (e.g. ENOENT) arrives asynchronously. cross-spawn on Windows can even emit
    // "spawn" first and "error" on the next tick, so yield briefly before declaring the process ready.
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let spawnTimer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        child.off("spawn", onSpawn);
        child.off("error", onError);
      };
      const onSpawn = () => {
        if (settled) return;
        spawnTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.exitInfo?.error || this.exited) {
            const detail = this.exitInfo?.error?.message ?? this.stderrTail.trim() ?? "";
            reject(new PiRpcError(`无法启动 Pi（${this.options.command}）：${detail || "进程在启动阶段退出"}。请确认已安装 pi 并在 PATH 中，或在配置中设置 piCommand。`));
            return;
          }
          resolve();
        }, 15);
      };
      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        if (spawnTimer) clearTimeout(spawnTimer);
        cleanup();
        reject(new PiRpcError(`无法启动 Pi（${this.options.command}）：${error.message}。请确认已安装 pi 并在 PATH 中，或在配置中设置 piCommand。`));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || this.exited || this.exitInfo) {
      this.child = null;
      return;
    }
    this.expectedExit = true;
    const grace = this.options.stopGraceMs ?? 1800;
    const waitForExit = (ms: number) =>
      new Promise<boolean>((resolve) => {
        if (this.exited) return resolve(true);
        let done = false;
        const timer = setTimeout(() => {
          if (!done) {
            done = true;
            cleanup();
            resolve(false);
          }
        }, ms);
        const handler = () => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            cleanup();
            resolve(true);
          }
        };
        const cleanup = () => this.exitHandlers.delete(handler);
        this.exitHandlers.add(handler);
      });

    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (await waitForExit(grace)) {
      this.child = null;
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (await waitForExit(1000)) {
      this.child = null;
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    await waitForExit(500);
    this.child = null;
  }

  onEvent(handler: (event: Record<string, unknown>) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onExit(handler: (info: PiProcessExit) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  onExtensionUiRequest(handler: (request: ExtensionUiRequest) => void): () => void {
    this.uiHandlers.add(handler);
    return () => this.uiHandlers.delete(handler);
  }

  request<T = unknown>(command: RpcCommandBody, timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.isAlive()) {
      return Promise.reject(new PiRpcError(`Pi 进程未运行，无法执行 ${command.type}`, command.type, "not_running"));
    }
    const id = `req-${++this.requestSeq}`;
    const payload = { id, ...command };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PiRpcError(`Pi 命令超时（${command.type}，${timeoutMs}ms）`, command.type, "timeout"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        command: command.type,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.writeRecord(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private writeRecord(record: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !this.isAlive()) {
      throw new PiRpcError("Pi 进程的标准输入不可用", typeof record.type === "string" ? record.type : undefined, "stdin_closed");
    }
    const ok = stdin.write(`${JSON.stringify(record)}\n`);
    if (!ok) {
      // Honor backpressure: resume once the kernel buffer drains. Nothing else to do here.
      stdin.once("drain", () => undefined);
    }
  }

  private onStdoutChunk(chunk: string): void {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      let line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.options.logger?.warn(`忽略无法解析的 Pi 输出：${line.slice(0, 200)}`);
      return;
    }
    if (!record || typeof record !== "object") return;

    if (record.type === "response") {
      this.handleResponse(record as unknown as RpcResponse);
      return;
    }
    if (record.type === "extension_ui_request") {
      const request = record as unknown as ExtensionUiRequest;
      for (const handler of this.uiHandlers) {
        try {
          handler(request);
        } catch (error) {
          this.options.logger?.warn("处理 extension_ui_request 时出错", error);
        }
      }
      // Dialogs block the agent until answered. The gateway has no generic dialog UI,
      // so cancel them safely (deny) rather than hanging the run forever.
      if (typeof request.id === "string" && DIALOG_METHODS.has(request.method)) {
        try {
          this.writeRecord({ type: "extension_ui_response", id: request.id, cancelled: true });
        } catch {
          // ignore
        }
      }
      return;
    }
    for (const handler of this.eventHandlers) {
      try {
        handler(record);
      } catch (error) {
        this.options.logger?.warn("处理 Pi 事件时出错", error);
      }
    }
  }

  private handleResponse(response: RpcResponse): void {
    const pending = response.id ? this.pending.get(response.id) : undefined;
    if (!pending) {
      if (!response.success) {
        this.options.logger?.warn(`Pi 返回错误响应：${response.error ?? "未知错误"}`);
      }
      return;
    }
    this.pending.delete(response.id as string);
    clearTimeout(pending.timer);
    if (response.success) {
      pending.resolve(response.data);
    } else {
      pending.reject(new PiRpcError(response.error ?? `Pi 命令失败：${pending.command}`, pending.command));
    }
  }

  private finishProcess(code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.exited && this.exitInfo) return;
    this.exited = true;
    const expected = this.expectedExit;
    const info: PiProcessExit = { code, signal, error, expected };
    this.exitInfo = info;

    const stderr = this.stderrTail.trim();
    const reason = error
      ? `Pi 进程启动/运行失败：${error.message}`
      : `Pi 进程已退出（code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}）${stderr ? `\n${stderr.slice(-800)}` : ""}`;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new PiRpcError(reason, pending.command, "process_exit"));
      this.pending.delete(id);
    }
    for (const handler of [...this.exitHandlers]) {
      try {
        handler(info);
      } catch (cleanupError) {
        this.options.logger?.warn("处理 Pi 退出事件时出错", cleanupError);
      }
    }
  }
}

export const spawnPiProcess: (options: PiProcessOptions) => PiAgentProcess = (options) => new PiRpcProcess(options);
