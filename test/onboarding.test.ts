import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configFilePath, loadConfigFile } from "../src/config.js";
import {
  SetupError,
  botLink,
  canOpenBrowser,
  openInBrowser,
  runSetup,
  type RegisterAppOptions,
  type RegisterAppResult,
  type SetupDependencies,
} from "../src/feishu/onboarding.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-feishu-setup-"));
  tempDirs.push(dir);
  return dir;
}

function createDeps(overrides: Partial<SetupDependencies> & { result?: RegisterAppResult } = {}) {
  const printed: string[] = [];
  const qrUrls: string[] = [];
  const openedUrls: string[] = [];
  const registerCalls: RegisterAppOptions[] = [];
  const fetchCalls: Array<{ appId: string; appSecret: string; domain: string }> = [];
  const result = overrides.result ?? { client_id: "cli_created_123", client_secret: "secret_created_456", user_info: { tenant_brand: "feishu" } };
  const registerApp =
    overrides.registerApp ??
    (async (options: RegisterAppOptions): Promise<RegisterAppResult> => {
      registerCalls.push(options);
      options.onQRCodeReady({ url: "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk", expireIn: 600 });
      options.onStatusChange?.({ status: "polling" } as never);
      return result;
    });
  const fetchBotInfo =
    overrides.fetchBotInfo ??
    (async (appId: string, appSecret: string, domain: string) => {
      fetchCalls.push({ appId, appSecret, domain });
      return { name: "我的飞书助手", openId: "ou_bot" };
    });
  const deps = {
    print: (line: string) => printed.push(line),
    qr: (url: string) => qrUrls.push(url),
    openUrl: (url: string) => openedUrls.push(url),
    registerApp,
    fetchBotInfo,
    now: () => new Date("2027-01-02T00:00:00.000Z"),
  } as SetupDependencies;
  return { deps, printed, qrUrls, openedUrls, registerCalls, fetchCalls };
}

describe("runSetup — one-click app creation", () => {
  it("creates a bot through the printed link and persists credentials, preset, QR and next steps", async () => {
    const home = makeHome();
    const projectDir = path.join(home, "my-project");
    fs.mkdirSync(projectDir, { recursive: true });
    const { deps, printed, qrUrls, registerCalls, fetchCalls } = createDeps();

    const config = await runSetup({ homeDir: home, defaultCwd: projectDir, openBrowser: false }, deps);
    expect(config).toMatchObject({
      appId: "cli_created_123",
      appSecret: "secret_created_456",
      domain: "feishu",
      botName: "我的飞书助手",
      defaultModel: null,
      defaultCwd: projectDir,
      allowedOpenIds: [],
      allowedRoots: [],
      piCommand: "pi",
      createdAt: "2027-01-02T00:00:00.000Z",
    });

    expect(registerCalls).toHaveLength(1);
    const call = registerCalls[0]!;
    expect(call).toMatchObject({
      source: "pi-feishu",
      createOnly: true,
      appPreset: { name: "Pi 编程助手", desc: expect.stringContaining("Pi") },
    });
    expect(call.appId).toBeUndefined();
    expect(fetchCalls).toEqual([{ appId: "cli_created_123", appSecret: "secret_created_456", domain: "feishu" }]);

    const text = printed.join("\n");
    expect(text).toContain("https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk");
    expect(text).toContain("10 分钟内有效");
    expect(text).toContain("机器人已就绪：我的飞书助手");
    expect(text).toContain("cli_created_123");
    expect(text).toContain(botLink("cli_created_123"));
    expect(text).toContain("pi-feishu start");
    expect(text).toContain("allowedOpenIds");
    expect(qrUrls).toEqual(["https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk"]);

    const file = configFilePath(home);
    expect(fs.existsSync(file)).toBe(true);
    expect(loadConfigFile(file)).toMatchObject({ appId: "cli_created_123", defaultCwd: projectDir });
  });

  it("passes custom preset, avatar, open-in-browser, allow-existing and Lark host options through", async () => {
    const home = makeHome();
    const { deps, printed, qrUrls, openedUrls, registerCalls } = createDeps();
    await runSetup(
      {
        homeDir: home,
        name: "自定义机器人",
        desc: "自定义描述",
        avatar: "https://example.com/avatar.png",
        domain: "lark",
        allowExisting: true,
        openBrowser: true,
        showQr: false,
        allowedOpenIds: ["ou_boss"],
        force: true,
      },
      deps,
    );
    const call = registerCalls[0]!;
    expect(call.createOnly).toBe(false);
    expect(call.domain).toBe("accounts.larksuite.com");
    expect(call.larkDomain).toBe("accounts.larksuite.com");
    expect(call.appPreset).toEqual({ name: "自定义机器人", desc: "自定义描述", avatar: "https://example.com/avatar.png" });
    expect(openedUrls).toHaveLength(1);
    expect(qrUrls).toHaveLength(0);
    expect(printed.join("\n")).toContain("打开机器人对话");
    const saved = loadConfigFile(configFilePath(home));
    expect(saved.domain).toBe("lark");
    expect(saved.allowedOpenIds).toEqual(["ou_boss"]);
  });

  it("detects Lark tenants from the scan result and continues when bot info lookup fails", async () => {
    const home = makeHome();
    const { deps, printed, fetchCalls } = createDeps({
      result: { client_id: "cli_lark", client_secret: "secret_lark", user_info: { tenant_brand: "lark" } },
      fetchBotInfo: async (appId, appSecret, domain) => {
        fetchCalls.push({ appId, appSecret, domain });
        throw new Error("temporary network error");
      },
    });
    const config = await runSetup({ homeDir: home }, deps);
    expect(config.domain).toBe("lark");
    expect(config.botName).toBeUndefined();
    expect(fetchCalls[0]!.domain).toBe("lark");
    const text = printed.join("\n");
    expect(text).toContain("暂时无法读取机器人信息");
    expect(text).toContain("temporary network error");
    expect(loadConfigFile(configFilePath(home)).appId).toBe("cli_lark");
  });

  it("refuses to overwrite an existing config unless force is set", async () => {
    const home = makeHome();
    const first = createDeps();
    await runSetup({ homeDir: home }, first.deps);
    const second = createDeps({ result: { client_id: "cli_new", client_secret: "secret_new" } });
    await expect(runSetup({ homeDir: home }, second.deps)).rejects.toThrow(/配置文件已存在/);
    expect(second.registerCalls).toHaveLength(0);
    expect(loadConfigFile(configFilePath(home)).appId).toBe("cli_created_123");

    await runSetup({ homeDir: home, force: true }, second.deps);
    expect(loadConfigFile(configFilePath(home)).appId).toBe("cli_new");
  });

  it.each([
    ["access_denied", "拒绝"],
    ["expired_token", "过期"],
    ["abort", "取消"],
    ["boom", "创建机器人失败（boom）"],
  ])("maps registerApp error %s to a helpful Chinese setup error", async (code, fragment) => {
    const home = makeHome();
    const failing = async (): Promise<RegisterAppResult> => {
      const error = new Error("failure") as Error & { code?: string; description?: string };
      error.code = code;
      error.description = "描述信息";
      throw error;
    };
    const { deps, printed, registerCalls } = createDeps({ registerApp: failing });
    await expect(runSetup({ homeDir: home }, deps)).rejects.toThrow(SetupError);
    await expect(runSetup({ homeDir: home }, deps)).rejects.toThrow(fragment);
    expect(registerCalls).toHaveLength(0);
    expect(printed.join("\n")).not.toContain("机器人已就绪");
    expect(fs.existsSync(configFilePath(home))).toBe(false);
  });

  it("rejects a result without credentials", async () => {
    const home = makeHome();
    const { deps } = createDeps({ result: { client_id: "", client_secret: "" } });
    await expect(runSetup({ homeDir: home }, deps)).rejects.toThrow(/未返回 App ID/);
    expect(fs.existsSync(configFilePath(home))).toBe(false);
  });
});

describe("openInBrowser", () => {
  const url = "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk";

  it("skips launching on headless Linux (SSH / server) where xdg-open cannot work", () => {
    expect(canOpenBrowser("linux", {})).toBe(false);
    expect(canOpenBrowser("linux", { SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" })).toBe(false);
    expect(canOpenBrowser("linux", { DISPLAY: ":0" })).toBe(true);
    expect(canOpenBrowser("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(canOpenBrowser("darwin", {})).toBe(true);
    expect(canOpenBrowser("win32", {})).toBe(true);

    const spawnSpy = vi.fn();
    expect(openInBrowser(url, { platform: "linux", env: {}, spawn: spawnSpy as never })).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("swallows asynchronous spawn errors so a failing xdg-open cannot crash Pi", () => {
    const child = new EventEmitter() as EventEmitter & { unref(): void };
    child.unref = () => {};
    const spawnSpy = vi.fn(() => child);
    expect(openInBrowser(url, { platform: "linux", env: { DISPLAY: ":0" }, spawn: spawnSpy as never })).toBe(true);
    expect(spawnSpy).toHaveBeenCalledWith("xdg-open", [url], { detached: true, stdio: "ignore" });
    const error = Object.assign(new Error("spawn xdg-open EACCES"), { code: "EACCES", errno: -13 });
    expect(() => child.emit("error", error)).not.toThrow();
  });
});

describe("runSetup — manual credentials", () => {
  it("verifies existing credentials without creating a link", async () => {
    const home = makeHome();
    const harness = createDeps();
    const registerSpy = vi.fn(harness.deps.registerApp!);
    const config = await runSetup(
      { homeDir: home, appId: " cli_manual ", appSecret: " manual_secret ", domain: "feishu" },
      { ...harness.deps, registerApp: registerSpy },
    );
    expect(registerSpy).not.toHaveBeenCalled();
    expect(harness.printed.join("\n")).not.toContain("生成飞书机器人创建链接");
    expect(harness.qrUrls).toHaveLength(0);
    expect(harness.fetchCalls).toEqual([{ appId: "cli_manual", appSecret: "manual_secret", domain: "feishu" }]);
    expect(config).toMatchObject({ appId: "cli_manual", appSecret: "manual_secret", botName: "我的飞书助手" });
    expect(loadConfigFile(configFilePath(home)).appId).toBe("cli_manual");
  });

  it("requires both app id and secret and surfaces verification failures", async () => {
    const home = makeHome();
    const { deps, printed, fetchCalls } = createDeps();
    await expect(runSetup({ homeDir: home, appId: "cli_only" }, deps)).rejects.toThrow(/同时提供 --app-id 和 --app-secret/);
    expect(printed.join("\n")).not.toContain("生成飞书机器人创建链接");
    await expect(
      runSetup({ homeDir: home, appId: "cli_x", appSecret: "secret_x" }, { ...deps, fetchBotInfo: async () => Promise.reject(new Error("invalid credentials")) }),
    ).rejects.toThrow(/invalid credentials/);
    expect(fetchCalls).toHaveLength(0);
    expect(fs.existsSync(configFilePath(home))).toBe(false);

    const ok = createDeps();
    const config = await runSetup({ homeDir: home, appId: "cli_x", appSecret: "secret_x" }, { ...ok.deps, fetchBotInfo: async () => ({ name: "X" }) });
    expect(config.appId).toBe("cli_x");
  });
});
