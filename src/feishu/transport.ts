import type { Card } from "./cards.js";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface IncomingResource {
  type: string;
  fileKey: string;
  fileName?: string;
}

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  content: string;
  resources: IncomingResource[];
  mentionedBot?: boolean;
  createTime?: number;
}

export interface IncomingCardAction {
  messageId: string;
  chatId: string;
  operator: {
    openId: string;
    name?: string;
  };
  action: {
    value: unknown;
    tag?: string;
  };
}

export interface IncomingBotAdded {
  chatId: string;
  operatorOpenId?: string;
}

export interface SendResult {
  messageId: string;
}

export interface OutboundImage {
  data: Buffer;
  mimeType?: string;
}

/** Transport abstraction over Feishu so the gateway can be tested without network access. */
export interface FeishuTransport {
  readonly botName?: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendCard(chatId: string, card: Card, replyTo?: string): Promise<SendResult>;
  updateCard(messageId: string, card: Card): Promise<void>;
  sendMarkdown(chatId: string, markdown: string, replyTo?: string): Promise<SendResult>;
  /** Upload and send an image (Pi tool results / custom messages may carry image blocks). */
  sendImage?(chatId: string, image: OutboundImage, replyTo?: string): Promise<SendResult>;
  downloadImage?(fileKey: string, messageId: string): Promise<{ data: Buffer; mimeType: string }>;
  /** Add an emoji reaction to a message (e.g. Typing while working); returns Feishu's reaction_id. */
  addReaction?(messageId: string, emojiType: string): Promise<string>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  /** Fallback used when the reaction id was not captured (returns whether a matching bot reaction was removed). */
  removeReactionByEmoji?(messageId: string, emojiType: string): Promise<boolean>;
  onMessage(handler: (message: IncomingMessage) => void): void;
  onCardAction(handler: (event: IncomingCardAction) => void): void;
  onBotAdded(handler: (event: IncomingBotAdded) => void): void;
  onError(handler: (error: Error) => void): void;
}
