import { afterEach, describe, expect, it } from "vitest";
import { cardTitle } from "./helpers/fake-transport.js";
import { click, lastCard, plain, send, waitForTitle } from "./helpers/gateway-helpers.js";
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

describe("PiFeishuGateway — access control", () => {
  it("rejects messages and card actions from users outside allowedOpenIds and tells them their open_id", async () => {
    const world = await makeWorld({
      allowedOpenIds: ["ou_boss"],
      behavior: { onPrompt: (proc) => emitTextRun(proc, "boss ok") },
    });

    world.transport.emitMessage({ content: "/menu", senderId: "ou_intruder" });
    await world.gateway.idle();
    expect(world.transport.cards).toHaveLength(0);
    expect(world.transport.markdowns).toHaveLength(1);
    expect(world.transport.markdowns[0]).toMatchObject({ chatId: "oc_chat_1", replyTo: "om_user_1" });
    expect(world.transport.markdowns[0]!.markdown).toContain("暂无使用权限");
    expect(world.transport.markdowns[0]!.markdown).toContain("ou_intruder");
    expect(world.manager.ensureChat("oc_chat_1").sessions).toHaveLength(0);

    // The allowed user opens a menu, then an intruder clicks one of its buttons.
    await send(world, "/menu", { senderId: "ou_boss" });
    const menuId = world.transport.cards.at(-1)!.messageId;
    world.transport.emitCardAction({ op: "session_new" }, { messageId: menuId, openId: "ou_intruder" });
    await world.gateway.idle();
    expect(world.manager.ensureChat("oc_chat_1").sessions).toHaveLength(0);
    expect(world.transport.updates).toHaveLength(0);
    expect(world.transport.markdowns.at(-1)!.markdown).toContain("ou_intruder");

    await click(world, { op: "session_new" }, { messageId: menuId, openId: "ou_boss" });
    expect(world.manager.ensureChat("oc_chat_1").sessions).toHaveLength(1);

    await send(world, "干活", { senderId: "ou_boss" });
    const runId = world.transport.cards.at(-1)!.messageId;
    await waitForTitle(world, runId, "Pi · 已完成");
    expect(plain(world.transport.latestCards.get(runId))).toContain("boss ok");
  });

  it("ignores duplicate deliveries of the same message id", async () => {
    const world = await makeWorld({
      behavior: { onPrompt: (proc) => emitTextRun(proc, "ok") },
    });
    world.transport.emitMessage({ messageId: "om_same_1", content: "只处理一次" });
    await world.gateway.idle();
    const cardsAfterFirst = world.transport.cards.length;
    world.transport.emitMessage({ messageId: "om_same_1", content: "只处理一次" });
    await world.gateway.idle();
    expect(cardsAfterFirst).toBe(1);
    expect(world.transport.cards).toHaveLength(1);
    expect(world.manager.ensureChat("oc_chat_1").sessions[0]!.messageCount).toBe(1);
    expect(world.fake.instances[0]!.requests.filter((request) => request.type === "prompt")).toHaveLength(1);
  });

  it("ignores welcome events triggered by unauthorized operators but greets allowed ones", async () => {
    const world = await makeWorld({ allowedOpenIds: ["ou_boss"] });
    world.transport.emitBotAdded("oc_group_1", "ou_intruder");
    await world.gateway.idle();
    expect(world.transport.cards).toHaveLength(0);

    world.transport.emitBotAdded("oc_group_2", "ou_boss");
    await world.gateway.idle();
    expect(world.transport.cards).toHaveLength(1);
    expect(world.transport.cards[0]!.chatId).toBe("oc_group_2");
    expect(cardTitle(world.transport.cards[0]!.card)).toBe("Pi 编程助手");
  });
});

describe("PiFeishuGateway — context compaction", () => {
  it("compacts the active session, replacing the placeholder with a status card, and blocks while running", async () => {
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc, command) => {
          if (command.message.startsWith("LONG")) return;
          emitTextRun(proc, "ok");
        },
      },
    });

    await send(world, "/compact");
    expect(cardTitle(lastCard(world))).toBe("Pi 编程助手");
    expect(plain(lastCard(world))).toContain("当前没有活动会话");

    await send(world, "hi");
    const runId = world.transport.cards.at(-1)!.messageId;
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    const proc = world.fake.instances[0]!;

    await send(world, "/compact");
    const placeholderId = world.transport.cards.at(-1)!.messageId;
    const compactCard = world.transport.latestCards.get(placeholderId)!;
    expect(cardTitle(compactCard)).toBe("Pi 编程助手");
    expect(plain(compactCard)).toContain("上下文已压缩");
    expect(proc.requests.filter((request) => request.type === "compact")).toHaveLength(1);

    await send(world, "LONG task");
    const runningSession = world.manager.ensureChat("oc_chat_1").sessions[0]!;
    expect(world.manager.isRunning(runningSession.id)).toBe(true);
    const before = proc.requests.filter((request) => request.type === "compact").length;
    await send(world, "/compact");
    expect(cardTitle(lastCard(world))).toBe("Pi 编程助手");
    expect(plain(lastCard(world))).toContain("请先停止任务");
    expect(proc.requests.filter((request) => request.type === "compact")).toHaveLength(before);
  });

  it("reports compaction failures on the placeholder card", async () => {
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc) => emitTextRun(proc, "ok"),
        onCompact: () => {
          throw new Error("nothing to compact");
        },
      },
    });
    await send(world, "hi");
    await waitForTitle(world, world.transport.cards.at(-1)!.messageId, "Pi · 已完成");
    await world.gateway.idle();
    await send(world, "/compact");
    const card = world.transport.latestCards.get(world.transport.cards.at(-1)!.messageId)!;
    expect(cardTitle(card)).toBe("Pi 编程助手");
    expect(plain(card)).toContain("压缩上下文失败");
    expect(plain(card)).toContain("nothing to compact");
  });
});
