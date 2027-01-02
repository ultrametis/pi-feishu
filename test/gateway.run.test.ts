import { afterEach, describe, expect, it } from "vitest";
import { cardTitle } from "./helpers/fake-transport.js";
import { buttons, click, findButton, lastCard, plain, send, sleep, waitForCardText, waitForTitle } from "./helpers/gateway-helpers.js";
import { assistantMessageEvent, createTestWorld, emitTextRun, SAMPLE_USAGE, waitFor, type TestWorld } from "./helpers/world.js";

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

function latestSentCardId(world: TestWorld): string {
  const record = world.transport.cards.at(-1);
  if (!record) throw new Error("no card sent");
  return record.messageId;
}

describe("PiFeishuGateway — streaming runs", () => {
  it("auto-creates a session, streams text/tool progress into one card, and finalizes it", async () => {
    const world = await makeWorld({ showThinking: true });
    await send(world, "帮我检查项目");
    const runId = latestSentCardId(world);
    const chat = world.manager.ensureChat("oc_chat_1");
    const session = chat.sessions[0]!;
    expect(session.name).toContain("project-alpha");
    expect(chat.activeSessionId).toBe(session.id);

    let card = world.transport.latestCards.get(runId)!;
    expect(cardTitle(card)).toBe("Pi · 正在处理");
    expect(plain(card)).toContain("等待模型输出");
    expect(findButton(card, (value) => value.op === "stop" && value.from === "run")).toMatchObject({ op: "stop", from: "run", sid: session.id });

    const proc = world.fake.instances[0]!;
    expect(proc.options.cwd).toBe(world.projectDir);
    expect(proc.requests.map((request) => request.type)).toEqual(["get_state", "set_model", "prompt"]);
    expect(proc.requests.at(-1)).toMatchObject({ type: "prompt", message: "帮我检查项目" });
    expect(world.manager.isRunning(session.id)).toBe(true);

    proc.emit({ type: "agent_start" });
    proc.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("thinking_start", { contentIndex: 0 }) });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("thinking_delta", { contentIndex: 0, delta: "先看看目录结构" }) });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_start", { contentIndex: 1 }) });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 1, delta: "第一段" }), usage: SAMPLE_USAGE });
    card = await waitForCardText(world, runId, "第一段");
    expect(cardTitle(card)).toBe("Pi · 正在处理");
    expect(plain(card)).toContain("先看看目录结构");
    expect(plain(card)).toContain("正在生成");

    proc.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hi" } });
    card = await waitForCardText(world, runId, "echo hi");
    expect(plain(card)).toContain("bash");
    expect(plain(card)).toContain("运行中");
    proc.emit({ type: "tool_execution_update", toolCallId: "t1", partialResult: { content: [{ type: "text", text: "hi from tool" }] } });
    card = await waitForCardText(world, runId, "hi from tool");
    proc.emit({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hi from tool\nsecond line" }] },
      isError: false,
      durationMs: 35,
    });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 1, delta: "，第二段" }) });
    await waitForCardText(world, runId, "第二段");
    card = world.transport.latestCards.get(runId)!;
    expect(cardTitle(card)).toBe("Pi · 正在处理");
    expect(plain(card)).toContain("第二段");
    expect(plain(card)).toContain("second line");

    proc.emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "第一段，第二段。" }], stopReason: "stop", usage: SAMPLE_USAGE },
    });
    proc.emit({ type: "turn_end", message: { role: "assistant" }, toolResults: [] });
    proc.emit({ type: "agent_end", messages: [], willRetry: false });
    expect(cardTitle(world.transport.latestCards.get(runId)!)).toBe("Pi · 正在处理"); // agent_end is not terminal
    proc.emit({ type: "agent_settled", aborted: false });
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();

    card = world.transport.latestCards.get(runId)!;
    expect(plain(card)).toContain("第一段，第二段。");
    expect(plain(card)).toContain("bash");
    expect(plain(card)).toContain("echo hi");
    expect(plain(card)).toContain("second line");
    expect(plain(card)).toContain("150 tokens");
    expect(plain(card)).toContain("$0.0010");
    expect(buttons(card)).toHaveLength(0);
    expect(session.messageCount).toBe(1);
    expect(world.manager.isRunning(session.id)).toBe(false);
    expect(world.fake.instances[0]!.alive).toBe(true);

    const intermediate = world.transport.updates.filter((update) => update.messageId === runId).map((update) => JSON.stringify(update.card));
    expect(intermediate.length).toBeGreaterThanOrEqual(3);
    expect(intermediate.some((text) => text.includes("第一段"))).toBe(true);
    expect(intermediate.some((text) => text.includes("Pi · 正在处理"))).toBe(true);
    expect(JSON.stringify(card)).toContain("Pi · 已完成");
  });

  it("hides thinking unless showThinking is enabled", async () => {
    const world = await makeWorld({ showThinking: false });
    await send(world, "想想");
    const runId = latestSentCardId(world);
    const proc = world.fake.instances[0]!;
    proc.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("thinking_delta", { contentIndex: 0, delta: "秘密思考" }) });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 1, delta: "公开回答" }) });
    await waitForCardText(world, runId, "公开回答");
    expect(plain(world.transport.latestCards.get(runId))).not.toContain("秘密思考");
    emitTextRun(proc, "公开回答");
    await waitForTitle(world, runId, "Pi · 已完成");
    expect(plain(world.transport.latestCards.get(runId))).not.toContain("秘密思考");
  });

  it("stops a run through the card button and then reports nothing left to stop", async () => {
    const world = await makeWorld({
      behavior: {
        onAbort: (proc) => {
          proc.emit({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: "半截回答" }], stopReason: "aborted" },
          });
          proc.emit({ type: "agent_settled", aborted: true });
        },
      },
    });
    await send(world, "慢任务");
    const runId = latestSentCardId(world);
    const session = world.manager.ensureChat("oc_chat_1").sessions[0]!;
    const stopButton = findButton(world.transport.latestCards.get(runId), (value) => value.op === "stop" && value.from === "run")!;
    expect(stopButton).toBeDefined();
    await click(world, stopButton, { messageId: runId });
    await waitForTitle(world, runId, "Pi · 已停止");
    await world.gateway.idle();

    const card = world.transport.latestCards.get(runId)!;
    expect(plain(card)).toContain("半截回答");
    expect(buttons(card)).toHaveLength(0);
    expect(card.header).toMatchObject({ template: "grey" });
    expect(world.fake.instances[0]!.requests.some((request) => request.type === "abort")).toBe(true);
    expect(world.manager.isRunning(session.id)).toBe(false);

    await send(world, "/stop");
    expect(cardTitle(lastCard(world))).toBe("Pi 编程助手");
    expect(plain(lastCard(world))).toContain("当前没有正在运行的任务");
  });

  it("aborts via /stop, keeps the original run card updating, and handles crashes as errors", async () => {
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc, command) => {
          if (command.message === "crash me") return;
        },
        onAbort: (proc) => {
          proc.emit({ type: "agent_settled", aborted: true });
        },
      },
    });
    await send(world, "crash me");
    const runId = latestSentCardId(world);
    const proc = world.fake.instances[0]!;
    await send(world, "/stop");
    expect(cardTitle(lastCard(world))).toBe("Pi 编程助手");
    expect(plain(lastCard(world))).toContain("已发送停止请求");
    await waitForTitle(world, runId, "Pi · 已停止");
    expect(world.manager.isRunning(world.manager.ensureChat("oc_chat_1").sessions[0]!.id)).toBe(false);

    await send(world, "crash me");
    const crashRunId = latestSentCardId(world);
    const activeProc = world.fake.instances.at(-1)!;
    activeProc.emit({ type: "agent_start" });
    activeProc.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    activeProc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 0, delta: "写到一半" }) });
    await waitForCardText(world, crashRunId, "写到一半");
    activeProc.crash(137, "SIGKILL");
    await waitForTitle(world, crashRunId, "Pi · 出错");
    await world.gateway.idle();
    const crashCard = world.transport.latestCards.get(crashRunId)!;
    expect(plain(crashCard)).toContain("写到一半");
    expect(plain(crashCard)).toContain("Pi 进程意外退出");
    expect(buttons(crashCard)).toHaveLength(0);
  });

  it("turns a bad default model into an error card and recovers after clearing it", async () => {
    const world = await makeWorld({ defaultModel: { provider: "ghost", id: "missing" } });
    let settled = false;
    world.fake.behavior.onPrompt = (proc) => {
      emitTextRun(proc, "恢复了");
      settled = true;
    };
    await send(world, "第一次尝试");
    const failedId = latestSentCardId(world);
    let card = world.transport.latestCards.get(failedId)!;
    expect(cardTitle(card)).toBe("Pi · 出错");
    expect(plain(card)).toContain("无法使用模型 ghost/missing");
    expect(plain(card)).toContain("/model");
    expect(buttons(card)).toHaveLength(0);
    expect(world.manager.liveCount()).toBe(0);
    const session = world.manager.ensureChat("oc_chat_1").sessions[0]!;
    expect(session.messageCount).toBe(0);

    await send(world, "/model auto");
    expect(world.configStore.data.defaultModel).toBeNull();
    expect(plain(lastCard(world))).toContain("已清除默认模型");

    await send(world, "第二次尝试");
    const okId = latestSentCardId(world);
    await waitForTitle(world, okId, "Pi · 已完成");
    await world.gateway.idle();
    card = world.transport.latestCards.get(okId)!;
    expect(settled).toBe(true);
    expect(plain(card)).toContain("恢复了");
    expect(session.messageCount).toBe(1);
    expect(session.model).toEqual({ provider: "anthropic", id: "claude-sonnet" });
  });

  it("supports image-only messages by downloading the image and passing it to Pi", async () => {
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc, command) => emitTextRun(proc, `images:${command.images?.length ?? 0}`),
      },
    });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    world.transport.images.set("img_key_1", png);
    world.transport.emitMessage({ content: "", resources: [{ type: "image", fileKey: "img_key_1" }] });
    await world.gateway.idle();
    const runId = latestSentCardId(world);
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    const proc = world.fake.instances[0]!;
    const promptRequest = proc.requests.find((request) => request.type === "prompt");
    expect(promptRequest).toMatchObject({ type: "prompt", message: "请查看并处理这张图片。" });
    if (promptRequest?.type === "prompt") {
      expect(promptRequest.images).toHaveLength(1);
      expect(promptRequest.images?.[0]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    }
    expect(plain(world.transport.latestCards.get(runId))).toContain("images:1");
  });

  it("reports image download failures without creating a session or starting Pi", async () => {
    const world = await makeWorld();
    world.transport.emitMessage({ content: "", resources: [{ type: "image", fileKey: "missing" }] });
    await world.gateway.idle();
    expect(world.fake.instances).toHaveLength(0);
    expect(world.manager.ensureChat("oc_chat_1").sessions).toHaveLength(0);
    expect(cardTitle(lastCard(world))).toBe("Pi 编程助手");
    expect(plain(lastCard(world))).toContain("图片下载失败");
  });

  it("rejects unsupported non-text message types and ignores empty messages", async () => {
    const world = await makeWorld();
    world.transport.emitMessage({ content: "", resources: [{ type: "file", fileKey: "file_1", fileName: "a.pdf" }] });
    await world.gateway.idle();
    expect(plain(lastCard(world))).toContain("暂不支持这种消息类型（file）");
    world.transport.emitMessage({ content: "   ", resources: [] });
    await world.gateway.idle();
    expect(cardTitle(lastCard(world))).toBe("Pi 编程助手");
    expect(world.fake.instances).toHaveLength(0);
  });

  it("splits long final answers into a card plus follow-up markdown messages", async () => {
    const longAnswer = `开头标记${"甲".repeat(5200)}尾部标记`;
    const world = await makeWorld({
      behavior: {
        onPrompt: (proc) => emitTextRun(proc, longAnswer),
      },
    });
    await send(world, "写长一点");
    const runId = latestSentCardId(world);
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    const card = world.transport.latestCards.get(runId)!;
    expect(plain(card)).toContain("开头标记");
    expect(plain(card)).not.toContain("尾部标记");
    expect(plain(card)).toContain("内容较长");
    expect(plain(card)).toContain("其余内容随后发送");
    const tail = world.transport.markdowns.find((message) => message.chatId === "oc_chat_1" && message.markdown.includes("尾部标记"));
    expect(tail).toBeDefined();
    expect(tail!.markdown).not.toContain("开头标记");
    expect(tail!.markdown.startsWith("甲")).toBe(true);
  });

  it("shows extension notifications and auto-cancelled dialogs as notes on the run card", async () => {
    const world = await makeWorld();
    await send(world, "触发扩展");
    const runId = latestSentCardId(world);
    const proc = world.fake.instances[0]!;
    proc.emit({ type: "agent_start" });
    proc.emitUiRequest({ id: "ui-1", method: "notify", message: "权限检查已通过", notifyType: "info" });
    await waitForCardText(world, runId, "权限检查已通过");
    proc.emitUiRequest({ id: "ui-2", method: "confirm", title: "允许执行 rm -rf？" });
    await waitForCardText(world, runId, "已自动取消");
    expect(plain(world.transport.latestCards.get(runId))).toContain("允许执行 rm -rf？");
    proc.emit({ type: "agent_settled", aborted: false });
    await waitForTitle(world, runId, "Pi · 已完成");
    const finalPlain = plain(world.transport.latestCards.get(runId));
    expect(finalPlain).toContain("扩展通知");
    expect(finalPlain).toContain("已自动取消");
  });

  it("finalizes prompts handled by extension commands without waiting for agent_settled", async () => {
    const world = await makeWorld({ behavior: { promptDisposition: "handled" } });
    await send(world, "/some-extension-command arg1");
    const runId = latestSentCardId(world);
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    const card = world.transport.latestCards.get(runId)!;
    expect(plain(card)).toContain("命令已执行");
    expect(plain(card)).toContain("由扩展处理");
    expect(world.manager.isRunning(world.manager.ensureChat("oc_chat_1").sessions[0]!.id)).toBe(false);
    expect(world.fake.instances[0]!.requests.at(-1)).toMatchObject({ type: "prompt", message: "/some-extension-command arg1" });
  });

  it("queues follow-ups with a note and keeps streaming updates while a run is active", async () => {
    const world = await makeWorld({
      behavior: {
        onFollowUp: (proc, command) => {
          queueMicrotask(() => {
            proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 2, delta: `处理后续:${command.message}` }) });
            proc.emit({ type: "agent_settled", aborted: false });
          });
        },
      },
    });
    await send(world, "第一件事");
    const runId = latestSentCardId(world);
    const proc = world.fake.instances[0]!;
    proc.emit({ type: "agent_start" });
    proc.emit({ type: "message_start", message: { role: "assistant", content: [] } });
    proc.emit({ type: "message_update", assistantMessageEvent: assistantMessageEvent("text_delta", { contentIndex: 0, delta: "先做事" }) });
    await waitForCardText(world, runId, "先做事");
    await send(world, "接着做第二件事");
    expect(world.transport.markdowns.at(-1)?.markdown).toContain("后续队列");
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    await sleep(15);
    expect(plain(world.transport.latestCards.get(runId))).toContain("处理后续:接着做第二件事");
    expect(world.fake.instances[0]!.requests.filter((request) => request.type === "follow_up")).toHaveLength(1);
    expect(world.fake.instances[0]!.requests.filter((request) => request.type === "prompt")).toHaveLength(1);
  });

  it("sends images from Pi tool results and custom messages to Feishu when the run finishes", async () => {
    const world = await makeWorld();
    await send(world, "帮我看看这张图");
    const runId = latestSentCardId(world);
    const proc = world.fake.instances[0]!;
    const png = Buffer.from("fake-png-bytes").toString("base64");
    proc.emit({ type: "agent_start" });
    proc.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "shot.png" } });
    proc.emit({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "read",
      result: { content: [{ type: "text", text: "Read image" }, { type: "image", data: png, mimeType: "image/png" }] },
      isError: false,
      durationMs: 5,
    });
    proc.emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "图片已读取。" }], stopReason: "stop", usage: SAMPLE_USAGE },
    });
    proc.emit({ type: "agent_settled", aborted: false });
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    expect(world.transport.outboundImages).toHaveLength(1);
    expect(world.transport.outboundImages[0]!.chatId).toBe("oc_chat_1");
    expect(world.transport.outboundImages[0]!.data.toString("base64")).toBe(png);
    expect(world.transport.outboundImages[0]!.mimeType).toBe("image/png");
    expect(world.transport.outboundImages[0]!.replyTo).toBeDefined();
  });

  it("warns in chat when a Pi image cannot be sent to Feishu", async () => {
    const world = await makeWorld();
    world.transport.failImageSends = 1;
    await send(world, "发图失败测试");
    const runId = latestSentCardId(world);
    const proc = world.fake.instances[0]!;
    const png = Buffer.from("fake-png-bytes").toString("base64");
    proc.emit({
      type: "message_end",
      message: { role: "custom", content: [{ type: "image", data: png, mimeType: "image/png" }] },
    });
    proc.emit({ type: "agent_settled", aborted: false });
    await waitForTitle(world, runId, "Pi · 已完成");
    await world.gateway.idle();
    expect(world.transport.outboundImages).toHaveLength(0);
    expect(world.transport.markdowns.at(-1)?.markdown).toContain("未能发送到飞书");
  });

  it("retries the initial card without replyTo when replying fails, and shows retry status", async () => {
    const world = await makeWorld({ transport: { failCardSends: 1 } });
    await send(world, "/menu");
    expect(world.transport.cards).toHaveLength(1);
    expect(world.transport.cards[0]!.replyTo).toBeUndefined();
    expect(cardTitle(world.transport.cards[0]!.card)).toBe("Pi 编程助手");

    const runWorld = await makeWorld();
    await send(runWorld, "会重试");
    const runId = latestSentCardId(runWorld);
    const proc = runWorld.fake.instances[0]!;
    proc.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
    const retryCard = await waitForCardText(runWorld, runId, "重试");
    expect(cardTitle(retryCard)).toBe("Pi · 正在重试");
    expect(plain(retryCard)).toContain("529 overloaded");
    proc.emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: "最终失败：额度不足" });
    proc.emit({ type: "agent_settled", aborted: false });
    await waitForTitle(runWorld, runId, "Pi · 出错");
    await runWorld.gateway.idle();
    const failed = runWorld.transport.latestCards.get(runId)!;
    expect(plain(failed)).toContain("最终失败：额度不足");
    expect(plain(failed)).toContain("出错");
  });
});
