import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  ConfigError,
  configFilePath,
  normalizeConfig,
  resolveHomeDir,
  writeConfigFile,
  type FeishuDomain,
  type PiFeishuConfig,
} from "../config.js";
import { errorMessage } from "../util/text.js";

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export interface BotInfo {
  name?: string;
  openId?: string;
}

export type RegisterAppOptions = Parameters<typeof lark.registerApp>[0];
export type RegisterAppResult = Awaited<ReturnType<typeof lark.registerApp>>;
export type AppPreset = NonNullable<RegisterAppOptions["appPreset"]>;

export interface SetupDependencies {
  print: (line: string) => void;
  qr?: (url: string) => void;
  openUrl?: (url: string) => void;
  registerApp?: (options: RegisterAppOptions) => Promise<RegisterAppResult>;
  fetchBotInfo?: (appId: string, appSecret: string, domain: FeishuDomain) => Promise<BotInfo>;
  now?: () => Date;
}

export interface SetupOptions {
  homeDir?: string;
  /** App preset shown on the one-click creation page. */
  name?: string;
  desc?: string;
  avatar?: string;
  domain?: FeishuDomain;
  /** Open the creation link in the default browser. */
  openBrowser?: boolean;
  showQr?: boolean;
  /** Allow the landing page to attach to an existing app. Defaults to false (create new only). */
  allowExisting?: boolean;
  /** Overwrite an existing config.json. */
  force?: boolean;
  /** Manual credentials flow: skip the link and verify these directly. */
  appId?: string;
  appSecret?: string;
  allowedOpenIds?: string[];
  defaultCwd?: string;
  signal?: AbortSignal;
}

const DEFAULT_APP_NAME = "Pi 编程助手";
const DEFAULT_APP_DESC = "基于 Pi 的飞书编程助手：多会话、流式输出、可切换工作目录与默认模型";

export function botLink(appId: string, domain: FeishuDomain = "feishu"): string {
  const host = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
  return `https://${host}/client/bot/open?appId=${encodeURIComponent(appId)}`;
}

/** Query /open-apis/bot/v3/info to verify credentials and resolve the bot display name. */
export async function fetchBotInfo(appId: string, appSecret: string, domain: FeishuDomain): Promise<BotInfo> {
  const client = new lark.Client({
    appId,
    appSecret,
    domain: domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.error,
  });
  const response = (await client.request({ method: "GET", url: "/open-apis/bot/v3/info" })) as unknown as {
    code?: number;
    msg?: string;
    bot?: { app_name?: string; open_id?: string };
  };
  if (response?.code !== undefined && response.code !== 0) {
    throw new Error(`飞书返回错误（code=${response.code}）：${response.msg ?? "请检查 App ID / App Secret 是否正确"}`);
  }
  const bot = response?.bot;
  if (!bot || (!bot.app_name && !bot.open_id)) throw new Error("机器人凭证无效：/bot/v3/info 未返回机器人信息");
  return { name: bot.app_name, openId: bot.open_id };
}

/** Whether the environment likely has a desktop browser to open URLs in. */
export function canOpenBrowser(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "linux") return true;
  // Headless Linux (SSH sessions, servers, containers) has no display server; xdg-open would fail.
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export interface OpenInBrowserDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawn;
}

export function openInBrowser(url: string, deps: OpenInBrowserDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (!canOpenBrowser(platform, env)) return false;
  const run = deps.spawn ?? spawn;
  try {
    const child =
      platform === "win32"
        ? run("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true })
        : platform === "darwin"
          ? run("open", [url], { detached: true, stdio: "ignore" })
          : run("xdg-open", [url], { detached: true, stdio: "ignore" });
    // Spawn failures (missing/unexecutable xdg-open, no browser, ...) arrive asynchronously
    // as an 'error' event; without a listener Node raises uncaughtException and crashes Pi.
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    // Opening a browser is best-effort; the URL is always printed.
    return false;
  }
}

/**
 * Create (or attach) a Feishu agent app through the official one-click
 * `registerApp` device flow, then persist credentials to config.json.
 */
export async function runSetup(options: SetupOptions, deps: SetupDependencies): Promise<PiFeishuConfig> {
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : resolveHomeDir();
  const configFile = configFilePath(homeDir);
  const print = deps.print;
  const now = deps.now ?? (() => new Date());
  const registerApp = deps.registerApp ?? lark.registerApp;
  const fetchInfo = deps.fetchBotInfo ?? fetchBotInfo;

  if (fs.existsSync(configFile) && !options.force) {
    throw new SetupError(
      `配置文件已存在：${configFile}\n如需重新创建机器人并覆盖配置，请先备份该文件，然后运行 \`pi-feishu setup --force\`。`,
    );
  }

  let appId = options.appId?.trim() ?? "";
  let appSecret = options.appSecret?.trim() ?? "";
  let domain: FeishuDomain = options.domain ?? "feishu";
  let botName: string | undefined;

  if (appId || appSecret) {
    if (!appId || !appSecret) throw new SetupError("手动配置需要同时提供 --app-id 和 --app-secret。");
    print("🔐 正在校验手动填写的 App ID / App Secret…");
    const bot = await fetchInfo(appId, appSecret, domain);
    botName = bot.name;
    print(`✅ 凭证有效${botName ? `，机器人名称：${botName}` : ""}`);
  } else {
    print("🚀 正在生成飞书机器人创建链接…");
    print("");
    const appPreset: AppPreset = { name: options.name?.trim() || DEFAULT_APP_NAME, desc: options.desc?.trim() || DEFAULT_APP_DESC };
    if (options.avatar) appPreset.avatar = options.avatar;
    let result: RegisterAppResult;
    try {
      result = await registerApp({
        source: "pi-feishu",
        // Lark tenants use a separate accounts host; Feishu is the default.
        ...(domain === "lark" ? { domain: "accounts.larksuite.com", larkDomain: "accounts.larksuite.com" } : {}),
        appPreset,
        createOnly: options.allowExisting !== true,
        signal: options.signal,
        onQRCodeReady: (info) => {
          print("请打开下面这条链接（或在飞书里扫码）完成机器人创建：");
          print("");
          print(`👉 ${info.url}`);
          print("");
          print(`⏳ 链接 ${Math.round(info.expireIn / 60)} 分钟内有效，仅可使用一次。`);
          print("   在打开的页面中确认创建应用，完成后这里会自动继续。");
          print("");
          if (options.showQr !== false && deps.qr) {
            deps.qr(info.url);
            print("");
          }
          if (options.openBrowser) {
            if (deps.openUrl) deps.openUrl(info.url);
            else if (!openInBrowser(info.url)) print("ℹ️ 当前环境无法自动打开浏览器，请复制上面的链接到飞书或浏览器中打开。");
          }
        },
        onStatusChange: (info) => {
          if (info.status === "slow_down") print("⏳ 正在等待你在飞书页面确认…");
          if (info.status === "domain_switched") print("ℹ️ 已切换到 Lark 租户域名继续等待…");
        },
      });
    } catch (error) {
      throw new SetupError(describeRegisterError(error));
    }
    appId = result?.client_id?.trim() ?? "";
    appSecret = result?.client_secret?.trim() ?? "";
    if (!appId || !appSecret) throw new SetupError("飞书未返回 App ID / App Secret，请稍后重试。");
    if (result.user_info?.tenant_brand === "lark") domain = "lark";
    print("✅ 机器人创建成功，已获取 App ID / App Secret。");

    try {
      const bot = await fetchInfo(appId, appSecret, domain);
      botName = bot.name;
    } catch (error) {
      // The credentials are brand new; a transient lookup failure should not block setup.
      print(`ℹ️ 暂时无法读取机器人信息（${errorMessage(error)}），不影响后续启动。`);
    }
  }

  const timestamp = now().toISOString();
  const config = normalizeConfig(
    {
      version: 1,
      appId,
      appSecret,
      domain,
      ...(botName ? { botName } : {}),
      defaultModel: null,
      defaultCwd: path.resolve(options.defaultCwd ?? process.cwd()),
      allowedOpenIds: options.allowedOpenIds ?? [],
      allowedRoots: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    { now: timestamp },
  );
  writeConfigFile(configFile, config);

  print("");
  print(`🎉 飞书机器人已就绪${botName ? `：${botName}` : ""}`);
  print(`   App ID：${appId}`);
  print(`   配置文件：${configFile}`);
  print(`   打开机器人对话：${botLink(appId, domain)}`);
  print("");
  print("下一步：运行 `pi-feishu start`，然后在飞书里给机器人发消息（或发送 /menu 打开菜单）。");
  if ((options.allowedOpenIds ?? []).length === 0) {
    print("提示：当前未限制使用者；如需只允许自己操作，可在 config.json 的 allowedOpenIds 中填入你的 open_id。");
  }
  return config;
}

function describeRegisterError(error: unknown): string {
  const record = (error ?? {}) as Record<string, unknown>;
  const code = typeof record.code === "string" ? record.code : "";
  const description = typeof record.description === "string" ? record.description : "";
  const message = error instanceof Error ? error.message : "";
  switch (code) {
    case "access_denied":
      return "你拒绝了授权，机器人未创建。需要时请重新运行 `pi-feishu setup`。";
    case "expired_token":
      return "创建链接已过期或等待超时。请重新运行 `pi-feishu setup` 获取新的链接。";
    case "abort":
      return "已取消创建机器人。";
    default:
      return `创建机器人失败${code ? `（${code}）` : ""}：${description || message || "未知错误"}`;
  }
}

export function ensureNoConfigOnStart(homeDir: string): { exists: boolean; configError?: string } {
  const file = configFilePath(homeDir);
  if (!fs.existsSync(file)) return { exists: false };
  try {
    JSON.parse(fs.readFileSync(file, "utf8"));
    return { exists: true };
  } catch (error) {
    return { exists: true, configError: errorMessage(error) };
  }
}

export { ConfigError };
