#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import spawn from "cross-spawn";
import qrcode from "qrcode-terminal";
import {
  ConfigStore,
  configFilePath,
  resolveHomeDir,
  stateFilePath,
  type FeishuDomain,
  type PiFeishuConfig,
} from "./config.js";
import { createLogger } from "./util/logger.js";
import { errorMessage, gatewayCwd, validateDirectory } from "./util/text.js";
import { PiFeishuHost } from "./feishu/extension-host.js";
import { gatewayLockPath, isProcessAlive, readGatewayLock } from "./feishu/gateway-lock.js";
import { SetupError, botLink, fetchBotInfo, runSetup } from "./feishu/onboarding.js";

class CliError extends Error {}

const CONFIG_FLAG_HELP = "  --home <dir>                 使用自定义数据目录（默认 ~/.pi/feishu 或 $PI_FEISHU_HOME）";

function packageVersion(): string {
  try {
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function printHelp(): void {
  console.log(`pi-feishu ${packageVersion()} — 把 Pi 编程智能体接入飞书

用法：
  pi-feishu [start] [选项]       启动机器人（没有配置时先引导创建机器人）
  pi-feishu setup [选项]         通过一条链接创建飞书机器人并保存凭据
  pi-feishu doctor               检查配置、飞书凭据与 Pi 可执行文件
  pi-feishu --help               显示帮助
  pi-feishu --version            显示版本

setup 选项：
  --name <名称>                预填机器人名称（默认：Pi 编程助手）
  --desc <描述>                预填机器人描述
  --avatar <URL>               预填机器人头像（png/jpg/jpeg/webp/gif）
  --domain <feishu|lark>       飞书或 Lark（默认 feishu，扫码后也会自动识别）
  --open                       在默认浏览器中打开创建链接
  --no-qr                      不在终端打印二维码（仍然打印链接）
  --force                      覆盖已有的 config.json
  --allow-existing             允许在创建页面选择已有应用（默认只允许创建新应用）
  --app-id <cli_xxx>           不走链接流程，直接用已有应用的 App ID
  --app-secret <secret>        配合 --app-id 使用
  --default-cwd <目录>         新会话的初始工作目录（默认当前目录）
  --allow-open-id <open_id>    只允许指定 open_id 使用（可重复）
${CONFIG_FLAG_HELP}

start 选项：
  --verbose                    输出调试日志
  --home <dir>                 自定义数据目录

示例：
  npx pi-feishu setup --name "Pi 助手" --open
  npx pi-feishu start
  npx pi-feishu doctor

配置文件：~/.pi/feishu/config.json
状态文件：~/.pi/feishu/state.json`);
}

type FlagType = "string" | "boolean" | "multi";
interface FlagDef {
  key: string;
  type: FlagType;
}

const SETUP_FLAGS: Record<string, FlagDef> = {
  name: { key: "name", type: "string" },
  desc: { key: "desc", type: "string" },
  avatar: { key: "avatar", type: "string" },
  domain: { key: "domain", type: "string" },
  open: { key: "open", type: "boolean" },
  "no-qr": { key: "noQr", type: "boolean" },
  force: { key: "force", type: "boolean" },
  "allow-existing": { key: "allowExisting", type: "boolean" },
  "app-id": { key: "appId", type: "string" },
  "app-secret": { key: "appSecret", type: "string" },
  "default-cwd": { key: "defaultCwd", type: "string" },
  "allow-open-id": { key: "allowedOpenIds", type: "multi" },
  home: { key: "home", type: "string" },
};

const START_FLAGS: Record<string, FlagDef> = {
  verbose: { key: "verbose", type: "boolean" },
  home: { key: "home", type: "string" },
};

const DOCTOR_FLAGS: Record<string, FlagDef> = {
  home: { key: "home", type: "string" },
};

function parseFlags(args: string[], spec: Record<string, FlagDef>): Record<string, string | boolean | string[]> {
  const result: Record<string, string | boolean | string[]> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) throw new CliError(`无法识别的参数：${arg}`);
    let name = arg.slice(2);
    let inline: string | undefined;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const def = spec[name];
    if (!def) throw new CliError(`未知选项：--${name}`);
    if (def.type === "boolean") {
      if (inline !== undefined) throw new CliError(`选项 --${name} 不接受参数`);
      result[def.key] = true;
      continue;
    }
    const value = inline !== undefined ? inline : args[++index];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) throw new CliError(`选项 --${name} 需要一个参数`);
    if (def.type === "multi") {
      const list = (result[def.key] as string[] | undefined) ?? [];
      list.push(value);
      result[def.key] = list;
    } else {
      result[def.key] = value;
    }
  }
  return result;
}

function flagString(flags: Record<string, unknown>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveHome(flags: Record<string, unknown>): string {
  const home = flagString(flags, "home");
  return home ? path.resolve(home) : resolveHomeDir();
}

function renderQr(url: string): void {
  console.log("也可以直接用飞书扫描二维码：\n");
  qrcode.generate(url, { small: true }, (output) => {
    console.log(output);
  });
}

async function createBotInteractive(homeDir: string): Promise<number> {
  console.log("未找到配置文件，先通过一条链接创建飞书机器人。\n");
  try {
    await runSetup(
      {
        homeDir,
        openBrowser: true,
      },
      {
        print: (line) => console.log(line),
        qr: renderQr,
      },
    );
    console.log("");
    return 0;
  } catch (error) {
    console.error(`\n❌ ${errorMessage(error)}`);
    return 1;
  }
}

async function commandSetup(args: string[]): Promise<number> {
  let flags: Record<string, string | boolean | string[]>;
  try {
    flags = parseFlags(args, SETUP_FLAGS);
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`❌ ${error.message}\n运行 \`pi-feishu --help\` 查看用法。`);
      return 2;
    }
    throw error;
  }
  const domainRaw = flagString(flags, "domain");
  if (domainRaw && domainRaw !== "feishu" && domainRaw !== "lark") {
    console.error("❌ --domain 只能是 feishu 或 lark");
    return 2;
  }
  const homeDir = resolveHome(flags);
  try {
    await runSetup(
      {
        homeDir,
        ...(flagString(flags, "name") ? { name: flagString(flags, "name") } : {}),
        ...(flagString(flags, "desc") ? { desc: flagString(flags, "desc") } : {}),
        ...(flagString(flags, "avatar") ? { avatar: flagString(flags, "avatar") } : {}),
        ...(domainRaw ? { domain: domainRaw as FeishuDomain } : {}),
        ...(flagString(flags, "appId") ? { appId: flagString(flags, "appId") } : {}),
        ...(flagString(flags, "appSecret") ? { appSecret: flagString(flags, "appSecret") } : {}),
        ...(flagString(flags, "defaultCwd") ? { defaultCwd: path.resolve(flagString(flags, "defaultCwd")!) } : {}),
        ...(Array.isArray(flags.allowedOpenIds) && flags.allowedOpenIds.length > 0
          ? { allowedOpenIds: flags.allowedOpenIds as string[] }
          : {}),
        openBrowser: flags.open === true,
        showQr: flags.noQr !== true,
        allowExisting: flags.allowExisting === true,
        force: flags.force === true,
      },
      {
        print: (line) => console.log(line),
        ...(flags.noQr === true ? {} : { qr: renderQr }),
      },
    );
    return 0;
  } catch (error) {
    console.error(`\n❌ ${errorMessage(error)}`);
    return 1;
  }
}

async function commandStart(args: string[]): Promise<number> {
  let flags: Record<string, string | boolean | string[]>;
  try {
    flags = parseFlags(args, START_FLAGS);
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`❌ ${error.message}\n运行 \`pi-feishu --help\` 查看用法。`);
      return 2;
    }
    throw error;
  }
  const homeDir = resolveHome(flags);
  const file = configFilePath(homeDir);
  if (!fs.existsSync(file)) {
    const code = await createBotInteractive(homeDir);
    if (code !== 0) return code;
  }

  try {
    ConfigStore.load(file);
  } catch (error) {
    console.error(`❌ ${errorMessage(error)}`);
    return 1;
  }

  const verbose = flags.verbose === true;
  const logger = createLogger({ level: verbose ? "debug" : "info" });
  const host = new PiFeishuHost({ homeDir, source: "cli", logger });
  const keepAlive = setInterval(() => undefined, 60_000);

  let stopping = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    clearInterval(keepAlive);
    console.log(`\n收到 ${reason}，正在停止 Pi 会话并断开飞书连接…`);
    await host.stop();
    console.log("已安全退出。");
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    void shutdown(signal).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const result = await host.start();
  if (!result.ok) {
    const runtime = host.runtime;
    if (result.reason === "blocked") {
      console.error(`\n❌ ${result.message}`);
      console.error(`   如果确认该实例已退出，可删除锁文件后重试：${gatewayLockPath(homeDir)}`);
    } else {
      console.error(`\n❌ 启动失败：${result.message}`);
      console.error("请检查：1) App ID / App Secret 是否正确；2) 是否已在飞书开放平台为应用启用「长连接」事件订阅；3) 网络是否可访问 open.feishu.cn。");
      console.error("可运行 `pi-feishu doctor` 进行诊断。");
    }
    clearInterval(keepAlive);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (runtime) await host.stop();
    process.exit(1);
  }

  const config = host.config;
  const runtime = host.runtime;
  if (!config || !runtime) {
    console.error("❌ 启动失败：内部状态异常。");
    clearInterval(keepAlive);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await host.stop();
    process.exit(1);
  }
  const botName = runtime.transport.botName ?? config.botName ?? "Pi 编程助手";
  console.log("");
  console.log(`✅ 机器人「${botName}」已上线，正在通过长连接监听消息。`);
  console.log(`   打开飞书对话：${botLink(config.appId, config.domain)}`);
  const effectiveCwd = gatewayCwd(config.defaultCwd, config.allowedRoots);
  console.log(`   默认工作目录：${effectiveCwd}${effectiveCwd !== config.defaultCwd ? `（配置的目录不可用，已选择备用路径）` : ""}`);
  console.log(`   默认模型：${config.defaultModel ? `${config.defaultModel.provider}/${config.defaultModel.id}` : "自动选择"}`);
  console.log("   在飞书里发送 /menu 打开交互菜单；按 Ctrl+C 停止。");
  console.log("");

  await new Promise<void>(() => undefined);
  return 0;
}

async function commandDoctor(args: string[]): Promise<number> {
  let flags: Record<string, string | boolean | string[]>;
  try {
    flags = parseFlags(args, DOCTOR_FLAGS);
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`❌ ${error.message}`);
      return 2;
    }
    throw error;
  }
  const homeDir = resolveHome(flags);
  const file = configFilePath(homeDir);
  let failures = 0;
  const report = (ok: boolean, label: string, detail?: string): void => {
    console.log(`${ok ? "✅" : "❌"} ${label}${detail ? `：${detail}` : ""}`);
    if (!ok) failures += 1;
  };

  console.log(`pi-feishu doctor（数据目录：${homeDir}）\n`);
  report(Number(process.versions.node.split(".")[0]) >= 22, "Node.js 版本", process.version);

  let store: ConfigStore;
  try {
    store = ConfigStore.load(file);
    report(true, "配置文件", file);
  } catch (error) {
    report(false, "配置文件", errorMessage(error));
    console.log("\n修复：运行 `pi-feishu setup` 创建机器人，或检查 config.json 格式。");
    return 1;
  }
  const config = store.data;
  console.log(`   App ID：${config.appId}（${config.domain}）`);

  try {
    const bot = await fetchBotInfo(config.appId, config.appSecret, config.domain);
    report(true, "飞书凭证与机器人", `${bot.name ?? "(未命名)"} · ${bot.openId ?? "open_id 未知"}`);
  } catch (error) {
    report(false, "飞书凭证与机器人", errorMessage(error));
  }

  const safeArgs = config.piArgs.map((arg) => (/^[-\w./:\\]+$/.test(arg) ? arg : JSON.stringify(arg)));
  const result = spawn.sync(config.piCommand, [...safeArgs, "--version"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
  if (result.status === 0) {
    report(true, "Pi 可执行文件", `${config.piCommand} · ${output}`);
  } else {
    report(false, "Pi 可执行文件", result.error ? result.error.message : output || `退出码 ${result.status}`);
    console.log("   修复：安装 Pi（见 https://pi.dev），或在 config.json 中设置 piCommand 为可执行文件路径。");
  }

  const cwdOk = validateDirectory(config.defaultCwd, { allowedRoots: config.allowedRoots }).ok;
  report(
    true,
    "初始默认工作目录",
    cwdOk ? config.defaultCwd : `${config.defaultCwd}（不可用，候选目录 ${gatewayCwd(undefined, config.allowedRoots)}）`,
  );

  const stateFile = stateFilePath(homeDir);
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { chats?: Record<string, unknown> };
      report(true, "状态文件", `${stateFile}（${Object.keys(parsed.chats ?? {}).length} 个聊天）`);
    } else {
      report(true, "状态文件", "尚未创建（首次使用后生成）");
    }
  } catch (error) {
    report(false, "状态文件", `${stateFile} 无法解析：${errorMessage(error)}`);
  }

  const lockFile = gatewayLockPath(homeDir);
  const holder = readGatewayLock(lockFile);
  if (holder && isProcessAlive(holder.pid)) {
    report(true, "运行中的机器人实例", `PID ${holder.pid}${holder.source ? ` · ${holder.source}` : ""}`);
  } else if (holder) {
    report(true, "运行中的机器人实例", `未运行（存在过期锁文件，可删除：${lockFile}）`);
  } else {
    report(true, "运行中的机器人实例", "未运行");
  }

  report(true, "限制设置", `allowedOpenIds=${config.allowedOpenIds.length || "未限制"} · allowedRoots=${config.allowedRoots.length || "未限制"}`);
  console.log("");
  if (failures === 0) {
    console.log("全部检查通过，可以运行 `pi-feishu start`。");
    return 0;
  }
  console.log(`有 ${failures} 项检查未通过，请按上面的提示修复。`);
  return 1;
}

async function main(argv: string[]): Promise<number> {
  if (argv.length === 0) return commandStart([]);
  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    printHelp();
    return 0;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    console.log(packageVersion());
    return 0;
  }
  switch (first) {
    case "start":
      return commandStart(argv.slice(1));
    case "setup":
      return commandSetup(argv.slice(1));
    case "doctor":
      return commandDoctor(argv.slice(1));
    default:
      console.error(`❌ 未知命令：${first}\n`);
      printHelp();
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exitCode = code;
  },
  (error) => {
    if (error instanceof SetupError) console.error(`❌ ${error.message}`);
    else console.error(`❌ 未处理的错误：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = 1;
  },
);
