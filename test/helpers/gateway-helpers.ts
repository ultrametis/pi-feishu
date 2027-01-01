import type { Card } from "../../src/feishu/cards.js";
import type { IncomingMessage } from "../../src/feishu/transport.js";
import { allButtonValues, cardPlain, cardTitle } from "./fake-transport.js";
import { waitFor, type TestWorld } from "./world.js";

/** Latest state of the most recently sent card (creates are patched in place, so follow its message id). */
export function lastCard(world: TestWorld): Card {
  const record = world.transport.cards.at(-1);
  if (!record) throw new Error("no card has been sent yet");
  return world.transport.latestCards.get(record.messageId) ?? record.card;
}

export function plain(card: Card | undefined): string {
  return cardPlain(card);
}

export async function send(world: TestWorld, content: string, options: Partial<IncomingMessage> = {}): Promise<void> {
  world.transport.emitMessage({ ...options, content });
  await world.gateway.idle();
}

export async function click(world: TestWorld, value: unknown, options: { messageId: string; chatId?: string; openId?: string }): Promise<void> {
  world.transport.emitCardAction(value, options);
  await world.gateway.idle();
}

export function buttons(card: Card | undefined): Array<Record<string, unknown>> {
  return card ? allButtonValues(card) : [];
}

export function findButton(card: Card | undefined, match: (value: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
  return buttons(card).find(match);
}

export function title(card: Card | undefined): string {
  return card ? cardTitle(card) : "";
}

export async function waitForTitle(world: TestWorld, messageId: string, expected: string, timeoutMs = 3000): Promise<Card> {
  await waitFor(() => cardTitle(world.transport.latestCards.get(messageId) ?? {} as Card) === expected, timeoutMs, `card ${messageId} title ${expected}`);
  return world.transport.latestCards.get(messageId)!;
}

export async function waitForCardText(world: TestWorld, messageId: string, fragment: string, timeoutMs = 3000): Promise<Card> {
  await waitFor(() => JSON.stringify(world.transport.latestCards.get(messageId) ?? {}).includes(fragment), timeoutMs, `card ${messageId} text ${fragment}`);
  return world.transport.latestCards.get(messageId)!;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
