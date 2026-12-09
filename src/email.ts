// The email integration (docs/integrations.md): the owner's Gmail over IMAP with an app password. It reads, searches and saves
// drafts; it never sends (there is no SMTP here at all; the owner sends drafts from Gmail). The address and app password are kept
// in the integration store or a systemd credential, never shown, logged or sent to the model. Message text is other people's
// writing and reaches the model as untrusted data.
//
// Mailboxes: everything is read from Gmail's All Mail (special-use \All) in read-only mode (EXAMINE, BODY.PEEK), so reading never
// marks mail as read. Search uses Gmail's own syntax (X-GM-RAW: "from:alex is:unread newer_than:7d"). Drafts are APPENDed to the
// special-use \Drafts mailbox with the \Draft flag; a reply carries In-Reply-To and References so Gmail threads it.
//
// Message ids are "<UIDVALIDITY>.<UID>" in All Mail; if Gmail renumbers the mailbox, an old id is refused instead of reading the
// wrong message.
import { createHash } from "node:crypto";
import { gmailConnect, ImapError, quote, withImap } from "./imap.ts";
import type { Connect, ImapSession, Token } from "./imap.ts";
import { addresses, checkRecipients, composeDraft, decodeWords, header, parseHeaders, parseMessage } from "./mime.ts";
import type { PortStatus } from "./ports.ts";

export type EmailAccount = { address: string; password: string; managed: "server" | "self" };
// A Gmail label the owner made. `id` is the label exactly as IMAP names it (Gmail's mailbox name, modified UTF-7, so plain ASCII):
// what X-GM-LABELS stores and what a proposal is bound to. `name` is the same label decoded for people.
export type UserLabel = { id: string; name: string };
export type LabelOp = "add" | "remove";
// What became of one message in a confirmed label change. Only "changed" and "already" are states Gmail was read back in.
//   changed        STORE answered OK and a fresh FETCH of X-GM-LABELS shows the requested state
//   already        the message was already in the requested state before anything was written (nothing written to it)
//   not-found      no message has that id any more (deleted, or moved out of All Mail): nothing written
//   failed         Gmail refused the STORE (NO/BAD): not changed
//   unverified     STORE answered OK but the read-back does not show the requested state, or could not be done
//   unknown        the connection failed while this message's STORE was in flight: it may or may not have been changed
//   not-attempted  an earlier failure stopped the batch before this message: nothing written
export type LabelOutcome = "changed" | "already" | "not-found" | "failed" | "unverified" | "unknown" | "not-attempted";
// What became of one label a confirmed proposal had to create (docs/email-labels.md, "Creating labels"). Only "created" and "existed"
// were read back from Gmail's own label list after the CREATE.
//   created        CREATE answered OK and the label list now shows it
//   existed        it was already there (made earlier, by a retry, or concurrently: CREATE answered NO and the list shows it); reused
//   failed         Gmail refused the CREATE and the list does not show it
//   unverified     CREATE answered OK but the list does not show it, or the list could not be read back
//   unknown        the connection failed while this CREATE was in flight: it may or may not exist
//   not-attempted  an earlier failure stopped creation before this label
export type CreateOutcome = "created" | "existed" | "failed" | "unverified" | "unknown" | "not-attempted";
export type LabelCreation = { id: string; name: string; role: "parent" | "child"; outcome: CreateOutcome; detail?: string };
// Labels to create before the change: the namespace parent (made only if a child is missing and it is missing too) and its direct
// children, as Gmail ids (modified UTF-7). Every child is "<parent>/<name>"; the labeler checked that against the instance's namespace.
export type LabelCreate = { parent: string; children: string[] };
// `marker` (docs/email-labels.md, "Assistant attribution"): the instance's root label ("ORBIT" or "Nova", a Gmail id) added to every
// message of an owner-confirmed, assistant-initiated "add" in the same STORE as the requested labels. Set only by the labeler from
// trusted configuration; it is part of the confirmed digest.
export type LabelChange = { address: string; validity: number; uids: number[]; op: LabelOp; labels: string[]; create?: LabelCreate; marker?: string };
export type LabelChangeResult = { account: string; op: LabelOp; labels: string[]; results: { id: string; outcome: LabelOutcome; detail?: string }[]; created?: LabelCreation[]; marker?: string };
// A label change refused before anything was written: the batch is not attempted at all.
export class LabelRefusal extends Error {
  readonly code: number;
  constructor(message: string, code = 409) {
    super(message);
    this.code = code;
  }
}
// `messageId`: the RFC 822 Message-ID header (angle brackets removed), when the message has a usable one; it names the message in
// Gmail's own search (rfc822msgid:, src/email-results.ts) and is never one of ORBIT's ids.
export type EmailSummary = { id: string; from: string; to: string; subject: string; date: string; unread: boolean; messageId?: string };

// An opaque, stable key for the connected account: binds a displayed email result to the mailbox it was read from
// (src/email-results.ts), so an action on it is refused after the account changes. It is a hash of the address only (never the
// password), cut short; it is not a Gmail id and names nothing in Gmail.
export const accountKeyOf = (address: string): string => createHash("sha256").update(`orbit-email-account\n${address.trim().toLowerCase()}`).digest("hex").slice(0, 16);

// The Message-ID header as Gmail's rfc822msgid: search takes it: brackets removed, printable ASCII without spaces, bounded.
export const cleanMessageId = (raw: string | undefined): string | undefined => {
  const v = (raw ?? "").trim().replace(/^<(.*)>$/, "$1").trim();
  return v && v.length <= 300 && /^[\x21-\x7e]+$/.test(v) && !/[<>]/.test(v) ? v : undefined;
};

const ADDRESS = /^[^\s@]+@(gmail\.com|googlemail\.com|[^\s@]+\.[^\s@]+)$/i;
const MAX_FETCH = 262_144;

// Checks what the owner typed. Gmail shows app passwords as 4 groups of 4 letters; spaces are removed.
export function checkAccount(address: unknown, password: unknown): { address: string; password: string } {
  if (typeof address !== "string" || !ADDRESS.test(address.trim())) throw new Error("Enter the full Gmail address (like name@gmail.com).");
  if (typeof password !== "string") throw new Error("Enter the app password.");
  const p = password.replace(/\s+/g, "");
  if (!/^[a-zA-Z]{16}$/.test(p)) throw new Error("An app password is 16 letters (Google shows it as 4 groups of 4). Your normal Google password does not work here.");
  return { address: address.trim().toLowerCase(), password: p };
}

export const maskAddress = (a: string) => {
  const [user, domain] = a.split("@");
  return user && domain ? `${user.slice(0, 2)}…@${domain}` : "set";
};

const str = (t: Token | undefined): string => (typeof t === "string" ? t : Buffer.isBuffer(t) ? t.toString("utf8") : "");

type Boxes = { all: string; drafts: string };
async function boxes(s: ImapSession): Promise<Boxes> {
  const r = await s.run('LIST "" "*"');
  if (r.status !== "OK") throw new ImapError(`listing mailboxes failed: ${r.text.slice(0, 120)}`, "protocol");
  let all: string | undefined;
  let drafts: string | undefined;
  for (const u of r.untagged) {
    if (str(u[0]).toUpperCase() !== "LIST" || !Array.isArray(u[1])) continue;
    const flags = (u[1] as Token[]).map((f) => str(f).toLowerCase());
    const name = str(u[3]);
    if (flags.includes("\\all")) all = name;
    if (flags.includes("\\drafts")) drafts = name;
  }
  if (!all) throw new ImapError("this account has no All Mail folder; only Gmail accounts are supported", "protocol");
  if (!drafts) throw new ImapError("this account has no Drafts folder", "protocol");
  return { all, drafts };
}

async function examine(s: ImapSession, box: string): Promise<number> {
  const r = await s.run(`EXAMINE ${quote(box)}`);
  if (r.status !== "OK") throw new ImapError(`opening ${box} failed: ${r.text.slice(0, 120)}`, "protocol");
  for (const u of r.untagged) {
    const m = u.map(str).join(" ").match(/UIDVALIDITY (\d+)/i);
    if (m) return Number(m[1]);
  }
  throw new ImapError("the server did not say the mailbox's UIDVALIDITY", "protocol");
}

// FETCH responses as { uid, items } where items maps names (FLAGS, INTERNALDATE, BODY[...]) to values.
function fetches(untagged: Token[][]): { uid: number; items: Map<string, Token> }[] {
  const out: { uid: number; items: Map<string, Token> }[] = [];
  for (const u of untagged) {
    if (str(u[1]).toUpperCase() !== "FETCH" || !Array.isArray(u[2])) continue;
    const list = u[2] as Token[];
    const items = new Map<string, Token>();
    for (let i = 0; i + 1 < list.length; i += 2) items.set(str(list[i]).toUpperCase().replace(/<\d+>$/, ""), list[i + 1]!);
    const uid = Number(str(items.get("UID")));
    if (uid > 0) out.push({ uid, items });
  }
  return out;
}

const bodyOf = (items: Map<string, Token>, prefix: string) => {
  for (const [k, v] of items) if (k.startsWith(prefix)) return Buffer.isBuffer(v) ? v : Buffer.from(str(v), "latin1");
  return Buffer.alloc(0);
};

// Modified UTF-7 (RFC 3501 5.1.3), the form Gmail gives label names in, decoded for display: "&-" is "&", "&...-" is UTF-16BE in
// base64 with "," for "/". Anything malformed is shown as it is.
export function decodeMailboxName(raw: string): string {
  return raw.replace(/&([^-]*)-/g, (whole, b64: string) => {
    if (b64 === "") return "&";
    const bytes = Buffer.from(b64.replace(/,/g, "/"), "base64");
    if (bytes.length % 2) return whole;
    return Buffer.from(bytes).swap16().toString("utf16le");
  });
}

// The reverse, for a label this platform creates: printable ASCII stays as it is ("&" is "&-"); every other run is UTF-16BE in base64
// with "," for "/" and no padding, between "&" and "-".
export function encodeMailboxName(name: string): string {
  let out = "";
  let run = "";
  const flush = () => {
    if (!run) return;
    const b = Buffer.from(run, "utf16le").swap16();
    out += `&${b.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
    run = "";
  };
  for (const ch of name) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x20 && c <= 0x7e) {
      flush();
      out += ch === "&" ? "&-" : ch;
    } else run += ch;
  }
  flush();
  return out;
}

// Mailboxes that are Gmail's own (system labels and folders), never writable by the label tools: any special-use flag, \Noselect,
// INBOX, the [Gmail] tree, a name like a system label (Gmail itself refuses those as user labels; this is a second check), and
// anything that is not plain printable ASCII on the wire or starts with a backslash (X-GM-LABELS system values are "\Inbox" etc.).
const SYSTEM_FLAGS = new Set(["\\all", "\\archive", "\\drafts", "\\flagged", "\\important", "\\junk", "\\sent", "\\trash", "\\noselect", "\\nonexistent"]);
const RESERVED_LABELS = new Set(["inbox", "spam", "junk", "trash", "bin", "sent", "sent mail", "draft", "drafts", "important", "starred", "unread", "read", "chat", "chats", "all mail", "snoozed", "scheduled", "outbox", "muted", "unsubscribe"]);
export function isSystemLabel(id: string, flags: string[] = []): boolean {
  if (!id || id.length > 200 || !/^[\x20-\x7e]+$/.test(id) || id.startsWith("\\")) return true;
  if (flags.some((f) => SYSTEM_FLAGS.has(f.toLowerCase()))) return true;
  if (/^\[(gmail|google mail)\]/i.test(id)) return true;
  const name = decodeMailboxName(id).trim().toLowerCase();
  return name === "" || RESERVED_LABELS.has(name) || name.startsWith("category/") || name.startsWith("[imap]");
}

// The account's mailboxes from one LIST: All Mail, and every label split into the owner's own and Gmail's.
async function mailboxes(s: ImapSession): Promise<{ all: string; user: UserLabel[]; system: string[]; names: string[] }> {
  const r = await s.run('LIST "" "*"');
  if (r.status !== "OK") throw new ImapError(`listing mailboxes failed: ${r.text.slice(0, 120)}`, "protocol");
  let all: string | undefined;
  const user: UserLabel[] = [];
  const system: string[] = [];
  const names: string[] = [];
  for (const u of r.untagged) {
    if (str(u[0]).toUpperCase() !== "LIST" || !Array.isArray(u[1])) continue;
    const flags = (u[1] as Token[]).map((f) => str(f));
    const id = str(u[3]);
    names.push(id);
    if (flags.some((f) => f.toLowerCase() === "\\all")) all = id;
    if (isSystemLabel(id, flags)) system.push(id);
    else user.push({ id, name: decodeMailboxName(id) });
  }
  if (!all) throw new ImapError("this account has no All Mail folder; only Gmail accounts are supported", "protocol");
  user.sort((a, b) => a.name.localeCompare(b.name));
  return { all, user, system, names };
}

// Gmail's label extension must be there; without it nothing about labels is attempted.
async function requireGmailLabels(s: ImapSession): Promise<void> {
  const r = await s.run("CAPABILITY");
  const caps = r.untagged.filter((u) => str(u[0]).toUpperCase() === "CAPABILITY").flatMap((u) => u.slice(1).map((t) => str(t).toUpperCase()));
  if (r.status !== "OK" || !caps.includes("X-GM-EXT-1")) throw new LabelRefusal("This mail server does not offer Gmail labels (X-GM-EXT-1), so labels cannot be read or changed. Nothing was changed.", 501);
}

const labelsOf = (items: Map<string, Token>): string[] => {
  const v = items.get("X-GM-LABELS");
  return Array.isArray(v) ? v.map((t) => str(t)) : [];
};

function parseId(id: unknown): { validity: number; uid: number } {
  const m = typeof id === "string" ? id.match(/^(\d{1,12})\.(\d{1,12})$/) : null;
  if (!m) throw new Error('A message id looks like "123456.789", from email_list.');
  return { validity: Number(m[1]), uid: Number(m[2]) };
}

export function emailService(source: () => EmailAccount | undefined, o: { connect?: Connect; now?: () => Date; deadlineMs?: number } = {}) {
  const connect = o.connect ?? gmailConnect;
  const now = o.now ?? (() => new Date());
  let lastOk: string | undefined;
  let lastError: { at: string; detail: string } | undefined;

  const account = () => {
    const a = source();
    if (!a) throw new Error("No email account is connected. The owner can connect Gmail on the Integrations page.");
    return a;
  };
  const session = async <T>(a: { address: string; password: string }, work: (s: ImapSession) => Promise<T>): Promise<T> => {
    try {
      const out = await withImap(connect, a.address, a.password, work, o.deadlineMs);
      lastOk = now().toISOString();
      lastError = undefined;
      return out;
    } catch (e) {
      const detail = e instanceof Error ? e.message : "email failed";
      lastError = { at: now().toISOString(), detail };
      throw new Error(detail);
    }
  };

  const summaries = async (s: ImapSession, validity: number, uids: number[]): Promise<EmailSummary[]> => {
    if (!uids.length) return [];
    const r = await s.run(`UID FETCH ${uids.join(",")} (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID)])`);
    if (r.status !== "OK") throw new ImapError(`fetching messages failed: ${r.text.slice(0, 120)}`, "protocol");
    return fetches(r.untagged)
      .map(({ uid, items }) => {
        const h = parseHeaders(bodyOf(items, "BODY[HEADER").toString("latin1"));
        const flags = Array.isArray(items.get("FLAGS")) ? (items.get("FLAGS") as Token[]).map((f) => str(f).toLowerCase()) : [];
        const date = header(h, "date");
        const at = date ? new Date(date) : undefined;
        const messageId = cleanMessageId(header(h, "message-id"));
        return {
          id: `${validity}.${uid}`,
          from: addresses(header(h, "from")).slice(0, 200),
          to: addresses(header(h, "to")).slice(0, 200),
          subject: decodeWords(header(h, "subject") ?? "(no subject)").slice(0, 300),
          date: at && !Number.isNaN(at.getTime()) ? at.toISOString() : "",
          unread: !flags.includes("\\seen"),
          ...(messageId ? { messageId } : {}),
        };
      })
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  };

  return {
    // The connected account's address (never the password), for binding a label proposal to the mailbox it was made for.
    accountAddress(): string | undefined {
      return source()?.address;
    },
    // The owner's own labels (Gmail's system labels and folders left out). Read-only.
    async labels(): Promise<UserLabel[]> {
      const a = account();
      return session(a, async (s) => {
        await requireGmailLabels(s);
        return (await mailboxes(s)).user;
      });
    },
    // Read-only context for a label proposal or suggestion: the account, the labels, and the named messages (headers and their
    // current labels, the owner's own only). Ids that do not name a message are returned in `missing`. Nothing is marked read.
    async labelContext(ids: string[]) {
      const a = account();
      const parsed = ids.map((id) => ({ id, ...parseId(id) }));
      return session(a, async (s) => {
        await requireGmailLabels(s);
        const m = await mailboxes(s);
        const validity = await examine(s, m.all);
        const stale = parsed.filter((p) => p.validity !== validity).map((p) => p.id);
        const uids = parsed.filter((p) => p.validity === validity).map((p) => p.uid);
        const found = new Map<number, { from: string; subject: string; date: string; labels: string[] }>();
        if (uids.length) {
          const r = await s.run(`UID FETCH ${uids.join(",")} (UID X-GM-LABELS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
          if (r.status !== "OK") throw new ImapError(`fetching messages failed: ${r.text.slice(0, 120)}`, "protocol");
          const own = new Set(m.user.map((l) => l.id));
          for (const { uid, items } of fetches(r.untagged)) {
            const h = parseHeaders(bodyOf(items, "BODY[HEADER").toString("latin1"));
            const date = header(h, "date");
            const at = date ? new Date(date) : undefined;
            found.set(uid, { from: addresses(header(h, "from")).slice(0, 120), subject: decodeWords(header(h, "subject") ?? "(no subject)").slice(0, 200), date: at && !Number.isNaN(at.getTime()) ? at.toISOString() : "", labels: labelsOf(items).filter((l) => own.has(l)) });
          }
        }
        return {
          address: a.address,
          validity,
          labels: m.user,
          system: m.system,
          names: m.names,
          stale,
          messages: parsed.filter((p) => found.has(p.uid) && p.validity === validity).map((p) => ({ id: p.id, uid: p.uid, ...found.get(p.uid)! })),
          missing: parsed.filter((p) => p.validity === validity && !found.has(p.uid)).map((p) => p.id),
        };
      });
    },
    // Adds or removes the owner's own labels on exactly these messages, for an owner-confirmed proposal (src/email-labels.ts), after
    // creating the namespace labels the proposal named if they are missing (`create`; "add" only). Bound to the account the proposal
    // was made for: a different (or no) connected account refuses before connecting. Before any write it checks Gmail's label
    // extension, that every existing label is still one of the owner's own (a STORE of a missing label would create it, so a deleted or
    // renamed label refuses the whole batch), that a label to create is not now there in another capitalization or as a system label,
    // and, when there are messages, that All Mail opens read-write and has the same UIDVALIDITY. Then it creates what is still missing
    // (the parent first, only when a child is missing and the parent is too), reads Gmail's label list back, and only if every label
    // is there writes one message at a time and reads every message back. A label that already exists (made earlier, by a retry or
    // concurrently) is reused, never duplicated; nothing is deleted as a rollback. Nothing is reported that Gmail did not show.
    // Refusals (nothing written) throw LabelRefusal; anything that happened after the first write is in the result.
    //
    // With `marker` ("add" with messages only), the marker is stored together with the requested labels in one STORE per message, so
    // a message counts as done only when it has all of them; it is created first (only if missing, in its exact canonical spelling)
    // and must be one of the owner's own labels. A case-variant of it refuses the batch, as for any label to create.
    async changeLabels(c: LabelChange): Promise<LabelChangeResult> {
      const a = source();
      if (!a) throw new LabelRefusal("No email account is connected any more. Nothing was changed.");
      if (a.address.toLowerCase() !== c.address.toLowerCase()) throw new LabelRefusal("The connected Gmail account changed since this was proposed, so it was not applied to the new account. Nothing was changed.");
      const create = c.create && c.create.children.length ? c.create : undefined;
      if (create && c.op !== "add") throw new LabelRefusal("Labels are only created to be added. Nothing was changed.", 400);
      if (create && create.children.some((ch) => !ch.startsWith(`${create.parent}/`) || ch.slice(create.parent.length + 1).includes("/"))) throw new LabelRefusal("A label to create is not a direct child of the namespace. Nothing was changed.", 400);
      if (!c.uids.length && !create) throw new LabelRefusal("There is nothing to change. Nothing was changed.", 400);
      const marker = c.marker;
      if (marker !== undefined) {
        if (c.op !== "add" || !c.uids.length) throw new LabelRefusal("The assistant marker is only added together with labels being added to messages. Nothing was changed.", 400);
        if (!marker || marker.includes("/") || isSystemLabel(marker)) throw new LabelRefusal("The assistant marker is not a plain top-level label. Nothing was changed.", 400);
        if (create && create.parent !== marker) throw new LabelRefusal("The assistant marker is not this card's label namespace. Nothing was changed.", 400);
      }
      // What each STORE writes: the requested labels, plus the marker when there is one (once, even if it was also requested).
      const store = marker && !c.labels.includes(marker) ? [...c.labels, marker] : c.labels;
      const id = (uid: number) => `${c.validity}.${uid}`;
      const sign = c.op === "add" ? "+" : "-";
      const want = (have: string[]) => store.every((l) => have.includes(l) === (c.op === "add"));
      let refusal: LabelRefusal | undefined;
      const out = await session(a, async (s): Promise<LabelChangeResult | undefined> => {
        try {
          await requireGmailLabels(s);
          const m = await mailboxes(s);
          const own = new Set(m.user.map((l) => l.id));
          const present = new Set(m.names);
          const lower = new Map<string, string[]>();
          for (const n of m.names) lower.set(n.toLowerCase(), [...(lower.get(n.toLowerCase()) ?? []), n]);
          // A label to create: there exactly (reused), absent (created), or there only in another capitalization or as a system label:
          // Gmail would treat that as the same label, so the batch is refused rather than guessed.
          // The marker is checked the same way, and must also be one of the owner's own labels if it exists (it is written to messages).
          const toCreate = create ? [create.parent, ...create.children] : marker ? [marker] : [];
          for (const l of toCreate) {
            if (present.has(l)) {
              if (l === marker && !own.has(l)) throw new LabelRefusal(`"${decodeMailboxName(l)}" exists in Gmail but is not one of your own labels, so it cannot mark these messages. Nothing was changed.`);
              if (l !== create?.parent && !own.has(l)) throw new LabelRefusal(`"${decodeMailboxName(l)}" exists but is not one of your own labels. Nothing was changed.`);
              continue;
            }
            const other = lower.get(l.toLowerCase());
            if (other?.length) throw new LabelRefusal(`"${decodeMailboxName(l)}" now exists in Gmail as "${decodeMailboxName(other[0]!)}" (different capitalization), so it was not created or applied. Nothing was changed; ask again to use the existing label.`);
          }
          const pending = new Set(create ? create.children.filter((ch) => !present.has(ch)) : []);
          const gone = c.labels.filter((l) => !own.has(l) && !pending.has(l));
          if (gone.length) throw new LabelRefusal(`${gone.map((l) => `"${decodeMailboxName(l)}"`).join(", ")} ${gone.length === 1 ? "is" : "are"} no longer one of your Gmail labels (deleted, renamed or a system label). Only the labels on the card are ever created. Nothing was changed.`);
          let had = new Map<number, string[]>();
          if (c.uids.length) {
            const sel = await s.run(`SELECT ${quote(m.all)}`);
            if (sel.status !== "OK") throw new LabelRefusal(`Gmail would not open All Mail for changes: ${sel.text.slice(0, 120)}. Nothing was changed.`, 502);
            if (/\[READ-ONLY\]/i.test(sel.text)) throw new LabelRefusal("Gmail opened All Mail read-only for this account, so labels cannot be changed. Nothing was changed.", 403);
            const v = Number(sel.untagged.map((u) => u.map(str).join(" ")).join(" ").match(/UIDVALIDITY (\d+)/i)?.[1] ?? NaN);
            if (v !== c.validity) throw new LabelRefusal("These message ids are out of date (Gmail renumbered the mailbox). Nothing was changed; list the messages again.");
            const before = await s.run(`UID FETCH ${c.uids.join(",")} (UID X-GM-LABELS)`);
            if (before.status !== "OK") throw new LabelRefusal(`Gmail would not show the messages' labels: ${before.text.slice(0, 120)}. Nothing was changed.`, 502);
            had = new Map(fetches(before.untagged).map(({ uid, items }) => [uid, labelsOf(items)]));
          }
          // ---- writes start here ----
          const results = new Map<number, { outcome: LabelOutcome; detail?: string }>();
          let broken = false;
          let created: LabelCreation[] | undefined;
          const markerMissing = Boolean(marker && !present.has(marker));
          // The namespace root: the card's parent, or the marker on its own when it is missing (an existing marker needs no creation).
          const root = create?.parent ?? (markerMissing ? marker : undefined);
          const children = create?.children ?? [];
          if (root) {
            created = [];
            const entry = (l: string, role: LabelCreation["role"]): LabelCreation => ({ id: l, name: decodeMailboxName(l), role, outcome: "existed" });
            const asked: { e: LabelCreation; ok: boolean }[] = [];
            // The parent only when a child (or the marker) is still missing and the parent is too.
            const order = [...((pending.size || markerMissing) && !present.has(root) ? [root] : []), ...children.filter((ch) => pending.has(ch))];
            if (present.has(root)) created.push(entry(root, "parent"));
            for (const ch of children) if (!pending.has(ch)) created.push(entry(ch, "child"));
            for (const l of order) {
              const e = entry(l, l === root ? "parent" : "child");
              created.push(e);
              if (broken) {
                e.outcome = "not-attempted";
                continue;
              }
              try {
                const r = await s.run(`CREATE ${quote(l)}`);
                asked.push({ e, ok: r.status === "OK" });
                if (r.status !== "OK") e.detail = r.text.slice(0, 160) || "Gmail refused to create it";
              } catch (err) {
                e.outcome = "unknown";
                e.detail = err instanceof Error ? err.message.slice(0, 160) : "the connection failed";
                broken = true;
              }
            }
            // Read Gmail's own list back: a label is only reported created (or reused after a concurrent create) if Gmail lists it.
            let after: Set<string> | undefined;
            if (!broken && asked.length) {
              try {
                after = new Set((await mailboxes(s)).names);
              } catch {
                after = undefined;
              }
            }
            for (const { e, ok } of asked) {
              const listed = after?.has(e.id);
              if (ok) e.outcome = listed ? "created" : "unverified";
              else if (listed) {
                e.outcome = "existed";
                e.detail = "created at the same time by something else; reused";
              } else e.outcome = after ? "failed" : "unverified";
              if (e.outcome === "unverified" && !e.detail) e.detail = after ? "Gmail accepted it but its label list does not show it" : "Gmail accepted it but its label list could not be read back";
            }
            if (after) for (const l of pending) if (!after.has(l)) broken = true;
            if (after && marker && markerMissing && !after.has(marker)) broken = true;
            if (!after && asked.length) broken = true;
            if (created.some((x) => (x.role === "child" || x.id === marker) && x.outcome !== "created" && x.outcome !== "existed")) broken = true;
            const order2 = [root, ...children];
            created.sort((x, y) => order2.indexOf(x.id) - order2.indexOf(y.id));
          }
          const stopped = broken;
          const stored: number[] = [];
          for (const uid of c.uids) {
            const cur = had.get(uid);
            if (!cur) results.set(uid, { outcome: "not-found" });
            else if (want(cur)) results.set(uid, { outcome: "already" });
            else if (broken) results.set(uid, { outcome: "not-attempted", ...(stopped ? { detail: "a label could not be created, so no message was changed" } : {}) });
            else {
              try {
                const r = await s.run(`UID STORE ${uid} ${sign}X-GM-LABELS (${store.map(quote).join(" ")})`);
                if (r.status === "OK") stored.push(uid);
                else results.set(uid, { outcome: "failed", detail: r.text.slice(0, 160) || "Gmail refused the change" });
              } catch (e) {
                results.set(uid, { outcome: "unknown", detail: e instanceof Error ? e.message.slice(0, 160) : "the connection failed" });
                broken = true;
              }
            }
          }
          if (stored.length) {
            let after: Map<number, string[]> | undefined;
            if (!broken) {
              try {
                const r = await s.run(`UID FETCH ${stored.join(",")} (UID X-GM-LABELS)`);
                if (r.status === "OK") after = new Map(fetches(r.untagged).map(({ uid, items }) => [uid, labelsOf(items)]));
              } catch {
                after = undefined;
              }
            }
            for (const uid of stored) {
              const now_ = after?.get(uid);
              results.set(uid, now_ && want(now_) ? { outcome: "changed" } : { outcome: "unverified", detail: after ? "Gmail accepted the change but reading the message back does not show it" : "Gmail accepted the change but it could not be read back" });
            }
          }
          return { account: maskAddress(a.address), op: c.op, labels: c.labels, results: c.uids.map((uid) => ({ id: id(uid), ...results.get(uid)! })), ...(created ? { created } : {}), ...(marker ? { marker } : {}) };
        } catch (e) {
          if (e instanceof LabelRefusal) {
            refusal = e;
            return undefined;
          }
          throw e;
        }
      });
      if (refusal || !out) throw refusal ?? new LabelRefusal("Nothing was changed.", 502);
      return out;
    },
    // Signs in with what the owner typed (nothing saved) and reports the inbox: the Test and Connect check.
    async test(address: string, password: string) {
      return session({ address, password }, async (s) => {
        const b = await boxes(s);
        const st = await s.run('STATUS "INBOX" (MESSAGES UNSEEN)');
        const m = st.untagged.map((u) => u.map((t) => (Array.isArray(t) ? t.map(str).join(" ") : str(t))).join(" ")).join(" ");
        return { inbox: Number(m.match(/MESSAGES (\d+)/i)?.[1] ?? 0), unread: Number(m.match(/UNSEEN (\d+)/i)?.[1] ?? 0), drafts: b.drafts };
      });
    },
    // Newest first: messages matching a Gmail search (in:inbox by default), at most `limit`. `before` (a UID, from an earlier page's
    // `next`) continues with the matches older than that page: the organize flow's pagination (src/email-organize.ts). Left out, the
    // result is exactly as before (the email_list tool never passes it). `next` is set only when older matches remain.
    async list(query: string, limit: number, o: { before?: number } = {}): Promise<{ query: string; total: number; messages: EmailSummary[]; account: string; validity: number; next?: number }> {
      const a = account();
      return session(a, async (s) => {
        const b = await boxes(s);
        const validity = await examine(s, b.all);
        const q = Buffer.from(query, "utf8");
        const r = await s.run(`UID SEARCH CHARSET UTF-8 X-GM-RAW {${q.length}}`, [q]);
        if (r.status !== "OK") throw new ImapError(`search failed: ${r.text.slice(0, 160)}`, "protocol");
        const uids = r.untagged.filter((u) => str(u[0]).toUpperCase() === "SEARCH").flatMap((u) => u.slice(1).map((t) => Number(str(t)))).filter((n) => n > 0).sort((x, y) => x - y);
        const before = o.before;
        if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error("before must be a message UID from an earlier page.");
        const older = before === undefined ? uids : uids.filter((u) => u < before);
        const page = older.slice(-limit);
        const next = older.length > page.length && page.length ? page[0] : undefined;
        return { query, total: uids.length, messages: await summaries(s, validity, page), account: accountKeyOf(a.address), validity, ...(next !== undefined ? { next } : {}) };
      });
    },
    // One message: headers, readable text (at most `maxChars`), attachments listed but not opened.
    async read(id: string, maxChars = 20_000) {
      const a = account();
      const { validity, uid } = parseId(id);
      return session(a, async (s) => {
        const b = await boxes(s);
        const v = await examine(s, b.all);
        if (v !== validity) throw new Error("That message id is out of date (the mailbox was renumbered). List or search again.");
        const r = await s.run(`UID FETCH ${uid} (UID FLAGS RFC822.SIZE BODY.PEEK[]<0.${MAX_FETCH}>)`);
        const f = fetches(r.untagged)[0];
        if (r.status !== "OK" || !f) throw new Error("That message was not found (it may have been deleted).");
        const size = Number(str(f.items.get("RFC822.SIZE")));
        const p = parseMessage(bodyOf(f.items, "BODY["), size > MAX_FETCH);
        const flags = Array.isArray(f.items.get("FLAGS")) ? (f.items.get("FLAGS") as Token[]).map((x) => str(x).toLowerCase()) : [];
        return {
          id,
          account: accountKeyOf(a.address),
          from: addresses(header(p.headers, "from")),
          to: addresses(header(p.headers, "to")),
          cc: addresses(header(p.headers, "cc")),
          subject: decodeWords(header(p.headers, "subject") ?? "(no subject)"),
          date: header(p.headers, "date") ?? "",
          unread: !flags.includes("\\seen"),
          messageId: header(p.headers, "message-id"),
          references: header(p.headers, "references"),
          replyTo: addresses(header(p.headers, "reply-to")),
          text: p.text.length > maxChars ? `${p.text.slice(0, maxChars)}\n[… cut at ${maxChars} characters]` : p.text,
          attachments: p.attachments,
          ...(p.truncated ? { truncated: "the message is larger than 256 KB; only its beginning was read" } : {}),
        };
      });
    },
    // Saves a plain-text draft in Gmail's Drafts. Never sends. A reply is threaded under the message it answers.
    async draft(d: { to?: string; cc?: string; subject?: string; body: string; replyTo?: string }) {
      const a = account();
      if (typeof d.body !== "string" || !d.body.trim()) throw new Error("A draft needs a body.");
      if (d.body.length > 50_000) throw new Error("A draft body is at most 50,000 characters.");
      const original = d.replyTo ? await this.read(d.replyTo, 0) : undefined;
      const to = checkRecipients(d.to?.trim() ? d.to : original ? original.replyTo || original.from : "");
      const cc = d.cc?.trim() ? checkRecipients(d.cc) : undefined;
      const subject = d.subject?.trim() || (original ? (/^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`) : "");
      if (!subject) throw new Error("A new draft needs a subject.");
      const { raw } = composeDraft({ from: a.address, to, cc, subject, body: d.body, reply: original ? { messageId: original.messageId, references: original.references } : undefined, date: now() });
      return session(a, async (s) => {
        const b = await boxes(s);
        const r = await s.run(`APPEND ${quote(b.drafts)} (\\Draft \\Seen) {${raw.length}}`, [raw]);
        if (r.status !== "OK") throw new ImapError(`saving the draft failed: ${r.text.slice(0, 160)}`, "protocol");
        return { saved: true, mailbox: b.drafts, to, ...(cc ? { cc } : {}), subject, ...(original ? { inReplyTo: original.subject } : {}) };
      });
    },
    forget() {
      lastOk = undefined;
      lastError = undefined;
    },
    status(): PortStatus {
      const a = source();
      const at = now().toISOString();
      if (!a) return { port: "email", state: "mock", impl: "none", detail: "No email account is connected, so you cannot read or draft the owner's email. The owner can connect Gmail on the Integrations page.", verifiedAt: at };
      const who = `${maskAddress(a.address)}${a.managed === "server" ? " (managed on the server)" : ""}`;
      if (lastError) return { port: "email", state: lastOk ? "degraded" : "down", impl: "gmail-imap", detail: `Gmail ${who}: ${lastError.detail}.`, verifiedAt: lastError.at };
      return { port: "email", state: "live", impl: "gmail-imap", detail: `Gmail ${who}: read, search and drafts; never sends.${lastOk ? ` Last used ${lastOk}.` : " Not used yet in this process."}`, verifiedAt: lastOk ?? new Date(0).toISOString() };
    },
  };
}
export type EmailService = ReturnType<typeof emailService>;
// Shared with src/email-read-status.ts (mark as read), so it finds All Mail, parses FETCH responses and reads message ids exactly as
// listing and reading do.
export const emailInternals = { boxes, fetches, parseId, str };
