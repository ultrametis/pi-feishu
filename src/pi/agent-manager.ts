import path from "node:path";
import type { ConfigStore, ModelRef } from "../config.js";
import {
  getActiveSession,
  findSession,
  nextSessionId,
  sortSessionsByRecent,
  type ChatState,
  type SessionRecord,
  type StateStore,
} from "../state.js";
import type { Logger } from "../util/logger.js";
import { isDirectoryPath, resolveExistingCwd, truncateInline } from "../util/text.js";
import { PiRpcError, type ExtensionUiRequest, type ImageInput, type PiAgentProcess, type PiProcessExit, type PiProcessFactory, type PromptResult, type RpcModel, type RpcSessionState } from "./types.js";
import { spawnPiProcess } from "./process.js";
import { RunTracker, isTerminalPhase, type RunSnapshot } from "./run-state.js";

export type PromptDisposition = "started" | "queued" | "handled" | string;

export interface RunCallbacks {
  onUpdate?: (snapshot: RunSnapshot) => void;
  onFinish?: (snapshot: RunSnapshot) => void | Promise<void>;
}

export interface AgentManagerOptions {
  configStore: ConfigStore;
  stateStore: StateStore;
  logger: Logger;
  processFactory?: PiProcessFactory;
  now?: () => number;
}

interface RunContext {
  tracker: RunTracker;
  callbacks?: RunCallbacks;
}

interface LiveSession {
  sessionId: string;
  chatId: string;
  record: SessionRecord;
  proc: PiAgentProcess;
  starting?: Promise<void>;
  lastUsedAt: number;
  unsubscribers: Array<() => void>;
  run?: RunContext;
}

const START_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 30_000;
const FOLLOW_UP_TIMEOUT_MS = 20_000;

/**
 * Owns the mapping between logical chat sessions (persisted in state.json) and
 * Pi RPC subprocesses. Each session gets its own Pi process, launched lazily in
 * the session's working directory and resumed with `--session <file>` after
 * eviction or gateway restart.
 */
export class AgentManager {
  private readonly live = new Map<string, LiveSession>();
  private readonly processFactory: PiProcessFactory;
  private readonly now: () => number;
  private shuttingDown = false;

  constructor(private readonly options: AgentManagerOptions) {
    this.processFactory = options.processFactory ?? spawnPiProcess;
    this.now = options.now ?? Date.now;
  }

  private get configStore(): ConfigStore {
    return this.options.configStore;
  }

  private get stateStore(): StateStore {
    return this.options.stateStore;
  }

  private get logger(): Logger {
    return this.options.logger;
  }

  // ---------------------------------------------------------------------------
  // Chat / session bookkeeping
  // ---------------------------------------------------------------------------

  ensureChat(chatId: string, chatType?: "p2p" | "group"): ChatState {
    const defaultCwd = resolveExistingCwd(this.configStore.data.defaultCwd);
    const chat = this.stateStore.ensureChat(chatId, { chatType, defaultCwd });
    if (!isDirectoryPath(chat.lastCwd)) {
      this.logger.warn(`聊天默认工作目录不存在，已回退到主目录：${chat.lastCwd} → ${defaultCwd}`);
      chat.lastCwd = defaultCwd;
      this.stateStore.save();
    }
    return chat;
  }

  getActiveSession(chatId: string): SessionRecord | undefined {
    const chat = this.stateStore.getChat(chatId);
    return chat ? getActiveSession(chat) : undefined;
  }

  getSession(chatId: string, sessionId: string): SessionRecord | undefined {
    const chat = this.stateStore.getChat(chatId);
    return chat ? findSession(chat, sessionId) : undefined;
  }

  requireSession(chatId: string, sessionId: string): SessionRecord {
    const record = this.getSession(chatId, sessionId);
    if (!record) throw new Error(`会话不存在：${sessionId}`);
    return record;
  }

  suggestSessionName(chat: ChatState, cwd: string, requested?: string): string {
    const explicit = requested?.trim();
    if (explicit) return explicit.slice(0, 60);
    const base = path.basename(cwd) || cwd;
    const date = new Date(this.now());
    const stamp = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    const stem = `${base} · ${stamp}`.slice(0, 52);
    let candidate = stem;
    let suffix = 2;
    while (chat.sessions.some((session) => session.name === candidate)) {
      candidate = `${stem} (${suffix})`;
      suffix += 1;
    }
    return candidate;
  }

  createSession(chatId: string, options: { name?: string; cwd?: string; model?: ModelRef; preservePending?: boolean } = {}): SessionRecord {
    const chat = this.ensureChat(chatId);
    const requestedCwd = path.resolve(options.cwd ?? chat.lastCwd ?? this.configStore.data.defaultCwd);
    let cwd = requestedCwd;
    if (!isDirectoryPath(cwd)) {
      cwd = resolveExistingCwd(undefined);
      this.logger.warn(`工作目录不存在，回退到主目录：${requestedCwd} → ${cwd}`);
    }
    const now = this.now();
    const record: SessionRecord = {
      id: nextSessionId(chat),
      name: this.suggestSessionName(chat, cwd, options.name),
      cwd,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    const model = options.model ?? this.configStore.data.defaultModel;
    if (model) record.model = { ...model };
    chat.sessions.push(record);
    chat.activeSessionId = record.id;
    chat.lastCwd = cwd;
    // Explicit creation abandons a pending input prompt; implicit creation while another member is typing keeps it.
    if (!options.preservePending) delete chat.pending;
    this.stateStore.save();
    this.logger.info(`新建会话 ${record.id}（${record.name}）于 ${cwd}`);
    return record;
  }

  switchSession(chatId: string, sessionId: string, options: { preservePending?: boolean } = {}): SessionRecord {
    const chat = this.ensureChat(chatId);
    const record = findSession(chat, sessionId);
    if (!record) throw new Error(`会话不存在：${sessionId}`);
    chat.activeSessionId = record.id;
    chat.lastCwd = record.cwd;
    record.updatedAt = this.now();
    if (!options.preservePending) delete chat.pending;
    this.stateStore.save();
    return record;
  }

  async renameSession(chatId: string, sessionId: string, name: string): Promise<SessionRecord> {
    const clean = name.replace(/\s+/g, " ").trim();
    if (!clean) throw new Error("会话名称不能为空");
    if (clean.length > 60) throw new Error("会话名称不能超过 60 个字符");
    const record = this.requireSession(chatId, sessionId);
    record.name = clean;
    record.updatedAt = this.now();
    this.stateStore.save();
    const live = this.live.get(sessionId);
    if (live && live.proc.isAlive()) {
      try {
        await live.proc.request({ type: "set_session_name", name: clean }, 10_000);
      } catch (error) {
        this.logger.warn(`同步 Pi 会话名称失败（${sessionId}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return record;
  }

  async deleteSession(chatId: string, sessionId: string): Promise<boolean> {
    const chat = this.ensureChat(chatId);
    const index = chat.sessions.findIndex((session) => session.id === sessionId);
    if (index < 0) return false;
    const live = this.live.get(sessionId);
    if (live) {
      if (live.run) {
        const proc = live.proc;
        void proc.request({ type: "abort" }, 5_000).catch(() => undefined);
      }
      await this.stopLive(live);
    }
    chat.sessions.splice(index, 1);
    if (chat.activeSessionId === sessionId) {
      const next = sortSessionsByRecent(chat.sessions)[0];
      chat.activeSessionId = next?.id ?? null;
      if (next) chat.lastCwd = next.cwd;
    }
    if (chat.pending?.sessionId === sessionId) delete chat.pending;
    this.stateStore.save();
    return true;
  }

  clearPending(chatId: string): void {
    const chat = this.stateStore.getChat(chatId);
    if (chat?.pending) {
      delete chat.pending;
      this.stateStore.save();
    }
  }

  // ---------------------------------------------------------------------------
  // Working directory / model
  // ---------------------------------------------------------------------------

  async changeCwd(chatId: string, resolvedDir: string): Promise<SessionRecord | undefined> {
    const chat = this.ensureChat(chatId);
    const record = getActiveSession(chat);
    if (!record) {
      chat.lastCwd = resolvedDir;
      this.stateStore.save();
      return undefined;
    }
    const live = this.live.get(record.id);
    if (live?.run) throw new Error("当前会话有任务正在运行，请先停止任务（/stop）再修改工作目录");
    if (live) await this.stopLive(live);
    record.cwd = resolvedDir;
    record.updatedAt = this.now();
    chat.lastCwd = resolvedDir;
    this.stateStore.save();
    return record;
  }

  async setSessionModel(chatId: string, sessionId: string, ref: ModelRef): Promise<SessionRecord> {
    const record = this.requireSession(chatId, sessionId);
    const live = this.live.get(record.id);
    if (live?.run) throw new Error("当前会话有任务正在运行，请先停止任务（/stop）再切换模型");
    const previous = record.model;
    record.model = { ...ref };
    this.stateStore.save();
    try {
      const ready = await this.ensureLive(chatId, record);
      await ready.proc.request({ type: "set_model", provider: ref.provider, modelId: ref.id }, 20_000);
    } catch (error) {
      if (previous) record.model = previous;
      else delete record.model;
      this.stateStore.save();
      throw error;
    }
    return record;
  }

  async listModels(chatId: string, sessionId?: string): Promise<RpcModel[]> {
    const chat = this.ensureChat(chatId);
    const record = sessionId ? findSession(chat, sessionId) : getActiveSession(chat);
    if (record) {
      const live = await this.ensureLive(chatId, record);
      const result = await live.proc.request<{ models?: RpcModel[] }>({ type: "get_available_models" }, 25_000);
      return (result?.models ?? []).filter((model) => model && typeof model.provider === "string" && typeof model.id === "string");
    }
    const cwd = resolveExistingCwd(chat.lastCwd || this.configStore.data.defaultCwd);
    const proc = this.processFactory({
      command: this.configStore.data.piCommand,
      args: [...this.configStore.data.piArgs, "--mode", "rpc", "--no-session"],
      cwd,
      env: { ...process.env, PI_FEISHU_CHILD: "1" },
      stopGraceMs: 1200,
      logger: this.logger,
    });
    try {
      await proc.start();
      const result = await proc.request<{ models?: RpcModel[] }>({ type: "get_available_models" }, 25_000);
      return (result?.models ?? []).filter((model) => model && typeof model.provider === "string" && typeof model.id === "string");
    } finally {
      await proc.stop().catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------------------
  // Prompting / runs
  // ---------------------------------------------------------------------------

  isRunning(sessionId: string): boolean {
    return Boolean(this.live.get(sessionId)?.run);
  }

  isLive(sessionId: string): boolean {
    return Boolean(this.live.get(sessionId)?.proc.isAlive());
  }

  getRunSnapshot(sessionId: string): RunSnapshot | undefined {
    return this.live.get(sessionId)?.run?.tracker.snapshot;
  }

  liveCount(): number {
    return this.live.size;
  }

  async prompt(chatId: string, sessionId: string, text: string, images: ImageInput[] | undefined, callbacks?: RunCallbacks): Promise<{ disposition: PromptDisposition }> {
    const record = this.requireSession(chatId, sessionId);
    const live = await this.ensureLive(chatId, record);
    if (live.run) {
      // A run is already active (e.g. race): queue as follow-up instead of failing.
      const activeRun = live.run;
      const result = await live.proc.request<{ disposition: PromptDisposition }>({ type: "follow_up", message: text, images }, FOLLOW_UP_TIMEOUT_MS);
      if (live.run === activeRun) {
        activeRun.tracker.addNote(`已加入队列：${truncateInline(text, 80)}`);
        activeRun.callbacks?.onUpdate?.(activeRun.tracker.snapshot);
      }
      return { disposition: result?.disposition ?? "queued" };
    }

    const tracker = new RunTracker(record.id, this.now);
    const run: RunContext = { tracker, callbacks };
    live.run = run;
    live.lastUsedAt = this.now();

    let disposition: PromptDisposition = "started";
    try {
      const result = await live.proc.request<PromptResult>({ type: "prompt", message: text, images }, PROMPT_TIMEOUT_MS);
      disposition = result?.disposition ?? "started";
    } catch (error) {
      if (live.run === run) live.run = undefined;
      throw error;
    }

    if (disposition === "handled") {
      // Extension commands consume the prompt without starting an agent run; no agent_settled will follow.
      if (live.run === run) {
        live.run = undefined;
        record.updatedAt = this.now();
        this.stateStore.save();
        const snapshot = tracker.finishHandled();
        this.invokeFinish(run, snapshot);
      }
    } else {
      record.messageCount += 1;
      record.updatedAt = this.now();
      this.stateStore.save();
    }
    return { disposition };
  }

  async followUp(chatId: string, sessionId: string, text: string, images?: ImageInput[]): Promise<{ disposition: PromptDisposition }> {
    const record = this.requireSession(chatId, sessionId);
    const live = await this.ensureLive(chatId, record);
    const activeRun = live.run;
    if (!activeRun) throw new Error("当前会话没有正在运行的任务");
    const result = await live.proc.request<{ disposition: PromptDisposition }>({ type: "follow_up", message: text, images }, FOLLOW_UP_TIMEOUT_MS);
    // The run may settle while the follow-up request is in flight; only annotate it if it is still active.
    if (live.run === activeRun) {
      activeRun.tracker.addNote(`已加入队列：${truncateInline(text, 80)}`);
      activeRun.callbacks?.onUpdate?.(activeRun.tracker.snapshot);
    }
    return { disposition: result?.disposition ?? "queued" };
  }

  /** Request an abort of the active run. Returns false when nothing is running. */
  abort(sessionId: string): boolean {
    const live = this.live.get(sessionId);
    if (!live?.run || !live.proc.isAlive()) return false;
    // Pi answers `abort` once the session is idle; agent_settled carries the actual completion.
    void live.proc.request({ type: "abort" }, 120_000).catch((error) => {
      this.logger.warn(`中止 Pi 任务失败（${sessionId}）：${error instanceof Error ? error.message : String(error)}`);
    });
    return true;
  }

  async compact(chatId: string, sessionId: string): Promise<void> {
    const record = this.requireSession(chatId, sessionId);
    const live = await this.ensureLive(chatId, record);
    if (live.run) throw new Error("当前会话有任务正在运行，请先停止任务（/stop）再压缩上下文");
    await live.proc.request({ type: "compact" }, 120_000);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const entries = [...this.live.values()];
    for (const live of entries) {
      if (live.run && live.proc.isAlive()) {
        const run = live.run;
        live.run = undefined;
        const snapshot = run.tracker.finishWithError("网关正在关闭，任务已中断");
        this.invokeFinish(run, snapshot);
        void live.proc.request({ type: "abort" }, 500).catch(() => undefined);
      }
    }
    await Promise.all(entries.map((live) => this.stopLive(live)));
    this.live.clear();
  }

  // ---------------------------------------------------------------------------
  // Process lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Persisted sessions may point to a directory that no longer exists (e.g. an old project
   * folder). Fall back to the home directory, persist the healed path and drop any idle Pi
   * process that was started in the old directory, instead of failing every prompt.
   */
  private async healMissingCwd(chatId: string, record: SessionRecord): Promise<void> {
    if (isDirectoryPath(record.cwd)) return;
    const existing = this.live.get(record.id);
    // Keep an in-flight run on its process; the cwd is healed on the next prompt.
    if (existing?.run) return;
    const fallback = resolveExistingCwd(undefined);
    this.logger.warn(`会话 ${record.id} 的工作目录不存在，已回退到主目录：${record.cwd} → ${fallback}`);
    if (existing) await this.stopLive(existing);
    record.cwd = fallback;
    const chat = this.stateStore.getChat(chatId);
    if (chat) chat.lastCwd = fallback;
    this.stateStore.save();
  }

  private async ensureLive(chatId: string, record: SessionRecord): Promise<LiveSession> {
    await this.healMissingCwd(chatId, record);
    const existing = this.live.get(record.id);
    if (existing) {
      if (existing.proc.isAlive() || existing.starting) {
        try {
          if (existing.starting) await existing.starting;
        } catch (error) {
          throw error instanceof Error ? error : new Error(String(error));
        }
        if (existing.proc.isAlive()) {
          existing.lastUsedAt = this.now();
          return existing;
        }
      }
      this.detachLive(existing);
    }

    const config = this.configStore.data;
    const args = [...config.piArgs, "--mode", "rpc"];
    if (record.piSessionFile) {
      args.push("--session", record.piSessionFile);
    } else {
      args.push("--name", record.name);
    }
    const proc = this.processFactory({
      command: config.piCommand,
      args,
      cwd: record.cwd,
      env: { ...process.env, PI_FEISHU_CHILD: "1" },
      stopGraceMs: 2000,
      logger: this.logger,
    });
    const live: LiveSession = {
      sessionId: record.id,
      chatId,
      record,
      proc,
      lastUsedAt: this.now(),
      unsubscribers: [],
    };
    live.unsubscribers.push(proc.onEvent((event) => this.onProcessEvent(live, event)));
    live.unsubscribers.push(proc.onExit((info) => this.onProcessExit(live, info)));
    live.unsubscribers.push(proc.onExtensionUiRequest((request) => this.onExtensionUiRequest(live, request)));
    this.live.set(record.id, live);

    live.starting = this.startLive(live);
    try {
      await live.starting;
    } catch (error) {
      this.detachLive(live);
      await proc.stop().catch(() => undefined);
      throw error;
    } finally {
      live.starting = undefined;
    }
    await this.evictIdle(record.id);
    return live;
  }

  private async startLive(live: LiveSession): Promise<void> {
    const { proc, record } = live;
    try {
      await proc.start();
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }

    let state: RpcSessionState;
    try {
      state = await proc.request<RpcSessionState>({ type: "get_state" }, START_TIMEOUT_MS);
    } catch (error) {
      throw new Error(`Pi 会话启动失败：${error instanceof Error ? error.message : String(error)}`);
    }

    if (state.sessionFile) record.piSessionFile = state.sessionFile;

    // `messageCount` on our records counts accepted prompts in this gateway (kept in state.json),
    // so it stays consistent across Pi process restarts and does not jump when Pi reports raw message counts.
    const desired = record.model ?? (record.messageCount === 0 ? this.configStore.data.defaultModel ?? undefined : undefined);
    if (desired) {
      try {
        const model = await proc.request<RpcModel>({ type: "set_model", provider: desired.provider, modelId: desired.id }, 20_000);
        record.model = { provider: model?.provider ?? desired.provider, id: model?.id ?? desired.id };
      } catch (error) {
        throw new Error(
          `无法使用模型 ${desired.provider}/${desired.id}：${error instanceof Error ? error.message : String(error)}。请在菜单中选择「默认模型 → 自动选择」，或发送 \`/model auto\` 后再试。`,
        );
      }
    } else if (state.model && typeof state.model.provider === "string" && typeof state.model.id === "string") {
      // Pi reports a placeholder model (provider/id "unknown") when no provider is configured yet.
      const isPlaceholder = state.model.provider === "unknown" || state.model.id === "unknown";
      if (!isPlaceholder) record.model = { provider: state.model.provider, id: state.model.id };
    }

    if (state.sessionName !== record.name) {
      try {
        await proc.request({ type: "set_session_name", name: record.name }, 10_000);
      } catch (error) {
        this.logger.debug(`同步会话名称失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    this.stateStore.save();
    this.logger.info(`Pi 会话就绪 ${record.id}（cwd=${record.cwd}${record.model ? `, model=${record.model.provider}/${record.model.id}` : ""}）`);
  }

  private detachLive(live: LiveSession): void {
    for (const unsubscribe of live.unsubscribers) {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
    live.unsubscribers = [];
    if (this.live.get(live.sessionId) === live) this.live.delete(live.sessionId);
  }

  private async stopLive(live: LiveSession): Promise<void> {
    // Clear run before detaching so exit noise is not reported as a crash.
    const run = live.run;
    live.run = undefined;
    if (run) {
      const snapshot = run.tracker.finishWithError("会话已停止或删除，任务已中断");
      this.invokeFinish(run, snapshot);
    }
    this.detachLive(live);
    await live.proc.stop().catch((error) => {
      this.logger.debug(`停止 Pi 进程失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async evictIdle(keepSessionId: string): Promise<void> {
    const max = this.configStore.data.maxLiveSessions;
    while (this.live.size > max) {
      const candidates = [...this.live.values()]
        .filter((live) => live.sessionId !== keepSessionId && !live.run && !live.starting)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      const victim = candidates[0];
      if (!victim) break;
      this.logger.info(`休眠空闲会话进程 ${victim.sessionId}（上限 ${max}）`);
      await this.stopLive(victim);
    }
  }

  private onProcessEvent(live: LiveSession, event: Record<string, unknown>): void {
    const run = live.run;
    if (!run) return;
    const changed = run.tracker.apply(event);
    if (event.type === "agent_settled" && isTerminalPhase(run.tracker.snapshot.phase)) {
      live.run = undefined;
      const snapshot = run.tracker.snapshot;
      live.lastUsedAt = this.now();
      this.stateStore.save();
      this.invokeFinish(run, snapshot);
      return;
    }
    if (changed) {
      try {
        run.callbacks?.onUpdate?.(run.tracker.snapshot);
      } catch (error) {
        this.logger.warn("onUpdate 回调抛错", error);
      }
    }
  }

  private onProcessExit(live: LiveSession, info: PiProcessExit): void {
    const wasTracked = this.live.get(live.sessionId) === live;
    if (wasTracked) this.detachLive(live);
    if (info.expected || this.shuttingDown) return;
    const reason = info.error
      ? info.error.message
      : `Pi 进程意外退出（code=${info.code ?? "null"}${info.signal ? `, signal=${info.signal}` : ""}）`;
    this.logger.warn(`会话 ${live.sessionId}：${reason}`);
    const run = live.run;
    if (run) {
      live.run = undefined;
      const snapshot = run.tracker.finishWithError(reason);
      this.invokeFinish(run, snapshot);
    }
  }

  private onExtensionUiRequest(live: LiveSession, request: ExtensionUiRequest): void {
    const run = live.run;
    if (!run) return;
    let changed = false;
    if (request.method === "notify") {
      const message = typeof request.message === "string" ? request.message : "";
      if (message) changed = run.tracker.addNote(`[扩展通知] ${truncateInline(message, 220)}`);
    } else if (["select", "confirm", "input", "editor"].includes(request.method)) {
      const title = typeof request.title === "string" ? truncateInline(request.title, 120) : "";
      changed = run.tracker.addNote(`扩展请求交互（${request.method}）：${title || "无标题"}；已自动取消`);
    }
    if (changed) {
      try {
        run.callbacks?.onUpdate?.(run.tracker.snapshot);
      } catch (error) {
        this.logger.warn("onUpdate 回调抛错", error);
      }
    }
  }

  private invokeFinish(run: RunContext, snapshot: RunSnapshot): void {
    try {
      const maybePromise = run.callbacks?.onFinish?.(snapshot);
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
        (maybePromise as Promise<unknown>).catch((error) => this.logger.warn("onFinish 回调抛错", error));
      }
    } catch (error) {
      this.logger.warn("onFinish 回调抛错", error);
    }
  }
}

export { PiRpcError };
