import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GatewayAlreadyRunningError,
  GatewayLock,
  gatewayLockPath,
  isProcessAlive,
  readGatewayLock,
} from "../src/feishu/gateway-lock.js";

const dirs: string[] = [];

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GatewayLock", () => {
  it("acquires, writes lock metadata and releases only its own lock", () => {
    const home = makeHome();
    const lock = GatewayLock.acquire({ homeDir: home, source: "test" });
    const file = gatewayLockPath(home);
    const info = readGatewayLock(file);
    expect(lock.held).toBe(true);
    expect(info).toMatchObject({ pid: process.pid, source: "test" });
    expect(info?.token).toBeTruthy();

    lock.release();
    expect(lock.held).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("blocks a second instance while the holder PID is alive", () => {
    const home = makeHome();
    const first = GatewayLock.acquire({ homeDir: home, source: "cli" });
    let caught: unknown;
    try {
      GatewayLock.acquire({ homeDir: home, source: "pi" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GatewayAlreadyRunningError);
    expect((caught as GatewayAlreadyRunningError).holder).toMatchObject({ pid: process.pid, source: "cli" });
    first.release();
  });

  it("reclaims a stale lock left by a dead process", () => {
    const home = makeHome();
    const file = gatewayLockPath(home);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: 424242, token: "stale-token", startedAt: "2020-01-01T00:00:00.000Z", source: "cli" }),
    );
    const lock = GatewayLock.acquire({ homeDir: home, source: "pi", isProcessAlive: (pid) => pid === process.pid });
    expect(readGatewayLock(file)).toMatchObject({ pid: process.pid, source: "pi" });
    expect(readGatewayLock(file)?.token).not.toBe("stale-token");
    lock.release();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("reclaims a corrupt lock file", () => {
    const home = makeHome();
    const file = gatewayLockPath(home);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, "{not json");
    const lock = GatewayLock.acquire({ homeDir: home, source: "test" });
    expect(readGatewayLock(file)?.pid).toBe(process.pid);
    lock.release();
  });

  it("does not remove a lock that was replaced by another owner", () => {
    const home = makeHome();
    const lock = GatewayLock.acquire({ homeDir: home, source: "test" });
    const file = gatewayLockPath(home);
    fs.writeFileSync(file, JSON.stringify({ pid: 123456, token: "someone-else", startedAt: "", source: "other" }));
    lock.release();
    expect(readGatewayLock(file)?.token).toBe("someone-else");
  });

  it("detects live processes", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
  });
});
