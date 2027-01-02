import fs from "node:fs";
import type { Logger } from "./util/logger.js";
import { atomicWriteFileSync, stateFilePath } from "./config.js";
import type { ModelRef } from "./config.js";

export interface SessionRecord {
  id: string;
  name: string;
  cwd: string;
  model?: ModelRef;
  autoModel?: boolean;
  thinkingLevel?: string;
  /** Pi's own JSONL session file, captured from get_state or passed via --session on resume. */
  piSessionFile?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export type PendingInputKind = "cwd" | "mkdir" | "rename";

export interface PendingInput {
  kind: PendingInputKind;
  /** Only the user who opened the prompt may answer it. */
  operatorId: string;
  /** Target session for rename prompts. */
  sessionId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface ChatState {
  chatId: string;
  chatType?: "p2p" | "group";
  activeSessionId: string | null;
  /** Last working directory used in this chat, reused by new sessions. */
  lastCwd: string;
  sessions: SessionRecord[];
  pending?: PendingInput;
  busyMode?: "queue" | "steer" | "interrupt";
}

/** Match Enter in Pi's interactive mode for new and previously unconfigured chats. */
export function getBusyMode(chat: ChatState): NonNullable<ChatState["busyMode"]> {
  return chat.busyMode ?? "steer";
}

export interface PersistedState {
  version: 1;
  chats: Record<string, ChatState>;
}

const EMPTY_STATE = (): PersistedState => ({ version: 1, chats: {} });

export const PENDING_TTL_MS = 5 * 60 * 1000;

export function sortSessionsByRecent(sessions: SessionRecord[]): SessionRecord[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function findSession(chat: ChatState, sessionId: string | null | undefined): SessionRecord | undefined {
  if (!sessionId) return undefined;
  return chat.sessions.find((session) => session.id === sessionId);
}

export function getActiveSession(chat: ChatState): SessionRecord | undefined {
  return findSession(chat, chat.activeSessionId);
}

export function nextSessionId(chat: ChatState, random: () => number = Math.random): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const suffix = Math.floor(random() * 0xffffff)
      .toString(16)
      .padStart(6, "0");
    const id = `s-${suffix}`;
    if (!chat.sessions.some((session) => session.id === id)) return id;
  }
  return `s-${Date.now().toString(36)}`;
}

export function getValidPending(chat: ChatState, now = Date.now()): PendingInput | undefined {
  if (!chat.pending) return undefined;
  if (chat.pending.expiresAt <= now) {
    delete chat.pending;
    return undefined;
  }
  return chat.pending;
}

export function recentDirectories(chat: ChatState, defaultCwd: string, limit = 6): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (dir: string | undefined) => {
    if (!dir) return;
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(dir);
  };
  push(chat.lastCwd);
  for (const session of sortSessionsByRecent(chat.sessions)) push(session.cwd);
  push(defaultCwd);
  return result.slice(0, limit);
}

/** JSON-file persisted chat/session registry. Writes are atomic and synchronous (state is small). */
export class StateStore {
  private state: PersistedState;
  private lastSavedSerialized = "";

  constructor(
    readonly file: string = stateFilePath(),
    private readonly logger?: Logger,
  ) {
    this.state = this.loadFromDisk();
    this.lastSavedSerialized = JSON.stringify(this.state);
  }

  private loadFromDisk(): PersistedState {
    if (!fs.existsSync(this.file)) return EMPTY_STATE();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<PersistedState>;
      if (!parsed || typeof parsed !== "object" || !parsed.chats || typeof parsed.chats !== "object") {
        throw new Error("缺少 chats 字段");
      }
      const state = EMPTY_STATE();
      for (const [chatId, rawChat] of Object.entries(parsed.chats)) {
        const chat = this.normalizeChat(chatId, rawChat as Partial<ChatState>);
        if (chat) state.chats[chatId] = chat;
      }
      return state;
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.copyFileSync(this.file, backup);
      } catch {
        // best effort
      }
      this.logger?.warn(`状态文件损坏，已备份为 ${backup} 并重新开始：${error instanceof Error ? error.message : String(error)}`);
      return EMPTY_STATE();
    }
  }

  private normalizeChat(chatId: string, raw: Partial<ChatState>): ChatState | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const sessions: SessionRecord[] = [];
    if (Array.isArray(raw.sessions)) {
      for (const item of raw.sessions) {
        if (!item || typeof item !== "object") continue;
        const record = item as Partial<SessionRecord>;
        if (typeof record.id !== "string" || typeof record.cwd !== "string") continue;
        const session: SessionRecord = {
          id: record.id,
          name: typeof record.name === "string" && record.name ? record.name : record.id,
          cwd: record.cwd,
          createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
          updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : Date.now(),
          messageCount: typeof record.messageCount === "number" ? record.messageCount : 0,
        };
        if (record.model && typeof record.model.provider === "string" && typeof record.model.id === "string") {
          session.model = { provider: record.model.provider, id: record.model.id };
        }
        if (typeof record.thinkingLevel === "string") session.thinkingLevel = record.thinkingLevel;
        if (record.autoModel === true) session.autoModel = true;
        if (typeof record.piSessionFile === "string" && record.piSessionFile) session.piSessionFile = record.piSessionFile;
        sessions.push(session);
      }
    }
    const active = typeof raw.activeSessionId === "string" && sessions.some((s) => s.id === raw.activeSessionId)
      ? raw.activeSessionId
      : null;
    const lastCwd = typeof raw.lastCwd === "string" && raw.lastCwd ? raw.lastCwd : process.cwd();
    const chat: ChatState = {
      chatId,
      activeSessionId: active,
      lastCwd,
      sessions,
    };
    if (raw.chatType === "p2p" || raw.chatType === "group") chat.chatType = raw.chatType;
    if (raw.busyMode === "queue" || raw.busyMode === "steer" || raw.busyMode === "interrupt") chat.busyMode = raw.busyMode;
    if (raw.pending && typeof raw.pending === "object") {
      const pending = raw.pending as Partial<PendingInput>;
      if (
        (pending.kind === "cwd" || pending.kind === "mkdir" || pending.kind === "rename") &&
        typeof pending.operatorId === "string" &&
        typeof pending.expiresAt === "number" &&
        pending.expiresAt > Date.now()
      ) {
        chat.pending = {
          kind: pending.kind,
          operatorId: pending.operatorId,
          createdAt: typeof pending.createdAt === "number" ? pending.createdAt : Date.now(),
          expiresAt: pending.expiresAt,
        };
        if (typeof pending.sessionId === "string") chat.pending.sessionId = pending.sessionId;
      }
    }
    return chat;
  }

  get chats(): Record<string, ChatState> {
    return this.state.chats;
  }

  getChat(chatId: string): ChatState | undefined {
    return this.state.chats[chatId];
  }

  ensureChat(chatId: string, options: { chatType?: "p2p" | "group"; defaultCwd: string }): ChatState {
    let chat = this.state.chats[chatId];
    if (!chat) {
      chat = {
        chatId,
        activeSessionId: null,
        lastCwd: options.defaultCwd,
        sessions: [],
      };
      this.state.chats[chatId] = chat;
    }
    if (options.chatType && chat.chatType !== options.chatType) chat.chatType = options.chatType;
    if (!chat.lastCwd) chat.lastCwd = options.defaultCwd;
    this.save();
    return chat;
  }

  /** Persist the state if anything changed since the last write. */
  save(): void {
    const serialized = JSON.stringify(this.state);
    if (serialized === this.lastSavedSerialized && fs.existsSync(this.file)) return;
    const payload: PersistedState = { version: 1, chats: this.state.chats };
    atomicWriteFileSync(this.file, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    this.lastSavedSerialized = serialized;
  }

  flush(): void {
    this.save();
  }
}
