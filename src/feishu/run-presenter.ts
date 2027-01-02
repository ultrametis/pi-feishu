import type { RunSnapshot } from "../pi/run-state.js";
import { initialSnapshot } from "../pi/run-state.js";
import { errorMessage } from "../util/text.js";
import type { Logger } from "../util/logger.js";
import type { Card } from "./cards.js";
import { RUN_CARD_ANSWER_LIMIT, buildRunCard, splitAnswerForCard } from "./run-card.js";
import { StreamingCard } from "./stream.js";
import type { FeishuTransport } from "./transport.js";

export interface RunCardContext {
  sessionName: string;
  cwd: string;
  modelLabel: string;
}

export interface RunCardPresenterOptions {
  transport: FeishuTransport;
  chatId: string;
  replyTo?: string;
  logger: Logger;
  minIntervalMs: number;
  showThinking: boolean;
  getContext: () => RunCardContext;
  now?: () => number;
  answerLimit?: number;
}

/**
 * Renders a single Pi run as one evolving Feishu card, then delivers any
 * overflow answer text as follow-up messages once the run settles.
 */
export class RunCardPresenter {
  private readonly stream: StreamingCard;
  private readonly now: () => number;
  private readonly answerLimit: number;
  private latest: RunSnapshot | null = null;
  private finished = false;
  private settledSnapshot: RunSnapshot | null = null;
  private readonly settledHooks: Array<(snapshot: RunSnapshot) => void | Promise<void>> = [];

  constructor(private readonly options: RunCardPresenterOptions) {
    this.now = options.now ?? Date.now;
    this.answerLimit = options.answerLimit ?? RUN_CARD_ANSWER_LIMIT;
    this.stream = new StreamingCard({
      minIntervalMs: options.minIntervalMs,
      logger: options.logger,
      now: this.now,
      sink: {
        send: (card) => this.sendInitial(card),
        update: (messageId, card) => options.transport.updateCard(messageId, card),
      },
    });
  }

  get messageId(): string | null {
    return this.stream.id;
  }

  async start(sessionId: string): Promise<void> {
    const initial = initialSnapshot(sessionId, this.now());
    this.latest = initial;
    await this.stream.start(this.render(initial, false));
  }

  update(snapshot: RunSnapshot): void {
    if (this.finished) return;
    this.latest = snapshot;
    this.stream.update(this.render(snapshot, false));
  }

  /**
   * Register cleanup that runs only after the final card (and any overflow messages)
   * has been delivered. If the run is already finished, the hook fires immediately.
   * Follow-up messages use this to keep their Typing reaction until the run settles.
   */
  onSettled(hook: (snapshot: RunSnapshot) => void | Promise<void>): void {
    if (this.settledSnapshot) {
      void this.invokeHook(hook, this.settledSnapshot);
      return;
    }
    this.settledHooks.push(hook);
  }

  private async invokeHook(hook: (snapshot: RunSnapshot) => void | Promise<void>, snapshot: RunSnapshot): Promise<void> {
    try {
      await hook(snapshot);
    } catch (error) {
      this.options.logger.warn(`运行完成回调失败：${errorMessage(error)}`);
    }
  }

  async finish(snapshot: RunSnapshot): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.latest = snapshot;
    const split = splitAnswerForCard(snapshot.answer ?? "", this.answerLimit);
    await this.stream.finish(this.render(snapshot, true));
    if (split.truncated && split.tail) {
      try {
        await this.options.transport.sendMarkdown(this.options.chatId, split.tail);
      } catch (firstError) {
        this.options.logger.warn(`发送长回复续篇失败，准备重试：${errorMessage(firstError)}`);
        try {
          await new Promise((resolve) => setTimeout(resolve, 400));
          await this.options.transport.sendMarkdown(this.options.chatId, split.tail);
        } catch (secondError) {
          this.options.logger.error(`发送长回复续篇失败：${errorMessage(secondError)}。仍有 ${split.tail.length} 字未送达。`);
        }
      }
    }
    await this.sendImages(snapshot);
    this.settledSnapshot = snapshot;
    const hooks = this.settledHooks.splice(0);
    for (const hook of hooks) await this.invokeHook(hook, snapshot);
  }

  /** Deliver image blocks emitted by Pi (tool results / custom messages) as Feishu image messages. */
  private async sendImages(snapshot: RunSnapshot): Promise<void> {
    const images = snapshot.images ?? [];
    const sendImage = this.options.transport.sendImage;
    if (images.length === 0 || !sendImage) return;
    let failed = 0;
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index]!;
      try {
        const data = Buffer.from(image.data, "base64");
        if (data.length === 0) continue;
        await sendImage.call(this.options.transport, this.options.chatId, { data, mimeType: image.mimeType }, index === 0 ? this.options.replyTo : undefined);
      } catch (error) {
        failed += 1;
        this.options.logger.warn(`发送图片到飞书失败：${errorMessage(error)}`);
      }
    }
    if (failed > 0) {
      try {
        await this.options.transport.sendMarkdown(this.options.chatId, `⚠️ 有 ${failed} 张图片未能发送到飞书，请查看网关日志。`);
      } catch (error) {
        this.options.logger.warn(`发送图片失败提示失败：${errorMessage(error)}`);
      }
    }
  }

  async fail(error: unknown): Promise<void> {
    if (this.finished) return;
    const snapshot = this.latest ?? initialSnapshot("unknown", this.now());
    snapshot.error = errorMessage(error) || "Pi 运行失败";
    snapshot.aborted = false;
    snapshot.phase = "error";
    snapshot.statusText = "出错";
    snapshot.endedAt = this.now();
    snapshot.updatedAt = snapshot.endedAt;
    await this.finish(snapshot);
  }

  private render(snapshot: RunSnapshot, final: boolean): Card {
    const split = splitAnswerForCard(snapshot.answer ?? "", this.answerLimit);
    let view = snapshot;
    if (split.truncated) {
      const notice = final
        ? "…（内容较长，剩余内容已在下方消息中继续发送）"
        : `…（还有 ${split.tail.length} 字，完成后继续发送）`;
      view = { ...snapshot, answer: `${split.head}\n\n> ${notice}` };
    }
    return buildRunCard(view, {
      ...this.options.getContext(),
      showThinking: this.options.showThinking,
      now: this.now(),
      answerTruncated: split.truncated,
    });
  }

  private async sendInitial(card: Card): Promise<string> {
    const { transport, chatId, replyTo, logger } = this.options;
    if (replyTo) {
      try {
        return (await transport.sendCard(chatId, card, replyTo)).messageId;
      } catch (error) {
        logger.warn(`回复消息失败，改为直接发送到会话：${errorMessage(error)}`);
      }
    }
    return (await transport.sendCard(chatId, card)).messageId;
  }
}
