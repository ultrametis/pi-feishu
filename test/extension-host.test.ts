import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeConfig, writeConfigFile } from "../src/config.js";
import { PiFeishuHost } from "../src/feishu/extension-host.js";
import { GatewayLock, gatewayLockPath, readGatewayLock } from "../src/feishu/gateway-lock.js";
import { silentLogger } from "../src/util/logger.js";
import { FakeTransport } from "./helpers/fake-transport.js";

const dirs: string[] = [];

function makeHome(withConfig: boolean): { home: string; project: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-host-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  if (withConfig) {
    const now = "2027-01-02T00:00:00.000Z";
    const config = normalizeConfig(
      {
        version: 1,
        appId: "cli_host_test",
        appSecret: "secret",
        botName: "Host Bot",
        defaultCwd: project,
        createdAt: now,
        updatedAt: now,
      },
      { now },
    );
    writeConfigFile(path.join(home, "config.json"), config);
  }
  return { home, project };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class FailingTransport extends FakeTransport {
  override async connect(): Promise<void> {
    throw new Error("模拟飞书连接失败");
  }
}

describe("PiFeishuHost", () => {
  it("reports unconfigured when config.json is missing", async () => {
    const { home } = makeHome(false);
    const host = new PiFeishuHost({ homeDir: home, source: "test", logger: silentLogger });
    expect(host.snapshot().status).toBe("unconfigured");
    const result = await host.start();
    expect(result).toMatchObject({ ok: false, reason: "unconfigured" });
    expect(host.isRunning).toBe(false);
    expect(fs.existsSync(gatewayLockPath(home))).toBe(false);
  });

  it("starts with the gateway lock held and releases everything on stop", async () => {
    const { home } = makeHome(true);
    const transport = new FakeTransport({ botName: "Host Bot" });
    const host = new PiFeishuHost({ homeDir: home, source: "test", transport, logger: silentLogger });
    expect(host.snapshot().status).toBe("idle");

    const result = await host.start();
    expect(result).toEqual({ ok: true, alreadyRunning: false, botName: "Host Bot" });
    expect(transport.connected).toBe(true);
    expect(host.isRunning).toBe(true);
    expect(host.snapshot().status).toBe("running");
    expect(readGatewayLock(gatewayLockPath(home))).toMatchObject({ pid: process.pid, source: "test" });

    const again = await host.start();
    expect(again).toEqual({ ok: true, alreadyRunning: true, botName: "Host Bot" });

    await host.stop();
    expect(transport.connected).toBe(false);
    expect(host.isRunning).toBe(false);
    expect(host.snapshot().status).toBe("stopped");
    expect(fs.existsSync(gatewayLockPath(home))).toBe(false);
  });

  it("refuses to start in a second host while the first one holds the lock", async () => {
    const { home } = makeHome(true);
    const first = new PiFeishuHost({
      homeDir: home,
      source: "cli",
      transport: new FakeTransport({ botName: "First" }),
      logger: silentLogger,
    });
    const second = new PiFeishuHost({
      homeDir: home,
      source: "pi",
      transport: new FakeTransport({ botName: "Second" }),
      logger: silentLogger,
    });
    expect((await first.start()).ok).toBe(true);

    expect(second.snapshot().status).toBe("blocked");
    const blocked = await second.start();
    expect(blocked).toMatchObject({ ok: false, reason: "blocked" });
    expect(blocked.ok ? undefined : blocked.holder?.pid).toBe(process.pid);
    expect(second.isRunning).toBe(false);
    expect(second.snapshot()).toMatchObject({ status: "blocked", holder: { source: "cli" } });

    await first.stop();
    const retried = await second.start();
    expect(retried).toEqual({ ok: true, alreadyRunning: false, botName: "Second" });
    await second.stop();
  });

  it("detects a lock held by an external gateway", async () => {
    const { home } = makeHome(true);
    const external = GatewayLock.acquire({ homeDir: home, source: "cli" });
    const host = new PiFeishuHost({
      homeDir: home,
      source: "pi",
      transport: new FakeTransport(),
      logger: silentLogger,
    });
    expect(host.snapshot()).toMatchObject({ status: "blocked", holder: { source: "cli" } });
    const result = await host.start();
    expect(result).toMatchObject({ ok: false, reason: "blocked" });
    expect(readGatewayLock(gatewayLockPath(home))?.source).toBe("cli");
    external.release();
  });

  it("releases the lock when gateway startup fails and records the error", async () => {
    const { home } = makeHome(true);
    const host = new PiFeishuHost({
      homeDir: home,
      source: "pi",
      transport: new FailingTransport(),
      logger: silentLogger,
    });
    const result = await host.start();
    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(result.ok ? "" : result.message).toContain("模拟飞书连接失败");
    expect(host.isRunning).toBe(false);
    expect(host.snapshot()).toMatchObject({ status: "error" });
    expect(host.snapshot().error).toContain("模拟飞书连接失败");
    expect(fs.existsSync(gatewayLockPath(home))).toBe(false);
  });

  it("reports invalid config as an error without leaving a lock", async () => {
    const { home } = makeHome(false);
    fs.writeFileSync(path.join(home, "config.json"), "{broken json");
    const host = new PiFeishuHost({
      homeDir: home,
      source: "pi",
      transport: new FakeTransport(),
      logger: silentLogger,
    });
    const result = await host.start();
    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(host.snapshot().status).toBe("error");
    expect(fs.existsSync(gatewayLockPath(home))).toBe(false);
  });
});
