export type BuiltinCommandName =
  | "settings" | "session" | "thinking" | "queue" | "commands" | "reload"
  | "steer" | "follow-up" | "copy" | "name" | "pi"
  | "menu"
  | "help"
  | "new"
  | "sessions"
  | "switch"
  | "rename"
  | "delete"
  | "cwd"
  | "model"
  | "stop"
  | "status"
  | "compact"
  | "cancel";

export interface ParsedCommand {
  name: BuiltinCommandName;
  args: string;
}

const SLASH_COMMANDS: Record<string, BuiltinCommandName> = {
  settings: "settings",
  session: "session",
  thinking: "thinking",
  queue: "queue",
  commands: "commands",
  reload: "reload",
  steer: "steer",
  "follow-up": "follow-up",
  follow_up: "follow-up",
  copy: "copy",
  name: "name",
  pi: "pi",
  menu: "menu",
  start: "menu",
  help: "help",
  new: "new",
  sessions: "sessions",
  list: "sessions",
  switch: "switch",
  use: "switch",
  rename: "rename",
  delete: "delete",
  del: "delete",
  cwd: "cwd",
  pwd: "cwd",
  cd: "cwd",
  model: "model",
  models: "model",
  stop: "stop",
  abort: "stop",
  status: "status",
  compact: "compact",
  cancel: "cancel",
};

const ALIASES: Array<[string, BuiltinCommandName]> = [
  ["会话列表", "sessions"],
  ["新建会话", "new"],
  ["新会话", "new"],
  ["切换会话", "switch"],
  ["切换模型", "model"],
  ["默认模型", "model"],
  ["工作目录", "cwd"],
  ["压缩上下文", "compact"],
  ["停止任务", "stop"],
  ["控制台", "menu"],
  ["帮助", "help"],
  ["菜单", "menu"],
  ["会话", "sessions"],
  ["重命名", "rename"],
  ["删除会话", "delete"],
  ["模型", "model"],
  ["目录", "cwd"],
  ["停止", "stop"],
  ["状态", "status"],
  ["压缩", "compact"],
  ["取消", "cancel"],
];

/**
 * Parse a built-in chat command. Unrecognized `/xxx` inputs return null so they
 * can be forwarded to Pi as extension commands, skills or prompt templates.
 */
export function parseCommand(input: string): ParsedCommand | null {
  const text = String(input ?? "").trim();
  if (!text) return null;
  const normalized = text.replace(/^／/, "/");

  if (normalized.startsWith("/")) {
    const match = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(normalized);
    if (!match) return null;
    const rawName = (match[1] ?? "").toLowerCase();
    if (rawName === "resume") return { name: match[2] ? "switch" : "sessions", args: (match[2] ?? "").trim() };
    if (!Object.hasOwn(SLASH_COMMANDS, rawName)) return null;
    const name = SLASH_COMMANDS[rawName];
    if (!name) return null;
    return { name, args: (match[2] ?? "").trim() };
  }

  for (const [alias, name] of ALIASES) {
    if (normalized === alias) return { name, args: "" };
    if (normalized.startsWith(`${alias} `) || normalized.startsWith(`${alias}\n`) || normalized.startsWith(`${alias}：`)) {
      const args = normalized.slice(alias.length).replace(/^[\s：]+/, "").trim();
      return { name, args };
    }
  }
  return null;
}

export function commandReference(): string {
  return [
    "/menu — 打开控制台",
    "/help — 帮助",
    "/new [名称] — 新建会话",
    "/sessions — 会话列表",
    "/switch <编号|ID|名称> — 切换会话",
    "/rename <新名称> — 重命名当前会话",
    "/delete [编号|ID] — 删除会话",
    "/cwd [路径] — 查看/修改工作目录",
    "/model [关键词] — 选择或搜索默认模型",
    "/model current [关键词] 或 /model next — 选择或轮换当前会话模型",
    "/stop — 停止当前任务",
    "/status — 查看状态",
    "/settings — Pi 会话设置",
    "/session — 会话统计",
    "/thinking [档位|next] — 思考强度",
    "/queue [clear] — 查看或清空待处理消息",
    "/steer 或 /follow-up 加内容 — 本条消息引导或排队",
    "/commands [关键词] — 查看扩展、技能和模板",
    "/pi /命令 — 直接交给 Pi",
    "/reload — 重载当前会话资源",
    "/copy — 重发最近的回答",
    "/resume [会话] — 恢复会话",
    "/name [名称] — 查看或设置会话名",
    "/compact [要求] — 压缩上下文",
    "/cancel — 取消等待中的输入",
  ].join("\n");
}
