import assert from "node:assert/strict";
import { withSurfaces } from "./helpers/surface-page.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { cardSurface } from "../src/a2ui.ts";
import { calendarReader } from "../src/calendar.ts";
import { SETTLED_LABEL_CHANNEL_TEXT, settledChannelCard } from "../src/channel-cards.ts";
import { confirmPolicy, parseAutoConfirm } from "../src/confirm-policy.ts";
import { accountKeyOf, emailService } from "../src/email.ts";
import { gmailLabelLink, gmailMarkReadLink, gmailSearchLink, GMAIL_ORIGIN, labelsAddedOf } from "../src/email-results.ts";
import { integrationStore, resolveCalendars, resolveEmail } from "../src/integrations.ts";
import { placeSettledCards, settledDetailCard } from "../src/post-details.ts";
import { jsonStore } from "../src/store.ts";
import type { Card } from "../src/threads.ts";
import { fakeImap } from "./helpers/fake-imap.ts";
import type { FakeMessage } from "./helpers/fake-imap.ts";
import { serveWebAsset } from "./helpers/web-assets.ts";
import { call, rig, say, scripted } from "./threads-fixture.ts";
import { playwrightReady } from "./helpers/browser.ts";

// Settled Gmail label-change cards (docs/email-results.md, "Settled label changes"), the "Labels added" summary ("Labels added") and
// the "Open in Gmail" wording ("Gmail links"): on the server for both install roles (thread views, the Assistant, AG-UI, channels),
// and on the page in a real browser (A2UI and classic cards, polls, reloads, the pending-to-settled transition). Synthetic data only;
// a fake Gmail IMAP server on a local socket, never a real mailbox.

/* eslint-disable @typescript-eslint/no-explicit-any */

// Synthetic and built at run time, so no key-shaped literal is committed.
const APP_PASSWORD = "wxyz".repeat(4);
const USER = "casey@example.com";
const VALIDITY = 910001;
const id = (uid: number) => `${VALIDITY}.${uid}`;
const msg = (uid: number, subject: string, labels: string[] = ["\\Inbox"]): FakeMessage => ({
  uid,
  raw: `From: Sender ${uid} <s${uid}@example.org>\r\nTo: ${USER}\r\nSubject: ${subject}\r\nDate: Fri, 27 Nov 2026 10:0${uid % 10}:00 -0800\r\nMessage-ID: <lc${uid}@mail.example>\r\n\r\nHello\r\n`,
  labels,
});
const LABELS = ["Clients", "Big Clients", "Work/Projects"];

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

// One reply that proposes two label changes (each run automatically by the default confirmation policy when `auto`).
async function stack(o: { role: "admin" | "standard"; auto: boolean; storeRefuse?: number[]; calls?: ReturnType<typeof call>[] }) {
  const fake = await fakeImap({ user: USER, pass: APP_PASSWORD, validity: VALIDITY, messages: [msg(101, "Quarterly plan"), msg(102, "Invoice"), msg(103, "Kickoff")], labels: LABELS, ...(o.storeRefuse ? { storeRefuse: o.storeRefuse } : {}) });
  servers.push(fake);
  const dir = mkdtempSync(join(tmpdir(), "label-cards-"));
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: USER, password: APP_PASSWORD }, "test");
  const mail = emailService(() => resolveEmail(store), { connect: () => connect(fake.port, "127.0.0.1"), deadlineMs: 3000 });
  const calendar = calendarReader(() => resolveCalendars(store, {}), { fetch: (async () => new Response("")) as typeof fetch });
  const calls = o.calls ?? [
    call("email_label_propose", { op: "add", labels: ["Big Clients"], message_ids: [id(101), id(102)] }, "c_big"),
    call("email_label_propose", { op: "add", labels: ["Work/Projects"], message_ids: [id(103)] }, "c_work"),
  ];
  const model = scripted([{ text: "", calls }, say("I added the labels.")]);
  const confirmations = o.auto ? confirmPolicy({ config: parseAutoConfirm({}), store: jsonStore(undefined, `auto-${Math.random()}`, { launches: [] as string[] }) }) : undefined;
  const x = rig({ dir, model, extra: () => ({ role: o.role, labelNamespace: "ORBIT", integrations: { store, calendar, email: mail }, ...(confirmations ? { confirmations } : {}) }) });
  return { x, fake, model };
}
const lastReply = (messages: any[]) => [...messages].reverse().find((m: any) => m.role === "assistant");
const assistantReply = async (x: Awaited<ReturnType<typeof stack>>["x"]) => {
  const v = (await x.api("/assistant")).data.assistant;
  const chunk = v.chunks.at(-1);
  return { v, chunk, reply: lastReply(chunk.messages) };
};

// ---- server: the Assistant, auto-applied label cards ------------------------------------------------------------------------------

test("assistant, admin: two auto-applied label cards are settled, marked for Details, and the reply lists both labels with links", async () => {
  const { x, fake } = await stack({ role: "admin", auto: true });
  const sent = await x.api("/assistant/messages", "POST", { text: "Label these" });
  assert.ok(sent.status < 300, JSON.stringify(sent.data).slice(0, 300));
  assert.ok(fake.stores.length >= 2, "both changes ran");
  const { chunk, reply } = await assistantReply(x);
  const labels = chunk.cards.filter((c: any) => c.kind === "email_labels");
  assert.equal(labels.length, 2);
  for (const c of labels) {
    assert.equal(c.state, "confirmed");
    assert.equal(c.decidedBy, "auto");
    assert.equal(c.details, true, "drawn only inside the post's Details");
  }
  assert.deepEqual(reply.cards, labels.map((c: any) => c.id), "the admin keeps the references for Details");
  assert.equal(reply.text, "I added the labels.");
  const s = reply.labelsAdded;
  assert.deepEqual(s.labels.map((l: any) => l.name), ["Big Clients", "Work/Projects"], "one entry per label; the automatic ORBIT marker is not listed");
  assert.equal(s.messages, 3);
  assert.equal(s.note, undefined);
  const [big, work] = s.labels.map((l: any) => new URL(l.gmail.url));
  for (const u of [big, work]) {
    assert.equal(u.origin, GMAIL_ORIGIN);
    assert.equal(u.searchParams.get("authuser"), USER, "the connected account, never a guess");
  }
  assert.equal(big.hash, "#label/Big+Clients", "a label with a space");
  assert.equal(work.hash, "#label/Work%2FProjects", "a nested label");
  x.close();
});

test("assistant, standard install: settled label cards and every reference are never sent; the summary and text stay", async () => {
  const { x, fake } = await stack({ role: "standard", auto: true });
  await x.api("/assistant/messages", "POST", { text: "Label these" });
  assert.ok(fake.stores.length >= 2);
  const { v, chunk, reply } = await assistantReply(x);
  assert.deepEqual(chunk.cards, []);
  assert.ok(!reply.cards || reply.cards.length === 0);
  const body = JSON.stringify(v);
  assert.doesNotMatch(body, /email_labels|Add Gmail labels|decidedBy|"digest"/, "no settled card data anywhere in the response");
  assert.deepEqual(reply.labelsAdded.labels.map((l: any) => l.name), ["Big Clients", "Work/Projects"]);
  assert.equal(reply.text, "I added the labels.");
  // The paged history route carries the same chunk view.
  assert.doesNotMatch(JSON.stringify((await x.api("/assistant/history")).data), /email_labels|Add Gmail labels/);
  x.close();
});

// ---- server: chat sessions, AG-UI, and the pending-to-settled transition ----------------------------------------------------------

for (const role of ["admin", "standard"] as const) {
  test(`AG-UI (${role}): a run whose label cards were applied automatically sends no card activity, interrupt or card reference`, async () => {
    const { x, fake } = await stack({ role, auto: true });
    const t = await x.create("Inbox");
    const run = await x.api("/agui", "POST", { threadId: t.id, runId: "run-1", messages: [{ id: "u1", role: "user", content: "Label these" }] });
    const events = String(run.data.raw ?? JSON.stringify(run.data));
    assert.match(events, /RUN_STARTED/);
    assert.match(events, /RUN_FINISHED/);
    assert.match(events, /I added the labels\./, "the reply's text is sent");
    assert.ok(fake.stores.length >= 2);
    assert.doesNotMatch(events, /a2ui-surface|ACTIVITY_SNAPSHOT|Add Gmail labels|"interrupt"/, "no card is mirrored: AG-UI has no admin-only disclosure");
    if (role === "admin") {
      // The admin's page view still has them, for Details. Only the admin's tool-call diagnostics (as before) may name a proposal.
      const ids = (await x.api(`/threads/${t.id}`)).data.thread.cards.filter((c: any) => c.kind === "email_labels").map((c: any) => c.id);
      assert.equal(ids.length, 2);
      const nonDiagnostic = events.split("\n").filter((l) => l.startsWith("data:") && !/TOOL_CALL_/.test(l)).join("\n");
      for (const cid of ids) assert.ok(!nonDiagnostic.includes(cid), "no card event names a settled label card");
    } else {
      assert.doesNotMatch(events, /TOOL_CALL_|proposalId|email_labels/, "a non-admin gets no diagnostics and no card reference at all");
    }
    x.close();
  });
}

test("pending to settled (no automatic policy): a waiting card is inline and actionable for a standard owner; once confirmed it is gone", async () => {
  const { x, fake } = await stack({ role: "standard", auto: false, calls: [call("email_label_propose", { op: "add", labels: ["Big Clients"], message_ids: [id(101)] }, "c1")] });
  const t = await x.create("Inbox");
  const turn = await x.send(t.id, "Label this one");
  const card = turn.data.thread.cards.at(-1);
  assert.equal(card.state, "open");
  assert.equal(card.details, undefined, "a waiting card is not moved");
  assert.deepEqual(lastReply(turn.data.thread.messages).cards, [card.id]);
  assert.equal(lastReply(turn.data.thread.messages).labelsAdded, undefined, "nothing is added yet");
  assert.deepEqual(fake.stores, []);
  const ok = await x.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(ok.data.applied, ["Big Clients"]);
  const view = (await x.api(`/threads/${t.id}`)).data.thread;
  assert.doesNotMatch(JSON.stringify(view), new RegExp(card.id), "removed with every reference");
  assert.deepEqual(lastReply(view.messages).labelsAdded.labels.map((l: any) => l.name), ["Big Clients"]);
  x.close();
});

test("pending to settled, admin: the confirmed card stays in the view for Details only", async () => {
  const { x } = await stack({ role: "admin", auto: false, calls: [call("email_label_propose", { op: "add", labels: ["Clients"], message_ids: [id(102)] }, "c1")] });
  const t = await x.create("Inbox");
  const card = (await x.send(t.id, "Label this one")).data.thread.cards.at(-1);
  assert.equal(card.details, undefined);
  assert.equal((await x.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest })).status, 200);
  const view = (await x.api(`/threads/${t.id}`)).data.thread;
  const settled = view.cards.find((c: any) => c.id === card.id);
  assert.deepEqual([settled.state, settled.details], ["confirmed", true]);
  assert.deepEqual(lastReply(view.messages).labelsAdded.labels.map((l: any) => [l.name, new URL(l.gmail.url).hash]), [["Clients", "#label/Clients"]]);
  x.close();
});

test("partial failure: only labels Gmail shows are linked, and the note says plainly what didn't happen", async () => {
  const some = await stack({ role: "standard", auto: true, storeRefuse: [102], calls: [call("email_label_propose", { op: "add", labels: ["Big Clients"], message_ids: [id(101), id(102)] }, "c1")] });
  await some.x.api("/assistant/messages", "POST", { text: "Label these" });
  const a = (await assistantReply(some.x)).reply.labelsAdded;
  assert.deepEqual(a.labels.map((l: any) => l.name), ["Big Clients"]);
  assert.equal(a.messages, 1);
  assert.equal(a.note, "1 email couldn't be labelled. Check it in Gmail, or ask me to try again.");
  assert.doesNotMatch(a.note, /STORE|UID|IMAP|proposal|digest/i, "everyday words, no internals");
  some.x.close();

  const none = await stack({ role: "standard", auto: true, storeRefuse: [101, 102], calls: [call("email_label_propose", { op: "add", labels: ["Big Clients"], message_ids: [id(101), id(102)] }, "c1")] });
  await none.x.api("/assistant/messages", "POST", { text: "Label these" });
  const b = (await assistantReply(none.x)).reply.labelsAdded;
  assert.deepEqual(b.labels, [], "no link for a label Gmail does not show");
  assert.equal(b.note, "2 emails couldn't be labelled. Check them in Gmail, or ask me to try again.");
  none.x.close();
});

// ---- units -----------------------------------------------------------------------------------------------------------------------

const DIGEST = "sha256:" + "cd".repeat(32);
const labelCard = (cid: string, state: Card["state"], extra: Partial<Card> = {}): Card => ({
  id: cid, kind: "email_labels", state, createdAt: "2026-12-06T06:00:00Z", expiresAt: "2999-01-01T00:00:00Z", action: "add",
  summary: "SYNTH-LABEL-SUMMARY", display: { account: "ca…@example.com (the connected Gmail account)" }, digest: DIGEST, ...extra,
});

test("units: only a settled email_labels card goes to Details; non-admins lose it and its references; other kinds untouched", () => {
  assert.equal(settledDetailCard({ kind: "email_labels", state: "open" }), false);
  for (const st of ["confirmed", "cancelled", "expired", "refused"]) assert.equal(settledDetailCard({ kind: "email_labels", state: st }), true, st);
  for (const k of ["email_mark_read", "email_send", "vault_edit", "job_launch"]) assert.equal(settledDetailCard({ kind: k, state: "confirmed" }), false, k);
  const cards = [labelCard("l1", "confirmed"), labelCard("l2", "open"), { ...labelCard("v1", "confirmed"), kind: "vault_edit" as const }];
  const messages = [{ id: "m1", cards: ["l1", "l2", "v1"] }, { id: "m2" }];
  const admin = placeSettledCards(cards, messages, true);
  assert.deepEqual(admin.cards.map((c) => [c.id, c.details]), [["l1", true], ["l2", undefined], ["v1", undefined]]);
  assert.deepEqual(admin.messages, messages);
  const other = placeSettledCards(cards, messages, false);
  assert.deepEqual(other.cards.map((c) => c.id), ["l2", "v1"]);
  assert.deepEqual(other.messages, [{ id: "m1", cards: ["l2", "v1"] }, { id: "m2" }]);
  // A channel keeps one neutral line for a settled label card, never its data.
  const ch = settledChannelCard(labelCard("l1", "confirmed"));
  assert.deepEqual(ch, { id: "l1", kind: "email_labels", text: SETTLED_LABEL_CHANNEL_TEXT, buttons: [] });
  assert.doesNotMatch(ch.text, /SYNTH|digest|@/);
});

test("units: label links are exact and account-bound; another account gets names only; removals and open cards add nothing", () => {
  const key = accountKeyOf(USER);
  assert.equal(gmailLabelLink(USER, "Big Clients").url, `${GMAIL_ORIGIN}/mail/?authuser=casey%40example.com#label/Big+Clients`);
  assert.equal(new URL(gmailLabelLink(USER, "Work/Sub Team").url!).hash, "#label/Work%2FSub+Team");
  assert.equal(new URL(gmailLabelLink(USER, "A+B & C").url!).hash, "#label/A%2BB+%26+C");
  assert.equal(gmailLabelLink(undefined, "Clients").url, undefined, "no address, no link");
  const done = (cid: string, applied: string[], extra: Partial<Card["outcome"]> = {}) => labelCard(cid, "confirmed", { outcome: { httpStatus: 200, labels: { changed: 2, already: 0 }, applied, account: key, ...extra } });
  const one = labelsAddedOf([done("a", ["Clients"])], USER)!;
  assert.deepEqual(one.labels.map((l) => [l.name, l.gmail?.kind]), [["Clients", "label"]]);
  const many = labelsAddedOf([done("a", ["Clients", "Big Clients"]), done("b", ["Clients", "Work/Projects"])], USER)!;
  assert.deepEqual(many.labels.map((l) => l.name), ["Clients", "Big Clients", "Work/Projects"], "one per distinct label");
  assert.equal(many.messages, 4);
  const elsewhere = labelsAddedOf([done("a", ["Clients"])], "someone@example.com")!;
  assert.deepEqual(elsewhere.labels, [{ name: "Clients" }], "a different connected account: the name, no link (no Mark as Read either)");
  assert.deepEqual(many.labels.map((l) => l.markRead), [
    `${GMAIL_ORIGIN}/mail/u/0/#search/label%3AClients`,
    `${GMAIL_ORIGIN}/mail/u/0/#search/label%3A%22Big%20Clients%22`,
    `${GMAIL_ORIGIN}/mail/u/0/#search/label%3AWork%2FProjects`,
  ], "every linked label has its Mark as Read search; Open in Gmail is kept");
  assert.ok(many.labels.every((l) => l.gmail?.kind === "label"));
  assert.equal(labelsAddedOf([labelCard("o", "open")], USER), undefined);
  assert.equal(labelsAddedOf([{ ...done("r", ["Clients"]), action: "remove" }], USER), undefined, "removals show no summary");
  assert.equal(labelsAddedOf([labelCard("old", "confirmed", { outcome: { httpStatus: 200, labels: { changed: 1 } } })], USER), undefined, "a card stored before this existed");
  const notMade = labelsAddedOf([done("c", [], { labels: { changed: 0, notCreated: 1, notAttempted: 1 } })], USER)!;
  assert.match(notMade.note!, /^A new label couldn't be made, so it wasn't added\. 1 email couldn't be labelled\./);
});

test("units: the Mark as Read link is Gmail's search for exactly that label, URL-encoded", () => {
  const at = (name: string) => gmailMarkReadLink(name);
  // Plain names and the brief's example.
  assert.equal(at("Clients"), "https://mail.google.com/mail/u/0/#search/label%3AClients");
  assert.equal(at("ORBIT/Newsletters"), "https://mail.google.com/mail/u/0/#search/label%3AORBIT%2FNewsletters");
  // Special characters are encoded; a space makes the name one quoted term.
  assert.equal(at("Work/Sub Team"), "https://mail.google.com/mail/u/0/#search/label%3A%22Work%2FSub%20Team%22");
  assert.equal(at("A+B&C"), "https://mail.google.com/mail/u/0/#search/label%3AA%2BB%26C");
  assert.equal(at("Café #1?"), "https://mail.google.com/mail/u/0/#search/label%3A%22Caf%C3%A9%20%231%3F%22");
  assert.equal(at('Say "hi"\\'), "https://mail.google.com/mail/u/0/#search/label%3A%22Say%20hi%22", "quotes and backslashes dropped");
  assert.equal(at(""), undefined);
  assert.equal(at(' "" '), undefined);
  // Always on Gmail's own origin, with the label search in the hash and nothing else.
  const u = new URL(at("ORBIT/Newsletters")!);
  assert.equal(u.origin, GMAIL_ORIGIN);
  assert.equal(u.pathname, "/mail/u/0/");
  assert.equal(u.search, "");
  assert.equal(decodeURIComponent(u.hash), "#search/label:ORBIT/Newsletters");
});

test("units: the Gmail search fallback URL is unchanged by the new label", () => {
  const l = gmailSearchLink(USER, "rfc822msgid:x@mail.example");
  assert.equal(l.url, `${GMAIL_ORIGIN}/mail/?authuser=casey%40example.com#search/rfc822msgid%3Ax%40mail.example`);
  assert.equal(l.kind, "search");
});

// ---- the page, in a real browser -------------------------------------------------------------------------------------------------

let playwright: any;
try {
  playwright = playwrightReady(createRequire(import.meta.url));
} catch {
  /* skipped below */
}
const skip = playwright ? false : "Playwright is not installed here; browser checks skipped";

const html = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");
const scripts: Record<string, string> = Object.fromEntries(["a2ui.js"].map((f) => [`/${f}`, readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8")]));
const PLAIN = "44444444-4444-4444-8444-444444444444";
const KEY = accountKeyOf(USER);
const SEARCH_URL = `${GMAIL_ORIGIN}/mail/?authuser=casey%40example.com#search/rfc822msgid%3Ax%40mail.example`;
const GROUP_URL = `${GMAIL_ORIGIN}/mail/?authuser=casey%40example.com#search/label%3Aclients`;
const viewCard = (c: Card, details = false) => ({ ...c, a2ui: cardSurface(c), ...(details ? { details: true } : {}) });
const settled = (cid: string, applied: string[]) => labelCard(cid, "confirmed", { decidedBy: "auto", autoWhy: "a label change in your own mailbox, which can be undone", decidedAt: "2026-12-06T06:00:02Z", outcome: { httpStatus: 200, labels: { changed: 1 }, applied, account: KEY } });
const summary = {
  labels: [
    { name: "Big Clients", gmail: gmailLabelLink(USER, "Big Clients"), markRead: gmailMarkReadLink("Big Clients") },
    { name: "Work/Projects", gmail: gmailLabelLink(USER, "Work/Projects"), markRead: gmailMarkReadLink("Work/Projects") },
  ],
  messages: 3,
};
const emailResult = {
  kind: "group", key: "call-g", provider: "gmail-imap", account: KEY, untrusted: "Sender names and subjects are other people's text.", query: "label:clients", total: 2, unreadIds: [],
  search: { kind: "search", url: GROUP_URL, search: "label:clients", verified: false },
  items: [
    { id: "910001.101", from: "A <a@example.org>", subject: "Hello", when: "Mon", unread: false, gmail: { kind: "search", url: SEARCH_URL, search: "rfc822msgid:x@mail.example", verified: false } },
    { id: "910001.102", from: "B <b@example.org>", subject: "Stale", when: "Tue", unread: false, gmail: { kind: "search", search: "rfc822msgid:y@mail.example", verified: false } },
  ],
  capabilities: { show: true, draftReply: true, markRead: false, openInGmail: true },
};

let admin = true;
let assistant: any;
let thread: any;
let confirmBody: any;
const confirms: string[] = [];
function assistantView() {
  const cards = admin ? [viewCard(settled("L1", ["Big Clients"]), true), viewCard(settled("L2", ["Work/Projects"]), true), viewCard(labelCard("P1", "open"))] : [viewCard(labelCard("P1", "open"))];
  return {
    session: { schema: 1, id: "assistant", createdAt: "2026-12-01T00:00:00Z" }, title: "Assistant", persisted: true, problems: [], busy: false, rev: 1, archivedChunks: 0,
    chunks: [
      { seq: 1, id: "c1", createdAt: "2026-12-06T06:00:00Z", state: "complete", cards, messages: [
        { id: "u1", role: "user", at: "2026-12-06T06:00:00Z", text: "Label my client mail" },
        { id: "r1", role: "assistant", at: "2026-12-06T06:00:05Z", text: "I added the labels.", status: "done", provenance: "live", source: "model/x", ...(admin ? { cards: ["L1", "L2"], calls: [{ callId: "c_big", name: "email_label_propose", arguments: "{}", ok: true, summary: "proposed", outputChars: 10 }] } : {}), labelsAdded: summary, email: [emailResult] },
        { id: "u2", role: "user", at: "2026-12-06T06:01:00Z", text: "And this one?" },
        { id: "r2", role: "assistant", at: "2026-12-06T06:01:05Z", text: "Waiting for you.", status: "done", provenance: "live", source: "model/x", cards: ["P1"], ...(admin ? { calls: [] } : {}) },
      ] },
    ],
    next: { included: [{ seq: 1, form: "full", chars: 10 }], omitted: [], historyChars: 10 },
    budgets: { unit: "characters", activeChars: 32000, chunkMaxChars: 12000, contextChars: 52000, notesMaxChars: 12000 },
  };
}
function reset(o: { admin?: boolean } = {}) {
  admin = o.admin ?? true;
  confirms.length = 0;
  confirmBody = { labels: { changed: 1 }, applied: ["Clients"], account: KEY, verified: true, message: "SYNTH-TECHNICAL Gmail shows it (read back)." };
  assistant = assistantView();
  thread = { id: PLAIN, title: "Plain", rev: 1, busy: false, archived: false, diagnostics: admin,
    cards: [viewCard(labelCard("T1", "open"))],
    messages: [
      { id: "tu", role: "user", at: "2026-12-06T06:00:00Z", text: "label it" },
      { id: "ta", role: "assistant", at: "2026-12-06T06:00:05Z", text: "Proposed a label.", status: "done", provenance: "live", source: "model/x", cards: ["T1"], calls: [] },
    ] };
}
// The thread after T1 was confirmed: the admin keeps it for Details; anyone else gets no card and no reference. Both get the summary.
function settleThread() {
  const s = labelCard("T1", "confirmed", { decidedAt: "2026-12-06T06:02:00Z", outcome: { httpStatus: 200, labels: { changed: 1 }, applied: ["Clients"], account: KEY } });
  thread.cards = admin ? [viewCard(s, true)] : [];
  thread.messages[1] = { ...thread.messages[1], cards: admin ? ["T1"] : [], labelsAdded: { labels: [{ name: "Clients", gmail: gmailLabelLink(USER, "Clients") }], messages: 1 } };
  thread.rev++;
}
reset();

const server = createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  const json = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/" || url.pathname === "/sessions" || url.pathname.startsWith("/sessions/")) { res.writeHead(200, { "content-type": "text/html" }); return res.end(html); }
  if (serveWebAsset(url.pathname, res)) return;
  if (scripts[url.pathname]) { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(scripts[url.pathname]); }
  if (url.pathname === "/status") return json(200, { ports: [{ port: "model", state: "live" }] });
  if (url.pathname === "/notifications") return json(200, { inbox: [] });
  if (url.pathname === "/model/login") return json(403, { error: "no" });
  if (url.pathname === "/chat/proposals") return json(200, { proposals: [] });
  const m = url.pathname.match(/^\/chat\/proposals\/([\w-]+)\/confirm$/);
  if (m && req.method === "POST") {
    confirms.push(m[1]!);
    if (m[1] === "T1") settleThread();
    return json(200, confirmBody);
  }
  if (url.pathname === "/jobs") return json(200, { jobs: [] });
  if (url.pathname === "/threads") return json(200, { threads: [{ id: PLAIN, title: "Plain", archived: false, rev: thread.rev, busy: false, openCards: 1, messageCount: thread.messages.length }], notice: null });
  // Each reply carries its results as A2UI surfaces, as the server's views do (the page draws results from them).
  if (url.pathname === `/threads/${PLAIN}`) return json(200, { thread: withSurfaces(thread) });
  if (url.pathname === "/assistant") return json(200, { assistant: withSurfaces(assistant) });
  json(404, { error: "not found" });
});

let browser: any, context: any, page: any, base = "";
before(async () => {
  if (skip) return;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await playwright.chromium.launch();
});
after(async () => { await browser?.close(); server.close(); });

async function open(hash: string, o: { cards?: "classic" | "a2ui"; width?: number } = {}) {
  await context?.close();
  context = await browser.newContext({ viewport: { width: o.width ?? 1000, height: 900 }, locale: "en-US" });
  if (o.cards) await context.addInitScript((v: string) => { try { localStorage.setItem("orbit.cards", v); } catch { /* none */ } }, o.cards);
  page = await context.newPage();
  page.on("pageerror", (e: Error) => { throw e; });
  await page.goto(`${base}${hash}`);
  const sel = hash.startsWith("#chat") ? "#log" : "#alog";
  await page.waitForFunction((s: string) => document.querySelectorAll(`${s} .msg`).length >= 2, sel);
  return sel;
}
const placement = (sel: string, cid: string): Promise<string> => page.evaluate(([s, c]: string[]) => {
  const n = document.querySelector(`${s} [data-card="${c}"]`);
  if (!n) return "missing";
  const d = n.closest("details.mfoot") as HTMLDetailsElement | null;
  return d ? (d.open ? "details-open" : "details-closed") : "inline";
}, [sel, cid]);
const replyRow = (sel: string, text: string) => page.locator(`${sel} .msg`, { hasText: text }).first();

for (const mode of ["a2ui", "classic"] as const) {
  test(`browser (${mode}, admin): an Assistant reply's auto-applied label cards are only in its closed Details; the summary links stay in view`, { skip }, async () => {
    reset();
    const sel = await open("#assistant", { cards: mode, width: 375 });
    await page.waitForSelector(`${sel} [data-card="L1"]`, { state: "attached" });
    assert.deepEqual([await placement(sel, "L1"), await placement(sel, "L2")], ["details-closed", "details-closed"]);
    assert.equal(await page.isVisible(`${sel} [data-card="L1"]`), false);
    assert.equal(await page.$$eval(`${sel} .taskcue`, (x: Element[]) => x.length), 0, "a settled card asks for nothing");
    // The waiting card of the next reply is untouched: inline, with its buttons.
    const pending = page.locator(`${sel} .cardwrap`).filter({ hasNot: page.locator("xpath=ancestor::details") });
    assert.equal(await page.$$eval(`${sel} .cardwrap`, (ns: Element[]) => ns.filter((n) => !n.closest("details")).length), 1);
    assert.equal(await pending.first().locator("button", { hasText: /Change labels|Confirm/ }).first().isVisible(), true);
    // The summary: in the normal flow, visible, one link per label.
    const row = replyRow(sel, "I added the labels.");
    const box = row.locator(".a2ui-result", { hasText: "Labels added" });
    assert.equal(await box.isVisible(), true);
    assert.equal(await box.evaluate((e: Element) => e.closest("details") === null), true);
    assert.equal(await box.locator(".a2ui-text").first().textContent(), "Added to 3 emails.");
    // A link in a row is named with its row, so a list of links read aloud says which label each one belongs to.
    const links = await box.locator("a").evaluateAll((as: HTMLAnchorElement[]) => as.map((a) => [a.textContent, a.getAttribute("aria-label"), a.href, a.target, a.rel]));
    assert.deepEqual(links, [
      ["Open in Gmail", "Big Clients — Open in Gmail", `${GMAIL_ORIGIN}/mail/?authuser=casey%40example.com#label/Big+Clients`, "_blank", "noopener noreferrer"],
      ["Mark as Read", "Big Clients — Mark as Read", `${GMAIL_ORIGIN}/mail/u/0/#search/label%3A%22Big%20Clients%22`, "_blank", "noopener noreferrer"],
      ["Open in Gmail", "Work/Projects — Open in Gmail", `${GMAIL_ORIGIN}/mail/?authuser=casey%40example.com#label/Work%2FProjects`, "_blank", "noopener noreferrer"],
      ["Mark as Read", "Work/Projects — Mark as Read", `${GMAIL_ORIGIN}/mail/u/0/#search/label%3AWork%2FProjects`, "_blank", "noopener noreferrer"],
    ]);
    assert.deepEqual(await box.locator(".a2ui-rows > .a2ui-column > .a2ui-text:first-child").allTextContents(), ["Big Clients", "Work/Projects"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, "no sideways scroll on a phone");
    // Opening Details shows the cards there; the summary stays where it is. A poll keeps the reader's choice.
    await row.locator(":scope > details.mfoot > summary").click();
    assert.deepEqual([await placement(sel, "L1"), await placement(sel, "L2")], ["details-open", "details-open"]);
    assert.equal(await box.isVisible(), true);
    assistant = assistantView();
    assistant.rev++;
    await page.evaluate("aload(true)");
    assert.equal(await placement(sel, "L1"), "details-open");
    // A reload starts closed again.
    const again = await open("#assistant", { cards: mode });
    await page.waitForSelector(`${again} [data-card="L2"]`, { state: "attached" });
    assert.deepEqual([await placement(again, "L1"), await placement(again, "L2")], ["details-closed", "details-closed"]);
    assert.equal(await page.locator(`${again} .a2ui-result`, { hasText: "Labels added" }).isVisible(), true);
  });
}

test("browser (non-admin): no settled label card, no reference and no Details for it; the summary links are visible", { skip }, async () => {
  reset({ admin: false });
  const sel = await open("#assistant");
  await page.waitForSelector(`${sel} .a2ui-result`);
  assert.equal(await page.$$eval(`${sel} [data-card="L1"], ${sel} [data-card="L2"]`, (x: Element[]) => x.length), 0);
  const row = replyRow(sel, "I added the labels.");
  assert.equal(await row.locator("details.mfoot [data-card], details.mfoot .cardwrap").count(), 0, "nothing of the card in Details either");
  assert.equal(await row.locator(".a2ui-result", { hasText: "Labels added" }).locator("a").count(), 4, "Open in Gmail and Mark as Read per label");
  assert.doesNotMatch(await row.textContent(), /SYNTH-LABEL-SUMMARY|digest|Add Gmail labels/);
  // The waiting card stays actionable for the owner.
  assert.equal(await page.$$eval(`${sel} .cardwrap`, (ns: Element[]) => ns.filter((n) => !n.closest("details")).length), 1);
});

for (const mode of ["a2ui", "classic"] as const) {
  test(`browser (${mode}): pending to settled: Confirm leaves only a short answer, and the card never shows inline again`, { skip }, async () => {
    reset();
    const sel = await open(`#chat/${PLAIN}`, { cards: mode });
    await page.waitForSelector(`${sel} .cardwrap`);
    assert.equal(await page.$eval(`${sel} .cardwrap`, (e: Element) => e.closest("details") === null), true, "a waiting card is inline");
    // From here on, record any card node that lands outside a Details disclosure.
    await page.evaluate((s: string) => {
      (window as any).__inline = 0;
      (window as any).__said = "";
      new MutationObserver((recs) => {
        for (const r of recs) for (const n of Array.from(r.addedNodes)) {
          if (!(n instanceof HTMLElement)) continue;
          if (/Done\./.test(n.textContent ?? "")) (window as any).__said += n.textContent;
          const hits = [n, ...Array.from(n.querySelectorAll(".cardwrap, [data-card]"))].filter((x) => x.matches(".cardwrap, [data-card]") && x.isConnected && !x.closest("details") && /T1|Gmail label/.test(x.textContent ?? "") && !x.querySelector(".pactions"));
          (window as any).__inline += hits.length;
        }
      }).observe(document.querySelector(s)!, { childList: true, subtree: true });
    }, sel);
    await page.locator(`${sel} .cardwrap button`, { hasText: /Change labels|Confirm/ }).first().click();
    // The answer is drawn at once; the refresh that follows may replace it with the summary below.
    await page.waitForFunction(() => /Done\. Your Gmail labels are updated\./.test((window as any).__said));
    assert.deepEqual(confirms, ["T1"]);
    assert.doesNotMatch(await page.evaluate(() => (window as any).__said), /SYNTH-TECHNICAL|Add Gmail labels|SYNTH-LABEL-SUMMARY/, "only the short answer, no card body or technical detail");
    // The refresh moves the card into the post's closed Details and shows the summary.
    await page.evaluate(`loadThread(${JSON.stringify(PLAIN)}, true)`);
    await page.waitForSelector(`${sel} [data-card="T1"]`, { state: "attached" });
    assert.equal(await placement(sel, "T1"), "details-closed");
    const added = page.locator(`${sel} .a2ui-result`, { hasText: "Labels added" });
    assert.equal(await added.locator(".a2ui-text").first().textContent(), "Added to 1 email.");
    assert.deepEqual(await added.locator(".a2ui-rows > .a2ui-column > .a2ui-text:first-child").allTextContents(), ["Clients"]);
    assert.equal(await page.evaluate(() => (window as any).__inline), 0, "no settled card was drawn inline at any point");
  });
}

test("browser: a non-admin's settled card is simply gone after Confirm", { skip }, async () => {
  reset({ admin: false });
  const sel = await open(`#chat/${PLAIN}`, { cards: "classic" });
  await page.waitForSelector(`${sel} .cardwrap`);
  await page.locator(`${sel} .cardwrap button`, { hasText: /Confirm/ }).first().click();
  await page.evaluate(`loadThread(${JSON.stringify(PLAIN)}, true)`);
  await page.waitForSelector(`${sel} .a2ui-result`);
  assert.equal(await page.$$eval(`${sel} .cardwrap, ${sel} [data-card]`, (x: Element[]) => x.length), 0);
  assert.equal(await page.$$eval(`${sel} details.mfoot .proposal, ${sel} details.mfoot .a2ui-card`, (x: Element[]) => x.length), 0);
});

test("browser: every Gmail navigation link says Open in Gmail; the search fallback keeps its URL and says it searches", { skip }, async () => {
  reset();
  const sel = await open("#assistant");
  await page.waitForSelector(`${sel} .a2ui-result a`);
  const res = page.locator(`${sel} .a2ui-result`).first();
  const group = res.locator("a", { hasText: "Open this search in Gmail" });
  assert.equal(await group.getAttribute("href"), GROUP_URL, "a group's search link");
  const item = res.locator(".a2ui-rows a").first();
  assert.equal(await item.textContent(), "Open in Gmail");
  assert.equal(await item.getAttribute("href"), SEARCH_URL, "the same account-bound search URL as before");
  assert.equal(await item.getAttribute("aria-label"), "Hello — Open in Gmail");
  assert.equal(await page.$$eval(`${sel} .a2ui-result a`, (as: Element[]) => as.filter((a) => /Search in Gmail|Open search in Gmail/.test(a.textContent ?? "")).length), 0);
  // No trusted link: the exact search to paste into Gmail, as text, and no link at all for that message.
  const second = res.locator(".a2ui-rows > .a2ui-column").nth(1);
  assert.match(await second.textContent(), /Gmail search: rfc822msgid:y@mail\.example/);
  assert.equal(await second.locator("a").count(), 0);
});
