import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeConfig, writeConfigFile } from "../src/config.js";
import { GatewayLock, gatewayLockPath } from "../src/feishu/gateway-lock.js";
import piFeishuExtension from "../extensions/feishu.js";

const STATE_KEY = "__pi_feishu_extension_state_v1";
const dirs: string[] = [];
const originalHome = process.env.PI_FEISHU_HOME;
const originalChild = process.env.PI_FEISHU_CHILD;
const originalDisable = process.env.PI_FEISHU_DISABLE;

function makeHome(withConfig: boolean): { home: string; project: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-ext-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  if (withConfig) {
    const now = "2027-01-02T00:00:00.000Z";
    const config = normalizeConfig(
      {
        appId: "cli_ext_test",
        appSecret: "secret",
        botName: "Ext Bot",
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

interface MockNotification {
  message: string;
  type?: string;
}

function createMockPi() {
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
  const flags = new Map<string, { default?: boolean }>();
  const flagValues = new Map<string, boolean>();
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const api = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
      commands.set(name, options);
    },
    registerFlag(name: string, options: { default?: boolean }) {
      flags.set(name, options);
      if (options.default !== undefined) flagValues.set(name, options.default);
    },
    getFlag(name: string) {
      return flagValues.get(name);
    },
  };
  return {
    api,
    commands,
    flags,
    handlers,
    setFlag: (name: string, value: boolean) => flagValues.set(name, value),
    emit: async (event: string, ctx: unknown, payload: unknown = {}) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler(payload, ctx);
      }
    },
  };
}

function createCtx(mode = "tui", cwd = process.cwd()) {
  const notifications: MockNotification[] = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const widgets: Array<{ key: string; content: string[] | undefined }> = [];
  const ctx = {
    mode,
    hasUI: true,
    cwd,
    ui: {
      notify(message: string, type?: "info" | "warning" | "error") {
        notifications.push({ message, ...(type ? { type } : {}) });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text });
      },
      setWidget(key: string, content: string[] | undefined) {
        widgets.push({ key, content });
      },
    },
  };
  return { ctx, notifications, statuses, widgets };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  if (originalHome === undefined) delete process.env.PI_FEISHU_HOME;
  else process.env.PI_FEISHU_HOME = originalHome;
  if (originalChild === undefined) delete process.env.PI_FEISHU_CHILD;
  else process.env.PI_FEISHU_CHILD = originalChild;
  if (originalDisable === undefined) delete process.env.PI_FEISHU_DISABLE;
  else process.env.PI_FEISHU_DISABLE = originalDisable;
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("pi-feishu Pi extension", () => {
  it("registers the /feishu command and flags, and reports unconfigured status", async () => {
    const { home } = makeHome(false);
    process.env.PI_FEISHU_HOME = home;
    const mock = createMockPi();
    piFeishuExtension(mock.api as never);
    expect([...mock.commands.keys()]).toContain("feishu");
    expect([...mock.flags.keys()]).toEqual(expect.arrayContaining(["feishu", "no-feishu"]));

    const { ctx, notifications, statuses } = createCtx();
    await mock.emit("session_start", ctx, { reason: "startup" });
    expect(statuses.at(-1)).toEqual({ key: "pi-feishu", text: "Feishu: 未配置" });

    const command = mock.commands.get("feishu")!;
    await command.handler("status", ctx);
    expect(notifications.at(-1)?.message).toContain("尚未配置");
    expect(notifications.at(-1)?.message).toContain("/feishu setup");

    await command.handler("help", ctx);
    expect(notifications.at(-1)?.message).toContain("/feishu setup");

    await command.handler("start", ctx);
    expect(notifications.at(-1)).toMatchObject({ type: "warning" });
    expect(notifications.at(-1)?.message).toContain("尚未配置");

    await command.handler("stop", ctx);
    expect(notifications.at(-1)?.message).toContain("当前未运行");
  });

  it("skips automatic startup when --no-feishu is passed", async () => {
    const { home, project } = makeHome(true);
    process.env.PI_FEISHU_HOME = home;
    const mock = createMockPi();
    piFeishuExtension(mock.api as never);
    mock.setFlag("no-feishu", true);
    const { ctx, notifications, statuses } = createCtx("tui", project);
    await mock.emit("session_start", ctx, { reason: "startup" });
    await flush();
    expect(notifications).toEqual([]);
    expect(statuses.at(-1)).toEqual({ key: "pi-feishu", text: "Feishu: 未启动" });
    expect(fs.existsSync(gatewayLockPath(home))).toBe(false);
  });

  it("does not start a second gateway when another process holds the lock", async () => {
    const { home, project } = makeHome(true);
    process.env.PI_FEISHU_HOME = home;
    const external = GatewayLock.acquire({ homeDir: home, source: "cli" });
    const mock = createMockPi();
    piFeishuExtension(mock.api as never);
    const { ctx, notifications, statuses } = createCtx("tui", project);
    await mock.emit("session_start", ctx, { reason: "startup" });
    await flush();
    expect(notifications.some((item) => item.message.includes("另一个进程中运行"))).toBe(true);
    expect(statuses.at(-1)?.text).toBe("Feishu: 其他进程运行中");

    const command = mock.commands.get("feishu")!;
    await command.handler("status", ctx);
    expect(notifications.at(-1)?.message).toContain("已在其他进程中运行");
    external.release();
  });

  it("reports setup errors without blocking the command (existing config without --force)", async () => {
    const { home, project } = makeHome(true);
    process.env.PI_FEISHU_HOME = home;
    const mock = createMockPi();
    piFeishuExtension(mock.api as never);
    const { ctx, notifications, widgets } = createCtx("tui", project);
    const command = mock.commands.get("feishu")!;
    await command.handler("setup", ctx);
    await flush();
    expect(notifications.some((item) => item.message.includes("创建飞书机器人失败"))).toBe(true);
    expect(notifications.some((item) => item.message.includes("配置文件已存在"))).toBe(true);
    expect(widgets.at(-1)?.content).toBeUndefined();

    await command.handler("setup --cancel", ctx);
    expect(notifications.at(-1)?.message).toContain("没有进行中");
  });

  it("stays dormant when PI_FEISHU_CHILD=1 (gateway-spawned Pi RPC subprocesses)", () => {
    process.env.PI_FEISHU_CHILD = "1";
    const mock = createMockPi();
    piFeishuExtension(mock.api as never);
    expect(mock.commands.size).toBe(0);
    expect(mock.flags.size).toBe(0);
    expect(mock.handlers.size).toBe(0);
  });
});
