import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { cardSurface } from "../src/a2ui.ts";
import { channelCard, CHANNEL_FIELD_MAX } from "../src/channel-cards.ts";
import type { ChannelDecide } from "../src/channel-cards.ts";
import { discordChannel } from "../src/discord.ts";
import type { ChannelTurn } from "../src/discord.ts";
import type { Card } from "../src/threads.ts";
import { call, rig, say, scripted } from "./threads-fixture.ts";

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
async function stack(steps: Parameters<typeof scripted>[0], o: { admin?: boolean } = {}) {
  const hooks: { turn?: ChannelTurn; decide?: ChannelDecide } = {};
  const dir = mkdtempSync(join(tmpdir(), "discord-cards-"));
  const x = rig({ dir, model: scripted(steps), ...(o.admin ? { admin: true } : {}), extra: () => ({ assistantDir: join(dir, "assistant"), channels: { onTurn: (turn: ChannelTurn, decide: ChannelDecide) => ((hooks.turn = turn), (hooks.decide = decide)) } }) });
  assert.ok(hooks.turn && hooks.decide, "the server handed the channel its turn and decide hooks");
  const sent: Sent[] = [];
  let n = 0;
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
    if (path === "/gateway/bot") return new Response(JSON.stringify({ url: "wss://gateway.discord.gg" }), { status: 200 });
    return new Response(JSON.stringify({ id: `posted-${++n}` }), { status: 200 });
  }) as typeof fetch;
  const ch = discordChannel({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, hooks.turn!, { fetch: fakeFetch, WebSocket: FakeSocket as any, random: () => 0.5, log: () => undefined, webUrl: "https://orbit.example.test", decide: hooks.decide });
  ch.start();
  for (let i = 0; i < 200 && !sockets.length; i++) await new Promise((r) => setTimeout(r, 5));
  const ws = sockets[0]!;
  ws.receive({ op: 10, d: { heartbeat_interval: 3_600_000 } });
  ws.receive({ op: 0, s: 1, t: "READY", d: { session_id: "s1", resume_gateway_url: "wss://resume.discord.gg", user: { id: "999999999999999999", username: "Orbit" } } });
  let seq = 1;
  const say_ = async (content: string) => {
    ws.receive({ op: 0, s: ++seq, t: "MESSAGE_CREATE", d: { id: `m${seq}`, type: 0, channel_id: CHANNEL, author: { id: OWNER_ID }, content } });
    await new Promise((r) => setTimeout(r, 20));
    await ch.idle();
  };
  const press = async (customId: string, o: { user?: string; channel?: string; message?: string } = {}) => {
    ws.receive({ op: 0, s: ++seq, t: "INTERACTION_CREATE", d: { id: `i${seq}`, token: `tok${seq}`, type: 3, channel_id: o.channel ?? CHANNEL, member: { user: { id: o.user ?? OWNER_ID } }, message: { id: o.message ?? "posted-2", content: "🔒 card" }, data: { component_type: 2, custom_id: customId } } });
    await new Promise((r) => setTimeout(r, 20));
    await ch.idle();
    return `i${seq}`;
  };
  const posts = () => sent.filter((s) => s.method === "POST" && s.path === `/channels/${CHANNEL}/messages`);
  const callbacks = () => sent.filter((s) => /^\/interactions\/.+\/callback$/.test(s.path));
  const patches = () => sent.filter((s) => s.method === "PATCH");
  return { x, ch, sent, say: say_, press, posts, callbacks, patches };
}
const LAUNCH = [{ text: "", calls: [call("job_launch", { routine: "orbit", brief: "Build the garden sensor CSV exporter with tests." })] }, say("It is waiting for you.")];

test("a waiting launch is posted as a card with buttons; only the owner's press in this channel confirms it, once", async () => {
  const s = await stack(LAUNCH);
  await s.say("launch the exporter build");
  const posts = s.posts();
  assert.equal(posts.length, 2, "the reply, then the card");
  assert.doesNotMatch(posts[0]!.body.content, /waiting for your confirmation on/, "nothing is sent to the web page for this one");
  const cardPost = posts[1]!.body;
  assert.match(cardPost.content, /^🔒 \*\*Start a job\*\*/);
  assert.match(cardPost.content, /> \*\*Brief:\*\* Build the garden sensor CSV exporter with tests\./);
  assert.deepEqual(cardPost.allowed_mentions, { parse: [] });
  const [yes, no] = cardPost.components[0].components;
  assert.equal(yes.label, "Start job");
  assert.equal(no.label, "Not now");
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
  await s.press(yes.custom_id);
  assert.deepEqual(s.callbacks()[before]!.body, { type: 6 }, "acknowledged at once, as a deferred update");
  assert.equal(s.x.fired.length, 1, "launched once");
  const patch = s.patches().at(-1)!;
  assert.equal(patch.path, `/channels/${CHANNEL}/messages/posted-2`);
  assert.deepEqual(patch.body.components, [], "the buttons are gone");
  assert.match(patch.body.content, /Job started\. You confirmed this/);
  assert.match(patch.body.content, /✅ Done\./);

  await s.press(yes.custom_id);
  assert.equal(s.x.fired.length, 1, "a second press launches nothing");
  assert.match(s.patches().at(-1)!.body.content, /⚠️ This was already done/);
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
  assert.match(posts[0]!.body.content, /1 proposal is waiting for your confirmation on https:\/\/orbit\.example\.test/);
  const open = s.x.proposals.list();
  assert.equal(open.length, 1);
  await s.press(`orbit:confirm:${open[0]!.id}`);
  assert.deepEqual(s.x.helper.calls, [], "nothing was dispatched to the helper");
  assert.equal(s.x.proposals.list().length, 1, "the proposal is still open for the web page");
  assert.match(s.patches().at(-1)!.body.content, /confirmed on the web page only/);
  s.ch.stop();
});
