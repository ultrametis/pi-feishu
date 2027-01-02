import type { RunSnapshot } from "../pi/run-state.js";
import { initialSnapshot } from "../pi/run-state.js";
import { errorMessage } from "../util/text.js";
import type { Logger } from "../util/logger.js";
import type { Card } from "./cards.js";
import { RUN_CARD_ANSWER_LIMIT, buildRunCard, finalRunPages, type RunPageRenderer } from "./run-card.js";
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
  onPages?: (messageId: string, render: RunPageRenderer) => void;
}

/** Render live progress and the final result on the same message. */
export class RunCardPresenter {
  private readonly stream: StreamingCard;
  private readonly now: () => number;
  private readonly answerLimit: number;
  private latest: RunSnapshot | null = null;
  private finished = false;
  private stopping = false;

  get isStopping(): boolean {
    return this.stopping;
  }

  setStopping(value: boolean): void {
    this.stopping = value;
    if (this.latest) this.update(this.latest);
  }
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
    await this.stream.start(this.render(initial));
  }

  update(snapshot: RunSnapshot): void {
    if (this.finished) return;
    this.latest = snapshot;
    this.stream.update(this.render(snapshot));
  }

  /**
   * Register cleanup that runs only after the final card and output images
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
    const final = finalRunPages(snapshot, {
      ...this.options.getContext(), showThinking: this.options.showThinking, now: this.now(),
    }, this.answerLimit);
    if (this.messageId && final.render) this.options.onPages?.(this.messageId, final.render);
    await this.stream.finish(final.card);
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

  private render(snapshot: RunSnapshot): Card {
    const latest = snapshot.latestAnswer || snapshot.answer;
    const limit = Math.min(1000, this.answerLimit);
    const answer = latest.length > limit ? "…" + latest.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "") : latest;
    return buildRunCard({ ...snapshot, answer }, {
      ...this.options.getContext(),
      showThinking: this.options.showThinking,
      now: this.now(),
      stopping: this.stopping,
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
