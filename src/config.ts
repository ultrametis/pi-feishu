import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type FeishuDomain = "feishu" | "lark";

export interface ModelRef {
  provider: string;
  id: string;
}

export interface PiFeishuConfig {
  version: 1;
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  botName?: string;
  /** Default model applied to every newly created session and used when switching the active session. */
  defaultModel: ModelRef | null;
  /** Directory used for new sessions unless the chat already chose another one. */
  defaultCwd: string;
  /** When non-empty, only these Feishu open_ids may operate the bot. */
  allowedOpenIds: string[];
  /** When non-empty, working directories must resolve inside one of these roots. */
  allowedRoots: string[];
  /** Executable used to launch Pi RPC mode. Defaults to `pi` on PATH. */
  piCommand: string;
  /** Extra arguments prepended before `--mode rpc` (useful for wrappers or local scripts). */
  piArgs: string[];
  /** Maximum number of idle Pi subprocesses kept alive across sessions. */
  maxLiveSessions: number;
  /** Minimum interval between streaming card updates, in milliseconds. */
  streamIntervalMs: number;
  /** Whether thinking deltas are shown on the live card. */
  showThinking: boolean;
  /** Add a Typing reaction to the user's message while it is being processed (removed on completion, CrossMark on failure). */
  reactions: boolean;
  createdAt: string;
  updatedAt: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const DOMAINS: FeishuDomain[] = ["feishu", "lark"];

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_FEISHU_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".pi", "feishu");
}

export function configFilePath(homeDir = resolveHomeDir()): string {
  return path.join(homeDir, "config.json");
}

export function stateFilePath(homeDir = resolveHomeDir()): string {
  return path.join(homeDir, "state.json");
}

export function normalizeModelRef(value: unknown): ModelRef | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const id = typeof record.id === "string" ? record.id.trim() : "";
  return provider && id ? { provider, id } : null;
}

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeConfig(raw: unknown, defaults: { defaultCwd?: string; now?: string } = {}): PiFeishuConfig {
  if (!raw || typeof raw !== "object") throw new ConfigError("配置内容不是有效的 JSON 对象");
  const record = raw as Record<string, unknown>;
  const appId = typeof record.appId === "string" ? record.appId.trim() : "";
  const appSecret = typeof record.appSecret === "string" ? record.appSecret.trim() : "";
  if (!appId) throw new ConfigError("配置缺少 appId，请先运行 `pi-feishu setup`");
  if (!appSecret) throw new ConfigError("配置缺少 appSecret，请先运行 `pi-feishu setup`");

  const domain = DOMAINS.includes(record.domain as FeishuDomain) ? (record.domain as FeishuDomain) : "feishu";
  const now = defaults.now ?? new Date().toISOString();
  const defaultCwdRaw = typeof record.defaultCwd === "string" && record.defaultCwd.trim() ? record.defaultCwd.trim() : "";
  const defaultCwd = defaultCwdRaw ? path.resolve(defaultCwdRaw) : path.resolve(defaults.defaultCwd ?? process.cwd());

  const maxLiveRaw = typeof record.maxLiveSessions === "number" ? record.maxLiveSessions : Number(record.maxLiveSessions);
  const intervalRaw = typeof record.streamIntervalMs === "number" ? record.streamIntervalMs : Number(record.streamIntervalMs);
  const piCommand = typeof record.piCommand === "string" && record.piCommand.trim() ? record.piCommand.trim() : "pi";
  const piArgs = normalizeStringArray(record.piArgs);

  const config: PiFeishuConfig = {
    version: 1,
    appId,
    appSecret,
    domain,
    defaultModel: normalizeModelRef(record.defaultModel),
    defaultCwd,
    allowedOpenIds: normalizeStringArray(record.allowedOpenIds),
    allowedRoots: normalizeStringArray(record.allowedRoots),
    piCommand,
    piArgs,
    maxLiveSessions: Number.isFinite(maxLiveRaw) ? Math.max(1, Math.floor(maxLiveRaw)) : 4,
    streamIntervalMs: Number.isFinite(intervalRaw) ? Math.min(5000, Math.max(150, Math.floor(intervalRaw))) : 350,
    showThinking: record.showThinking === true,
    reactions: record.reactions !== false,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : now,
  };
  if (typeof record.botName === "string" && record.botName.trim()) config.botName = record.botName.trim();
  return config;
}

export function atomicWriteFileSync(file: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempFile, content, { encoding: "utf8", mode });
  try {
    fs.renameSync(tempFile, file);
  } catch (error) {
    // Windows can refuse to replace a file that another process briefly holds open.
    try {
      fs.copyFileSync(tempFile, file);
      fs.unlinkSync(tempFile);
    } catch {
      try {
        fs.unlinkSync(tempFile);
      } catch {
        // ignore cleanup failures
      }
      throw error;
    }
  }
  if (mode !== undefined && process.platform !== "win32") {
    try {
      fs.chmodSync(file, mode);
    } catch {
      // best effort
    }
  }
}

export function writeConfigFile(file: string, config: PiFeishuConfig): void {
  atomicWriteFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

export function loadConfigFile(file: string, options: { now?: string } = {}): PiFeishuConfig {
  if (!fs.existsSync(file)) {
    throw new ConfigError(`未找到配置文件：${file}。请先运行 \`pi-feishu setup\` 创建飞书机器人。`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new ConfigError(`配置文件不是有效的 JSON：${file}（${error instanceof Error ? error.message : String(error)}）`);
  }
  return normalizeConfig(raw, { now: options.now });
}

/** Mutable in-memory config backed by a JSON file. */
export class ConfigStore {
  constructor(
    readonly file: string,
    private current: PiFeishuConfig,
    private readonly onSave?: (config: PiFeishuConfig) => void,
  ) {}

  static load(file: string, options: { now?: string; onSave?: (config: PiFeishuConfig) => void } = {}): ConfigStore {
    return new ConfigStore(file, loadConfigFile(file, { now: options.now }), options.onSave);
  }

  get data(): PiFeishuConfig {
    return this.current;
  }

  save(): void {
    this.current.updatedAt = new Date().toISOString();
    writeConfigFile(this.file, this.current);
    this.onSave?.(this.current);
  }

  replace(next: PiFeishuConfig): void {
    this.current = next;
    this.save();
  }
}

export function configViewForDisplay(config: PiFeishuConfig): string {
  return `appId=${config.appId} domain=${config.domain} defaultCwd=${config.defaultCwd} defaultModel=${
    config.defaultModel ? `${config.defaultModel.provider}/${config.defaultModel.id}` : "(auto)"
  }`;
}
