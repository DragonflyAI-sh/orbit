import { A2UI_CANCEL, A2UI_CONFIRM, type A2uiComponent, type A2uiMessage } from "./a2ui.ts";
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
export type ChannelCard = { id: string; kind: CardKind; text: string; buttons: ChannelButton[] };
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
export type ChannelDecide = ((cardId: string, verb: "confirm" | "cancel") => Promise<ChannelDecision>) & { status?: (cardId: string) => ChannelStatus };

// Whether every part of the card fits a channel message whole (src/a2ui.ts never cuts a card; a channel has less room than the page).
function shownWhole(c: Card): boolean {
  const parts = [c.summary ?? "", c.brief ?? "", c.text ?? "", ...Object.values(c.display ?? {}).map((v) => (typeof v === "string" ? v : "")), ...(c.warnings ?? [])];
  return parts.every((p) => p.length <= CHANNEL_FIELD_MAX) && (c.summary ?? "").length <= 300 && Object.keys(c.display ?? {}).length <= 24 && (c.warnings ?? []).length <= 8;
}

// Flattens a card's A2UI surface into channel text, in the surface's own order. Text is already Markdown with record values escaped
// (src/a2ui.ts `plain`); a detail row becomes "> **Label:** value"; buttons are collected, never written as text.
export function channelCard(c: Card, surface: A2uiMessage): ChannelCard {
  const byId = new Map(surface.createSurface.components.map((x) => [x.id, x]));
  const lines: string[] = [];
  const buttons: ChannelButton[] = [];
  const seen = new Set<string>();
  const textOf = (id: unknown): string => {
    const t = typeof id === "string" ? byId.get(id) : undefined;
    return t?.component === "Text" && typeof t.text === "string" ? t.text : "";
  };
  const walk = (id: unknown, depth: number, inList: boolean): void => {
    const x: A2uiComponent | undefined = typeof id === "string" ? byId.get(id) : undefined;
    if (!x || depth > 12 || seen.has(x.id)) return;
    seen.add(x.id);
    if (x.component === "Card") return walk(x.child, depth + 1, inList);
    if (x.component === "List") return void (Array.isArray(x.children) ? x.children : []).forEach((k) => walk(k, depth + 1, true));
    if (x.component === "Column" || x.component === "Row") {
      const kids = Array.isArray(x.children) ? x.children : [];
      // A detail row: a Column of a caption (the label) and its value.
      const [a, b] = kids.map((k) => (typeof k === "string" ? byId.get(k) : undefined));
      if (inList && kids.length === 2 && a?.component === "Text" && a.variant === "caption" && b?.component === "Text") {
        lines.push(`> **${textOf(a.id)}:** ${textOf(b.id).replace(/\n/g, "\n> ")}`);
        return;
      }
      return void kids.forEach((k) => walk(k, depth + 1, inList));
    }
    if (x.component === "Text") {
      const t = textOf(x.id);
      // The expiry caption and the question stay; a heading becomes a bold line (Discord headings are large).
      if (t) lines.push(/^#{1,5} /.test(t) ? `**${t.replace(/^#{1,5} /, "")}**` : x.variant === "caption" ? `-# ${t}` : t);
      return;
    }
    if (x.component === "Button") {
      const event = (x.action as { event?: { name?: unknown } } | undefined)?.event;
      const verb = event?.name === A2UI_CONFIRM ? "confirm" : event?.name === A2UI_CANCEL ? "cancel" : undefined;
      const label = textOf(x.child).slice(0, 80);
      if (verb && label && !buttons.some((b) => b.verb === verb)) buttons.push({ label, style: x.variant === "primary" ? "primary" : "secondary", verb });
    }
  };
  walk("root", 0, false);
  const text = lines.join("\n");
  const waiting = c.state === "open";
  const here = waiting && CHANNEL_CONFIRMABLE.has(c.kind) && shownWhole(c) && text.length <= CHANNEL_TEXT_MAX && buttons.length === 2;
  return { id: c.id, kind: c.kind, text: text.slice(0, CHANNEL_TEXT_MAX), buttons: here ? buttons : [] };
}

// A settled Gmail label-change card in a channel (src/post-details.ts settledDetailCard): a channel has no admin-only Details
// disclosure, so once the card is answered its message keeps this one neutral line (and the outcome line), never the card's data.
export const SETTLED_LABEL_CHANNEL_TEXT = "**Gmail label change**";
export const settledChannelCard = (c: { id: string; kind: CardKind }): ChannelCard => ({ id: c.id, kind: c.kind, text: SETTLED_LABEL_CHANNEL_TEXT, buttons: [] });
