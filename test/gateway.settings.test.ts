import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cardText, cardTitle } from "./helpers/fake-transport.js";
import { buttons, click, findButton, lastCard, plain, send, waitForCardText, waitForTitle } from "./helpers/gateway-helpers.js";
import { createTestWorld, emitTextRun, type TestWorld } from "./helpers/world.js";

let worlds: TestWorld[] = [];
afterEach(() => {
  for (const world of worlds) world.cleanup();
  worlds = [];
});

async function makeWorld(...args: Parameters<typeof createTestWorld>): Promise<TestWorld> {
  const world = createTestWorld(...args);
  worlds.push(world);
  await world.gateway.start();
  return world;
}

function lastCardId(world: TestWorld): string {
  return world.transport.cards.at(-1)!.messageId;
}

describe("PiFeishuGateway — working directory", () => {
  it("changes cwd, sleeps the idle Pi process and resumes the same Pi session in the new directory", async () => {
    const world = await makeWorld({
      behavior: { onPrompt: (proc, command) => emitTextRun(proc, `reply:${command.message}`) },
    });
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "记录一下");
    const session = chat().sessions[0]!;
    const firstProc = world.fake.instances[0]!;
    expect(world.manager.isLive(session.id)).toBe(true);

    await send(world, `/cwd ${world.projectDir2}`);
    let card = lastCard(world);
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain("工作目录已更新为");
    expect(plain(card)).toContain(world.projectDir2);
    expect(session.cwd).toBe(world.projectDir2);
    expect(chat().lastCwd).toBe(world.projectDir2);
    expect(firstProc.stopCount).toBe(1);
    expect(world.manager.isLive(session.id)).toBe(false);

    await send(world, "继续");
    const runId = lastCardId(world);
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    expect(plain(world.transport.latestCards.get(runId))).toContain("reply:继续");
    const secondProc = world.fake.instances[1]!;
    expect(secondProc.options.cwd).toBe(world.projectDir2);
    expect(secondProc.options.args).toEqual(["--mode", "rpc", "--session", session.piSessionFile]);
    expect(session.messageCount).toBe(2);

    await send(world, "/cwd");
    card = lastCard(world);
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain(world.projectDir2);
    expect(plain(card)).toContain(world.projectDir);

    await send(world, "/cwd definitely-not-a-real-dir-xyz");
    card = lastCard(world);
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain("目录不存在");
    expect(session.cwd).toBe(world.projectDir2);
    expect(secondProc.stopCount).toBe(0);

    // Custom path through the interactive prompt, including one invalid attempt that keeps the prompt open.
    await send(world, "/menu");
    const menuId = lastCardId(world);
    await click(world, { op: "nav", to: "cwd" }, { messageId: menuId });
    expect(cardTitle(world.transport.latestCards.get(menuId)!)).toBe("工作目录");
    await click(world, { op: "cwd_custom" }, { messageId: menuId });
    expect(cardTitle(world.transport.latestCards.get(menuId)!)).toBe("修改工作目录");
    expect(chat().pending).toMatchObject({ kind: "cwd", operatorId: "ou_user_1" });

    await send(world, "no-such-folder-for-test");
    card = lastCard(world);
    expect(cardTitle(card)).toBe("修改工作目录");
    expect(plain(card)).toContain("目录不存在");
    expect(chat().pending).toMatchObject({ kind: "cwd" }); // still waiting for a valid directory
    expect(session.cwd).toBe(world.projectDir2);

    await send(world, world.projectDir);
    card = lastCard(world);
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("工作目录已更新为");
    expect(plain(card)).toContain(world.projectDir);
    expect(session.cwd).toBe(world.projectDir);
    expect(chat().pending).toBeUndefined();
    expect(secondProc.stopCount).toBe(1); // idle second process slept when cwd changed

    // Relative paths resolve against the active session's current directory, not the gateway process cwd.
    await send(world, "/cwd ../project-beta");
    expect(cardTitle(lastCard(world))).toBe("工作目录");
    expect(plain(lastCard(world))).toContain("工作目录已更新为");
    expect(session.cwd).toBe(world.projectDir2);
  });

  it("enforces allowedRoots for commands and card buttons", async () => {
    const world = await makeWorld({ allowedRoots: [] });
    // Set the root to the temp project dir only.
    world.configStore.data.allowedRoots = [world.projectDir];
    world.configStore.save();
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "/new 受限");
    const session = chat().sessions[0]!;

    await send(world, `/cwd ${world.projectDir2}`);
    let card = lastCard(world);
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain("不在允许范围内");
    expect(session.cwd).toBe(world.projectDir);

    const menuId = lastCardId(world);
    await click(world, { op: "cwd_set", path: world.projectDir2 }, { messageId: menuId });
    card = world.transport.latestCards.get(menuId)!;
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain("不在允许范围内");
    expect(session.cwd).toBe(world.projectDir);

    await click(world, { op: "cwd_set", path: world.projectDir }, { messageId: menuId });
    card = world.transport.latestCards.get(menuId)!;
    expect(plain(card)).toContain("工作目录"); // same directory is accepted and stays inside the root
    expect(session.cwd).toBe(world.projectDir);
  });

  it("refuses to change cwd while a run is active, and shows the warning in the cwd card", async () => {
    const world = await makeWorld({ behavior: { onPrompt: (_proc, command) => (command.message.startsWith("LONG") ? undefined : undefined) } });
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "LONG task");
    const session = chat().sessions[0]!;
    expect(world.manager.isRunning(session.id)).toBe(true);

    await send(world, `/cwd ${world.projectDir2}`);
    let card = lastCard(world);
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain("请先停止任务");
    expect(session.cwd).toBe(world.projectDir);
    expect(plain(card)).toContain("当前会话有任务正在运行");

    const menuId = lastCardId(world);
    await click(world, { op: "cwd_set", path: world.projectDir2 }, { messageId: menuId });
    expect(plain(world.transport.latestCards.get(menuId))).toContain("请先停止任务");
    expect(session.cwd).toBe(world.projectDir);
  });

  it("lets /cancel and the pending-cancel button abandon custom input, and only the initiator may answer", async () => {
    const world = await makeWorld();
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "菜单");
    const menuId = lastCardId(world);
    await click(world, { op: "cwd_custom" }, { messageId: menuId });
    expect(chat().pending).toMatchObject({ kind: "cwd" });
    await send(world, "/cancel");
    expect(chat().pending).toBeUndefined();
    expect(plain(lastCard(world))).toContain("已取消等待输入");

    await send(world, "/menu");
    const menuId2 = lastCardId(world);
    await click(world, { op: "cwd_custom" }, { messageId: menuId2 });
    for (const value of [{ op: "pending_cancel" }, { op: "nav", to: "main" }, { op: "cwd_mkdir" }]) {
      await click(world, value, { messageId: menuId2, openId: "ou_other" });
      expect(chat().pending).toMatchObject({ kind: "cwd", operatorId: "ou_user_1" });
    }
    // Another group member's plain text must not be consumed as the path.
    await send(world, "hello from someone else", { chatId: "oc_chat_1", chatType: "group", senderId: "ou_other" });
    expect(chat().pending).toMatchObject({ kind: "cwd", operatorId: "ou_user_1" });
    await send(world, "取消", { chatId: "oc_chat_1", chatType: "group", senderId: "ou_other" });
    expect(chat().pending).toMatchObject({ kind: "cwd" });
    expect(plain(lastCard(world))).toContain("其他成员发起");
    await send(world, "取消");
    expect(chat().pending).toBeUndefined();
  });
});

describe("PiFeishuGateway — stale cwd fallback", () => {
  it("falls back to the home directory instead of erroring when config/state point to a deleted dir", async () => {
    const world = await makeWorld({ behavior: { onPrompt: (proc, command) => emitTextRun(proc, `reply:${command.message}`) } });
    const deleted = path.join(world.dir, "pi-plugin-deleted");
    world.configStore.data.defaultCwd = deleted;
    world.configStore.save();
    // Simulate the old state.json whose chat lastCwd and session both pointed at the deleted dir.
    const seeded = world.manager.ensureChat("oc_chat_1");
    seeded.lastCwd = deleted;
    seeded.sessions.push({ id: "s-old", name: "旧会话", cwd: deleted, createdAt: 1, updatedAt: 2, messageCount: 0 });
    seeded.activeSessionId = "s-old";
    world.stateStore.save();

    await send(world, "hello");
    const runId = lastCardId(world);
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();

    expect(plain(world.transport.latestCards.get(runId))).toContain("reply:hello");
    expect(world.transport.latestCards.get(runId)).toBeDefined();
    expect(world.transport.cards.some((card) => cardText(card.card).includes("工作目录不存在"))).toBe(false);
    const chat = world.manager.ensureChat("oc_chat_1");
    expect(chat.lastCwd).toBe(os.homedir());
    expect(chat.sessions[0]!.cwd).toBe(os.homedir());
    expect(world.fake.instances[0]!.options.cwd).toBe(os.homedir());

    // Menus and relative /cwd resolution use the healed directory.
    await send(world, "/cwd");
    const cwdCard = lastCard(world);
    expect(cardTitle(cwdCard)).toBe("工作目录");
    expect(plain(cwdCard)).toContain(os.homedir());
    expect(plain(cwdCard)).not.toContain(deleted);
  });
});

describe("PiFeishuGateway — create new directory from the cwd menu", () => {
  it("creates a directory under the active working directory and switches to it", async () => {
    const world = await makeWorld({ behavior: { onPrompt: (proc, command) => emitTextRun(proc, `reply:${command.message}`) } });
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "hi");
    const session = chat().sessions[0]!;
    expect(session.cwd).toBe(world.projectDir);

    await send(world, "/menu");
    const menuId = lastCardId(world);
    await click(world, { op: "nav", to: "cwd" }, { messageId: menuId });
    const cwdCard = world.transport.latestCards.get(menuId)!;
    expect(findButton(cwdCard, (value) => value.op === "cwd_mkdir")).toBeDefined();
    await click(world, findButton(cwdCard, (value) => value.op === "cwd_mkdir")!, { messageId: menuId });
    let card = world.transport.latestCards.get(menuId)!;
    expect(cardTitle(card)).toBe("新建目录");
    expect(plain(card)).toContain(world.projectDir);
    expect(chat().pending).toMatchObject({ kind: "mkdir", operatorId: "ou_user_1" });

    // Nested relative names are created under the current working directory.
    await send(world, "new-project/sub");
    const created = fs.realpathSync(path.join(world.projectDir, "new-project", "sub"));
    expect(fs.existsSync(created)).toBe(true);
    card = lastCard(world);
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("已创建并切换工作目录");
    expect(plain(card)).toContain(created);
    expect(session.cwd).toBe(created);
    expect(chat().lastCwd).toBe(created);
    expect(chat().pending).toBeUndefined();

    // Relative names now resolve against the newly created directory.
    await send(world, "/menu");
    const menuId2 = lastCardId(world);
    await click(world, { op: "nav", to: "cwd" }, { messageId: menuId2 });
    const cwdCard2 = world.transport.latestCards.get(menuId2)!;
    await click(world, findButton(cwdCard2, (value) => value.op === "cwd_mkdir")!, { messageId: menuId2 });
    await send(world, "child");
    expect(session.cwd).toBe(fs.realpathSync(path.join(created, "child")));
    expect(plain(lastCard(world))).toContain("已创建并切换工作目录");

    // Typing an existing directory reuses it instead of failing.
    await send(world, "/menu");
    const menuId3 = lastCardId(world);
    await click(world, { op: "nav", to: "cwd" }, { messageId: menuId3 });
    const cwdCard3 = world.transport.latestCards.get(menuId3)!;
    await click(world, findButton(cwdCard3, (value) => value.op === "cwd_mkdir")!, { messageId: menuId3 });
    await send(world, world.projectDir2);
    expect(session.cwd).toBe(fs.realpathSync(world.projectDir2));
    card = lastCard(world);
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("目录已存在");
  });

  it("rejects out-of-root or file-colliding names without creating anything and keeps the prompt open", async () => {
    const world = await makeWorld();
    world.configStore.data.allowedRoots = [world.projectDir];
    world.configStore.save();
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "/new 受限");
    const session = chat().sessions[0]!;
    await send(world, "/menu");
    const menuId = lastCardId(world);
    await click(world, { op: "nav", to: "cwd" }, { messageId: menuId });
    const cwdCard = world.transport.latestCards.get(menuId)!;
    await click(world, findButton(cwdCard, (value) => value.op === "cwd_mkdir")!, { messageId: menuId });

    const outside = path.join(world.dir, "escape");
    await send(world, outside);
    let card = lastCard(world);
    expect(cardTitle(card)).toBe("新建目录");
    expect(plain(card)).toContain("不在允许范围内");
    expect(fs.existsSync(outside)).toBe(false);
    expect(session.cwd).toBe(world.projectDir);
    expect(chat().pending).toMatchObject({ kind: "mkdir" });

    const existingFile = path.join(world.projectDir, "plain.txt");
    fs.writeFileSync(existingFile, "x");
    await send(world, "plain.txt");
    card = lastCard(world);
    expect(cardTitle(card)).toBe("新建目录");
    expect(plain(card)).toContain("同名文件已存在");
    expect(session.cwd).toBe(world.projectDir);
    expect(chat().pending).toMatchObject({ kind: "mkdir" });

    await send(world, "ok-child");
    expect(session.cwd).toBe(fs.realpathSync(path.join(world.projectDir, "ok-child")));
    expect(chat().pending).toBeUndefined();
  });
});

describe("PiFeishuGateway — default model switching", () => {
  it("lists models, switches default + active session via card buttons and query, and supports auto mode", async () => {
    const world = await makeWorld({
      behavior: { onPrompt: (proc, command) => emitTextRun(proc, `ok:${command.message}`) },
    });
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "hi");
    const firstSession = chat().sessions[0]!;
    const firstProc = world.fake.instances[0]!;

    await send(world, "/model");
    const modelsCardId = lastCardId(world);
    let card = world.transport.latestCards.get(modelsCardId)!;
    expect(cardTitle(card)).toBe("默认模型");
    expect(plain(card)).toContain("anthropic/claude-sonnet");
    expect(plain(card)).toContain("Claude Sonnet");
    expect(plain(card)).toContain("GPT-5");
    expect(plain(card)).toContain("Gemini 3 Pro");
    const gptButton = findButton(card, (value) => value.op === "model_set" && value.provider === "openai" && value.id === "gpt-5");
    expect(gptButton).toMatchObject({ provider: "openai", id: "gpt-5", page: 0 });
    expect(buttons(card).filter((value) => value.op === "model_set")).toHaveLength(4);

    await click(world, gptButton!, { messageId: modelsCardId });
    card = world.transport.latestCards.get(modelsCardId)!;
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("默认模型已切换为");
    expect(plain(card)).toContain("openai/gpt-5");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "openai", id: "gpt-5" });
    expect(firstSession.model).toEqual({ provider: "openai", id: "gpt-5" });
    expect(firstProc.state.model?.id).toBe("gpt-5");
    const persisted = JSON.parse(JSON.stringify(world.configStore.data));
    expect(persisted.defaultModel).toEqual({ provider: "openai", id: "gpt-5" });

    await send(world, "/new 新模型会话");
    const secondSession = chat().sessions[1]!;
    expect(secondSession.model).toEqual({ provider: "openai", id: "gpt-5" });
    await send(world, "again");
    const secondProc = world.fake.instances[1]!;
    expect(secondProc.requests.map((request) => request.type)).toEqual(["get_state", "set_model", "prompt"]);
    expect(secondProc.requests[1]).toMatchObject({ type: "set_model", provider: "openai", modelId: "gpt-5" });

    // Single-hit query applies directly.
    await send(world, "/model haiku");
    card = lastCard(world);
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("anthropic/claude-haiku");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "anthropic", id: "claude-haiku" });
    expect(secondSession.model).toEqual({ provider: "anthropic", id: "claude-haiku" });
    expect(secondProc.state.model?.id).toBe("claude-haiku");

    // Multi-hit query shows a filtered picker.
    await send(world, "/model claude");
    const filteredId = lastCardId(world);
    card = world.transport.latestCards.get(filteredId)!;
    expect(cardTitle(card)).toBe("默认模型");
    expect(plain(card)).toContain("筛选条件");
    expect(plain(card)).toContain("共 2 个匹配");
    const filteredButtons = buttons(card).filter((value) => value.op === "model_set");
    expect(filteredButtons.map((value) => value.id).sort()).toEqual(["claude-haiku", "claude-sonnet"]);
    expect(world.configStore.data.defaultModel).toEqual({ provider: "anthropic", id: "claude-haiku" });
    await click(world, filteredButtons.find((value) => value.id === "claude-sonnet")!, { messageId: filteredId });
    expect(plain(world.transport.latestCards.get(filteredId))).toContain("anthropic/claude-sonnet");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "anthropic", id: "claude-sonnet" });

    await send(world, "/model gpt");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "openai", id: "gpt-5" });

    await send(world, "/model zzz-nothing");
    card = lastCard(world);
    expect(cardTitle(card)).toBe("默认模型");
    expect(plain(card)).toContain("没有找到匹配");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "openai", id: "gpt-5" });

    // Auto clears both the default and the idle active session's model.
    await send(world, "/model auto");
    expect(world.configStore.data.defaultModel).toBeNull();
    expect(secondSession.model).toBeUndefined();
    expect(plain(lastCard(world))).toContain("自动选择模型");

    await send(world, "/new 自动选择");
    const autoSession = chat().sessions[2]!;
    expect(autoSession.model).toBeUndefined();
    await send(world, "auto now");
    const autoRunId = lastCardId(world);
    await waitForTitle(world, autoRunId, "Pi · 已完成");
    await world.gateway.idle();
    const autoProc = world.fake.instances[2]!;
    expect(autoProc.requests.map((request) => request.type)).toEqual(["get_state", "prompt"]);
    expect(autoSession.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(world.configStore.data.defaultModel).toBeNull();
  });

  it("blocks model changes while a run is active", async () => {
    const world = await makeWorld();
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "LONG task");
    const session = chat().sessions[0]!;
    const proc = world.fake.instances[0]!;
    await send(world, "/model haiku");
    const card = lastCard(world);
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("切换模型失败");
    expect(plain(card)).toContain("正在运行");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(session.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(proc.state.model?.id).toBe("claude-sonnet");
  });

  it("restores the previous model and shows an error on the model card when the RPC rejects a forged model", async () => {
    const world = await makeWorld({
      behavior: { onPrompt: (proc) => emitTextRun(proc, "ok") },
    });
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "hi"); // starts a session with the default model and completes the run
    const session = chat().sessions[0]!;
    const proc = world.fake.instances[0]!;
    expect(world.manager.isRunning(session.id)).toBe(false);
    await send(world, "/model");
    const modelsCardId = lastCardId(world);
    await click(world, { op: "model_set", provider: "ghost", id: "missing", page: 0 }, { messageId: modelsCardId });
    const card = world.transport.latestCards.get(modelsCardId)!;
    expect(cardTitle(card)).toBe("默认模型");
    expect(plain(card)).toContain("切换模型失败");
    expect(plain(card)).toContain("Model not found");
    expect(world.configStore.data.defaultModel).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(session.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(proc.state.model?.id).toBe("claude-sonnet");
    expect(buttons(card).some((value) => value.op === "model_auto")).toBe(true);
  });

  it("supports paginated model pickers when more than a page of models is available", async () => {
    const manyModels = Array.from({ length: 11 }, (_, index) => ({
      id: `model-${String(index + 1).padStart(2, "0")}`,
      name: `测试模型 ${index + 1}`,
      provider: index % 2 === 0 ? "anthropic" : "openai",
    }));
    const world = await makeWorld();
    world.fake.behavior.models = manyModels;
    // The active session's default model is not in the fake catalog, so start without a default.
    world.configStore.data.defaultModel = null;
    world.configStore.save();
    await send(world, "/model");
    const pageId = lastCardId(world);
    let card = world.transport.latestCards.get(pageId)!;
    expect(cardTitle(card)).toBe("默认模型");
    expect(plain(card)).toContain("第 1/2 页");
    expect(buttons(card).filter((value) => value.op === "model_set")).toHaveLength(8);
    const nextButton = findButton(card, (value) => value.op === "model_page" && value.page === 1);
    expect(nextButton).toBeDefined();
    await click(world, nextButton!, { messageId: pageId });
    card = world.transport.latestCards.get(pageId)!;
    expect(plain(card)).toContain("第 2/2 页");
    const secondPageButtons = buttons(card).filter((value) => value.op === "model_set");
    expect(secondPageButtons).toHaveLength(3);
    expect(secondPageButtons.map((value) => value.id)).toEqual(["model-04", "model-06", "model-08"]);
    expect(findButton(card, (value) => value.op === "model_page" && value.page === 0)).toBeDefined();
    expect(plain(card)).toContain("9. openai · 测试模型 4");
    expect(plain(card)).toContain("11. openai · 测试模型 8");

    await click(world, findButton(card, (value) => value.op === "model_set" && value.id === "model-08")!, { messageId: pageId });
    expect(world.configStore.data.defaultModel).toEqual({ provider: "openai", id: "model-08" });
    expect(cardTitle(world.transport.latestCards.get(pageId)!)).toBe("Pi 编程助手");
    expect(plain(world.transport.latestCards.get(pageId))).toContain("openai/model-08");
  });

  it("shows an error model card when the model catalog cannot be loaded", async () => {
    const world = await makeWorld();
    world.fake.behavior.failListModels = "catalog offline";
    await send(world, "/model");
    const card = lastCard(world);
    expect(cardTitle(card)).toBe("默认模型");
    expect(plain(card)).toContain("无法获取模型列表");
    expect(plain(card)).toContain("catalog offline");
    expect(buttons(card).some((value) => value.op === "model_auto")).toBe(true);
  });
});
