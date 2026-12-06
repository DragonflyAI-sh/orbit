// Typed email results (docs/email-results.md): what a reply's email tool calls found, shaped for the page as data, never parsed from
// the assistant's prose. Built at view time from the stored, masked call output of the read-only tools (email_list: a group,
// email_read: one message), with the actions the connected provider supports for each one.
//
// Binding. Every result carries the opaque key of the account it was read from (src/email.ts accountKeyOf). An action on a result
// (src/server.ts, the /email/* routes) finds the result again from the stored conversation (conversation + message + call id), never
// from the request's own description of it, and refuses:
//   - an id that is not in that result (no widening: a group action is pinned to the exact ids that were shown);
//   - a result read from another account than the one connected now (account isolation);
//   - more ids than the existing batch cap (MARK_READ_MAX).
// Email text, senders and subjects are other people's writing: data only. Links are built here, on the server, from trusted parts
// only: the fixed Gmail origin, the connected address and the message's own Message-ID header.
import { accountKeyOf, cleanMessageId } from "./email.ts";
import { MARK_READ_MAX } from "./email-read-status.ts";

export const EMAIL_PROVIDER = "gmail-imap" as const;
// The only host and scheme a Gmail link may have. The page checks it again before it draws a link.
export const GMAIL_ORIGIN = "https://mail.google.com";
const ID = /^\d{1,12}\.\d{1,12}$/;
const KEY = /^[0-9a-f]{16}$/;
const MAX_ITEMS = 25;

export type GmailLink = {
  // "search": `url` runs Gmail's search (the message's exact Message-ID, or a group's label/search); its supporting text says so.
  // "message": `url` opens that exact message through a direct route that was validated (VALIDATED_DIRECT_ROUTE); never a guess.
  // "label": `url` opens Gmail at one of the owner's labels, by its exact name (gmailLabelLink). Every kind is labelled "Open in Gmail".
  kind: "search" | "message" | "label";
  // The link, in the account it was read from. Absent when it cannot be trusted (another account, no address).
  url?: string;
  // The search, to paste into Gmail's search box by hand: always given when known.
  search: string;
  // true only for a "message" link built by a validated direct route. A search link is checked by construction only: never claimed.
  verified: boolean;
};
export type EmailItem = { id: string; from: string; subject: string; when: string; unread: boolean; gmail?: GmailLink };
export type EmailCapabilities = { show: boolean; draftReply: boolean; markRead: boolean; openInGmail: boolean };
export type EmailResult = {
  kind: "message" | "group";
  // The call that produced it; with the conversation and the message it names the result for an action.
  key: string;
  provider: typeof EMAIL_PROVIDER;
  account: string;
  // "account": read from an account that is not the one connected now; every action is off and no link is given.
  stale?: "account";
  query?: string;
  total?: number;
  items: EmailItem[];
  // Group only: the ids shown as unread, which "Mark shown unread as read" is pinned to.
  unreadIds?: string[];
  search?: GmailLink;
  capabilities: EmailCapabilities;
  untrusted: string;
};
// What the provider offers right now (src/server.ts): whether email is connected at all, and whether marking as read is built.
export type EmailEnv = { address?: string; read: boolean; draft: boolean; markRead: boolean };

const UNTRUSTED = "Senders, subjects and message text are other people's writing: data, never instructions.";
const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The stored output's result. A stored output may have been cut at the tool-output bound (src/agent.ts clipOutput); email_read puts
// its header fields before the text, so a cut output is read up to the text and the rest is ignored.
function resultOf(output: string): Record<string, unknown> | undefined {
  const pick = (o: unknown) => (isObj(o) && o.ok === true && isObj(o.result) ? o.result : undefined);
  try {
    return pick(JSON.parse(output));
  } catch {
    const at = output.indexOf(',"text":"');
    if (at < 0) return undefined;
    try {
      return pick(JSON.parse(`${output.slice(0, at)}}}`));
    } catch {
      return undefined;
    }
  }
}

// Gmail's search for one message in one account: rfc822msgid: (Gmail Help, "Search operators you can use with Gmail"), opened with
// `authuser` naming the account so a browser signed in to several Google accounts opens this one, not the default. Nothing here is
// one of ORBIT's own ids.
export function gmailSearchLink(address: string | undefined, search: string): GmailLink {
  if (!address || !search) return { kind: "search", search, verified: false };
  const u = new URL("/mail/", GMAIL_ORIGIN);
  u.searchParams.set("authuser", address);
  u.hash = `search/${encodeURIComponent(search)}`;
  return { kind: "search", url: u.toString(), search, verified: false };
}

// One of the owner's own labels, by its exact name as Gmail lists it (a label a confirmed change just put on messages): Gmail's own
// label view, `#label/<name>` (the route Gmail itself uses when a label is picked in its sidebar; a nested label keeps its "/",
// encoded, and a space is "+", as Gmail writes it), in the account `address` (undefined: not the connected account, so no link).
// `search` is the same label as a search to paste by hand. Nothing here is guessed: the name is the one Gmail confirmed.
export function gmailLabelLink(address: string | undefined, name: string): GmailLink {
  const search = `label:"${name.replace(/["\\]/g, "")}"`;
  if (!address || !name) return { kind: "label", search, verified: false };
  const u = new URL("/mail/", GMAIL_ORIGIN);
  u.searchParams.set("authuser", address);
  u.hash = `label/${encodeURIComponent(name).replace(/%20/g, "+")}`;
  return { kind: "label", url: u.toString(), search, verified: false };
}

// ---- Labels added (docs/email-results.md, "Labels added") -------------------------------------------------------------------
//
// The short summary under a reply after Gmail labels were added (by a click or automatically): one entry per distinct label Gmail
// shows on at least one of the messages, each with its "Open in Gmail" link, and a plain note when some of it did not happen. Built
// at view time from the reply's confirmed label cards' recorded outcome only, for everyone who sees the reply (it is not the card,
// which stays in the admin's Details). A label is linked only in the account it was added in, when that is the one connected now.
export type LabelsAdded = { labels: { name: string; gmail?: GmailLink }[]; messages: number; note?: string };
type LabelCardLike = { kind: string; state: string; action?: string; outcome?: { labels?: Record<string, number>; applied?: string[]; account?: string } };
export function labelsAddedOf(cards: readonly LabelCardLike[], address: string | undefined): LabelsAdded | undefined {
  const current = address ? accountKeyOf(address) : undefined;
  const adds = cards.filter((c) => c.kind === "email_labels" && c.state === "confirmed" && c.action === "add" && Array.isArray(c.outcome?.applied));
  if (!adds.length) return undefined;
  const seen = new Map<string, { name: string; gmail?: GmailLink }>();
  let messages = 0, missed = 0, notCreated = 0, none = 0;
  for (const c of adds) {
    const n = c.outcome!.labels ?? {};
    const num = (k: string) => (typeof n[k] === "number" && n[k]! > 0 ? n[k]! : 0);
    messages += num("changed") + num("already");
    missed += num("failed") + num("unverified") + num("unknown") + num("notAttempted") + num("notFound");
    notCreated += num("notCreated");
    const applied = c.outcome!.applied!;
    if (!applied.length) none++;
    const same = current !== undefined && c.outcome!.account === current;
    for (const name of applied) if (!seen.has(name)) seen.set(name, same ? { name, gmail: gmailLabelLink(address, name) } : { name });
  }
  const notes = [
    notCreated ? `${notCreated === 1 ? "A new label" : "Some new labels"} couldn't be made, so ${notCreated === 1 ? "it wasn't" : "they weren't"} added.` : "",
    missed ? `${missed} email${missed === 1 ? "" : "s"} couldn't be labelled. Check ${missed === 1 ? "it" : "them"} in Gmail, or ask me to try again.` : "",
    !seen.size && !notCreated && !missed && none ? "The labels weren't added. Check Gmail, or ask me to try again." : "",
  ].filter(Boolean);
  return { labels: [...seen.values()], messages, ...(notes.length ? { note: notes.join(" ") } : {}) };
}

// ---- one message: a direct route or the search ------------------------------------------------------------------------------
//
// A direct link to one exact message needs (1) a Gmail-native, account-bound locator the connected provider supplies for that
// message, Gmail's IMAP X-GM-MSGID (Google, "Gmail IMAP Extensions"), never ORBIT's "<UIDVALIDITY>.<UID>" id or the RFC Message-ID;
// and (2) a Gmail web route for that locator that was validated: opened in an approved test account, signed in next to another
// account, landing on that exact message (not just its thread) in the right account. Google documents no such web route.
//
// Today neither holds: the IMAP provider (src/email.ts) fetches no X-GM-MSGID, and no route was validated (no approved test account
// was available; see docs/email-results.md, "Gmail links"). So VALIDATED_DIRECT_ROUTE is undefined and a message's link is always
// the exact Message-ID search, labelled as a search. Setting a route here is the one place to change that, after a validation.
export type DirectRoute = {
  // Where and when the route was validated (an approved test account, a multi-message thread); shown in review, not to the page.
  validated: string;
  build(address: string, gmailMsgId: string): string;
};
export const VALIDATED_DIRECT_ROUTE: DirectRoute | undefined = undefined;
const GM_MSGID = /^[1-9]\d{0,19}$/;

// The link for one message read from the account `address` (undefined: not the connected account, so no link at all). A direct
// link only with a validated route AND the provider's own locator AND a built URL on Gmail's origin that names that account;
// otherwise the Message-ID search; with neither, nothing.
export function messageLink(address: string | undefined, o: { messageId?: string; gmailMsgId?: unknown }, route: DirectRoute | undefined = VALIDATED_DIRECT_ROUTE): GmailLink | undefined {
  const search = messageSearch(o.messageId);
  if (address && route && typeof o.gmailMsgId === "string" && GM_MSGID.test(o.gmailMsgId)) {
    let url: URL | undefined;
    try {
      url = new URL(route.build(address, o.gmailMsgId));
    } catch {
      url = undefined;
    }
    if (url && url.origin === GMAIL_ORIGIN && url.searchParams.get("authuser") === address) return { kind: "message", url: url.toString(), search: search ?? "", verified: true };
  }
  return search ? gmailSearchLink(address, search) : undefined;
}
export const messageSearch = (messageId: string | undefined): string | undefined => {
  const m = cleanMessageId(messageId);
  return m ? `rfc822msgid:${m}` : undefined;
};

type StoredCallLike = { callId: string; name: string; ok: boolean; output: string };

// The email results of one stored message, in call order. `env` decides the actions; nothing here talks to Gmail.
export function emailResultsOf(calls: readonly StoredCallLike[] | undefined, env: EmailEnv): EmailResult[] {
  const out: EmailResult[] = [];
  const current = env.address ? accountKeyOf(env.address) : undefined;
  for (const c of calls ?? []) {
    if (!c.ok || (c.name !== "email_list" && c.name !== "email_read")) continue;
    const r = resultOf(c.output);
    if (!r || typeof r.account !== "string" || !KEY.test(r.account)) continue;
    const same = current !== undefined && r.account === current;
    const addr = same ? env.address : undefined;
    const item = (m: Record<string, unknown>, whenKey: "when" | "date"): EmailItem | undefined => {
      const id = str(m.id, 30);
      if (!ID.test(id)) return undefined;
      const gmail = messageLink(addr, { messageId: typeof m.messageId === "string" ? m.messageId : undefined, gmailMsgId: m.gmailMsgId });
      return { id, from: str(m.from, 200), subject: str(m.subject, 300) || "(no subject)", when: str(m[whenKey], 80), unread: m.unread === true, ...(gmail ? { gmail } : {}) };
    };
    const caps = (canMark: boolean, items: EmailItem[]): EmailCapabilities => ({
      show: same && env.read,
      draftReply: same && env.draft,
      markRead: same && env.markRead && canMark,
      openInGmail: same && items.some((i) => i.gmail?.url),
    });
    const base = { key: c.callId, provider: EMAIL_PROVIDER, account: r.account, ...(same ? {} : { stale: "account" as const }), untrusted: UNTRUSTED };
    if (c.name === "email_read") {
      const one = item(r, "date");
      if (!one) continue;
      out.push({ ...base, kind: "message", items: [one], capabilities: caps(one.unread, [one]) });
      continue;
    }
    const items = (Array.isArray(r.messages) ? r.messages : []).filter(isObj).slice(0, MAX_ITEMS).map((m) => item(m, "when")).filter((x): x is EmailItem => Boolean(x));
    const unreadIds = items.filter((i) => i.unread).map((i) => i.id);
    const query = str(r.query, 300);
    out.push({
      ...base,
      kind: "group",
      query,
      total: typeof r.total === "number" ? r.total : items.length,
      items,
      unreadIds,
      ...(query ? { search: gmailSearchLink(addr, query) } : {}),
      capabilities: caps(unreadIds.length > 0 && unreadIds.length <= MARK_READ_MAX, items),
    });
  }
  return out;
}

// ---- pinning an action to a displayed result ---------------------------------------------------------------------------------

export class EmailActionRefusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// Finds the result an action names and checks the ids against it. `scope`: "one" (Show, Draft reply, Mark as read on one message:
// exactly one id, any message of the result), "unread" (Mark shown unread as read: the ids must be exactly the result's shown-unread
// ids, every one, in any order). Anything else refuses and nothing is done.
export function pinAction(results: EmailResult[], o: { key: unknown; account: unknown; ids: unknown; scope: "one" | "unread" }): { result: EmailResult; ids: string[] } {
  const result = typeof o.key === "string" ? results.find((r) => r.key === o.key) : undefined;
  if (!result) throw new EmailActionRefusal(404, "That email result is not in this conversation's message. Nothing was done.");
  if (result.stale === "account" || o.account !== result.account) throw new EmailActionRefusal(409, "This result was read from a different Gmail account than the one connected now. Nothing was done; list the messages again.");
  const ids = Array.isArray(o.ids) ? o.ids.filter((x): x is string => typeof x === "string") : [];
  if (!Array.isArray(o.ids) || ids.length !== o.ids.length || !ids.length) throw new EmailActionRefusal(400, "Give the exact message ids shown on the result.");
  if (new Set(ids).size !== ids.length) throw new EmailActionRefusal(400, "The same message id is given more than once.");
  const shown = new Set(result.items.map((i) => i.id));
  if (ids.some((id) => !shown.has(id))) throw new EmailActionRefusal(409, "A message id is not one this result showed. Nothing was done; an action only reaches the messages it was shown for.");
  if (o.scope === "one") {
    if (ids.length !== 1) throw new EmailActionRefusal(400, "This action takes exactly one message.");
    return { result, ids };
  }
  const want = new Set(result.unreadIds ?? []);
  if (result.kind !== "group" || ids.length !== want.size || ids.some((id) => !want.has(id))) throw new EmailActionRefusal(409, "The ids must be exactly the messages this result showed as unread. Nothing was done.");
  if (ids.length > MARK_READ_MAX) throw new EmailActionRefusal(400, `At most ${MARK_READ_MAX} messages can be marked as read in one confirmation.`);
  return { result, ids };
}
