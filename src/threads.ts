import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { redact } from "./ops/protocol.ts";
import { maskStoredText, maskVaultText } from "./vault/filter.ts";
import type { ReasoningRecord } from "./reba/service.ts";
import type { AnsweredBy, FallbackInfo } from "./model.ts";
import { modelLabel } from "./model.ts";
import type { AttachmentRef } from "./attachments.ts";
import { safeGalleries } from "./photo-ref.ts";
import type { StoredGallery } from "./photo-ref.ts";
import type { Gap, Sections } from "./rolling-summary.ts";

// Server-owned chat threads. One JSON file per thread in <state>/threads/, written atomically; the in-memory copy is
// the single source while ORBIT runs. docs/threads.md describes the schema, concurrency and migration.

export const THREAD_SCHEMA = 1;
export const DEFAULT_TITLE = "New thread";
export const MAX_TITLE = 100;
export const MAX_MESSAGE_CHARS = 20000;

// ---- masking: applied to everything that is written to a thread --------------------------------------------------

const TRIGGER = /\btrig_[A-Za-z0-9]{6,64}\b/g;

// Routine trigger ids are masked the way the admin cards mask them (trig_…last4); everything else goes through the same
// redaction the ops helpers use for secrets, tokens and long opaque strings.
export function maskText(text: string): string {
  return redact(text.replace(TRIGGER, (m) => `trig_…${m.slice(-4)}`));
}

// Whether a text carries anything a reader or the model could use: at least one letter or digit once whitespace, control and
// invisible format characters (zero-width spaces, byte-order marks, blank braille and Hangul fillers) are ignored. A summary
// that fails this is treated as empty everywhere: it is never stored, never counted as covering messages, never sent.
export const hasContent = (text: string | undefined): boolean => typeof text === "string" && /[\p{L}\p{N}]/u.test(text.replace(/[\u115f\u1160\u3164\uffa0]/g, ""));

// What the conversation itself holds (what Rai and ORBIT say, thread titles and summaries, and the results of vault, memory, job and
// pull-request tools) is masked by value, by known credential shape only (src/vault/filter.ts): a note name, a path, a heading or a
// run of letters is kept exactly, and only the matched secret value is replaced. The tier-1 masker above (redact) keeps masking
// everything that comes from ops tools (logs, host and admin output are already redacted at their source) and error text.
export const maskContent = (text: string): string => maskVaultText(text);

// Tool calls whose results are ops output (ops_*) or ORBIT's own configuration view (orbit_*) keep the tier-1 masking.
const isOpsTool = (name: string): boolean => /^(?:ops_|orbit_)/.test(name);

export function maskCall(call: StoredCall): StoredCall {
  if (isOpsTool(call.name)) return maskDeep(call);
  return { ...call, arguments: maskStoredText(call.arguments), output: maskStoredText(call.output), summary: maskStoredText(call.summary), ...(call.source !== undefined ? { source: maskContent(call.source) } : {}) };
}

export function maskDeep<T>(value: T): T {
  if (typeof value === "string") return maskText(value) as T;
  if (Array.isArray(value)) return value.map(maskDeep) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v)])) as T;
  return value;
}

// ---- types ---------------------------------------------------------------------------------------------------------

// One tool call with its result (masked). `output` is the JSON the tool returned after its own bound, which carries ok, provenance,
// source and the result; `provenance` and `source` are repeated for the page. It is what the model saw unless `budgetCut` is set: then
// the reply's tool-result budget (src/tool-result-budget.ts) cut what the model saw, and the full output is still stored here.
export type StoredCall = {
  callId: string;
  name: string;
  arguments: string;
  output: string;
  ok: boolean;
  provenance?: "live" | "mock";
  source?: string;
  summary: string;
  at: string;
  // Set when the turn stopped waiting for this call (docs/tool-deadlines.md). `outcomeUnknown`: it may have taken effect.
  interrupted?: "timeout" | "cancelled";
  abort?: "requested" | "confirmed";
  outcomeUnknown?: boolean;
  // The reply's tool-result budget acted on this call (src/agent.ts CallRecord): never started (nothing was done), or its output was cut
  // for the model (sizes in UTF-8 bytes).
  notRun?: "tool-result-budget";
  budgetCut?: { fromBytes: number; toBytes: number };
};

export type DuplicateJob = { job: string; similarity: number; state: string; launchedAt?: string };

export type CardState = "open" | "confirmed" | "cancelled" | "expired" | "refused";
export type CardKind = "job_launch" | "job_steer" | "ops_admin" | "ops_sys" | "vault_edit" | "workspace_op" | "email_labels" | "email_mark_read" | "email_send";
// A proposal shown in a thread. The id is the proposal id; the lifecycle lives here, the executed result lives in ORBIT's
// own records (jobs, ops ledgers) and is only looked up when the card is shown.
export type Card = {
  id: string;
  kind: CardKind;
  state: CardState;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  // Who decided a confirmed card (docs/confirmations.md): "auto" when the confirmation policy ran it without a click, with the reason
  // shown to the owner. Absent on a card the owner clicked (and on every card stored before the policy existed).
  decidedBy?: "auto";
  autoWhy?: string;
  // Display data (masked). `brief` and `text` can be long.
  routine?: string;
  // "research" on a research_launch card; absent on build launch cards.
  lane?: "research";
  brief?: string;
  briefMasked?: boolean;
  // Legacy (job_launch cards stored by an older build): the vault notes that build was to copy at launch. Never set any more.
  context?: string[];
  job?: string;
  text?: string;
  action?: string;
  summary?: string;
  display?: Record<string, string> | null;
  warnings?: string[];
  digest?: string;
  duplicates?: DuplicateJob[];
  // What the confirmation produced: ids that point into the authoritative records, never a claim of success.
  // `labels`: a confirmed Gmail label change, per-message outcome counts (src/email-labels.ts); only "changed" was read back from Gmail.
  // A change that created labels also counts them: `created` and `reused` were listed by Gmail; `notCreated` were refused or unverified.
  // `applied`, `account` (a Gmail label "add"): the label names Gmail shows on at least one of the messages (never the automatic
  // marker unless it was asked for), and the opaque key of the account they are in: for the reply's "Labels added" summary.
  // `messageIds` (a Gmail label "add"): the ids of the messages Gmail showed those labels on, so several batches count each message once.
  outcome?: { jobId?: string; opId?: string; steerN?: number; commit?: string; httpStatus?: number; error?: string; labels?: Record<string, number>; applied?: string[]; account?: string; messageIds?: string[] };
};

export type MessageStatus = "pending" | "done" | "error" | "interrupted";
export type MessageOrigin = "web" | "discord";
export type ThreadMessage = {
  id: string;
  role: "user" | "assistant";
  at: string;
  text: string;
  // Who wrote a user-role message when it was not Rai: "orbit-supervisor" is the prompt ORBIT's task supervisor writes to start a
  // supervised task turn (src/task-supervisor.ts). Absent: Rai wrote it. The page labels it; it is never shown as Rai's.
  // "orbit-wake" (Repair 4): the opt-in supervisor wake (src/task-wake.ts) wrote it to start an Assistant turn; never Rai.
  author?: "orbit-supervisor" | "orbit-wake";
  // Where the owner typed a user message ("web": the web page or the app; "discord": the Discord channel). A record only: every
  // surface shows the same conversation and none of them displays this. Absent on older messages and on ORBIT-authored ones.
  origin?: MessageOrigin;
  // Photos sent with a user message (docs/photos.md): ordered references into the private attachment store, never the bytes.
  attachments?: AttachmentRef[];
  // Galleries photos_show displayed under an assistant reply (docs/photo-recall.md): ordered photo refs only, resolved again under
  // the viewing conversation's policy every time the message is shown. Never image data, titles, captions, ids or URLs.
  gallery?: StoredGallery[];
  status?: MessageStatus;
  error?: string;
  calls?: StoredCall[];
  cards?: string[];
  memory?: string[];
  provenance?: "live" | "mock";
  source?: string;
  capped?: boolean;
  // Set when the OpenRouter fallback answered: provider, model, why, and when the primary limit ends.
  fallback?: FallbackInfo;
  // Which model wrote this reply (src/model.ts, AnsweredBy): set on every finished assistant reply. Absent on replies stored before
  // ORBIT recorded it, on user messages and on failed turns.
  answeredBy?: AnsweredBy;
  // How this reply was reasoned (src/reba/service.ts, docs/reba.md): the mode chosen and what RE/BA runs came to. Never a draft or an answer.
  reasoning?: ReasoningRecord;
  // Spend-accounting diagnostics for the owner (a ledger write failed on a billed call). Not part of `text`, so never sent back to the model.
  accounting?: string[];
  // Notes that the reply is cut off or partly dropped (output limit, early finish, malformed tool calls not run). Not part of `text`, so never sent back to the model.
  incomplete?: string[];
};

export type Summary = {
  text: string;
  // How many leading messages the summary stands for. Those messages are all still stored.
  covers: number;
  at: string;
  method: "model" | "extractive";
  // Set when the model summarizer failed and a mechanical digest was used instead.
  degraded?: string;
  // ---- rolling summaries (docs/rolling-summaries.md); absent on a summary stored before them, which is then plain `text` ----
  // Monotonic per thread, from 1. Every new version is compare-and-swap on the version and boundary it was made from.
  version?: number;
  // The structured sections (src/rolling-summary.ts). On a mechanical version, the previous valid sections carried unchanged.
  sections?: Sections;
  // A lossy mechanical digest of pages the model could not summarize, until a model version folds it in.
  mechanical?: string[];
  mechanicalDropped?: number;
  // A free-text summary from before rolling summaries, carried (bounded) until a model version folds it in.
  carried?: string;
  // Ranges not covered by a model summary (not seen, mechanical only), newest kept; `olderGaps` counts the rest.
  gaps?: Gap[];
  olderGaps?: number;
  // The page this version was made from: messages [from, covers) and a digest of exactly what was read.
  source?: { from: number; digest: string };
};

export type Thread = {
  schema: number;
  id: string;
  title: string;
  titleSet: boolean;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  archivedAt?: string;
  // Bumped by every change, so another client can tell it is looking at an old copy.
  rev: number;
  messages: ThreadMessage[];
  cards: Card[];
  summary?: Summary;
  // The previous summary versions (newest last, at most SUMMARY_HISTORY_MAX), so a replaced valid state is never lost.
  summaryHistory?: Summary[];
  compaction?: { lastError?: { at: string; detail: string } };
  // Created as a supervised task's session (docs/adr/0003-supervised-tasks.md). Lets the message route fail closed for this thread when
  // the task store cannot be read, instead of answering it as an ordinary chat. Absent on every other thread and on task sessions made
  // before this field (those are recognized by their "Task: " title in that one case).
  taskSession?: true;
};
export const SUMMARY_HISTORY_MAX = 4;

export type ThreadMeta = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  archivedAt?: string;
  rev: number;
  messageCount: number;
  openCards: number;
  busy: boolean;
  compactedMessages: number;
};

// What a session's own record says about the jobs it touched: a card that launched or steered a job. Only the card's own fields are
// used (kind, state, the job it names, the job id its confirmation produced); nothing is inferred from message text.
export type JobCardRef = { cardId: string; kind: "job_launch" | "job_steer"; state: CardState; createdAt: string; decidedAt?: string; job?: string; steerN?: number };
export type SessionFacts = { busy: boolean; titleSet: boolean; messageCount: number; lastMessageAt?: string; firstUser?: { at: string; text: string; chars: number }; jobCards?: JobCardRef[] };
// What session_read (src/sessions.ts) may see of one stored message: the conversational text and its identity, never the tool calls'
// arguments or outputs, cards, memory paths, error, accounting or fallback details. Only how many calls and cards there were is kept,
// so a reader knows something was left out.
// Photos are never readable through session_read: only how many a message had (`photos`, when there were any).
// `model`: the label of the model that wrote an assistant reply ("gpt-6.2-sol", or "fallback: <model>"), when ORBIT recorded one.
// Only the label: no reason, limit, cost or spend detail of a fallback.
export type TranscriptMessage = { id: string; role: "user" | "assistant"; at: string; text: string; status?: MessageStatus; toolCalls: number; cards: number; photos?: number; model?: string };
export const transcriptMessage = (m: ThreadMessage): TranscriptMessage => ({ id: m.id, role: m.role, at: m.at, text: typeof m.text === "string" ? m.text : "", ...(m.status ? { status: m.status } : {}), toolCalls: m.calls?.length ?? 0, cards: m.cards?.length ?? 0, ...(m.attachments?.length ? { photos: m.attachments.length } : {}), ...(m.role === "assistant" && validAnsweredBy(m.answeredBy) ? { model: modelLabel(m.answeredBy) } : {}) });

// A stored AnsweredBy as written by safePatch: a non-empty model string and only the two flags. Anything else (a hand-edited or
// damaged thread file) is treated as not recorded, never shown.
export const validAnsweredBy = (a: unknown): a is AnsweredBy =>
  typeof a === "object" && a !== null && typeof (a as AnsweredBy).model === "string" && (a as AnsweredBy).model.length > 0;
const MAX_MODEL_NAME_CHARS = 200;
const safeAnsweredBy = (a: unknown): AnsweredBy | undefined => {
  if (!validAnsweredBy(a)) return undefined;
  const model = maskText(a.model).replace(/\s+/g, " ").trim().slice(0, MAX_MODEL_NAME_CHARS);
  return model ? { model, ...(a.fallback === true ? { fallback: true as const } : {}), ...(a.mixed === true ? { mixed: true as const } : {}) } : undefined;
};

// The stored form of a message's photo references: ids and safe facts only, at most 10, in the order given.
export const safeAttachments = (refs: AttachmentRef[] | undefined): AttachmentRef[] | undefined =>
  refs?.length ? refs.slice(0, 10).map((r) => ({ id: r.id, type: r.type, bytes: r.bytes, width: r.width, height: r.height })) : undefined;
// A thread's transcript as of one moment. The store replaces a thread object on every change (copy on write), so the messages seen
// through one value never change under the reader. `readable` stops before the first reply still being written.
// A user message that carries photos, as photo discovery (src/photo-access.ts) sees it: identity, time, its text (the caption, already
// masked by the store) and the ordered attachment ids. Never the bytes.
export type PhotoMessage = { id: string; at: string; text: string; ids: string[] };
export const photoMessagesOf = (msgs: readonly ThreadMessage[]): PhotoMessage[] =>
  msgs.filter((m) => m.role === "user" && m.attachments?.length).map((m) => ({ id: m.id, at: m.at, text: typeof m.text === "string" ? m.text : "", ids: m.attachments!.map((a) => a.id) }));
// Discussion near a photo, for opt-in semantic photo search (src/photo-semantic.ts): Rai's next message after the one that carried the
// photo, if it is a plain completed user message with text and no photos of its own, sent within 30 minutes of the photo. Only Rai's own words: assistant replies are never
// used, because they may quote observation text that was later corrected or forgotten (docs/photo-semantic-search.md). Read-only.
export const PHOTO_DISCUSSION_WINDOW_MS = 30 * 60_000;
export const photoDiscussionOf = (msgs: readonly ThreadMessage[], messageId: string): { id: string; text: string } | undefined => {
  const i = msgs.findIndex((m) => m.id === messageId);
  if (i < 0) return undefined;
  const next = msgs.slice(i + 1).find((m) => m.role === "user");
  if (!next || next.status === "pending" || next.attachments?.length || typeof next.text !== "string" || !next.text.trim()) return undefined;
  // Only a follow-up sent soon after the photo is about it; a later message (for example a search for the photo) is not.
  if (!(Date.parse(next.at) - Date.parse(msgs[i]!.at) <= PHOTO_DISCUSSION_WINDOW_MS)) return undefined;
  return { id: next.id, text: next.text };
};
export type ThreadTranscript = { rev: number; updatedAt: string; archived: boolean; total: number; readable: number; inProgress: boolean; compacted: number; at(i: number): TranscriptMessage | undefined };

export function jobCardsOf(cards: Card[]): JobCardRef[] {
  const out: JobCardRef[] = [];
  for (const c of cards) {
    if (c.kind !== "job_launch" && c.kind !== "job_steer") continue;
    const job = c.kind === "job_launch" ? c.outcome?.jobId : (c.job ?? c.outcome?.jobId);
    out.push({ cardId: c.id, kind: c.kind, state: c.state, createdAt: c.createdAt, ...(c.decidedAt ? { decidedAt: c.decidedAt } : {}), ...(job ? { job } : {}), ...(typeof c.outcome?.steerN === "number" ? { steerN: c.outcome.steerN } : {}) });
  }
  return out;
}

// ---- the store -----------------------------------------------------------------------------------------------------

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isThreadId = (s: string) => ID.test(s);

export class ThreadError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// Shared with the Assistant's chunk store (src/assistant-store.ts).
export function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing left to clean
    }
    throw err;
  }
}

export type MessagePatch = Partial<Omit<ThreadMessage, "id" | "role" | "at" | "calls">>;

// The masking and bounds every message patch gets before it is stored. Shared with the Assistant's chunk store.
export function safePatch(patch: MessagePatch): MessagePatch {
  const safe = { ...patch };
  if (typeof safe.text === "string") safe.text = maskContent(safe.text).slice(0, MAX_MESSAGE_CHARS);
  if (typeof safe.error === "string") safe.error = maskText(safe.error).slice(0, 1000);
  if (Array.isArray(safe.accounting)) safe.accounting = safe.accounting.slice(0, 5).map((a) => maskText(String(a)).slice(0, 300));
  if (Array.isArray(safe.incomplete)) safe.incomplete = safe.incomplete.slice(0, 5).map((a) => maskText(String(a)).slice(0, 300));
  if ("answeredBy" in safe) {
    const a = safeAnsweredBy(safe.answeredBy);
    if (a) safe.answeredBy = a;
    else delete safe.answeredBy;
  }
  if (safe.reasoning) {
    const r = safe.reasoning;
    const line = (s: string, n: number) => maskText(String(s)).replace(/\s+/g, " ").trim().slice(0, n);
    safe.reasoning = { mode: r.mode, effort: r.effort, by: r.by, reason: line(r.reason, 200), runs: r.runs.slice(0, 5).map((x) => ({ status: x.status, models: x.models.slice(0, 2).map((m) => line(m, 100)), calls: x.calls, ms: x.ms })), ...(r.problem ? { problem: line(r.problem, 200) } : {}) };
  }
  if ("gallery" in safe) {
    const g = safeGalleries(safe.gallery);
    if (g?.length) safe.gallery = g;
    else delete safe.gallery;
  }
  return safe;
}

export type Threads = ReturnType<typeof threadStore>;

// `dir` undefined keeps threads in memory (tests, or a service without a state directory) and says so through `persisted`.
export function threadStore(dir: string | undefined, now: () => Date = () => new Date()) {
  const threads = new Map<string, Thread>();
  const cardIndex = new Map<string, string>();
  // The turn that holds each busy thread. Only that turn's own token frees it, so a turn that is already over can never clear
  // the busy flag of a newer one.
  const busy = new Map<string, symbol>();
  const problems: string[] = [];
  let noticeAcked: string | undefined;

  const index = (t: Thread) => {
    for (const c of t.cards) cardIndex.set(c.id, t.id);
  };
  const file = (id: string) => join(dir!, `${id}.json`);
  const metaFile = () => join(dir!, "meta.json");

  if (dir) {
    mkdirSync(dir, { recursive: true });
    try {
      noticeAcked = (JSON.parse(readFileSync(metaFile(), "utf8")) as { noticeAcked?: string }).noticeAcked;
    } catch {
      // no meta yet
    }
    for (const name of readdirSync(dir)) {
      const id = name.replace(/\.json$/, "");
      if (!name.endsWith(".json") || !ID.test(id)) continue;
      try {
        const t = JSON.parse(readFileSync(join(dir, name), "utf8")) as Thread;
        if (t.id !== id || !Array.isArray(t.messages)) throw new Error("not a thread");
        t.cards ??= [];
        // A reply that was being written when the process stopped will never finish: say so instead of showing "pending" forever.
        let changed = false;
        for (const m of t.messages) {
          if (m.status === "pending") {
            m.status = "interrupted";
            m.error = "ORBIT restarted before this reply finished.";
            changed = true;
          }
        }
        threads.set(id, t);
        index(t);
        if (changed) writeAtomic(file(id), JSON.stringify(t, null, 2));
      } catch (err) {
        // Never deleted or overwritten: the file is left for a person to look at.
        problems.push(`${name}: ${err instanceof Error ? err.message : "unreadable"}`);
      }
    }
  }

  const persist = (t: Thread) => {
    if (dir) writeAtomic(file(t.id), JSON.stringify(t, null, 2));
  };

  // Every change goes through here: a synchronous read-modify-write on a copy, written before it replaces the live one. No
  // await sits between the read and the write, so two requests cannot overwrite each other, and a failed write changes nothing.
  function mutate<R>(id: string, fn: (t: Thread) => R, touch = true): R {
    const current = threads.get(id);
    if (!current) throw new ThreadError(404, "No thread with that id.");
    const next = structuredClone(current);
    const result = fn(next);
    next.rev = current.rev + 1;
    if (touch) next.updatedAt = now().toISOString();
    persist(next);
    threads.set(id, next);
    index(next);
    return result;
  }

  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const autoTitle = (text: string) => {
    const t = clean(maskContent(text));
    return t.length > 60 ? `${t.slice(0, 59)}…` : t || DEFAULT_TITLE;
  };

  const meta = (t: Thread): ThreadMeta => ({
    id: t.id,
    title: t.title,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    archived: t.archived,
    archivedAt: t.archivedAt,
    rev: t.rev,
    messageCount: t.messages.length,
    openCards: t.cards.filter((c) => c.state === "open").length,
    busy: busy.has(t.id),
    compactedMessages: t.summary && hasContent(t.summary.text) ? t.summary.covers : 0,
  });

  return {
    persisted: Boolean(dir),
    problems: () => [...problems],
    meta,

    create(title?: string, o: { taskSession?: true } = {}): Thread {
      const at = now().toISOString();
      const given = typeof title === "string" ? clean(maskContent(title)).slice(0, MAX_TITLE) : "";
      const t: Thread = { schema: THREAD_SCHEMA, id: randomUUID(), title: given || DEFAULT_TITLE, titleSet: Boolean(given), createdAt: at, updatedAt: at, archived: false, rev: 1, messages: [], cards: [], ...(o.taskSession ? { taskSession: true as const } : {}) };
      persist(t);
      threads.set(t.id, t);
      return structuredClone(t);
    },

    // Newest activity first. Archived threads are only listed when asked for.
    list(includeArchived = false): ThreadMeta[] {
      return [...threads.values()]
        .filter((t) => includeArchived || !t.archived)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(meta);
    },

    get: (id: string): Thread | undefined => {
      const t = threads.get(id);
      return t ? structuredClone(t) : undefined;
    },

    rename(id: string, title: unknown): Thread {
      if (typeof title !== "string" || !clean(title)) throw new ThreadError(400, "A thread needs a title.");
      const next = clean(maskContent(title)).slice(0, MAX_TITLE);
      mutate(id, (t) => void ((t.title = next), (t.titleSet = true)));
      return this.get(id)!;
    },

    // Archiving only flips a flag. Messages, cards and summary stay, and the thread can be restored.
    archive(id: string, archived = true): Thread {
      if (archived && busy.has(id)) throw new ThreadError(409, "A reply is in progress in this thread. Archive it when the reply has finished.");
      mutate(id, (t) => {
        t.archived = archived;
        if (archived) t.archivedAt = now().toISOString();
        else delete t.archivedAt;
      });
      return this.get(id)!;
    },

    // ---- one turn ----
    // A thread runs one reply at a time. A second request while one is running is refused, not queued, so messages cannot interleave.
    // Returns the turn's token, or undefined when the thread is missing or already busy.
    tryBegin(id: string): symbol | undefined {
      if (!threads.has(id) || busy.has(id)) return undefined;
      const token = Symbol(id);
      busy.set(id, token);
      return token;
    },
    // Frees the thread only if `token` is the turn that holds it. Returns whether it did.
    end(id: string, token: symbol): boolean {
      if (busy.get(id) !== token) return false;
      busy.delete(id);
      return true;
    },
    // Whether `token` is still the turn that holds the thread.
    holds: (id: string, token: symbol) => busy.get(id) === token,
    isBusy: (id: string) => busy.has(id),

    appendUser(id: string, text: string, attachments?: AttachmentRef[], author?: "orbit-supervisor" | "orbit-wake", origin?: MessageOrigin): ThreadMessage {
      return mutate(id, (t) => {
        const refs = safeAttachments(attachments);
        const m: ThreadMessage = { id: randomUUID(), role: "user", at: now().toISOString(), text: maskContent(text).slice(0, MAX_MESSAGE_CHARS), ...(author ? { author } : {}), ...(origin === "web" || origin === "discord" ? { origin } : {}), ...(refs ? { attachments: refs } : {}) };
        t.messages.push(m);
        if (!t.titleSet && t.title === DEFAULT_TITLE) t.title = autoTitle(text);
        return m;
      });
    },

    // The assistant message exists (status "pending") from the moment the turn starts, and every tool call is added to it as
    // it completes, so a crash or a model error mid-turn leaves the calls that really happened on record.
    beginAssistant(id: string): string {
      return mutate(id, (t) => {
        const m: ThreadMessage = { id: randomUUID(), role: "assistant", at: now().toISOString(), text: "", status: "pending", calls: [] };
        t.messages.push(m);
        return m.id;
      });
    },

    addCall(id: string, messageId: string, call: StoredCall): void {
      mutate(id, (t) => {
        const m = t.messages.find((x) => x.id === messageId);
        if (!m) throw new ThreadError(404, "No such message.");
        (m.calls ??= []).push(maskCall(call));
      });
    },

    patchMessage(id: string, messageId: string, patch: MessagePatch): void {
      mutate(id, (t) => {
        const m = t.messages.find((x) => x.id === messageId);
        if (!m) throw new ThreadError(404, "No such message.");
        Object.assign(m, safePatch(patch));
      });
    },

    // ---- cards ----
    addCard(id: string, messageId: string, card: Card): void {
      mutate(id, (t) => {
        const m = t.messages.find((x) => x.id === messageId);
        if (!m) throw new ThreadError(404, "No such message.");
        t.cards.push(card);
        (m.cards ??= []).push(card.id);
      });
    },

    threadOfCard: (cardId: string): string | undefined => cardIndex.get(cardId),
    card(cardId: string): Card | undefined {
      const tid = cardIndex.get(cardId);
      const c = tid ? threads.get(tid)?.cards.find((x) => x.id === cardId) : undefined;
      return c ? structuredClone(c) : undefined;
    },

    // Compare-and-set on the card's state: succeeds for exactly one caller. This is the single-use guard the thread keeps beside
    // the proposal store's own take(); both must agree before anything runs.
    transitionCard(cardId: string, from: CardState, to: CardState, patch: Partial<Card> = {}): boolean {
      const tid = cardIndex.get(cardId);
      if (!tid) return false;
      return mutate(tid, (t) => {
        const c = t.cards.find((x) => x.id === cardId);
        if (!c || c.state !== from) return false;
        c.state = to;
        c.decidedAt = now().toISOString();
        Object.assign(c, patch);
        return true;
      });
    },

    // Fills in what a confirmation produced, once, after the card is already confirmed or refused.
    recordOutcome(cardId: string, outcome: NonNullable<Card["outcome"]>, state?: CardState): void {
      const tid = cardIndex.get(cardId);
      if (!tid) return;
      mutate(tid, (t) => {
        const c = t.cards.find((x) => x.id === cardId);
        if (!c || c.state === "open") return;
        c.outcome = { ...c.outcome, ...maskDeep(outcome) };
        if (state && (c.state === "confirmed" || c.state === "refused")) c.state = state;
      });
    },

    // ---- compaction ----
    // `error` records that the model summarizer failed and a mechanical digest was stored instead (summary.degraded says the same).
    // `expect`: compare-and-swap. The summary is stored only if the thread's current usable summary has that version (0: none) and covers
    // that many messages, and `check` (the source the new version was made from is unchanged) passes; otherwise 409 and nothing changes.
    setSummary(id: string, summary: Summary, error?: string, expect?: { version: number; covers: number; check?: (t: Thread) => boolean }): void {
      // Never replace messages with nothing: an empty (or only-invisible) summary is refused here, whatever the caller did.
      const text = maskContent(summary.text);
      if (!hasContent(text)) throw new ThreadError(500, "Refusing to store an empty summary: the messages it would replace stay as they are.");
      const current = threads.get(id);
      if (expect && current) {
        const cur = current.summary && hasContent(current.summary.text) ? current.summary : undefined;
        if ((cur?.version ?? 0) !== expect.version || (cur?.covers ?? 0) !== expect.covers || (expect.check && !expect.check(current)))
          throw new ThreadError(409, "This summary was made from an older state of the thread; it was not stored.");
      }
      mutate(id, (t) => {
        if (t.summary) t.summaryHistory = [...(t.summaryHistory ?? []), (({ ...x }) => x)(t.summary)].slice(-SUMMARY_HISTORY_MAX);
        t.summary = { ...summary, text };
        t.compaction = error ? { lastError: { at: now().toISOString(), detail: maskText(error).slice(0, 300) } } : {};
      });
    },
    setCompactionError(id: string, detail: string): void {
      mutate(id, (t) => void (t.compaction = { lastError: { at: now().toISOString(), detail: maskText(detail).slice(0, 300) } }), false);
    },

    // ---- read-only facts for the session registry (src/sessions.ts) ----
    // Bounded and side-effect free: no clone of the transcript, no write, no rev change. `excerpt` caps how much of the first user
    // message is returned (0 returns none); `cards` adds the cards that point at a job, with the evidence the card itself holds.
    sessionFacts(id: string, opts: { excerpt?: number; cards?: boolean } = {}): SessionFacts | undefined {
      const t = threads.get(id);
      if (!t) return undefined;
      const first = (opts.excerpt ?? 0) > 0 ? t.messages.find((m) => m.role === "user" && hasContent(m.text)) : undefined;
      return {
        busy: busy.has(id),
        titleSet: t.titleSet === true,
        messageCount: t.messages.length,
        lastMessageAt: t.messages.at(-1)?.at,
        ...(first ? { firstUser: { at: first.at, text: first.text.slice(0, opts.excerpt), chars: first.text.length } } : {}),
        ...(opts.cards ? { jobCards: jobCardsOf(t.cards) } : {}),
      };
    },

    // Read-only photo discovery (src/photo-access.ts): the thread's title, archive state and its user messages with photos. Nothing is
    // cloned in full or changed. Undefined for a thread that does not exist.
    photoSource(id: string): { title: string; archived: boolean; messages: PhotoMessage[] } | undefined {
      const t = threads.get(id);
      return t ? { title: t.title, archived: t.archived === true, messages: photoMessagesOf(t.messages) } : undefined;
    },

    // Rai's next message after a photo message (opt-in semantic photo search). Read-only.
    photoDiscussion(id: string, messageId: string): { id: string; text: string } | undefined {
      const t = threads.get(id);
      return t ? photoDiscussionOf(t.messages, messageId) : undefined;
    },

    // Whether a message of this thread still exists (photo observation sources, src/photo-observations.ts). Read-only.
    messageState(id: string, messageId: string): "present" | "gone" {
      return threads.get(id)?.messages.some((m) => m.id === messageId) ? "present" : "gone";
    },

    // Read-only transcript access for session_read (src/sessions.ts): one message projected at a time, nothing cloned in full,
    // written or counted as a change.
    sessionTranscript(id: string): ThreadTranscript | undefined {
      const t = threads.get(id);
      if (!t) return undefined;
      const msgs = t.messages;
      const pending = msgs.findIndex((m) => m.status === "pending");
      const readable = pending < 0 ? msgs.length : pending;
      return {
        rev: t.rev,
        updatedAt: t.updatedAt,
        archived: t.archived === true,
        total: msgs.length,
        readable,
        inProgress: pending >= 0,
        compacted: t.summary && hasContent(t.summary.text) ? t.summary.covers : 0,
        at: (i: number) => (Number.isInteger(i) && i >= 0 && i < readable ? transcriptMessage(msgs[i]!) : undefined),
      };
    },

    // ---- the one-time notice about the move to server-side threads ----
    notice: (): { id: string; text: string } | undefined => (noticeAcked ? undefined : { id: NOTICE_ID, text: NOTICE_TEXT }),
    ackNotice(): void {
      noticeAcked = now().toISOString();
      if (dir) writeAtomic(metaFile(), JSON.stringify({ noticeAcked }, null, 2));
    },
  };
}

export const NOTICE_ID = "server-threads-v1";
export const NOTICE_TEXT =
  "Chats are now saved on ORBIT's server and shared across your devices. Your earlier browser-only chat history was never stored by ORBIT, so it is not imported and cannot be recovered; start a new thread to continue.";
