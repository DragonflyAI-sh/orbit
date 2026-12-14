import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { cardSurface } from "../src/a2ui.ts";
import { channelCard, CHANNEL_FIELD_MAX } from "../src/channel-cards.ts";
import type { ChannelDecide } from "../src/channel-cards.ts";
import { discordChannel } from "../src/discord.ts";
import type { ChannelTurn } from "../src/discord.ts";
import type { Card } from "../src/threads.ts";
import { call, OWNER, rig, say, scripted } from "./threads-fixture.ts";
import { emailService } from "../src/email.ts";
import type { EmailAccount } from "../src/email.ts";
import { emailSender } from "../src/email-send.ts";
import { integrationStore } from "../src/integrations.ts";
import { jsonStore } from "../src/store.ts";
import { confirmPolicy, parseAutoConfirm } from "../src/confirm-policy.ts";
import { fakeSmtp } from "./helpers/fake-smtp.ts";
import type { FakeSmtpOptions } from "./helpers/fake-smtp.ts";

const closers: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of closers) await c();
});

// Confirmations in Discord (docs/discord.md "Confirmations"): a card the owner may answer in the channel is posted with two buttons,
// and a press ends in the same confirmation code as the page. A fake gateway and a fake REST API in front of the real server.

const CHANNEL = "1575982468467531787";
const OWNER_ID = "123456789012345678";
const ID = "11111111-2222-4333-8444-555555555555";
const card = (extra: Partial<Card>): Card => ({ id: ID, kind: "email_send", state: "open", createdAt: "2026-12-02T10:00:00.000Z", expiresAt: "2026-12-02T10:30:00.000Z", action: "new", summary: "Email to a@example.test", display: { To: "a@example.test", Body: "Hi,\nsee you *Friday*." }, digest: "sha256:abc", ...extra });
const shown = (c: Card) => channelCard(c, cardSurface(c));

// ---- the mapping ------------------------------------------------------------------------------------------------------------------------

test("a card becomes channel text in the card's own order, with its two plain-language buttons", () => {
  const c = shown(card({}));
  assert.deepEqual(c.buttons, [{ label: "Send email", style: "primary", verb: "confirm" }, { label: "Don't send", style: "secondary", verb: "cancel" }]);
  const lines = c.text.split("\n");
  assert.equal(lines[0], "**Send an email**");
  assert.ok(c.text.includes("> **To:** a@example.test"));
  assert.ok(c.text.includes("> **Body:** Hi,\n> see you \\*Friday\\*."), "every line of a value stays quoted, and record text stays literal");
  assert.ok(c.text.includes("**Send this exactly as shown?**"));
  assert.ok(!/Send email|Don't send/.test(c.text), "buttons are buttons, never text");
});

test("no buttons in a channel for host, server and workspace kinds, for a card that cannot be shown whole, or for a settled card", () => {
  for (const kind of ["ops_sys", "ops_admin", "workspace_op"] as const) assert.deepEqual(shown(card({ kind, action: "x", warnings: [] })).buttons, [], kind);
  assert.deepEqual(shown(card({ display: { Body: "x".repeat(CHANNEL_FIELD_MAX + 1) } })).buttons, [], "a long body is confirmed where it can be read in full");
  assert.deepEqual(shown(card({ kind: "job_launch", routine: "orbit", brief: "y".repeat(CHANNEL_FIELD_MAX + 1), display: undefined })).buttons, []);
  assert.equal(shown(card({ kind: "job_launch", routine: "orbit", brief: "Build the exporter.", display: undefined })).buttons.length, 2);
  assert.ok(shown(card({ kind: "job_launch", routine: "orbit", brief: "Build the exporter.", display: undefined })).text.includes("> **Brief:** Build the exporter."));
  assert.deepEqual(shown(card({ state: "confirmed" })).buttons, []);
});

// ---- the bot in front of the real server ------------------------------------------------------------------------------------------------

type Sent = { method: string; path: string; body: any };
// The mailbox for the email cards: a fake Gmail SMTP server on a local socket (no real email), synthetic credentials built at run time.
const MAIL_USER = "owner@example.com";
const MAIL_PASSWORD = "wxyz".repeat(4);
async function mailbox(dir: string, smtpOpts: Partial<FakeSmtpOptions> = {}) {
  const smtp = await fakeSmtp({ user: MAIL_USER, pass: MAIL_PASSWORD, ...smtpOpts });
  closers.push(smtp.close);
  const store = integrationStore(join(dir, "state"), {});
  store.set("email", { address: MAIL_USER, password: MAIL_PASSWORD }, "ow…@example.com");
  const account = (): EmailAccount | undefined => {
    const v = store.stored("email");
    return v ? { address: v.address!, password: v.password!, managed: "self" } : undefined;
  };
  const mail = emailService(account, { connect: () => connect(1, "127.0.0.1"), deadlineMs: 500 });
  return { smtp, store, account, mail };
}

async function stack(steps: Parameters<typeof scripted>[0], o: { admin?: boolean; email?: Partial<FakeSmtpOptions>; failPatch?: boolean; failCallback?: boolean; sync?: boolean; auto?: boolean } = {}) {
  // Which message shows which card, as main.ts keeps it on disk: it outlives a restart of the channel.
  const cardIds: { v: Record<string, string> } = { v: {} };
  const hooks: { turn?: ChannelTurn; decide?: ChannelDecide } = {};
  const dir = mkdtempSync(join(tmpdir(), "discord-cards-"));
  const box = o.email ? await mailbox(dir, o.email) : undefined;
  let sender: ReturnType<typeof emailSender> | undefined;
  const x = rig({
    dir,
    model: scripted(steps),
    ...(o.admin ? { admin: true } : {}),
    extra: ({ proposals }) => {
      if (box) sender = emailSender({ account: box.account, store: box.store, mail: box.mail, proposals, ledger: jsonStore(dir, "email-send", []), instance: "orbit", owner: OWNER, connect: box.smtp.connect, deadlineMs: 1500, log: () => {} });
      const integrations = box ? { integrations: { store: box.store, calendar: { status: () => ({ port: "calendar", state: "mock", impl: "none", detail: "", verifiedAt: "" }), problems: () => new Map() } as never, email: box.mail, send: sender } } : {};
      return { assistantDir: join(dir, "assistant"), channels: { onTurn: (turn: ChannelTurn, decide: ChannelDecide) => ((hooks.turn = turn), (hooks.decide = decide)), ...(o.sync ? { cardChanged: (id: string) => ch?.cardChanged(id) } : {}) }, ...(o.auto ? { confirmations: confirmPolicy({ config: parseAutoConfirm({}), store: jsonStore(undefined, "auto-dc", { launches: [] as string[] }) }) } : {}), ...integrations };
    },
  });
  if (sender) await sender.enable(MAIL_USER, OWNER);
  assert.ok(hooks.turn && hooks.decide, "the server handed the channel its turn and decide hooks");
  const sent: Sent[] = [];
  let n = 0;
  let statuses = 0;
  const sockets: any[] = [];
  class FakeSocket {
    out: any[] = [];
    listeners: Record<string, ((ev: any) => void)[]> = {};
    url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(data: string) {
      this.out.push(JSON.parse(data));
    }
    close() {}
    addEventListener(type: string, fn: (ev: any) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    receive(p: object) {
      for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(p) });
    }
  }
  const fakeFetch = (async (url: string, init: any) => {
    const path = url.replace("https://discord.com/api/v10", "");
    sent.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body) : undefined });
    if (o.failPatch && init.method === "PATCH") return new Response(JSON.stringify({ message: "Unknown Message" }), { status: 500 });
    if (o.failCallback && /\/callback$/.test(path)) return new Response(JSON.stringify({ message: "Unknown interaction" }), { status: 404 });
    if (path === "/gateway/bot") return new Response(JSON.stringify({ url: "wss://gateway.discord.gg" }), { status: 200 });
    // A turn's status message (small text, sent silently: src/discord.ts statusText) is numbered apart from the conversation's
    // messages, so "posted-2" stays the card whether or not the turn showed one.
    if (init.method === "POST" && /^-# /.test(JSON.parse(init.body ?? "{}").content ?? "") && JSON.parse(init.body).flags === 4096) return new Response(JSON.stringify({ id: `status-${++statuses}` }), { status: 200 });
    return new Response(JSON.stringify({ id: `posted-${++n}` }), { status: 200 });
  }) as typeof fetch;
  // The channel and its gateway connection. `restart` stops it and starts a new one on the same server, as an ORBIT restart does: the
  // new channel has no memory of earlier presses, and the server keeps its cards.
  let ch!: ReturnType<typeof discordChannel>;
  let ws: any;
  const openChannel = async () => {
    const had = sockets.length;
    ch = discordChannel({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, hooks.turn!, { fetch: fakeFetch, WebSocket: FakeSocket as any, random: () => 0.5, log: () => undefined, webUrl: "https://orbit.example.test", decide: hooks.decide, cardStore: { read: () => cardIds.v, write: (v) => void (cardIds.v = v) } });
    ch.start();
    const opened = ch;
    closers.push(() => opened.stop());
    for (let i = 0; i < 200 && sockets.length === had; i++) await new Promise((r) => setTimeout(r, 5));
    ws = sockets.at(-1)!;
    ws.receive({ op: 10, d: { heartbeat_interval: 3_600_000 } });
    ws.receive({ op: 0, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: "wss://resume.discord.gg", user: { id: "999999999999999999", username: "Orbit" } } });
  };
  await openChannel();
  const restart = async () => {
    ch.stop();
    await openChannel();
  };
  let seq = 1;
  const say_ = async (content: string) => {
    ws.receive({ op: 0, s: ++seq, t: "MESSAGE_CREATE", d: { id: `m${seq}`, type: 0, channel_id: CHANNEL, author: { id: OWNER_ID }, content } });
    await new Promise((r) => setTimeout(r, 20));
    await ch.idle();
  };
  // A press as Discord delivers it (a DM carries `user`, a server channel `member`). `wait: false` delivers it without waiting, so
  // several presses can arrive while the first is still being decided.
  // `id` delivers an interaction id already delivered (the gateway replaying it); `content` is the card message as it reads now.
  const press = async (customId: string, o: { user?: string; channel?: string; message?: string; dm?: boolean; components?: unknown[]; wait?: boolean; id?: string; content?: string } = {}) => {
    const who = { id: o.user ?? OWNER_ID };
    const iid = o.id ?? `i${seq + 1}`;
    ws.receive({ op: 0, s: ++seq, t: "INTERACTION_CREATE", d: { id: iid, token: `tok-${iid}`, type: 3, channel_id: o.channel ?? CHANNEL, ...(o.dm ? { user: who } : { member: { user: who } }), message: { id: o.message ?? "posted-2", content: o.content ?? "🔒 card", ...(o.components ? { components: o.components } : {}) }, data: { component_type: 2, custom_id: customId } } });
    if (o.wait !== false) {
      await new Promise((r) => setTimeout(r, 20));
      await ch.idle();
    }
    return iid;
  };
  // The conversation's messages (replies and cards), and the turn status messages apart from them.
  const isStatus = (s: Sent) => s.method === "POST" && s.path === `/channels/${CHANNEL}/messages` && s.body?.flags === 4096 && /^-# /.test(s.body?.content ?? "");
  const posts = () => sent.filter((s) => s.method === "POST" && s.path === `/channels/${CHANNEL}/messages` && !isStatus(s));
  const status = () => [...sent.filter(isStatus), ...sent.filter((s) => s.method === "PATCH" && /\/messages\/status-\d+$/.test(s.path))];
  const callbacks = () => sent.filter((s) => /^\/interactions\/.+\/callback$/.test(s.path));
  const patches = () => sent.filter((s) => s.method === "PATCH" && !/\/messages\/status-\d+$/.test(s.path));
  return {
    x,
    get ch() {
      return ch;
    },
    restart,
    sent,
    say: say_,
    press,
    posts,
    status,
    callbacks,
    patches,
    smtp: box?.smtp,
    decide: hooks.decide!,
  };
}
const LAUNCH = [{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Build the garden sensor CSV exporter with tests." })] }, say("It is waiting for you.")];

test("a waiting launch is posted as a card with buttons; only the owner's press in this channel confirms it, once", async () => {
  const s = await stack(LAUNCH);
  await s.say("launch the exporter build");
  const posts = s.posts();
  assert.equal(posts.length, 2, "the reply, then the card");
  // The admin install sees which tool ran, in one status message that ends as the turn's trace.
  assert.equal(s.status().at(-1)!.body.content, "-# 🔧 1 step: `job_launch`");
  assert.doesNotMatch(posts[0]!.body.content, /waiting for your confirmation on/, "nothing is sent to the web page for this one");
  const cardPost = posts[1]!.body;
  // Job cards read as on the web page (src/a2ui.ts jobWordsOf): the question as the title, one sentence, "Start build" and "Cancel".
  assert.match(cardPost.content, /^🔒 \*\*Start this build\?\*\*/);
  assert.match(cardPost.content, /> \*\*Brief:\*\* Build the garden sensor CSV exporter with tests\./);
  assert.deepEqual(cardPost.allowed_mentions, { parse: [] });
  const [yes, no] = cardPost.components[0].components;
  assert.equal(yes.label, "Start build");
  assert.equal(no.label, "Cancel");
  assert.match(yes.custom_id, /^orbit:confirm:[0-9a-f-]{36}$/);
  assert.equal(no.custom_id, yes.custom_id.replace("confirm", "cancel"));
  assert.deepEqual(s.x.fired, []);

  await s.press(yes.custom_id, { user: "111111111111111111" });
  assert.equal(s.callbacks().at(-1)!.body.data.flags, 64, "someone else gets a private refusal");
  await s.press(yes.custom_id, { channel: "222222222222222222" });
  await s.press("orbit:confirm:not-a-card");
  assert.deepEqual(s.x.fired, [], "none of those launched anything");
  assert.equal(s.patches().length, 0);

  const before = s.callbacks().length;
  await s.press(yes.custom_id, { components: cardPost.components });
  const ack = s.callbacks()[before]!.body;
  assert.equal(ack.type, 7, "acknowledged at once by updating the card's own message");
  assert.match(ack.data.content, /⏳ In progress/);
  assert.deepEqual(ack.data.components[0].components.map((b: any) => b.disabled), [true, true], "both buttons are disabled while it runs");
  assert.equal(s.x.fired.length, 1, "launched once");
  const patch = s.patches().at(-1)!;
  assert.equal(patch.path, `/channels/${CHANNEL}/messages/posted-2`);
  assert.deepEqual(patch.body.components, [], "the buttons are gone");
  assert.match(patch.body.content, /Job started\. You confirmed this/);
  assert.match(patch.body.content, /✅ Done\./);
  assert.ok(s.sent.indexOf(s.callbacks()[before]!) < s.sent.indexOf(patch), "the acknowledgement went before the result");

  const patches = s.patches().length;
  await s.press(yes.custom_id);
  assert.equal(s.x.fired.length, 1, "a second press launches nothing");
  assert.equal(s.patches().length, patches, "and leaves the answered card as it is");
  assert.equal(s.callbacks().at(-1)!.body.data.flags, 64);
  assert.match(s.callbacks().at(-1)!.body.data.content, /Already answered: ✅ Done\.\nNothing was done again\./);
  s.ch.stop();
});

test("Cancel from the channel cancels the card and nothing runs", async () => {
  const s = await stack(LAUNCH);
  await s.say("launch it");
  const no = s.posts()[1]!.body.components[0].components[1];
  await s.press(no.custom_id);
  assert.deepEqual(s.x.fired, []);
  assert.match(s.patches().at(-1)!.body.content, /🚫 Cancelled\. Nothing was done\./);
  assert.equal(s.x.proposals.list().length, 0);
  s.ch.stop();
});

test("a server operation gets no buttons in the channel: it waits on the web page, and a forged press is refused", async () => {
  const s = await stack([{ text: "", calls: [call("ops_propose_restart_orbit", {})] }, say("Proposed a restart.")], { admin: true });
  await s.say("restart orbit");
  const posts = s.posts();
  assert.equal(posts.length, 1, "no card message");
  assert.match(posts[0]!.body.content, /1 proposal is waiting for your confirmation on the web page\. Nothing has run yet\.$/);
  // A link button straight to the conversation in the web app. It has no custom_id: it cannot be pressed as a confirmation.
  assert.deepEqual(posts[0]!.body.components, [{ type: 1, components: [{ type: 2, style: 5, label: "Open the web app", url: "https://orbit.example.test/#assistant" }] }]);
  const open = s.x.proposals.list();
  assert.equal(open.length, 1);
  await s.press(`orbit:confirm:${open[0]!.id}`);
  assert.deepEqual(s.x.helper.calls, [], "nothing was dispatched to the helper");
  assert.equal(s.x.proposals.list().length, 1, "the proposal is still open for the web page");
  const refusal = s.callbacks().at(-1)!.body;
  assert.equal(refusal.type, 4);
  assert.equal(refusal.data.flags, 64, "refused privately");
  assert.match(refusal.data.content, /confirmed on the web page only/);
  assert.match(refusal.data.content, /https:\/\/orbit\.example\.test\/#assistant$/, "and the refusal links there too");
  assert.equal(s.patches().length, 0, "no message of ORBIT's is rewritten by a forged press");
  s.ch.stop();
});

// ---- an email sent from Discord (the reported symptom: a Confirm that sent the email but showed a misleading result) ----------------

const EMAIL = [{ text: "", calls: [call("email_propose_send", { to: "alex@example.com", subject: "Saturday", body: "See you at 10." })] }, say("Proposed. Not sent until you confirm.")];
async function emailCard(o: Parameters<typeof stack>[1] = {}) {
  const s = await stack(EMAIL, { email: {}, ...o });
  await s.say("email Alex that I'll see him at 10");
  const cardPost = s.posts().at(-1)!.body;
  assert.match(cardPost.content, /^🔒 \*\*Send an email\*\*/, JSON.stringify(s.posts().map((p) => p.body.content)));
  const [yes, no] = cardPost.components[0].components;
  return { s, cardPost, yes, no, id: String(yes.custom_id).split(":")[2]! };
}

test("email, first press in a DM: acknowledged at once with the buttons disabled, sent once, and shown as Sent only on Gmail's recorded acceptance", async () => {
  const { s, cardPost, yes } = await emailCard();
  assert.equal(s.smtp!.transactions.length, 0, "nothing is sent before the press");
  await s.press(yes.custom_id, { dm: true, components: cardPost.components });
  const ack = s.callbacks().at(-1)!.body;
  assert.equal(ack.type, 7);
  assert.match(ack.data.content, /⏳ In progress/);
  assert.ok(ack.data.components[0].components.every((b: any) => b.disabled === true));
  assert.equal(s.smtp!.transactions.length, 1, "sent once");
  const patch = s.patches().at(-1)!;
  assert.deepEqual(patch.body.components, []);
  assert.match(patch.body.content, /✅ Sent: Gmail accepted the message for delivery \(not proof of delivery/);
  assert.doesNotMatch(patch.body.content, /⚠️/);
  s.ch.stop();
});

test("email, repeated and concurrent presses (Confirm twice, then Cancel) while it is being sent: one send, an in-progress answer, and the result is not overwritten", async () => {
  const { s, yes, no } = await emailCard();
  await s.press(yes.custom_id, { wait: false });
  await s.press(yes.custom_id, { wait: false });
  await s.press(no.custom_id, { wait: false });
  await new Promise((r) => setTimeout(r, 20));
  await s.ch.idle();
  assert.equal(s.smtp!.transactions.length, 1, "exactly one send");
  const cbs = s.callbacks().slice(-3).map((c) => c.body);
  assert.equal(cbs[0].type, 7);
  for (const c of cbs.slice(1)) {
    assert.equal(c.type, 4);
    assert.equal(c.data.flags, 64, "answered privately");
    assert.match(c.data.content, /⏳ In progress: this is already being handled\. Nothing will run twice/);
  }
  assert.equal(s.patches().length, 1, "one result written on the card");
  assert.match(s.patches()[0]!.body.content, /✅ Sent:/);

  // A later press on the answered card: privately "already", nothing sent, the card keeps its result.
  await s.press(yes.custom_id);
  assert.equal(s.smtp!.transactions.length, 1);
  assert.equal(s.patches().length, 1);
  assert.match(s.callbacks().at(-1)!.body.data.content, /Already answered: ✅ Sent:/);
  // After a restart (no memory in the channel) the server answers from its records: Already sent, nothing sent again.
  const again = await s.decide(String(yes.custom_id).split(":")[2]!, "confirm");
  assert.equal(again.outcome, "already");
  assert.match(again.text, /^Already sent: Gmail accepted it earlier \(not proof of delivery\)\. Nothing was sent again\.$/);
  assert.equal(s.smtp!.transactions.length, 1);
  s.ch.stop();
});

test("email, expired confirmation: nothing is sent and the card says Expired", async () => {
  const { s, yes, id, cardPost } = await emailCard();
  assert.ok(s.x.proposals.take(id), "the proposal is gone (expired, or lost in a restart)");
  await s.press(yes.custom_id, { components: cardPost.components });
  assert.equal(s.smtp!.transactions.length, 0);
  // Answered from the server's record in the press's own acknowledgement: the card loses its buttons and says Expired.
  const ack = s.callbacks().at(-1)!.body;
  assert.equal(ack.type, 7);
  assert.deepEqual(ack.data.components, []);
  assert.match(ack.data.content, /⌛ Expired: this proposal expired or was lost in a restart\. Nothing was done\./i);
  assert.doesNotMatch(ack.data.content, /✅|Sent:|In progress/);
  assert.equal(s.patches().length, 0);
  s.ch.stop();
});

test("email, Discord update failure after Gmail accepted it: never sent again, and the result is posted as a new message", async () => {
  const { s, yes, id } = await emailCard({ failPatch: true, failCallback: true });
  await s.press(yes.custom_id);
  assert.equal(s.smtp!.transactions.length, 1, "the acknowledgement and the card edit both failed: still exactly one send");
  assert.equal(s.patches().length, 1, "the card edit was tried once, never retried by deciding again");
  assert.match(s.posts().at(-1)!.body.content, /^✅ Sent: Gmail accepted the message for delivery/);
  await s.press(yes.custom_id);
  assert.equal(s.smtp!.transactions.length, 1, "a press after the failed update sends nothing");
  const again = await s.decide(id, "confirm");
  assert.equal(again.outcome, "already");
  assert.match(again.text, /^Already sent/);
  assert.equal(s.smtp!.transactions.length, 1);
  s.ch.stop();
});

test("email, Gmail gives no answer: the card says the outcome is unknown, never Sent, and nothing is retried", async () => {
  const { s, yes } = await emailCard({ email: { endOfData: "hang" } });
  await s.press(yes.custom_id);
  assert.equal(s.smtp!.transactions.length, 1);
  const patch = s.patches().at(-1)!;
  assert.match(patch.body.content, /⚠️ Outcome UNKNOWN/);
  assert.doesNotMatch(patch.body.content, /✅|Sent:/);
  s.ch.stop();
});

// ---- review of PR 24: what is said about a card whose result is not on record, and a press that changed nothing ------------------------

test("email, a press while another confirmation is still sending: 'in progress or unknown', never 'not sent'", async () => {
  const { s, yes, id } = await emailCard({ email: { endOfData: "hang" } });
  // The first confirmation is in flight (Gmail has not answered): the card is claimed and has no recorded result yet.
  await s.press(yes.custom_id, { wait: false });
  await new Promise((r) => setTimeout(r, 20));
  // A second decision reaching the server meanwhile (the web page, or a channel that restarted and lost its in-flight memory).
  const during = await s.decide(id, "confirm");
  assert.equal(during.ok, false);
  assert.equal(during.outcome, "unknown");
  assert.match(during.text, /being sent right now, or its outcome is unknown\. Check Gmail's Sent folder/);
  assert.doesNotMatch(during.text, /not sent/);
  assert.notEqual(during.open, true, "the card is claimed, so it is not offered again");
  await s.ch.idle();
  assert.equal(s.smtp!.transactions.length, 1, "still one send");
  s.ch.stop();
});

test("a press that changed nothing on the server keeps the card's buttons and is not remembered as an answer", async () => {
  const calls: string[] = [];
  let fail = true;
  const sent: { method: string; path: string; body: any }[] = [];
  const sockets: any[] = [];
  class Sock {
    listeners: Record<string, ((ev: any) => void)[]> = {};
    constructor() {
      sockets.push(this);
    }
    send() {}
    close() {}
    addEventListener(type: string, fn: (ev: any) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    receive(p: object) {
      for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(p) });
    }
  }
  const fakeFetch = (async (url: string, init: any) => {
    const path = url.replace("https://discord.com/api/v10", "");
    sent.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(path === "/gateway/bot" ? { url: "wss://gateway.discord.gg" } : { id: "posted-1" }), { status: 200 });
  }) as typeof fetch;
  // The server's answer to a press that changed nothing: failed, and the card is still open and answerable there.
  const decide: ChannelDecide = async (cardId, verb) => {
    calls.push(`${verb}:${cardId}`);
    return fail ? { ok: false, outcome: "failed", text: "Not done: jobs are not available right now.", open: true } : { ok: true, outcome: "done", text: "Done." };
  };
  const ch = discordChannel({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, async () => ({ reply: "ok" }), { fetch: fakeFetch, WebSocket: Sock as any, random: () => 0.5, log: () => undefined, decide });
  ch.start();
  for (let i = 0; i < 200 && !sockets.length; i++) await new Promise((r) => setTimeout(r, 5));
  const ws = sockets[0]!;
  ws.receive({ op: 10, d: { heartbeat_interval: 3_600_000 } });
  ws.receive({ op: 0, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: "wss://resume.discord.gg", user: { id: "999999999999999999", username: "Orbit" } } });
  const buttons = [{ type: 1, components: [{ type: 2, style: 1, label: "Start build", custom_id: `orbit:confirm:${ID}` }, { type: 2, style: 2, label: "Cancel", custom_id: `orbit:cancel:${ID}` }] }];
  let seq = 1;
  const press = async () => {
    ws.receive({ op: 0, s: ++seq, t: "INTERACTION_CREATE", d: { id: `i${seq}`, token: `t${seq}`, type: 3, channel_id: CHANNEL, member: { user: { id: OWNER_ID } }, message: { id: "m1", content: "🔒 **Start this build?**", components: buttons }, data: { component_type: 2, custom_id: `orbit:confirm:${ID}` } } });
    await new Promise((r) => setTimeout(r, 20));
    await ch.idle();
  };
  await press();
  const first = sent.filter((x) => x.method === "PATCH").at(-1)!.body;
  assert.match(first.content, /⚠️ Not done: jobs are not available right now\.\nThis is still waiting: you can press again\./);
  assert.deepEqual(first.components, buttons, "the buttons are back, enabled");
  // The second press reaches the server again (it is not answered from a cache), and this time it runs.
  fail = false;
  await press();
  assert.deepEqual(calls, [`confirm:${ID}`, `confirm:${ID}`]);
  const second = sent.filter((x) => x.method === "PATCH").at(-1)!.body;
  assert.match(second.content, /✅ Done\./);
  assert.deepEqual(second.components, [], "answered: the buttons are gone");
  // Now it is answered: a third press is answered privately from memory and never reaches the server.
  await press();
  assert.equal(calls.length, 2);
  assert.match(sent.filter((x) => /callback$/.test(x.path)).at(-1)!.body.data.content, /Already answered: ✅ Done\./);
  ch.stop();
});

// ---- regression after PR 24: a fresh confirmation showed Sent on the card plus a contradictory private warning on it --------------------
// The exact warning text is emitted by no code of ORBIT's (see the job summary). These cover the paths where a press on a card that was
// already settled reached the decision path and rewrote, or answered on top of, a card that had a result.

test("email, confirmed on the web page, then Confirm pressed on the channel card's stale buttons: Already sent, nothing sent again, no in-progress", async () => {
  const { s, cardPost, yes, id } = await emailCard();
  // The page's Confirm, with the digest of the card it shows (as src/web/a2ui.js sends it).
  const digest = (s.x.proposals.peek(id) as { digest?: string } | undefined)?.digest;
  const web = await s.x.api(`/chat/proposals/${id}/confirm`, "POST", { digest });
  assert.equal(web.status, 200, JSON.stringify(web.data));
  assert.equal(s.smtp!.transactions.length, 1, "sent once, from the web page");
  // The channel's card message still shows its two live buttons (the web page does not edit Discord).
  await s.press(yes.custom_id, { components: cardPost.components, content: cardPost.content });
  assert.equal(s.smtp!.transactions.length, 1, "nothing is sent again");
  assert.equal(s.callbacks().length, 1, "exactly one answer to the press");
  const ack = s.callbacks()[0]!.body;
  assert.equal(ack.type, 7, "the card message itself is brought up to date");
  assert.deepEqual(ack.data.components, [], "and loses its stale buttons");
  assert.match(ack.data.content, /ℹ️ Already sent: Gmail accepted it earlier \(not proof of delivery\)\. Nothing was sent again\./);
  assert.doesNotMatch(ack.data.content, /In progress|⚠️|Expired/);
  assert.equal(s.patches().length, 0, "no second write that could race the acknowledgement");
  // A further press: privately, from memory; the card is not touched.
  await s.press(yes.custom_id, { components: [], content: ack.data.content });
  assert.equal(s.callbacks().at(-1)!.body.data.flags, 64);
  assert.equal(s.patches().length, 0);
  assert.equal(s.smtp!.transactions.length, 1);
  s.ch.stop();
});

test("email, Sent from a DM, then after an ORBIT restart a press on the answered card: answered privately with the stored outcome, the Sent card untouched", async () => {
  const { s, cardPost, yes } = await emailCard();
  await s.press(yes.custom_id, { dm: true, components: cardPost.components });
  assert.equal(s.smtp!.transactions.length, 1);
  const sentCard = s.patches().at(-1)!.body;
  assert.match(sentCard.content, /✅ Sent: Gmail accepted/);
  await s.restart();
  const callbacks = s.callbacks().length;
  // The message as Discord now has it: the Sent result, no buttons.
  await s.press(yes.custom_id, { dm: true, components: [], content: sentCard.content });
  assert.equal(s.smtp!.transactions.length, 1, "nothing is sent again");
  assert.equal(s.patches().length, 1, "the Sent card is never rewritten");
  const answers = s.callbacks().slice(callbacks).map((c) => c.body);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].type, 4);
  assert.equal(answers[0].data.flags, 64, "answered privately");
  assert.match(answers[0].data.content, /^ℹ️ Already sent: Gmail accepted it earlier \(not proof of delivery\)\. Nothing was sent again\.$/);
  s.ch.stop();
});

test("email, the gateway delivers the same press twice: it is answered and decided once, and the Sent card gets no second answer", async () => {
  const { s, cardPost, yes } = await emailCard();
  const iid = await s.press(yes.custom_id, { components: cardPost.components });
  assert.equal(s.smtp!.transactions.length, 1);
  assert.match(s.patches().at(-1)!.body.content, /✅ Sent:/);
  const callbacks = s.callbacks().length;
  // A replay of the same interaction, during the decision and after it.
  await s.press(yes.custom_id, { id: iid, components: [], content: s.patches().at(-1)!.body.content });
  assert.equal(s.callbacks().length, callbacks, "a replayed interaction is not answered again (it can be answered only once)");
  assert.equal(s.patches().length, 1);
  assert.equal(s.smtp!.transactions.length, 1);

  const { s: t, cardPost: post2, yes: yes2 } = await emailCard();
  const first = await t.press(yes2.custom_id, { components: post2.components, wait: false });
  await t.press(yes2.custom_id, { id: first, components: post2.components, wait: false });
  await new Promise((r) => setTimeout(r, 20));
  await t.ch.idle();
  assert.equal(t.smtp!.transactions.length, 1);
  assert.deepEqual(t.callbacks().map((c) => c.body.type), [7], "one acknowledgement, no private 'in progress' on top of the result");
  assert.match(t.patches().at(-1)!.body.content, /✅ Sent:/);
  s.ch.stop();
  t.ch.stop();
});

test("a press naming a card that is not this conversation's is refused privately, and the message it is on is not rewritten", async () => {
  const { s, cardPost } = await emailCard();
  await s.press("orbit:confirm:99999999-2222-4333-8444-555555555555", { components: cardPost.components, content: cardPost.content });
  const refusal = s.callbacks().at(-1)!.body;
  assert.equal(refusal.type, 4);
  assert.equal(refusal.data.flags, 64);
  assert.match(refusal.data.content, /That card is not part of this conversation\. Nothing was done\./);
  assert.equal(s.patches().length, 0);
  assert.equal(s.smtp!.transactions.length, 0);
  s.ch.stop();
});

// ---- one card on every surface (docs/a2ui.md) -------------------------------------------------------------------------------------------

test("a card answered on the web page is brought up to date in the channel at once, even after a restart, and never decided again", async () => {
  const s = await stack(LAUNCH, { sync: true });
  await s.say("launch the exporter build");
  const cardPost = s.posts()[1]!.body;
  const [yes] = cardPost.components[0].components;
  const id = String(yes.custom_id).split(":")[2]!;
  // The channel restarts (an ORBIT restart): it remembers only which message shows which card.
  await s.restart();
  const digest = (s.x.proposals.peek(id) as { digest?: string } | undefined)?.digest;
  const web = await s.x.api(`/chat/proposals/${id}/confirm`, "POST", { digest });
  assert.ok(web.status < 300, JSON.stringify(web.data).slice(0, 200));
  await s.ch.idle();
  assert.equal(s.x.fired.length, 1, "launched once, from the web page");
  const patch = s.patches().at(-1)!;
  assert.match(patch.path, new RegExp(`^/channels/${CHANNEL}/messages/posted-\\d+$`), "the card's own message, by the id Discord gave it");
  assert.deepEqual(patch.body.components, [], "its buttons are gone without anyone pressing them");
  assert.match(patch.body.content, /Job started\. You confirmed this/, "it reads as the settled card does on the page");
  assert.doesNotMatch(patch.body.content, /Already|🔒/);
  assert.equal(s.callbacks().length, 0, "nothing was pressed here");
  // A press on a copy of the old buttons is answered privately from memory; nothing runs again.
  await s.press(yes.custom_id);
  assert.equal(s.callbacks().at(-1)!.body.data.flags, 64);
  assert.equal(s.x.fired.length, 1);
  assert.equal(s.patches().length, 1);
  s.ch.stop();
});

test("a card answered in the channel is written once, by the press: the change notice adds no second edit", async () => {
  const s = await stack(LAUNCH, { sync: true });
  await s.say("launch the exporter build");
  const cardPost = s.posts()[1]!.body;
  await s.press(cardPost.components[0].components[0].custom_id, { components: cardPost.components });
  await s.ch.idle();
  assert.equal(s.x.fired.length, 1);
  assert.equal(s.patches().length, 1, "only the press's own result");
  assert.match(s.patches()[0]!.body.content, /✅ Done\./);
  s.ch.stop();
});

test("an action that ran without a click shows its settled card in the channel after the reply, as the page does, with no buttons", async () => {
  const s = await stack(LAUNCH, { auto: true });
  await s.say("launch the exporter build");
  assert.equal(s.x.fired.length, 1, "the policy started it without a card to press");
  const posts = s.posts().map((p) => p.body);
  assert.equal(posts.length, 2, "the reply, then the settled card");
  assert.equal(posts[0]!.content, "It is waiting for you.");
  assert.match(posts[1]!.content, /^\*\*Build in orbit\*\*\nRun a build in orbit: Build the garden sensor CSV exporter with tests\.\n/);
  assert.match(posts[1]!.content, /Job started\. Done for you, no click needed/);
  assert.equal(posts[1]!.components, undefined, "nothing to press");
  assert.equal(posts[1]!.flags, 4096, "sent silently: the reply already notified");
  assert.doesNotMatch(posts[1]!.content, /Brief:/, "details stay folded away, as on the page");
  s.ch.stop();
});
