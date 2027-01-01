#!/usr/bin/env node
// Minimal scripted Pi RPC server used by pi-process.test.ts.
// It speaks strict JSONL on stdin/stdout and mimics the record shapes documented in Pi's docs/rpc-commands.md.
import path from "node:path";
import os from "node:os";

const args = process.argv.slice(2);
const argValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const noSession = args.includes("--no-session");
const sessionFileArg = argValue("--session");
const sessionFile = noSession ? undefined : sessionFileArg ?? path.join(os.tmpdir(), `fake-pi-${process.pid}.jsonl`);
let sessionName = argValue("--name") ?? "fake";
let sessionId = "fake-session";

const MODELS = [
  { id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic", reasoning: true, contextWindow: 200000 },
  { id: "gpt-5", name: "GPT-5", provider: "openai", reasoning: true, contextWindow: 400000 },
];
let currentModel = MODELS[0];

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.0001 } };

let buffer = "";
let pendingUi = null;
let runToken = 0;
let timers = [];
let currentRun = null;

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function respond(id, data) {
  write({ type: "response", ...(id ? { id } : {}), success: true, data });
}

function fail(id, command, error) {
  write({ type: "response", ...(id ? { id } : {}), command, success: false, error });
}

function emit(record) {
  write(record);
}

function schedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  timers.push(timer);
}

function clearTimers() {
  for (const timer of timers) clearTimeout(timer);
  timers = [];
}

function assistantStart() {
  emit({ type: "agent_start" });
  emit({ type: "message_start", message: { role: "assistant", content: [] } });
}

function assistantDelta(delta, contentIndex = 0) {
  emit({ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex, delta } });
}

function assistantFinish(text, stopReason = "stop") {
  emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason, usage: USAGE },
  });
  emit({ type: "agent_end", messages: [], willRetry: false });
  emit({ type: "agent_settled", aborted: stopReason === "aborted" });
}

function startPrompt(text, token) {
  if (text.includes("SLOW")) {
    currentRun = { token, text: "slow start" };
    assistantStart();
    assistantDelta("slow start");
    return;
  }
  if (text.includes("__UI__")) {
    currentRun = { token, text: "" };
    pendingUi = (response) => {
      const result = `ui_cancelled=${response.cancelled === true}`;
      currentRun = null;
      assistantStart();
      assistantDelta(result);
      assistantFinish(result);
    };
    emit({ type: "extension_ui_request", id: `ui-${token}`, method: "confirm", title: "允许执行危险操作吗？", message: "确认才能继续" });
    return;
  }
  currentRun = { token, text: "" };
  schedule(() => {
    if (currentRun?.token !== token) return;
    assistantStart();
    assistantDelta(`echo:${text}`);
    schedule(() => {
      if (currentRun?.token !== token) return;
      assistantDelta(" done");
      assistantFinish(`echo:${text} done`);
      currentRun = null;
    }, 15);
  }, 10);
}

function handle(command) {
  const id = command.id;
  switch (command.type) {
    case "get_state":
      respond(id, {
        model: currentModel,
        sessionFile,
        sessionId,
        ...(sessionName ? { sessionName } : {}),
        messageCount: 0,
        thinkingLevel: "medium",
        isStreaming: false,
        isCompacting: false,
      });
      break;
    case "get_available_models":
      respond(id, { models: MODELS });
      break;
    case "set_model": {
      const found = MODELS.find((model) => model.provider === command.provider && model.id === command.modelId);
      if (!found) {
        fail(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
        break;
      }
      currentModel = found;
      respond(id, found);
      break;
    }
    case "set_session_name":
      sessionName = command.name;
      respond(id, {});
      break;
    case "compact":
      respond(id, { summary: "compacted", firstKeptEntryId: "e1", tokensBefore: 100, estimatedTokensAfter: 50 });
      break;
    case "prompt": {
      if (command.message.includes("HANDLED")) {
        respond(id, { disposition: "handled" });
        break;
      }
      if (command.message.includes("BADJSON")) {
        process.stdout.write("this is not json\n");
      }
      if (command.message.includes("UI_ONLY_BEFORE")) {
        // no-op marker for ordering tests
      }
      runToken += 1;
      const token = runToken;
      respond(id, { disposition: "started" });
      startPrompt(command.message, token);
      break;
    }
    case "follow_up":
      respond(id, { disposition: "queued" });
      break;
    case "abort": {
      clearTimers();
      if (currentRun) {
        const text = currentRun.text || "partial";
        currentRun = null;
        pendingUi = null;
        assistantFinish(text, "aborted");
        respond(id, {});
      } else {
        respond(id, {});
      }
      break;
    }
    case "extension_ui_response": {
      const handler = pendingUi;
      pendingUi = null;
      respond(id, {});
      if (handler) handler(command);
      break;
    }
    default:
      fail(id, command.type, `Unsupported command: ${command.type}`);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    let line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim()) {
      try {
        handle(JSON.parse(line));
      } catch (error) {
        write({ type: "response", command: "parse", success: false, error: `Failed to parse command: ${error.message}` });
      }
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  clearTimers();
  process.exit(0);
});
