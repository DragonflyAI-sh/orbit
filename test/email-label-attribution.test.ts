import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { proposals as newProposals } from "../src/agent.ts";
import type { Proposal } from "../src/agent.ts";
import { calendarReader } from "../src/calendar.ts";
import { emailService, LabelRefusal } from "../src/email.ts";
import type { EmailAccount } from "../src/email.ts";
import { digestOfLabelChange, emailLabeler } from "../src/email-labels.ts";
import { integrationStore, resolveCalendars, resolveEmail } from "../src/integrations.ts";
import { fakeImap } from "./helpers/fake-imap.ts";
import type { FakeLabelOptions, FakeMessage } from "./helpers/fake-imap.ts";
import { call, OWNER, rig, say, scripted } from "./threads-fixture.ts";

// Assistant attribution (docs/email-labels.md, "Assistant attribution"): an owner-confirmed, assistant-proposed label "add" on messages
// also puts the instance's root label ("ORBIT" on ORBIT, "Nova" on Nova) on exactly those messages, in the same STORE. Fake Gmail on a
// real socket; no real mailbox, account or credential is touched.

const APP_PASSWORD = "wxyz".repeat(4);
const USER = "rai@example.com";
const OTHER = "someone@example.com";
const VALIDITY = 820001;
const id = (uid: number) => `${VALIDITY}.${uid}`;
const msg = (uid: number, subject: string, labels: string[] = ["\\Inbox"], seen = false): FakeMessage => ({
  uid,
  raw: `From: Sender ${uid} <s${uid}@example.org>\r\nTo: ${USER}\r\nSubject: ${subject}\r\nDate: Tue, 01 Dec 2026 09:0${uid % 10}:00 -0800\r\nMessage-ID: <a${uid}@mail.example>\r\n\r\nHello\r\n`,
  labels,
  seen,
});

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

type Setup = FakeLabelOptions & { namespace?: string; messages?: FakeMessage[] };
async function setup(o: Setup = {}) {
  const messages = o.messages ?? [msg(301, "Invoice 12"), msg(302, "Invoice 13", ["\\Inbox", "Clients"], true), msg(303, "Lunch?"), msg(304, "Not selected")];
  const fake = await fakeImap({ user: USER, pass: APP_PASSWORD, validity: VALIDITY, messages, labels: o.labels ?? ["Clients", "Receipts"], ...o });
  servers.push(fake);
  const current = { account: { address: USER, password: APP_PASSWORD, managed: "self" } as EmailAccount | undefined };
  const mail = emailService(() => current.account, { connect: () => connect(fake.port, "127.0.0.1"), deadlineMs: 3000 });
  const proposals = newProposals(() => new Date(Date.parse("2026-12-01T10:00:00Z")));
  const labeler = emailLabeler({ mail, proposals, namespace: "namespace" in o ? o.namespace : "ORBIT" });
  const tool = (name: string) => labeler.tools.find((t) => t.name === name)!;
  const propose = (args: Record<string, unknown>) => tool("email_label_propose").run(args) as Promise<{ value: any }>;
  const take = (pid: string) => proposals.take(pid) as Proposal & { kind: "email_labels" };
  const peek = (pid: string) => proposals.peek(pid) as Proposal & { kind: "email_labels" };
  const confirm = async (pid: string) => labeler.confirm(take(pid));
  return { fake, mail, proposals, labeler, tool, propose, take, peek, confirm, messages, current };
}
const writes = (commands: string[]) => commands.filter((c) => ["SELECT", "UID STORE", "APPEND", "CREATE", "DELETE", "RENAME", "EXPUNGE"].includes(c));
const labelsOf = (x: { messages: FakeMessage[] }, uid: number) => x.messages.find((m) => m.uid === uid)!.labels!;

// ---- ORBIT and Nova: the marker is the instance's own root, from trusted configuration ----

test("ORBIT: an existing non-namespaced label on several messages also gets the ORBIT marker; the root is created once at Confirm", async () => {
  const x = await setup();
  const r = await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301), id(302), id(303)] });
  assert.equal(r.value.marker, "ORBIT");
  assert.equal(r.value.markerCreated, true);
  assert.equal(r.value.wouldChange, 3, "302 already has Clients but not the marker, so it still changes");
  assert.deepEqual(writes(x.fake.commands), [], "nothing is created or written at proposal time");
  const p = x.peek(r.value.proposalId);
  assert.equal(p.summary, 'Add label "Clients" to 3 messages in ra…@example.com. Each one also gets this assistant\'s "ORBIT" marker (a new label, created first).');
  assert.match(p.display.marker!, /^"ORBIT" added automatically to every message below: this assistant's attribution, from this instance's configuration, not from the request \(new; created first/);
  assert.equal(p.display.change, 'add "Clients", "ORBIT" (automatic marker)');
  assert.equal(p.display.messages, "3 (3 would change)");
  assert.deepEqual([1, 2, 3].map((n) => p.display[`message ${n}`]!.split(" · ")[0]), [id(301), id(302), id(303)], "the exact targets are on the card");
  assert.equal(p.display["message 4"], undefined);
  assert.match(p.display.limits!, /^Only these messages, these labels and the "ORBIT" marker \(created only if missing\)\..*no other message gets the marker/);
  assert.equal(p.digest, digestOfLabelChange({ address: USER, validity: VALIDITY, uids: [301, 302, 303], op: "add", labels: ["Clients"], namespace: "ORBIT", marker: "ORBIT" }));
  assert.notEqual(p.digest, digestOfLabelChange({ address: USER, validity: VALIDITY, uids: [301, 302, 303], op: "add", labels: ["Clients"] }), "the marker is bound by the digest");

  const out = await x.confirm(p.id);
  assert.equal(out.code, 200, JSON.stringify(out.body));
  assert.equal(out.body.verified, true);
  assert.equal(out.body.marker, "ORBIT");
  assert.deepEqual(x.fake.creates, ["ORBIT"], "only the root, once");
  assert.deepEqual(x.fake.created, [], "no label was made implicitly by a STORE");
  assert.deepEqual(x.fake.stores, [301, 302, 303].map((u) => `UID STORE ${u} +X-GM-LABELS ("Clients" "ORBIT")`), "one STORE per message carries both");
  assert.deepEqual((out.body.created as any[]).map((c) => [c.name, c.role, c.outcome]), [["ORBIT", "parent", "created"]]);
  assert.match(String(out.body.message), /^Created "ORBIT" \(Gmail lists it\)\. Gmail shows "Clients" and the "ORBIT" marker now on 3 messages \(read back\)\.$/);
  // Existing labels, folders and read state are preserved; an unselected message is untouched.
  assert.deepEqual(labelsOf(x, 302), ["\\Inbox", "Clients", "ORBIT"]);
  assert.deepEqual(labelsOf(x, 301), ["\\Inbox", "Clients", "ORBIT"]);
  assert.deepEqual(labelsOf(x, 304), ["\\Inbox"]);
  assert.deepEqual(x.messages.map((m) => Boolean(m.seen)), [false, true, false, false], "unread state unchanged");
});

test("Nova: the marker is Nova, never ORBIT, even when an ORBIT label exists in the same mailbox", async () => {
  const x = await setup({ namespace: "Nova", labels: ["Clients", "ORBIT"] });
  const r = await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301), id(303)] });
  assert.equal(r.value.marker, "Nova");
  const p = x.peek(r.value.proposalId);
  assert.match(p.summary, /Each one also gets this assistant's "Nova" marker \(a new label, created first\)\.$/);
  assert.doesNotMatch(JSON.stringify(p.display), /"ORBIT"/);
  assert.equal(p.digest, digestOfLabelChange({ address: USER, validity: VALIDITY, uids: [301, 303], op: "add", labels: ["Clients"], namespace: "Nova", marker: "Nova" }));
  assert.notEqual(p.digest, digestOfLabelChange({ address: USER, validity: VALIDITY, uids: [301, 303], op: "add", labels: ["Clients"], namespace: "ORBIT", marker: "ORBIT" }));
  await x.confirm(p.id);
  assert.deepEqual(x.fake.creates, ["Nova"]);
  assert.deepEqual(x.fake.stores, ['UID STORE 301 +X-GM-LABELS ("Clients" "Nova")', 'UID STORE 303 +X-GM-LABELS ("Clients" "Nova")']);
  assert.ok(x.messages.every((m) => !m.labels!.includes("ORBIT")), "the other instance's root is never applied");
  // ORBIT on the same kind of mailbox never adds Nova.
  const o = await setup({ labels: ["Clients", "Nova"] });
  await o.confirm((await o.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] })).value.proposalId);
  assert.deepEqual(o.fake.stores, ['UID STORE 301 +X-GM-LABELS ("Clients" "ORBIT")']);
});

test("an existing root is reused (no CREATE), with its canonical spelling; a case-variant root refuses the proposal", async () => {
  const x = await setup({ labels: ["Clients", "ORBIT", "ORBIT/Needs reply"] });
  const r = await x.propose({ op: "add", labels: ["ORBIT/Needs reply"], message_ids: [id(301)] });
  assert.equal(r.value.markerCreated, false);
  const p = x.peek(r.value.proposalId);
  assert.match(p.display.marker!, /\(already exists; reused\)$/);
  assert.match(p.summary, /Each one also gets this assistant's "ORBIT" marker\.$/);
  assert.match(p.display.limits!, /^Only these messages, these labels and the "ORBIT" marker\. /);
  const out = await x.confirm(p.id);
  assert.equal(out.body.verified, true);
  assert.equal(out.body.created, undefined, "nothing to create");
  assert.deepEqual(x.fake.creates, []);
  assert.deepEqual(x.fake.stores, ['UID STORE 301 +X-GM-LABELS ("ORBIT/Needs reply" "ORBIT")']);

  const variant = await setup({ labels: ["Clients", "Orbit"] });
  await assert.rejects(variant.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] }), /"Orbit" exists that differs from this instance's namespace "ORBIT" only in capitalization.*Nothing was proposed/);
  assert.deepEqual(writes(variant.fake.commands), []);
  assert.deepEqual(variant.proposals.list(), []);
});

// ---- Existing labels and idempotence ----

test("idempotent: a message with both the label and the marker is left alone; all done refuses; asking for the root itself adds it once", async () => {
  const x = await setup({ labels: ["Clients", "ORBIT"], messages: [msg(301, "A", ["\\Inbox", "Clients", "ORBIT"]), msg(302, "B", ["\\Inbox", "Clients"]), msg(303, "C")] });
  const r = await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301), id(302), id(303)] });
  const p = x.peek(r.value.proposalId);
  assert.equal(p.display.messages, "3 (2 would change)");
  assert.match(p.display["message 1"]!, /\(already done\)$/);
  const out = await x.confirm(p.id);
  assert.deepEqual((out.body.results as any[]).map((m) => m.outcome), ["already", "changed", "changed"]);
  assert.deepEqual(x.fake.stores, ['UID STORE 302 +X-GM-LABELS ("Clients" "ORBIT")', 'UID STORE 303 +X-GM-LABELS ("Clients" "ORBIT")']);
  assert.match(String(out.body.message), /1 already had them\./);
  // Now every message has both: nothing to propose.
  await assert.rejects(x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301), id(302)] }), /Every message already has that label and the "ORBIT" marker\. Nothing to change/);
  // The owner asks for the root itself: it is the marker; stored once, not twice.
  const y = await setup({ labels: ["Clients", "ORBIT"] });
  const ry = await y.propose({ op: "add", labels: ["ORBIT"], message_ids: [id(303)] });
  assert.equal(y.peek(ry.value.proposalId).display.change, 'add "ORBIT"');
  await y.confirm(ry.value.proposalId);
  assert.deepEqual(y.fake.stores, ['UID STORE 303 +X-GM-LABELS ("ORBIT")']);
});

test("races: a root made between proposal and Confirm is reused; a concurrent CREATE that loses is reused; a case-variant refuses", async () => {
  const a = await setup();
  const ra = await a.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] });
  a.fake.labels.push("ORBIT");
  const oa = await a.confirm(ra.value.proposalId);
  assert.equal(oa.body.verified, true, JSON.stringify(oa.body));
  assert.deepEqual(a.fake.creates, []);
  assert.deepEqual(a.fake.stores, ['UID STORE 301 +X-GM-LABELS ("Clients" "ORBIT")']);
  assert.equal(a.fake.labels.filter((l) => l === "ORBIT").length, 1);

  const b = await setup({ createRace: ["ORBIT"] });
  const ob = await b.confirm((await b.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] })).value.proposalId);
  assert.equal(ob.body.verified, true, JSON.stringify(ob.body));
  assert.deepEqual((ob.body.created as any[]).map((c) => [c.name, c.outcome]), [["ORBIT", "existed"]]);
  assert.equal(b.fake.labels.filter((l) => l === "ORBIT").length, 1);
  assert.equal(b.fake.stores.length, 1);

  const c = await setup();
  const rc = await c.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] });
  c.fake.labels.push("orbit");
  const oc = await c.confirm(rc.value.proposalId);
  assert.equal(oc.code, 409);
  assert.match(String(oc.body.error), /different capitalization.*Nothing was changed/);
  assert.deepEqual([c.fake.creates, c.fake.stores], [[], []]);
});

// ---- Failures are reported, never claimed ----

test("failure: the root cannot be created (refused, accepted-but-unlisted, or connection lost): no message is changed or claimed", async () => {
  const cases: [Setup, string][] = [[{ createRefuse: ["ORBIT"] }, "failed"], [{ createIgnore: ["ORBIT"] }, "unverified"], [{ createDrop: ["ORBIT"] }, "unknown"]];
  for (const [opt, outcome] of cases) {
    const x = await setup(opt);
    const out = await x.confirm((await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301), id(303)] })).value.proposalId);
    assert.equal(out.code, 200, JSON.stringify(out.body));
    assert.equal(out.body.verified, false, outcome);
    assert.deepEqual((out.body.created as any[]).map((c) => [c.name, c.outcome]), [["ORBIT", outcome]]);
    assert.deepEqual((out.body.results as any[]).map((m) => m.outcome), ["not-attempted", "not-attempted"]);
    assert.deepEqual(x.fake.stores, [], "the requested label is not applied without the marker, and a STORE never creates the root");
    assert.match(String(out.body.message), /NOT created: "ORBIT".*so no message was changed/);
    assert.match(String(out.body.error), /^Not everything was applied/);
    assert.deepEqual(labelsOf(x, 301), ["\\Inbox"]);
  }
});

test("failure: one message refused, one accepted but not shown on read-back: each is reported, the rest are verified", async () => {
  const x = await setup({ labels: ["Clients", "Receipts", "ORBIT"], storeRefuse: [302], storeIgnore: [303] });
  const out = await x.confirm((await x.propose({ op: "add", labels: ["Receipts"], message_ids: [id(301), id(302), id(303)] })).value.proposalId);
  assert.deepEqual((out.body.results as any[]).map((m) => m.outcome), ["changed", "failed", "unverified"]);
  assert.equal(out.body.verified, false);
  assert.match(String(out.body.message), /Gmail shows "Receipts" and the "ORBIT" marker now on 1 message \(read back\)\. Gmail refused 1\. 1 accepted but NOT verified/);
  assert.deepEqual(labelsOf(x, 303), ["\\Inbox"], "not claimed");
});

// ---- Confirmation boundaries: what never gets the marker ----

test("no marker on removals, creation-only cards, or read-only listing; removing a category label keeps the marker; the owner can remove it", async () => {
  const x = await setup({ labels: ["Clients", "ORBIT"], messages: [msg(301, "A", ["\\Inbox", "Clients", "ORBIT"]), msg(302, "B", ["\\Inbox", "Clients"])] });
  // Read-only: nothing written.
  await x.tool("email_labels").run({ message_ids: [id(301)] });
  await x.tool("email_labels").run({});
  assert.deepEqual(writes(x.fake.commands), []);
  // Removing a category label: no marker, and the historical marker stays.
  const rm = await x.propose({ op: "remove", labels: ["Clients"], message_ids: [id(301), id(302)] });
  assert.equal(rm.value.marker, undefined);
  const prm = x.peek(rm.value.proposalId);
  assert.equal(prm.display.marker, undefined);
  assert.equal(prm.digest, digestOfLabelChange({ address: USER, validity: VALIDITY, uids: [301, 302], op: "remove", labels: ["Clients"] }), "an ordinary v1 removal");
  await x.confirm(rm.value.proposalId);
  assert.deepEqual(x.fake.stores, ['UID STORE 301 -X-GM-LABELS ("Clients")', 'UID STORE 302 -X-GM-LABELS ("Clients")']);
  assert.deepEqual(labelsOf(x, 301), ["\\Inbox", "ORBIT"], "the marker is kept as history");
  // The owner removes the marker explicitly: an ordinary removal of their own label.
  const unmark = await x.propose({ op: "remove", labels: ["ORBIT"], message_ids: [id(301)] });
  await x.confirm(unmark.value.proposalId);
  assert.deepEqual(labelsOf(x, 301), ["\\Inbox"]);
  // Creation only (no messages): no marker on the card, nothing stored.
  const c = await setup();
  const rc = await c.propose({ op: "add", labels: [], message_ids: [], create_labels: ["ORBIT/Later"] });
  assert.equal(rc.value.marker, undefined);
  assert.equal(c.peek(rc.value.proposalId).display.marker, undefined);
  await c.confirm(rc.value.proposalId);
  assert.deepEqual(c.fake.stores, []);
  assert.deepEqual(c.fake.creates, ["ORBIT", "ORBIT/Later"]);
});

test("no namespace configured: adds work as before with no marker (fail closed), and the tool says nothing about a marker", async () => {
  const x = await setup({ namespace: undefined });
  assert.doesNotMatch(x.tool("email_label_propose").description, /marker/);
  const r = await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] });
  assert.equal(r.value.marker, undefined);
  await x.confirm(r.value.proposalId);
  assert.deepEqual(x.fake.stores, ['UID STORE 301 +X-GM-LABELS ("Clients")']);
  assert.deepEqual(x.fake.creates, []);
  const orbit = await setup();
  assert.match(orbit.tool("email_label_propose").description, /the server also puts this assistant's "ORBIT" marker on each of those messages/);
});

test("binding: the marker is not a tool argument; a tampered or legacy digest is never silently expanded; another account refuses", async () => {
  const x = await setup();
  await assert.rejects(x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)], marker: "Nova" }), /Unknown argument marker/);
  // A card whose digest was made without the marker (a legacy, pre-attribution approval) does not match the held change: refused.
  const r = await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] });
  const legacy = digestOfLabelChange({ address: USER, validity: VALIDITY, uids: [301], op: "add", labels: ["Clients"] });
  assert.equal((await x.labeler.confirm({ ...x.take(r.value.proposalId), digest: legacy })).code, 409);
  assert.deepEqual(writes(x.fake.commands), []);
  // Account changed since the card: refused before connecting.
  const r2 = await x.propose({ op: "add", labels: ["Clients"], message_ids: [id(301)] });
  const logins = x.fake.logins.length;
  x.current.account = { address: OTHER, password: APP_PASSWORD, managed: "self" };
  const out = await x.confirm(r2.value.proposalId);
  assert.equal(out.code, 409);
  assert.match(String(out.body.error), /connected Gmail account changed/);
  assert.equal(x.fake.logins.length, logins);
  assert.deepEqual(x.fake.creates, []);
});

test("provider contract: changeLabels refuses a marker on a removal, with no messages, nested, a system name, or unlike the card's namespace", async () => {
  const x = await setup();
  const base = { address: USER, validity: VALIDITY, labels: ["Clients"] };
  const cases: [Parameters<typeof x.mail.changeLabels>[0], RegExp][] = [
    [{ ...base, uids: [301], op: "remove", marker: "ORBIT" }, /only added together with labels being added/],
    [{ ...base, uids: [], op: "add", marker: "ORBIT", create: { parent: "ORBIT", children: ["ORBIT/x"] } }, /only added together with labels being added/],
    [{ ...base, uids: [301], op: "add", marker: "ORBIT/x" }, /not a plain top-level label/],
    [{ ...base, uids: [301], op: "add", marker: "INBOX" }, /not a plain top-level label/],
    [{ ...base, uids: [301], op: "add", marker: "" }, /not a plain top-level label/],
    [{ ...base, uids: [301], op: "add", marker: "Nova", create: { parent: "ORBIT", children: ["ORBIT/x"] } }, /not this card's label namespace/],
  ];
  for (const [c, why] of cases) await assert.rejects(x.mail.changeLabels(c), (e: unknown) => e instanceof LabelRefusal && why.test(e.message));
  assert.equal(x.fake.logins.length, 0, "refused before connecting");
  // Every check before the first write; the root is listed back before any STORE.
  const r = await x.mail.changeLabels({ ...base, uids: [301], op: "add", marker: "ORBIT" });
  assert.equal(r.marker, "ORBIT");
  assert.deepEqual(r.results, [{ id: id(301), outcome: "changed" }]);
  const seq = x.fake.commands.filter((c) => ["LIST", "SELECT", "CREATE", "UID STORE", "UID FETCH"].includes(c));
  assert.deepEqual(seq, ["LIST", "SELECT", "UID FETCH", "CREATE", "LIST", "UID STORE", "UID FETCH"]);
});

// ---- Through the real server, for each instance ----

async function server(namespace: string) {
  const fake = await fakeImap({ user: USER, pass: APP_PASSWORD, validity: VALIDITY, messages: [msg(301, "Invoice"), msg(302, "Other")], labels: ["Clients"] });
  servers.push(fake);
  const dir = mkdtempSync(join(tmpdir(), "email-label-attr-srv-"));
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: USER, password: APP_PASSWORD }, "test");
  const mail = emailService(() => resolveEmail(store), { connect: () => connect(fake.port, "127.0.0.1"), deadlineMs: 3000 });
  const calendar = calendarReader(() => resolveCalendars(store, {}), { fetch: (async () => new Response("")) as typeof fetch });
  const model = scripted([{ text: "", calls: [call("email_label_propose", { op: "add", labels: ["Clients"], message_ids: [id(301)] })] }, say("Proposed; waiting for your confirmation.")]);
  const x = rig({ dir, model, extra: () => ({ role: namespace === "ORBIT" ? "admin" : "standard", labelNamespace: namespace, integrations: { store, calendar, email: mail } }) });
  return { x, fake };
}

for (const ns of ["ORBIT", "Nova"]) {
  test(`server, ${ns}: the card shows the marker; wrong digest and non-owner write nothing; Confirm applies label and marker once`, async () => {
    const { x, fake } = await server(ns);
    const t = await x.create("Inbox");
    const card = (await x.send(t.id, "Label that invoice as Clients")).data.thread.cards.at(-1);
    assert.equal(card.kind, "email_labels");
    assert.match(card.summary, new RegExp(`Each one also gets this assistant's "${ns}" marker`));
    assert.match(card.display.marker, new RegExp(`^"${ns}" added automatically`));
    assert.deepEqual(writes(fake.commands), []);
    x.caller.who = "someone-else@example.com";
    assert.equal((await x.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest })).status, 403);
    x.caller.who = OWNER;
    assert.equal((await x.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: "e".repeat(64) })).status, 409);
    assert.deepEqual(writes(fake.commands), []);
    const ok = await x.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.marker, ns);
    assert.deepEqual(fake.creates, [ns]);
    assert.deepEqual(fake.stores, [`UID STORE 301 +X-GM-LABELS ("Clients" "${ns}")`]);
    assert.equal((await x.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest })).status, 409, "single use");
    assert.equal(fake.stores.length, 1);
  });
}
