import * as lark from "@larksuiteoapi/node-sdk";
import type { BotAddedEvent, CardActionEvent, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import type { FeishuDomain } from "../config.js";
import { errorMessage } from "../util/text.js";
import { MAX_IMAGE_BYTES } from "./transport.js";
import type { Card } from "./cards.js";
import type {
  FeishuTransport,
  IncomingBotAdded,
  IncomingCardAction,
  IncomingMessage,
  OutboundImage,
  SendResult,
} from "./transport.js";

export function detectImageMime(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "image/png";
}

function mapMessage(message: NormalizedMessage): IncomingMessage {
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    chatType: message.chatType === "group" ? "group" : "p2p",
    senderId: message.senderId,
    content: message.content ?? "",
    resources: Array.isArray(message.resources)
      ? message.resources.map((resource) => ({
          type: resource.type,
          fileKey: resource.fileKey,
          fileName: resource.fileName,
        }))
      : [],
    mentionedBot: message.mentionedBot,
    createTime: message.createTime,
  };
}

function mapCardAction(event: CardActionEvent): IncomingCardAction {
  return {
    messageId: event.messageId,
    chatId: event.chatId,
    operator: {
      openId: event.operator.openId,
      name: event.operator.name,
    },
    action: {
      value: event.action.value,
      tag: event.action.tag,
    },
  };
}

/**
 * Real Feishu/Lark transport built on the official SDK's high-level LarkChannel
 * (WebSocket long connection, message normalization, dedup, card send/patch).
 */
export class LarkTransport implements FeishuTransport {
  private readonly channel: lark.LarkChannel;
  private handlers: {
    message?: (message: IncomingMessage) => void;
    cardAction?: (event: IncomingCardAction) => void;
    botAdded?: (event: IncomingBotAdded) => void;
    error?: (error: Error) => void;
  } = {};
  botName?: string;

  constructor(options: { appId: string; appSecret: string; domain: FeishuDomain }) {
    this.channel = lark.createLarkChannel({
      appId: options.appId,
      appSecret: options.appSecret,
      domain: options.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.warn,
      source: "pi-feishu",
      policy: {
        dmMode: "open",
        // Groups require an explicit @bot; mention-all is never answered implicitly.
        requireMention: true,
        respondToMentionAll: false,
      },
      safety: {
        // We keep ordering ourselves and must not batch a /stop together with a prompt.
        chatQueue: { enabled: false },
        batch: { text: { delayMs: 0, longDelayMs: 0, maxMessages: 1 } },
        // Channel's SeenCache caches card clicks for 12h keyed by the first 128 chars of the button value.
        // That silently drops legitimate repeat clicks (e.g. going back and forth in the menu, or two
        // long directory paths with a shared prefix), so disable its dedup and dedupe messages in the gateway instead.
        dedup: { ttl: 0, maxEntries: 1000, sweepIntervalMs: 60_000 },
      },
      outbound: {
        textChunkLimit: 3500,
        streamThrottleMs: 250,
        ssrfGuard: true,
      },
    });

    this.channel.on("message", (message) => {
      try {
        this.handlers.message?.(mapMessage(message));
      } catch (error) {
        this.emitError(error);
      }
    });
    this.channel.on("cardAction", (event) => {
      try {
        this.handlers.cardAction?.(mapCardAction(event));
      } catch (error) {
        this.emitError(error);
      }
    });
    this.channel.on("botAdded", (event: BotAddedEvent) => {
      try {
        this.handlers.botAdded?.({ chatId: event.chatId, operatorOpenId: event.operator.openId });
      } catch (error) {
        this.emitError(error);
      }
    });
    this.channel.on("error", (error) => this.emitError(error));
    this.channel.on("reject", (event) => {
      // Policy rejections (no @mention, sender not allowed, ...) are expected noise in groups.
      void event;
    });
  }

  async connect(): Promise<void> {
    await this.channel.connect();
    this.botName = this.channel.botIdentity?.name;
  }

  async disconnect(): Promise<void> {
    // If connect() failed midway, LarkChannel.connected is still false and its disconnect() is a no-op;
    // close the underlying WSClient explicitly so reconnect timers cannot keep the process alive.
    try {
      this.channel.rawWsClient?.close({});
    } catch {
      // ignore
    }
    await this.channel.disconnect();
  }

  private emitError(error: unknown): void {
    const err = error instanceof Error ? error : new Error(errorMessage(error));
    this.handlers.error?.(err);
  }

  async sendCard(chatId: string, card: Card, replyTo?: string): Promise<SendResult> {
    const result = await this.channel.send(chatId, { card }, replyTo ? { replyTo } : undefined);
    if (!result?.messageId) throw new Error("飞书发送卡片未返回 message_id");
    return { messageId: result.messageId };
  }

  async updateCard(messageId: string, card: Card): Promise<void> {
    await this.channel.updateCard(messageId, card);
  }

  async sendMarkdown(chatId: string, markdown: string, replyTo?: string): Promise<SendResult> {
    const result = await this.channel.send(chatId, { markdown }, replyTo ? { replyTo } : undefined);
    if (!result?.messageId) throw new Error("飞书发送消息未返回 message_id");
    return { messageId: result.messageId };
  }

  async sendImage(chatId: string, image: OutboundImage, replyTo?: string): Promise<SendResult> {
    const result = await this.channel.send(chatId, { image: { source: image.data } }, replyTo ? { replyTo } : undefined);
    if (!result?.messageId) throw new Error("飞书发送图片未返回 message_id");
    return { messageId: result.messageId };
  }

  async downloadImage(fileKey: string, messageId: string): Promise<{ data: Buffer; mimeType: string }> {
    const resource = await this.channel.rawClient.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type: "image" },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of resource.getReadableStream()) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_IMAGE_BYTES) throw new Error("图片超过 8 MB");
      chunks.push(bytes);
    }
    if (!size) throw new Error("图片内容为空");
    const data = Buffer.concat(chunks, size);
    return { data, mimeType: detectImageMime(data) };
  }

  async addReaction(messageId: string, emojiType: string): Promise<string> {
    return this.channel.addReaction(messageId, emojiType);
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.channel.removeReaction(messageId, reactionId);
  }

  async removeReactionByEmoji(messageId: string, emojiType: string): Promise<boolean> {
    return this.channel.removeReactionByEmoji(messageId, emojiType);
  }

  onMessage(handler: (message: IncomingMessage) => void): void {
    this.handlers.message = handler;
  }

  onCardAction(handler: (event: IncomingCardAction) => void): void {
    this.handlers.cardAction = handler;
  }

  onBotAdded(handler: (event: IncomingBotAdded) => void): void {
    this.handlers.botAdded = handler;
  }

  onError(handler: (error: Error) => void): void {
    this.handlers.error = handler;
  }
}
