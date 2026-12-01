import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { proposals as newProposals } from "../src/agent.ts";
import type { Proposal } from "../src/agent.ts";
import { emailService } from "../src/email.ts";
import type { EmailAccount } from "../src/email.ts";
import { emailTools } from "../src/email-tools.ts";
import { accountFingerprint, checkMessage, emailSender, sanitizeDiagnostic, SendRefused } from "../src/email-send.ts";
import { composeDraft, MAX_REFERENCES, referencesHeader } from "../src/mime.ts";
import type { SendEntry } from "../src/email-send.ts";
import { integrationStore } from "../src/integrations.ts";
import { dotStuff, smtpSend } from "../src/smtp.ts";
import { jsonStore } from "../src/store.ts";
import { adminPortOfTool } from "../src/policy.ts";
import { fakeImap } from "./helpers/fake-imap.ts";
import { fakeSmtp } from "./helpers/fake-smtp.ts";
import type { FakeSmtpOptions } from "./helpers/fake-smtp.ts";
import { call, OWNER, rig, say, scripted } from "./threads-fixture.ts";

// Confirmed email sending (src/email-send.ts, src/smtp.ts, docs/email-sending.md), against a fake SMTP server and a fake mailbox. No test
// talks to Gmail. Credentials are synthetic and built at run time (low-entropy repeats), so no key-shaped literal is committed.
const USER = "owner@example.com";
const APP_PASSWORD = "wxyz".repeat(4);
const OTHER_PASSWORD = "qrst".repeat(4);
const T0 = new Date("2026-11-30T12:00:00Z");

const closers: (() => Promise<void>)[] = [];
after(async () => {
  for (const c of closers) await c();
});

async function smtp(o: Partial<FakeSmtpOptions> = {}) {
  const s = await fakeSmtp({ user: USER, pass: APP_PASSWORD, ...o });
  closers.push(s.close);
  return s;
}

const ORIGINAL = { id: "600001.102", messageId: "<m102@mail.example>", references: "<m100@mail.example>", subject: "Family session Saturday?", from: "Miller Family <miller@example.com>", replyTo: "", date: "Fri, 27 Nov 2026 10:00:00 -0800" };

function setup(o: { smtp: Awaited<ReturnType<typeof smtp>>; now?: () => Date; instance?: string; owner?: string; ledgerDir?: string; account?: EmailAccount | undefined; enable?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "email-send-"));
  const store = integrationStore(join(dir, "state"), {});
  let account: EmailAccount | undefined = "account" in o ? o.account : { address: USER, password: APP_PASSWORD, managed: "self" };
  let original = { ...ORIGINAL };
  const reads: string[] = [];
  const mail = {
    read: async (id: string) => {
      reads.push(id);
      if (id !== original.id) throw new Error("That message was not found (it may have been deleted).");
      return { ...original } as never;
    },
  };
  let clock = o.now ?? (() => T0);
  const proposals = newProposals(() => clock());
  const ledger = jsonStore<SendEntry[]>(o.ledgerDir ?? dir, "email-send", []);
  const logs: Record<string, unknown>[] = [];
  const sender = emailSender({ account: () => account, store, mail, proposals, ledger, instance: o.instance ?? "orbit", owner: "owner" in o ? o.owner : OWNER, connect: o.smtp.connect, now: () => clock(), deadlineMs: 1500, log: (e) => logs.push(e) });
  if (o.enable !== false && account) store.set("email-send", { enabled: "on", account: accountFingerprint(account), by: OWNER }, "on");
  return {
    sender,
    store,
    proposals,
    ledger,
    logs,
    reads,
    dir,
    setAccount: (a: EmailAccount | undefined) => (account = a),
    setOriginal: (x: Partial<typeof ORIGINAL>) => (original = { ...original, ...x }),
    setClock: (f: () => Date) => (clock = f),
  };
}

const NEW = { to: "Alex <alex@example.com>", cc: "b@example.org", subject: "Saturday plan", body: "Hi Alex,\n.\nSee you at 10.\nJackie" };

test("sending is off by default: the propose tool is not offered and proposing refuses; nothing connects to the provider", async () => {
  const s = await smtp();
  const x = setup({ smtp: s, enable: false });
  assert.equal(x.sender.enabled(), false);
  assert.match(x.sender.state().reason!, /switched off/);
  await assert.rejects(x.sender.propose(NEW), /Not proposed: Sending is switched off/);
  // No owner configured: nobody could confirm, so it stays off even with the switch on.
  const y = setup({ smtp: s, owner: undefined });
  assert.equal(y.sender.enabled(), false);
  assert.match(y.sender.state().reason!, /no owner/);
  // No account.
  const z = setup({ smtp: s, account: undefined, enable: false });
  assert.match(z.sender.state().reason!, /No email account/);
  assert.equal(s.connections, 0);
  assert.equal(x.proposals.list().length, 0);
});

test("switching on: the typed address must match, a sign-in must pass (no message), and it is bound to the account and app password", async () => {
  const s = await smtp();
  const x = setup({ smtp: s, enable: false });
  await assert.rejects(x.sender.enable("someone@example.com", OWNER), /Type the connected Gmail address/);
  assert.equal(s.connections, 0);
  const on = await x.sender.enable(" Owner@Example.com ", OWNER);
  assert.equal(on.enabled, true);
  assert.equal(x.sender.enabled(), true);
  assert.deepEqual(s.auths, [{ user: USER, ok: true }]);
  assert.equal(s.commands.filter((c) => /^MAIL|^RCPT|^DATA/.test(c)).length, 0, "the check never starts a message");
  assert.equal(JSON.stringify(x.store.meta("email-send")).includes(APP_PASSWORD), false);
  // A new app password (or a different account) switches it off until the owner switches it on again.
  x.setAccount({ address: USER, password: OTHER_PASSWORD, managed: "self" });
  assert.equal(x.sender.enabled(), false);
  assert.match(x.sender.state().reason!, /different account or app password/);
  // Missing permission: the provider refuses the sign-in, so sending stays off.
  const bad = await smtp({ pass: "nope" });
  const y = setup({ smtp: bad, enable: false });
  await assert.rejects(y.sender.enable(USER, OWNER), (e: unknown) => e instanceof SendRefused && e.code === 422 && /Sending stays off/.test(e.message) && !e.message.includes(APP_PASSWORD));
  assert.equal(y.sender.enabled(), false);
  assert.equal(y.sender.disable(), false);
});

test("a proposal shows the exact sender, every recipient, subject, full body and reply context, and sends nothing", async () => {
  const s = await smtp();
  const x = setup({ smtp: s });
  const p = await x.sender.propose(NEW);
  assert.equal(p.kind, "email_send");
  assert.equal(p.action, "new");
  assert.deepEqual(p.display, {
    From: USER,
    To: '"Alex" <alex@example.com>',
    Cc: "b@example.org",
    "Sent to exactly": "alex@example.com, b@example.org (2 recipients; no Bcc, no other recipients)",
    Subject: "Saturday plan",
    Body: NEW.body,
  });
  assert.match(p.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(new Date(p.expiresAt).getTime() - T0.getTime(), 10 * 60 * 1000, "short-lived");
  const r = await x.sender.propose({ body: "Yes, 10 works.", replyTo: ORIGINAL.id });
  assert.equal(r.action, "reply");
  assert.equal(r.display.To, '"Miller Family" <miller@example.com>');
  assert.equal(r.display.Subject, "Re: Family session Saturday?");
  assert.match(r.display["Reply to"]!, /"Family session Saturday\?" from Miller Family <miller@example\.com>, Fri, 27 Nov 2026 .*threaded under <m102@mail\.example>/);
  assert.equal(s.connections, 0, "proposing never connects to the provider");
  assert.equal(x.ledger.read().length, 0);
});

test("invalid addresses and headers are refused: header injection, Bcc smuggling, non-ASCII envelope, too many recipients, control characters, secrets", async () => {
  const s = await smtp();
  const x = setup({ smtp: s });
  await assert.rejects(x.sender.propose({ ...NEW, subject: "Hi\r\nBcc: evil@example.net" }), /subject cannot contain a line break/);
  await assert.rejects(x.sender.propose({ ...NEW, to: "alex@example.com\r\nBcc: evil@example.net" }), /line break/);
  await assert.rejects(x.sender.propose({ ...NEW, to: "alex@example.com, Bcc: evil@example.net" }), /not an email address/);
  await assert.rejects(x.sender.propose({ ...NEW, to: "josé@example.com" }), /plain ASCII addresses only/);
  await assert.rejects(x.sender.propose({ ...NEW, to: Array.from({ length: 15 }, (_, i) => `a${i}@example.com`).join(", "), cc: Array.from({ length: 6 }, (_, i) => `c${i}@example.com`).join(", ") }), /At most 20 recipients/);
  await assert.rejects(x.sender.propose({ ...NEW, to: "" }), /at least one to recipient/);
  await assert.rejects(x.sender.propose({ ...NEW, subject: "" }), /needs a subject/);
  await assert.rejects(x.sender.propose({ ...NEW, body: "a\u0000b" }), /control character/);
  await assert.rejects(x.sender.propose({ ...NEW, body: "x".repeat(50_001) }), /at most 50,000/);
  await assert.rejects(x.sender.propose({ ...NEW, subject: "s".repeat(301) }), /at most 300/);
  const secret = ["gh", "p_"].join("") + "a1B2".repeat(9);
  await assert.rejects(x.sender.propose({ ...NEW, body: `here: ${secret}` }), /secret-shaped/);
  x.setOriginal({ messageId: "not-an-id" });
  await assert.rejects(x.sender.propose({ body: "ok", replyTo: ORIGINAL.id }), /no usable Message-ID/);
  assert.throws(() => checkMessage({ to: "a@example.com", subject: "x", body: "y", replyMessageId: "<a b@c>" }), /no usable Message-ID/);
  assert.equal(x.proposals.list().length, 0);
  assert.equal(s.connections, 0);
});

test("confirm: exactly the shown message goes to exactly the shown recipients, once; the outcome is 'accepted', never 'delivered'", async () => {
  const s = await smtp();
  const x = setup({ smtp: s });
  const p = await x.sender.propose(NEW);
  const taken = x.proposals.take(p.id) as Proposal & { kind: "email_send" };
  const r = await x.sender.confirm(taken, OWNER);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "accepted");
  assert.match(String(r.body.note), /not proof of delivery/);
  assert.equal(JSON.stringify(r.body).includes("delivered"), false);
  assert.equal(s.transactions.length, 1);
  const tx = s.transactions[0]!;
  assert.equal(tx.from, USER);
  assert.deepEqual(tx.rcpt, ["alex@example.com", "b@example.org"], "the envelope is exactly To + Cc");
  assert.match(tx.data!, /^From: owner@example\.com\r\nTo: "Alex" <alex@example\.com>\r\nCc: b@example\.org\r\nSubject: Saturday plan\r\n/);
  assert.doesNotMatch(tx.data!, /^Bcc:/im);
  const b64 = tx.data!.split("\r\n\r\n")[1]!.replace(/\r\n/g, "");
  assert.equal(Buffer.from(b64, "base64").toString("utf8").replace(/\r\n/g, "\n"), NEW.body, "the body is exactly what the card showed");
  const [e] = x.ledger.read();
  assert.equal(e!.state, "accepted");
  assert.equal(e!.recipients, 2);
  // Nothing private is logged or kept in the ledger: no body, subject, addresses or credential.
  const kept = JSON.stringify([x.ledger.read(), x.logs]);
  for (const secret of [NEW.body, "Saturday plan", "alex@example.com", "b@example.org", APP_PASSWORD]) assert.equal(kept.includes(secret), false, secret);
  // Replay of the same approval: the held message is gone, nothing is sent again.
  const again = await x.sender.confirm(taken, OWNER);
  assert.equal(again.code, 410);
  assert.equal(again.body.sent, false);
  // A fresh proposal of the identical message is refused for 24 hours (check Sent first).
  await assert.rejects(x.sender.propose(NEW), /identical email was accepted by Gmail/);
  assert.equal(s.transactions.length, 1);
});

test("a reply is threaded, re-read before sending, and refused if the message it answers changed", async () => {
  const s = await smtp();
  const x = setup({ smtp: s });
  const p = await x.sender.propose({ body: "Yes, 10 works.", replyTo: ORIGINAL.id });
  x.setOriginal({ messageId: "<other@mail.example>" });
  const r = await x.sender.confirm(x.proposals.take(p.id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r.code, 409);
  assert.match(String(r.body.error), /message being answered changed/);
  assert.equal(s.connections, 0);
  x.setOriginal({ messageId: ORIGINAL.messageId });
  const q = await x.sender.propose({ body: "Yes, 10 works.", replyTo: ORIGINAL.id });
  const ok = await x.sender.confirm(x.proposals.take(q.id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(ok.code, 200);
  assert.match(s.transactions[0]!.data!, /\r\nIn-Reply-To: <m102@mail\.example>\r\nReferences: <m100@mail\.example> <m102@mail\.example>\r\n/);
  assert.deepEqual(s.transactions[0]!.rcpt, ["miller@example.com"]);
});

test("the approval is bound: another owner, instance, account or app password, a changed digest, a stale proposal or sending switched off all refuse", async () => {
  const s = await smtp();
  const take = (x: ReturnType<typeof setup>, id: string) => x.proposals.take(id) as Proposal & { kind: "email_send" };

  const a = setup({ smtp: s });
  const p1 = await a.sender.propose(NEW);
  assert.equal((await a.sender.confirm(take(a, p1.id), "someone@else.example")).code, 403);
  assert.equal((await a.sender.confirm(take(a, (await a.sender.propose({ ...NEW, subject: "u" })).id), undefined)).code, 403);

  // Cross-account: the account was reconnected with another app password (or switched) after the proposal.
  const b = setup({ smtp: s });
  const p2 = await b.sender.propose(NEW);
  const other: EmailAccount = { address: USER, password: OTHER_PASSWORD, managed: "self" };
  b.setAccount(other);
  b.store.set("email-send", { enabled: "on", account: accountFingerprint(other), by: OWNER }, "on");
  const r2 = await b.sender.confirm(take(b, p2.id), OWNER);
  assert.equal(r2.code, 409);
  assert.match(String(r2.body.error), /does not match this proposal's digest|account changed/);

  // Cross-instance: a proposal made on one instance is not held (or valid) on another.
  const c = setup({ smtp: s, instance: "orbit" });
  const d = setup({ smtp: s, instance: "nova" });
  const p3 = await c.sender.propose(NEW);
  assert.equal((await d.sender.confirm(take(c, p3.id), OWNER)).code, 410);

  // A changed draft: the digest the owner confirmed no longer matches what is held.
  const e = setup({ smtp: s });
  const p4 = await e.sender.propose(NEW);
  const t4 = take(e, p4.id);
  assert.equal((await e.sender.confirm({ ...t4, digest: `sha256:${"0".repeat(64)}` }, OWNER)).code, 409);

  // Stale: past its 10 minutes.
  let now = T0;
  const f = setup({ smtp: s, now: () => now });
  const p5 = await f.sender.propose(NEW);
  now = new Date(T0.getTime() + 11 * 60 * 1000);
  assert.equal(f.proposals.take(p5.id), undefined, "the proposal store has dropped it");
  const r5 = await f.sender.confirm(p5 as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r5.code, 410);

  // Switched off after proposing.
  const g = setup({ smtp: s });
  const p6 = await g.sender.propose(NEW);
  g.sender.disable();
  assert.equal((await g.sender.confirm(take(g, p6.id), OWNER)).code, 410, "switching off drops held messages");
  const h = setup({ smtp: s });
  const p7 = await h.sender.propose(NEW);
  h.store.remove("email-send");
  const r7 = await h.sender.confirm(take(h, p7.id), OWNER);
  assert.equal(r7.code, 409);
  assert.match(String(r7.body.error), /switched off/);

  assert.equal(s.connections, 0, "none of these reached the provider");
});

test("restart: a send in progress becomes 'unknown' (never retried), held approvals are gone, and the identical message is refused", async () => {
  const s = await smtp();
  const dir = mkdtempSync(join(tmpdir(), "email-send-ledger-"));
  const a = setup({ smtp: s, ledgerDir: dir });
  const p = await a.sender.propose(NEW);
  const fp = accountFingerprint({ address: USER, password: APP_PASSWORD, managed: "self" });
  // Simulate a crash mid-send: the ledger says "sending".
  const key = (await import("node:crypto")).createHash("sha256").update(JSON.stringify([fp, ["alex@example.com", "b@example.org"], NEW.subject, NEW.body, null])).digest("hex").slice(0, 32);
  a.ledger.write([{ opId: "op-1", proposalId: p.id, at: T0.toISOString(), state: "sending", contentKey: key, digest: "sha256:x", instance: "orbit", account: "ow…@example.com", kind: "new", recipients: 2, messageId: "<x@example.com>" }]);
  const b = setup({ smtp: s, ledgerDir: dir });
  assert.equal(b.ledger.read()[0]!.state, "unknown");
  assert.equal((await b.sender.confirm(p as Proposal & { kind: "email_send" }, OWNER)).code, 410);
  await assert.rejects(b.sender.propose(NEW), /UNKNOWN outcome/);
  assert.equal(s.connections, 0);
});

// Gmail-length Message-IDs (about 70 characters), built at run time.
const gmailId = (i: number) => `<CA+${String(i).padStart(4, "0")}${"q".repeat(40)}x${i}@mail.gmail.com>`;

test("References: a long thread is bounded to the first id and the most recent ones and folded, so no header line nears 998 characters", () => {
  const ids = Array.from({ length: 40 }, (_, i) => gmailId(i));
  const h = referencesHeader(ids.join(" "))!;
  const lines = h.split("\r\n");
  assert.ok(lines.every((l) => l.length <= 998), "no line over SMTP's limit");
  assert.ok(lines.every((l) => l.length <= 78 || !l.trim().includes(" ")), "folded between ids at about 78 characters");
  assert.ok(lines.slice(1).every((l) => l.startsWith(" ")), "continuation lines start with whitespace");
  const kept = h.replace(/^References:/, "").split(/\s+/).filter(Boolean);
  assert.equal(kept.length, MAX_REFERENCES);
  assert.equal(kept[0], ids[0], "the thread's first id is kept");
  assert.deepEqual(kept.slice(1), ids.slice(-(MAX_REFERENCES - 1)), "then the most recent ones, in order");
  // Short References stay on one line, and a repeated id keeps its latest position (the parent stays last).
  assert.equal(referencesHeader("<a@x.example> <b@x.example>"), "References: <a@x.example> <b@x.example>");
  assert.equal(referencesHeader("<b@x.example> <a@x.example> <b@x.example>"), "References: <a@x.example> <b@x.example>");
  assert.equal(referencesHeader("not-an-id"), undefined);
  // The draft composer uses the same header: a reply draft in a long thread is threaded and every header line fits.
  const d = composeDraft({ from: USER, to: "a@example.com", subject: "Re: x", body: "ok", reply: { messageId: gmailId(99), references: ids.join(" ") } });
  const head = d.raw.toString("latin1").split("\r\n\r\n")[0]!;
  assert.ok(head.split("\r\n").every((l) => l.length <= 998));
  assert.match(head, new RegExp(`In-Reply-To: ${gmailId(99).replace(/[+]/g, "\\+")}\r\n`));
  assert.match(head, new RegExp(`${gmailId(99).replace(/[+]/g, "\\+")}\r\nMIME-Version`), "the parent is the last reference");
});

test("a reply in a long thread (30 prior Gmail-length ids) can be proposed and sent, threaded, with every header line within limits", async () => {
  const s = await smtp();
  const x = setup({ smtp: s });
  const prior = Array.from({ length: 30 }, (_, i) => gmailId(i));
  x.setOriginal({ references: prior.join(" ") });
  const p = await x.sender.propose({ body: "Yes, 10 works.", replyTo: ORIGINAL.id });
  const ok = await x.sender.confirm(x.proposals.take(p.id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(ok.code, 200);
  const data = s.transactions[0]!.data!;
  const head = data.split("\r\n\r\n")[0]!;
  assert.ok(head.split("\r\n").every((l) => l.length <= 998), "no header line over 998 characters");
  assert.match(head, /\r\nIn-Reply-To: <m102@mail\.example>\r\n/);
  const refs = head.match(/\r\nReferences:((?:[^\r]|\r\n )*)/)![1]!.split(/\s+/).filter(Boolean);
  assert.equal(refs.length, MAX_REFERENCES);
  assert.equal(refs[0], prior[0], "the thread's first id");
  assert.equal(refs.at(-1), ORIGINAL.messageId, "the parent last");
});

test("ledger diagnostics: a refusal that repeats the recipient's address is stored and reported without it", async () => {
  const s = await smtp({ rejectRcpt: ["b@example.org"], rejectRcptReply: (a) => `553 5.1.3 The recipient address <${a}> is not a valid RFC-5321 address.` });
  const x = setup({ smtp: s });
  const r = await x.sender.confirm(x.proposals.take((await x.sender.propose(NEW)).id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r.code, 502);
  assert.equal(r.body.status, "rejected");
  assert.equal(s.transactions.length, 0, "nothing was handed over");
  const entry = x.ledger.read()[0]!;
  assert.equal(entry.state, "rejected");
  assert.equal(entry.code, 553);
  assert.match(entry.detail!, /553 5\.1\.3 The recipient address \[address\] is not a valid/);
  const stored = JSON.stringify(x.ledger.read());
  for (const a of ["b@example.org", "alex@example.com"]) {
    assert.ok(!stored.includes(a), `the ledger never holds ${a}`);
    assert.ok(!String(r.body.error).includes(a), `the reported error never holds ${a}`);
    assert.ok(!JSON.stringify(x.logs).includes(a), `the logs never hold ${a}`);
  }
  // The sanitizer itself: bracketed and bare addresses go, codes and text stay, the result is one short printable line.
  assert.equal(sanitizeDiagnostic("rcpt: 550 5.1.1 <a.b+c@x.example>: unknown; also d@y.example"), "rcpt: 550 5.1.1 [address]: unknown; also [address]");
  assert.equal(sanitizeDiagnostic("250 2.0.0 OK  1700000000 abc.123 - gsmtp"), "250 2.0.0 OK  1700000000 abc.123 - gsmtp");
  assert.ok(sanitizeDiagnostic(`x\r\ny${"z".repeat(500)}`).length <= 240);
  assert.ok(!/[\r\n]/.test(sanitizeDiagnostic("a\r\nb")));
});

test("provider answers: a refused recipient sends nothing at all; a refused message, a dropped connection and a timeout are reported apart; nothing retries", async () => {
  // One recipient refused: the transaction is reset before DATA, so nobody gets it.
  const s1 = await smtp({ rejectRcpt: ["b@example.org"] });
  const a = setup({ smtp: s1 });
  const r1 = await a.sender.confirm(a.proposals.take((await a.sender.propose(NEW)).id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r1.code, 502);
  assert.equal(r1.body.status, "rejected");
  assert.equal(r1.body.sent, false);
  assert.equal(s1.transactions.length, 0);
  assert.ok(!s1.commands.includes("DATA"));
  assert.ok(s1.commands.includes("RSET"));
  assert.equal(a.ledger.read()[0]!.state, "rejected");

  // The message refused at the end of DATA.
  const s2 = await smtp({ endOfData: 552 });
  const b = setup({ smtp: s2 });
  const r2 = await b.sender.confirm(b.proposals.take((await b.sender.propose(NEW)).id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r2.body.status, "rejected");

  // The connection drops before the message is complete: certainly not sent.
  const s3 = await smtp({ dropOn: "DATA" });
  const c = setup({ smtp: s3 });
  const r3 = await c.sender.confirm(c.proposals.take((await c.sender.propose(NEW)).id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r3.body.status, "not_sent");
  assert.equal(r3.body.sent, false);

  // The whole message was handed over and no answer came: UNKNOWN, one connection, no retry.
  const s4 = await smtp({ endOfData: "hang" });
  const d = setup({ smtp: s4 });
  const r4 = await d.sender.confirm(d.proposals.take((await d.sender.propose(NEW)).id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r4.code, 504);
  assert.equal(r4.body.status, "unknown");
  assert.equal(r4.body.sent, "unknown");
  assert.match(String(r4.body.error), /NOT retried; check Gmail's Sent folder/);
  assert.equal(s4.connections, 1);
  assert.equal(s4.transactions.length, 1);
  assert.equal(d.ledger.read()[0]!.state, "unknown");

  // Dropped right after the message was handed over: also unknown.
  const s5 = await smtp({ endOfData: "drop" });
  const e = setup({ smtp: s5 });
  const r5 = await e.sender.confirm(e.proposals.take((await e.sender.propose(NEW)).id) as Proposal & { kind: "email_send" }, OWNER);
  assert.equal(r5.body.status, "unknown");

  // Unreachable provider.
  const dead = await smtp();
  const port = dead.port;
  await dead.close();
  const out = await smtpSend(() => connect(port, "127.0.0.1"), { address: USER, password: APP_PASSWORD }, { from: USER, rcpt: [USER] }, Buffer.from("x"), 1000);
  assert.equal(out.outcome, "not_sent");
});

test("dot-stuffing: a line that starts with a dot is escaped and the message ends with CRLF . CRLF", () => {
  assert.equal(dotStuff(Buffer.from("a\n.b\n..c")).toString(), "a\r\n..b\r\n...c\r\n.\r\n");
});

test("the draft-only action is unchanged: email_draft saves to Drafts and never touches the sending server", async () => {
  const s = await smtp();
  const imap = await fakeImap({ user: USER, pass: APP_PASSWORD, messages: [] });
  closers.push(imap.close);
  const mail = emailService(() => ({ address: USER, password: APP_PASSWORD, managed: "self" }), { connect: () => connect(imap.port, "127.0.0.1") });
  const draft = emailTools(mail).find((t) => t.name === "email_draft")!;
  const r = await draft.run({ to: "alex@example.com", subject: "Hi", body: "Draft only" });
  assert.equal((r.value as { sent: boolean }).sent, false);
  assert.equal(imap.appended.length, 1);
  assert.equal(s.connections, 0);
  // The send tool is a separate, ordinary (non-admin) owner tool, and it is not read-only (never offered on wake turns).
  const x = setup({ smtp: s });
  assert.deepEqual(x.sender.tools.map((t) => t.name), ["email_propose_send"]);
  assert.equal(adminPortOfTool("email_propose_send"), undefined);
  assert.notEqual(x.sender.tools[0]!.readOnly, true);
});

// ---- Through the server: the owner's Confirm on the card is the only path that sends. ----

async function serverRig(o: { smtpOpts?: Partial<FakeSmtpOptions>; model: ReturnType<typeof scripted> }) {
  const s = await smtp(o.smtpOpts);
  const dir = mkdtempSync(join(tmpdir(), "email-send-srv-"));
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: USER, password: APP_PASSWORD }, "ow…@example.com");
  const account = (): EmailAccount | undefined => {
    const v = store.stored("email");
    return v ? { address: v.address!, password: v.password!, managed: "self" } : undefined;
  };
  const mail = emailService(account, { connect: () => connect(1, "127.0.0.1"), deadlineMs: 500 });
  let sender!: ReturnType<typeof emailSender>;
  const r = rig({
    dir,
    model: o.model,
    extra: ({ proposals }) => {
      sender = emailSender({ account, store, mail, proposals, ledger: jsonStore(dir, "email-send", []), instance: "orbit", owner: OWNER, connect: s.connect, deadlineMs: 1500, log: () => {} });
      return { integrations: { store, calendar: { status: () => ({ port: "calendar", state: "mock", impl: "none", detail: "", verifiedAt: "" }), problems: () => new Map() } as never, email: mail, send: sender } };
    },
  });
  return { r, s, store, sender: () => sender };
}

test("server: switch on via the Integrations route (owner only), propose in chat, and only the owner's digest-bound Confirm sends, once", async () => {
  // Turn 1 (sending off): a plain reply. Turn 2: the proposal, then the reply.
  const model = scripted((seen, n) => (n === 1 ? { text: "", calls: [call("email_propose_send", { to: "alex@example.com", subject: "Saturday", body: "See you at 10." })] } : say("Proposed. Not sent until you confirm.")));
  const { r, s, store } = await serverRig({ model });

  // Off: the tool is not offered.
  const t0 = await r.create("mail");
  await r.send(t0.id, "hello");
  assert.equal(model.seen[0]!.tools.includes("email_propose_send"), false);
  assert.ok(model.seen[0]!.tools.includes("email_draft"));

  // Switching on is owner only and needs the typed address.
  r.caller.who = "someone@else.example";
  assert.equal((await r.api("/integrations/email/sending", "POST", { enable: true, address: USER })).status, 403);
  r.caller.who = OWNER;
  assert.equal((await r.api("/integrations/email/sending", "POST", { enable: true, address: "x@example.com" })).status, 400);
  const on = await r.api("/integrations/email/sending", "POST", { enable: true, address: USER });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.sending.enabled, true);
  const listed = (await r.api("/integrations.json")).data.integrations.find((i: { id: string }) => i.id === "email");
  assert.equal(listed.sending.enabled, true);
  assert.equal(JSON.stringify(listed).includes(APP_PASSWORD), false);

  // The model proposes; the card shows everything; nothing is sent.
  const t = await r.create("send");
  const sent = await r.send(t.id, "email Alex that I'll see him at 10");
  assert.equal(sent.status, 200);
  const card = (await r.api(`/threads/${t.id}`)).data.thread.cards[0];
  assert.equal(card.kind, "email_send");
  assert.equal(card.state, "open");
  assert.equal(card.display.From, USER);
  assert.equal(card.display.Body, "See you at 10.");
  assert.equal(s.transactions.length, 0);
  const transactionsBefore = s.connections;

  // Not the owner; wrong or missing digest: nothing sent, still open.
  r.caller.who = "someone@else.example";
  assert.equal((await r.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest })).status, 403);
  r.caller.who = OWNER;
  assert.equal((await r.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: `sha256:${"0".repeat(64)}` })).status, 409);
  assert.equal((await r.api(`/chat/proposals/${card.id}/confirm`, "POST", {})).status, 409);
  assert.ok(r.proposals.peek(card.id));
  assert.equal(s.connections, transactionsBefore);

  // Concurrent clicks: exactly one send.
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => r.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest })));
  const codes = [a!.status, b!.status, c!.status].sort();
  assert.deepEqual(codes.filter((x) => x === 200).length, 1, JSON.stringify(codes));
  assert.equal(s.transactions.length, 1);
  assert.deepEqual(s.transactions[0]!.rcpt, ["alex@example.com"]);
  // Replay after it settled: answered from the records, nothing sent again.
  const replay = await r.api(`/chat/proposals/${card.id}/confirm`, "POST", { digest: card.digest });
  assert.notEqual(replay.status, 200);
  assert.equal(s.transactions.length, 1);
  const settled = (await r.api(`/threads/${t.id}`)).data.thread.cards[0];
  assert.equal(settled.state, "confirmed");
  assert.equal(settled.live.source, "email-send");
  assert.match(settled.live.state, /accepted by Gmail for delivery \(not proof of delivery\)/);

  // Switching off (or disconnecting) turns the tool off again.
  assert.equal((await r.api("/integrations/email/sending", "POST", { enable: false })).status, 200);
  assert.equal(store.stored("email-send"), undefined);
});

test("server: a cancelled card sends nothing, and an approval made before reconnecting the account is refused", async () => {
  const model = scripted((seen, n) => (n % 2 === 0 ? { text: "", calls: [call("email_propose_send", { to: "alex@example.com", subject: `S${n}`, body: `Body ${n}` })] } : say("Proposed.")));
  const { r, s, store, sender } = await serverRig({ model });
  await sender().enable(USER, OWNER);
  const t = await r.create("send");
  await r.send(t.id, "one");
  const c1 = (await r.api(`/threads/${t.id}`)).data.thread.cards[0];
  assert.equal((await r.api(`/chat/proposals/${c1.id}/cancel`, "POST")).status, 200);
  assert.notEqual((await r.api(`/chat/proposals/${c1.id}/confirm`, "POST", { digest: c1.digest })).status, 200);
  await r.send(t.id, "two");
  const c2 = (await r.api(`/threads/${t.id}`)).data.thread.cards[1];
  store.set("email", { address: USER, password: OTHER_PASSWORD }, "ow…@example.com");
  const res = await r.api(`/chat/proposals/${c2.id}/confirm`, "POST", { digest: c2.digest });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /Not sent/);
  assert.equal((await r.api(`/threads/${t.id}`)).data.thread.cards[1].state, "refused");
  assert.equal(s.transactions.length, 0);
});
