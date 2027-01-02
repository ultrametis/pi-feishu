import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stateFilePath } from "../src/config.js";
import { StateStore } from "../src/state.js";
import type { RunSnapshot } from "../src/pi/run-state.js";
import { emitTextRun, createTestWorld, type TestWorld } from "./helpers/world.js";

let worlds: TestWorld[] = [];
afterEach(() => {
  for (const world of worlds) world.cleanup();
  worlds = [];
});

function makeWorld(...args: Parameters<typeof createTestWorld>): TestWorld {
  const world = createTestWorld(...args);
  worlds.push(world);
  return world;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("AgentManager", () => {
  it("creates a session, starts Pi lazily, applies the default model and streams a run", async () => {
    const world = makeWorld({
      behavior: {
        onPrompt: (proc) => emitTextRun(proc, "hello world", { chunks: ["hello ", "world"] }),
      },
    });
    const chat = world.manager.ensureChat("chat-1", "p2p");
    const record = world.manager.createSession("chat-1");
    expect(record.name).toContain("project-alpha");
    expect(record.cwd).toBe(world.projectDir);
    expect(record.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(world.fake.instances).toHaveLength(0); // lazy: no process until first prompt

    const updates: RunSnapshot[] = [];
    let finished: RunSnapshot | undefined;
    const result = await world.manager.prompt("chat-1", record.id, "hi", undefined, {
      onUpdate: (snapshot) => updates.push({ ...snapshot }),
      onFinish: (snapshot) => {
        finished = snapshot;
      },
    });
    expect(result.disposition).toBe("started");
    expect(finished?.phase).toBe("done");
    expect(finished?.answer).toBe("hello world");
    expect(finished?.usage?.totalTokens).toBe(150);
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.at(-1)?.answer).toBe("hello world");

    const proc = world.fake.instances[0]!;
    expect(proc.options.cwd).toBe(world.projectDir);
    expect(proc.options.args).toEqual(["--mode", "rpc", "--name", record.name]);
    expect(proc.options.env?.PI_FEISHU_CHILD).toBe("1");
    expect(proc.requests.map((request) => request.type)).toEqual(["get_state", "set_model", "prompt"]);
    expect(record.piSessionFile).toContain(".jsonl");
    expect(record.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(record.messageCount).toBe(1);
    expect(world.manager.isRunning(record.id)).toBe(false);
    expect(world.manager.isLive(record.id)).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(world.configFile.replace("config.json", "state.json"), "utf8"));
    expect(persisted.chats["chat-1"].sessions[0].piSessionFile).toBe(record.piSessionFile);
    expect(chat.activeSessionId).toBe(record.id);
  });

  it("queues follow-ups while a run is active and reports them as notes", async () => {
    const world = makeWorld();
    const record = world.manager.createSession("chat-1");
    const updates: RunSnapshot[] = [];
    let finished: RunSnapshot | undefined;
    await world.manager.prompt("chat-1", record.id, "first", undefined, {
      onUpdate: (snapshot) => updates.push({ ...snapshot }),
      onFinish: (snapshot) => {
        finished = snapshot;
      },
    });
    expect(world.manager.isRunning(record.id)).toBe(true);
    const proc = world.fake.instances[0]!;
    const follow = await world.manager.followUp("chat-1", record.id, "second");
    expect(follow.disposition).toBe("queued");
    expect(proc.requests.at(-1)).toMatchObject({ type: "follow_up", message: "second" });
    // Prompting through the running path also falls back to follow_up.
    const queued = await world.manager.prompt("chat-1", record.id, "third");
    expect(queued.disposition).toBe("queued");
    expect(world.manager.getRunSnapshot(record.id)?.notes.some((note) => note.includes("third"))).toBe(true);

    emitTextRun(proc, "done");
    expect(finished?.phase).toBe("done");
    expect(finished?.notes.length).toBeGreaterThanOrEqual(2);
    expect(world.manager.isRunning(record.id)).toBe(false);
  });

  it("finishes immediately when a prompt is handled by an extension command", async () => {
    const world = makeWorld({ behavior: { promptDisposition: "handled" } });
    const record = world.manager.createSession("chat-1");
    let finished: RunSnapshot | undefined;
    const result = await world.manager.prompt("chat-1", record.id, "/ext-cmd", undefined, {
      onFinish: (snapshot) => {
        finished = snapshot;
      },
    });
    expect(result.disposition).toBe("handled");
    expect(finished?.phase).toBe("done");
    expect(finished?.statusText).toBe("命令已执行");
    expect(world.manager.isRunning(record.id)).toBe(false);
  });

  it("aborts a running session and reports the aborted snapshot", async () => {
    const world = makeWorld({
      behavior: {
        onAbort: (proc) => {
          proc.emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } });
          proc.emit({ type: "agent_settled", aborted: true });
        },
      },
    });
    const record = world.manager.createSession("chat-1");
    let finished: RunSnapshot | undefined;
    await world.manager.prompt("chat-1", record.id, "slow task", undefined, {
      onFinish: (snapshot) => {
        finished = snapshot;
      },
    });
    expect(world.manager.abort(record.id)).toBe(true);
    await waitUntil(() => finished !== undefined);
    expect(finished?.phase).toBe("aborted");
    expect(finished?.aborted).toBe(true);
    expect(world.fake.instances[0]!.requests.some((request) => request.type === "abort")).toBe(true);
    expect(world.manager.abort(record.id)).toBe(false);
  });

  it("switches models through RPC and restores the previous model on failure", async () => {
    const world = makeWorld();
    const record = world.manager.createSession("chat-1");
    await world.manager.setSessionModel("chat-1", record.id, { provider: "openai", id: "gpt-5" });
    expect(record.model).toEqual({ provider: "openai", id: "gpt-5" });
    const proc = world.fake.instances[0]!;
    expect(proc.state.model?.id).toBe("gpt-5");
    expect(proc.requests.filter((request) => request.type === "set_model").at(-1)).toMatchObject({
      type: "set_model",
      provider: "openai",
      modelId: "gpt-5",
    });
    await expect(world.manager.setSessionModel("chat-1", record.id, { provider: "nope", id: "missing" })).rejects.toThrow(/Model not found/);
    expect(record.model).toEqual({ provider: "openai", id: "gpt-5" });

    // A new session still follows the configured default (unchanged here: anthropic/claude-sonnet).
    const second = world.manager.createSession("chat-1");
    expect(second.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
  });

  it("refuses model or cwd changes while a run is active", async () => {
    const world = makeWorld();
    const record = world.manager.createSession("chat-1");
    await world.manager.prompt("chat-1", record.id, "running");
    await expect(world.manager.setSessionModel("chat-1", record.id, { provider: "openai", id: "gpt-5" })).rejects.toThrow(/正在运行/);
    await expect(world.manager.changeCwd("chat-1", world.projectDir2)).rejects.toThrow(/正在运行/);
  });

  it("changes cwd, stops the idle Pi process and resumes the same Pi session file on the next prompt", async () => {
    const world = makeWorld({
      behavior: {
        onPrompt: (proc) => emitTextRun(proc, "ok"),
      },
    });
    const record = world.manager.createSession("chat-1");
    await world.manager.prompt("chat-1", record.id, "first");
    const firstProc = world.fake.instances[0]!;
    const sessionFile = record.piSessionFile;
    expect(sessionFile).toBeTruthy();

    await world.manager.changeCwd("chat-1", world.projectDir2);
    expect(firstProc.stopCount).toBe(1);
    expect(world.manager.isLive(record.id)).toBe(false);
    expect(record.cwd).toBe(world.projectDir2);
    expect(world.manager.ensureChat("chat-1").lastCwd).toBe(world.projectDir2);

    await world.manager.prompt("chat-1", record.id, "second");
    const secondProc = world.fake.instances[1]!;
    expect(secondProc.options.cwd).toBe(world.projectDir2);
    expect(secondProc.options.args).toEqual(["--mode", "rpc", "--session", sessionFile]);
    // A resumed process has no --name flag, so the manager restores the display name over RPC.
    expect(secondProc.requests.map((request) => request.type)).toEqual(["get_state", "set_model", "set_session_name", "prompt"]);
    expect(secondProc.state.sessionName).toBe(record.name);
    expect(record.messageCount).toBe(2);
  });

  it("uses the chat default directory when there is no active session", async () => {
    const world = makeWorld();
    world.manager.ensureChat("chat-x");
    const result = await world.manager.changeCwd("chat-x", world.projectDir2);
    expect(result).toBeUndefined();
    expect(world.manager.ensureChat("chat-x").lastCwd).toBe(world.projectDir2);
    const record = world.manager.createSession("chat-x");
    expect(record.cwd).toBe(world.projectDir2);
  });

  it("evicts the least recently used idle session when maxLiveSessions is exceeded", async () => {
    const world = makeWorld({
      maxLiveSessions: 1,
      behavior: {
        onPrompt: (proc) => emitTextRun(proc, "ok"),
      },
    });
    const first = world.manager.createSession("chat-1");
    await world.manager.prompt("chat-1", first.id, "one");
    const firstProc = world.fake.instances[0]!;
    const firstSessionFile = first.piSessionFile;

    const second = world.manager.createSession("chat-1");
    await world.manager.prompt("chat-1", second.id, "two");
    expect(world.manager.liveCount()).toBe(1);
    expect(firstProc.stopCount).toBe(1);
    expect(world.manager.isLive(first.id)).toBe(false);
    expect(world.manager.isLive(second.id)).toBe(true);

    world.manager.switchSession("chat-1", first.id);
    await world.manager.prompt("chat-1", first.id, "one again");
    expect(world.manager.liveCount()).toBe(1);
    expect(world.fake.instances).toHaveLength(3);
    expect(world.fake.instances[2]!.options.args).toContain("--session");
    expect(world.fake.instances[2]!.options.args).toContain(firstSessionFile);
    expect(first.messageCount).toBe(2);
  });

  it("lists models from the active session, or from a temporary process when none exists", async () => {
    const world = makeWorld();
    const tempModels = await world.manager.listModels("chat-1");
    expect(tempModels.length).toBe(4);
    expect(world.fake.instances[0]!.options.args).toContain("--no-session");
    expect(world.fake.instances[0]!.stopCount).toBe(1);

    const record = world.manager.createSession("chat-1");
    const models = await world.manager.listModels("chat-1", record.id);
    expect(models.map((model) => `${model.provider}/${model.id}`)).toContain("google/gemini-3-pro");
    expect(world.manager.isLive(record.id)).toBe(true);
  });

  it("fails the active run when the Pi process crashes unexpectedly", async () => {
    const world = makeWorld();
    const record = world.manager.createSession("chat-1");
    let finished: RunSnapshot | undefined;
    await world.manager.prompt("chat-1", record.id, "work", undefined, {
      onFinish: (snapshot) => {
        finished = snapshot;
      },
    });
    const proc = world.fake.instances[0]!;
    proc.crash(137, "SIGKILL");
    expect(finished?.phase).toBe("error");
    expect(finished?.error).toMatch(/Pi 进程意外退出/);
    expect(world.manager.isLive(record.id)).toBe(false);
    expect(world.manager.isRunning(record.id)).toBe(false);

    // The next prompt starts a fresh process (in this fake, --session args still carry the saved file).
    (world.fake.behavior as { onPrompt?: (p: typeof proc) => void }).onPrompt = (p) => emitTextRun(p, "recovered");
    await world.manager.prompt("chat-1", record.id, "again");
    expect(world.fake.instances).toHaveLength(2);
    expect(world.fake.instances[1]!.options.args).toContain("--session");
  });

  it("renames and deletes sessions, stopping their process and selecting a fallback active session", async () => {
    const world = makeWorld({
      behavior: {
        onPrompt: (proc) => emitTextRun(proc, "ok"),
      },
    });
    const first = world.manager.createSession("chat-1");
    const second = world.manager.createSession("chat-1");
    await world.manager.prompt("chat-1", second.id, "hi");
    const secondProc = world.fake.instances[0]!;

    await world.manager.renameSession("chat-1", second.id, "  我的任务  ");
    expect(second.name).toBe("我的任务");
    expect(secondProc.state.sessionName).toBe("我的任务");
    await expect(world.manager.renameSession("chat-1", second.id, "   ")).rejects.toThrow(/不能为空/);

    const removed = await world.manager.deleteSession("chat-1", second.id);
    expect(removed).toBe(true);
    expect(secondProc.stopCount).toBe(1);
    const chat = world.manager.ensureChat("chat-1");
    expect(chat.sessions.map((session) => session.id)).toEqual([first.id]);
    expect(chat.activeSessionId).toBe(first.id);
    expect(chat.lastCwd).toBe(first.cwd);
    expect(await world.manager.deleteSession("chat-1", "missing")).toBe(false);
  });

  it("rejects prompts for an unavailable default model", async () => {
    const world = makeWorld({ defaultModel: { provider: "ghost", id: "missing" } });
    const record = world.manager.createSession("chat-1");
    await expect(world.manager.prompt("chat-1", record.id, "hi")).rejects.toThrow(/无法使用模型 ghost\/missing/);
    expect(world.manager.liveCount()).toBe(0);
    expect(world.fake.instances[0]!.stopCount).toBe(1);
  });

  it("evicts excess processes once simultaneous runs settle", async () => {
    const world = makeWorld({ maxLiveSessions: 1 });
    for (const chat of ["a", "b"]) {
      await world.manager.prompt(chat, world.manager.createSession(chat).id, "hi");
    }
    expect(world.manager.liveCount()).toBe(2);
    for (const proc of world.fake.instances) emitTextRun(proc, "done");
    expect(world.manager.liveCount()).toBe(1);
    expect(world.fake.instances.filter(p => p.alive)).toHaveLength(1);
  });

  it("blocks delayed prompts and model probes after shutdown", async () => {
    const world = makeWorld();
    const session = world.manager.createSession("a");
    await world.manager.shutdown();
    await expect(world.manager.prompt("a", session.id, "late")).rejects.toThrow("关闭");
    await expect(world.manager.listModels("b")).rejects.toThrow("关闭");
    expect(world.fake.instances).toHaveLength(0);
  });

  it("falls back only within allowed roots and refuses to launch when all are unavailable", async () => {
    const world = makeWorld();
    const record = world.manager.createSession("a");
    const missing = path.join(world.dir, "missing");
    record.cwd = missing;
    world.configStore.data.allowedRoots = [missing, world.projectDir2];
    await world.manager.prompt("a", record.id, "hi");
    expect(world.fake.instances[0]!.options.cwd).toBe(world.projectDir2);
    world.configStore.data.allowedRoots = [missing];
    const other = world.manager.createSession("b");
    await expect(world.manager.prompt("b", other.id, "hi")).rejects.toThrow("目录不存在");
    expect(world.fake.instances).toHaveLength(1);
  });

  it("falls back to the home directory when a persisted session cwd was deleted", async () => {
    const world = makeWorld({ behavior: { onPrompt: (proc) => emitTextRun(proc, "ok") } });
    const session = world.manager.createSession("chat-2");
    const deleted = path.join(world.dir, "pi-plugin-deleted");
    session.cwd = deleted;
    world.manager.ensureChat("chat-2").lastCwd = deleted;
    world.stateStore.save();

    await world.manager.prompt("chat-2", session.id, "hi");
    expect(session.cwd).toBe(os.homedir());
    expect(world.manager.ensureChat("chat-2").lastCwd).toBe(os.homedir());
    expect(world.fake.instances).toHaveLength(1);
    expect(world.fake.instances[0]!.options.cwd).toBe(os.homedir());
    expect(world.logs.some((line) => line.includes("已回退到主目录"))).toBe(true);

    const reloaded = new StateStore(stateFilePath(world.home));
    expect(reloaded.getChat("chat-2")?.sessions[0]?.cwd).toBe(os.homedir());
    expect(reloaded.getChat("chat-2")?.lastCwd).toBe(os.homedir());
  });

  it("falls back to home for new chats and sessions when config.defaultCwd was deleted", async () => {
    const world = makeWorld({ behavior: { onPrompt: (proc) => emitTextRun(proc, "ok") } });
    const deleted = path.join(world.dir, "pi-plugin-deleted");
    world.configStore.data.defaultCwd = deleted;
    world.configStore.save();

    const chat = world.manager.ensureChat("fresh-chat");
    expect(chat.lastCwd).toBe(os.homedir());
    const record = world.manager.createSession("fresh-chat");
    expect(record.cwd).toBe(os.homedir());
    expect(record.name).toContain(path.basename(os.homedir()));
  });

  it("surfaces process spawn failures without leaving a live entry behind", async () => {
    const world = makeWorld({ behavior: { failStart: "spawn pi ENOENT" } });
    const record = world.manager.createSession("chat-1");
    await expect(world.manager.prompt("chat-1", record.id, "hi")).rejects.toThrow(/spawn pi ENOENT/);
    expect(world.manager.liveCount()).toBe(0);
    expect(world.manager.isRunning(record.id)).toBe(false);
  });

  it("compacts context and auto-selects a model when no default is configured", async () => {
    const world = makeWorld({ defaultModel: null });
    const record = world.manager.createSession("chat-1");
    expect(record.model).toBeUndefined();
    await world.manager.compact("chat-1", record.id);
    const proc = world.fake.instances[0]!;
    expect(proc.requests.map((request) => request.type)).toContain("compact");
    expect(proc.requests.map((request) => request.type)).not.toContain("set_model");
    // ensureLive picked up the model Pi reported for the fresh session.
    expect(record.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });

    (world.fake.behavior as { onPrompt?: (p: typeof proc) => void }).onPrompt = (p) => emitTextRun(p, "done");
    await world.manager.prompt("chat-1", record.id, "go");
    await expect(world.manager.compact("chat-1", record.id)).resolves.toBeUndefined();
  });

  it("ends active runs cleanly on shutdown and stops every process", async () => {
    const world = makeWorld();
    const record = world.manager.createSession("chat-1");
    let finished: RunSnapshot | undefined;
    await world.manager.prompt("chat-1", record.id, "long", undefined, {
      onFinish: (snapshot) => {
        finished = snapshot;
      },
    });
    const proc = world.fake.instances[0]!;
    await world.manager.shutdown();
    expect(finished?.phase).toBe("error");
    expect(finished?.error).toContain("网关正在关闭");
    expect(proc.stopCount).toBe(1);
    expect(world.manager.liveCount()).toBe(0);
  });
});
