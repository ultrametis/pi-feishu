import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, ConfigStore, configFilePath, loadConfigFile, normalizeConfig, resolveHomeDir, stateFilePath } from "../src/config.js";
import { StateStore, getActiveSession, getValidPending, nextSessionId, recentDirectories, sortSessionsByRecent, type ChatState } from "../src/state.js";
import { parseCommand } from "../src/feishu/commands.js";
import { filterModels } from "../src/feishu/gateway.js";
import { detectImageMime, LarkTransport } from "../src/feishu/lark-transport.js";
import { formatDuration, formatTokens, inlineCode, isPathInside, resolveUserPath, shortenPath, truncateInline, truncateText, validateDirectory } from "../src/util/text.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "pi-feishu-unit-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("parseCommand", () => {
  it("recognises English slash commands, aliases and arguments", () => {
    expect(parseCommand("/menu")).toEqual({ name: "menu", args: "" });
    expect(parseCommand("/start")).toEqual({ name: "menu", args: "" });
    expect(parseCommand("/help")).toEqual({ name: "help", args: "" });
    expect(parseCommand("/NEW 我的任务")).toEqual({ name: "new", args: "我的任务" });
    expect(parseCommand("／model gpt-5 high")).toEqual({ name: "model", args: "gpt-5 high" });
    expect(parseCommand("/switch #2")).toEqual({ name: "switch", args: "#2" });
    expect(parseCommand("  /stop  ")).toEqual({ name: "stop", args: "" });
    expect(parseCommand("/delete s-abc123")).toEqual({ name: "delete", args: "s-abc123" });
    expect(parseCommand("/rename 新名称")).toEqual({ name: "rename", args: "新名称" });
    expect(parseCommand("/cwd C:\\work\\project")).toEqual({ name: "cwd", args: "C:\\work\\project" });
    expect(parseCommand("/cancel")).toEqual({ name: "cancel", args: "" });
    expect(parseCommand("/compact")).toEqual({ name: "compact", args: "" });
    expect(parseCommand("/new\n多行名称")).toEqual({ name: "new", args: "多行名称" });
  });

  it("recognises Chinese aliases with optional arguments", () => {
    expect(parseCommand("菜单")).toEqual({ name: "menu", args: "" });
    expect(parseCommand("帮助")).toEqual({ name: "help", args: "" });
    expect(parseCommand("会话列表")).toEqual({ name: "sessions", args: "" });
    expect(parseCommand("新会话 我的任务")).toEqual({ name: "new", args: "我的任务" });
    expect(parseCommand("重命名：新名字")).toEqual({ name: "rename", args: "新名字" });
    expect(parseCommand("模型 gpt")).toEqual({ name: "model", args: "gpt" });
    expect(parseCommand("目录 /tmp")).toEqual({ name: "cwd", args: "/tmp" });
    expect(parseCommand("停止")).toEqual({ name: "stop", args: "" });
    expect(parseCommand("状态")).toEqual({ name: "status", args: "" });
    expect(parseCommand("取消")).toEqual({ name: "cancel", args: "" });
    expect(parseCommand("压缩上下文")).toEqual({ name: "compact", args: "" });
    expect(parseCommand("  new 会话 ")).toBeNull(); // no English alias words
  });

  it("leaves normal prompts and unknown slash commands for Pi", () => {
    expect(parseCommand("帮我重构这个模块")).toBeNull();
    expect(parseCommand("状态怎么样")).toBeNull();
    expect(parseCommand("/skill:my-skill arg")).toBeNull();
    expect(parseCommand("/my-extension-command")).toBeNull();
    expect(parseCommand("/")).toBeNull();
    expect(parseCommand("")).toBeNull();
    expect(parseCommand("//menu")).toBeNull();
  });
});

describe("config", () => {
  it("normalises defaults, arrays, clamps and optional fields", () => {
    const config = normalizeConfig(
      {
        appId: " cli_x ",
        appSecret: " sec ",
        domain: "weird",
        defaultModel: { provider: " openai ", id: " gpt-5 " },
        allowedOpenIds: [" ou_1 ", "", 5],
        allowedRoots: "not-an-array",
        piCommand: "  ",
        piArgs: ["--foo", 1, "bar"],
        maxLiveSessions: 0,
        streamIntervalMs: 20,
        showThinking: "yes",
      },
      { defaultCwd: "/tmp/base", now: "2027-01-02T00:00:00.000Z" },
    );
    expect(config).toMatchObject({
      version: 1,
      appId: "cli_x",
      appSecret: "sec",
      domain: "feishu",
      defaultModel: { provider: "openai", id: "gpt-5" },
      allowedOpenIds: ["ou_1"],
      allowedRoots: [],
      piCommand: "pi",
      piArgs: ["--foo", "bar"],
      maxLiveSessions: 1,
      streamIntervalMs: 150,
      showThinking: false,
      createdAt: "2027-01-02T00:00:00.000Z",
    });
    expect(path.resolve(config.defaultCwd)).toBe(path.resolve(process.cwd(), "/tmp/base"));
  });

  it("rejects missing credentials and invalid JSON with ConfigError", () => {
    expect(() => normalizeConfig({ appSecret: "x" })).toThrow(ConfigError);
    expect(() => normalizeConfig({ appId: "x" })).toThrow(/appSecret/);
    expect(() => normalizeConfig(null)).toThrow(ConfigError);
    const dir = tempDir();
    expect(() => loadConfigFile(path.join(dir, "missing.json"))).toThrow(/未找到配置文件/);
    const broken = path.join(dir, "broken.json");
    fs.writeFileSync(broken, "{ nope");
    expect(() => loadConfigFile(broken)).toThrow(/不是有效的 JSON/);
  });

  it("loads, updates and persists config through ConfigStore", () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "config.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ appId: "cli_a", appSecret: "s", defaultCwd: dir, unknownField: true }));
    const store = ConfigStore.load(file);
    expect(store.data.appId).toBe("cli_a");
    expect((store.data as unknown as Record<string, unknown>).unknownField).toBeUndefined();
    store.data.defaultModel = { provider: "openai", id: "gpt-5" };
    store.data.allowedOpenIds = ["ou_1"];
    store.save();
    const reloaded = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(reloaded.defaultModel).toEqual({ provider: "openai", id: "gpt-5" });
    expect(reloaded.allowedOpenIds).toEqual(["ou_1"]);
    expect(fs.existsSync(configFilePath(dir))).toBe(false);
    expect(stateFilePath(dir)).toBe(path.join(dir, "state.json"));
  });

  it("resolves the data directory from PI_FEISHU_HOME", () => {
    expect(resolveHomeDir({ PI_FEISHU_HOME: "C:\\custom\\pi" } as NodeJS.ProcessEnv)).toBe(path.resolve("C:\\custom\\pi"));
    expect(resolveHomeDir({} as NodeJS.ProcessEnv)).toBe(path.join(os.homedir(), ".pi", "feishu"));
  });
});

describe("StateStore", () => {
  it("persists chats/sessions, reloads them, and computes recent ordering + recent directories", () => {
    const dir = tempDir();
    const file = path.join(dir, "state.json");
    const store = new StateStore(file);
    const chat = store.ensureChat("oc_1", { defaultCwd: dir, chatType: "p2p" });
    expect(chat.activeSessionId).toBeNull();
    const now = Date.now();
    chat.sessions = [
      { id: "s-aaa", name: "A", cwd: path.join(dir, "a"), createdAt: now, updatedAt: now - 100, messageCount: 2, model: { provider: "openai", id: "gpt-5" } },
      { id: "s-bbb", name: "B", cwd: path.join(dir, "b"), createdAt: now, updatedAt: now, messageCount: 0, piSessionFile: "x.jsonl" },
      { id: "s-ccc", name: "C", cwd: path.join(dir, "a"), createdAt: now, updatedAt: now - 50, messageCount: 1 },
    ];
    chat.activeSessionId = "s-bbb";
    chat.lastCwd = path.join(dir, "b");
    store.save();

    const reloaded = new StateStore(file);
    const loaded = reloaded.getChat("oc_1")!;
    expect(loaded.chatType).toBe("p2p");
    expect(loaded.sessions).toHaveLength(3);
    expect(getActiveSession(loaded)?.id).toBe("s-bbb");
    expect(loaded.sessions[0]!.model).toEqual({ provider: "openai", id: "gpt-5" });
    expect(sortSessionsByRecent(loaded.sessions).map((session) => session.id)).toEqual(["s-bbb", "s-ccc", "s-aaa"]);
    expect(recentDirectories(loaded, dir, 5)).toEqual([path.join(dir, "b"), path.join(dir, "a"), dir]);
    expect(nextSessionId(loaded, () => 0)).toMatch(/^s-[0-9a-f]{6}$/);
    expect(reloaded.getChat("missing")).toBeUndefined();
  });

  it("drops expired pending input when loading and validates pending shape", () => {
    const dir = tempDir();
    const file = path.join(dir, "state.json");
    const future = Date.now() + 60_000;
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        chats: {
          c1: { chatId: "c1", activeSessionId: null, lastCwd: dir, sessions: [], pending: { kind: "cwd", operatorId: "ou_1", createdAt: Date.now(), expiresAt: future } },
          c2: { chatId: "c2", activeSessionId: null, lastCwd: dir, sessions: [], pending: { kind: "bogus", operatorId: "ou_1", createdAt: 1, expiresAt: future } },
        },
      }),
    );
    const store = new StateStore(file);
    const c1 = store.getChat("c1")!;
    expect(getValidPending(c1)).toMatchObject({ kind: "cwd", operatorId: "ou_1" });
    expect(store.getChat("c2")!.pending).toBeUndefined();
    c1.pending!.expiresAt = Date.now() - 1;
    expect(getValidPending(c1)).toBeUndefined();
    expect(c1.pending).toBeUndefined();
  });

  it("backs up a corrupt state file and starts empty", () => {
    const dir = tempDir();
    const file = path.join(dir, "state.json");
    fs.writeFileSync(file, "not json");
    const logged: string[] = [];
    const logger = { debug() {}, info() {}, warn(message: string) { logged.push(message); }, error() {} };
    const store = new StateStore(file, logger);
    expect(Object.keys(store.chats)).toHaveLength(0);
    expect(logged.join("\n")).toContain("状态文件损坏");
    expect(fs.readdirSync(dir).some((name) => name.startsWith("state.json.corrupt-"))).toBe(true);
  });

  it("rejects malformed sessions defensively on load", () => {
    const dir = tempDir();
    const file = path.join(dir, "state.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        chats: {
          c1: {
            chatId: "c1",
            activeSessionId: "s-missing",
            lastCwd: dir,
            sessions: [null, { id: "s-ok", cwd: dir, name: "", createdAt: 5 }, { name: "no-id" }],
          },
        },
      }),
    );
    const store = new StateStore(file);
    const chat = store.getChat("c1")!;
    expect(chat.sessions).toHaveLength(1);
    expect(chat.sessions[0]).toMatchObject({ id: "s-ok", name: "s-ok", messageCount: 0 });
    expect(chat.activeSessionId).toBeNull();
  });
});

describe("text utilities", () => {
  it("truncates, formats and resolves user paths", () => {
    expect(truncateInline("  a\n b  ", 10)).toBe("a b");
    expect(truncateInline("abcdef", 4)).toBe("abc…");
    expect(truncateText("abcdef", 4)).toBe("abc…");
    expect(truncateText("abc", 10)).toBe("abc");
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(125_000)).toBe("2m5s");
    expect(formatTokens(500)).toBe("500");
    expect(formatTokens(1500)).toBe("1.5k");
    expect(formatTokens(2_000_000)).toBe("2.0M");
    expect(inlineCode("a`b")).toBe("`a'b`");
    expect(shortenPath("C:\\Users\\me\\projects\\alpha\\beta", 18)).toContain("…");
    expect(shortenPath("C:\\Users\\me\\projects\\alpha\\beta", 18)).toContain("beta");
    expect(shortenPath("short", 20)).toBe("short");
    expect(resolveUserPath("~/x", "/base", "/home/me")).toBe(path.resolve("/home/me/x"));
    expect(resolveUserPath('"rel"', "/base")).toBe(path.resolve("/base/rel"));
    expect(() => resolveUserPath("  ", "/base")).toThrow(/不能为空/);
    expect(isPathInside("/a/b", "/a")).toBe(true);
    expect(isPathInside("/a", "/a")).toBe(true);
    expect(isPathInside("/ab", "/a")).toBe(false);
  });

  it("validates directories and enforces allowedRoots with symlinks resolved", () => {
    const dir = tempDir();
    const child = path.join(dir, "child");
    const sibling = tempDir("pi-feishu-sibling-");
    fs.mkdirSync(child);
    const file = path.join(dir, "file.txt");
    fs.writeFileSync(file, "x");
    expect(validateDirectory(dir)).toEqual({ ok: true, resolved: fs.realpathSync(dir) });
    expect(validateDirectory(path.join(dir, "missing")).ok).toBe(false);
    expect(validateDirectory(file).error).toContain("不是一个目录");
    expect(validateDirectory(sibling, { allowedRoots: [dir] }).error).toContain("不在允许范围内");
    expect(validateDirectory(child, { allowedRoots: [dir] }).ok).toBe(true);
    expect(validateDirectory(dir, { allowedRoots: [path.join(dir, "missing-root")] }).ok).toBe(false);
  });

  it("extracts plain text recursively from cards for tests", async () => {
    const { cardPlain } = await import("./helpers/fake-transport.js");
    expect(cardPlain({ header: { title: { content: "标题" } }, elements: [{ text: { content: "正文" } }, { actions: [{ text: { content: "按钮" } }] }] })).toBe("标题\n正文\n按钮");
    expect(cardPlain(undefined)).toBe("");
  });
});

describe("Feishu helpers", () => {
  it("filters models by exact provider/id, exact id, then token matching", () => {
    const models = [
      { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
      { provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
      { provider: "openai", id: "gpt-5", name: "GPT-5" },
    ];
    expect(filterModels(models, "openai/gpt-5").map((model) => model.id)).toEqual(["gpt-5"]);
    expect(filterModels(models, "claude-haiku").map((model) => model.id)).toEqual(["claude-haiku"]);
    expect(filterModels(models, "claude").map((model) => model.id)).toEqual(["claude-sonnet", "claude-haiku"]);
    expect(filterModels(models, "openai 5").map((model) => model.id)).toEqual(["gpt-5"]);
    expect(filterModels(models, "zzz")).toEqual([]);
    expect(filterModels(models, "")).toHaveLength(3);
  });

  it("constructs the real SDK-backed transport with our safety options and disconnects safely before connect", async () => {
    const transport = new LarkTransport({ appId: "cli_x", appSecret: "secret", domain: "feishu" });
    expect(transport.botName).toBeUndefined();
    await expect(transport.disconnect()).resolves.toBeUndefined();
    const lark = new LarkTransport({ appId: "cli_lark", appSecret: "secret", domain: "lark" });
    await expect(lark.disconnect()).resolves.toBeUndefined();
  });

  it("detects image MIME types from magic bytes", () => {
    expect(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMime(Buffer.from("GIF89a", "ascii"))).toBe("image/gif");
    expect(detectImageMime(Buffer.from("RIFFxxxxWEBP", "ascii"))).toBe("image/webp");
    expect(detectImageMime(Buffer.from("unknown"))).toBe("image/png");
  });
});

describe("ChatState extras", () => {
  it("finds active sessions and dedupes directories case-insensitively on Windows", () => {
    const dir = tempDir();
    const now = Date.now();
    const chat: ChatState = {
      chatId: "c",
      activeSessionId: "s-1",
      lastCwd: path.join(dir, "A"),
      sessions: [
        { id: "s-1", name: "one", cwd: path.join(dir, "A"), createdAt: now, updatedAt: now, messageCount: 0 },
        { id: "s-2", name: "two", cwd: path.join(dir, "a"), createdAt: now, updatedAt: now - 1, messageCount: 0 },
      ],
    };
    const dirs = recentDirectories(chat, dir, 5);
    const normalized = dirs.map((entry) => (process.platform === "win32" ? entry.toLowerCase() : entry));
    expect(new Set(normalized).size).toBe(dirs.length);
    expect(getActiveSession(chat)?.id).toBe("s-1");
    chat.activeSessionId = "missing";
    expect(getActiveSession(chat)).toBeUndefined();
  });
});
