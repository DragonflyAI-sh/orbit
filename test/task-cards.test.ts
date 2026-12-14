import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { cardSurface } from "../src/a2ui.ts";
import { accountKeyOf } from "../src/email.ts";
import { emailResultsOf, GMAIL_ORIGIN, messageLink, VALIDATED_DIRECT_ROUTE, type DirectRoute } from "../src/email-results.ts";
import { privilegedCard, taskProvenanceOf, withoutPrivilegedCards } from "../src/post-details.ts";
import type { Card } from "../src/threads.ts";
import { serveWebAsset } from "./helpers/web-assets.ts";
import { rig } from "./threads-fixture.ts";

// Task cards in task and task-run transcripts (docs/email-results.md, "Task cards") and the Gmail link of one message ("Gmail
// links"): explicit provenance and privileged-card isolation on the server; on the page, a task post's cards inside its closed
// Details with an action-needed cue, on first draw, while streaming, after a reload and across card updates, in the A2UI and the
// classic card paths; non-task cards and email results untouched; direct vs search link selection. Synthetic data only.

/* eslint-disable @typescript-eslint/no-explicit-any */

// ---- provenance and privileged cards (unit) -------------------------------------------------------------------------------------

test("provenance: only the explicit fields make a task post, never a title or text", () => {
  assert.equal(taskProvenanceOf({ taskSession: true, messages: [] }), "session");
  assert.equal(taskProvenanceOf({ messages: [{ role: "user", author: "orbit-wake" }, { role: "assistant" }] }), "wake");
  assert.equal(taskProvenanceOf({ messages: [{ role: "user" }, { role: "assistant" }] }), undefined);
  assert.equal(taskProvenanceOf({ messages: [{ role: "assistant", author: "orbit-wake" }] }), undefined, "only a user message is authored by the wake");
  // A title or text that looks like a task is not provenance.
  assert.equal(taskProvenanceOf({ title: "Task: looks like one", messages: [{ role: "user", text: "[ORBIT task supervisor] Task turn 1" }] } as any), undefined);
});

test("privileged cards: the admin-port kinds, removed with every reference; owner decisions stay", () => {
  for (const k of ["job_launch", "job_steer", "ops_admin", "ops_sys", "workspace_op"]) assert.equal(privilegedCard(k), true, k);
  for (const k of ["vault_edit", "email_labels", "email_mark_read", "email_send"]) assert.equal(privilegedCard(k), false, k);
  const cards = [{ id: "j", kind: "job_launch" }, { id: "v", kind: "vault_edit" }, { id: "o", kind: "ops_admin" }];
  const r = withoutPrivilegedCards(cards, [{ id: "m1", cards: ["j", "v"] }, { id: "m2", cards: ["o"] }, { id: "m3" }]);
  assert.deepEqual(r.cards.map((c) => c.id), ["v"]);
  assert.deepEqual(r.messages, [{ id: "m1", cards: ["v"] }, { id: "m2", cards: [] }, { id: "m3" }]);
});

// ---- the server: views on both install roles ------------------------------------------------------------------------------------

const DIGEST = "sha256:" + "ab".repeat(32);
const card = (id: string, kind: Card["kind"], state: Card["state"] = "confirmed", extra: Partial<Card> = {}): Card => ({
  id, kind, state, createdAt: "2026-12-06T05:00:00Z", expiresAt: "2026-12-06T05:30:00Z", ...(kind === "job_launch" ? { routine: "orbit", brief: "SYNTH-PRIVILEGED-BRIEF" } : { action: "edit", summary: "SYNTH-OWNER-DECISION", display: { Path: "Tasks/x.md" }, digest: DIGEST }), ...extra,
});

function taskThread(x: ReturnType<typeof rig>) {
  const t = x.threads.create("Synthetic", { taskSession: true });
  x.threads.appendUser(t.id, "SYNTH-SUPERVISOR-INSTRUCTIONS", undefined, "orbit-supervisor");
  const a = x.threads.beginAssistant(t.id);
  x.threads.patchMessage(t.id, a, { status: "done", text: "Turn done." });
  x.threads.addCard(t.id, a, card("k-job", "job_launch"));
  x.threads.addCard(t.id, a, card("k-ops", "ops_admin"));
  x.threads.addCard(t.id, a, card("k-vault", "vault_edit"));
  // An ordinary chat thread with the same cards.
  const plain = x.threads.create("Plain");
  x.threads.appendUser(plain.id, "hello");
  const b = x.threads.beginAssistant(plain.id);
  x.threads.patchMessage(plain.id, b, { status: "done", text: "ok" });
  x.threads.addCard(plain.id, b, card("p-job", "job_launch"));
  x.threads.addCard(plain.id, b, card("p-vault", "vault_edit"));
  return { t, a, plain, b };
}

test("server, standard install: task provenance is explicit; privileged cards never leave the server (views, AG-UI)", async () => {
  const x = rig({ extra: () => ({ role: "standard" as const }) });
  const { t, a, plain, b } = taskThread(x);
  const v = (await x.api(`/threads/${t.id}`)).data.thread;
  assert.equal(v.diagnostics, false);
  assert.deepEqual(v.messages.map((m: any) => m.task), ["session", "session"], "every post of a task's session");
  assert.deepEqual(v.cards.map((c: any) => c.id), ["k-vault"], "the owner's decision stays");
  assert.deepEqual(v.messages.find((m: any) => m.id === a).cards, ["k-vault"]);
  const body = JSON.stringify(v);
  assert.doesNotMatch(body, /k-job|k-ops|SYNTH-PRIVILEGED-BRIEF|SYNTH-SUPERVISOR-INSTRUCTIONS/, "removed on the server, not hidden by style");
  const pv = (await x.api(`/threads/${plain.id}`)).data.thread;
  assert.equal(pv.messages.some((m: any) => m.task), false, "an ordinary thread has no task provenance");
  assert.deepEqual(pv.messages.find((m: any) => m.id === b).cards, ["p-vault"]);
  assert.doesNotMatch(JSON.stringify(pv), /p-job|SYNTH-PRIVILEGED-BRIEF/);
  // AG-UI is built from the same view: no activity or interrupt names a privileged card.
  const run = await x.api("/agui", "POST", { threadId: plain.id, runId: "run-1", messages: [{ id: "u1", role: "user", content: "again" }] });
  const events = String(run.data.raw ?? JSON.stringify(run.data));
  assert.match(events, /RUN_STARTED/);
  assert.doesNotMatch(events, /p-job|SYNTH-PRIVILEGED-BRIEF/);
  x.close();
});

test("server, admin install: the admin role keeps every card and the task instructions for Details", async () => {
  const x = rig({ extra: () => ({ role: "admin" as const }) });
  const { t, a } = taskThread(x);
  const v = (await x.api(`/threads/${t.id}`)).data.thread;
  assert.equal(v.diagnostics, true);
  assert.deepEqual(v.cards.map((c: any) => c.id), ["k-job", "k-ops", "k-vault"]);
  assert.deepEqual(v.messages.find((m: any) => m.id === a).cards, ["k-job", "k-ops", "k-vault"]);
  assert.equal(v.messages[0].text, "SYNTH-SUPERVISOR-INSTRUCTIONS");
  assert.deepEqual(v.messages.map((m: any) => m.task), ["session", "session"]);
  x.close();
});

// ---- Gmail: direct vs search -----------------------------------------------------------------------------------------------------

const ADDR = "owner@example.com";
const route = (build: DirectRoute["build"]): DirectRoute => ({ validated: "synthetic test route", build });
const good = route((a, id) => `${GMAIL_ORIGIN}/mail/?authuser=${encodeURIComponent(a)}#all/${id}`);

test("gmail: no route is validated, so one message's link is the exact Message-ID search, labelled as a search", () => {
  assert.equal(VALIDATED_DIRECT_ROUTE, undefined, "change only after a validation in an approved test account (docs/email-results.md)");
  const l = messageLink(ADDR, { messageId: "<m1@mail.example>", gmailMsgId: "1789000000000000001" })!;
  assert.equal(l.kind, "search");
  assert.equal(l.verified, false);
  assert.equal(l.search, "rfc822msgid:m1@mail.example");
  const u = new URL(l.url!);
  assert.equal(u.origin, GMAIL_ORIGIN);
  assert.equal(u.searchParams.get("authuser"), ADDR);
  assert.equal(u.hash, `#search/${encodeURIComponent("rfc822msgid:m1@mail.example")}`);
});

test("gmail: a direct link only with a validated route, the provider's own locator and the right account; else the search", () => {
  const direct = messageLink(ADDR, { messageId: "m1@mail.example", gmailMsgId: "1789000000000000001" }, good)!;
  assert.deepEqual([direct.kind, direct.verified], ["message", true]);
  assert.equal(new URL(direct.url!).searchParams.get("authuser"), ADDR);
  assert.equal(direct.search, "rfc822msgid:m1@mail.example", "the search stays as the copyable fallback");
  // No Gmail-native locator, or something that is not one (ORBIT's own id, the RFC Message-ID): the search, never a direct route.
  for (const gmailMsgId of [undefined, "600001.101", "m1@mail.example", "0", "12a", 1789000000000000001n]) {
    const l = messageLink(ADDR, { messageId: "m1@mail.example", gmailMsgId }, good)!;
    assert.equal(l.kind, "search", String(gmailMsgId));
  }
  // A route that builds something off Gmail's origin, or without the account, is not used.
  for (const bad of [route(() => "https://evil.example/mail/?authuser=x"), route((_a, id) => `${GMAIL_ORIGIN}/mail/#all/${id}`), route(() => "not a url"), route((_a, id) => `${GMAIL_ORIGIN}/mail/?authuser=other%40example.com#all/${id}`)]) {
    assert.equal(messageLink(ADDR, { messageId: "m1@mail.example", gmailMsgId: "17" }, bad)!.kind, "search");
  }
  // Wrong account (the caller passes no address for a result read from another account): no link at all, only the search text.
  const stale = messageLink(undefined, { messageId: "m1@mail.example", gmailMsgId: "17" }, good)!;
  assert.deepEqual([stale.kind, stale.url, stale.search], ["search", undefined, "rfc822msgid:m1@mail.example"]);
  assert.equal(messageLink(ADDR, { gmailMsgId: undefined }, good), undefined, "nothing to search and nothing to open");
});

test("gmail: a multi-message thread gets one exact search per message (message, not thread); a stale account gets no links", () => {
  const key = accountKeyOf(ADDR);
  const out = JSON.stringify({ ok: true, result: { query: "subject:plans", total: 3, account: key, messages: [
    { id: "600001.201", from: "A", subject: "Plans", when: "Mon", unread: true, messageId: "t1-a@mail.example", gmailMsgId: "1789000000000000201" },
    { id: "600001.202", from: "B", subject: "Re: Plans", when: "Tue", unread: false, messageId: "t1-b@mail.example" },
    { id: "600001.203", from: "A", subject: "Re: Re: Plans", when: "Wed", unread: false, messageId: "t1-c@mail.example" },
  ] } });
  const env = { address: ADDR, read: true, draft: true, markRead: true };
  const [r] = emailResultsOf([{ callId: "c1", name: "email_list", ok: true, output: out }], env);
  assert.deepEqual(r!.items.map((i) => [i.gmail!.kind, i.gmail!.search]), [["search", "rfc822msgid:t1-a@mail.example"], ["search", "rfc822msgid:t1-b@mail.example"], ["search", "rfc822msgid:t1-c@mail.example"]]);
  assert.equal(new Set(r!.items.map((i) => i.gmail!.url)).size, 3, "three messages of one thread, three different destinations");
  assert.equal(r!.search!.kind, "search", "the group's label/search link stays a search");
  assert.match(r!.search!.url!, /#search\/subject%3Aplans$/);
  const [s] = emailResultsOf([{ callId: "c1", name: "email_list", ok: true, output: out }], { ...env, address: "second@example.com" });
  assert.equal(s!.stale, "account");
  assert.ok(s!.items.every((i) => i.gmail && !i.gmail.url) && !s!.search!.url, "no link into an account the result was not read from");
});

// ---- the page, in a real browser -------------------------------------------------------------------------------------------------

let playwright: any;
try {
  playwright = createRequire(import.meta.url)("playwright");
} catch {
  /* skipped below */
}
const skip = playwright ? false : "Playwright is not installed here; browser checks skipped";

const html = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8");
const scripts: Record<string, string> = Object.fromEntries(["a2ui.js", "email.js"].map((f) => [`/${f}`, readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8")]));
const TASK = "22222222-2222-4222-8222-222222222222";
const PLAIN = "33333333-3333-4333-8333-333333333333";
const FUTURE = "2999-01-01T00:00:00Z";
const viewCard = (id: string, kind: Card["kind"], state: Card["state"]) => {
  const c = card(id, kind, state, { expiresAt: FUTURE, ...(kind === "job_launch" ? { digest: DIGEST, duplicates: [] } : {}) });
  return { ...c, a2ui: cardSurface(c) };
};
const emailResult = {
  kind: "message", key: "call-1", provider: "gmail-imap", account: accountKeyOf(ADDR), untrusted: "Sender names and subjects are other people's text.",
  items: [{ id: "600001.301", from: "A <a@example.org>", subject: "Hello", when: "Mon", unread: false, gmail: { kind: "search", url: `${GMAIL_ORIGIN}/mail/?authuser=owner%40example.com#search/rfc822msgid%3Ax%40mail.example`, search: "rfc822msgid:x@mail.example", verified: false } }],
  capabilities: { show: true, draftReply: true, markRead: false, openInGmail: true },
};
let threads: Record<string, any>;
let assistant: any;
const confirms: string[] = [];
function reset() {
  confirms.length = 0;
  threads = {
    [TASK]: { id: TASK, title: "Task: synthetic", taskSession: true, rev: 1, busy: false, archived: false, diagnostics: true,
      cards: [viewCard("k1", "job_launch", "open"), viewCard("k2", "vault_edit", "confirmed")],
      messages: [
        { id: "u1", role: "user", author: "orbit-supervisor", at: "2026-12-06T05:00:00Z", text: "SYNTH-SUPERVISOR-INSTRUCTIONS", task: "session" },
        { id: "a1", role: "assistant", at: "2026-12-06T05:00:05Z", text: "Proposed a launch.", status: "done", provenance: "live", source: "model/x", task: "session", cards: ["k1", "k2"], email: [emailResult], calls: [] },
      ] },
    [PLAIN]: { id: PLAIN, title: "Plain", rev: 1, busy: false, archived: false, diagnostics: true,
      cards: [viewCard("p1", "vault_edit", "open")],
      messages: [
        { id: "pu", role: "user", at: "2026-12-06T05:00:00Z", text: "hello" },
        { id: "pa", role: "assistant", at: "2026-12-06T05:00:05Z", text: "Proposed a change.", status: "done", provenance: "live", source: "model/x", cards: ["p1"], email: [emailResult], calls: [] },
      ] },
  };
  assistant = {
    session: { schema: 1, id: "assistant", createdAt: "2026-12-01T00:00:00Z" }, title: "Assistant", persisted: true, problems: [], busy: false, rev: 1, archivedChunks: 0,
    chunks: [
      { seq: 1, id: "c1", createdAt: "2026-12-06T04:00:00Z", state: "complete", cards: [viewCard("ak1", "job_launch", "open")], messages: [
        { id: "au1", role: "user", at: "2026-12-06T04:00:00Z", text: "launch it" },
        { id: "aa1", role: "assistant", at: "2026-12-06T04:00:05Z", text: "Proposed.", status: "done", provenance: "live", source: "model/x", cards: ["ak1"], calls: [] },
      ] },
      { seq: 2, id: "c2", createdAt: "2026-12-06T05:00:00Z", state: "complete", cards: [viewCard("wk1", "job_launch", "open")], messages: [
        { id: "wu1", role: "user", author: "orbit-wake", at: "2026-12-06T05:00:00Z", text: "", redacted: "task-execution", task: "wake" },
        { id: "wa1", role: "assistant", at: "2026-12-06T05:00:05Z", text: "Proposed a launch for the task.", status: "done", provenance: "live", source: "model/x", task: "wake", cards: ["wk1"], calls: [] },
      ] },
    ],
    next: { included: [{ seq: 1, form: "full", chars: 10 }, { seq: 2, form: "full", chars: 10 }], omitted: [], historyChars: 20 },
    budgets: { unit: "characters", activeChars: 32000, chunkMaxChars: 12000, contextChars: 52000, notesMaxChars: 12000 },
  };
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
  if (m && req.method === "POST") { confirms.push(m[1]!); return json(200, { state: "confirmed", outcome: {} }); }
  if (url.pathname === "/jobs") return json(200, { jobs: [] });
  if (url.pathname === "/threads") return json(200, { threads: Object.values(threads).map((t) => ({ id: t.id, title: t.title, archived: false, rev: t.rev, busy: t.busy, openCards: 1, messageCount: t.messages.length })), notice: null });
  const t = url.pathname.match(/^\/threads\/([\w-]+)$/);
  if (t && threads[t[1]!]) return json(200, { thread: threads[t[1]!] });
  if (url.pathname === "/assistant") return json(200, { assistant });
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
  // These checks are of the page's own result renderers; results are drawn from A2UI surfaces by default (docs/a2ui.md).
  await page.addInitScript(() => { try { localStorage.setItem("orbit.results", "classic"); } catch { /* none */ } });
  await page.goto(`${base}${hash}`);
  const sel = hash.startsWith("#chat") ? "#log" : "#alog";
  await page.waitForFunction((s: string) => document.querySelectorAll(`${s} .msg`).length >= 2, sel);
  return sel;
}
const row = (sel: string, i: number) => `${sel} .msg:nth-child(${i + 1} of .msg)`;
// Where each card is: "details-closed", "details-open" or "inline".
const placement = (sel: string, id: string): Promise<string> => page.evaluate(([s, cid]: string[]) => {
  const n = document.querySelector(`${s} [data-card="${cid}"]`);
  if (!n) return "missing";
  const d = n.closest("details.mfoot") as HTMLDetailsElement | null;
  return d ? (d.open ? "details-open" : "details-closed") : "inline";
}, [sel, id]);
const reloadThread = (id: string) => page.evaluate(`loadThread(${JSON.stringify(id)}, true)`);

for (const mode of ["a2ui", "classic"] as const) {
  test(`browser (${mode}): a task post's cards are in its closed Details, with an action cue; email results stay inline`, { skip }, async () => {
    reset();
    const sel = await open(`#chat/${TASK}`, { cards: mode, width: 375 });
    await page.waitForSelector(`${sel} [data-card="k1"]`, { state: "attached" });
    assert.equal(await placement(sel, "k1"), "details-closed", "the waiting launch card");
    assert.equal(await placement(sel, "k2"), "details-closed", "the settled card");
    assert.equal(await page.$$eval(`${sel} [data-card="k1"] .a2ui-card`, (x: Element[]) => x.length > 0), mode === "a2ui", "drawn by the path under test");
    assert.equal(await page.isVisible(`${sel} [data-card="k1"]`), false);
    assert.equal(await page.isVisible("text=SYNTH-SUPERVISOR-INSTRUCTIONS"), false);
    // The cue: in the normal flow, one line, no card content.
    const cue = page.locator(`${row(sel, 1)} > .taskcue`);
    assert.equal(await cue.isVisible(), true);
    assert.equal(await cue.locator(".taskcuetext").textContent(), "A task decision is waiting for you.");
    assert.doesNotMatch(await cue.textContent(), /SYNTH|orbit|routine/i, "the cue carries no card or admin detail");
    // The email result is not a task card: it stays inline and visible.
    assert.equal(await page.$eval(`${row(sel, 1)} .emailres`, (e: Element) => e.closest("details") === null && (e as HTMLElement).offsetParent !== null), true);
    assert.equal(await page.$eval(`${row(sel, 1)} .emailres a`, (a: Element) => a.textContent), "Open in Gmail", "every Gmail navigation link is labelled Open in Gmail");
    assert.match(await page.$eval(`${row(sel, 1)} .emailres a`, (a: Element) => a.getAttribute("title") ?? ""), /search/, "its supporting text says it opens a search");
    // Phone width: the cue does not widen the page.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
    // The approver opens it from the cue with the keyboard: Details opens at the waiting card, focus on it, and Confirm works.
    await cue.getByRole("button").focus();
    await page.keyboard.press("Enter");
    assert.equal(await placement(sel, "k1"), "details-open");
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.card), "k1");
    const confirm = page.locator(`${sel} [data-card="k1"] button`, { hasText: /Confirm|Start build/ }).first();
    assert.equal(await confirm.isVisible(), true);
    await confirm.click();
    for (let i = 0; i < 50 && !confirms.length; i++) await page.waitForTimeout(20);
    assert.deepEqual(confirms, ["k1"], "the decision reaches the confirm route");
  });
}

test("browser: card updates and polls keep the reader's choice; a reload starts closed; streaming cards arrive closed", { skip }, async () => {
  reset();
  const sel = await open(`#chat/${TASK}`);
  await page.waitForSelector(`${sel} [data-card="k1"]`, { state: "attached" });
  // Closed stays closed through a card update; the cue goes when nothing waits.
  threads[TASK].cards[0] = viewCard("k1", "job_launch", "confirmed");
  threads[TASK].rev++;
  await reloadThread(TASK);
  await page.waitForFunction((s: string) => !document.querySelector(`${s} .taskcue`), sel);
  assert.equal(await placement(sel, "k1"), "details-closed");
  // Open, then update again: it stays open.
  await page.click(`${row(sel, 1)} > details.mfoot > summary`);
  threads[TASK].cards[0] = viewCard("k1", "job_launch", "expired");
  threads[TASK].rev++;
  await reloadThread(TASK);
  await page.waitForFunction((s: string) => /expired|Expired/.test(document.querySelector(`${s} [data-card="k1"]`)?.textContent ?? ""), sel);
  assert.equal(await placement(sel, "k1"), "details-open", "a card update never closes an open Details");
  // Streaming: a pending reply gets a waiting card mid-turn; it arrives inside a closed Details with the cue.
  threads[TASK].messages.push({ id: "a2", role: "assistant", at: "2026-12-06T05:01:00Z", text: "", status: "pending", task: "session", calls: [], cards: [] });
  threads[TASK].busy = true;
  threads[TASK].rev++;
  await reloadThread(TASK);
  threads[TASK].cards.push(viewCard("k3", "vault_edit", "open"));
  threads[TASK].messages[2].cards = ["k3"];
  threads[TASK].rev++;
  await reloadThread(TASK);
  await page.waitForSelector(`${sel} [data-card="k3"]`, { state: "attached" });
  assert.equal(await placement(sel, "k3"), "details-closed");
  assert.equal(await page.isVisible(`${row(sel, 2)} > .taskcue`), true);
  // A reload of the page draws every Details closed again.
  const again = await open(`#chat/${TASK}`);
  await page.waitForSelector(`${again} [data-card="k3"]`, { state: "attached" });
  assert.deepEqual([await placement(again, "k1"), await placement(again, "k3")], ["details-closed", "details-closed"]);
});

test("browser: an ordinary post's card stays in the normal flow, with no cue", { skip }, async () => {
  reset();
  const sel = await open(`#chat/${PLAIN}`);
  await page.waitForSelector(`${sel} .cardwrap`);
  assert.equal(await page.$eval(`${sel} .cardwrap`, (e: Element) => e.closest("details") === null && (e as HTMLElement).offsetParent !== null), true);
  assert.equal(await page.$$eval(`${sel} .taskcue`, (x: Element[]) => x.length), 0);
  assert.equal(await page.$eval(`${sel} .emailres`, (e: Element) => e.closest("details") === null), true);
});

test("browser (Assistant): a supervisor-wake turn's card is in its closed Details with the cue; Rai's own turn's card is inline", { skip }, async () => {
  reset();
  const sel = await open("#assistant");
  await page.waitForSelector(`${sel} [data-card="wk1"]`, { state: "attached" });
  assert.equal(await placement(sel, "wk1"), "details-closed");
  assert.equal(await page.$$eval(`${sel} .msg .cardwrap`, (ns: Element[]) => ns.filter((n) => !n.closest("details")).length), 1, "the ordinary turn's card stays inline");
  const cue = page.locator(`${sel} .taskcue`);
  assert.equal(await cue.count(), 1);
  await cue.getByRole("button").click();
  assert.equal(await placement(sel, "wk1"), "details-open");
  // A poll keeps it open.
  assistant.rev++;
  await page.evaluate("aload(true)");
  assert.equal(await placement(sel, "wk1"), "details-open");
});
