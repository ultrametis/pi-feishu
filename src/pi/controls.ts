import type { PiAgentProcess, RpcSessionState } from "./types.js";

export const CONTROL_VIEWS = ["settings", "session", "thinking", "commands", "queue"] as const;
export type ControlView = typeof CONTROL_VIEWS[number];
export interface ControlRequest {
  view: ControlView;
  change?: "model" | "thinking" | "clear" | "reload";
  level?: string;
  query?: string;
  page?: number;
}

export interface PiCommand {
  name: string;
  source: "extension" | "prompt" | "skill";
  description?: string;
}

export interface SessionStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export interface ControlSnapshot {
  state: RpcSessionState;
  levels?: string[];
  commands?: PiCommand[];
  stats?: SessionStats;
  notice?: string;
  cleared?: { steer: number; followUp: number };
}

/** Only explicit operations reach RPC. Never forward a raw card value as a Pi command. */
export async function readControls(proc: PiAgentProcess, request: ControlRequest): Promise<ControlSnapshot> {
  let notice: string | undefined;
  let cleared: ControlSnapshot["cleared"];
  let levels: string[] | undefined;
  if (request.view === "thinking" || request.change === "thinking") {
    const result = await proc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" });
    levels = result.levels ?? [];
  }
  switch (request.change) {
    case "model": {
      const result = await proc.request({ type: "cycle_model" });
      notice = result ? "已切换当前会话的模型，新会话默认模型保持不变。" : "没有可轮换的模型。";
      break;
    }
    case "thinking": {
      const level = request.level?.toLowerCase();
      if (level === "next") {
        const result = await proc.request({ type: "cycle_thinking_level" });
        if (!result) notice = "当前模型没有其他思考档位。";
      } else if (level && levels?.includes(level)) {
        await proc.request({ type: "set_thinking_level", level });
      } else {
        notice = "当前模型不支持该思考档位，请从下方选择。";
      }
      break;
    }
    case "clear": {
      const result = await proc.request<{ steering: string[]; followUp: string[] }>({ type: "clear_queue" });
      cleared = { steer: result.steering.length, followUp: result.followUp.length };
      notice = `已清空 ${result.steering.length + result.followUp.length} 条待处理消息，当前任务继续执行。`;
      break;
    }
    case "reload":
      notice = "已重启本会话的 Pi 进程，重新加载扩展、技能和模板。";
      break;
  }
  const state = await proc.request<RpcSessionState>({ type: "get_state" });
  const data: ControlSnapshot = { state, levels, notice, cleared };
  if (request.view === "session") data.stats = await proc.request<SessionStats>({ type: "get_session_stats" });
  if (request.view === "commands") {
    const result = await proc.request<{ commands: PiCommand[] }>({ type: "get_commands" });
    data.commands = result.commands ?? [];
  }
  return data;
}
