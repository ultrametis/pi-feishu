import { createHash } from "node:crypto";
import { truncateInline, truncateText } from "../util/text.js";

export type RunPhase = "starting" | "streaming" | "tool" | "retrying" | "compacting" | "done" | "error" | "aborted";

export type ToolStatus = "running" | "done" | "error";

export interface RunTool {
  id: string;
  name: string;
  argsSummary: string;
  status: ToolStatus;
  output?: string;
  durationMs?: number;
  isError?: boolean;
}

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costTotal: number;
}

/** An image emitted by Pi during a run (tool result / custom / assistant image content block). */
export interface RunImage {
  /** SHA-1 of the decoded bytes, used to avoid sending the same image twice in one run. */
  key: string;
  mimeType: string;
  /** Base64-encoded image data. */
  data: string;
}

export interface RunSnapshot {
  sessionId: string;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  phase: RunPhase;
  statusText: string;
  answer: string;
  latestAnswer?: string;
  thinking: string;
  tools: RunTool[];
  notes: string[];
  images: RunImage[];
  error?: string;
  aborted: boolean;
  usage?: RunUsage;
  turns: number;
}

const MAX_TRACKED_TOOLS = 40;
const MAX_TOOL_OUTPUT = 8000;
const MAX_NOTES = 6;
const MAX_RUN_IMAGES = 6;
const MAX_RUN_IMAGE_BYTES = 8 * 1024 * 1024;
const PHASE_LABELS: Record<RunPhase, string> = {
  starting: "正在启动",
  streaming: "正在生成",
  tool: "正在使用工具",
  retrying: "等待重试",
  compacting: "正在压缩上下文",
  done: "已完成",
  error: "出错",
  aborted: "已停止",
};

export function isTerminalPhase(phase: RunPhase): boolean {
  return phase === "done" || phase === "error" || phase === "aborted";
}

export function initialSnapshot(sessionId: string, now = Date.now()): RunSnapshot {
  return {
    sessionId,
    startedAt: now,
    updatedAt: now,
    phase: "starting",
    statusText: "正在启动 Pi 会话…",
    answer: "",
    thinking: "",
    tools: [],
    notes: [],
    images: [],
    aborted: false,
    turns: 0,
  };
}

export function setSnapshotError(snapshot: RunSnapshot, message: string, now = Date.now()): void {
  snapshot.error = message;
  snapshot.phase = "error";
  snapshot.statusText = "出错";
  snapshot.endedAt = now;
  snapshot.updatedAt = now;
}

export function finalizeSnapshot(snapshot: RunSnapshot, now = Date.now()): void {
  snapshot.endedAt = snapshot.endedAt ?? now;
  snapshot.updatedAt = now;
  if (snapshot.aborted) {
    snapshot.phase = "aborted";
    snapshot.statusText = PHASE_LABELS.aborted;
  } else if (snapshot.error) {
    snapshot.phase = "error";
    snapshot.statusText = PHASE_LABELS.error;
  } else {
    snapshot.phase = "done";
    snapshot.statusText = PHASE_LABELS.done;
  }
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function mapUsage(raw: unknown): RunUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const cost = record.cost && typeof record.cost === "object" ? (record.cost as Record<string, unknown>) : {};
  const input = toNumber(record.input);
  const output = toNumber(record.output);
  const cacheRead = toNumber(record.cacheRead);
  const cacheWrite = toNumber(record.cacheWrite);
  const totalTokens = toNumber(record.totalTokens) || input + output + cacheRead + cacheWrite;
  if (totalTokens === 0 && input === 0 && output === 0 && toNumber(cost.total) === 0) return undefined;
  return { input, output, cacheRead, cacheWrite, totalTokens, costTotal: toNumber(cost.total) };
}

/** Extract human-readable text from a Pi tool result content payload. */
export function extractContentText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (!item || typeof item !== "object") return "";
        const block = item as Record<string, unknown>;
        if (block.type === "text" && typeof block.text === "string") return block.text;
        if (block.type === "image") return "[图片]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") {
    const record = content as Record<string, unknown>;
    if ("content" in record) return extractContentText(record.content);
    if (typeof record.text === "string") return record.text;
    try {
      return JSON.stringify(record);
    } catch {
      return "";
    }
  }
  return String(content);
}

/** Extract base64 ImageContent blocks from a Pi message or tool result payload. */
export function extractImageBlocks(content: unknown): Array<{ data: string; mimeType: string }> {
  const images: Array<{ data: string; mimeType: string }> = [];
  const visit = (value: unknown): void => {
    if (value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "image" && typeof record.data === "string" && record.data) {
      images.push({
        data: record.data,
        mimeType: typeof record.mimeType === "string" && record.mimeType ? record.mimeType : "image/png",
      });
      return;
    }
    if ("content" in record) visit(record.content);
  };
  visit(content);
  return images;
}

export function summarizeArgs(args: unknown): string {
  if (args == null) return "";
  if (typeof args === "string") return truncateInline(args, 120);
  if (typeof args !== "object") return truncateInline(String(args), 120);
  const record = args as Record<string, unknown>;
  const priority = ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url", "description", "prompt", "name"];
  for (const key of priority) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return truncateInline(value, 120);
  }
  const keys = Object.keys(record);
  if (keys.length === 0) return "";
  try {
    return truncateInline(JSON.stringify(record), 120);
  } catch {
    return "";
  }
}

interface CurrentMessage {
  texts: Map<number, string>;
  thinkings: Map<number, string>;
}

/**
 * Incrementally folds Pi's RPC session events into a renderable snapshot.
 * It never invents events: `agent_settled` is the only terminal signal.
 */
export class RunTracker {
  readonly snapshot: RunSnapshot;
  private completedTexts: string[] = [];
  private completedThinkings: string[] = [];
  private current: CurrentMessage | null = null;
  private noteKeys = new Set<string>();
  private imageKeys = new Set<string>();

  constructor(
    sessionId: string,
    private readonly now: () => number = Date.now,
  ) {
    this.snapshot = initialSnapshot(sessionId, this.now());
  }

  addNote(note: string): boolean {
    const text = truncateInline(note, 300);
    if (!text || this.noteKeys.has(text)) return false;
    this.noteKeys.add(text);
    this.snapshot.notes.push(text);
    while (this.snapshot.notes.length > MAX_NOTES) {
      const removed = this.snapshot.notes.shift();
      if (removed) this.noteKeys.delete(removed);
    }
    this.touch();
    return true;
  }

  finishWithError(error: unknown): RunSnapshot {
    const message = error instanceof Error ? error.message : String(error);
    this.snapshot.error = message || "Pi 运行失败";
    this.snapshot.aborted = false;
    finalizeSnapshot(this.snapshot, this.now());
    return this.snapshot;
  }

  finishHandled(): RunSnapshot {
    this.snapshot.phase = "done";
    this.snapshot.statusText = "命令已执行";
    this.snapshot.endedAt = this.now();
    this.touch();
    return this.snapshot;
  }

  apply(event: Record<string, unknown>): boolean {
    const type = typeof event.type === "string" ? event.type : "";
    switch (type) {
      case "agent_start":
        this.snapshot.phase = "streaming";
        this.snapshot.statusText = "正在思考…";
        this.snapshot.aborted = false;
        this.touch();
        return true;

      case "agent_end":
        if (event.willRetry === true) {
          this.snapshot.statusText = "准备重试…";
          this.touch();
          return true;
        }
        this.snapshot.statusText = "正在收尾…";
        this.touch();
        return true;

      case "turn_start":
        return false;

      case "turn_end":
        this.snapshot.turns += 1;
        this.touch();
        return true;

      case "message_start":
        return this.onMessageStart(event.message);

      case "message_update":
        return this.onMessageUpdate(event);

      case "message_end":
        return this.onMessageEnd(event.message);

      case "tool_execution_start":
        return this.onToolStart(event);

      case "tool_execution_update":
        return this.onToolUpdate(event);

      case "tool_execution_end":
        return this.onToolEnd(event);

      case "auto_retry_start": {
        const attempt = toNumber(event.attempt);
        const maxAttempts = toNumber(event.maxAttempts);
        const delay = toNumber(event.delayMs);
        const reason = typeof event.errorMessage === "string" ? truncateInline(event.errorMessage, 160) : "请求失败";
        this.snapshot.error = undefined;
        this.snapshot.phase = "retrying";
        this.snapshot.statusText = `请求失败，${delay}ms 后重试（${attempt}/${maxAttempts}）：${reason}`;
        this.touch();
        return true;
      }

      case "auto_retry_end": {
        if (event.success === false) {
          const finalError = typeof event.finalError === "string" ? event.finalError : "重试失败";
          this.snapshot.error = finalError;
          this.snapshot.phase = "error";
          this.snapshot.statusText = "重试失败";
        } else {
          this.snapshot.error = undefined;
          this.snapshot.phase = "streaming";
          this.snapshot.statusText = "重试成功，继续生成…";
        }
        this.touch();
        return true;
      }

      case "compaction_start": {
        const reason = typeof event.reason === "string" ? event.reason : "threshold";
        this.snapshot.phase = "compacting";
        this.snapshot.statusText = `正在压缩上下文（${reason}）…`;
        this.touch();
        return true;
      }

      case "compaction_end": {
        if (event.aborted === true) {
          this.addNote("上下文压缩已中止");
          this.snapshot.phase = "streaming";
          this.snapshot.statusText = "上下文压缩已中止";
        } else if (typeof event.errorMessage === "string" && event.errorMessage) {
          this.addNote(`上下文压缩失败：${truncateInline(event.errorMessage, 160)}`);
          this.snapshot.error = event.errorMessage;
          this.snapshot.phase = "error";
          this.snapshot.statusText = "上下文压缩失败";
        } else {
          this.addNote("上下文已压缩");
          if (!this.snapshot.error) {
            this.snapshot.phase = "streaming";
            this.snapshot.statusText = event.willRetry === true ? "压缩完成，准备重试…" : "压缩完成，继续处理…";
          }
        }
        this.touch();
        return true;
      }

      case "agent_settled": {
        if (event.aborted === true) this.snapshot.aborted = true;
        finalizeSnapshot(this.snapshot, this.now());
        return true;
      }

      case "extension_error": {
        const message = typeof event.error === "string" ? event.error : "未知错误";
        this.addNote(`扩展错误：${truncateInline(message, 200)}`);
        return true;
      }

      case "bash_execution_update":
        return false;

      default:
        return false;
    }
  }

  private touch(): void {
    this.snapshot.updatedAt = this.now();
  }

  private rebuild(): void {
    const currentTexts = this.current ? [...this.current.texts.entries()].sort(([a], [b]) => a - b).map(([, text]) => text) : [];
    const currentThinkings = this.current
      ? [...this.current.thinkings.entries()].sort(([a], [b]) => a - b).map(([, text]) => text)
      : [];
    const current = currentTexts.filter(text => text.trim()).join("\n\n");
    this.snapshot.latestAnswer = current || this.completedTexts.at(-1);
    this.snapshot.answer = [...this.completedTexts, current].filter(Boolean).join("\n\n");
    this.snapshot.thinking = [...this.completedThinkings, ...currentThinkings].filter((text) => text.trim().length > 0).join("\n\n");
    this.touch();
  }

  private onMessageStart(rawMessage: unknown): boolean {
    if (!rawMessage || typeof rawMessage !== "object") return false;
    const message = rawMessage as Record<string, unknown>;
    if (message.role !== "assistant") return false;
    this.current = { texts: new Map(), thinkings: new Map() };
    // A new assistant attempt means any previous transient error is stale.
    if (this.snapshot.phase !== "aborted") {
      this.snapshot.error = undefined;
      this.snapshot.phase = "streaming";
      this.snapshot.statusText = "正在思考…";
    }
    const content = Array.isArray(message.content) ? message.content : [];
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index] as Record<string, unknown> | undefined;
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string" && block.text) this.current.texts.set(index, block.text);
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        this.current.thinkings.set(index, block.thinking);
      }
    }
    this.rebuild();
    return true;
  }

  private ensureCurrent(): CurrentMessage {
    if (!this.current) this.current = { texts: new Map(), thinkings: new Map() };
    return this.current;
  }

  private onMessageUpdate(event: Record<string, unknown>): boolean {
    const update = event.assistantMessageEvent as Record<string, unknown> | undefined;
    if (!update) return false;
    if (event.usage) {
      const usage = mapUsage(event.usage);
      if (usage) this.snapshot.usage = usage;
    }
    const index = toNumber(update.contentIndex);
    const current = this.ensureCurrent();
    switch (update.type) {
      case "text_start":
        if (!current.texts.has(index)) current.texts.set(index, typeof update.content === "string" ? update.content : "");
        this.snapshot.phase = "streaming";
        this.snapshot.statusText = "正在生成…";
        this.rebuild();
        return true;
      case "text_delta": {
        const delta = typeof update.delta === "string" ? update.delta : "";
        if (!delta) return false;
        current.texts.set(index, (current.texts.get(index) ?? "") + delta);
        this.snapshot.phase = "streaming";
        this.snapshot.statusText = "正在生成…";
        this.rebuild();
        return true;
      }
      case "text_end":
        if (typeof update.content === "string") {
          current.texts.set(index, update.content);
          this.rebuild();
          return true;
        }
        return false;
      case "thinking_start":
        if (!current.thinkings.has(index)) current.thinkings.set(index, typeof update.content === "string" ? update.content : "");
        this.rebuild();
        return true;
      case "thinking_delta": {
        const delta = typeof update.delta === "string" ? update.delta : "";
        if (!delta) return false;
        current.thinkings.set(index, (current.thinkings.get(index) ?? "") + delta);
        this.rebuild();
        return true;
      }
      case "thinking_end":
        if (typeof update.content === "string") {
          current.thinkings.set(index, update.content);
          this.rebuild();
          return true;
        }
        return false;
      case "toolcall_start": {
        const name = typeof update.toolName === "string" ? update.toolName : typeof update.name === "string" ? update.name : "";
        this.snapshot.phase = "tool";
        this.snapshot.statusText = name ? `正在准备调用 ${name}…` : "正在准备工具调用…";
        this.touch();
        return true;
      }
      case "toolcall_delta":
        return false;
      case "toolcall_end":
        return false;
      case "error": {
        const error = update.error as Record<string, unknown> | undefined;
        const message =
          (typeof error?.errorMessage === "string" && error.errorMessage) ||
          (typeof update.reason === "string" && update.reason) ||
          "模型返回错误";
        this.snapshot.error = message;
        this.snapshot.phase = "error";
        this.snapshot.statusText = "出错";
        this.touch();
        return true;
      }
      default:
        return false;
    }
  }

  /** Collect ImageContent blocks emitted during the run so the presenter can send them to Feishu. */
  private captureImages(content: unknown): void {
    for (const image of extractImageBlocks(content)) {
      if (image.data.length > 4 * Math.ceil(MAX_RUN_IMAGE_BYTES / 3)) {
        this.addNote(`图片超过 ${Math.round(MAX_RUN_IMAGE_BYTES / (1024 * 1024))} MB，未发送到飞书`);
        continue;
      }
      const buffer = Buffer.from(image.data, "base64");
      if (buffer.length === 0) continue;
      if (buffer.length > MAX_RUN_IMAGE_BYTES) {
        this.addNote(`图片超过 ${Math.round(MAX_RUN_IMAGE_BYTES / (1024 * 1024))} MB，未发送到飞书`);
        continue;
      }
      const key = createHash("sha1").update(buffer).digest("hex");
      if (this.imageKeys.has(key)) continue;
      if (this.snapshot.images.length >= MAX_RUN_IMAGES) {
        this.addNote(`本次运行最多发送 ${MAX_RUN_IMAGES} 张图片，其余图片未发送`);
        break;
      }
      this.imageKeys.add(key);
      this.snapshot.images.push({ key, mimeType: image.mimeType, data: image.data });
      this.touch();
    }
  }

  private onMessageEnd(rawMessage: unknown): boolean {
    if (!rawMessage || typeof rawMessage !== "object") return false;
    const message = rawMessage as Record<string, unknown>;
    const content = Array.isArray(message.content) ? message.content : [];
    // Forward images from tool results / custom / assistant messages, but never echo the user's own prompt images.
    if (message.role !== "user") this.captureImages(content);
    if (message.role === "custom" && message.display === true) {
      const text = typeof message.content === "string" ? message.content : content
        .filter(block => block?.type === "text" && typeof block.text === "string")
        .map(block => block.text).join("\n");
      if (text.trim() && text !== this.completedTexts.at(-1)) {
        this.completedTexts.push(text);
        this.rebuild();
        return true;
      }
    }
    if (message.role !== "assistant") return false;
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const block = item as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) textParts.push(block.text);
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) thinkingParts.push(block.thinking);
    }
    // A streamed message always has an authoritative final message; push it once.
    if (textParts.length > 0) this.completedTexts.push(textParts.join("\n\n"));
    if (thinkingParts.length > 0) this.completedThinkings.push(thinkingParts.join("\n\n"));
    this.current = null;

    const usage = mapUsage(message.usage);
    if (usage) this.snapshot.usage = usage;

    const stopReason = typeof message.stopReason === "string" ? message.stopReason : "";
    if (stopReason === "error") {
      const errorMessage = typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage : "模型返回错误";
      this.snapshot.error = errorMessage;
      this.snapshot.phase = "error";
      this.snapshot.statusText = "出错";
    } else if (stopReason === "aborted") {
      this.snapshot.aborted = true;
      this.snapshot.statusText = "已停止";
    } else if (!this.snapshot.error) {
      this.snapshot.statusText = "继续处理…";
    }
    this.rebuild();
    return true;
  }

  private onToolStart(event: Record<string, unknown>): boolean {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : `tool-${this.snapshot.tools.length + 1}`;
    const name = typeof event.toolName === "string" ? event.toolName : "tool";
    const tool: RunTool = {
      id,
      name,
      argsSummary: summarizeArgs(event.args),
      status: "running",
    };
    const existingIndex = this.snapshot.tools.findIndex((item) => item.id === id);
    if (existingIndex >= 0) this.snapshot.tools[existingIndex] = tool;
    else this.snapshot.tools.push(tool);
    while (this.snapshot.tools.length > MAX_TRACKED_TOOLS) this.snapshot.tools.shift();
    this.snapshot.phase = "tool";
    this.snapshot.statusText = `正在运行 ${name}…`;
    this.touch();
    return true;
  }

  private onToolUpdate(event: Record<string, unknown>): boolean {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const tool = this.snapshot.tools.find((item) => item.id === id);
    if (!tool) return false;
    const output = extractContentText(event.partialResult);
    if (!output || output === tool.output) return false;
    tool.output = truncateText(output, MAX_TOOL_OUTPUT);
    this.touch();
    return true;
  }

  private onToolEnd(event: Record<string, unknown>): boolean {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    let tool = this.snapshot.tools.find((item) => item.id === id);
    if (!tool) {
      this.onToolStart(event);
      tool = this.snapshot.tools[this.snapshot.tools.length - 1];
    }
    if (!tool) return false;
    const isError = event.isError === true;
    tool.status = isError ? "error" : "done";
    tool.isError = isError;
    if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) tool.durationMs = event.durationMs;
    const output = extractContentText(event.result);
    if (output) tool.output = truncateText(output, MAX_TOOL_OUTPUT);
    if (!isError) this.captureImages(event.result);
    this.snapshot.phase = "streaming";
    this.snapshot.statusText = isError ? `${tool.name} 执行失败，继续处理…` : "继续处理…";
    this.touch();
    return true;
  }
}
