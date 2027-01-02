import type { Logger } from "../util/logger.js";
import type { Card } from "./cards.js";

export interface StreamingCardSink {
  send(card: Card): Promise<string>;
  update(messageId: string, card: Card): Promise<void>;
}

export interface StreamingCardOptions {
  sink: StreamingCardSink;
  minIntervalMs: number;
  logger: Logger;
  retryDelayMs?: number;
  now?: () => number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function updateWithRetry(messageId: string, card: Card, options: StreamingCardOptions): Promise<void> {
  try {
    await options.sink.update(messageId, card);
  } catch (firstError) {
    await sleep(options.retryDelayMs ?? 350);
    try {
      await options.sink.update(messageId, card);
    } catch (secondError) {
      options.logger.warn(
        `更新流式卡片失败（${messageId}）：${secondError instanceof Error ? secondError.message : String(secondError)}（首次：${firstError instanceof Error ? firstError.message : String(firstError)}）`,
      );
      throw secondError;
    }
  }
}

/**
 * Throttled, trailing-edge card updater. One in-flight patch at a time; all
 * intermediate states collapse into the latest card until `finish()` flushes
 * the authoritative final state.
 */
export class StreamingCard {
  private readonly sink: StreamingCardSink;
  private readonly minIntervalMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly options: StreamingCardOptions;
  private messageId: string | null = null;
  private latest: Card | null = null;
  private dirty = false;
  private flushing = false;
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private lastSentAt = 0;
  private finished = false;
  private startPromise: Promise<string> | null = null;
  private updateCount = 0;
  private lastQueuedSerialized: string | null = null;

  constructor(options: StreamingCardOptions) {
    this.options = options;
    this.sink = options.sink;
    this.minIntervalMs = Math.max(0, options.minIntervalMs);
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  get id(): string | null {
    return this.messageId;
  }

  async start(initialCard: Card): Promise<string> {
    this.latest = initialCard;
    this.lastQueuedSerialized = this.serialize(initialCard);
    this.startPromise = this.sink.send(initialCard);
    try {
      this.messageId = await this.startPromise;
    } catch (error) {
      this.startPromise = null;
      throw error;
    }
    this.lastSentAt = this.now();
    return this.messageId;
  }

  /** Serialize for change detection; falls back to null when the card is not JSON-serializable. */
  private serialize(card: Card): string | null {
    try {
      return JSON.stringify(card);
    } catch {
      return null;
    }
  }

  /** Queue a new card state. Safe to call rapidly; updates are throttled and identical cards are skipped. */
  update(card: Card): void {
    if (this.finished) return;
    const serialized = this.serialize(card);
    // Thinking deltas or timestamp-only changes can leave the rendered card unchanged; don't spend patch quota on them.
    if (serialized !== null && serialized === this.lastQueuedSerialized) return;
    this.lastQueuedSerialized = serialized;
    this.latest = card;
    this.dirty = true;
    if (!this.messageId || this.timer) return;
    const elapsed = this.now() - this.lastSentAt;
    const delay = Math.max(0, this.minIntervalMs - elapsed);
    this.schedule(delay);
  }

  /** Flush the final card, waiting for any in-flight update to settle first. */
  async finish(finalCard: Card): Promise<void> {
    if (this.finished) {
      await this.chain.catch(() => undefined);
      return;
    }
    this.finished = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.messageId && this.startPromise) {
      try {
        this.messageId = await this.startPromise;
      } catch {
        this.messageId = null;
      }
    }
    await this.chain.catch(() => undefined);
    if (!this.messageId) return;
    try {
      await updateWithRetry(this.messageId, finalCard, this.options);
      this.updateCount += 1;
      this.logger.debug(`[stream] 卡片 ${this.messageId} 已定稿（第 ${this.updateCount} 次更新）`);
    } catch {
      // Already logged; streaming failures must never crash the gateway.
    }
  }

  private schedule(delay: number): void {
    if (this.finished || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, delay);
    this.timer.unref?.();
  }

  private pump(): void {
    if (this.finished || this.flushing || !this.dirty || !this.messageId || !this.latest) return;
    const card = this.latest;
    const messageId = this.messageId;
    this.dirty = false;
    this.flushing = true;
    this.chain = this.chain.then(async () => {
      try {
        await updateWithRetry(messageId, card, this.options);
        this.updateCount += 1;
        this.logger.debug(`[stream] 卡片 ${messageId} 增量更新完成（第 ${this.updateCount} 次）`);
      } catch {
        // Logged in updateWithRetry; forget the queued fingerprint so a later identical state (or finish) retries.
        this.lastQueuedSerialized = null;
        this.dirty = true;
      } finally {
        this.flushing = false;
        this.lastSentAt = this.now();
        if (this.dirty && !this.finished) {
          const delay = Math.max(0, this.minIntervalMs - (this.now() - this.lastSentAt));
          this.schedule(delay);
        }
      }
    });
  }
}
