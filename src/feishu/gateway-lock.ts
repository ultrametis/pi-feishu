import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveHomeDir } from "../config.js";

export interface GatewayLockInfo {
  pid: number;
  token: string;
  startedAt: string;
  source?: string;
}

export interface GatewayLockOptions {
  homeDir?: string;
  source?: string;
  now?: () => Date;
  isProcessAlive?: (pid: number) => boolean;
  lockPath?: string;
}

export function gatewayLockPath(homeDir = resolveHomeDir()): string {
  return path.join(homeDir, "gateway.lock");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readGatewayLock(file: string): GatewayLockInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<GatewayLockInfo>;
    if (!parsed || typeof parsed.pid !== "number" || typeof parsed.token !== "string" || parsed.token.length === 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      token: parsed.token,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      ...(typeof parsed.source === "string" && parsed.source ? { source: parsed.source } : {}),
    };
  } catch {
    return null;
  }
}

export class GatewayAlreadyRunningError extends Error {
  constructor(readonly holder: GatewayLockInfo) {
    super(`已有 pi-feishu 实例正在运行（PID ${holder.pid}${holder.source ? `，${holder.source}` : ""}）`);
    this.name = "GatewayAlreadyRunningError";
  }
}

/**
 * Cross-process single-instance lock. The gateway binds one Feishu long connection per data
 * directory, so both the standalone CLI and the in-Pi extension must agree on a single owner.
 * A lock whose PID no longer exists (crash, kill -9, ...) is reclaimed automatically.
 */
export class GatewayLock {
  private acquired = false;

  private constructor(
    readonly file: string,
    readonly info: GatewayLockInfo,
  ) {}

  static acquire(options: GatewayLockOptions = {}): GatewayLock {
    const homeDir = options.homeDir ?? resolveHomeDir();
    const file = options.lockPath ?? gatewayLockPath(homeDir);
    const alive = options.isProcessAlive ?? isProcessAlive;
    const now = options.now ?? (() => new Date());
    const info: GatewayLockInfo = {
      pid: process.pid,
      token: randomUUID(),
      startedAt: now().toISOString(),
      ...(options.source ? { source: options.source } : {}),
    };

    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch (error) {
      throw new Error(`无法创建数据目录：${path.dirname(file)}（${(error as Error).message}）`);
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const fd = fs.openSync(file, "wx", 0o600);
        try {
          fs.writeFileSync(fd, `${JSON.stringify(info)}\n`, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        const lock = new GatewayLock(file, info);
        lock.acquired = true;
        return lock;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = readGatewayLock(file);
        if (existing && alive(existing.pid)) {
          throw new GatewayAlreadyRunningError(existing);
        }
        // Stale or corrupt lock from a dead/older process: remove it and retry the exclusive create.
        try {
          fs.unlinkSync(file);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
        }
      }
    }
    throw new Error(`无法获取网关锁文件：${file}`);
  }

  get held(): boolean {
    return this.acquired;
  }

  release(): void {
    if (!this.acquired) return;
    this.acquired = false;
    try {
      const current = readGatewayLock(this.file);
      if (current && current.token === this.info.token) {
        fs.unlinkSync(this.file);
      }
    } catch {
      // Best effort: a leftover lock is reclaimed once this PID is gone.
    }
  }
}
