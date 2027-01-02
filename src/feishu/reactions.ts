import type { Logger } from "../util/logger.js";
import { errorMessage } from "../util/text.js";
import type { FeishuTransport } from "./transport.js";

export const TYPING_EMOJI = "Typing";
export const FAILURE_EMOJI = "CrossMark";

export type BusyReactionOutcome = "done" | "error" | "aborted";

type ReactionTransport = Pick<FeishuTransport, "addReaction" | "removeReaction" | "removeReactionByEmoji">;

/**
 * Hermes-style processing indicator: adds a Typing reaction to the user's inbound
 * message immediately, keeps it while the agent works, then removes it when the
 * reply has been fully delivered. Failures replace it with CrossMark; user aborts
 * simply clear it.
 */
export class BusyReaction {
  private readonly startPromise: Promise<void>;
  private reactionId: string | null = null;
  private attemptedAdd = false;
  private addFailed = false;
  private settledOutcome: BusyReactionOutcome | null = null;
  private settlePromise: Promise<void> | null = null;

  constructor(
    private readonly transport: ReactionTransport,
    private readonly messageId: string,
    private readonly logger: Logger,
    private readonly enabled = true,
  ) {
    this.startPromise = this.enabled ? this.addTyping() : Promise.resolve();
  }

  /** Resolves once the Typing reaction call (if any) has finished. */
  get ready(): Promise<void> {
    return this.startPromise;
  }

  get outcome(): BusyReactionOutcome | null {
    return this.settledOutcome;
  }

  private async addTyping(): Promise<void> {
    const add = this.transport.addReaction;
    if (!add) return;
    this.attemptedAdd = true;
    try {
      const id = await add.call(this.transport, this.messageId, TYPING_EMOJI);
      this.reactionId = id || null;
      this.logger.debug(`已为消息 ${this.messageId} 添加 ${TYPING_EMOJI} 表情${id ? `（${id}）` : ""}`);
    } catch (error) {
      this.addFailed = true;
      this.logger.debug(`添加 ${TYPING_EMOJI} 表情失败（${this.messageId}）：${errorMessage(error)}`);
    }
  }

  private async removeTyping(): Promise<void> {
    if (!this.attemptedAdd || this.addFailed) return;
    const removeById = this.transport.removeReaction;
    if (this.reactionId && removeById) {
      try {
        await removeById.call(this.transport, this.messageId, this.reactionId);
        return;
      } catch (error) {
        this.logger.debug(`按 ID 移除 ${TYPING_EMOJI} 表情失败（${this.messageId}），尝试按表情类型移除：${errorMessage(error)}`);
      }
    }
    const removeByEmoji = this.transport.removeReactionByEmoji;
    if (!removeByEmoji) return;
    try {
      await removeByEmoji.call(this.transport, this.messageId, TYPING_EMOJI);
    } catch (error) {
      this.logger.debug(`移除 ${TYPING_EMOJI} 表情失败（${this.messageId}）：${errorMessage(error)}`);
    }
  }

  private async addFailureMarker(): Promise<void> {
    const add = this.transport.addReaction;
    if (!add) return;
    try {
      await add.call(this.transport, this.messageId, FAILURE_EMOJI);
      this.logger.debug(`已为失败消息 ${this.messageId} 添加 ${FAILURE_EMOJI} 表情`);
    } catch (error) {
      this.logger.debug(`添加 ${FAILURE_EMOJI} 表情失败（${this.messageId}）：${errorMessage(error)}`);
    }
  }

  /**
   * Settle the indicator. Safe to call multiple times: the first outcome wins and
   * later callers await the same cleanup. Waits for an in-flight Typing add before
   * removing, so fast commands never leak a reaction.
   */
  finish(outcome: BusyReactionOutcome): Promise<void> {
    if (this.settlePromise) return this.settlePromise;
    this.settledOutcome = outcome;
    this.settlePromise = (async () => {
      await this.startPromise;
      await this.removeTyping();
      if (outcome === "error") await this.addFailureMarker();
      this.logger.debug(`消息 ${this.messageId} 的忙碌表情已结算：${outcome}`);
    })().catch((error) => {
      this.logger.debug(`结算消息 ${this.messageId} 的忙碌表情失败：${errorMessage(error)}`);
    });
    return this.settlePromise;
  }
}
