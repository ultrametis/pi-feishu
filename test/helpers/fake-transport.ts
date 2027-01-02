import type { Card } from "../../src/feishu/cards.js";
import type {
  FeishuTransport,
  IncomingBotAdded,
  IncomingCardAction,
  IncomingMessage,
  OutboundImage,
  SendResult,
} from "../../src/feishu/transport.js";

export interface RecordedCard {
  messageId: string;
  chatId: string;
  card: Card;
  replyTo?: string;
}

export interface RecordedUpdate {
  messageId: string;
  card: Card;
}

export interface RecordedMarkdown {
  chatId: string;
  markdown: string;
  replyTo?: string;
}

export interface RecordedImage {
  chatId: string;
  data: Buffer;
  mimeType?: string;
  replyTo?: string;
}

export interface RecordedReactionEvent {
  type: "add" | "remove" | "remove_by_emoji";
  messageId: string;
  emojiType: string;
  reactionId?: string;
}

export interface FakeTransportOptions {
  botName?: string;
  failCardSends?: number;
  onSendCard?: (card: Card) => void;
}

/** In-memory Feishu transport used to exercise the full gateway without network. */
export class FakeTransport implements FeishuTransport {
  botName: string;
  connected = false;
  cards: RecordedCard[] = [];
  updates: RecordedUpdate[] = [];
  markdowns: RecordedMarkdown[] = [];
  latestCards = new Map<string, Card>();
  images = new Map<string, Buffer>();
  outboundImages: RecordedImage[] = [];
  reactions = new Map<string, { reactionId: string; messageId: string; emojiType: string }>();
  reactionEvents: RecordedReactionEvent[] = [];
  timeline: Array<Record<string, unknown>> = [];
  failCardSends: number;
  failAddReactions = 0;
  failImageSends = 0;
  /** Optional gate to simulate a slow addReaction API call. */
  reactionGate?: Promise<void>;
  onSendCard?: (card: Card) => void;
  private messageHandler?: (message: IncomingMessage) => void;
  private actionHandler?: (event: IncomingCardAction) => void;
  private botAddedHandler?: (event: IncomingBotAdded) => void;
  private errorHandler?: (error: Error) => void;
  private seq = 0;

  constructor(options: FakeTransportOptions = {}) {
    this.botName = options.botName ?? "Fake Pi Bot";
    this.failCardSends = options.failCardSends ?? 0;
    this.onSendCard = options.onSendCard;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async sendCard(chatId: string, card: Card, replyTo?: string): Promise<SendResult> {
    if (this.failCardSends > 0) {
      this.failCardSends -= 1;
      throw new Error("模拟发送卡片失败");
    }
    const messageId = `om_card_${++this.seq}`;
    const record: RecordedCard = { messageId, chatId, card, ...(replyTo ? { replyTo } : {}) };
    this.cards.push(record);
    this.latestCards.set(messageId, card);
    this.timeline.push({ kind: "send_card", messageId, chatId, replyTo });
    this.onSendCard?.(card);
    return { messageId };
  }

  async updateCard(messageId: string, card: Card): Promise<void> {
    this.updates.push({ messageId, card });
    this.latestCards.set(messageId, card);
    this.timeline.push({ kind: "update_card", messageId, title: cardTitle(card) });
  }

  async sendMarkdown(chatId: string, markdown: string, replyTo?: string): Promise<SendResult> {
    const messageId = `om_md_${++this.seq}`;
    this.markdowns.push({ chatId, markdown, ...(replyTo ? { replyTo } : {}) });
    this.timeline.push({ kind: "send_markdown", messageId, chatId, replyTo });
    return { messageId };
  }

  async sendImage(chatId: string, image: OutboundImage, replyTo?: string): Promise<SendResult> {
    if (this.failImageSends > 0) {
      this.failImageSends -= 1;
      throw new Error("模拟发送图片失败");
    }
    const messageId = `om_img_${++this.seq}`;
    this.outboundImages.push({
      chatId,
      data: image.data,
      ...(image.mimeType ? { mimeType: image.mimeType } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
    this.timeline.push({ kind: "send_image", messageId, chatId, replyTo, bytes: image.data.length });
    return { messageId };
  }

  async addReaction(messageId: string, emojiType: string): Promise<string> {
    if (this.failAddReactions > 0) {
      this.failAddReactions -= 1;
      throw new Error("模拟添加表情失败");
    }
    if (this.reactionGate) await this.reactionGate;
    const reactionId = `rx_${++this.seq}`;
    this.reactions.set(reactionId, { reactionId, messageId, emojiType });
    this.reactionEvents.push({ type: "add", messageId, emojiType, reactionId });
    this.timeline.push({ kind: "add_reaction", messageId, emojiType, reactionId });
    return reactionId;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    const existing = this.reactions.get(reactionId);
    if (!existing || existing.messageId !== messageId) throw new Error(`reaction not found: ${reactionId}`);
    this.reactions.delete(reactionId);
    this.reactionEvents.push({ type: "remove", messageId, emojiType: existing.emojiType, reactionId });
    this.timeline.push({ kind: "remove_reaction", messageId, emojiType: existing.emojiType, reactionId });
  }

  async removeReactionByEmoji(messageId: string, emojiType: string): Promise<boolean> {
    const entry = [...this.reactions.values()].find((item) => item.messageId === messageId && item.emojiType === emojiType);
    if (!entry) return false;
    this.reactions.delete(entry.reactionId);
    this.reactionEvents.push({ type: "remove_by_emoji", messageId, emojiType, reactionId: entry.reactionId });
    this.timeline.push({ kind: "remove_reaction", messageId, emojiType, reactionId: entry.reactionId });
    return true;
  }

  activeEmojis(messageId: string): string[] {
    return [...this.reactions.values()].filter((item) => item.messageId === messageId).map((item) => item.emojiType);
  }

  async downloadImage(fileKey: string): Promise<{ data: Buffer; mimeType: string }> {
    const data = this.images.get(fileKey);
    if (!data) throw new Error(`unknown image ${fileKey}`);
    return { data, mimeType: "image/png" };
  }

  onMessage(handler: (message: IncomingMessage) => void): void {
    this.messageHandler = handler;
  }

  onCardAction(handler: (event: IncomingCardAction) => void): void {
    this.actionHandler = handler;
  }

  onBotAdded(handler: (event: IncomingBotAdded) => void): void {
    this.botAddedHandler = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }

  emitMessage(partial: Partial<IncomingMessage> & { content: string }): IncomingMessage {
    const message: IncomingMessage = {
      messageId: partial.messageId ?? `om_user_${++this.seq}`,
      chatId: partial.chatId ?? "oc_chat_1",
      chatType: partial.chatType ?? "p2p",
      senderId: partial.senderId ?? "ou_user_1",
      content: partial.content,
      resources: partial.resources ?? [],
      mentionedBot: partial.mentionedBot ?? true,
      ...(partial.createTime !== undefined ? { createTime: partial.createTime } : {}),
    };
    this.messageHandler?.(message);
    return message;
  }

  emitCardAction(value: unknown, options: { chatId?: string; messageId?: string; openId?: string } = {}): void {
    this.actionHandler?.({
      chatId: options.chatId ?? "oc_chat_1",
      messageId: options.messageId ?? this.lastMenuCardId(),
      operator: { openId: options.openId ?? "ou_user_1", name: "Tester" },
      action: { value, tag: "button" },
    });
  }

  emitBotAdded(chatId = "oc_group_1", operatorOpenId = "ou_user_1"): void {
    this.botAddedHandler?.({ chatId, operatorOpenId });
  }

  emitError(error: Error): void {
    this.errorHandler?.(error);
  }

  lastMenuCardId(): string {
    for (let index = this.cards.length - 1; index >= 0; index -= 1) {
      const record = this.cards[index]!;
      if (cardTitle(record.card).includes("Pi 编程助手") || cardTitle(record.card).includes("会话管理")) return record.messageId;
    }
    return this.cards[this.cards.length - 1]?.messageId ?? "om_missing";
  }

  lastCardFor(chatId = "oc_chat_1"): Card | undefined {
    for (let index = this.cards.length - 1; index >= 0; index -= 1) {
      const record = this.cards[index]!;
      if (record.chatId === chatId) return this.latestCards.get(record.messageId) ?? record.card;
    }
    return undefined;
  }

  lastSentCard(chatId = "oc_chat_1"): Card | undefined {
    for (let index = this.cards.length - 1; index >= 0; index -= 1) {
      const record = this.cards[index]!;
      if (record.chatId === chatId) return record.card;
    }
    return undefined;
  }

  cardsWithTitle(fragment: string): Card[] {
    const result: Card[] = [];
    for (const card of this.latestCards.values()) {
      if (cardTitle(card).includes(fragment)) result.push(card);
    }
    return result;
  }
}

export function cardTitle(card: Card): string {
  const header = card.header as { title?: { content?: string } } | undefined;
  return header?.title?.content ?? "";
}

export function cardText(card: Card): string {
  return JSON.stringify(card);
}

/** Extract human-readable text fields (unescaped) from a card for substring assertions. */
export function cardPlain(card: Card | undefined): string {
  if (!card) return "";
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.content === "string") parts.push(record.content);
    for (const entry of Object.values(record)) {
      if (entry && typeof entry === "object") walk(entry);
    }
  };
  walk(card);
  return parts.join("\n");
}

export function allButtonValues(card: Card): Array<Record<string, unknown>> {
  const values: Array<Record<string, unknown>> = [];
  const elements = (card.elements as Array<Record<string, unknown>> | undefined) ?? [];
  for (const element of elements) {
    if (element.tag !== "action") continue;
    const buttons = (element.actions as Array<Record<string, unknown>> | undefined) ?? [];
    for (const button of buttons) {
      if (button.value && typeof button.value === "object") values.push(button.value as Record<string, unknown>);
    }
  }
  return values;
}
