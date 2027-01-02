import { describe, expect, it } from "vitest";
import { RunTracker, extractContentText, extractImageBlocks, finalizeSnapshot, summarizeArgs } from "../src/pi/run-state.js";

const usage = { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 125, cost: { total: 0.002 } };

describe("RunTracker", () => {
  it("streams text deltas and replaces them with the authoritative message", () => {
    const tracker = new RunTracker("s-1", () => 1000);
    tracker.apply({ type: "agent_start" });
    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" }, usage });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" } });
    expect(tracker.snapshot.answer).toBe("Hello");
    expect(tracker.snapshot.phase).toBe("streaming");
    expect(tracker.snapshot.usage?.totalTokens).toBe(125);

    tracker.apply({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Hello!" }], stopReason: "stop", usage },
    });
    expect(tracker.snapshot.answer).toBe("Hello!");
    tracker.apply({ type: "agent_end", messages: [], willRetry: false });
    expect(tracker.snapshot.phase).toBe("streaming"); // agent_end alone is not terminal
    tracker.apply({ type: "agent_settled", aborted: false });
    expect(tracker.snapshot.phase).toBe("done");
    expect(tracker.snapshot.statusText).toBe("已完成");
    expect(tracker.snapshot.turns).toBe(0);
  });

  it("joins multiple assistant turns around tool calls", () => {
    const tracker = new RunTracker("s-1", () => 1);
    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "先看目录。" } });
    tracker.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "先看目录。" }], stopReason: "toolUse" } });

    tracker.apply({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls -la" } });
    expect(tracker.snapshot.phase).toBe("tool");
    expect(tracker.snapshot.tools[0]).toMatchObject({ id: "t1", name: "bash", argsSummary: "ls -la", status: "running" });
    tracker.apply({ type: "tool_execution_update", toolCallId: "t1", partialResult: { content: [{ type: "text", text: "file-a\n" }] } });
    expect(tracker.snapshot.tools[0]?.output).toBe("file-a\n");
    tracker.apply({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "file-a\nfile-b" }] },
      isError: false,
      durationMs: 42,
    });
    expect(tracker.snapshot.tools[0]).toMatchObject({ status: "done", durationMs: 42, output: "file-a\nfile-b" });

    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "看完了。" } });
    expect(tracker.snapshot.answer).toBe("先看目录。\n\n看完了。");
    tracker.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "看完了。" }], stopReason: "stop" } });
    tracker.apply({ type: "agent_settled", aborted: false });
    expect(tracker.snapshot.answer).toBe("先看目录。\n\n看完了。");
    expect(tracker.snapshot.phase).toBe("done");
  });

  it("keeps thinking separate and handles thinking deltas/end", () => {
    const tracker = new RunTracker("s-1");
    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "想一想" } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "想清楚了" } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "答案" } });
    expect(tracker.snapshot.thinking).toBe("想清楚了");
    expect(tracker.snapshot.answer).toBe("答案");
  });

  it("marks tool errors and continues", () => {
    const tracker = new RunTracker("s-1");
    tracker.apply({ type: "tool_execution_start", toolCallId: "t9", toolName: "read", args: { path: "missing.txt" } });
    tracker.apply({ type: "tool_execution_end", toolCallId: "t9", toolName: "read", isError: true, result: { content: [{ type: "text", text: "ENOENT" }] } });
    expect(tracker.snapshot.tools[0]).toMatchObject({ status: "error", isError: true, output: "ENOENT" });
    expect(tracker.snapshot.phase).toBe("streaming");
    tracker.apply({ type: "agent_settled", aborted: false });
    expect(tracker.snapshot.phase).toBe("done");
  });

  it("handles retries: a failed attempt followed by recovery clears the error", () => {
    const tracker = new RunTracker("s-1");
    tracker.apply({ type: "agent_start" });
    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
    expect(tracker.snapshot.error).toBe("529 overloaded");
    expect(tracker.snapshot.phase).toBe("error");

    tracker.apply({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
    expect(tracker.snapshot.phase).toBe("retrying");
    expect(tracker.snapshot.error).toBeUndefined();
    expect(tracker.snapshot.statusText).toContain("重试");

    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "恢复了" } });
    tracker.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "恢复了" }], stopReason: "stop" } });
    tracker.apply({ type: "auto_retry_end", success: true, attempt: 1 });
    tracker.apply({ type: "agent_settled", aborted: false });
    expect(tracker.snapshot.error).toBeUndefined();
    expect(tracker.snapshot.phase).toBe("done");
    expect(tracker.snapshot.answer).toBe("恢复了");
  });

  it("keeps the final error when retries exhaust", () => {
    const tracker = new RunTracker("s-1");
    tracker.apply({ type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 2000, errorMessage: "boom" });
    tracker.apply({ type: "auto_retry_end", success: false, attempt: 3, finalError: "429 rate limited" });
    tracker.apply({ type: "agent_settled", aborted: false });
    expect(tracker.snapshot.phase).toBe("error");
    expect(tracker.snapshot.error).toBe("429 rate limited");
  });

  it("records aborts as a terminal aborted state", () => {
    const tracker = new RunTracker("s-1");
    tracker.apply({ type: "message_start", message: { role: "assistant", content: [] } });
    tracker.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "半截" } });
    tracker.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "半截" }], stopReason: "aborted" } });
    tracker.apply({ type: "agent_settled", aborted: true });
    expect(tracker.snapshot.phase).toBe("aborted");
    expect(tracker.snapshot.aborted).toBe(true);
    expect(tracker.snapshot.answer).toBe("半截");
    expect(tracker.snapshot.error).toBeUndefined();
  });

  it("tracks compaction, extension notes and deduplicates notes", () => {
    const tracker = new RunTracker("s-1");
    expect(tracker.apply({ type: "compaction_start", reason: "threshold" })).toBe(true);
    expect(tracker.snapshot.phase).toBe("compacting");
    expect(tracker.snapshot.statusText).toContain("压缩");
    tracker.apply({ type: "compaction_end", aborted: false, result: { summary: "s" }, willRetry: false });
    expect(tracker.snapshot.notes).toContain("上下文已压缩");
    expect(tracker.apply({ type: "extension_error", extensionPath: "/x.ts", event: "tool_call", error: "boom" })).toBe(true);
    expect(tracker.snapshot.notes.some((note) => note.includes("扩展错误"))).toBe(true);
    expect(tracker.addNote("same")).toBe(true);
    expect(tracker.addNote("same")).toBe(false);
    for (let index = 0; index < 10; index += 1) tracker.addNote(`note-${index}`);
    expect(tracker.snapshot.notes.length).toBeLessThanOrEqual(6);
    expect(tracker.apply({ type: "unknown_event" })).toBe(false);
  });

  it("finishes handled commands and errors", () => {
    const handled = new RunTracker("s-1");
    handled.apply({ type: "agent_start" });
    const done = handled.finishHandled();
    expect(done.phase).toBe("done");
    expect(done.statusText).toBe("命令已执行");

    const failed = new RunTracker("s-1");
    finalizeSnapshot(failed.snapshot, 5);
    expect(failed.snapshot.phase).toBe("done");
    const errorSnap = failed.finishWithError(new Error("kaput"));
    expect(errorSnap.phase).toBe("error");
    expect(errorSnap.error).toBe("kaput");
  });
});

describe("run-state helpers", () => {
  it("extracts text from strings, blocks, nested content and objects", () => {
    expect(extractContentText("abc")).toBe("abc");
    expect(extractContentText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\n[图片]\nb");
    expect(extractContentText({ content: [{ type: "text", text: "nested" }] })).toBe("nested");
    expect(extractContentText({ text: "direct" })).toBe("direct");
    expect(extractContentText(null)).toBe("");
  });

  it("extracts image blocks from payloads and captures images emitted by Pi during a run", () => {
    const png = Buffer.from("fake-png-bytes").toString("base64");
    const jpeg = Buffer.from("fake-jpeg-bytes").toString("base64");
    expect(extractImageBlocks({ content: [{ type: "text", text: "ok" }, { type: "image", data: png, mimeType: "image/png" }] })).toEqual([
      { data: png, mimeType: "image/png" },
    ]);
    expect(extractImageBlocks({ content: [{ type: "image", data: png }] })).toEqual([{ data: png, mimeType: "image/png" }]);
    expect(extractImageBlocks("text")).toEqual([]);
    expect(extractImageBlocks(null)).toEqual([]);

    const tracker = new RunTracker("s-1", () => 1);
    // The user's own prompt images echoed by Pi must not be sent back to Feishu.
    tracker.apply({ type: "message_end", message: { role: "user", content: [{ type: "image", data: png, mimeType: "image/png" }] } });
    expect(tracker.snapshot.images).toEqual([]);

    // A tool result image is captured once even when the toolResult message repeats it.
    tracker.apply({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "shot.png" } });
    tracker.apply({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "read",
      result: { content: [{ type: "text", text: "Read image" }, { type: "image", data: png, mimeType: "image/png" }] },
      isError: false,
    });
    tracker.apply({
      type: "message_end",
      message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "image", data: png, mimeType: "image/png" }], isError: false },
    });
    tracker.apply({
      type: "message_end",
      message: { role: "custom", content: [{ type: "text", text: "生成结果" }, { type: "image", data: jpeg, mimeType: "image/jpeg" }] },
    });
    expect(tracker.snapshot.images).toHaveLength(2);
    expect(tracker.snapshot.images[0]).toMatchObject({ mimeType: "image/png", data: png });
    expect(tracker.snapshot.images[1]).toMatchObject({ mimeType: "image/jpeg", data: jpeg });
    expect(tracker.snapshot.images[0]!.key).not.toBe(tracker.snapshot.images[1]!.key);
  });

  it("summarises tool args by priority keys", () => {
    expect(summarizeArgs({ command: "npm test", path: "x" })).toBe("npm test");
    expect(summarizeArgs({ path: "/tmp/a", content: "..." })).toBe("/tmp/a");
    expect(summarizeArgs({ foo: "bar" })).toContain("foo");
    expect(summarizeArgs({})).toBe("");
    expect(summarizeArgs(undefined)).toBe("");
  });
});
