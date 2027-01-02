import { afterEach, beforeEach, expect, it } from "vitest";
import { getBusyMode, StateStore } from "../src/state.js";
import { buttons, click, findButton, lastCard, plain, send, title } from "./helpers/gateway-helpers.js";
import { createTestWorld, emitTextRun, type TestWorld } from "./helpers/world.js";

let world: TestWorld;
beforeEach(async () => {
  world = createTestWorld();
  await world.gateway.start();
});
afterEach(async () => {
  await world.gateway.stop();
  world.cleanup();
});
const current = () => world.manager.getActiveSession("oc_chat_1")!;
const cardId = () => world.transport.cards.at(-1)!.messageId;

it("loads supported levels, verifies changes, persists them and rejects stale buttons", async () => {
  await send(world, "/menu");
  const messageId = cardId();
  const thinking = findButton(lastCard(world), b => b.view === "thinking")!;
  await click(world, thinking, { messageId });
  expect(title(lastCard(world))).toBe("思考强度");
  const high = findButton(lastCard(world), b => b.level === "high")!;
  expect(high.sid).toBe(current().id);
  await click(world, high, { messageId });
  expect(plain(lastCard(world))).toContain("✓ high");
  expect(new StateStore(world.stateStore.file).getChat("oc_chat_1")?.sessions[0]?.thinkingLevel).toBe("high");
  await send(world, "/thinking max");
  expect(plain(lastCard(world))).toContain("不支持");
  expect(current().thinkingLevel).toBe("high");
  await send(world, "/reload");
  expect(world.fake.instances.at(-1)?.state.thinkingLevel).toBe("high");
  await send(world, "/thinking next");
  expect(current().thinkingLevel).toBe("low");
  await send(world, "/new other");
  await click(world, high, { messageId });
  expect(plain(world.transport.latestCards.get(messageId))).toContain("会话已切换");
  expect(current().thinkingLevel).toBeUndefined();
});

it("allows a session-only model choice by card and command without changing the default", async () => {
  await send(world, "/settings");
  const messageId = cardId();
  await click(world, findButton(lastCard(world), b => b.op === "model_page")!, { messageId });
  expect(title(lastCard(world))).toBe("当前会话模型");
  expect(buttons(lastCard(world)).some(b => b.op === "model_auto")).toBe(false);
  await click(world, findButton(lastCard(world), b => b.id === "gpt-5")!, { messageId });
  expect(current().model?.id).toBe("gpt-5");
  await send(world, "/model current google/gemini-3-pro");
  expect(current().model?.id).toBe("gemini-3-pro");
  await send(world, "/new");
  expect(current().model?.id).toBe("claude-sonnet");
});

it("defaults unset chats to steering and keeps explicit choices after loading state", async () => {
  await send(world, "/menu");
  const messageId = cardId();
  const savedMode = () => getBusyMode(new StateStore(world.stateStore.file).getChat("oc_chat_1")!);
  expect(savedMode()).toBe("steer");
  for (const mode of ["queue", "interrupt", "steer"]) {
    await click(world, findButton(lastCard(world), b => b.mode === mode)!, { messageId });
    expect(savedMode()).toBe(mode);
  }
});

it("uses native steering, honors single-message overrides and clears only queued reactions", async () => {
  await send(world, "/menu");
  await click(world, findButton(lastCard(world), b => b.mode === "steer")!, { messageId: cardId() });
  expect(new StateStore(world.stateStore.file).getChat("oc_chat_1")?.busyMode).toBe("steer");
  await send(world, "first", { messageId: "first" });
  const proc = world.fake.instances[0]!;
  await send(world, "change", { messageId: "change" });
  expect(proc.requests.at(-1)).toMatchObject({ type: "steer", message: "change" });
  await send(world, "/follow-up later", { messageId: "later" });
  expect(proc.requests.at(-1)).toMatchObject({ type: "follow_up", message: "later" });
  await send(world, "/queue");
  await click(world, findButton(lastCard(world), b => b.change === "clear")!, { messageId: cardId() });
  expect(plain(lastCard(world))).toContain("已清空 2 条");
  expect(world.transport.activeEmojis("change")).toEqual([]);
  expect(world.transport.activeEmojis("later")).toEqual([]);
  expect(world.transport.activeEmojis("first")).toEqual(["Typing"]);
  for (const cmd of ["/model next", "/thinking high", "/reload"]) {
    await send(world, cmd);
    expect(plain(lastCard(world))).toContain("任务运行中");
  }
  expect(proc.alive).toBe(true);
  emitTextRun(proc, "done");
  await world.gateway.idle();
});

it("paginates commands, handles collisions and never executes a search result automatically", async () => {
  await send(world, "/settings");
  const proc = world.fake.instances[0]!;
  proc.commands = [{ name: "queue", source: "extension" }, { name: "skill:demo", source: "skill" },
    ...Array.from({ length: 7 }, (_, i) => ({ name: "template-" + i, source: "prompt" }))];
  await send(world, "/commands");
  expect(plain(lastCard(world))).toContain("/pi /queue");
  expect(plain(lastCard(world))).toContain("/skill:demo");
  await click(world, findButton(lastCard(world), b => b.page === 1)!, { messageId: cardId() });
  expect(plain(lastCard(world))).toContain("template-6");
  await send(world, "/commands demo");
  expect(plain(lastCard(world))).not.toContain("template-");
  expect(proc.requests.some(r => r.type === "prompt")).toBe(false);
  proc.behavior.promptDisposition = "handled";
  await send(world, "/pi /queue arg");
  expect(proc.requests.at(-1)).toMatchObject({ type: "prompt", message: "/queue arg" });
});

it("supports Pi naming, resume and custom compaction instructions", async () => {
  await send(world, "/new first");
  await send(world, "/name renamed");
  await send(world, "/name");
  expect(plain(lastCard(world))).toContain("renamed");
  await send(world, "/new second");
  await send(world, "/resume renamed");
  expect(current().name).toBe("renamed");
  await send(world, "/compact 保留测试细节");
  expect(world.fake.instances[0]?.requests.at(-1)).toMatchObject({ type: "compact", customInstructions: "保留测试细节" });
});
