import { afterEach, describe, expect, it } from "vitest";
import { cardText, cardTitle } from "./helpers/fake-transport.js";
import { buttons, click, findButton, lastCard, plain, send, sleep, waitForTitle, waitForCardText } from "./helpers/gateway-helpers.js";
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

describe("PiFeishuGateway — menus and navigation", () => {
  it("refreshes the latest open menu on task start and finish, leaving subpages alone", async () => {
    const world = await makeWorld();
    await send(world, "/menu");
    const messageId = world.transport.cards.at(-1)!.messageId;
    const menu = () => world.transport.latestCards.get(messageId)!;
    await send(world, "first");
    expect(findButton(menu(), b => b.op === "stop")?.runId).toBe(world.transport.cards.at(-1)!.messageId);
    const proc = world.fake.instances[0]!;
    emitTextRun(proc, "done");
    await world.gateway.idle();
    expect(findButton(menu(), b => b.op === "stop")).toBeUndefined();
    await click(world, { op: "nav", to: "help" }, { messageId });
    await send(world, "second");
    expect(cardTitle(menu())).toBe("使用帮助");
    emitTextRun(proc, "done");
    await world.gateway.idle();
  });

  it("shows stop only for an active run and removes it while stopping and after settlement", async () => {
    const world = await makeWorld();
    await send(world, "/new test");
    expect(buttons(lastCard(world)).some(b => b.op === "stop")).toBe(false);
    await send(world, "run");
    const runId = world.transport.cards.at(-1)!.messageId;
    await send(world, "/menu");
    const messageId = world.transport.cards.at(-1)!.messageId;
    const stop = findButton(lastCard(world), b => b.op === "stop")!;
    expect(stop).toMatchObject({ from: "menu", runId, sid: world.manager.getActiveSession("oc_chat_1")!.id });
    await click(world, stop, { messageId });
    expect(plain(lastCard(world))).toContain("正在停止");
    expect(findButton(lastCard(world), b => b.op === "stop")).toBeUndefined();
    await waitForCardText(world, runId, "正在停止");
    expect(buttons(world.transport.latestCards.get(runId))).toHaveLength(0);
    await click(world, stop, { messageId });
    const proc = world.fake.instances[0]!;
    expect(proc.requests.filter(r => r.type === "abort")).toHaveLength(1);
    proc.emit({ type: "agent_settled", aborted: true });
    await world.gateway.idle();
    expect(plain(lastCard(world))).toContain("空闲");
    expect(findButton(lastCard(world), b => b.op === "stop")).toBeUndefined();
  });

  it("does not stop a different session or replacement run, or overwrite a submenu", async () => {
    const world = await makeWorld();
    await send(world, "first");
    const first = world.manager.getActiveSession("oc_chat_1")!;
    await send(world, "/menu");
    const messageId = world.transport.cards.at(-1)!.messageId;
    const stop = findButton(lastCard(world), b => b.op === "stop")!;
    await send(world, "/new other");
    expect(plain(world.transport.latestCards.get(messageId))).toContain("空闲");
    await send(world, "other task");
    await click(world, stop, { messageId });
    expect(world.fake.instances[1]!.requests.at(-1)?.type).toBe("prompt");
    await send(world, "/switch " + first.id);
    await send(world, "/menu");
    const navId = world.transport.cards.at(-1)!.messageId;
    await click(world, { op: "nav", to: "help" }, { messageId: navId });
    emitTextRun(world.fake.instances[0]!, "done");
    await world.gateway.idle();
    expect(cardTitle(world.transport.latestCards.get(navId)!)).toBe("使用帮助");
    expect(plain(world.transport.latestCards.get(messageId))).toContain("空闲");
    await send(world, "next");
    await click(world, stop, { messageId });
    expect(world.fake.instances[0]!.requests.at(-1)?.type).toBe("prompt");
    expect(plain(world.transport.latestCards.get(messageId))).toContain("未停止任何任务");
    await world.gateway.stop();
  });

  it("restores the stop button when Pi rejects an abort", async () => {
    const world = await makeWorld({ behavior: { onAbort: () => { throw new Error("rejected"); } } });
    await send(world, "first");
    await send(world, "/menu");
    await click(world, findButton(lastCard(world), b => b.op === "stop")!, { messageId: world.transport.cards.at(-1)!.messageId });
    expect(plain(lastCard(world))).toContain("停止请求失败");
    expect(findButton(lastCard(world), b => b.op === "stop")).toBeDefined();
    emitTextRun(world.fake.instances[0]!, "done");
    await world.gateway.idle();
  });

  it("connects, serves the main menu, and navigates all interactive card views through callbacks", async () => {
    const world = await makeWorld();
    expect(world.transport.connected).toBe(true);

    await send(world, "/menu");
    const menuRecord = world.transport.cards.at(-1)!;
    expect(cardTitle(menuRecord.card)).toBe("Pi 编程助手");
    expect(menuRecord.replyTo).toBeDefined();
    expect(cardText(menuRecord.card)).toContain("尚未选择会话");
    const menuOps = buttons(menuRecord.card).map((value) => value.op);
    expect(menuOps).toEqual(["session_new", "nav", "nav", "nav", "controls", "controls", "controls", "controls", "busy_mode", "busy_mode", "busy_mode", "nav", "nav"]);
    const menuId = menuRecord.messageId;

    await click(world, { op: "nav", to: "sessions" }, { messageId: menuId });
    expect(cardTitle(world.transport.latestCards.get(menuId)!)).toBe("会话管理");
    expect(cardText(world.transport.latestCards.get(menuId))).toContain("还没有会话");

    await click(world, { op: "session_new" }, { messageId: menuId });
    expect(cardTitle(world.transport.latestCards.get(menuId)!)).toBe("Pi 编程助手");
    expect(cardText(world.transport.latestCards.get(menuId))).toContain("已新建并切换");
    const chat = world.manager.ensureChat("oc_chat_1");
    expect(chat.sessions).toHaveLength(1);
    expect(chat.activeSessionId).toBe(chat.sessions[0]!.id);
    expect(world.fake.instances).toHaveLength(0); // creating a session does not spawn Pi

    await click(world, { op: "nav", to: "cwd" }, { messageId: menuId });
    let card = world.transport.latestCards.get(menuId)!;
    expect(cardTitle(card)).toBe("工作目录");
    expect(plain(card)).toContain(world.projectDir);
    expect(plain(card)).toContain(chat.sessions[0]!.name);

    await click(world, { op: "cwd_custom" }, { messageId: menuId });
    card = world.transport.latestCards.get(menuId)!;
    expect(cardTitle(card)).toBe("修改工作目录");
    expect(chat.pending).toMatchObject({ kind: "cwd", operatorId: "ou_user_1" });

    await click(world, { op: "pending_cancel" }, { messageId: menuId });
    card = world.transport.latestCards.get(menuId)!;
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(cardText(card)).toContain("已取消输入");
    expect(chat.pending).toBeUndefined();

    await click(world, { op: "nav", to: "help" }, { messageId: menuId });
    card = world.transport.latestCards.get(menuId)!;
    expect(cardTitle(card)).toBe("使用帮助");
    expect(cardText(card)).toContain("/switch");

    await click(world, { op: "nav", to: "models" }, { messageId: menuId });
    card = await waitForCardText(world, menuId, "Claude Sonnet");
    expect(cardTitle(card)).toBe("默认模型");
    expect(cardText(card)).toContain("GPT-5");
    expect(findButton(card, (value) => value.op === "model_set" && value.id === "gpt-5")).toMatchObject({ provider: "openai", id: "gpt-5" });

    await click(world, { op: "nav", to: "main" }, { messageId: menuId });
    expect(cardTitle(world.transport.latestCards.get(menuId)!)).toBe("Pi 编程助手");

    await world.gateway.stop();
    expect(world.transport.connected).toBe(false);
  });

  it("replies to unknown card actions with an error menu and ignores malformed values", async () => {
    const world = await makeWorld();
    await send(world, "/menu");
    const menuId = world.transport.cards.at(-1)!.messageId;
    await click(world, { op: "wat" }, { messageId: menuId });
    expect(cardTitle(world.transport.latestCards.get(menuId)!)).toBe("Pi 编程助手");
    expect(cardText(world.transport.latestCards.get(menuId))).toContain("无法识别的操作");

    await click(world, "not-json", { messageId: menuId });
    expect(cardText(world.transport.latestCards.get(menuId))).toContain("无法识别的操作");
  });

  it("sends a Chinese welcome card when the bot is added to a group", async () => {
    const world = await makeWorld();
    world.transport.emitBotAdded("oc_group_9", "ou_user_1");
    await world.gateway.idle();
    const record = world.transport.cards.at(-1)!;
    expect(record.chatId).toBe("oc_group_9");
    expect(cardTitle(record.card)).toBe("Pi 编程助手");
    expect(cardText(record.card)).toContain("Fake Pi Bot");
    expect(cardText(record.card)).toContain("工作目录");
    expect(buttons(record.card).map((value) => value.op)).toEqual(["nav", "session_new", "nav"]);
  });
});

describe("PiFeishuGateway — multi-session management", () => {
  it("runs prompts in separate sessions and supports list, switch, rename and confirm-delete flows", async () => {
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc, command) => emitTextRun(proc, `echo:${command.message}`),
      },
    });
    const chat = () => world.manager.ensureChat("oc_chat_1");

    await send(world, "第一个任务");
    expect(chat().sessions).toHaveLength(1);
    const first = chat().sessions[0]!;
    expect(first.messageCount).toBe(1);
    let card = lastCard(world)!;
    expect(cardTitle(card)).toBe("Pi · 已完成");
    expect(cardText(card)).toContain("echo:第一个任务");
    const firstProc = world.fake.instances[0]!;

    await send(world, "/new 重构任务");
    expect(chat().sessions).toHaveLength(2);
    const second = chat().sessions[1]!;
    expect(second.name).toBe("重构任务");
    expect(second.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
    expect(chat().activeSessionId).toBe(second.id);
    card = lastCard(world)!;
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(cardText(card)).toContain("已新建并切换");
    expect(cardText(card)).toContain("重构任务");

    await send(world, "第二个任务");
    expect(second.messageCount).toBe(1);
    expect(world.fake.instances).toHaveLength(2);
    const secondProc = world.fake.instances[1]!;
    expect(lastCard(world)!.header).toMatchObject({ title: { content: "Pi · 已完成" } });
    expect(cardText(lastCard(world))).toContain("echo:第二个任务");
    expect(first.messageCount).toBe(1);

    await send(world, "/sessions");
    const listRecord = world.transport.cards.at(-1)!;
    const listId = listRecord.messageId;
    card = listRecord.card;
    expect(cardTitle(card)).toBe("会话管理");
    expect(cardText(card)).toContain("共 **2** 个会话");
    expect(cardText(card)).toContain("重构任务");
    expect(findButton(card, (value) => value.op === "session_switch" && value.id === first.id)).toBeDefined();
    expect(findButton(card, (value) => value.op === "session_delete_prompt" && value.id === second.id)).toBeDefined();

    await click(world, { op: "session_switch", id: first.id, page: 0 }, { messageId: listId });
    card = world.transport.latestCards.get(listId)!;
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(cardText(card)).toContain("已切换到会话");
    expect(cardText(card)).toContain(first.name);
    expect(chat().activeSessionId).toBe(first.id);

    await send(world, "第三个任务");
    expect(first.messageCount).toBe(2);
    expect(second.messageCount).toBe(1);
    expect(cardText(lastCard(world))).toContain("echo:第三个任务");

    // Rename via interactive prompt; the next plain text message is consumed as the new name.
    await send(world, "/sessions");
    const renameListId = world.transport.cards.at(-1)!.messageId;
    await click(world, { op: "session_rename_prompt", id: second.id }, { messageId: renameListId });
    card = world.transport.latestCards.get(renameListId)!;
    expect(cardTitle(card)).toBe("重命名会话");
    expect(chat().pending).toMatchObject({ kind: "rename", sessionId: second.id, operatorId: "ou_user_1" });
    await send(world, "生产环境修复");
    card = lastCard(world)!;
    expect(cardTitle(card)).toBe("会话管理");
    expect(cardText(card)).toContain("会话已重命名为");
    expect(cardText(card)).toContain("生产环境修复");
    expect(second.name).toBe("生产环境修复");
    expect(chat().pending).toBeUndefined();
    // The live Pi process is told about the rename as well.
    expect(secondProc.state.sessionName).toBe("生产环境修复");

    // Fuzzy switch by name through the text command.
    await send(world, "/switch 生产环境修复");
    expect(chat().activeSessionId).toBe(second.id);
    expect(cardText(lastCard(world))).toContain("已切换到会话");
    await send(world, "/switch 1");
    expect(cardTitle(lastCard(world)!)).toBe("Pi 编程助手");
    await send(world, "/switch does-not-exist");
    card = lastCard(world)!;
    expect(cardTitle(card)).toBe("会话管理");
    expect(cardText(card)).toContain("未找到会话");
    await send(world, "/switch");
    expect(cardText(lastCard(world))).toContain("请指定要切换的会话");

    // Delete non-active session through the confirmation card.
    await send(world, "/delete 生产环境修复");
    const confirmRecord = world.transport.cards.at(-1)!;
    const confirmId = confirmRecord.messageId;
    expect(cardTitle(confirmRecord.card)).toBe("删除会话");
    expect(cardText(confirmRecord.card)).toContain("确定要删除会话");
    const confirmValue = findButton(confirmRecord.card, (value) => value.op === "session_delete_confirm")!;
    expect(confirmValue).toMatchObject({ id: second.id });
    await click(world, confirmValue, { messageId: confirmId });
    card = world.transport.latestCards.get(confirmId)!;
    expect(cardTitle(card)).toBe("会话管理");
    expect(cardText(card)).toContain("已删除会话");
    expect(chat().sessions.map((session) => session.id)).toEqual([first.id]);
    expect(chat().activeSessionId).toBe(first.id);
    expect(secondProc.stopCount).toBe(1);
    expect(world.manager.isLive(second.id)).toBe(false);

    // Cancel path: /delete without args targets the active session, cancel keeps it.
    await send(world, "/delete");
    const cancelConfirm = world.transport.cards.at(-1)!;
    expect(cardText(cancelConfirm.card)).toContain("确定要删除会话");
    const cancelValue = findButton(cancelConfirm.card, (value) => value.op === "session_delete_cancel")!;
    await click(world, cancelValue, { messageId: cancelConfirm.messageId });
    expect(cardTitle(world.transport.latestCards.get(cancelConfirm.messageId)!)).toBe("会话管理");
    expect(chat().sessions).toHaveLength(1);
    expect(world.transport.latestCards.get(cancelConfirm.messageId)!.elements).toBeTruthy();
    expect(cardText(world.transport.latestCards.get(cancelConfirm.messageId))).toContain("已取消删除");

    // Delete the active session; its idle Pi process is stopped and the chat falls back to none.
    await send(world, "/delete");
    const finalConfirm = world.transport.cards.at(-1)!;
    const finalConfirmValue = findButton(finalConfirm.card, (value) => value.op === "session_delete_confirm")!;
    await click(world, finalConfirmValue, { messageId: finalConfirm.messageId });
    card = world.transport.latestCards.get(finalConfirm.messageId)!;
    expect(cardTitle(card)).toBe("会话管理");
    expect(cardText(card)).toContain("已删除会话");
    expect(cardText(card)).toContain("还没有会话");
    expect(chat().sessions).toHaveLength(0);
    expect(chat().activeSessionId).toBeNull();
    expect(firstProc.stopCount).toBe(1);
  });

  it("keeps a running session alive in the background when switching to another session and queues prompts", async () => {
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc, command) => {
          if (command.message.startsWith("LONG")) return; // test drives settlement manually
          emitTextRun(proc, `echo:${command.message}`);
        },
      },
    });
    const chat = () => world.manager.ensureChat("oc_chat_1");
    await send(world, "LONG job");
    const running = chat().sessions[0]!;
    const runRecord = world.transport.cards.at(-1)!;
    const runId = runRecord.messageId;
    expect(cardTitle(runRecord.card)).toBe("Pi · 正在处理");
    expect(world.manager.isRunning(running.id)).toBe(true);
    const runningProc = world.fake.instances[0]!;

    await send(world, "/new 后台会话");
    const background = chat().sessions[1]!;
    expect(chat().activeSessionId).toBe(background.id);
    expect(world.manager.isRunning(running.id)).toBe(true); // switching does not abort the old run

    await send(world, "/sessions");
    let listCard = lastCard(world)!;
    expect(cardTitle(listCard)).toBe("会话管理");
    expect(cardText(listCard)).toContain("运行中");

    await send(world, `/switch ${running.id}`);
    expect(chat().activeSessionId).toBe(running.id);
    // An unconfigured chat steers the active run, just like Enter in Pi.
    await send(world, "顺便补充一点");
    expect(world.transport.markdowns.at(-1)?.markdown).toContain("发送引导");
    expect(runningProc.requests.at(-1)).toMatchObject({ type: "steer", message: "顺便补充一点" });
    await sleep(20);
    expect(plain(world.transport.latestCards.get(runId))).toContain("已发送引导");

    emitTextRun(runningProc, "long done");
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    const finalCard = world.transport.latestCards.get(runId)!;
    expect(plain(finalCard)).toContain("long done");
    expect(plain(finalCard)).toContain("已发送引导");
    expect(world.manager.isRunning(running.id)).toBe(false);

    await send(world, "/sessions");
    listCard = lastCard(world)!;
    expect(cardText(listCard)).not.toContain("⏳ 运行中");
  });

  it("creates uniquely named automatic sessions and supports /rename with or without args", async () => {
    const world = await makeWorld();
    await send(world, "/new");
    const first = world.manager.ensureChat("oc_chat_1").sessions[0]!;
    await send(world, "/new");
    const second = world.manager.ensureChat("oc_chat_1").sessions[1]!;
    expect(first.name).toBe(second.name.replace(/ \(2\)$/, ""));
    expect(second.name).toMatch(/ \(2\)$/);

    await send(world, "/rename 临时名称");
    expect(second.name).toBe("临时名称");
    expect(cardText(lastCard(world))).toContain("会话已重命名为");

    await send(world, "/rename");
    expect(world.manager.ensureChat("oc_chat_1").pending).toMatchObject({ kind: "rename", sessionId: second.id });
    expect(cardTitle(lastCard(world)!)).toBe("重命名会话");
    await send(world, "/cancel");
    expect(world.manager.ensureChat("oc_chat_1").pending).toBeUndefined();

    await send(world, "/rename");
    await send(world, "x".repeat(61));
    expect(cardTitle(lastCard(world)!)).toBe("重命名会话");
    expect(cardText(lastCard(world))).toContain("不能超过 60 个字符");
    expect(world.manager.ensureChat("oc_chat_1").pending).toMatchObject({ kind: "rename" }); // still waiting
    await send(world, "有效名称");
    expect(second.name).toBe("有效名称");

    await send(world, "/help");
    const help = lastCard(world)!;
    expect(cardTitle(help)).toBe("使用帮助");
    expect(cardText(help)).toContain("直接发消息");
    await send(world, "菜单");
    expect(cardTitle(lastCard(world)!)).toBe("Pi 编程助手");
    await send(world, "状态");
    expect(cardTitle(lastCard(world)!)).toBe("Pi 编程助手");
  });
});
