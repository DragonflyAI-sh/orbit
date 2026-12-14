import { A2UI_CANCEL, A2UI_CONFIRM, type A2uiMessage } from "./a2ui.ts";
import { blocksOf } from "./a2ui-catalog.ts";
import { cardText } from "./discord-a2ui.ts";
import type { Card, CardKind } from "./threads.ts";

// Cards in a chat channel (Discord, docs/discord.md "Confirmations"). The channel shows the same card the page shows, from the same
// A2UI description (src/a2ui.ts), and its two buttons end in the same confirmation code (src/server.ts decideProposal).
//
// Two rules decide whether a card gets buttons in a channel at all; a card that fails either keeps its "waiting on the web page" line:
// - the kind: host, server and workspace operations are confirmed on the web page only. A channel account is a different identity
//   check from the page's, and those are the actions that can take the host down.
// - the whole card must be shown: the owner never confirms from a channel something he could not read there in full.

// Kinds a channel may confirm. Everything else stays on the web page, whatever a channel sends.
export const CHANNEL_CONFIRMABLE: ReadonlySet<CardKind> = new Set<CardKind>(["job_launch", "job_steer", "vault_edit", "email_labels", "email_mark_read", "email_send"]);
// The longest single field a channel card may carry whole, and the longest card text (Discord allows 2,000 characters a message).
export const CHANNEL_FIELD_MAX = 1200;
export const CHANNEL_TEXT_MAX = 1900;

export type ChannelButton = { label: string; style: "primary" | "secondary"; verb: "confirm" | "cancel" };
// A card as a channel shows it: Markdown text (headings, bold and backslash escapes only) and, while it waits, its two buttons.
// `expiresAt`: when a waiting card stops waiting, so the channel can bring its message up to date then.
export type ChannelCard = { id: string; kind: CardKind; text: string; buttons: ChannelButton[]; expiresAt?: string };
// What pressing a button did, in words for the channel, with the card's new text (no buttons: a card is answered once). `outcome`
// picks the mark the channel shows: "sent" only when the provider's acceptance was recorded (an email: Gmail accepted it, which is
// not proof of delivery), "already" for a card answered before, "expired", "failed" (nothing was done) or "unknown" (it may have run).
export type ChannelOutcome = "done" | "sent" | "cancelled" | "already" | "expired" | "failed" | "unknown";
// `open`: after this press the card is still waiting on the server and can be answered here (the press changed nothing: a refusal or
// a failure before the card was claimed). The channel then keeps the buttons and does not treat the card as answered.
export type ChannelDecision = { ok: boolean; text: string; outcome?: ChannelOutcome; card?: ChannelCard; open?: boolean };
// What the server has on record for a card, read without deciding anything (no claim, no action), so a channel can answer a press on a
// card that is not waiting any more within Discord's 3 seconds and without touching the card: `open` while it can be answered here;
// otherwise `settled` (answered on any surface, or expired: `outcome` and `text` say the stored result, `card` is its terminal text) or
// not answerable here at all (not this conversation's card, or a kind confirmed on the web page only).
export type ChannelStatus = { open: true } | { open: false; settled: boolean; outcome?: ChannelOutcome; text: string; card?: ChannelCard };
// A button of a result surface pressed in a channel (docs/a2ui.md "Result actions"): the event's name and the context the surface
// gave it. The channel has checked that its owner pressed it; the server checks policy and pins the ids to the stored result, as
// for the page's own buttons. `surface`: what to show the owner privately (an opened message). `cards`: confirmation cards the
// action left waiting, for the channel to post with their buttons. Nothing here ever sends mail.
export type ChannelActResult = { ok: boolean; text: string; surface?: A2uiMessage; cards?: ChannelCard[] };
export type ChannelAct = (name: string, context: Record<string, unknown>) => Promise<ChannelActResult>;
export type ChannelDecide = ((cardId: string, verb: "confirm" | "cancel") => Promise<ChannelDecision>) & { status?: (cardId: string) => ChannelStatus };

// Whether every part of the card fits a channel message whole (src/a2ui.ts never cuts a card; a channel has less room than the page).
function shownWhole(c: Card): boolean {
  const parts = [c.summary ?? "", c.brief ?? "", c.text ?? "", ...Object.values(c.display ?? {}).map((v) => (typeof v === "string" ? v : "")), ...(c.warnings ?? [])];
  return parts.every((p) => p.length <= CHANNEL_FIELD_MAX) && (c.summary ?? "").length <= 300 && Object.keys(c.display ?? {}).length <= 24 && (c.warnings ?? []).length <= 8;
}

// A card's A2UI surface as channel text and buttons, in the surface's own order, through the shared block list (src/a2ui-catalog.ts
// blocksOf) and the channel renderer (src/discord-a2ui.ts). Buttons are collected, never written as text.
export function channelCard(c: Card, surface: A2uiMessage): ChannelCard {
  const drawn = blocksOf(surface);
  const text = cardText(drawn.blocks);
  const buttons: ChannelButton[] = [];
  for (const b of drawn.buttons) {
    const verb = b.event.name === A2UI_CONFIRM ? "confirm" : b.event.name === A2UI_CANCEL ? "cancel" : undefined;
    const label = b.label.slice(0, 80);
    if (verb && label && !buttons.some((x) => x.verb === verb)) buttons.push({ label, style: b.variant, verb });
  }
  const waiting = c.state === "open";
  const here = waiting && CHANNEL_CONFIRMABLE.has(c.kind) && shownWhole(c) && text.length <= CHANNEL_TEXT_MAX && buttons.length === 2;
  return { id: c.id, kind: c.kind, text: text.slice(0, CHANNEL_TEXT_MAX), buttons: here ? buttons : [], ...(here && c.expiresAt ? { expiresAt: c.expiresAt } : {}) };
}

// A settled Gmail label-change card in a channel (src/post-details.ts settledDetailCard): a channel has no admin-only Details
// disclosure, so once the card is answered its message keeps this one neutral line (and the outcome line), never the card's data.
export const SETTLED_LABEL_CHANNEL_TEXT = "**Gmail label change**";
export const settledChannelCard = (c: { id: string; kind: CardKind }): ChannelCard => ({ id: c.id, kind: c.kind, text: SETTLED_LABEL_CHANNEL_TEXT, buttons: [] });
