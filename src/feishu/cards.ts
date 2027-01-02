import type { ModelRef, PiFeishuConfig } from "../config.js";
import {
  findSession,
  getActiveSession,
  getBusyMode,
  getValidPending,
  recentDirectories,
  sortSessionsByRecent,
  type ChatState,
  type PendingInput,
  type SessionRecord,
} from "../state.js";
import { formatClock, shortenPath, truncateInline } from "../util/text.js";
import type { ControlRequest } from "../pi/controls.js";
import type { RpcModel } from "../pi/types.js";

export type Card = Record<string, unknown>;

export type CardActionValue =
  | { op: "nav"; to: "main" | "sessions" | "cwd" | "models" | "help" }
  | { op: "session_new" }
  | { op: "session_switch"; id: string; page?: number }
  | { op: "session_page"; page: number }
  | { op: "session_rename_prompt"; id: string }
  | { op: "session_delete_prompt"; id: string; page?: number }
  | { op: "session_delete_confirm"; id: string; page?: number }
  | { op: "session_delete_cancel"; page?: number }
  | { op: "cwd_set"; path: string }
  | { op: "cwd_custom" }
  | { op: "cwd_mkdir" }
  | { op: "model_set"; sid?: string; provider: string; id: string; page?: number }
  | { op: "model_page"; page: number; sid?: string; query?: string }
  | { op: "model_auto" }
  | ({ op: "controls"; sid?: string } & ControlRequest)
  | { op: "busy_mode"; mode: "queue" | "steer" | "interrupt" }
  | { op: "stop"; from: "menu"; sid: string; runId: string }
  | { op: "stop"; from: "run"; sid: string }
  | { op: "run_page"; page: number; details: boolean }
  | { op: "pending_cancel" };

export const SESSIONS_PAGE_SIZE = 5;
export const MODELS_PAGE_SIZE = 8;

type ButtonType = "default" | "primary" | "danger";

function header(title: string, template: string): Record<string, unknown> {
  return {
    title: { tag: "plain_text", content: title },
    template,
  };
}

function markdown(content: string): Record<string, unknown> {
  return { tag: "div", text: { tag: "lark_md", content } };
}

export function plain(content: string): Record<string, unknown> {
  return { tag: "div", text: { tag: "plain_text", content } };
}

export function note(content: string): Record<string, unknown> {
  return { tag: "note", elements: [{ tag: "plain_text", content }] };
}

export function button(label: string, type: ButtonType, value: CardActionValue): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: truncateInline(label, 36) },
    type,
    value,
  };
}

export function actions(buttons: Record<string, unknown>[]): Record<string, unknown> {
  return { tag: "action", actions: buttons };
}

export function baseCard(title: string, template: string, elements: Record<string, unknown>[]): Card {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: header(title, template),
    elements,
  };
}

function bannerElement(banner?: string, error?: string): Record<string, unknown>[] {
  const elements: Record<string, unknown>[] = [];
  if (error) elements.push(markdown(`**❌ 操作失败**\n${error}`));
  if (banner) elements.push(markdown(banner));
  return elements;
}

export function modelLabel(ref: ModelRef | null | undefined): string {
  if (!ref) return "自动选择（由 Pi 决定）";
  return `${ref.provider}/${ref.id}`;
}

function sessionModelLabel(session: SessionRecord | undefined, defaultModel: ModelRef | null): string {
  if (session?.model) return modelLabel(session.model);
  if (defaultModel) return `${modelLabel(defaultModel)}（默认，尚未启动）`;
  return "自动选择（首次对话时确定）";
}

export function encodeActionValue(value: CardActionValue): string {
  return JSON.stringify(value);
}

export function decodeActionValue(raw: unknown): CardActionValue | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") return null;
  const op = (candidate as Record<string, unknown>).op;
  if (typeof op !== "string") return null;
  return candidate as CardActionValue;
}

// -----------------------------------------------------------------------------
// Main menu
// -----------------------------------------------------------------------------

export interface MainMenuOptions {
  config: Pick<PiFeishuConfig, "defaultModel" | "defaultCwd" | "botName">;
  runId?: string;
  stopping?: boolean;
  now?: number;
  banner?: string;
  error?: string;
}

export function buildMainMenuCard(chat: ChatState, options: MainMenuOptions): Card {
  const now = options.now ?? Date.now();
  const active = getActiveSession(chat);
  const pending = getValidPending(chat, now);
  const defaultModel = options.config.defaultModel;
  const elements: Record<string, unknown>[] = [];
  elements.push(...bannerElement(options.banner, options.error));

  const lines: string[] = [];
  if (active) {
    lines.push(`**当前会话**：**${active.name}** · \`${active.id}\` · 已对话 ${active.messageCount} 轮`);
    lines.push(`**工作目录**：\`${active.cwd}\``);
    lines.push(`**当前模型**：\`${sessionModelLabel(active, defaultModel)}\``);
  } else {
    lines.push("**当前会话**：尚未选择会话，直接发送任务会自动创建一个");
    lines.push(`**工作目录**：\`${chat.lastCwd ?? options.config.defaultCwd}\``);
  }
  lines.push(`**默认模型**：\`${modelLabel(defaultModel)}\``);
  const mode = getBusyMode(chat);
  const interrupt = mode === "interrupt";
  const steer = mode === "steer";
  const running = active && options.runId;
  const status = running ? (options.stopping ? "⏳ 正在停止" : "⏳ 正在运行任务") : "🟢 空闲";
  lines.push(`**运行状态**：${status}`);
  elements.push(markdown(lines.join("\n")));
  if (active && options.runId && !options.stopping) {
    elements.push(actions([
      button("停止任务", "danger", { op: "stop", from: "menu", sid: active.id, runId: options.runId }),
      button("消息队列", "default", { op: "controls", view: "queue", sid: active.id }),
    ]));
  }

  if (pending) {
    const what = pending.kind === "cwd" ? "新的工作目录路径" : pending.kind === "mkdir" ? "新目录名称" : "新的会话名称";
    elements.push(markdown(`**⏳ 等待输入**：请发送${what}，或发送 \`/cancel\` 取消（5 分钟内有效）。`));
    elements.push(actions([button("取消等待输入", "default", { op: "pending_cancel" })]));
  }

  elements.push(
    actions([
      button("＋ 新建会话", "primary", { op: "session_new" }),
      button("会话列表", "default", { op: "nav", to: "sessions" }),
      button("工作目录", "default", { op: "nav", to: "cwd" }),
      button("默认模型", "default", { op: "nav", to: "models" }),
    ]),
  );
  elements.push(actions([
    button("Pi 设置", "default", { op: "controls", view: "settings" }),
    button("思考强度", "default", { op: "controls", view: "thinking" }),
    button("会话统计", "default", { op: "controls", view: "session" }),
    button("扩展命令", "default", { op: "controls", view: "commands" }),
  ]));
  elements.push(markdown(`**运行中收到新消息**：${interrupt ? "停止当前任务，清空其队列并执行新消息" : steer ? "在下一轮推理前补充要求" : "等当前任务完成后执行"}`));
  elements.push(
    actions([
      button(interrupt || steer ? "排队等待" : "✓ 排队等待", interrupt || steer ? "default" : "primary", { op: "busy_mode", mode: "queue" }),
      button(steer ? "✓ 引导任务" : "引导任务", steer ? "primary" : "default", { op: "busy_mode", mode: "steer" }),
      button(interrupt ? "✓ 中断并执行" : "中断并执行", interrupt ? "primary" : "default", { op: "busy_mode", mode: "interrupt" }),
    ]),
  );
  elements.push(actions([
    button("使用帮助", "default", { op: "nav", to: "help" }),
    button("刷新菜单", "default", { op: "nav", to: "main" }),
  ]));
  elements.push(note("直接发送任务即可让 Pi 开始工作；群聊中请 @我。发送 /menu 可随时打开此菜单。"));
  return baseCard("Pi 编程助手", "blue", elements);
}

// -----------------------------------------------------------------------------
// Sessions
// -----------------------------------------------------------------------------

export interface SessionListOptions {
  defaultModel: ModelRef | null;
  runningIds?: Set<string>;
  banner?: string;
  error?: string;
}

export function buildSessionListCard(chat: ChatState, requestedPage: number, options: SessionListOptions): Card {
  const sorted = sortSessionsByRecent(chat.sessions);
  const totalPages = Math.max(1, Math.ceil(sorted.length / SESSIONS_PAGE_SIZE));
  const page = Math.min(Math.max(0, Math.floor(requestedPage) || 0), totalPages - 1);
  const slice = sorted.slice(page * SESSIONS_PAGE_SIZE, page * SESSIONS_PAGE_SIZE + SESSIONS_PAGE_SIZE);
  const elements: Record<string, unknown>[] = [];
  elements.push(...bannerElement(options.banner, options.error));

  if (sorted.length === 0) {
    elements.push(plain("还没有会话。点击「新建会话」，或直接发送任务开始第一次对话。"));
  } else {
    const active = getActiveSession(chat);
    elements.push(
      markdown(
        [
          `共 **${sorted.length}** 个会话 · 第 ${page + 1}/${totalPages} 页`,
          active ? `当前会话：**${active.name}**（\`${active.id}\`）` : "当前没有激活的会话",
        ].join("\n"),
      ),
    );
    slice.forEach((session, index) => {
      const number = page * SESSIONS_PAGE_SIZE + index + 1;
      const isActive = session.id === chat.activeSessionId;
      const running = options.runningIds?.has(session.id) ?? false;
      const title = `**${number}. ${isActive ? "● " : ""}${session.name}** · \`${session.id}\`${running ? " · ⏳ 运行中" : ""}`;
      const meta = `目录 \`${shortenPath(session.cwd, 40)}\` · 模型 \`${sessionModelLabel(session, options.defaultModel)}\` · 已对话 ${session.messageCount} 轮 · 更新于 ${formatClock(session.updatedAt)}`;
      elements.push(markdown(`${title}\n${meta}`));
      elements.push(
        actions([
          button(isActive ? `✓ ${number} 当前` : `切换到 ${number}`, isActive ? "primary" : "default", {
            op: "session_switch",
            id: session.id,
            page,
          }),
          button(`重命名 ${number}`, "default", { op: "session_rename_prompt", id: session.id }),
          button(`删除 ${number}`, "default", { op: "session_delete_prompt", id: session.id, page }),
        ]),
      );
    });
  }

  const navButtons: Record<string, unknown>[] = [];
  if (page > 0) navButtons.push(button("上一页", "default", { op: "session_page", page: page - 1 }));
  if (page < totalPages - 1) navButtons.push(button("下一页", "default", { op: "session_page", page: page + 1 }));
  navButtons.push(button("＋ 新建会话", "primary", { op: "session_new" }));
  navButtons.push(button("返回主菜单", "default", { op: "nav", to: "main" }));
  elements.push(actions(navButtons));
  elements.push(note("切换会话后，各会话在各自的工作目录与上下文中独立运行；运行中的会话可继续在后台执行。"));
  return baseCard("会话管理", "blue", elements);
}

export function buildDeleteConfirmCard(chat: ChatState, session: SessionRecord, options: { page?: number; running?: boolean; error?: string } = {}): Card {
  const elements: Record<string, unknown>[] = [];
  elements.push(...bannerElement(undefined, options.error));
  elements.push(
    markdown(
      [
        `确定要删除会话 **${session.name}**（\`${session.id}\`）吗？`,
        "",
        `目录：\`${session.cwd}\``,
        `模型：\`${sessionModelLabel(session, null)}\` · 已对话 ${session.messageCount} 轮`,
        "",
        options.running
          ? "⚠️ 该会话正在运行任务，确认删除会立即停止任务并休眠其 Pi 进程。"
          : "删除后会将该会话从列表移除并休眠其 Pi 进程；Pi 自身保存的会话文件仍保留在磁盘上。",
      ].join("\n"),
    ),
  );
  elements.push(
    actions([
      button("确认删除", "danger", { op: "session_delete_confirm", id: session.id, page: options.page }),
      button("取消", "primary", { op: "session_delete_cancel", page: options.page }),
    ]),
  );
  if (!findSession(chat, session.id)) {
    elements.push(note("该会话已不存在。"));
  }
  return baseCard("删除会话", "red", elements);
}

// -----------------------------------------------------------------------------
// Pending text input (custom cwd / rename)
// -----------------------------------------------------------------------------

export function buildPendingInputCard(chat: ChatState, kind: PendingInput["kind"], options: { error?: string } = {}): Card {
  const elements: Record<string, unknown>[] = [];
  elements.push(...bannerElement(undefined, options.error));
  if (kind === "cwd") {
    const active = getActiveSession(chat);
    elements.push(
      markdown(
        [
          "请直接发送新的工作目录路径（例如 `/home/me/project` 或 `~/project`）。",
          "",
          active ? `当前会话：**${active.name}**（\`${active.id}\`）\n当前目录：\`${active.cwd}\`` : `当前没有会话；该目录将作为本聊天新建会话的默认工作目录。\n当前默认目录：\`${chat.lastCwd}\``,
          "",
          "目录必须已经存在。发送 `/cancel` 或点击下方按钮取消。",
        ].join("\n"),
      ),
    );
  } else if (kind === "mkdir") {
    const active = getActiveSession(chat);
    const baseDir = active?.cwd ?? chat.lastCwd;
    elements.push(
      markdown(
        [
          "请发送要新建的目录名称（例如 `my-project` 或 `~/projects/demo`）。",
          "",
          `将在 \`${baseDir}\` 下创建；创建成功后自动设为当前工作目录，目录已存在时会直接使用它。`,
          "",
          active ? `当前会话：**${active.name}**（\`${active.id}\`）\n当前目录：\`${active.cwd}\`` : `当前没有会话；新建的目录将作为本聊天新建会话的默认工作目录。`,
          "",
          "发送 `/cancel` 或点击下方按钮取消。",
        ].join("\n"),
      ),
    );
  } else {
    const target = findSession(chat, chat.pending?.sessionId);
    elements.push(
      markdown(
        [
          "请发送新的会话名称（1–60 个字符，将替换当前名称）。",
          "",
          target ? `目标会话：**${target.name}**（\`${target.id}\`）` : "目标会话不存在，请取消后重试。",
          "",
          "发送 `/cancel` 或点击下方按钮取消。",
        ].join("\n"),
      ),
    );
  }
  elements.push(actions([button("取消", "default", { op: "pending_cancel" })]));
  return baseCard(kind === "cwd" ? "修改工作目录" : kind === "mkdir" ? "新建目录" : "重命名会话", "blue", elements);
}

// -----------------------------------------------------------------------------
// Working directory
// -----------------------------------------------------------------------------

export interface CwdCardOptions {
  defaultCwd: string;
  allowedRoots?: string[];
  running?: boolean;
  banner?: string;
  error?: string;
}

export function buildCwdCard(chat: ChatState, options: CwdCardOptions): Card {
  const active = getActiveSession(chat);
  const elements: Record<string, unknown>[] = [];
  elements.push(...bannerElement(options.banner, options.error));
  const lines: string[] = [];
  if (active) {
    lines.push(`**当前会话**：**${active.name}** · \`${active.id}\``);
    lines.push(`**当前工作目录**：\`${active.cwd}\``);
  } else {
    lines.push("**当前没有会话**；选择的目录会作为本聊天新建会话的默认工作目录。");
  }
  lines.push(`**新会话使用的目录**：\`${chat.lastCwd}\``);
  lines.push(`**初始默认目录**：\`${options.defaultCwd}\``);
  if (options.allowedRoots && options.allowedRoots.length > 0) {
    lines.push(`**允许的目录范围**：${options.allowedRoots.map((root) => `\`${root}\``).join("、")}`);
  }
  elements.push(markdown(lines.join("\n")));

  const recent = recentDirectories(chat, options.defaultCwd, 6);
  elements.push(markdown("**常用目录**"));
  for (let index = 0; index < recent.length; index += 2) {
    const row: Record<string, unknown>[] = [];
    for (const dir of recent.slice(index, index + 2)) {
      row.push(button(`📁 ${shortenPath(dir, 26)}`, "default", { op: "cwd_set", path: dir }));
    }
    elements.push(actions(row));
  }
  elements.push(
    actions([
      button("🆕 新建目录", "primary", { op: "cwd_mkdir" }),
      button("✏️ 手动输入路径", "default", { op: "cwd_custom" }),
      button("返回主菜单", "default", { op: "nav", to: "main" }),
    ]),
  );
  elements.push(
    markdown(
      options.running
        ? "⚠️ 当前会话有任务正在运行：请先停止任务（/stop），再修改工作目录。"
        : "修改目录会应用到当前会话；空闲的 Pi 进程会休眠，下次对话会在新目录中恢复同一会话。「新建目录」会在当前目录下创建文件夹并立即切换为工作目录。也可以直接发送 `/cwd <路径>`。",
    ),
  );
  return baseCard("工作目录", "blue", elements);
}

// -----------------------------------------------------------------------------
// Models
// -----------------------------------------------------------------------------

export interface ModelsCardOptions {
  defaultModel: ModelRef | null;
  banner?: string;
  error?: string;
  filterLabel?: string;
  sid?: string;
  query?: string;
}

export function sortModels(models: RpcModel[]): RpcModel[] {
  return [...models].sort((a, b) => {
    const providerCompare = a.provider.localeCompare(b.provider);
    if (providerCompare !== 0) return providerCompare;
    return (a.name ?? a.id).localeCompare(b.name ?? b.id);
  });
}

export function buildModelsCard(chat: ChatState, modelsInput: RpcModel[], requestedPage: number, options: ModelsCardOptions): Card {
  const models = sortModels(modelsInput);
  const { sid, query } = options;
  const active = getActiveSession(chat);
  const currentModel = active?.model ?? options.defaultModel ?? null;
  const elements: Record<string, unknown>[] = [];
  elements.push(...bannerElement(options.banner, options.error));
  const lines = [`**默认模型**：\`${modelLabel(options.defaultModel)}\``, `**当前会话模型**：\`${sessionModelLabel(active, options.defaultModel)}\``];
  if (options.filterLabel) lines.push(`**筛选条件**：${options.filterLabel}（共 ${models.length} 个匹配）`);
  elements.push(markdown(lines.join("\n")));

  if (models.length === 0) {
    elements.push(
      plain("没有可用的模型。请确认已在终端中运行 `pi` 并完成 provider 登录（/login），或检查 Pi 的模型配置后重试。"),
    );
  } else {
    const totalPages = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
    const page = Math.min(Math.max(0, Math.floor(requestedPage) || 0), totalPages - 1);
    const slice = models.slice(page * MODELS_PAGE_SIZE, page * MODELS_PAGE_SIZE + MODELS_PAGE_SIZE);
    elements.push(markdown(`**选择模型**（第 ${page + 1}/${totalPages} 页）· ${sid ? "仅修改当前会话" : "点击后立即设为默认模型并应用到当前会话"}`));
    for (let offset = 0; offset < slice.length; offset += 2) {
      const row: Record<string, unknown>[] = [];
      const pair = slice.slice(offset, offset + 2);
      for (let inner = 0; inner < pair.length; inner += 1) {
        const model = pair[inner]!;
        const number = page * MODELS_PAGE_SIZE + offset + inner;
        const selected = currentModel && currentModel.provider === model.provider && currentModel.id === model.id;
        const name = truncateInline(model.name ?? model.id, 24);
        row.push(
          button(`${selected ? "✓ " : ""}${number + 1}. ${model.provider} · ${name}`, selected ? "primary" : "default", {
            op: "model_set",
            ...(sid ? { sid } : {}),
            provider: model.provider,
            id: model.id,
            page,
          }),
        );
      }
      elements.push(actions(row));
    }
    const navButtons: Record<string, unknown>[] = [];
    if (page > 0) navButtons.push(button("上一页", "default", { op: "model_page", page: page - 1, sid, query }));
    if (page < totalPages - 1) navButtons.push(button("下一页", "default", { op: "model_page", page: page + 1, sid, query }));
    if (!sid) navButtons.push(button("自动选择（清除默认）", "default", { op: "model_auto" }));
    navButtons.push(button("返回主菜单", "default", { op: "nav", to: "main" }));
    elements.push(actions(navButtons));
  }
  if (models.length === 0 && !sid) {
    elements.push(
      actions([
        button("自动选择（清除默认）", "default", { op: "model_auto" }),
        button("返回主菜单", "default", { op: "nav", to: "main" }),
      ]),
    );
  }
  if (sid) {
    elements.push(actions([button("返回 Pi 设置", "default", { op: "controls", view: "settings", sid })]));
    elements.push(note("只修改当前会话。也可以发送 /model current 加模型名称。"));
    return baseCard("当前会话模型", "blue", elements);
  }
  elements.push(note("「默认模型」决定新会话使用的模型；切换也会应用到当前会话。也可以在聊天中发送 /model <关键词> 快速搜索。"));
  return baseCard("默认模型", "blue", elements);
}

// -----------------------------------------------------------------------------
// Help
// -----------------------------------------------------------------------------

export function buildHelpCard(): Card {
  const lines = [
    "**直接发消息**：发送任意文字（可带图片）即可让 Pi 在当前会话中工作；运行中默认「引导任务」，可在主菜单改为「排队等待」或「中断并执行」。",
    "",
    "**斜杠命令**",
    "• `/menu` `/help` — 打开交互菜单 / 查看帮助",
    "• `/new [名称]` — 新建会话并切换过去",
    "• `/sessions` — 列出会话（切换、重命名、删除）",
    "• `/switch <编号|ID|名称>` — 切换会话",
    "• `/rename <新名称>` — 重命名当前会话",
    "• `/delete [编号|ID]` — 删除会话（会先确认）",
    "• `/cwd [路径]` — 查看或修改当前工作目录",
    "• `/model [关键词]` — 打开默认模型菜单，或按关键词搜索并切换",
    "• `/stop` — 中止当前会话正在运行的任务",
    "• `/status` — 查看会话与运行状态",
    "• `/settings` · `/session` — Pi 设置与会话统计",
    "• `/thinking [档位|next]` · `/model next` — 调整思考强度或轮换当前模型",
    "• `/model current [关键词]` — 只切换当前会话的模型",
    "• `/queue [clear]` — 查看或清空待处理消息",
    "• `/steer 内容` · `/follow-up 内容` — 单次引导或排队",
    "• `/commands [关键词]` · `/reload` — 查看或重载扩展、模板与技能",
    "• `/pi /命令` — 绕过网关同名命令，直接交给 Pi",
    "• `/name [名称]` · `/resume [会话]` — 查看或修改名称、恢复会话",
    "• `/compact [要求]` · `/copy` — 压缩上下文或重发最近的回答",
    "• `/cancel` — 取消等待中的目录/名称输入",
    "",
    "其他 `/xxx` 会原样交给 Pi（例如扩展命令、技能和提示模板）。",
    "中文别名：`菜单`、`帮助`、`新会话`、`会话列表`、`停止`、`状态`、`模型`、`目录`。",
  ];
  return baseCard("使用帮助", "blue", [
    markdown(lines.join("\n")),
    actions([button("返回主菜单", "primary", { op: "nav", to: "main" })]),
    note("群聊中需要 @机器人 才会响应；也可以点击卡片按钮操作。"),
  ]);
}

// -----------------------------------------------------------------------------
// Simple notices
// -----------------------------------------------------------------------------

export interface NoticeOptions {
  template?: string;
}

export function buildNoticeCard(title: string, body: string, options: NoticeOptions = {}): Card {
  return baseCard(title, options.template ?? "blue", [markdown(body)]);
}

export function buildWelcomeCard(botName: string | undefined, chat: ChatState, options: { defaultModel: ModelRef | null; defaultCwd: string }): Card {
  const name = botName ? `**${botName}**` : "**Pi 编程助手**";
  return baseCard("Pi 编程助手", "turquoise", [
    markdown(
      [
        `👋 我是 ${name}，已连接到 Pi 编程智能体，可以在这个聊天里直接帮你写代码、改项目、跑命令。`,
        "",
        `**当前工作目录**：\`${chat.lastCwd ?? options.defaultCwd}\``,
        `**默认模型**：\`${modelLabel(options.defaultModel)}\``,
        "",
        "直接发送任务开始对话，或使用下方菜单管理会话、工作目录和模型。",
      ].join("\n"),
    ),
    actions([
      button("打开控制台", "primary", { op: "nav", to: "main" }),
      button("新建会话", "default", { op: "session_new" }),
      button("使用帮助", "default", { op: "nav", to: "help" }),
    ]),
    note("群聊中请 @我；更换目录、切换会话和模型都可以在卡片里完成。"),
  ]);
}
