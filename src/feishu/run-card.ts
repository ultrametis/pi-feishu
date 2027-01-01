import type { RunSnapshot, RunTool } from "../pi/run-state.js";
import { isTerminalPhase } from "../pi/run-state.js";
import { formatDuration, formatTokens, inlineCode, shortenPath, truncateInline, truncateText } from "../util/text.js";
import type { Card } from "./cards.js";

export const RUN_CARD_ANSWER_LIMIT = 5000;

export interface RunCardOptions {
  sessionName?: string;
  cwd?: string;
  modelLabel?: string;
  showThinking?: boolean;
  now?: number;
  answerTruncated?: boolean;
}

const ACTIVE_PHASES = new Set(["starting", "streaming", "tool", "retrying", "compacting"]);

export function isActiveRun(snapshot: RunSnapshot): boolean {
  return !isTerminalPhase(snapshot.phase);
}

/** Split an answer into the portion shown on the final card and the remainder sent as follow-up messages. */
export function splitAnswerForCard(answer: string, limit = RUN_CARD_ANSWER_LIMIT): { head: string; tail: string; truncated: boolean } {
  if (answer.length <= limit) return { head: answer, tail: "", truncated: false };
  let cut = limit;
  const newline = answer.lastIndexOf("\n", limit);
  if (newline > limit * 0.6) cut = newline;
  // Do not split a UTF-16 surrogate pair.
  const code = answer.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return { head: answer.slice(0, cut), tail: answer.slice(cut).replace(/^\n+/, ""), truncated: true };
}

function quoteExcerpt(text: string, maxChars: number, maxLines: number): string {
  let lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim().length > 0);
  let clipped = false;
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    clipped = true;
  }
  let joined = lines.map((line) => `> ${truncateInline(line, maxChars)}`).join("\n");
  if (joined.length > maxChars) {
    joined = `${joined.slice(0, maxChars - 1)}…`;
    clipped = true;
  }
  return clipped ? `${joined}\n> …` : joined;
}

function toolIcon(tool: RunTool): string {
  if (tool.status === "running") return "⏳";
  if (tool.status === "error") return "❌";
  return "✅";
}

function toolLine(tool: RunTool): string {
  const parts = [`${toolIcon(tool)} ${inlineCode(tool.name)}`];
  if (tool.argsSummary) parts.push(inlineCode(tool.argsSummary));
  if (tool.status === "running") parts.push("_运行中…_");
  else if (typeof tool.durationMs === "number") parts.push(formatDuration(tool.durationMs));
  if (tool.status === "error") parts.push("**失败**");
  return parts.join(" · ");
}

function headerTitle(snapshot: RunSnapshot): { title: string; template: string } {
  switch (snapshot.phase) {
    case "done":
      return { title: "Pi · 已完成", template: "green" };
    case "error":
      return { title: "Pi · 出错", template: "red" };
    case "aborted":
      return { title: "Pi · 已停止", template: "grey" };
    case "retrying":
      return { title: "Pi · 正在重试", template: "orange" };
    case "compacting":
      return { title: "Pi · 压缩上下文中", template: "wathet" };
    default:
      return { title: "Pi · 正在处理", template: "blue" };
  }
}

export function buildRunCard(snapshot: RunSnapshot, options: RunCardOptions = {}): Card {
  const now = options.now ?? Date.now();
  const active = isActiveRun(snapshot);
  const { title, template } = headerTitle(snapshot);
  const elements: Record<string, unknown>[] = [];

  const contextParts: string[] = [];
  if (options.sessionName) contextParts.push(`**会话**：${options.sessionName}`);
  if (options.cwd) contextParts.push(`\`${shortenPath(options.cwd, 44)}\``);
  if (options.modelLabel) contextParts.push(`\`${truncateInline(options.modelLabel, 52)}\``);
  if (contextParts.length > 0) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: contextParts.join(" · ") } });
  }

  const statusText = snapshot.statusText || snapshot.phase;
  if (active) {
    const prefix = snapshot.phase === "retrying" ? "⚠️" : snapshot.phase === "compacting" ? "🗜️" : "⏳";
    elements.push({ tag: "div", text: { tag: "lark_md", content: `${prefix} ${statusText}` } });
  }

  const showThinking = options.showThinking === true && snapshot.thinking.trim().length > 0;
  const hasAnswer = snapshot.answer.trim().length > 0;
  const hasTools = snapshot.tools.length > 0;

  if (showThinking) {
    const thinkingText = truncateText(snapshot.thinking.trim(), 1200);
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `**🧠 思考过程**\n${quoteExcerpt(thinkingText, 140, 12)}` },
    });
  }

  if (hasAnswer) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: snapshot.answer } });
  } else if (active && !hasTools && !showThinking) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: "_等待模型输出…_" } });
  } else if (!active && !hasTools && !snapshot.error) {
    const placeholder =
      snapshot.phase === "aborted"
        ? "_已停止，未产生输出。_"
        : snapshot.statusText === "命令已执行"
          ? "_命令已执行（由扩展处理）。_"
          : "_Pi 已完成，但没有返回文本内容。_";
    elements.push({ tag: "div", text: { tag: "lark_md", content: placeholder } });
  }

  if (hasTools) {
    const shown = snapshot.tools.slice(-6);
    const lines = ["**🔧 工具调用**"];
    for (const tool of shown) lines.push(toolLine(tool));
    if (snapshot.tools.length > shown.length) lines.push(`_…另有 ${snapshot.tools.length - shown.length} 个较早的工具调用_`);
    elements.push({ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } });

    const withOutput = shown.filter((tool) => tool.output && tool.output.trim().length > 0).slice(-2);
    for (const tool of withOutput) {
      const output = tool.output ?? "";
      const excerpt = quoteExcerpt(output, 120, 5);
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: `**${truncateInline(tool.name, 40)} 输出**\n${excerpt}` },
      });
    }
  }

  const notes = snapshot.notes.slice(-3);
  if (notes.length > 0) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: notes.map((item) => `ℹ️ ${truncateInline(item, 220)}`).join("\n") } });
  }

  if (snapshot.error) {
    elements.push({ tag: "div", text: { tag: "lark_md", content: `**❌ 错误**\n${truncateText(snapshot.error, 1600)}` } });
  }

  if (active) {
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "停止生成" },
          type: "danger",
          value: { op: "stop", from: "run", sid: snapshot.sessionId },
        },
      ],
    });
  }

  const elapsed = Math.max(0, (snapshot.endedAt ?? now) - snapshot.startedAt);
  const footerParts = [`⏱ ${formatDuration(elapsed)}`];
  if (snapshot.usage && snapshot.usage.totalTokens > 0) {
    footerParts.push(`${formatTokens(snapshot.usage.totalTokens)} tokens`);
    if (snapshot.usage.costTotal > 0) footerParts.push(`$${snapshot.usage.costTotal.toFixed(4)}`);
  }
  footerParts.push(`会话 ${snapshot.sessionId}`);
  if (options.answerTruncated) footerParts.push("其余内容随后发送");
  footerParts.push(active ? "正在生成，可点击「停止生成」中止" : "发送新消息可继续对话，/menu 打开菜单");
  elements.push({ tag: "note", elements: [{ tag: "plain_text", content: footerParts.join(" · ") }] });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
      template,
    },
    elements,
  };
}
