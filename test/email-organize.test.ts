import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { calendarReader } from "../src/calendar.ts";
import { confirmPolicy, parseAutoConfirm } from "../src/confirm-policy.ts";
import { accountKeyOf, emailService } from "../src/email.ts";
import type { EmailService, EmailSummary } from "../src/email.ts";
import { LABEL_BATCH_MAX, ORGANIZE_DEFAULT_SCOPE } from "../src/email-labels.ts";
import { CollectRefusal, collectAll, collectedOf, labelBatches, ORGANIZE_BATCH_SIZE, ORGANIZE_PAGE_SIZE, ORGANIZE_QUERY, organizeTools } from "../src/email-organize.ts";
import { EMAIL_GROUP_AT, emailViewOf } from "../src/email-results.ts";
import { emailTools } from "../src/email-tools.ts";
import { integrationStore, resolveCalendars, resolveEmail } from "../src/integrations.ts";
import { jsonStore } from "../src/store.ts";
import { fakeImap } from "./helpers/fake-imap.ts";
import type { FakeMessage } from "./helpers/fake-imap.ts";
import { call, rig, say, scripted } from "./threads-fixture.ts";

// Organizing every unread message (docs/email-labels.md, "Organizing: every unread message"): email_list shows at most 25 per call,
// so the organize flow pages through all of them, proposes labels for every batch of up to 25, and reports the full total. The display
// threshold (16+ grouped) is presentation only. Synthetic mail only: an in-memory list or a fake Gmail IMAP server on a local socket.

/* eslint-disable @typescript-eslint/no-explicit-any */

const APP_PASSWORD = "wxyz".repeat(4);
const USER = "sam@example.com";
const KEY = accountKeyOf(USER);
const V = 930001;
const id = (uid: number) => `${V}.${uid}`;
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const env = { address: USER, read: true, draft: true, markRead: true, marker: "ORBIT" };

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

// An in-memory mail.list with the service's own paging rule (newest `limit` below `before`, `next` when older ones remain).
function memoryList(uids: number[], o: { validity?: (call: number) => number } = {}) {
  const calls: { limit: number; before?: number }[] = [];
  const list = async (query: string, limit: number, opt: { before?: number } = {}) => {
    calls.push({ limit, ...(opt.before !== undefined ? { before: opt.before } : {}) });
    const all = [...uids].sort((a, b) => a - b);
    const older = opt.before === undefined ? all : all.filter((u) => u < opt.before!);
    const page = older.slice(-limit);
    const validity = o.validity?.(calls.length) ?? V;
    const messages: EmailSummary[] = [...page].reverse().map((u) => ({ id: `${validity}.${u}`, from: "a@example.org", to: USER, subject: "s", date: "2026-12-09T09:00:00Z", unread: true }));
    return { query, total: all.length, messages, account: KEY, validity, ...(older.length > page.length && page.length ? { next: page[0] } : {}) };
  };
  return { mail: { list } as unknown as EmailService, calls };
}

// ---- collection: every page ---------------------------------------------------------------------------------------------------

test("collect: 26 unread messages take two pages and every one is collected", async () => {
  const m = memoryList(range(1, 26));
  const c = await collectAll(m.mail);
  assert.equal(c.ids.length, 26);
  assert.deepEqual(new Set(c.ids), new Set(range(1, 26).map(id)));
  assert.equal(c.pages, 2);
  assert.equal(c.total, 26);
  assert.equal(c.query, ORGANIZE_QUERY);
  assert.deepEqual(m.calls, [{ limit: 25 }, { limit: 25, before: 2 }], "the second page continues below the first page's oldest");
});

test("collect: 0, 1, 25, 60 and 1000 unread: always all of them, never only the first page", async () => {
  for (const n of [0, 1, 25, 60, 1000]) {
    const m = memoryList(range(1, n));
    const c = await collectAll(m.mail);
    assert.equal(c.ids.length, n, `${n} collected`);
    assert.equal(new Set(c.ids).size, n, "no duplicates");
    assert.equal(c.pages, Math.max(1, Math.ceil(n / ORGANIZE_PAGE_SIZE)));
  }
});

test("collect: a mailbox renumbered between pages stops it instead of mixing two numberings", async () => {
  const m = memoryList(range(1, 40), { validity: (n) => (n === 1 ? V : V + 1) });
  await assert.rejects(collectAll(m.mail), CollectRefusal);
});

test("batches: every id in exactly one batch of at most 25 (email_label_propose's cap)", () => {
  assert.equal(ORGANIZE_BATCH_SIZE, LABEL_BATCH_MAX);
  assert.deepEqual(labelBatches(range(1, 26).map(id)).map((b) => b.length), [25, 1]);
  assert.deepEqual(labelBatches(range(1, 60).map(id)).map((b) => b.length), [25, 25, 10]);
  assert.deepEqual(labelBatches([]), []);
  assert.deepEqual(labelBatches([id(1), id(1), id(2)]), [[id(1), id(2)]], "deduplicated");
  const all = labelBatches(range(1, 77).map(id)).flat();
  assert.deepEqual(all, range(1, 77).map(id));
});

// ---- the tool: the display threshold never caps collection --------------------------------------------------------------------

test("email_organize_collect: 15, 16 and 40 unread are all collected; 16+ only adds the presentation note", async () => {
  const run = async (n: number) => {
    const tool = organizeTools(memoryList(range(1, n)).mail).find((t) => t.name === "email_organize_collect")!;
    assert.equal(tool.readOnly, true);
    return ((await tool.run({}, {} as never)) as { value: Record<string, any> }).value;
  };
  const fifteen = await run(15);
  assert.equal(fifteen.collected, 15);
  assert.equal(fifteen.presentation, undefined);
  const sixteen = await run(EMAIL_GROUP_AT);
  assert.equal(sixteen.collected, 16, "grouping the reply does not drop anything");
  assert.match(String(sixteen.presentation), /grouped by Gmail label/);
  const forty = await run(40);
  assert.equal(forty.collected, 40);
  assert.deepEqual(forty.batches.map((b: string[]) => b.length), [25, 15]);
  assert.deepEqual(forty.batches.flat().sort(), range(1, 40).map(id).sort());
  assert.match(forty.note, /40 messages in 2 batches\. Read and propose labels for every batch/);
});

test("guidance: organize collects every unread message, batches of 25, and the display threshold limits nothing", () => {
  assert.match(ORGANIZE_DEFAULT_SCOPE, /email_organize_collect/);
  assert.match(ORGANIZE_DEFAULT_SCOPE, /however many there are/);
  assert.match(ORGANIZE_DEFAULT_SCOPE, /never limits how many are organized/);
  const d = organizeTools(memoryList([]).mail)[0]!.description;
  assert.match(d, /EVERY message/);
  assert.match(d, /for EVERY batch/);
  assert.match(d, /Never stop after the first page or the first batch/);
});

// ---- the summary: the full total ------------------------------------------------------------------------------------------------

const added = (applied: string[], uids: number[]) => ({ kind: "email_labels", state: "confirmed", action: "add", outcome: { httpStatus: 200, labels: { changed: uids.length, already: 0 }, applied, account: KEY, messageIds: uids.map(id) } });
const collectOut = (n: number) => JSON.stringify({ ok: true, provenance: "live", source: "gmail (read-only)", result: { query: ORGANIZE_QUERY, account: KEY, collected: n, pages: Math.ceil(n / 25), batchSize: 25, batches: labelBatches(range(1, n).map(id)) } });

test("summary: labels added across every batch count every message, and the collected total is shown", () => {
  const calls = [{ callId: "c_c", name: "email_organize_collect", ok: true, output: collectOut(40) }];
  assert.equal(collectedOf(calls), 40);
  const v = emailViewOf(calls, [added(["Receipts"], range(1, 25)), added(["Receipts"], range(26, 40))], env);
  assert.equal(v.labelsAdded!.messages, 40, "both batches, not only the first 25");
  assert.equal(v.labelsAdded!.processed, 40);
  const part = emailViewOf(calls, [added(["Receipts"], range(1, 25))], env);
  assert.equal(part.labelsAdded!.messages, 25);
  assert.equal(part.labelsAdded!.processed, 40, "of 40 collected");
  const none = emailViewOf([], [added(["Receipts"], range(1, 3))], env);
  assert.equal(none.labelsAdded!.processed, undefined, "no collection, nothing claimed");
});

// ---- the mail service: the cursor is additive -----------------------------------------------------------------------------------

const msg = (uid: number, seen = false): FakeMessage => ({
  uid,
  seen,
  raw: `From: SYNTH-SENDER-${uid} <s${uid}@example.org>\r\nTo: ${USER}\r\nSubject: SYNTH-SUBJECT-${uid}\r\nDate: Wed, 09 Dec 2026 09:${String(uid % 60).padStart(2, "0")}:00 -0800\r\nMessage-ID: <org${uid}@mail.example>\r\n\r\nHello\r\n`,
  labels: ["\\Inbox"],
});

async function mailbox(messages: FakeMessage[]) {
  const fake = await fakeImap({ user: USER, pass: APP_PASSWORD, validity: V, messages, labels: ["Receipts", "Clients"] });
  servers.push(fake);
  const dir = mkdtempSync(join(tmpdir(), "email-organize-"));
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: USER, password: APP_PASSWORD }, "test");
  const mail = emailService(() => resolveEmail(store), { connect: () => connect(fake.port, "127.0.0.1"), deadlineMs: 3000 });
  return { fake, dir, store, mail };
}

test("service: pages of 25 over IMAP reach all 40 unread (read mail left out); email_list's output is unchanged", async () => {
  const m = await mailbox([...range(1, 40).map((u) => msg(u)), ...range(41, 45).map((u) => msg(u, true))]);
  const first = await m.mail.list(ORGANIZE_QUERY, 25);
  assert.equal(first.messages.length, 25);
  assert.equal(first.next, 16, "older unread remain");
  const second = await m.mail.list(ORGANIZE_QUERY, 25, { before: first.next });
  assert.deepEqual(second.messages.map((x) => x.id).sort(), range(1, 15).map(id).sort());
  assert.equal(second.next, undefined, "nothing older");
  const c = await collectAll(m.mail);
  assert.deepEqual(c.ids.sort(), range(1, 40).map(id).sort());
  // The email_list tool: the same 25 newest, and no paging fields of its own.
  const listed = ((await emailTools(m.mail)[0]!.run({ query: ORGANIZE_QUERY, limit: 25 }, {} as never)) as { value: Record<string, any> }).value;
  assert.equal(listed.shown, 25);
  assert.equal(listed.total, 40);
  assert.deepEqual(Object.keys(listed).filter((k) => ["next", "validity", "before"].includes(k)), []);
  await assert.rejects(m.mail.list(ORGANIZE_QUERY, 25, { before: 0 }), /before must be a message UID/);
  assert.deepEqual(m.fake.stores, [], "reading writes nothing");
});

// ---- end to end: 30 unread, every one labelled ----------------------------------------------------------------------------------

test("server: organizing 30 unread collects both pages, proposes both batches, labels all 30 and reports 30", async () => {
  const m = await mailbox(range(1, 30).map((u) => msg(u)));
  const calendar = calendarReader(() => resolveCalendars(m.store, {}), { fetch: (async () => new Response("")) as typeof fetch });
  const batches = labelBatches(range(1, 30).reverse().map(id));
  const model = scripted([
    { text: "", calls: [call("email_organize_collect", {}, "c_collect")] },
    { text: "", calls: batches.map((b, i) => call("email_labels", { message_ids: b }, `c_labels_${i}`)) },
    { text: "", calls: batches.map((b, i) => call("email_label_propose", { op: "add", labels: ["Receipts"], message_ids: b }, `c_prop_${i}`)) },
    say("Organized all 30 unread emails."),
  ]);
  const confirmations = confirmPolicy({ config: parseAutoConfirm({}), store: jsonStore(undefined, `auto-${Math.random()}`, { launches: [] as string[] }) });
  const x = rig({ dir: m.dir, model, extra: () => ({ role: "admin", labelNamespace: "ORBIT", integrations: { store: m.store, calendar, email: m.mail }, confirmations }) });
  try {
    const sent = await x.api("/assistant/messages", "POST", { text: "Organize my inbox" });
    assert.ok(sent.status < 300, JSON.stringify(sent.data).slice(0, 300));
    const seen = JSON.stringify(model.seen);
    assert.match(seen, /email_organize_collect/, "the tool is offered");
    assert.match(seen, /\\"collected\\":30/, "the model was given all 30");
    assert.deepEqual(batches.map((b) => b.length), [25, 5]);
    const chunk = (await x.api("/assistant")).data.assistant.chunks.at(-1);
    const cards = chunk.cards.filter((c: any) => c.kind === "email_labels");
    assert.equal(cards.length, 2, "one card per batch");
    assert.deepEqual(cards.flatMap((c: any) => c.outcome?.messageIds ?? []).sort(), range(1, 30).map(id).sort(), "every message labelled");
    const summary = chunk.messages.filter((x: any) => x.role === "assistant").map((x: any) => x.labelsAdded).find(Boolean);
    assert.ok(summary, "the labels-added summary is shown");
    assert.equal(summary.messages, 30);
    assert.equal(summary.processed, 30);
    assert.equal(summary.grouped, true, "30 is shown grouped; that changed nothing about how many were labelled");
    // Gmail itself: one label STORE per message across both batches (Receipts and the ORBIT marker in one STORE each).
    const touched = new Set(m.fake.stores.flatMap((s) => (s.match(/UID STORE ([\d,]+)/)?.[1] ?? "").split(",")).filter(Boolean).map(Number));
    assert.deepEqual([...touched].sort((a, b) => a - b), range(1, 30));
  } finally {
    x.close();
  }
});

// ---- the page --------------------------------------------------------------------------------------------------------------------

let playwright: any;
try {
  playwright = createRequire(import.meta.url)("playwright");
} catch {
  /* skipped below */
}
const skip = playwright ? false : "Playwright is not installed here; browser checks skipped";
const emailJs = readFileSync(new URL("../src/web/email.js", import.meta.url), "utf8");

test("page: the summary says 'N of M' when fewer were labelled than collected, and the plain count otherwise", { skip }, async () => {
  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><meta charset=utf-8><body><main id=out></main></body>");
    await page.addScriptTag({ content: emailJs });
    const title = async (message: unknown) =>
      page.evaluate((mm: any) => {
        const mk = (tag: string, props: any, ...kids: any[]) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
        const out = document.getElementById("out")!;
        out.replaceChildren(...(globalThis as any).orbitEmail.parts(mm, mk, { id: "assistant", refresh() {} }).map((p: any) => p.build()));
        return out.querySelector(".emlabels .emtitle")?.textContent;
      }, message);
    const calls = [{ callId: "c_c", name: "email_organize_collect", ok: true, output: collectOut(40) }];
    assert.equal(await title({ id: "m1", ...emailViewOf(calls, [added(["Receipts"], range(1, 25))], env) }), 'Added the label "Receipts" to 25 of 40 emails.');
    assert.equal(await title({ id: "m2", ...emailViewOf(calls, [added(["Receipts"], range(1, 25)), added(["Receipts"], range(26, 40))], env) }), 'Added the label "Receipts" to 40 emails.');
  } finally {
    await browser.close();
  }
});
