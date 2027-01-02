import type { ControlRequest, ControlSnapshot, ControlView } from "../pi/controls.js";
import type { SessionRecord } from "../state.js";
import { truncateInline } from "../util/text.js";
import { actions, baseCard, button, modelLabel, note, plain, type Card } from "./cards.js";
import { parseCommand } from "./commands.js";

const titles: Record<ControlView, string> = {
  settings: "Pi 设置", thinking: "思考强度", session: "会话统计", commands: "扩展命令", queue: "消息队列",
};

export function buildControlCard(record: SessionRecord, request: ControlRequest, data: ControlSnapshot): Card {
  const { state, stats, notice } = data;
  const { view } = request;
  const sid = record.id;
  const link = (label: string, target: ControlRequest, style: "default" | "primary" | "danger" = "default") =>
    button(label, style, { ...target, op: "controls", sid });
  const elements = [plain(`${record.name} · ${modelLabel(state.model ?? record.model)}\n思考强度  ${state.thinkingLevel ?? "未知"}   ·   待处理  ${state.pendingMessageCount ?? 0} 条`)];
  if (notice) elements.push(plain(notice));

  if (view === "settings") {
    const mode = (value?: string) => value === "all" ? "全部" : value === "one-at-a-time" ? "逐条" : "未知";
    elements.push(plain([
      `工作目录  ${record.cwd}`,
      `自动压缩  ${state.autoCompactionEnabled == null ? "未知" : state.autoCompactionEnabled ? "开启" : "关闭"}`,
      `引导消息  ${mode(state.steeringMode)}   ·   后续消息  ${mode(state.followUpMode)}`,
    ].join("\n")));
    elements.push(actions([
      button("当前模型", "default", { op: "model_page", page: 0, sid }),
      button("默认模型", "default", { op: "nav", to: "models" }),
      link("下一个模型", { view, change: "model" }),
      link("思考强度", { view: "thinking" }),
    ]));
    elements.push(actions([
      link("消息队列", { view: "queue" }), link("会话统计", { view: "session" }), link("扩展命令", { view: "commands" }),
    ]));
    elements.push(note("轮换模型仅影响当前会话。自动压缩和队列投递方式沿用本机 Pi 设置。"));
  }

  if (view === "thinking") {
    const levels = data.levels ?? [];
    if (levels.length <= 1) elements.push(plain("当前模型没有其他可选的思考档位。"));
    for (let i = 0; i < levels.length; i += 4) {
      elements.push(actions(levels.slice(i, i + 4).map(level => {
        const selected = level === state.thinkingLevel;
        return link((selected ? "✓ " : "") + level, { view, change: "thinking", level }, selected ? "primary" : "default");
      })));
    }
    if (levels.length > 1) elements.push(actions([link("下一档", { view, change: "thinking", level: "next" })]));
    elements.push(note("档位由当前模型决定，仅调整本会话的推理强度。思考过程是否显示由 showThinking 控制。"));
  }

  if (view === "session" && stats) {
    const { tokens, contextUsage: ctx } = stats;
    const context = ctx?.tokens == null ? "暂不可用" :
      `${ctx.tokens} / ${ctx.contextWindow}${ctx.percent == null ? "" : " (" + ctx.percent.toFixed(1) + "%)"}`;
    elements.push(plain([
      `消息  ${stats.totalMessages} 条 · 用户 ${stats.userMessages} · 助手 ${stats.assistantMessages}`,
      `工具  调用 ${stats.toolCalls} 次 · 返回 ${stats.toolResults} 次`,
      `上下文  ${context}`,
      `累计 Token  ${tokens.total} · 输入 ${tokens.input} · 输出 ${tokens.output}`,
      `缓存  读取 ${tokens.cacheRead} · 写入 ${tokens.cacheWrite}`,
      `Pi 统计费用  $${stats.cost.toFixed(6)}`,
    ].join("\n")));
    elements.push(note("发送 /compact 加压缩要求，或发送 /copy 重发最近的文字回答。"));
  }

  if (view === "queue") {
    elements.push(plain("发送 /steer 加内容，在本轮工具执行后补充要求。发送 /follow-up 加内容，在当前任务完成后继续。"));
    if (state.pendingMessageCount) elements.push(actions([link("清空待处理消息", { view, change: "clear" }, "danger")]));
    elements.push(note("清空队列不会停止当前任务。主菜单可以设置本聊天的默认处理方式。"));
  }

  if (view === "commands") {
    const query = request.query?.trim().slice(0, 80) ?? "";
    const matches = (data.commands ?? []).filter(c => [c.name, c.description].join(" ").toLowerCase().includes(query.toLowerCase()));
    const pages = Math.max(1, Math.ceil(matches.length / 7));
    const page = Math.min(pages - 1, Math.max(0, Math.floor(request.page ?? 0) || 0));
    elements.push(plain(`${query ? "搜索 “" + query + "” · " : ""}${matches.length} 条 · 第 ${page + 1}/${pages} 页`));
    const labels = { extension: "扩展", skill: "技能", prompt: "模板" };
    for (const item of matches.slice(page * 7, page * 7 + 7)) {
      const name = "/" + item.name;
      elements.push(plain(`${labels[item.source]}  ${parseCommand(name) ? "/pi " : ""}${name}\n${truncateInline(item.description || "无描述", 130)}`));
    }
    const nav = [];
    if (page > 0) nav.push(link("上一页", { view, query, page: page - 1 }));
    if (page + 1 < pages) nav.push(link("下一页", { view, query, page: page + 1 }));
    nav.push(link("重载资源", { view, change: "reload" }));
    elements.push(actions(nav), note("按上方命令格式发送消息，可追加参数。用 /commands 关键词 搜索。重载会重启当前空闲会话的 Pi 进程。"));
  }
  const footer = [link("刷新", { view, page: request.page, query: request.query })];
  if (view !== "settings") footer.push(link("Pi 设置", { view: "settings" }));
  footer.push(button("主菜单", "default", { op: "nav", to: "main" }));
  elements.push(actions(footer));
  return baseCard(titles[view], "blue", elements);
}
