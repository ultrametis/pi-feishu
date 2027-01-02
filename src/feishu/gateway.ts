import { CONTROL_VIEWS, type ControlRequest } from "../pi/controls.js";
import { buildControlCard } from "./control-card.js";
import { prepareNewDirectory, validateCwdInput } from "./directories.js";
import type { ConfigStore, ModelRef, PiFeishuConfig } from "../config.js";
import {
  PENDING_TTL_MS,
  findSession,
  getActiveSession,
  getBusyMode,
  getValidPending,
  sortSessionsByRecent,
  type ChatState,
  type PendingInput,
  type SessionRecord,
  type StateStore,
} from "../state.js";
import type { AgentManager } from "../pi/agent-manager.js";
import type { ImageInput, RpcModel } from "../pi/types.js";
import type { RunSnapshot } from "../pi/run-state.js";
import { errorMessage, inlineCode, gatewayCwd, validateDirectory } from "../util/text.js";
import type { Logger } from "../util/logger.js";
import {
  SESSIONS_PAGE_SIZE,
  buildCwdCard,
  buildDeleteConfirmCard,
  buildHelpCard,
  buildMainMenuCard,
  buildModelsCard,
  buildNoticeCard,
  buildPendingInputCard,
  buildSessionListCard,
  buildWelcomeCard,
  decodeActionValue,
  modelLabel,
  type Card,
} from "./cards.js";
import { parseCommand, type ParsedCommand } from "./commands.js";
import { MAX_IMAGE_BYTES } from "./transport.js";
import { BusyReaction } from "./reactions.js";
import type { RunPageRenderer } from "./run-card.js";
import { RunCardPresenter } from "./run-presenter.js";
import type {
  FeishuTransport,
  IncomingBotAdded,
  IncomingCardAction,
  IncomingMessage,
  SendResult,
} from "./transport.js";

export interface GatewayOptions {
  transport: FeishuTransport;
  configStore: ConfigStore;
  stateStore: StateStore;
  manager: AgentManager;
  logger: Logger;
  now?: () => number;
  modelCacheTtlMs?: number;
}

const MAX_IMAGES_PER_MESSAGE = 4;
const MESSAGE_DEDUP_TTL_MS = 10 * 60 * 1000;
const MAX_SEEN_MESSAGES = 2000;

/**
 * Feishu-facing orchestration: commands, interactive card menus, access checks,
 * and streaming run cards. Chat-scoped operations are serialized through a
 * per-chat promise tail, while AI runs stream asynchronously so `/stop` and
 * follow-up messages are never blocked behind a running prompt.
 */
export class PiFeishuGateway {
  private readonly transport: FeishuTransport;
  private readonly configStore: ConfigStore;
  private readonly stateStore: StateStore;
  private readonly manager: AgentManager;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly modelCacheTtlMs: number;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly seenMessages = new Map<string, number>();
  private readonly queuedReactions = new WeakMap<RunCardPresenter, { steer: BusyReaction[]; followUp: BusyReaction[] }>();
  // Keep RPC identities out of unrelated cards and stop tracking menus on navigation.
  private readonly latestMenu = new WeakMap<ChatState, string>();
  private readonly mainCards = new WeakSet<Card>();
  private readonly menuOwners = new WeakMap<Card, RunCardPresenter>();
  private readonly runningMenus = new Map<string, RunCardPresenter>();
  private readonly runPages = new Map<string, { chatId: string; render: RunPageRenderer }>();
  private readonly activePresenters = new Map<string, RunCardPresenter>();
  private modelCache: { key: string; at: number; models: RpcModel[] } | null = null;
  private started = false;
  private stopped = false;

  constructor(options: GatewayOptions) {
    this.transport = options.transport;
    this.configStore = options.configStore;
    this.stateStore = options.stateStore;
    this.manager = options.manager;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.modelCacheTtlMs = options.modelCacheTtlMs ?? 60_000;
  }

  private get config(): PiFeishuConfig {
    return this.configStore.data;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.transport.onMessage((message) => this.onMessage(message));
    this.transport.onCardAction((event) => this.onCardAction(event));
    this.transport.onBotAdded((event) => this.onBotAdded(event));
    this.transport.onError((error) => this.logger.warn(`飞书通道错误：${errorMessage(error)}`));
    if (!validateDirectory(this.config.defaultCwd, { allowedRoots: this.config.allowedRoots }).ok) {
      this.logger.warn(`默认工作目录不可用：${this.config.defaultCwd}，候选目录：${this.effectiveDefaultCwd}`);
    }
    await this.transport.connect();
    this.logger.info(`飞书机器人已连接${this.transport.botName ? `：${this.transport.botName}` : ""}`);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    // Close the process gate before waiting for slow card sends or image downloads.
    try {
      await this.manager.shutdown();
    } catch (error) {
      this.logger.warn(`停止 Pi 会话时出错：${errorMessage(error)}`);
    }
    await this.idle();
    try {
      await this.transport.disconnect();
    } catch (error) {
      this.logger.warn(`断开飞书连接时出错：${errorMessage(error)}`);
    }
  }

  /** Wait until all queued chat operations and background card updates have finished. */
  async idle(): Promise<void> {
    for (let round = 0; round < 500; round += 1) {
      const pending = [...this.tails.values(), ...this.backgroundTasks];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.tails.size === 0 && this.backgroundTasks.size === 0) return;
    }
  }

  // ---------------------------------------------------------------------------
  // Event intake
  // ---------------------------------------------------------------------------

  private isAllowed(openId: string | undefined): boolean {
    const allowlist = this.config.allowedOpenIds;
    if (allowlist.length === 0) return true;
    return Boolean(openId && allowlist.includes(openId));
  }

  private onMessage(message: IncomingMessage): void {
    if (this.stopped || !message.chatId) return;
    if (message.messageId) {
      const now = this.now();
      const seenAt = this.seenMessages.get(message.messageId);
      if (seenAt !== undefined && now - seenAt < MESSAGE_DEDUP_TTL_MS) {
        this.logger.debug(`忽略重复投递的消息 ${message.messageId}`);
        return;
      }
      this.seenMessages.set(message.messageId, now);
      if (this.seenMessages.size > MAX_SEEN_MESSAGES) {
        for (const [id, timestamp] of this.seenMessages) {
          if (now - timestamp >= MESSAGE_DEDUP_TTL_MS) this.seenMessages.delete(id);
        }
        // Map preserves insertion order, so dropping the oldest entries bounds memory even under a burst.
        while (this.seenMessages.size > MAX_SEEN_MESSAGES) {
          const oldest = this.seenMessages.keys().next().value;
          if (oldest === undefined) break;
          this.seenMessages.delete(oldest);
        }
      }
    }
    if (!this.isAllowed(message.senderId)) {
      this.logger.warn(`拒绝未授权用户 ${message.senderId ?? "(unknown)"} 的消息`);
      this.runBackground(async () => {
        try {
          await this.transport.sendMarkdown(
            message.chatId,
            `⛔ 暂无使用权限。请将你的 open_id 加入配置 \`allowedOpenIds\` 后再试：\`${message.senderId ?? "unknown"}\``,
            message.messageId,
          );
        } catch (error) {
          this.logger.debug(`发送未授权提示失败：${errorMessage(error)}`);
        }
      });
      return;
    }
    // Hermes-style processing feedback: react Typing on the inbound message right away.
    const reaction = message.messageId ? new BusyReaction(this.transport, message.messageId, this.logger, this.config.reactions) : null;
    this.enqueue(message.chatId, () => this.handleMessage(message, reaction));
  }

  private onCardAction(event: IncomingCardAction): void {
    if (this.stopped || !event.chatId || !event.messageId) return;
    if (!this.isAllowed(event.operator?.openId)) {
      this.logger.warn(`拒绝未授权用户 ${event.operator?.openId ?? "(unknown)"} 的卡片操作`);
      this.runBackground(async () => {
        try {
          await this.transport.sendMarkdown(
            event.chatId,
            `⛔ 暂无使用权限。请将你的 open_id 加入配置 \`allowedOpenIds\`：\`${event.operator?.openId ?? "unknown"}\``,
          );
        } catch (error) {
          this.logger.debug(`发送未授权提示失败：${errorMessage(error)}`);
        }
      });
      return;
    }
    this.enqueue(event.chatId, () => this.handleCardAction(event));
  }

  private onBotAdded(event: IncomingBotAdded): void {
    if (this.stopped || !event.chatId) return;
    if (event.operatorOpenId && !this.isAllowed(event.operatorOpenId)) return;
    const chat = this.manager.ensureChat(event.chatId, "group");
    const card = buildWelcomeCard(this.transport.botName ?? this.config.botName, chat, {
      defaultModel: this.config.defaultModel,
      defaultCwd: this.effectiveDefaultCwd,
    });
    this.runBackground(async () => {
      try {
        await this.transport.sendCard(event.chatId, card);
      } catch (error) {
        this.logger.warn(`发送欢迎卡片失败：${errorMessage(error)}`);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Queueing helpers
  // ---------------------------------------------------------------------------

  private enqueue(chatId: string, task: () => Promise<void>): void {
    const previous = this.tails.get(chatId) ?? Promise.resolve();
    const next = previous.then(async () => {
      const before = this.stateStore.getChat(chatId)?.activeSessionId;
      const owner = before && this.activePresenters.get(before);
      await task();
      const chat = this.stateStore.getChat(chatId);
      if (owner && chat && before !== chat.activeSessionId) await this.refreshMenus(chat, owner);
    }).catch((error) => {
      this.logger.error(`处理聊天 ${chatId} 的操作失败：${errorMessage(error)}`);
    });
    this.tails.set(chatId, next);
    void next.finally(() => {
      if (this.tails.get(chatId) === next) this.tails.delete(chatId);
    });
  }

  private runBackground(task: () => Promise<void>): void {
    const promise: Promise<void> = Promise.resolve()
      .then(task)
      .catch((error) => {
        this.logger.error(`后台任务失败：${errorMessage(error)}`);
      })
      .finally(() => {
        this.backgroundTasks.delete(promise);
      });
    this.backgroundTasks.add(promise);
  }

  // ---------------------------------------------------------------------------
  // Incoming text messages
  // ---------------------------------------------------------------------------

  private async handleMessage(message: IncomingMessage, reaction: BusyReaction | null): Promise<void> {
    try {
      if (this.stopped) {
        await reaction?.finish("aborted");
        return;
      }
      const text = (message.content ?? "").trim();
      const chat = this.manager.ensureChat(message.chatId, message.chatType);
      const pending = getValidPending(chat, this.now());

      if (pending && pending.operatorId === message.senderId && text) {
        const parsed = parseCommand(text);
        if (parsed?.name === "cancel") {
          delete chat.pending;
          this.stateStore.save();
          await this.replyMain(message, chat, { banner: "已取消等待输入。" });
          await reaction?.finish("done");
          return;
        }
        if (!parsed) {
          await this.applyPendingInput(message, chat, pending, text);
          await reaction?.finish("done");
          return;
        }
        // Any other built-in command abandons the pending prompt and runs normally.
        delete chat.pending;
        this.stateStore.save();
      }

      const command = parseCommand(text);
      const hasImages = message.resources.some((resource) => resource.type === "image");
      if (command && (command.name === "steer" || command.name === "follow-up" || command.name === "pi")) {
        if ((!hasImages && !command.args) || (command.name === "pi" && !command.args.startsWith("/"))) {
          await this.replyMain(message, chat, { error: command.name === "pi" ? "用法：/pi /命令 [参数]" : "请提供文字或图片。" });
          await reaction?.finish("done");
          return;
        }
        const mode = command.name === "pi" ? undefined : command.name === "steer" ? "steer" : "queue";
        const handedOff = await this.startPrompt(message, chat, command.args, reaction, mode);
        if (!handedOff) await reaction?.finish("done");
        return;
      }
      if (command) {
        await this.executeCommand(message, chat, command);
        await reaction?.finish("done");
        return;
      }

      if (!text && !hasImages) {
        if (message.resources.length > 0) {
          await this.replyMain(message, chat, { error: `暂不支持这种消息类型（${message.resources.map((r) => r.type).join("、")}），请发送文字或图片。` });
        } else {
          await this.replyMain(message, chat);
        }
        await reaction?.finish("done");
        return;
      }

      const handedOff = await this.startPrompt(message, chat, text, reaction);
      if (!handedOff) await reaction?.finish("done");
    } catch (error) {
      await reaction?.finish("error");
      throw error;
    }
  }

  private async applyPendingInput(message: IncomingMessage, chat: ChatState, pending: PendingInput, text: string): Promise<void> {
    if (pending.kind === "mkdir") {
      const prepared = prepareNewDirectory(chat, text, this.config, this.isChatRunning(chat));
      if (!prepared.ok) {
        // Keep waiting for a valid directory name.
        await this.replyCard(message.chatId, buildPendingInputCard(chat, "mkdir", { error: prepared.error }), message.messageId);
        return;
      }
      try {
        const record = await this.manager.changeCwd(chat.chatId, prepared.dir);
        delete chat.pending;
        this.stateStore.save();
        const banner = record
          ? `${prepared.existed ? "✅ 目录已存在，已切换为当前工作目录" : "✅ 已创建并切换工作目录"}：${inlineCode(record.cwd)}。下次对话会在新目录中恢复当前会话。`
          : `${prepared.existed ? "已使用已有目录" : "已创建目录"}，新会话默认目录已设为 ${inlineCode(prepared.dir)}。`;
        await this.replyMain(message, chat, { banner });
      } catch (error) {
        delete chat.pending;
        this.stateStore.save();
        await this.replyCard(message.chatId, this.cwdCard(chat, { error: errorMessage(error) }), message.messageId);
      }
      return;
    }

    if (pending.kind === "cwd") {
      const check = validateCwdInput(chat, text, this.config);
      if (!check.ok || !check.resolved) {
        // Keep waiting for a valid path.
        await this.replyCard(message.chatId, buildPendingInputCard(chat, "cwd", { error: check.error ?? "无效的目录" }), message.messageId);
        return;
      }
      try {
        const record = await this.manager.changeCwd(chat.chatId, check.resolved);
        delete chat.pending;
        this.stateStore.save();
        const banner = record
          ? `✅ 工作目录已更新为 ${inlineCode(record.cwd)}。下次对话会在新目录中恢复当前会话。`
          : `✅ 新会话默认目录已设为 ${inlineCode(check.resolved)}。`;
        await this.replyMain(message, chat, { banner });
      } catch (error) {
        delete chat.pending;
        this.stateStore.save();
        await this.replyCard(message.chatId, this.cwdCard(chat, { error: errorMessage(error) }), message.messageId);
      }
      return;
    }

    const target = findSession(chat, pending.sessionId ?? chat.activeSessionId);
    if (!target) {
      delete chat.pending;
      this.stateStore.save();
      await this.replyCard(message.chatId, this.sessionListCard(chat, 0, { error: "目标会话已不存在，已取消重命名。" }), message.messageId);
      return;
    }
    try {
      const renamed = await this.manager.renameSession(chat.chatId, target.id, text);
      delete chat.pending;
      this.stateStore.save();
      const sorted = sortSessionsByRecent(chat.sessions);
      const page = Math.max(0, Math.floor(sorted.findIndex((session) => session.id === renamed.id) / SESSIONS_PAGE_SIZE));
      await this.replyCard(message.chatId, this.sessionListCard(chat, page, { banner: `✅ 会话已重命名为 **${renamed.name}**。` }), message.messageId);
    } catch (error) {
      await this.replyCard(message.chatId, buildPendingInputCard(chat, "rename", { error: errorMessage(error) }), message.messageId);
    }
  }

  // ---------------------------------------------------------------------------
  // Prompting + streaming
  // ---------------------------------------------------------------------------

  private async collectImages(message: IncomingMessage): Promise<{ images: ImageInput[]; failed: number }> {
    const images: ImageInput[] = [];
    const resources = message.resources.filter((resource) => resource.type === "image").slice(0, MAX_IMAGES_PER_MESSAGE);
    if (resources.length === 0 || !this.transport.downloadImage) return { images, failed: 0 };
    let failed = 0;
    for (const resource of resources) {
      try {
        const { data, mimeType } = await this.transport.downloadImage(resource.fileKey, message.messageId);
        if (data.length > MAX_IMAGE_BYTES) {
          failed += 1;
          this.logger.warn(`图片 ${resource.fileKey} 超过 ${MAX_IMAGE_BYTES} 字节，已跳过`);
          continue;
        }
        images.push({ type: "image", data: data.toString("base64"), mimeType });
      } catch (error) {
        failed += 1;
        this.logger.warn(`下载图片 ${resource.fileKey} 失败：${errorMessage(error)}`);
      }
    }
    return { images, failed };
  }

  /** Returns true when the message's Typing reaction was handed off to a run (or already settled here). */
  private async startPrompt(message: IncomingMessage, chat: ChatState, rawText: string, reaction: BusyReaction | null, mode = getBusyMode(chat)): Promise<boolean> {
    const { images, failed } = await this.collectImages(message);
    for (const resource of message.resources) {
      if (resource.type === "image") rawText = rawText.replaceAll(`![image](${resource.fileKey})`, "").trim();
    }
    if (failed > 0 && rawText) {
      await this.sendMarkdown(message.chatId, `有 ${failed} 张图片下载失败，将使用其余内容。`, message.messageId);
    }
    if (!rawText && images.length === 0) {
      await this.replyMain(message, chat, {
        error: failed > 0 ? "图片下载失败，请重新发送图片。" : "没有收到可处理的文字或图片。",
      });
      return false;
    }

    let active = getActiveSession(chat);
    if (!active) {
      const sorted = sortSessionsByRecent(chat.sessions);
      active = sorted[0]
        ? this.manager.switchSession(chat.chatId, sorted[0].id, { preservePending: true })
        : this.manager.createSession(chat.chatId, { preservePending: true });
    }
    const promptText = rawText || "请查看并处理这张图片。";

    if (this.stopped) return false;
    if (this.manager.isRunning(active.id) && mode === "interrupt") {
      try {
        await this.manager.interrupt(chat.chatId, active.id);
      } catch (error) {
        await reaction?.finish("error");
        await this.replyMain(message, chat, { error: `中断失败，新任务未启动：${errorMessage(error)}` });
        return true;
      }
      if (this.stopped) return false;
    } else if (this.manager.isRunning(active.id)) {
      let followUpAccepted = false;
      try {
        const result = await this.manager.followUp(chat.chatId, active.id, promptText, images.length > 0 ? images : undefined, mode === "steer" ? "steer" : "follow_up");
        if (result.disposition === "handled") {
          await this.sendMarkdown(message.chatId, "本条消息已由 Pi 扩展处理。", message.messageId);
          return false;
        }
        followUpAccepted = true;
      } catch (error) {
        // The run may have settled between the check and the follow-up request.
        if (this.manager.isRunning(active.id)) {
          await this.replyMain(message, chat, { error: `加入队列失败：${errorMessage(error)}` });
          await reaction?.finish("error");
          return true;
        }
        // The run already finished: treat this message as a fresh prompt below (it keeps its Typing reaction).
      }
      if (followUpAccepted) {
        const presenter = this.activePresenters.get(active.id);
        if (presenter && reaction) {
          const queued = this.queuedReactions.get(presenter) ?? { steer: [], followUp: [] };
          queued[mode === "steer" ? "steer" : "followUp"].push(reaction);
          this.queuedReactions.set(presenter, queued);
          presenter.onSettled((snapshot) => this.settleReaction(reaction, snapshot));
        } else {
          await reaction?.finish("done");
        }
        await this.sendMarkdown(message.chatId, mode === "steer"
          ? `已向会话「${active.name}」发送引导，将在下一轮推理前处理。`
          : `⏳ 已把这条消息加入会话「${active.name}」的后续队列，当前任务结束后会继续处理。`, message.messageId);
        return true;
      }
    }
    return this.beginRun(message, chat, active, promptText, images, reaction);
  }

  private async beginRun(
    message: IncomingMessage,
    chat: ChatState,
    record: SessionRecord,
    promptText: string,
    images: ImageInput[],
    reaction: BusyReaction | null,
  ): Promise<boolean> {
    const presenter = new RunCardPresenter({
      onPages: (id, render) => {
        this.runPages.set(id, { chatId: message.chatId, render });
        if (this.runPages.size > 50) this.runPages.delete(this.runPages.keys().next().value!);
      },
      transport: this.transport,
      chatId: message.chatId,
      replyTo: message.messageId,
      logger: this.logger,
      minIntervalMs: this.config.streamIntervalMs,
      showThinking: this.config.showThinking,
      now: this.now,
      getContext: () => ({
        sessionName: record.name,
        cwd: record.cwd,
        modelLabel: modelLabel(record.model ?? this.config.defaultModel),
      }),
    });

    if (reaction) {
      presenter.onSettled((snapshot) => this.settleReaction(reaction, snapshot));
    }
    presenter.onSettled(() => {
      if (this.activePresenters.get(record.id) === presenter) this.activePresenters.delete(record.id);
      this.enqueue(chat.chatId, () => this.refreshMenus(chat, presenter));
    });

    try {
      await presenter.start(record.id);
    } catch (error) {
      this.logger.error(`发送任务卡片失败：${errorMessage(error)}`);
      await reaction?.finish("error");
      return true;
    }
    this.activePresenters.set(record.id, presenter);

    try {
      await this.manager.prompt(chat.chatId, record.id, promptText, images.length > 0 ? images : undefined, {
        onUpdate: (snapshot: RunSnapshot) => presenter.update(snapshot),
        onFinish: (snapshot: RunSnapshot) => {
          this.runBackground(() => presenter.finish(snapshot));
        },
      });
      const menuId = this.latestMenu.get(chat);
      if (menuId && this.manager.isRunning(record.id) && chat.activeSessionId === record.id) {
        await this.safeUpdate(menuId, this.mainCard(chat));
      }
    } catch (error) {
      this.logger.warn(`启动 Pi 任务失败：${errorMessage(error)}`);
      await presenter.fail(error);
    }
    return true;
  }

  private async settleReaction(reaction: BusyReaction, snapshot: RunSnapshot): Promise<void> {
    const outcome = snapshot.phase === "error" ? "error" : snapshot.phase === "aborted" ? "aborted" : "done";
    await reaction.finish(outcome);
  }

  // ---------------------------------------------------------------------------
  // Built-in commands
  // ---------------------------------------------------------------------------

  private async executeCommand(message: IncomingMessage, chat: ChatState, command: ParsedCommand): Promise<void> {
    const pending = getValidPending(chat, this.now());
    if (pending && pending.operatorId !== message.senderId &&
        (["new", "switch"].includes(command.name) || (command.name === "rename" && !command.args) || (command.name === "cwd" && command.args))) {
      await this.replyMain(message, chat, { error: "其他成员正在输入，请等待对方完成或取消。" });
      return;
    }
    switch (command.name) {
      case "settings":
      case "session":
      case "commands":
      case "thinking":
      case "queue":
      case "reload": {
        if (command.name === "queue" && command.args && command.args !== "clear") {
          await this.replyMain(message, chat, { error: "用 /queue 查看队列，或用 /queue clear 清空待处理消息。" });
          return;
        }
        const view = command.name === "reload" ? "commands" : command.name;
        const change = command.name === "reload" ? "reload" : view === "thinking" && command.args ? "thinking"
          : view === "queue" && command.args === "clear" ? "clear" : undefined;
        const card = await this.controlCard(chat, { view, change, level: view === "thinking" ? command.args : undefined,
          query: view === "commands" ? command.args : undefined });
        await this.replyCard(chat.chatId, card, message.messageId);
        return;
      }
      case "copy": {
        const record = getActiveSession(chat);
        try {
          const answer = record && await this.manager.lastAnswer(chat.chatId, record.id);
          await this.sendMarkdown(chat.chatId, answer || "当前会话暂无文字回答。", message.messageId);
        } catch (error) {
          await this.replyMain(message, chat, { error: errorMessage(error) });
        }
        return;
      }
      case "menu":
      case "status": {
        const sent = await this.replyCard(chat.chatId, this.mainCard(chat), message.messageId);
        this.latestMenu.set(chat, sent.messageId);
        return;
      }
      case "help": {
        await this.replyCard(message.chatId, buildHelpCard(), message.messageId);
        return;
      }
      case "new": {
        const record = this.manager.createSession(chat.chatId, { name: command.args || undefined });
        await this.replyMain(message, chat, {
          banner: `✅ 已新建并切换到会话 **${record.name}**（\`${record.id}\`）。\n目录：${inlineCode(record.cwd)}`,
        });
        return;
      }
      case "sessions": {
        await this.replyCard(message.chatId, this.sessionListCard(chat, 0), message.messageId);
        return;
      }
      case "switch": {
        if (!command.args) {
          await this.replyCard(message.chatId, this.sessionListCard(chat, 0, { error: "请指定要切换的会话，例如 `/switch 1` 或 `/switch s-abc123`。" }), message.messageId);
          return;
        }
        if (chat.sessions.length === 0) {
          await this.replyCard(message.chatId, this.sessionListCard(chat, 0, { error: "还没有会话，直接发送任务或点击「新建会话」即可创建。" }), message.messageId);
          return;
        }
        const resolved = this.resolveSession(chat, command.args);
        if ("error" in resolved) {
          await this.replyCard(message.chatId, this.sessionListCard(chat, 0, { error: resolved.error }), message.messageId);
          return;
        }
        const record = this.manager.switchSession(chat.chatId, resolved.record.id);
        await this.replyMain(message, chat, { banner: `✅ 已切换到会话 **${record.name}**（\`${record.id}\`）。\n工作目录：${inlineCode(record.cwd)}` });
        return;
      }
      case "name":
      case "rename": {
        const active = getActiveSession(chat);
        if (command.name === "name" && !command.args) {
          await this.replyMain(message, chat, { banner: active ? `当前会话名称：${inlineCode(active.name)}` : "还没有活动会话。" });
          return;
        }
        if (!active) {
          await this.replyMain(message, chat, { error: "当前没有活动会话，无法重命名。" });
          return;
        }
        if (!command.args) {
          this.setPending(chat, "rename", message.senderId, active.id);
          await this.replyCard(message.chatId, buildPendingInputCard(chat, "rename"), message.messageId);
          return;
        }
        try {
          const renamed = await this.manager.renameSession(chat.chatId, active.id, command.args);
          await this.replyMain(message, chat, { banner: `✅ 会话已重命名为 **${renamed.name}**。` });
        } catch (error) {
          await this.replyMain(message, chat, { error: errorMessage(error) });
        }
        return;
      }
      case "delete": {
        const targetArg = command.args || chat.activeSessionId || "";
        if (!targetArg || chat.sessions.length === 0) {
          await this.replyCard(message.chatId, this.sessionListCard(chat, 0, { error: "没有可删除的会话。" }), message.messageId);
          return;
        }
        const resolved = this.resolveSession(chat, targetArg);
        if ("error" in resolved) {
          await this.replyCard(message.chatId, this.sessionListCard(chat, 0, { error: resolved.error }), message.messageId);
          return;
        }
        const sorted = sortSessionsByRecent(chat.sessions);
        const page = Math.max(0, Math.floor(sorted.findIndex((session) => session.id === resolved.record.id) / SESSIONS_PAGE_SIZE));
        const card = buildDeleteConfirmCard(chat, resolved.record, { page, running: this.manager.isRunning(resolved.record.id) });
        await this.replyCard(message.chatId, card, message.messageId);
        return;
      }
      case "cwd": {
        if (!command.args) {
          await this.replyCard(message.chatId, this.cwdCard(chat), message.messageId);
          return;
        }
        const result = await this.applyCwd(chat, command.args);
        await this.replyCard(message.chatId, result.ok ? this.cwdCard(chat, { banner: result.banner }) : this.cwdCard(chat, { error: result.error }), message.messageId);
        return;
      }
      case "model": {
        if (command.args) {
          await this.handleModelQuery(message, chat, command.args);
        } else {
          await this.replyModels(message, chat, 0);
        }
        return;
      }
      case "stop": {
        const active = getActiveSession(chat);
        if (!active) {
          await this.replyMain(message, chat, { error: "当前没有活动会话。" });
          return;
        }
        const stopped = this.requestStop(chat, active.id);
        await this.replyMain(message, chat, {
          banner: stopped ? `⏹ 已发送停止请求，会话 **${active.name}** 的任务将很快停止。` : "当前没有正在运行的任务。",
        });
        return;
      }
      case "compact": {
        await this.compactActive(message, chat, command.args);
        return;
      }
      case "cancel": {
        const pending = getValidPending(chat, this.now());
        if (pending && pending.operatorId !== message.senderId) {
          await this.replyMain(message, chat, { banner: "当前等待的输入由其他成员发起，不能代为取消。" });
          return;
        }
        if (pending) {
          delete chat.pending;
          this.stateStore.save();
          await this.replyMain(message, chat, { banner: "已取消等待输入。" });
        } else {
          await this.replyMain(message, chat, { banner: "当前没有正在等待的输入。" });
        }
        return;
      }
      default: {
        await this.replyMain(message, chat);
      }
    }
  }

  private async handleModelQuery(message: IncomingMessage, chat: ChatState, query: string): Promise<void> {
    const currentOnly = /^current(?:\s|$)/i.test(query.trim());
    const trimmed = currentOnly ? query.trim().slice(7).trim() : query.trim();
    const sid = currentOnly ? (getActiveSession(chat) ?? this.manager.createSession(chat.chatId, { preservePending: true })).id : undefined;
    if (!currentOnly && trimmed.toLowerCase() === "next") {
      await this.replyCard(chat.chatId, await this.controlCard(chat, { view: "settings", change: "model" }), message.messageId);
      return;
    }
    if (!currentOnly && /^(auto|自动|自动选择|reset|清除)$/i.test(trimmed)) {
      await this.clearDefaultModel(message, chat);
      return;
    }
    let models: RpcModel[];
    try {
      models = await this.loadModels(chat);
    } catch (error) {
      await this.replyCard(message.chatId, this.modelsCard(chat, [], 0, { sid, error: `无法获取模型列表：${errorMessage(error)}` }), message.messageId);
      return;
    }
    const matches = filterModels(models, trimmed);
    if (matches.length === 0) {
      await this.replyCard(
        message.chatId,
        this.modelsCard(chat, [], 0, { sid, error: `没有找到匹配“${trimmed}”的模型。`, filterLabel: `“${trimmed}”` }),
        message.messageId,
      );
      return;
    }
    if (matches.length === 1 && trimmed) {
      await this.setModelFromCommand(message, chat, matches[0]!, sid);
      return;
    }
    await this.replyCard(message.chatId, this.modelsCard(chat, matches, 0, { sid, query: trimmed, filterLabel: trimmed ? `“${trimmed}”` : undefined }), message.messageId);
  }

  private async setModelFromCommand(message: IncomingMessage, chat: ChatState, model: RpcModel, sid?: string): Promise<void> {
    const ref: ModelRef = { provider: model.provider, id: model.id };
    try {
      if (sid) {
        await this.manager.setSessionModel(chat.chatId, sid, ref);
        await this.replyMain(message, chat, { banner: `当前会话已切换为 ${inlineCode(modelLabel(ref))}，默认模型保持不变。` });
        return;
      }
      await this.applyModel(chat, ref);
      const active = getActiveSession(chat);
      await this.replyMain(message, chat, {
        banner: `✅ 默认模型已切换为 \`${modelLabel(ref)}\`${active ? "，并已应用到当前会话" : ""}。`,
      });
    } catch (error) {
      await this.replyMain(message, chat, { error: `切换模型失败：${errorMessage(error)}` });
    }
  }

  private async clearDefaultModel(message: IncomingMessage, chat: ChatState): Promise<void> {
    const banner = await this.clearDefaultModelState(chat);
    await this.replyMain(message, chat, { banner });
  }

  /** Clear the default model and (when the active session is idle) let Pi auto-select for it too. */
  private async clearDefaultModelState(chat: ChatState): Promise<string> {
    this.configStore.data.defaultModel = null;
    this.configStore.save();
    const active = getActiveSession(chat);
    if (active && !this.manager.isRunning(active.id)) {
      await this.manager.resetSessionModel(active);
      return "✅ 已清除默认模型，默认与当前会话都将由 Pi 自动选择模型。";
    }
    if (active) {
      return "✅ 已清除默认模型，新建会话将由 Pi 自动选择模型；当前会话正在运行，其模型保持不变。";
    }
    return "✅ 已清除默认模型，新建会话将由 Pi 自动选择模型。";
  }

  private async compactActive(message: IncomingMessage, chat: ChatState, instructions: string): Promise<void> {
    const active = getActiveSession(chat);
    if (!active) {
      await this.replyMain(message, chat, { error: "当前没有活动会话。" });
      return;
    }
    if (this.manager.isRunning(active.id)) {
      await this.replyMain(message, chat, { error: "当前会话有任务正在运行，请先停止任务（/stop）再压缩上下文。" });
      return;
    }
    let placeholder: SendResult;
    try {
      placeholder = await this.replyCard(
        message.chatId,
        buildNoticeCard("压缩上下文", `⏳ 正在压缩会话 **${active.name}** 的上下文，请稍候…`),
        message.messageId,
      );
    } catch (error) {
      this.logger.warn(`发送压缩提示失败：${errorMessage(error)}`);
      return;
    }
    try {
      await this.manager.compact(chat.chatId, active.id, instructions);
      await this.safeUpdate(placeholder.messageId, this.mainCard(chat, { banner: "✅ 上下文已压缩。" }));
    } catch (error) {
      await this.safeUpdate(placeholder.messageId, this.mainCard(chat, { error: `压缩上下文失败：${errorMessage(error)}` }));
    }
  }

  // ---------------------------------------------------------------------------
  // Interactive card actions
  // ---------------------------------------------------------------------------

  private async handleCardAction(event: IncomingCardAction): Promise<void> {
    if (this.stopped) return;
    const chat = this.manager.ensureChat(event.chatId);
    const update = async (card: Card) => {
      if (this.mainCards.has(card)) this.latestMenu.set(chat, event.messageId);
      else if (this.latestMenu.get(chat) === event.messageId) this.latestMenu.delete(chat);
      await this.safeUpdate(event.messageId, card);
    };
    const action = decodeActionValue(event.action?.value);
    if (!action) {
      await update(this.mainCard(chat, { error: "无法识别的操作，请重新打开菜单。" }));
      return;
    }

    if (action.op === "run_page") {
      const entry = this.runPages.get(event.messageId);
      if (!entry || entry.chatId !== chat.chatId) {
        await this.sendMarkdown(chat.chatId, "这张卡片的详情已过期。可在对应会话中用 /copy 获取最近一次回答。", event.messageId);
        return;
      }
      const page = entry.render(action.page, action.details === true);
      if (page) await this.safeUpdate(event.messageId, page);
      return;
    }
    if ((action.op === "model_set" || action.op === "model_page") && action.sid && action.sid !== chat.activeSessionId) {
      await update(this.mainCard(chat, { error: "会话已切换，请重新选择模型。" }));
      return;
    }
    if (action.op === "controls") {
      if (!CONTROL_VIEWS.includes(action.view)) return;
      if (action.change && !(
        (action.view === "thinking" && action.change === "thinking" && typeof action.level === "string") ||
        (action.view === "settings" && action.change === "model") ||
        (action.view === "queue" && action.change === "clear") ||
        (action.view === "commands" && action.change === "reload")
      )) return;
      if ((action.change || action.sid) && (!action.sid || action.sid !== chat.activeSessionId)) {
        await update(this.mainCard(chat, { error: "会话已切换，请在当前会话重新操作。" }));
        return;
      }
      await update(await this.controlCard(chat, action));
      return;
    }
    if (action.op === "busy_mode") {
      if (action.mode !== "queue" && action.mode !== "interrupt" && action.mode !== "steer") return;
      chat.busyMode = action.mode;
      this.stateStore.save();
      await update(this.mainCard(chat, { banner: action.mode === "interrupt"
        ? "已启用中断模式。下次发来新任务时，将停止当前任务并清空其队列。"
        : action.mode === "steer" ? "新消息将在当前轮工具执行后、下一轮推理前交给 Pi。" : "本聊天的新任务将在当前任务完成后执行。" }));
      return;
    }
    const pendingBefore = getValidPending(chat, this.now());
    const otherPending = pendingBefore && pendingBefore.operatorId !== event.operator.openId;
    if (otherPending && ["pending_cancel", "cwd_custom", "cwd_mkdir", "session_rename_prompt", "session_new", "session_switch", "cwd_set", "session_delete_confirm"].includes(action.op)) {
      await this.sendMarkdown(chat.chatId, "其他成员正在输入，请等待对方完成或取消。");
      return;
    }
    if (action.op === "pending_cancel") {
      const wasKind = pendingBefore?.kind;
      if (pendingBefore) {
        delete chat.pending;
        this.stateStore.save();
      }
      if (wasKind === "rename" && chat.sessions.length > 0) {
        await update(this.sessionListCard(chat, 0, { banner: "已取消输入。" }));
      } else {
        await update(this.mainCard(chat, { banner: "已取消输入。" }));
      }
      return;
    }
    if (pendingBefore && !otherPending && action.op !== "stop") {
      delete chat.pending;
      this.stateStore.save();
    }

    switch (action.op) {
      case "session_new": {
        const record = this.manager.createSession(chat.chatId);
        await update(
          this.mainCard(chat, {
            banner: `✅ 已新建并切换到会话 **${record.name}**（\`${record.id}\`）。\n目录：${inlineCode(record.cwd)}`,
          }),
        );
        return;
      }
      case "nav": {
        switch (action.to) {
          case "sessions":
            await update(this.sessionListCard(chat, 0));
            return;
          case "cwd":
            await update(this.cwdCard(chat));
            return;
          case "help":
            await update(buildHelpCard());
            return;
          case "models": {
            try {
              const models = await this.loadModels(chat);
              await update(this.modelsCard(chat, models, 0));
            } catch (error) {
              await update(this.modelsCard(chat, [], 0, { error: `无法获取模型列表：${errorMessage(error)}` }));
            }
            return;
          }
          default:
            await update(this.mainCard(chat));
            return;
        }
      }
      case "session_page": {
        await update(this.sessionListCard(chat, typeof action.page === "number" ? action.page : 0));
        return;
      }
      case "session_switch": {
        const id = typeof action.id === "string" ? action.id : "";
        const record = findSession(chat, id);
        if (!record) {
          await update(this.sessionListCard(chat, typeof action.page === "number" ? action.page : 0, { error: "该会话已不存在，列表已刷新。" }));
          return;
        }
        const switched = this.manager.switchSession(chat.chatId, record.id);
        const runningNote = this.manager.isRunning(switched.id) ? "\n该会话有任务在后台运行，卡片会继续更新。" : "";
        await update(this.mainCard(chat, { banner: `✅ 已切换到会话 **${switched.name}**（\`${switched.id}\`）。\n工作目录：${inlineCode(switched.cwd)}${runningNote}` }));
        return;
      }
      case "session_rename_prompt": {
        const target = findSession(chat, typeof action.id === "string" ? action.id : "");
        if (!target) {
          await update(this.sessionListCard(chat, 0, { error: "该会话已不存在。" }));
          return;
        }
        this.setPending(chat, "rename", event.operator.openId, target.id);
        await update(buildPendingInputCard(chat, "rename"));
        return;
      }
      case "session_delete_prompt": {
        const target = findSession(chat, typeof action.id === "string" ? action.id : "");
        const page = typeof action.page === "number" ? action.page : 0;
        if (!target) {
          await update(this.sessionListCard(chat, page, { error: "该会话已不存在。" }));
          return;
        }
        await update(buildDeleteConfirmCard(chat, target, { page, running: this.manager.isRunning(target.id) }));
        return;
      }
      case "session_delete_cancel": {
        await update(this.sessionListCard(chat, typeof action.page === "number" ? action.page : 0, { banner: "已取消删除。" }));
        return;
      }
      case "session_delete_confirm": {
        const target = findSession(chat, typeof action.id === "string" ? action.id : "");
        const page = typeof action.page === "number" ? action.page : 0;
        if (!target) {
          await update(this.sessionListCard(chat, page, { error: "该会话已不存在。" }));
          return;
        }
        try {
          await this.manager.deleteSession(chat.chatId, target.id);
          await update(this.sessionListCard(chat, page, { banner: `🗑️ 已删除会话 **${target.name}**（\`${target.id}\`）。` }));
        } catch (error) {
          await update(this.sessionListCard(chat, page, { error: `删除会话失败：${errorMessage(error)}` }));
        }
        return;
      }
      case "cwd_custom": {
        this.setPending(chat, "cwd", event.operator.openId);
        await update(buildPendingInputCard(chat, "cwd"));
        return;
      }
      case "cwd_mkdir": {
        this.setPending(chat, "mkdir", event.operator.openId);
        await update(buildPendingInputCard(chat, "mkdir"));
        return;
      }
      case "cwd_set": {
        const path = typeof action.path === "string" ? action.path : "";
        const result = await this.applyCwd(chat, path);
        await update(result.ok ? this.cwdCard(chat, { banner: result.banner }) : this.cwdCard(chat, { error: result.error }));
        return;
      }
      case "model_page": {
        await this.showModelPage(chat, update, typeof action.page === "number" ? action.page : 0, action.sid, action.query);
        return;
      }
      case "model_set": {
        const provider = typeof action.provider === "string" ? action.provider : "";
        const id = typeof action.id === "string" ? action.id : "";
        if (!provider || !id) {
          await update(this.mainCard(chat, { error: "模型参数无效。" }));
          return;
        }
        const ref: ModelRef = { provider, id };
        try {
          if (action.sid) {
            await this.manager.setSessionModel(chat.chatId, action.sid, ref);
            await update(this.mainCard(chat, { banner: `当前会话已切换为 ${inlineCode(modelLabel(ref))}，默认模型保持不变。` }));
            return;
          }
          await this.applyModel(chat, ref);
          const active = getActiveSession(chat);
          await update(
            this.mainCard(chat, {
              banner: `✅ 默认模型已切换为 \`${modelLabel(ref)}\`${active ? "，并已应用到当前会话" : ""}。`,
            }),
          );
        } catch (error) {
          const models = await this.loadModels(chat).catch(() => []);
          await update(this.modelsCard(chat, models, typeof action.page === "number" ? action.page : 0, { sid: action.sid, error: `切换模型失败：${errorMessage(error)}` }));
        }
        return;
      }
      case "model_auto": {
        const banner = await this.clearDefaultModelState(chat);
        await update(this.mainCard(chat, { banner }));
        return;
      }
      case "stop": {
        if (action.from === "run") {
          const sid = typeof action.sid === "string" ? action.sid : "";
          if (sid && findSession(chat, sid) && this.activePresenters.get(sid)?.messageId === event.messageId) {
            this.requestStop(chat, sid);
          }
          return;
        }
        const active = getActiveSession(chat);
        const owner = active && this.activePresenters.get(active.id);
        if (!active || !owner || active.id !== action.sid || owner.messageId !== action.runId ||
            this.runningMenus.get(event.messageId) !== owner || !this.manager.isRunning(active.id)) {
          await update(this.mainCard(chat, { banner: "原任务已结束或会话已切换，未停止任何任务。" }));
          return;
        }
        if (!this.requestStop(chat, active.id)) await update(this.mainCard(chat, { error: "任务已结束，无法停止。" }));
        return;
      }
      default: {
        await update(this.mainCard(chat, { error: "无法识别的操作，请重新打开菜单。" }));
      }
    }
  }

  private async showModelPage(chat: ChatState, update: (card: Card) => Promise<void>, page: number, sid?: string, query?: string): Promise<void> {
    try {
      const models = await this.loadModels(chat);
      await update(this.modelsCard(chat, query ? filterModels(models, query) : models, page, { sid, query, filterLabel: query ? `“${query}”` : undefined }));
    } catch (error) {
      await update(this.modelsCard(chat, [], page, { sid, error: `无法获取模型列表：${errorMessage(error)}` }));
    }
  }

  // ---------------------------------------------------------------------------
  // Domain helpers
  // ---------------------------------------------------------------------------

  private setPending(chat: ChatState, kind: PendingInput["kind"], operatorId: string, sessionId?: string): void {
    const now = this.now();
    chat.pending = {
      kind,
      operatorId,
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
      ...(sessionId ? { sessionId } : {}),
    };
    this.stateStore.save();
  }

  private resolveSession(chat: ChatState, target: string): { record: SessionRecord } | { error: string } {
    const query = target.trim().replace(/^#/, "");
    if (!query) return { error: "请指定会话编号、ID 或名称。" };
    const sorted = sortSessionsByRecent(chat.sessions);
    if (/^\d+$/.test(query)) {
      const index = Number(query) - 1;
      const record = sorted[index];
      if (!record) return { error: `没有编号为 ${query} 的会话（当前共 ${sorted.length} 个）。` };
      return { record };
    }
    const exactId = chat.sessions.find((session) => session.id === query);
    if (exactId) return { record: exactId };
    const prefixMatches = chat.sessions.filter((session) => session.id.startsWith(query));
    if (prefixMatches.length === 1) return { record: prefixMatches[0]! };
    const lower = query.toLowerCase();
    const exactNames = chat.sessions.filter((session) => session.name.toLowerCase() === lower);
    if (exactNames.length === 1) return { record: exactNames[0]! };
    if (exactNames.length > 1) return { error: "该名称对应多个会话，请使用编号或 ID。" };
    const fuzzy = chat.sessions.filter((session) => session.name.toLowerCase().includes(lower));
    if (fuzzy.length === 1) return { record: fuzzy[0]! };
    if (fuzzy.length > 1) return { error: "名称匹配到多个会话，请使用编号或 ID。" };
    return { error: `未找到会话：${target}` };
  }

  private get effectiveDefaultCwd(): string {
    return gatewayCwd(this.config.defaultCwd, this.config.allowedRoots);
  }

  private async applyCwd(chat: ChatState, rawPath: string): Promise<{ ok: true; banner: string } | { ok: false; error: string }> {
    const check = validateCwdInput(chat, rawPath, this.config);
    if (!check.ok || !check.resolved) return { ok: false, error: check.error ?? "无效的目录" };
    try {
      const record = await this.manager.changeCwd(chat.chatId, check.resolved);
      delete chat.pending;
      this.stateStore.save();
      return {
        ok: true,
        banner: record
          ? `✅ 工作目录已更新为 ${inlineCode(record.cwd)}。下次对话会在新目录中恢复当前会话。`
          : `✅ 新会话默认目录已设为 ${inlineCode(check.resolved)}。`,
      };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async applyModel(chat: ChatState, ref: ModelRef): Promise<void> {
    const active = getActiveSession(chat);
    if (active) {
      await this.manager.setSessionModel(chat.chatId, active.id, ref);
    }
    this.configStore.data.defaultModel = { provider: ref.provider, id: ref.id };
    this.configStore.save();
  }

  private async controlCard(chat: ChatState, request: ControlRequest): Promise<Card> {
    try {
      const active = getActiveSession(chat) ?? this.manager.createSession(chat.chatId, { preservePending: true });
      if (request.change === "reload") this.modelCache = null;
      const data = await this.manager.controls(chat.chatId, active.id, request);
      const presenter = this.activePresenters.get(active.id);
      const queued = presenter && this.queuedReactions.get(presenter);
      if (queued && data.cleared) {
        // Pi consumes each queue from the front. The removed entries are the remaining tail.
        for (const key of ["steer", "followUp"] as const) {
          const count = data.cleared[key];
          if (count) await Promise.all(queued[key].splice(-count).map(r => r.finish("aborted")));
        }
      }
      return buildControlCard(active, request, data);
    } catch (error) {
      return this.mainCard(chat, { error: `Pi 操作失败：${errorMessage(error)}` });
    }
  }

  private async loadModels(chat: ChatState): Promise<RpcModel[]> {
    const active = getActiveSession(chat);
    const key = JSON.stringify([chat.chatId, active?.id, active?.cwd ?? chat.lastCwd]);
    if (this.modelCache?.key === key && this.now() - this.modelCache.at < this.modelCacheTtlMs) return this.modelCache.models;
    const models = await this.manager.listModels(chat.chatId, active?.id);
    this.modelCache = { key, at: this.now(), models };
    return models;
  }

  private async replyModels(message: IncomingMessage, chat: ChatState, page: number): Promise<void> {
    try {
      const models = await this.loadModels(chat);
      await this.replyCard(message.chatId, this.modelsCard(chat, models, page), message.messageId);
    } catch (error) {
      await this.replyCard(message.chatId, this.modelsCard(chat, [], page, { error: `无法获取模型列表：${errorMessage(error)}` }), message.messageId);
    }
  }

  private isChatRunning(chat: ChatState): boolean {
    const active = getActiveSession(chat);
    return Boolean(active && this.manager.isRunning(active.id));
  }

  private runningIdsIn(chat: ChatState): Set<string> {
    const ids = new Set<string>();
    for (const session of chat.sessions) {
      if (this.manager.isRunning(session.id)) ids.add(session.id);
    }
    return ids;
  }

  private requestStop(chat: ChatState, sid: string): boolean {
    const owner = this.activePresenters.get(sid);
    if (!owner || !this.manager.isRunning(sid)) return false;
    if (owner.isStopping) return true;
    const accepted = this.manager.abort(sid, () => {
      owner.setStopping(false);
      this.enqueue(chat.chatId, () => this.refreshMenus(chat, owner, "停止请求失败，请重试。"));
    });
    if (accepted) {
      owner.setStopping(true);
      this.enqueue(chat.chatId, () => this.refreshMenus(chat, owner));
    }
    return accepted;
  }

  private trackMenu(messageId: string, card: Card): void {
    const owner = this.menuOwners.get(card);
    if (owner) this.runningMenus.set(messageId, owner);
    else this.runningMenus.delete(messageId);
  }

  private async refreshMenus(chat: ChatState, owner: RunCardPresenter, error?: string): Promise<void> {
    for (const [id, current] of [...this.runningMenus]) {
      if (current !== owner) continue;
      this.runningMenus.delete(id);
      await this.safeUpdate(id, this.mainCard(chat, { error }));
    }
  }

  private mainCard(chat: ChatState, options: { banner?: string; error?: string } = {}): Card {
    const owner = chat.activeSessionId && this.isChatRunning(chat) ? this.activePresenters.get(chat.activeSessionId) : undefined;
    const card = buildMainMenuCard(chat, {
      config: { ...this.config, defaultCwd: this.effectiveDefaultCwd },
      runId: owner?.messageId ?? undefined,
      stopping: owner?.isStopping,
      now: this.now(),
      ...(options.banner ? { banner: options.banner } : {}),
      ...(options.error ? { error: options.error } : {}),
    });
    this.mainCards.add(card);
    if (owner) this.menuOwners.set(card, owner);
    return card;
  }

  private sessionListCard(chat: ChatState, page: number, options: { banner?: string; error?: string } = {}): Card {
    return buildSessionListCard(chat, page, {
      defaultModel: this.config.defaultModel,
      runningIds: this.runningIdsIn(chat),
      ...(options.banner ? { banner: options.banner } : {}),
      ...(options.error ? { error: options.error } : {}),
    });
  }

  private cwdCard(chat: ChatState, options: { banner?: string; error?: string } = {}): Card {
    const active = getActiveSession(chat);
    return buildCwdCard(chat, {
      defaultCwd: this.effectiveDefaultCwd,
      allowedRoots: this.config.allowedRoots,
      running: Boolean(active && this.manager.isRunning(active.id)),
      ...(options.banner ? { banner: options.banner } : {}),
      ...(options.error ? { error: options.error } : {}),
    });
  }

  private modelsCard(chat: ChatState, models: RpcModel[], page: number, options: { banner?: string; error?: string; filterLabel?: string; sid?: string; query?: string } = {}): Card {
    return buildModelsCard(chat, models, page, {
      defaultModel: this.config.defaultModel,
      ...(options.banner ? { banner: options.banner } : {}),
      ...(options.error ? { error: options.error } : {}),
      sid: options.sid,
      query: options.query,
      ...(options.filterLabel ? { filterLabel: options.filterLabel } : {}),
    });
  }

  // ---------------------------------------------------------------------------
  // Transport helpers
  // ---------------------------------------------------------------------------

  private async replyCard(chatId: string, card: Card, replyTo?: string): Promise<SendResult> {
    const sent = await this.sendCard(chatId, card, replyTo);
    this.trackMenu(sent.messageId, card);
    return sent;
  }

  private async sendCard(chatId: string, card: Card, replyTo?: string): Promise<SendResult> {
    if (replyTo) {
      try {
        return await this.transport.sendCard(chatId, card, replyTo);
      } catch (error) {
        this.logger.warn(`回复卡片失败，改为直接发送：${errorMessage(error)}`);
      }
    }
    return this.transport.sendCard(chatId, card);
  }

  private async replyMain(message: IncomingMessage, chat: ChatState, options: { banner?: string; error?: string } = {}): Promise<void> {
    await this.replyCard(message.chatId, this.mainCard(chat, options), message.messageId);
  }

  private async sendMarkdown(chatId: string, markdown: string, replyTo?: string): Promise<void> {
    try {
      await this.transport.sendMarkdown(chatId, markdown, replyTo);
    } catch (error) {
      this.logger.warn(`发送文本消息失败：${errorMessage(error)}`);
    }
  }

  private async safeUpdate(messageId: string, card: Card): Promise<void> {
    try {
      await this.transport.updateCard(messageId, card);
      this.trackMenu(messageId, card);
    } catch (error) {
      this.logger.warn(`更新卡片失败（${messageId}）：${errorMessage(error)}`);
    }
  }
}

export function filterModels(models: RpcModel[], query: string): RpcModel[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  const exactFull = models.filter((model) => `${model.provider}/${model.id}`.toLowerCase() === q);
  if (exactFull.length === 1) return exactFull;
  const exactId = models.filter((model) => model.id.toLowerCase() === q);
  if (exactId.length === 1) return exactId;
  const tokens = q.split(/\s+/).filter(Boolean);
  return models.filter((model) => {
    const haystack = `${model.provider} ${model.id} ${model.name ?? ""}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

