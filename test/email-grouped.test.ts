import assert from "node:assert/strict";
import { A2UI_JS, drawSurfaces, surfacesOf } from "./helpers/surface-page.ts";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { calendarReader } from "../src/calendar.ts";
import { confirmPolicy, parseAutoConfirm } from "../src/confirm-policy.ts";
import { accountKeyOf, emailService } from "../src/email.ts";
import type { EmailService } from "../src/email.ts";
import { compactEmailResult, EMAIL_GROUP_AT, emailResultsOf, emailViewOf, groupByLabel, isCategoryLabel, labelMembershipOf, labelsAddedOf, pinAction } from "../src/email-results.ts";
import type { EmailResult, LabelMembership } from "../src/email-results.ts";
import { emailTools } from "../src/email-tools.ts";
import { integrationStore, resolveCalendars, resolveEmail } from "../src/integrations.ts";
import { jsonStore } from "../src/store.ts";
import type { Card } from "../src/threads.ts";
import { fakeImap } from "./helpers/fake-imap.ts";
import type { FakeMessage } from "./helpers/fake-imap.ts";
import { call, rig, say, scripted } from "./threads-fixture.ts";
import { playwrightReady } from "./helpers/browser.ts";

// Large email results grouped by label (docs/email-results.md, "Large results"): 15 or fewer distinct messages keep their rows; 16 or
// more are label groups only (name and count, an "Untagged" count when labels were read and none applies, a note when they were not
// read), with no message rows, senders or subjects, for a search result and for the inbox-organization summary. Synthetic mail only:
// a fake Gmail IMAP server on a local socket, never a real mailbox.

/* eslint-disable @typescript-eslint/no-explicit-any */

// Synthetic and built at run time, so no key-shaped literal is committed.
const APP_PASSWORD = "qrst".repeat(4);
const USER = "robin@example.com";
const KEY = accountKeyOf(USER);
const V = 920001;
const id = (uid: number) => `${V}.${uid}`;
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const env = { address: USER, read: true, draft: true, markRead: true, marker: "ORBIT" };

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

// A stored email_list output with these uids (SYNTH- senders and subjects, so a leak is easy to spot).
const listOut = (uids: number[]) => JSON.stringify({ ok: true, provenance: "live", source: "gmail (read-only)", result: { query: "in:inbox", total: uids.length, shown: uids.length, account: KEY, messages: uids.map((u) => ({ id: id(u), when: "Mon, Dec 7, 9:00 AM", from: `SYNTH-SENDER-${u} <s${u}@example.org>`, subject: `SYNTH-SUBJECT-${u}`, unread: u % 2 === 0, messageId: `g${u}@mail.example` })) } });
const labelsOut = (rows: [number, string[]][]) => JSON.stringify({ ok: true, provenance: "live", source: "gmail (read-only)", result: { labels: [], messages: rows.map(([u, labels]) => ({ id: id(u), from: `SYNTH-SENDER-${u}`, subject: `SYNTH-SUBJECT-${u}`, date: "", labels })) } });
const listed = (uids: number[]) => emailResultsOf([{ callId: "c_list", name: "email_list", ok: true, output: listOut(uids) }], env)[0]!;
const membership = (rows: [number, string[], boolean][]): LabelMembership => new Map(rows.map(([u, labels, full]) => [id(u), { full, labels: new Set(labels) }]));
const added = (cid: string, applied: string[], uids: number[], extra: Partial<NonNullable<Card["outcome"]>> = {}) => ({ kind: "email_labels", state: "confirmed", action: "add", outcome: { httpStatus: 200, labels: { changed: uids.length, already: 0 }, applied, account: KEY, messageIds: uids.map(id), ...extra } });
const leaks = (x: unknown) => /SYNTH-(SENDER|SUBJECT)/.test(JSON.stringify(x));

// ---- the threshold, on one result -------------------------------------------------------------------------------------------------

test("threshold: 15 distinct messages keep their individual rows; 16 become label groups with no rows, senders or subjects", () => {
  assert.equal(EMAIL_GROUP_AT, 16);
  const all = membership(range(101, 116).map((u) => [u, [u <= 108 ? "Clients" : "Receipts"], true]));
  const fifteen = compactEmailResult(listed(range(101, 115)), all, env);
  assert.equal(fifteen.items.length, 15);
  assert.equal(fifteen.grouped, undefined);
  assert.deepEqual(fifteen.capabilities, { show: true, draftReply: true, markRead: true, openInGmail: true }, "unchanged");
  assert.ok(leaks(fifteen), "15 or fewer: the existing individual presentation");

  const full = listed(range(101, 116));
  const sixteen = compactEmailResult(full, all, env);
  assert.deepEqual(sixteen.items, [], "no per-message rows");
  assert.equal(leaks(sixteen), false, "no sender or subject anywhere in the result");
  assert.deepEqual(sixteen.grouped!.groups.map((g) => [g.name, g.count]), [["Clients", 8], ["Receipts", 8]]);
  assert.equal(sixteen.grouped!.messages, 16);
  assert.equal(sixteen.capabilities.show, false, "no row, so no Show");
  assert.equal(sixteen.capabilities.draftReply, false, "no row, so no Draft reply");
  assert.equal(sixteen.capabilities.markRead, true, "the group action stays");
  assert.deepEqual(sixteen.unreadIds, full.unreadIds, "pinned to the same ids as before");
  assert.equal(new URL(sixteen.grouped!.groups[0]!.gmail!.url!).hash, "#label/Clients", "each group keeps its Gmail label link");
  assert.equal(sixteen.search!.url, full.search!.url, "the result's own search link is kept");
  // The server's action checks still use the full result: compaction is for the page only.
  assert.equal(pinAction([full], { key: "c_list", account: KEY, ids: full.unreadIds, scope: "unread" }).ids.length, 8);
});

test("threshold: counted on distinct message ids, never on summed group counts", () => {
  // 10 messages, each under two labels: the groups sum to 20, but only 10 messages are covered, so the rows stay.
  const two = membership(range(101, 110).map((u) => [u, ["Clients", "Receipts"], true]));
  const r = listed(range(101, 110));
  assert.equal(compactEmailResult(r, two, env).grouped, undefined);
  // The same 15 ids listed twice are still 15 messages.
  const doubled: EmailResult = { ...listed(range(101, 115)) };
  doubled.items = [...doubled.items, ...doubled.items];
  assert.equal(compactEmailResult(doubled, new Map(), env).grouped, undefined);
  const g = groupByLabel([...range(101, 116), ...range(101, 116)].map(id), two);
  assert.equal(g.messages, 16, "deduplicated");
  assert.deepEqual(g.groups.map((x) => [x.name, x.count]), [["Clients", 10], ["Receipts", 10]], "each message once per group, under each of its labels");
  assert.equal(g.unknown, 6);
});

test("groups: multi-label, untagged only when labels were read, unknown otherwise; marker and system labels are never groups", () => {
  const m = membership([
    [101, ["Clients", "Receipts"], true], // both groups
    [102, ["Clients"], true],
    [103, ["ORBIT"], true], // only the assistant marker: untagged
    [104, [], true], // read, none of the owner's labels: untagged
    [105, ["\\Inbox", "[Gmail]/Starred", "Nova"], true], // system-shaped and the other built-in marker: untagged
    [106, ["Receipts"], false], // known to have Receipts (a confirmed add), other labels unknown
    [107, ["ORBIT"], false], // only the marker known: not untagged, unknown
  ]);
  const g = groupByLabel([101, 102, 103, 104, 105, 106, 107, 108].map(id), m, { marker: "ORBIT" });
  assert.deepEqual(g.groups.map((x) => [x.name, x.count]), [["Clients", 2], ["Receipts", 2]]);
  assert.equal(g.untagged, 3);
  assert.equal(g.unknown, 2, "107 (only the marker known) and 108 (never read) are not claimed untagged");
  assert.equal(g.messages, 8);
  for (const n of ["ORBIT", "orbit", "Nova", "INBOX", "\\Inbox", "[Gmail]/Sent Mail", "CATEGORY/Promotions", "Starred"]) assert.equal(isCategoryLabel(n, "ORBIT"), false, n);
  for (const n of ["Clients", "ORBIT/Needs reply", "Work/Projects", "Inbox zero"]) assert.equal(isCategoryLabel(n, "ORBIT"), true, n);
  // Nothing read at all: every message is unknown, never untagged, and no label is invented.
  const none = groupByLabel(range(101, 120).map(id), new Map());
  assert.deepEqual(none, { messages: 20, groups: [], unknown: 20 });
});

test("membership: from this reply's email_labels reads and confirmed adds in the same account only", () => {
  const calls = [
    { callId: "c_l", name: "email_labels", ok: true, output: labelsOut([[101, ["Clients"]], [102, []]]) },
    { callId: "c_bad", name: "email_labels", ok: false, output: labelsOut([[103, ["Nope"]]]) },
  ];
  const cards = [added("a", ["Receipts"], [101, 104]), added("o", ["Elsewhere"], [105], { account: "0123456789abcdef" }), { ...added("r", ["Removed"], [106]), action: "remove" }, { ...added("p", ["Pending"], [107]), state: "open" }];
  const m = labelMembershipOf(calls, cards, KEY);
  assert.deepEqual([...m.keys()].sort(), [id(101), id(102), id(104)]);
  assert.deepEqual([...m.get(id(101))!.labels].sort(), ["Clients", "Receipts"]);
  assert.equal(m.get(id(101))!.full, true);
  assert.equal(m.get(id(102))!.full, true);
  assert.equal(m.get(id(104))!.full, false, "an add says which labels it has, not that it has no others");
});

// ---- "Labels added" (the inbox-organization summary) --------------------------------------------------------------------------------

test("labels added: covered messages are distinct across batches; 15 keep the plain list, 16 add per-label counts", () => {
  // Two batches that overlap on 5 messages: 10 + 10 summed, 15 covered.
  const fifteen = labelsAddedOf([added("a", ["Receipts"], range(101, 110)), added("b", ["Clients"], range(106, 115))], USER, { marker: "ORBIT" })!;
  assert.equal(fifteen.messages, 15, "not the sum of each batch");
  assert.equal(fifteen.grouped, undefined);
  assert.deepEqual(fifteen.labels.map((l) => [l.name, l.count]), [["Receipts", undefined], ["Clients", undefined]], "the existing presentation");

  const sixteen = labelsAddedOf([added("a", ["Receipts"], range(101, 110)), added("b", ["Clients", "Receipts"], range(106, 116))], USER, { marker: "ORBIT" })!;
  assert.equal(sixteen.messages, 16);
  assert.equal(sixteen.grouped, true);
  assert.deepEqual(sixteen.labels.map((l) => [l.name, l.count]), [["Receipts", 16], ["Clients", 11]], "deduplicated within a label; a message counts under each of its labels");
  assert.equal(new URL(sixteen.labels[0]!.gmail!.url!).hash, "#label/Receipts", "label links are kept");
  assert.deepEqual(sixteen.labels.map((l) => l.markRead), ["https://mail.google.com/mail/u/0/#search/label%3AReceipts", "https://mail.google.com/mail/u/0/#search/label%3AClients"], "a Mark as Read search per label group");
  // A label explicitly asked for that is the marker is still not a group once grouped.
  const marker = labelsAddedOf([added("a", ["ORBIT", "Receipts"], range(101, 116))], USER, { marker: "ORBIT" })!;
  assert.deepEqual(marker.labels.map((l) => l.name), ["Receipts"]);
  // Older cards without ids: their own counts (nothing to deduplicate against), as before.
  const legacy = labelsAddedOf([{ kind: "email_labels", state: "confirmed", action: "add", outcome: { labels: { changed: 9 }, applied: ["Receipts"], account: KEY } }, added("b", ["Clients"], range(101, 107))], USER)!;
  assert.equal(legacy.messages, 16);
  assert.deepEqual(legacy.labels.map((l) => [l.name, l.count]), [["Receipts", 9], ["Clients", 7]]);
});

test("view: a reply's large list and its label cards are grouped together; a single read is never grouped", () => {
  const uids = range(101, 120);
  const calls = [
    { callId: "c_list", name: "email_list", ok: true, output: listOut(uids) },
    { callId: "c_labels", name: "email_labels", ok: true, output: labelsOut(uids.map((u) => [u, u <= 104 ? ["Clients"] : u === 118 ? ["ORBIT"] : []])) },
    { callId: "c_read", name: "email_read", ok: true, output: JSON.stringify({ ok: true, result: { id: id(101), account: KEY, from: "SYNTH-SENDER-101", subject: "SYNTH-SUBJECT-101", date: "", unread: true, messageId: "g101@mail.example", text: "x" } }) },
  ];
  const cards = [added("a", ["Big Clients"], range(101, 110)), added("b", ["Work/Projects"], range(108, 117))];
  const v = emailViewOf(calls, cards, env);
  const [group, one] = v.email;
  assert.deepEqual(group!.items, []);
  assert.deepEqual(group!.grouped!.groups.map((g) => [g.name, g.count]), [["Big Clients", 10], ["Work/Projects", 10], ["Clients", 4]]);
  assert.equal(group!.grouped!.untagged, 3, "118 (only the marker), 119, 120");
  assert.equal(group!.grouped!.unknown, undefined);
  assert.equal(leaks(group), false);
  assert.equal(one!.kind, "message", "the explicitly read message keeps its detail");
  assert.equal(one!.items[0]!.subject, "SYNTH-SUBJECT-101");
  assert.equal(v.labelsAdded!.messages, 17, "101-117 once each, not 20");
  assert.equal(v.labelsAdded!.grouped, true);
  assert.deepEqual(v.labelsAdded!.labels.map((l) => [l.name, l.count]), [["Big Clients", 10], ["Work/Projects", 10]]);
});

// ---- the companion reply: the model is told not to list every email ------------------------------------------------------------

test("email_list: a result of 16 or more tells the model to summarize instead of listing; 15 or fewer say nothing new", async () => {
  const fake = (n: number) => ({ list: async (query: string) => ({ query, total: n, account: KEY, messages: range(1, n).map((u) => ({ id: id(u), date: "2026-12-07T17:00:00Z", from: "a@example.org", subject: "s", unread: false })) }) }) as unknown as EmailService;
  const run = async (n: number) => (await emailTools(fake(n))[0]!.run({ limit: n }, {} as never)) as { value: Record<string, unknown> };
  assert.equal((await run(15)).value.presentation, undefined);
  assert.match(String((await run(16)).value.presentation), /grouped by Gmail label .*Do not list every email/);
});

// ---- the inbox-organization flow, end to end on the server -------------------------------------------------------------------------

const msg = (uid: number, labels: string[]): FakeMessage => ({
  uid,
  raw: `From: SYNTH-SENDER-${uid} <s${uid}@example.org>\r\nTo: ${USER}\r\nSubject: SYNTH-SUBJECT-${uid}\r\nDate: Mon, 07 Dec 2026 09:${String(uid % 60).padStart(2, "0")}:00 -0800\r\nMessage-ID: <go${uid}@mail.example>\r\n\r\nHello\r\n`,
  labels: ["\\Inbox", ...labels],
});

test("server: an organization in two overlapping batches records message ids, counts each email once and shows only groups", async () => {
  const fake = await fakeImap({ user: USER, pass: APP_PASSWORD, validity: V, messages: range(101, 120).map((u) => msg(u, u <= 104 ? ["Clients"] : [])), labels: ["Clients", "Big Clients", "Work/Projects"] });
  servers.push(fake);
  const dir = mkdtempSync(join(tmpdir(), "email-grouped-"));
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: USER, password: APP_PASSWORD }, "test");
  const mail = emailService(() => resolveEmail(store), { connect: () => connect(fake.port, "127.0.0.1"), deadlineMs: 3000 });
  const calendar = calendarReader(() => resolveCalendars(store, {}), { fetch: (async () => new Response("")) as typeof fetch });
  const model = scripted([
    { text: "", calls: [call("email_list", { limit: 20 }, "c_list"), call("email_labels", { message_ids: range(101, 120).map(id) }, "c_labels")] },
    { text: "", calls: [call("email_label_propose", { op: "add", labels: ["Big Clients"], message_ids: range(101, 110).map(id) }, "c_big"), call("email_label_propose", { op: "add", labels: ["Work/Projects"], message_ids: range(108, 117).map(id) }, "c_work")] },
    say("Sorted your inbox."),
  ]);
  const confirmations = confirmPolicy({ config: parseAutoConfirm({}), store: jsonStore(undefined, `auto-${Math.random()}`, { launches: [] as string[] }) });
  const x = rig({ dir, model, extra: () => ({ role: "admin", labelNamespace: "ORBIT", integrations: { store, calendar, email: mail }, confirmations }) });
  try {
    const sent = await x.api("/assistant/messages", "POST", { text: "Organize my inbox" });
    assert.ok(sent.status < 300, JSON.stringify(sent.data).slice(0, 300));
    // The model was told to summarize, not list.
    const seen = JSON.stringify(model.seen);
    assert.match(seen, /grouped by Gmail label/);
    const chunk = (await x.api("/assistant")).data.assistant.chunks.at(-1);
    const replies = chunk.messages.filter((m: any) => m.role === "assistant");
    const withList = replies.find((m: any) => m.email?.length);
    assert.ok(withList, "the list result is in the view");
    const group = withList.email[0];
    assert.deepEqual(group.items, [], "no email rows");
    assert.deepEqual(group.grouped.groups.map((g: any) => [g.name, g.count]), [["Big Clients", 10], ["Work/Projects", 10], ["Clients", 4]], "the ORBIT marker Gmail now shows is never a group");
    assert.equal(group.grouped.untagged, 3, "118-120: labels read, none of the owner's");
    assert.equal(leaks(withList.email), false, "no sender or subject in the grouped result");
    const summary = replies.map((m: any) => m.labelsAdded).find(Boolean);
    assert.ok(summary, "the labels-added summary is shown");
    assert.equal(summary.messages, 17, "101-117 once each, not 10 + 10");
    assert.equal(summary.grouped, true);
    assert.deepEqual(summary.labels.map((l: any) => [l.name, l.count]), [["Big Clients", 10], ["Work/Projects", 10]]);
    // The cards recorded which messages Gmail showed the labels on: ids only.
    const ids = chunk.cards.filter((c: any) => c.kind === "email_labels").map((c: any) => c.outcome?.messageIds);
    assert.deepEqual(ids, [range(101, 110).map(id), range(108, 117).map(id)]);
    // Gmail itself: only the requested labels and the marker were written, nothing else.
    assert.equal(fake.stores.length, 20);
  } finally {
    x.close();
  }
});

// ---- the page, in a real browser -------------------------------------------------------------------------------------------------

let playwright: any;
try {
  playwright = playwrightReady(createRequire(import.meta.url));
} catch {
  /* skipped below */
}
const skip = playwright ? false : "Playwright is not installed here; browser checks skipped";

test("page: a grouped result and a grouped summary draw label rows with counts, never email rows; 15 still draw rows", { skip }, async () => {
  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    await page.setContent("<!doctype html><meta charset=utf-8><body><main id=out></main></body>");
    await page.addScriptTag({ content: A2UI_JS });
    const draw = (message: Parameters<typeof surfacesOf>[0]) => drawSurfaces(page, surfacesOf(message));
    // A result's rows: each row's line, then its small supporting text.
    const rows = (nth: number) => page.locator(".a2ui-result").nth(nth).locator(".a2ui-rows > .a2ui-column").evaluateAll((els: HTMLElement[]) => els.map((e) => [...e.querySelectorAll(":scope > .a2ui-text")].map((t) => t.textContent)));

    const uids = range(101, 120);
    const calls = [
      { callId: "c_list", name: "email_list", ok: true, output: listOut(uids) },
      { callId: "c_labels", name: "email_labels", ok: true, output: labelsOut(uids.map((u) => [u, u <= 104 ? ["Clients"] : u >= 119 ? [] : ["Receipts"]])) },
    ];
    const big = emailViewOf(calls, [added("a", ["Receipts"], range(105, 118)), added("b", ["Clients"], range(101, 104))], env);
    await draw({ id: "m1", ...big });
    const text = await page.textContent("#out");
    assert.doesNotMatch(text, /SYNTH-/, "no sender or subject drawn");
    // The grouped result: one row per label with its count and Gmail link, then the untagged count; never an email row.
    assert.deepEqual(await rows(0), [["Receipts: 14", "Open in Gmail"], ["Clients: 4", "Open in Gmail"]]);
    assert.match(await page.locator(".a2ui-result").nth(0).textContent(), /^20 emails/);
    assert.match(await page.locator(".a2ui-result").nth(0).textContent(), /2 emails without one of your labels\./);
    assert.equal(await page.locator(".a2ui-result").nth(0).locator("button", { hasText: "Mark 10 unread as read" }).count(), 1);
    assert.equal(await page.locator(".a2ui-result").nth(0).locator("button", { hasText: /^(Show|Draft reply|Mark as read)$/ }).count(), 0, "no per-message actions without message rows");
    const link = page.locator(".a2ui-result").nth(0).locator(".a2ui-rows a").first();
    assert.equal(new URL((await link.getAttribute("href"))!).hash, "#label/Receipts");
    // The labels-added summary: each label with how many emails it is on, its Gmail link and the "Mark as Read" review link.
    assert.deepEqual(await rows(1), [["Receipts: 14", "Open in Gmail · Mark as Read"], ["Clients: 4", "Open in Gmail · Mark as Read"]]);
    assert.deepEqual(await page.locator(".a2ui-result").nth(1).locator("a", { hasText: "Mark as Read" }).evaluateAll((as: HTMLAnchorElement[]) => as.map((a) => a.href)), ["https://mail.google.com/mail/u/0/#search/label%3AReceipts", "https://mail.google.com/mail/u/0/#search/label%3AClients"]);
    assert.match(await page.locator(".a2ui-result").nth(1).textContent(), /^Labels addedAdded to 18 emails\./);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, "no sideways scroll on a phone");

    // Labels never read: a plain note, no invented label and no "Untagged".
    await draw({ id: "m2", email: [compactEmailResult(listed(uids), new Map(), env)] });
    assert.equal(await page.locator(".a2ui-rows").count(), 0, "no label rows");
    assert.match(await page.textContent("#out"), /20 emails whose labels were not read\./);

    // 15: the individual rows, exactly as before.
    const small = emailViewOf([{ callId: "c_list", name: "email_list", ok: true, output: listOut(range(101, 115)) }], [added("a", ["Receipts"], range(101, 115))], env);
    await draw({ id: "m3", ...small });
    assert.equal(await page.locator(".a2ui-result").nth(0).locator(".a2ui-rows > .a2ui-column").count(), 15);
    assert.equal(await page.locator(".a2ui-result").nth(0).locator("button", { hasText: /^Show$/ }).count(), 15);
    assert.deepEqual(await rows(1), [["Receipts", "Open in Gmail · Mark as Read"]]);
    assert.match(await page.locator(".a2ui-result").nth(1).textContent(), /Added to 15 emails\./);
  } finally {
    await browser.close();
  }
});
