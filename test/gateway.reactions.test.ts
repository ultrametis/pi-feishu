import { afterEach, describe, expect, it } from "vitest";
import { cardTitle } from "./helpers/fake-transport.js";
import { click, findButton, plain, send, waitForCardText, waitForTitle } from "./helpers/gateway-helpers.js";
import { assistantMessageEvent, createTestWorld, emitTextRun, waitFor, type TestWorld } from "./helpers/world.js";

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

function reactionEventsFor(world: TestWorld, messageId: string) {
  return world.transport.reactionEvents.filter((event) => event.messageId === messageId);
}

function timelineFor(world: TestWorld, messageId: string) {
  return world.transport.timeline.filter((entry) => entry.messageId === messageId);
}

describe("Hermes-style Typing reaction", () => {
  it("reacts Typing on the inbound message, keeps it through streaming, and removes it only after the final card", async () => {
    const world = await makeWorld();
    world.transport.emitMessage({ messageId: "om_busy_1", content: "帮我分析这个项目" });
    await waitFor(() => world.transport.activeEmojis("om_busy_1").includes("Typing"), 1000, "Typing reaction added");
    await waitFor(() => world.transport.cards.length === 1, 1000, "run card sent");
    const runId = world.transport.cards[0]!.messageId;
    const proc = world.fake.instances[0]!;
    expect(world.transport.activeEmojis("om_busy_1")).toEqual(["Typing"]);
    expect(reactionEventsFor(world, "om_busy_1").map((event) => `${event.type}:${event.emojiType}`)).toEqual(["add:Typing"]);

    // Streaming updates keep arriving; Typing must stay until the whole run is finished.
    proc.emit({ type: "agent_start" });
    proc.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 0, delta: "第一段" }) });
    await waitForCardText(world, runId, "第一段");
    expect(world.transport.activeEmojis("om_busy_1")).toEqual(["Typing"]);
    expect(cardTitle(world.transport.latestCards.get(runId)!)).toBe("Pi · 正在处理");

    // A follow-up message gets its own Typing reaction, also held until the same run settles.
    await send(world, "/follow-up 再补充一点", { messageId: "om_busy_2" });
    expect(world.transport.activeEmojis("om_busy_1")).toEqual(["Typing"]);
    expect(world.transport.activeEmojis("om_busy_2")).toEqual(["Typing"]);
    expect(world.transport.markdowns.at(-1)?.markdown).toContain("后续队列");
    expect(world.fake.instances[0]!.requests.at(-1)).toMatchObject({ type: "follow_up", message: "再补充一点" });

    proc.emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "第一段，完成。" }], stopReason: "stop" },
    });
    proc.emit({ type: "agent_settled", aborted: false });
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();

    expect(world.transport.activeEmojis("om_busy_1")).toEqual([]);
    expect(world.transport.activeEmojis("om_busy_2")).toEqual([]);
    expect(reactionEventsFor(world, "om_busy_1").map((event) => `${event.type}:${event.emojiType}`)).toEqual(["add:Typing", "remove:Typing"]);
    expect(reactionEventsFor(world, "om_busy_2").map((event) => `${event.type}:${event.emojiType}`)).toEqual(["add:Typing", "remove:Typing"]);

    // Ordering: the final card patch must land before Typing is removed.
    const timeline = timelineFor(world, runId).concat(timelineFor(world, "om_busy_1"));
    const finalCardUpdate = world.transport.timeline.findIndex((entry) => entry.kind === "update_card" && entry.messageId === runId && String(entry.title).includes("已完成"));
    const typingRemoval = world.transport.timeline.findIndex((entry) => entry.kind === "remove_reaction" && entry.messageId === "om_busy_1");
    expect(finalCardUpdate).toBeGreaterThanOrEqual(0);
    expect(typingRemoval).toBeGreaterThan(finalCardUpdate);
    expect(timeline.length).toBeGreaterThan(0);
  });

  it("replaces Typing with CrossMark when the run fails", async () => {
    const world = await makeWorld({ defaultModel: { provider: "ghost", id: "missing" } });
    world.transport.emitMessage({ messageId: "om_fail_1", content: "触发模型错误" });
    await world.gateway.idle();
    const runId = world.transport.cards.at(-1)!.messageId;
    expect(cardTitle(world.transport.latestCards.get(runId)!)).toBe("Pi · 出错");
    expect(plain(world.transport.latestCards.get(runId))).toContain("无法使用模型");
    expect(reactionEventsFor(world, "om_fail_1").map((event) => `${event.type}:${event.emojiType}`)).toEqual([
      "add:Typing",
      "remove:Typing",
      "add:CrossMark",
    ]);
    expect(world.transport.activeEmojis("om_fail_1")).toEqual(["CrossMark"]);
    const typingRemoval = world.transport.timeline.findIndex((entry) => entry.kind === "remove_reaction" && entry.messageId === "om_fail_1");
    const finalCardUpdate = world.transport.timeline.findIndex((entry) => entry.kind === "update_card" && entry.messageId === runId);
    expect(typingRemoval).toBeGreaterThan(finalCardUpdate);
  });

  it("clears Typing without CrossMark when the user aborts a run", async () => {
    const world = await makeWorld({
      behavior: {
        onAbort: (proc) => {
          proc.emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } });
          proc.emit({ type: "agent_settled", aborted: true });
        },
      },
    });
    await send(world, "慢任务", { messageId: "om_abort_1" });
    const runId = world.transport.cards.at(-1)!.messageId;
    expect(world.transport.activeEmojis("om_abort_1")).toEqual(["Typing"]);
    const stopButton = findButton(world.transport.latestCards.get(runId), (value) => value.op === "stop" && value.from === "run")!;
    await click(world, stopButton, { messageId: runId });
    await waitForTitle(world, runId, "Pi · 已停止");
    await world.gateway.idle();
    expect(reactionEventsFor(world, "om_abort_1").map((event) => `${event.type}:${event.emojiType}`)).toEqual(["add:Typing", "remove:Typing"]);
    expect(world.transport.activeEmojis("om_abort_1")).toEqual([]);
  });

  it("flashes Typing for quick slash commands and removes it after the reply", async () => {
    const world = await makeWorld();
    await send(world, "/menu", { messageId: "om_cmd_1" });
    expect(cardTitle(world.transport.lastSentCard()).length).toBeGreaterThan(0);
    expect(reactionEventsFor(world, "om_cmd_1").map((event) => `${event.type}:${event.emojiType}`)).toEqual(["add:Typing", "remove:Typing"]);
    expect(world.transport.activeEmojis("om_cmd_1")).toEqual([]);
    const replyIndex = world.transport.timeline.findIndex((entry) => entry.kind === "send_card");
    const removeIndex = world.transport.timeline.findIndex((entry) => entry.kind === "remove_reaction" && entry.messageId === "om_cmd_1");
    expect(removeIndex).toBeGreaterThan(replyIndex);
  });

  it("does not react to unauthorized users, and can be disabled with reactions:false", async () => {
    const world = await makeWorld({ allowedOpenIds: ["ou_boss"] });
    world.transport.emitMessage({ messageId: "om_unauth", content: "hi", senderId: "ou_intruder" });
    await world.gateway.idle();
    expect(reactionEventsFor(world, "om_unauth")).toHaveLength(0);
    expect(world.transport.markdowns.at(-1)?.markdown).toContain("暂无使用权限");

    const disabledWorld = await makeWorld({ config: { reactions: false } });
    await send(disabledWorld, "你好", { messageId: "om_disabled" });
    expect(disabledWorld.transport.reactionEvents).toHaveLength(0);
  });

  it("never leaks a reaction when Typing is still being added while a fast command finishes", async () => {
    const world = await makeWorld();
    let release!: () => void;
    world.transport.reactionGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.transport.emitMessage({ messageId: "om_race_1", content: "/menu" });
    await waitFor(() => world.transport.cards.length === 1, 1000, "menu reply sent while addReaction pending");
    expect(world.transport.reactionEvents).toHaveLength(0);
    release();
    await world.gateway.idle();
    expect(reactionEventsFor(world, "om_race_1").map((event) => `${event.type}:${event.emojiType}`)).toEqual(["add:Typing", "remove:Typing"]);
    expect(world.transport.activeEmojis("om_race_1")).toEqual([]);
  });

  it("still completes the run when adding the reaction fails", async () => {
    const world = await makeWorld({
      behavior: { onPrompt: (proc) => emitTextRun(proc, "无表情也能完成") },
    });
    world.transport.failAddReactions = 1;
    await send(world, "你好", { messageId: "om_noreact" });
    const runId = world.transport.cards.at(-1)!.messageId;
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    expect(plain(world.transport.latestCards.get(runId))).toContain("无表情也能完成");
    expect(world.transport.reactionEvents).toHaveLength(0);
  });

  it("reports follow-up queue failures with CrossMark and keeps the original run's Typing reaction", async () => {
    const world = await makeWorld({
      behavior: {
        onFollowUp: () => {
          throw new Error("follow_up rejected");
        },
      },
    });
    world.transport.emitMessage({ messageId: "om_first", content: "长任务" });
    await waitFor(() => world.transport.cards.length === 1, 1000, "run card");
    const runId = world.transport.cards[0]!.messageId;
    await send(world, "/follow-up 补充失败的消息", { messageId: "om_second" });
    expect(plain(world.transport.lastSentCard())).toContain("加入队列失败");
    expect(reactionEventsFor(world, "om_second").map((event) => `${event.type}:${event.emojiType}`)).toEqual([
      "add:Typing",
      "remove:Typing",
      "add:CrossMark",
    ]);
    // The first message's run is untouched and still shows Typing.
    expect(world.transport.activeEmojis("om_first")).toEqual(["Typing"]);

    const proc = world.fake.instances[0]!;
    emitTextRun(proc, "完成");
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    expect(world.transport.activeEmojis("om_first")).toEqual([]);
  });
});
