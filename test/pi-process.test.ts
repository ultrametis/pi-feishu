import os from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PiRpcProcess } from "../src/pi/process.js";
import { PiRpcError, type ExtensionUiRequest, type PiProcessExit, type RpcModel, type RpcSessionState } from "../src/pi/types.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createProcess(extraArgs: string[] = []): PiRpcProcess {
  return new PiRpcProcess({
    command: process.execPath,
    args: [FIXTURE, "--mode", "rpc", ...extraArgs],
    cwd: os.tmpdir(),
    stopGraceMs: 600,
  });
}

describe("PiRpcProcess", () => {
  it("speaks strict JSONL with a real child process: responses by id, U+2028-safe framing, events and shutdown", async () => {
    const proc = createProcess(["--name", "测试会话"]);
    const events: Array<Record<string, unknown>> = [];
    const exits: PiProcessExit[] = [];
    const unsub = proc.onEvent((event) => events.push(event));
    proc.onExit((info) => exits.push(info));

    await proc.start();
    expect(proc.isAlive()).toBe(true);
    expect(typeof proc.pid).toBe("number");

    const state = await proc.request<RpcSessionState>({ type: "get_state" });
    expect(state.sessionName).toBe("测试会话");
    expect(state.sessionFile).toContain("fake-pi-");
    expect(state.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet" });

    const catalog = await proc.request<{ models: RpcModel[] }>({ type: "get_available_models" });
    expect(catalog.models.map((model) => model.id)).toEqual(["claude-sonnet", "gpt-5"]);

    // U+2028/U+2029 are valid inside JSON strings and must not be treated as line boundaries.
    const tricky = "第一行\u2028第二行\u2029结尾";
    const result = await proc.request<{ disposition: string }>({ type: "prompt", message: tricky });
    expect(result.disposition).toBe("started");
    await waitUntil(() => events.some((event) => event.type === "agent_settled"));

    const updates = events.filter((event) => event.type === "message_update");
    const deltas = updates.map((event) => (event.assistantMessageEvent as { delta?: string }).delta ?? "").join("");
    expect(deltas).toBe(`echo:${tricky} done`);
    const messageEnd = events.find((event) => event.type === "message_end") as { message?: { content?: Array<{ text?: string }> } } | undefined;
    expect(messageEnd?.message?.content?.[0]?.text).toBe(`echo:${tricky} done`);
    expect(events.some((event) => event.type === "message_start")).toBe(true);

    await expect(proc.request({ type: "set_model", provider: "nope", modelId: "x" })).rejects.toBeInstanceOf(PiRpcError);
    await expect(proc.request({ type: "set_model", provider: "nope", modelId: "x" })).rejects.toMatchObject({ command: "set_model" });
    await expect(proc.request({ type: "set_model", provider: "openai", modelId: "gpt-5" })).resolves.toMatchObject({ id: "gpt-5" });
    const updated = await proc.request<RpcSessionState>({ type: "get_state" });
    expect(updated.model?.id).toBe("gpt-5");

    unsub();
    await proc.stop();
    expect(proc.isAlive()).toBe(false);
    expect(exits.at(-1)?.expected).toBe(true);
    await proc.stop(); // idempotent
    await expect(proc.request({ type: "get_state" })).rejects.toMatchObject({ code: "not_running" });
  });

  it("auto-cancels blocking extension UI dialogs and surfaces them to the observer", async () => {
    const proc = createProcess(["--no-session"]);
    const events: Array<Record<string, unknown>> = [];
    const uiRequests: ExtensionUiRequest[] = [];
    proc.onEvent((event) => events.push(event));
    proc.onExtensionUiRequest((request) => uiRequests.push(request));

    await proc.start();
    try {
      const result = await proc.request<{ disposition: string }>({ type: "prompt", message: "__UI__" });
      expect(result.disposition).toBe("started");
      await waitUntil(() => events.some((event) => event.type === "agent_settled"));
      expect(uiRequests).toHaveLength(1);
      expect(uiRequests[0]).toMatchObject({ method: "confirm", title: "允许执行危险操作吗？" });
      const messageEnd = events.find((event) => event.type === "message_end") as { message?: { content?: Array<{ text?: string }> } } | undefined;
      expect(messageEnd?.message?.content?.[0]?.text).toBe("ui_cancelled=true");
      // The blocking dialog request itself is not forwarded as a session event.
      expect(events.some((event) => event.type === "extension_ui_request")).toBe(false);
    } finally {
      await proc.stop();
    }
  });

  it("supports aborting an active run and tolerates malformed stdout lines", async () => {
    const proc = createProcess(["--no-session"]);
    const events: Array<Record<string, unknown>> = [];
    proc.onEvent((event) => events.push(event));
    await proc.start();
    try {
      await proc.request({ type: "prompt", message: "SLOW please" });
      await waitUntil(() => events.some((event) => event.type === "message_update"));
      await proc.request({ type: "abort" });
      await waitUntil(() => events.some((event) => event.type === "agent_settled"));
      const settled = events.find((event) => event.type === "agent_settled") as { aborted?: boolean };
      expect(settled.aborted).toBe(true);
      const messageEnd = events.find((event) => event.type === "message_end") as { message?: { stopReason?: string; content?: Array<{ text?: string }> } } | undefined;
      expect(messageEnd?.message?.stopReason).toBe("aborted");
      expect(messageEnd?.message?.content?.[0]?.text).toBe("slow start");

      events.length = 0;
      await proc.request({ type: "prompt", message: "BADJSON still works" });
      await waitUntil(() => events.some((event) => event.type === "agent_settled"));
      const messageEnd2 = events.find((event) => event.type === "message_end") as { message?: { content?: Array<{ text?: string }> } } | undefined;
      expect(messageEnd2?.message?.content?.[0]?.text).toBe("echo:BADJSON still works done");
      expect(proc.isAlive()).toBe(true);
    } finally {
      await proc.stop();
    }
  });

  it("reports a clear error when the Pi executable cannot be spawned", async () => {
    const proc = new PiRpcProcess({
      command: "definitely-not-an-existing-pi-binary-xyz",
      args: ["--mode", "rpc"],
      cwd: os.tmpdir(),
      stopGraceMs: 200,
    });
    await expect(proc.start()).rejects.toThrow(/无法启动 Pi/);
    expect(proc.isAlive()).toBe(false);
    await expect(proc.request({ type: "get_state" })).rejects.toMatchObject({ code: "not_running" });
    await proc.stop();
  });
});
