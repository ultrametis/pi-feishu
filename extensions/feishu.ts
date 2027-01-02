/**
 * Pi extension entry for pi-feishu.
 *
 * Loaded when the package is installed with `pi install git:github.com/ultrametis/pi-feishu`.
 * The standalone CLI remains available for headless deployments; this extension lets Pi host
 * the same Feishu gateway in-process and exposes `/feishu` controls inside the TUI.
 */
import fs from "node:fs";
import { ConfigStore, resolveHomeDir, type FeishuDomain, type PiFeishuConfig } from "../src/config.js";
import { PiFeishuHost, type HostSnapshot } from "../src/feishu/extension-host.js";
import { gatewayLockPath } from "../src/feishu/gateway-lock.js";
import { botLink, canOpenBrowser, openInBrowser, runSetup } from "../src/feishu/onboarding.js";
import { errorMessage } from "../src/util/text.js";

interface UiLike {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  setWidget(key: string, content: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }): void;
}

interface ContextLike {
  mode?: string;
  hasUI?: boolean;
  cwd?: string;
  ui: UiLike;
}

interface PiApiLike {
  on(
    event: "session_start" | "session_shutdown",
    handler: (event: { reason?: string } | undefined, ctx: ContextLike) => unknown,
  ): () => void;
  registerCommand(
    name: string,
    options: {
      description?: string;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
      handler: (args: string, ctx: ContextLike) => Promise<void> | void;
    },
  ): void;
  registerFlag(
    name: string,
    options: { description?: string; type: "boolean"; default?: boolean },
  ): void;
  getFlag(name: string): boolean | string | undefined;
}

interface SetupRun {
  token: number;
  controller: AbortController;
}

interface ExtensionState {
  host: PiFeishuHost | null;
  ctx: ContextLike | null;
  setup: SetupRun | null;
  setupSeq: number;
  blockedNoticePid: number | null;
}

const STATE_KEY = "__pi_feishu_extension_state_v1";
const STATUS_KEY = "pi-feishu";
const SETUP_WIDGET_KEY = "pi-feishu-setup";
const COMMAND_NAMES = ["status", "start", "stop", "setup", "open", "logs", "help"];

function getState(): ExtensionState {
  const store = globalThis as unknown as Record<string, unknown>;
  if (!store[STATE_KEY]) {
    store[STATE_KEY] = { host: null, ctx: null, setup: null, setupSeq: 0, blockedNoticePid: null } satisfies ExtensionState;
  }
  return store[STATE_KEY] as ExtensionState;
}

function isDisabledProcess(): boolean {
  return process.env.PI_FEISHU_CHILD === "1" || process.env.PI_FEISHU_DISABLE === "1";
}

function getHost(): PiFeishuHost {
  const state = getState();
  if (!state.host) state.host = new PiFeishuHost({ source: "pi" });
  return state.host;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function notify(ctx: ContextLike | null | undefined, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    ctx?.ui?.notify(message, type);
  } catch {
    // UI may belong to a replaced session; notifications are best-effort.
  }
}

function clearSetupWidget(ctx: ContextLike | null | undefined): void {
  try {
    ctx?.ui?.setWidget(SETUP_WIDGET_KEY, undefined);
  } catch {
    // ignore stale UI context
  }
}

function statusText(snapshot: HostSnapshot): string {
  switch (snapshot.status) {
    case "running":
      return snapshot.botName ? `Feishu: 在线 · ${truncate(snapshot.botName, 20)}` : "Feishu: 在线";
    case "starting":
      return "Feishu: 启动中…";
    case "unconfigured":
      return "Feishu: 未配置";
    case "blocked":
      return "Feishu: 其他进程运行中";
    case "error":
      return "Feishu: 出错";
    case "stopped":
      return "Feishu: 已停止";
    default:
      return "Feishu: 未启动";
  }
}

function refreshStatus(ctx: ContextLike | null | undefined = getState().ctx): void {
  if (!ctx || (ctx.mode && ctx.mode !== "tui")) return;
  try {
    ctx.ui.setStatus(STATUS_KEY, statusText(getHost().snapshot()));
  } catch {
    // best effort
  }
}

function readConfig(snapshot: HostSnapshot, host: PiFeishuHost): PiFeishuConfig | null {
  if (host.config) return host.config;
  if (!fs.existsSync(snapshot.configFile)) return null;
  try {
    return ConfigStore.load(snapshot.configFile).data;
  } catch {
    return null;
  }
}

function statusLines(host: PiFeishuHost, snapshot: HostSnapshot): string[] {
  const lines: string[] = [];
  const config = readConfig(snapshot, host);

  switch (snapshot.status) {
    case "running":
      lines.push(`飞书机器人：在线${snapshot.botName ? `「${snapshot.botName}」` : ""}`);
      lines.push(`运行方式：Pi 扩展进程（PID ${process.pid}）`);
      break;
    case "starting":
      lines.push("飞书机器人：正在启动…");
      break;
    case "blocked": {
      const holder = snapshot.holder;
      lines.push("飞书机器人：已在其他进程中运行");
      if (holder) {
        lines.push(
          `持有进程：PID ${holder.pid}${holder.source ? `（${holder.source}）` : ""}${
            holder.startedAt ? `，启动于 ${holder.startedAt}` : ""
          }`,
        );
      }
      lines.push(`锁文件：${gatewayLockPath(host.homeDir)}`);
      lines.push("提示：先停止该进程；确认它已退出后可删除锁文件重试。");
      break;
    }
    case "unconfigured":
      lines.push("飞书机器人：尚未配置");
      lines.push("输入 /feishu setup 通过一条链接创建机器人。");
      break;
    case "error":
      lines.push("飞书机器人：启动出错");
      if (snapshot.error) lines.push(`错误：${snapshot.error}`);
      break;
    case "stopped":
      lines.push("飞书机器人：已停止");
      break;
    default:
      lines.push("飞书机器人：未启动");
      break;
  }

  if (config) {
    lines.push(`App ID：${config.appId}（${config.domain}）`);
    if (snapshot.status === "running") {
      lines.push(`默认工作目录：${config.defaultCwd}`);
      lines.push(
        `默认模型：${config.defaultModel ? `${config.defaultModel.provider}/${config.defaultModel.id}` : "自动选择"}`,
      );
    }
    if (snapshot.status !== "unconfigured") lines.push(`配置文件：${snapshot.configFile}`);
  }
  if (snapshot.status === "running" || snapshot.status === "stopped" || snapshot.status === "error") {
    lines.push(`日志：${snapshot.logFile}`);
  }
  if (snapshot.status !== "running") {
    lines.push("命令：/feishu start · /feishu stop · /feishu setup · /feishu open · /feishu help");
  }
  return lines;
}

function showHelp(ctx: ContextLike): void {
  notify(
    ctx,
    [
      "飞书机器人命令：",
      "/feishu status             查看运行状态",
      "/feishu start              在当前 Pi 进程中启动机器人",
      "/feishu stop               停止机器人（会断开飞书长连接并停止其拉起的 Pi 会话）",
      "/feishu setup [--force]    通过一条链接创建机器人（自动打开授权页）",
      "/feishu setup --cancel     取消正在进行的创建流程",
      "/feishu open               在浏览器中打开机器人对话",
      "/feishu logs [行数]        查看最近的网关日志",
      "",
      "启动参数：--feishu 强制自动连接；--no-feishu 本次不自动连接。",
      "环境变量 PI_FEISHU_AUTOSTART=0 可关闭 TUI 启动时的自动连接。",
    ].join("\n"),
    "info",
  );
}

async function handleStart(ctx: ContextLike): Promise<void> {
  if (isDisabledProcess()) {
    notify(ctx, "当前进程已禁用 pi-feishu 扩展（PI_FEISHU_DISABLE=1）。", "warning");
    return;
  }
  const host = getHost();
  const snapshot = host.snapshot();
  if (snapshot.status === "unconfigured") {
    refreshStatus(ctx);
    notify(ctx, "尚未配置飞书机器人。输入 /feishu setup 创建机器人。", "warning");
    return;
  }
  if (host.isRunning) {
    getState().ctx = ctx;
    refreshStatus(ctx);
    notify(ctx, `飞书机器人已在线${host.botName ? `「${host.botName}」` : ""}。`, "info");
    return;
  }
  const result = await host.start();
  getState().ctx = ctx;
  refreshStatus(ctx);
  if (result.ok) {
    notify(ctx, `飞书机器人${result.botName ? `「${result.botName}」` : ""}已上线。`, "info");
  } else if (result.reason === "blocked") {
    notify(ctx, `${result.message}\n锁文件：${gatewayLockPath(host.homeDir)}`, "warning");
  } else if (result.reason === "unconfigured") {
    notify(ctx, result.message, "warning");
  } else {
    notify(ctx, `启动失败：${result.message}\n日志：${host.logFile}`, "error");
  }
}

async function handleStop(ctx: ContextLike): Promise<void> {
  const host = getState().host;
  if (!host || (!host.isRunning && host.snapshot().status !== "starting")) {
    if (host) refreshStatus(ctx);
    notify(ctx, "飞书机器人当前未运行。", "info");
    return;
  }
  await host.stop();
  refreshStatus(ctx);
  notify(ctx, "飞书机器人已停止。", "info");
}

function handleOpen(ctx: ContextLike): void {
  const host = getHost();
  const snapshot = host.snapshot();
  if (snapshot.status === "unconfigured") {
    notify(ctx, "尚未配置飞书机器人。输入 /feishu setup 创建机器人。", "warning");
    return;
  }
  const config = readConfig(snapshot, host);
  if (!config) {
    notify(ctx, `无法读取配置：${snapshot.configFile}`, "error");
    return;
  }
  const url = botLink(config.appId, config.domain);
  const opened = openInBrowser(url);
  notify(ctx, opened ? `已在浏览器中打开机器人对话：${url}` : `当前环境无法自动打开浏览器，请手动访问：${url}`, "info");
}

function handleLogs(ctx: ContextLike, rest: string[]): void {
  const host = getHost();
  const requested = Number.parseInt(rest[0] ?? "", 10);
  const count = Number.isFinite(requested) ? Math.min(100, Math.max(1, requested)) : 20;
  const logFile = host.logFile;
  if (!fs.existsSync(logFile)) {
    notify(ctx, `暂无网关日志：${logFile}`, "info");
    return;
  }
  try {
    const lines = fs
      .readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const tail = lines.slice(-count);
    notify(ctx, `${logFile}\n${tail.join("\n") || "(空)"}`, "info");
  } catch (error) {
    notify(ctx, `读取日志失败：${errorMessage(error)}`, "error");
  }
}

interface SetupArgs {
  cancel: boolean;
  force: boolean;
  noOpen: boolean;
  name?: string;
  domain?: FeishuDomain;
  appId?: string;
  appSecret?: string;
}

function parseSetupArgs(tokens: string[]): SetupArgs {
  const result: SetupArgs = { cancel: false, force: false, noOpen: false };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const takeValue = (flag: string): string => {
      const value = tokens[++i];
      if (!value) throw new Error(`${flag} 需要一个参数`);
      return value;
    };
    switch (token) {
      case "--cancel":
        result.cancel = true;
        break;
      case "--force":
        result.force = true;
        break;
      case "--no-open":
        result.noOpen = true;
        break;
      case "--name":
        result.name = takeValue("--name");
        break;
      case "--domain": {
        const value = takeValue("--domain");
        if (value !== "feishu" && value !== "lark") throw new Error("--domain 只能是 feishu 或 lark");
        result.domain = value;
        break;
      }
      case "--app-id":
        result.appId = takeValue("--app-id");
        break;
      case "--app-secret":
        result.appSecret = takeValue("--app-secret");
        break;
      default:
        throw new Error(`未知参数：${token}（可用：--force、--cancel、--no-open、--name、--domain、--app-id、--app-secret）`);
    }
  }
  return result;
}

function handleSetup(ctx: ContextLike, rest: string[]): void {
  const state = getState();
  let parsed: SetupArgs;
  try {
    parsed = parseSetupArgs(rest);
  } catch (error) {
    notify(ctx, `参数错误：${errorMessage(error)}`, "warning");
    return;
  }

  if (parsed.cancel) {
    if (!state.setup) {
      notify(ctx, "当前没有进行中的机器人创建流程。", "info");
      return;
    }
    state.setup.controller.abort();
    notify(ctx, "正在取消创建机器人…", "info");
    return;
  }

  if (state.setup) {
    notify(ctx, "已有创建流程进行中。输入 /feishu setup --cancel 可取消。", "warning");
    return;
  }

  const token = ++state.setupSeq;
  const controller = new AbortController();
  state.setup = { token, controller };
  state.ctx = ctx;

  const widgetLines: string[] = [];
  const print = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    widgetLines.push(trimmed);
    if (widgetLines.length > 6) widgetLines.shift();
    const current = getState().ctx;
    try {
      current?.ui?.setWidget(
        SETUP_WIDGET_KEY,
        [...widgetLines, "", "在飞书/浏览器中确认后会自动上线；/feishu setup --cancel 可取消"],
        { placement: "aboveEditor" },
      );
    } catch {
      // ignore stale UI context
    }
  };

  const willOpen = !parsed.noOpen && canOpenBrowser();
  notify(
    ctx,
    parsed.appId
      ? "正在校验手动填写的飞书应用凭据…"
      : willOpen
        ? "正在生成飞书机器人创建链接，并会在浏览器中打开授权页…"
        : "正在生成飞书机器人创建链接…",
    "info",
  );

  const homeDir = resolveHomeDir();
  const currentCtx = getState().ctx ?? ctx;
  void runSetup(
    {
      homeDir,
      ...(parsed.name ? { name: parsed.name } : {}),
      ...(parsed.domain ? { domain: parsed.domain } : {}),
      ...(parsed.appId ? { appId: parsed.appId } : {}),
      ...(parsed.appSecret ? { appSecret: parsed.appSecret } : {}),
      ...(parsed.force ? { force: true } : {}),
      defaultCwd: currentCtx.cwd || process.cwd(),
      openBrowser: !parsed.noOpen,
      showQr: false,
      signal: controller.signal,
    },
    { print },
  )
    .then(async (config) => {
      if (getState().setup?.token === token) getState().setup = null;
      clearSetupWidget(getState().ctx ?? ctx);
      const current = getState().ctx ?? ctx;
      notify(
        current,
        `飞书机器人已创建${config.botName ? `「${config.botName}」` : ""}。\n打开对话：${botLink(config.appId, config.domain)}\n正在启动网关…`,
        "info",
      );
      const host = getHost();
      if (host.isRunning) await host.stop();
      const result = await host.start();
      getState().ctx = current;
      refreshStatus(current);
      if (result.ok) {
        notify(current, `飞书机器人${result.botName ? `「${result.botName}」` : ""}已上线；在飞书里发送 /menu 开始使用。`, "info");
      } else if (result.reason === "blocked") {
        notify(current, result.message, "warning");
      } else {
        notify(current, `机器人启动失败：${result.message}\n日志：${host.logFile}`, "error");
      }
    })
    .catch((error) => {
      if (getState().setup?.token === token) getState().setup = null;
      clearSetupWidget(getState().ctx ?? ctx);
      const current = getState().ctx ?? ctx;
      if (controller.signal.aborted) {
        notify(current, "已取消创建飞书机器人。", "info");
      } else {
        notify(current, `创建飞书机器人失败：${errorMessage(error)}`, "error");
      }
    });
}

export default function piFeishuExtension(pi: PiApiLike): void {
  // Gateway-spawned Pi RPC children load user packages too; stay completely dormant there.
  if (isDisabledProcess()) return;

  const state = getState();

  pi.registerFlag("feishu", {
    description: "启动时连接飞书机器人（即使 PI_FEISHU_AUTOSTART=0；需已配置）",
    type: "boolean",
    default: false,
  });
  pi.registerFlag("no-feishu", {
    description: "本次 Pi 启动时不自动连接飞书机器人",
    type: "boolean",
    default: false,
  });

  pi.registerCommand("feishu", {
    description: "管理飞书机器人：status | start | stop | setup | open | logs | help",
    getArgumentCompletions(prefix) {
      const part = prefix.trimStart();
      if (part.includes(" ")) return null;
      const matches = COMMAND_NAMES.filter((name) => name.startsWith(part));
      return matches.length > 0 ? matches.map((name) => ({ value: name, label: name })) : null;
    },
    async handler(rawArgs, ctx) {
      state.ctx = ctx;
      const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = (parts.shift() ?? "status").toLowerCase();
      try {
        switch (sub) {
          case "status":
          case "state":
            refreshStatus(ctx);
            notify(ctx, statusLines(getHost(), getHost().snapshot()).join("\n"), "info");
            return;
          case "start":
            await handleStart(ctx);
            return;
          case "stop":
            await handleStop(ctx);
            return;
          case "setup":
            handleSetup(ctx, parts);
            return;
          case "open":
            handleOpen(ctx);
            return;
          case "logs":
            handleLogs(ctx, parts);
            return;
          case "help":
          case "?":
          case "--help":
            showHelp(ctx);
            return;
          default:
            notify(ctx, `未知子命令：${sub}\n输入 /feishu help 查看用法。`, "warning");
        }
      } catch (error) {
        notify(ctx, `执行 /feishu ${sub} 失败：${errorMessage(error)}`, "error");
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    if (isDisabledProcess()) return;
    state.ctx = ctx;
    refreshStatus(ctx);

    if (ctx.mode !== "tui") return;
    if (pi.getFlag("no-feishu") === true) return;
    const force = pi.getFlag("feishu") === true;
    const autoDisabled = /^(0|false|off)$/i.test(process.env.PI_FEISHU_AUTOSTART ?? "");
    if (autoDisabled && !force) return;

    const host = getHost();
    const snapshot = host.snapshot();
    if (snapshot.status === "unconfigured") {
      if (force) notify(ctx, "尚未配置飞书机器人。输入 /feishu setup 通过一条链接创建。", "warning");
      return;
    }
    if (snapshot.status === "blocked") {
      const holder = snapshot.holder;
      if (holder && state.blockedNoticePid !== holder.pid) {
        state.blockedNoticePid = holder.pid;
        notify(
          ctx,
          `飞书机器人已在另一个进程中运行（PID ${holder.pid}${holder.source ? `，${holder.source}` : ""}），本会话不再重复启动。`,
          "warning",
        );
      }
      refreshStatus(ctx);
      return;
    }

    const wasRunning = host.isRunning;
    void host
      .start()
      .then((result) => {
        const current = getState().ctx ?? ctx;
        refreshStatus(current);
        if (result.ok) {
          if (!wasRunning && !result.alreadyRunning) {
            notify(current, `飞书机器人${result.botName ? `「${result.botName}」` : ""}已上线；输入 /feishu 管理。`, "info");
          }
        } else if (result.reason === "blocked") {
          const pid = result.holder?.pid;
          if (pid && getState().blockedNoticePid !== pid) {
            getState().blockedNoticePid = pid;
            notify(current, result.message, "warning");
          }
        } else if (result.reason === "error") {
          notify(current, `飞书机器人启动失败：${result.message}\n日志：${host.logFile}`, "error");
        }
      })
      .catch((error) => {
        notify(getState().ctx ?? ctx, `飞书机器人启动失败：${errorMessage(error)}`, "error");
      });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (isDisabledProcess()) return;
    if (state.ctx === ctx) state.ctx = null;
    if (event?.reason !== "quit") return;

    const setup = state.setup;
    if (setup) {
      state.setup = null;
      try {
        setup.controller.abort();
      } catch {
        // ignore
      }
    }
    const host = state.host;
    if (host) {
      try {
        await host.stop();
      } catch {
        // shutdown must never block Pi exit
      }
    }
  });
}
