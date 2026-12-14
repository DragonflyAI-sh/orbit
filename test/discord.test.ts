import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discordChannel, INTENTS, MAX_CONTENT, selectDiscordChannel } from "../src/discord.ts";
import type { ChannelNotice, ChannelTurn, ChannelTurnResult } from "../src/discord.ts";
import type { ChannelAct, ChannelDecide } from "../src/channel-cards.ts";
import { call, OWNER, rig, say, scripted } from "./threads-fixture.ts";

// Discord as a chat channel (src/discord.ts) against a fake gateway and a fake REST API. Offline: nothing reaches Discord.

const CHANNEL = "1575982468467531787";
const OWNER_ID = "123456789012345678";
const BOT_ID = "999999999999999999";
const persona = (discord?: object) => ({ id: "nova", ...(discord ? { discord } : {}) });
const creds = (token?: string) => {
  const d = mkdtempSync(join(tmpdir(), "discord-cred-"));
  if (token !== undefined) writeFileSync(join(d, "nova.discord-bot"), token);
  return d;
};

test("selection: off when nothing is set, refused with the reason when partly set, on when all three are valid", () => {
  assert.ok("off" in selectDiscordChannel({}, persona()));
  const partial = selectDiscordChannel({ CREDENTIALS_DIRECTORY: creds("tok") }, persona({ channelId: CHANNEL }));
  assert.ok("invalid" in partial && /owner's Discord user id/.test(partial.invalid));
  const noToken = selectDiscordChannel({}, persona({ channelId: CHANNEL, ownerUserId: OWNER_ID }));
  assert.ok("invalid" in noToken && /nova\.discord-bot/.test(noToken.invalid));
  const env = selectDiscordChannel({ CREDENTIALS_DIRECTORY: creds("tok\n"), ORBIT_DISCORD_OWNER: OWNER_ID }, persona({ channelId: CHANNEL }));
  assert.deepEqual(env, { config: { token: "tok", channelId: CHANNEL, ownerId: OWNER_ID } }, "the env sets the owner; the token's trailing newline is dropped");
  const bad = selectDiscordChannel({ CREDENTIALS_DIRECTORY: creds("tok"), ORBIT_DISCORD_CHANNEL: "general" }, persona({ ownerUserId: OWNER_ID }));
  assert.ok("invalid" in bad && /channel id is not a Discord id/.test(bad.invalid));
});

type Sent = { method: string; path: string; body: any };
const GUILD = "1300000000000000001";
const APP_ID = "1400000000000000002";
function harness(turn: ChannelTurn, o: { gateway?: number; webUrl?: string; cdn?: (url: string) => Response; busyTries?: number; notifications?: () => ChannelNotice[]; refuseComponents?: boolean; webhooks?: "allowed" | "forbidden"; mirrorMaxMs?: number; act?: ChannelAct; decide?: ChannelDecide; photos?: boolean; photo?: (ref: string) => Buffer | undefined; refuseUpload?: boolean } = {}) {
  let hookMade = false;
  let posted = 0;
  const sent: Sent[] = [];
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    url: string;
    out: any[] = [];
    closed?: number;
    listeners: Record<string, ((ev: any) => void)[]> = {};
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(data: string) {
      this.out.push(JSON.parse(data));
    }
    close(code?: number) {
      this.closed = code;
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    emit(type: string, ev: any) {
      for (const fn of this.listeners[type] ?? []) fn(ev);
    }
    receive(p: object) {
      this.emit("message", { data: JSON.stringify(p) });
    }
  }
  const fakeFetch = (async (url: string, init: any) => {
    const path = url.replace("https://discord.com/api/v10", "");
    // A file upload arrives as multipart/form-data: recorded as its JSON part and what each file part is (never the bytes).
    if (init.body instanceof FormData) {
      const files = [...init.body.entries()].filter(([k]) => k !== "payload_json").map(([k, v]) => ({ part: k, filename: (v as File).name, type: (v as File).type, size: (v as File).size }));
      sent.push({ method: init.method, path, body: { ...JSON.parse(String(init.body.get("payload_json"))), files } });
      assert.equal(init.headers.authorization, "Bot tok");
      assert.equal(init.headers["content-type"], undefined, "the multipart boundary is set by the runtime, not by hand");
      if (o.refuseUpload) return new Response(JSON.stringify({ message: "Missing Permissions", code: 50013 }), { status: 403 });
      return new Response(JSON.stringify({ id: `p${++posted}`, channel_id: CHANNEL, attachments: files.map((f, i) => ({ id: String(i), filename: f.filename, size: f.size })) }), { status: 200 });
    }
    sent.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.startsWith("https://discord.com/")) assert.equal(init.headers.authorization, "Bot tok");
    else assert.equal(init.headers.authorization, undefined, "the bot token is never sent to the CDN");
    if (path === "/gateway/bot") return new Response(JSON.stringify({ url: "wss://gateway.discord.gg" }), { status: o.gateway ?? 200 });
    if (!url.startsWith("https://discord.com/")) return o.cdn ? o.cdn(url) : new Response("no", { status: 404 });
    // Shaped like Discord's answers: a created message comes back with its id, a channel with its server's id.
    if (init.method === "POST" && path === `/channels/${CHANNEL}/messages`) {
      if (o.refuseComponents && JSON.parse(init.body).components) return new Response(JSON.stringify({ code: 50035, message: "Invalid Form Body" }), { status: 400 });
      return new Response(JSON.stringify({ id: `p${++posted}`, channel_id: CHANNEL }), { status: 200 });
    }
    // Shaped like Get Channel Webhooks, Create Webhook (an Incoming webhook made by this application) and Execute Webhook with wait.
    const hookObject = { id: "1500000000000000004", type: 1, channel_id: CHANNEL, guild_id: GUILD, name: "Assistant conversation", avatar: null, token: "hook-token", application_id: APP_ID, user: { id: BOT_ID, username: "Nova", bot: true } };
    if (path === `/channels/${CHANNEL}/webhooks`) {
      if (o.webhooks === "forbidden") return new Response(JSON.stringify({ message: "Missing Permissions", code: 50013 }), { status: 403 });
      if (o.webhooks === "allowed" && init.method === "POST") return (hookMade = true), new Response(JSON.stringify(hookObject), { status: 200 });
      if (o.webhooks === "allowed") return new Response(JSON.stringify(hookMade ? [hookObject] : []), { status: 200 });
    }
    if (path.startsWith("/webhooks/1500000000000000004/hook-token")) return new Response(JSON.stringify({ id: `w${++posted}`, channel_id: CHANNEL, webhook_id: "1500000000000000004", author: { id: "1500000000000000004", username: JSON.parse(init.body).username, bot: true } }), { status: 200 });
    if ((init.method ?? "GET") === "GET" && path === `/channels/${CHANNEL}`) return new Response(JSON.stringify({ id: CHANNEL, type: 0, guild_id: GUILD }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const ch = discordChannel({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, turn, { fetch: fakeFetch, WebSocket: FakeSocket as any, random: () => 0.5, log: () => undefined, webUrl: o.webUrl, progressMs: 20, busyWaitMs: 10, busyTries: o.busyTries ?? 0, notifications: o.notifications, mirrorMaxMs: o.mirrorMaxMs, act: o.act, decide: o.decide, expirySlackMs: 10, photos: o.photos, photo: o.photo });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), "condition not reached");
  };
  const ready = async () => {
    ch.start();
    await until(() => sockets.length === 1);
    const ws = sockets[0]!;
    ws.receive({ op: 10, d: { heartbeat_interval: 3_600_000 } });
    ws.receive({ op: 0, s: 1, t: "READY", d: { v: 10, session_id: "s1", resume_gateway_url: "wss://resume.discord.gg", user: { id: BOT_ID, username: "Nova", bot: true }, application: { id: APP_ID, flags: 0 }, guilds: [{ id: GUILD, unavailable: true }] } });
    return ws;
  };
  const message = (ws: FakeSocket, d: object, s = 2) => ws.receive({ op: 0, s, t: "MESSAGE_CREATE", d: { id: `m${s}`, type: 0, channel_id: CHANNEL, author: { id: OWNER_ID }, content: "hello", ...d } });
  const posts = () => sent.filter((x) => x.method === "POST" && x.path === `/channels/${CHANNEL}/messages`);
  const edits = () => sent.filter((x) => x.method === "PATCH" && x.path.startsWith(`/channels/${CHANNEL}/messages/`));
  return { ch, sent, sockets, ready, message, posts, edits, until };
}

test("identifies with the message intents, goes live on READY, and runs only the owner's messages in its channel", async () => {
  const seen: string[] = [];
  const h = harness(async (text) => (seen.push(text), { reply: `echo: ${text}` }));
  const ws = await h.ready();
  assert.ok(ws.url.startsWith("wss://gateway.discord.gg/?v=10&encoding=json"));
  const identify = ws.out.find((p) => p.op === 2);
  assert.equal(identify.d.token, "tok");
  assert.equal(identify.d.intents, INTENTS);
  assert.equal(h.ch.status().state, "live");
  h.message(ws, { author: { id: "111111111111111111" }, content: "someone else" }, 2);
  h.message(ws, { author: { id: OWNER_ID, bot: true }, content: "a bot" }, 3);
  h.message(ws, { author: { id: BOT_ID }, content: "myself" }, 4);
  h.message(ws, { channel_id: "222222222222222222", content: "other channel" }, 5);
  h.message(ws, { content: "  what's up?  " }, 6);
  await h.until(() => h.posts().length === 1);
  await h.ch.idle();
  assert.deepEqual(seen, ["what's up?"], "only the owner's message in the channel reached the model");
  const [post] = h.posts();
  assert.equal(post!.body.content, "echo: what's up?");
  assert.deepEqual(post!.body.allowed_mentions, { parse: [] }, "a reply never pings anyone");
  assert.equal(post!.body.message_reference, undefined, "nothing came in between, so it reads as the next chat message, not a quoted reply");
  assert.equal(post!.body.flags, undefined, "a reply notifies like any chat message");
  assert.ok(h.sent.some((x) => x.path === `/channels/${CHANNEL}/typing`), "typing is shown while the turn runs");
  h.ch.stop();
});

test("a long reply is posted whole, in order, in parts within Discord's limit; proposals and errors are spelled out", async () => {
  const long = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: ${"x".repeat(180)}`).join("\n\n");
  const results: ChannelTurnResult[] = [{ reply: long }, { reply: "Proposed.", proposals: 2 }, { busy: true }, { error: "model is down" }];
  const h = harness(async () => results.shift()!, { webUrl: "http://vultr:8792/" });
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.ok(h.posts().length >= 3, "split into several messages");
  const parts = h.posts().map((p) => p.body.content as string);
  assert.ok(parts.every((p) => p.length <= MAX_CONTENT));
  assert.equal(parts.join(""), long, "joined again, the parts are exactly the reply");
  const n = h.posts().length;
  h.message(ws, {}, 3);
  h.message(ws, {}, 4);
  h.message(ws, {}, 5);
  await h.until(() => h.ch.handled() === 4);
  await h.ch.idle();
  await h.ch.idle();
  const [proposed, busy, failed] = h.posts().slice(n).map((p) => p.body.content as string);
  // What cannot be answered in the channel links straight to the conversation in the web app.
  assert.match(proposed!, /^Proposed\.\n\n🔒 2 proposals are waiting for your confirmation on http:\/\/vultr:8792\/#assistant\. Nothing has run yet\.$/);
  assert.equal(busy, "⏳ Another reply is still running, so this message was not run. Send it again in a moment.", "no guess about which interface the other reply came from");
  assert.match(failed!, /⚠️ model is down/);
  h.ch.stop();
});

test("Message Content Intent off (close 4014) or a refused token is down with the fix, and never retried", async () => {
  const h = harness(async () => ({ reply: "never" }));
  const ws = await h.ready();
  ws.emit("close", { code: 4014 });
  assert.equal(h.ch.status().state, "down");
  assert.match(h.ch.status().detail, /Message Content Intent/);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(h.sockets.length, 1, "no reconnect");
  h.ch.stop();
  const bad = harness(async () => ({ reply: "never" }), { gateway: 401 });
  bad.ch.start();
  await bad.until(() => bad.ch.status().detail.includes("token"));
  assert.equal(bad.ch.status().state, "down");
  assert.equal(bad.sockets.length, 0);
  bad.ch.stop();
});

test("a dropped connection resumes the same session", async () => {
  const h = harness(async () => ({ reply: "ok" }));
  const ws = await h.ready();
  ws.emit("close", { code: 1006 });
  assert.equal(h.ch.status().state, "degraded");
  await h.until(() => h.sockets.length === 2);
  const again = h.sockets[1]!;
  assert.ok(again.url.startsWith("wss://resume.discord.gg/"));
  again.receive({ op: 10, d: { heartbeat_interval: 3_600_000 } });
  assert.deepEqual(again.out.find((p) => p.op === 6)?.d, { token: "tok", session_id: "s1", seq: 1 });
  again.receive({ op: 0, s: 2, t: "RESUMED", d: {} });
  assert.equal(h.ch.status().state, "live");
  h.ch.stop();
});

test("server: a channel turn is an owner turn in the Assistant conversation, stored and shown on the page", async () => {
  const d = mkdtempSync(join(tmpdir(), "discord-srv-"));
  let turn: ChannelTurn | undefined;
  const x = rig({ dir: d, extra: () => ({ assistantDir: join(d, "assistant"), channels: { onTurn: (t: ChannelTurn) => (turn = t), describe: "Web chat at /, and Discord." } }), model: scripted([say("Hello from Discord, Rai.")]) });
  assert.ok(turn, "the server hands the channel its turn function");
  const out = await turn!("hi from my phone");
  assert.deepEqual(out, { reply: "Hello from Discord, Rai." });
  x.caller.who = OWNER;
  const view = (await x.api("/assistant")).data.assistant;
  assert.deepEqual(view.chunks.flatMap((c: any) => c.messages.map((m: any) => m.text)), ["hi from my phone", "Hello from Discord, Rai."]);
  const channel = (await x.api("/status")).data.ports.find((p: any) => p.port === "channel");
  assert.equal(channel.detail, "Web chat at /, and Discord.");
  assert.match((await turn!(" ")).error ?? "", /1-/);
});

test("notifications through the bot: posted in the channel, never pinging, rewritten for the persona, the message id is the receipt", async () => {
  const { discordBotSink } = await import("../src/discord.ts");
  const seen: { url: string; body: any; auth: string }[] = [];
  const ok = (async (url: string, init: any) => (seen.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization }), new Response(JSON.stringify({ id: "555" }), { status: 200 }))) as typeof fetch;
  const sink = discordBotSink({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, { fetch: ok, rewrite: (t) => t.replace("ORBIT", "Nova") });
  assert.equal(await sink.send("ORBIT: memory is down" + "x".repeat(3000)), "555");
  assert.equal(seen[0]!.url, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  assert.equal(seen[0]!.auth, "Bot tok");
  assert.ok(seen[0]!.body.content.startsWith("-# 🔔 Notification\nNova: memory is down") && seen[0]!.body.content.length === MAX_CONTENT);
  assert.equal(seen[0]!.body.flags, undefined);
  await sink.send("ORBIT part is down", { urgent: true });
  assert.equal(seen[1]!.body.content, "⚠️ **Needs attention**\nNova part is down");
  await sink.send("PR ready", { silent: true });
  assert.equal(seen[2]!.body.flags, 4096, "a silent notification carries SUPPRESS_NOTIFICATIONS");
  const elsewhere = discordBotSink({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, { fetch: ok, channelId: "1600000000000000003" });
  await elsewhere.send("x");
  assert.equal(seen[3]!.url, "https://discord.com/api/v10/channels/1600000000000000003/messages", "a notifications channel of its own");
  assert.equal(await elsewhere.channel(), "1600000000000000003");
  assert.deepEqual(seen[0]!.body.allowed_mentions, { parse: [] });
  const refused = discordBotSink({ token: "tok", channelId: CHANNEL, ownerId: OWNER_ID }, { fetch: (async () => new Response("{}", { status: 403 })) as typeof fetch });
  await assert.rejects(refused.send("x"), /HTTP 403/);
});

test("attachments: photos are fetched as JPEG through Discord's proxy, text files are quoted into the message, others are named", async () => {
  const { smallJpeg } = await import("./jpeg-fixture.ts");
  const jpeg = smallJpeg(1, 64, 48);
  const asked: string[] = [];
  const calls: { text: string; photos: number }[] = [];
  const h = harness(async (text, extra) => (calls.push({ text, photos: extra?.photos?.length ?? 0 }), { reply: "seen" }), {
    cdn: (url) => {
      asked.push(url);
      if (url.startsWith("https://media.discordapp.net/attachments/1/2/IMG.HEIC")) return new Response(new Uint8Array(jpeg), { status: 200 });
      if (url.startsWith("https://cdn.discordapp.com/attachments/1/3/list.md")) return new Response("# Groceries\n- eggs\n", { status: 200 });
      return new Response("no", { status: 404 });
    },
  });
  const ws = await h.ready();
  h.message(ws, {
    content: "what's in these?",
    attachments: [
      { filename: "IMG.HEIC", content_type: "image/heic", size: 3_000_000, width: 4032, height: 3024, url: "https://cdn.discordapp.com/attachments/1/2/IMG.HEIC", proxy_url: "https://media.discordapp.net/attachments/1/2/IMG.HEIC" },
      { filename: "list.md", content_type: "text/markdown; charset=utf-8", size: 20, url: "https://cdn.discordapp.com/attachments/1/3/list.md" },
      { filename: "report.pdf", content_type: "application/pdf", size: 9000, url: "https://cdn.discordapp.com/attachments/1/4/report.pdf" },
      { filename: "evil.png", content_type: "image/png", size: 10, width: 10, height: 10, url: "https://evil.example/x.png", proxy_url: "https://evil.example/x.png" },
    ],
  });
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.photos, 1, "the HEIC photo arrives as one JPEG");
  assert.match(calls[0]!.text, /^what's in these\?\n\n\[Attached file: list\.md\]\n```\n# Groceries\n- eggs\n\n```$/);
  const photoUrl = new URL(asked.find((u) => u.includes("IMG.HEIC"))!);
  assert.equal(photoUrl.searchParams.get("format"), "jpeg");
  assert.equal(photoUrl.searchParams.get("width"), "1600");
  assert.equal(photoUrl.searchParams.get("height"), "1200");
  assert.ok(!asked.some((u) => u.includes("evil.example")), "only Discord's CDN hosts are fetched");
  const reply = h.posts().at(-1)!.body.content as string;
  assert.match(reply, /^seen\n\n📎 report\.pdf was not read: over Discord only photos and small text files \(64 KB\) are supported\. evil\.png could not be read as a photo/);
  h.ch.stop();
});

const HOOK = "1500000000000000004";
test("a turn typed on another surface is shown as it happens: the owner's message under the owner's name, the status, then the reply", async () => {
  let turns = 0;
  const h = harness(async () => (turns++, { reply: "from discord" }), { webhooks: "allowed" });
  const ws = await h.ready();
  // The owner has written here before, so the bot knows the name and picture Discord shows for them.
  h.message(ws, { content: "hi", author: { id: OWNER_ID, username: "rai", global_name: "Rai", avatar: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6" } }, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  const before = h.sent.length;
  const shown = h.ch.mirror({ text: "what's on today?\nand tomorrow", photos: 2 })!;
  shown.onStep({ name: "calendar_events", ok: true });
  await h.until(() => h.edits().length + h.posts().filter((p) => /Working/.test(p.body.content)).length > 0);
  // Discord echoes the webhook's message back on the gateway. It is never run as a turn, whatever its author says.
  h.message(ws, { id: "w1", webhook_id: HOOK, author: { id: OWNER_ID, username: "Rai" }, content: "what's on today?" }, 3);
  h.message(ws, { id: "w2", webhook_id: HOOK, author: { id: HOOK, username: "Rai", bot: true }, content: "what's on today?" }, 4);
  shown.done({ reply: "Two meetings.", proposals: 0 });
  await h.ch.idle();
  assert.equal(turns, 1, "a message the webhook posted never starts a turn");
  const after = h.sent.slice(before);
  assert.deepEqual(after.filter((x) => x.path.includes("webhooks")).map((x) => `${x.method} ${x.path}`), [`GET /channels/${CHANNEL}/webhooks`, `POST /channels/${CHANNEL}/webhooks`, `POST /webhooks/${HOOK}/hook-token?wait=true`]);
  assert.deepEqual(after.find((x) => x.method === "POST" && x.path === `/channels/${CHANNEL}/webhooks`)!.body, { name: "Assistant conversation" });
  const said = after.find((x) => x.path.startsWith(`/webhooks/${HOOK}/`))!.body;
  assert.deepEqual(said, { content: "what's on today?\nand tomorrow\n-# 📷 2 photos", username: "Rai", avatar_url: `https://cdn.discordapp.com/avatars/${OWNER_ID}/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6.png`, allowed_mentions: { parse: [] }, flags: 4096 }, "the owner's own words, name and picture; no label, no quote, no ping");
  const mine = after.filter((x) => x.method === "POST" && x.path === `/channels/${CHANNEL}/messages`).map((x) => x.body);
  assert.equal(mine[0]!.content, "-# ⏳ Working… · 1 step\n-# ✓ `calendar_events`");
  assert.equal(mine.at(-1)!.content, "Two meetings.");
  assert.equal(mine.at(-1)!.flags, 4096, "the reply is silent: the owner is reading it where it was typed");
  assert.ok(after.some((x) => x.path === `/channels/${CHANNEL}/typing`), "typing shows while the turn runs elsewhere");
  assert.ok(!after.some((x) => /You:|web|app\b/i.test(String(x.body?.content ?? ""))), "nothing says where it was typed");
  // The webhook is found again, not created twice.
  h.ch.mirror({ text: "thanks", photos: 0 })!.done({ reply: "Any time." });
  await h.ch.idle();
  assert.equal(h.sent.filter((x) => x.method === "POST" && x.path === `/channels/${CHANNEL}/webhooks`).length, 1);
  assert.equal(h.sent.filter((x) => x.path.startsWith(`/webhooks/${HOOK}/`)).length, 2);
  h.ch.stop();
});

test("without Manage Webhooks the owner's message is posted by the bot as a quote, asked once, and Discord turns keep their order", async () => {
  const h = harness(async () => ({ reply: "from discord" }), { webhooks: "forbidden" });
  const ws = await h.ready();
  h.ch.mirror({ text: "hi from the browser\nsecond line", photos: 0 })!.done({ reply: "Hello!", proposals: 1 });
  h.message(ws, {}, 2);
  h.ch.mirror({ text: "", photos: 1 })!.done({ error: "model is down" });
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  const posts = h.posts().map((p) => p.body.content as string);
  assert.deepEqual(posts, ["> hi from the browser\n> second line", "Hello!\n\n🔒 1 proposal is waiting for your confirmation on the web page. Nothing has run yet.", "from discord", "> -# 📷 1 photo", "⚠️ model is down"]);
  assert.equal(h.sent.filter((x) => x.path === `/channels/${CHANNEL}/webhooks`).length, 1, "the permission is asked about once, not on every message");
  assert.ok(h.posts().every((p) => p.body.allowed_mentions.parse.length === 0));
  h.ch.stop();
});

test("a turn on another surface that never reports its end stops holding the channel", async () => {
  const h = harness(async () => ({ reply: "from discord" }), { mirrorMaxMs: 30 });
  const ws = await h.ready();
  h.ch.mirror({ text: "lost", photos: 0 });
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.deepEqual(h.posts().map((p) => p.body.content), ["> lost", "⚠️ The reply did not arrive here. It is in the web app.", "from discord"]);
  h.ch.stop();
});

test("server: photos from a channel turn are checked, stored and attached to the owner's message like a page upload", async () => {
  const { smallJpeg } = await import("./jpeg-fixture.ts");
  const d = mkdtempSync(join(tmpdir(), "discord-photo-"));
  let turn: ChannelTurn | undefined;
  const mirrored: object[] = [];
  const ended: object[] = [];
  const x = rig({ dir: d, extra: () => ({ assistantDir: join(d, "assistant"), channels: { onTurn: (t: ChannelTurn) => (turn = t), mirror: (m: object) => (mirrored.push(m), { done: (r: object) => void ended.push(r) }) } }), model: scripted([say("Web reply.")]) });
  const out = await turn!("what is this?", { photos: [smallJpeg(2, 40, 30)] });
  assert.match(out.error ?? "", /1 photo.*the connected model does not take photos.*stored with the message/, "the same answer the page gets from a model without image input");
  x.caller.who = OWNER;
  const view = (await x.api("/assistant")).data.assistant;
  const mine = view.chunks.flatMap((c: any) => c.messages).find((m: any) => m.role === "user");
  assert.equal(mine.attachments.length, 1);
  assert.equal(mine.attachments[0].type, "image/jpeg");
  assert.deepEqual(await turn!("bad", { photos: [Buffer.from("not a jpeg")] }).then((r) => Object.keys(r)), ["error"]);
  const web = await x.api("/assistant/messages", "POST", { text: "typed on the page" });
  assert.equal(web.status, 200);
  assert.deepEqual(mirrored, [{ text: "typed on the page", photos: 0 }], "a web turn is handed to the channel when it starts");
  assert.deepEqual(ended, [{ reply: "Web reply." }], "and the channel is told how it ended");
  // Where each message was typed is kept on the message as a record; it is the same conversation either way.
  const stored = (await x.api("/assistant")).data.assistant.chunks.flatMap((c: any) => c.messages).filter((m: any) => m.role === "user");
  assert.deepEqual(stored.map((m: any) => [m.text, m.origin]), [["what is this?", "discord"], ["typed on the page", "web"]]);
});

// ---- Native chat behaviour (docs/discord.md "How it behaves") ---------------------------------------------------------------

test("a reply names the owner's message only when another message came in between", async () => {
  let release: (() => void) | undefined;
  const h = harness(async (text) => {
    if (text === "first") await new Promise<void>((r) => (release = r));
    return { reply: `re: ${text}` };
  });
  const ws = await h.ready();
  h.message(ws, { content: "first" }, 2);
  await h.until(() => Boolean(release));
  h.message(ws, { content: "second" }, 3);
  release!();
  await h.until(() => h.ch.handled() === 2);
  await h.ch.idle();
  const [a, b] = h.posts();
  assert.equal(a!.body.content, "re: first");
  assert.equal(a!.body.message_reference.message_id, "m2", "the owner wrote again meanwhile, so the reply says which message it answers");
  assert.equal(b!.body.content, "re: second");
  assert.equal(b!.body.message_reference, undefined);
  h.ch.stop();
});

test("a turn that uses tools shows one silent status message, edited in place, that ends as a compact trace; the reply is a new message", async () => {
  const h = harness(async (_text, extra) => {
    extra!.onStep!({ name: "email_search", ok: true });
    await new Promise((r) => setTimeout(r, 15));
    extra!.onStep!({ name: "email_search", ok: true });
    extra!.onStep!({ name: "calendar_events", ok: false });
    await new Promise((r) => setTimeout(r, 60));
    return { reply: "You have two meetings." };
  });
  const ws = await h.ready();
  h.message(ws, { content: "what's on today?" }, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  const posts = h.posts();
  assert.equal(posts.length, 2, "one status message and one reply: never a message per step");
  assert.equal(posts[0]!.body.content, "-# ⏳ Working… · 1 step\n-# ✓ `email_search`");
  assert.equal(posts[0]!.body.flags, 4096, "the status message is silent");
  assert.deepEqual(posts[0]!.body.allowed_mentions, { parse: [] });
  const edits = h.edits();
  assert.ok(edits.length >= 2 && edits.every((e) => e.path.endsWith("/messages/p1")), "progress is an edit of that one message");
  assert.equal(edits[0]!.body.content, "-# ⏳ Working… · 3 steps\n-# ✓ `email_search`  ✓ `email_search`  ✗ `calendar_events`");
  assert.equal(edits.at(-1)!.body.content, "-# 🔧 3 steps: `email_search` ×2 · ✗ `calendar_events`", "it ends as the turn's trace");
  assert.equal(posts[1]!.body.content, "You have two meetings.");
  assert.equal(posts[1]!.body.flags, undefined, "the reply itself notifies");
  assert.ok(h.sent.indexOf(edits.at(-1)!) < h.sent.indexOf(posts[1]!), "the trace is final before the reply appears");
  h.ch.stop();
});

test("steps without names (an owner who does not see tool details) show a count only; a turn without tools posts no status", async () => {
  const h = harness(async (text, extra) => {
    if (text === "work") {
      extra!.onStep!({ ok: true });
      extra!.onStep!({ ok: true });
      await new Promise((r) => setTimeout(r, 60));
    }
    return { reply: "ok" };
  });
  const ws = await h.ready();
  h.message(ws, { content: "work" }, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.ok(/^-# ⏳ Working… · [12] steps?$/.test(h.posts()[0]!.body.content));
  assert.equal(h.edits().at(-1)!.body.content, "-# ✓ 2 steps");
  assert.ok(!h.sent.some((x) => /email|calendar|`/.test(JSON.stringify(x.body ?? ""))), "no tool name reaches the channel");
  const before = h.posts().length;
  h.message(ws, { content: "hi" }, 3);
  await h.until(() => h.ch.handled() === 2);
  await h.ch.idle();
  assert.deepEqual(h.posts().slice(before).map((p) => p.body.content), ["ok"]);
  h.ch.stop();
});

test("a message sent while another reply is running waits for it instead of being refused at once", async () => {
  const results: ChannelTurnResult[] = [{ busy: true }, { busy: true }, { reply: "done waiting" }];
  const h = harness(async () => results.shift()!, { busyTries: 5 });
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.deepEqual(h.posts().map((p) => p.body.content), ["done waiting"]);
  h.ch.stop();
});

test("confirmations that need the web app get a link button when the address is https; a refused button falls back to the link as text", async () => {
  const h = harness(async () => ({ reply: "Proposed.", proposals: 1 }), { webUrl: "https://orbit.example.com/" });
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  const post = h.posts()[0]!.body;
  assert.equal(post.content, "Proposed.\n\n🔒 1 proposal is waiting for your confirmation on the web page. Nothing has run yet.");
  assert.deepEqual(post.components, [{ type: 1, components: [{ type: 2, style: 5, label: "Open the web app", url: "https://orbit.example.com/#assistant" }] }], "a link button: no custom_id, so it can never be pressed as a confirmation");
  h.ch.stop();
  const r = harness(async () => ({ reply: "Proposed.", proposals: 1 }), { webUrl: "https://orbit.example.com/", refuseComponents: true });
  const ws2 = await r.ready();
  r.message(ws2, {}, 2);
  await r.until(() => r.ch.handled() === 1);
  await r.ch.idle();
  assert.equal(r.posts().length, 2);
  assert.equal(r.posts()[1]!.body.components, undefined);
  assert.ok(String(r.posts()[1]!.body.content).endsWith("Nothing has run yet. https://orbit.example.com/#assistant"));
  r.ch.stop();
});

test("Markdown Discord does not render is adapted, and a code block split across messages is closed and reopened", async () => {
  const { discordMarkdown, splitDiscord } = await import("../src/discord-format.ts");
  // A table becomes rows a phone can read; bold and links inside cells keep working; code is never touched.
  const md = "#### Details\n\n| Name | Count |\n| --- | ---: |\n| **alpha** | 2 |\n| beta | 10 |\n\n```md\n#### not a heading\n| a | b |\n| - | - |\n```\n### Kept";
  assert.equal(discordMarkdown(md), "**Details**\n\n-# Name — Count\n- **alpha** — 2\n- **beta** — 10\n\n```md\n#### not a heading\n| a | b |\n| - | - |\n```\n### Kept");
  assert.equal(
    discordMarkdown("| PR | Status | Owner |\n|---|---|---|\n| [#54](https://github.com/x/y/pull/54) | merged | Rai |\n| #57 | open | |\n| #58 | | |"),
    "- **[#54](https://github.com/x/y/pull/54)** · Status: merged · Owner: Rai\n- **#57** · Status: open\n- **#58**",
    "three or four columns: each cell carries its column's name; empty cells are left out",
  );
  // Only a wide table stays a table, as an aligned code block.
  assert.equal(discordMarkdown("| A | B | C | D | E |\n|---|---|---|---|---|\n| 1 | **2** | 3 | 4 | 5 |"), "```\nA  B  C  D  E\n-  -  -  -  -\n1  2  3  4  5\n```");
  // A rule, an image, task boxes and <br>: nothing is shown raw.
  assert.equal(discordMarkdown("Intro\n\n---\n\n- [ ] todo\n- [x] done\n![chart](https://x.example/c.png)\nline<br>two\n***"), "Intro\n\n- ☐ todo\n- ☑ done\n[chart](https://x.example/c.png)\nline\ntwo\n");
  assert.equal(discordMarkdown("```\n---\n- [ ] x\n```"), "```\n---\n- [ ] x\n```");
  const code = Array.from({ length: 120 }, (_, i) => `const line${i} = ${"y".repeat(30)};`).join("\n");
  const text = `Here it is:\n\n\`\`\`ts\n${code}\n\`\`\`\nDone.`;
  const parts = splitDiscord(text, MAX_CONTENT);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= MAX_CONTENT));
  for (const p of parts) assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, "every message has balanced code fences");
  assert.ok(parts[1]!.startsWith("```ts\n"), "the block is reopened with its language");
  const rejoined = parts.map((p, i) => (i > 0 ? p.replace(/^```ts\n/, "") : p)).map((p, i) => (i < parts.length - 1 ? p.replace(/\n```$/, "\n") : p)).join("");
  assert.equal(rejoined, text, "apart from the added fences nothing is lost or repeated");
});

test("/notifications: registered for the channel's server, answered privately to the owner only, and it never runs a turn", async () => {
  let turns = 0;
  const notices: ChannelNotice[] = [
    { text: "PR ready: https://github.com/o/r/pull/1", urgent: false, createdAt: "2026-12-08T10:00:00.000Z" },
    { text: "Nova part \"memory\" is down since 10:05:\nno route", urgent: true, createdAt: "2026-12-08T10:05:00.000Z" },
  ];
  const h = harness(async () => (turns++, { reply: "x" }), { notifications: () => notices });
  const ws = await h.ready();
  await h.until(() => h.sent.some((x) => x.method === "PUT"));
  const put = h.sent.find((x) => x.method === "PUT")!;
  assert.equal(put.path, `/applications/${APP_ID}/guilds/${GUILD}/commands`);
  assert.deepEqual(put.body, [{ name: "notifications", type: 1, description: "Show your recent notifications (only you see this)" }]);
  const interaction = (id: string, user: string) =>
    ws.receive({ op: 0, s: 9, t: "INTERACTION_CREATE", d: { id, application_id: APP_ID, type: 2, token: `tok-${id}`, version: 1, guild_id: GUILD, channel_id: CHANNEL, member: { user: { id: user } }, data: { id: "77", name: "notifications", type: 1 } } });
  interaction("i1", OWNER_ID);
  interaction("i2", "111111111111111111");
  interaction("i1", OWNER_ID);
  await h.until(() => h.sent.filter((x) => x.path.endsWith("/callback")).length === 2);
  const [mine, theirs] = h.sent.filter((x) => x.path.endsWith("/callback"));
  assert.equal(mine!.path, "/interactions/i1/tok-i1/callback");
  assert.equal(mine!.body.type, 4);
  assert.equal(mine!.body.data.flags, 64, "ephemeral: only the person who typed the command sees it");
  assert.equal(mine!.body.data.content, `🔔 **Notifications** (2)\n- ⚠️ <t:1796724300:R> Nova part "memory" is down since 10:05: no route\n- <t:1796724000:R> PR ready: https://github.com/o/r/pull/1`);
  assert.equal(theirs!.body.data.content, "Only the owner of this assistant can use that.");
  assert.equal(theirs!.body.data.flags, 64);
  assert.equal(turns, 0);
  assert.equal(h.posts().length, 0, "nothing is posted in the channel");
  h.ch.stop();
});

test("settings: defaults, persona values, env overrides, and bad values reported and ignored", async () => {
  const { discordSettings } = await import("../src/discord.ts");
  assert.deepEqual(discordSettings({}, {}), { mirrorWeb: true, photos: false, problems: [] }, "every surface shows the same conversation unless the instance says no");
  assert.equal(discordSettings({}, { discord: { mirrorWeb: false } }).mirrorWeb, false);
  assert.deepEqual(discordSettings({}, { discord: { notifications: "all", notificationsChannelId: "1600000000000000003", mirrorWeb: true } }), { notifications: "all", notificationsChannelId: "1600000000000000003", mirrorWeb: true, photos: false, problems: [] });
  assert.equal(discordSettings({}, { discord: { photos: true } }).photos, true, "photos go to Discord only when the instance says so");
  assert.equal(discordSettings({ ORBIT_DISCORD_PHOTOS: "off" }, { discord: { photos: true } }).photos, false);
  assert.equal(discordSettings({ ORBIT_DISCORD_PHOTOS: "on" }, {}).photos, true);
  const env = discordSettings({ ORBIT_DISCORD_NOTIFICATIONS: "OFF", ORBIT_DISCORD_NOTIFICATIONS_CHANNEL: "general", ORBIT_DISCORD_MIRROR_WEB: "off" }, { discord: { notifications: "all", mirrorWeb: true } });
  assert.equal(env.notifications, "off");
  assert.equal(env.notificationsChannelId, undefined);
  assert.equal(env.mirrorWeb, false);
  assert.equal(env.problems.length, 1);
  assert.equal(discordSettings({ ORBIT_DISCORD_NOTIFICATIONS: "loud" }, {}).notifications, undefined);
});

test("server: the channel is told each finished tool call, with the tool's name only on the admin install", async () => {
  const run = async (role: "admin" | "standard") => {
    const d = mkdtempSync(join(tmpdir(), `discord-steps-${role}-`));
    let turn: ChannelTurn | undefined;
    rig({ dir: d, extra: () => ({ role, assistantDir: join(d, "assistant"), channels: { onTurn: (t: ChannelTurn) => (turn = t) } }), model: scripted([{ text: "", calls: [call("memory_search", { query: "noodle" })] }, say("Found it.")]) });
    const steps: object[] = [];
    const out = await turn!("what is my top priority?", { onStep: (s) => steps.push(s) });
    return { out, steps };
  };
  const admin = await run("admin");
  assert.equal(admin.out.reply, "Found it.");
  assert.deepEqual(admin.steps, [{ name: "memory_search", ok: true }]);
  const standard = await run("standard");
  assert.equal(standard.out.reply, "Found it.");
  assert.deepEqual(standard.steps, [{ ok: true }], "a standard install's owner sees no tool details on the page, so none here either");
});

test("what a reply carries besides its text is drawn after it, one silent message per surface; a surface outside the catalog is not drawn", async () => {
  const { labelsAddedSurface } = await import("../src/result-surfaces.ts");
  const labels = labelsAddedSurface({ labels: [{ name: "Clients", count: 2 }], messages: 2 }, "r1");
  const alien = { version: "1.0", createSurface: { surfaceId: "x", catalogId: "c", components: [{ id: "root", component: "Card", child: "f" }, { id: "f", component: "WebFrame", url: "https://x.example" }] } } as never;
  const h = harness(async () => ({ reply: "Labelled.", surfaces: [labels, alien] }));
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.deepEqual(h.posts().map((p) => [p.body.content, p.body.flags]), [["Labelled.", undefined], ["**Labels added**\nAdded to 2 emails.\n**Clients**: 2", 4096]]);
  h.ch.stop();
});

// ---- result controls and expiry (docs/a2ui.md "Result actions") ------------------------------------------------------------------

const RESULT = async () => {
  const { emailSurface, messageSurface } = await import("../src/result-surfaces.ts");
  const email: any = { kind: "group", key: "list0", provider: "gmail-imap", account: "k", untrusted: "Other people's text.", total: 2, unreadIds: ["600001.101"],
    items: [{ id: "600001.101", from: "Ana <ana@example.org>", subject: "Invoice **overdue**", when: "Mon", unread: true }, { id: "600001.102", from: "Bo <bo@example.org>", subject: "Lunch", when: "Tue", unread: false }],
    capabilities: { show: true, draftReply: true, markRead: true, openInGmail: true } };
  return { surface: emailSurface(email, { conversation: "assistant", message: "m1" }), opened: messageSurface({ id: "600001.102", from: "Bo", to: "me", date: "Tue", subject: "Lunch", unread: false, text: "Noon?" }, "Other people's writing.") };
};
// A component interaction as Discord delivers it in a server channel (a menu carries `values`).
const component = (ws: any, id: string, custom_id: string, o: { user?: string; values?: string[]; type?: number } = {}) =>
  ws.receive({ op: 0, s: 20, t: "INTERACTION_CREATE", d: { id, application_id: APP_ID, type: 3, token: `tok-${id}`, version: 1, guild_id: GUILD, channel_id: CHANNEL, member: { user: { id: o.user ?? OWNER_ID } }, message: { id: "p2", components: [] }, data: { custom_id, component_type: o.values ? 3 : (o.type ?? 2), ...(o.values ? { values: o.values } : {}) } } });

test("a result gets a Show menu and a mark-as-read button; a pick is answered privately with the message; only the owner; nothing from Discord is trusted", async () => {
  const { surface, opened } = await RESULT();
  const acted: [string, Record<string, unknown>][] = [];
  const card = { id: "11111111-2222-4333-8444-555555555555", kind: "email_mark_read" as const, text: "**Mark email as read**", buttons: [{ label: "Mark as read", style: "primary" as const, verb: "confirm" as const }, { label: "Leave unread", style: "secondary" as const, verb: "cancel" as const }] };
  const act: ChannelAct = async (name, context) => (acted.push([name, context]), name === "email_show" ? { ok: true, text: "", surface: opened } : { ok: true, text: "Nothing has been marked yet: confirm the card below.", cards: [card] });
  const decide = Object.assign(async () => ({ ok: true, text: "Done." }), { status: () => ({ open: true as const }) }) as ChannelDecide;
  const h = harness(async () => ({ reply: "Here is your mail.", surfaces: [surface] }), { act, decide });
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  const result = h.posts()[1]!.body;
  assert.equal(result.flags, 4096);
  const [menuRow, buttonRow] = result.components;
  const menu = menuRow.components[0];
  assert.equal(menu.type, 3);
  assert.equal(menu.placeholder, "Show a message…");
  assert.deepEqual(menu.options, [{ label: "Invoice **overdue**", value: "0" }, { label: "Lunch", value: "1" }], "one entry per message, by its subject as written");
  assert.match(menu.custom_id, /^orbit:pick:[0-9a-f]{12}$/);
  assert.deepEqual({ type: buttonRow.components[0].type, label: buttonRow.components[0].label }, { type: 2, label: "Mark 1 shown unread as read" });
  assert.ok(!JSON.stringify(result.components).includes("600001"), "a control carries a token, never a message id");

  // Someone else, an unknown token, and a value outside the menu: nothing runs.
  component(ws, "i1", menu.custom_id, { values: ["1"], user: "111111111111111111" });
  component(ws, "i2", "orbit:pick:000000000000", { values: ["0"] });
  component(ws, "i3", menu.custom_id, { values: ["7"] });
  await h.until(() => h.sent.filter((x) => x.path.endsWith("/callback")).length === 3);
  assert.deepEqual(acted, []);
  const refusals = h.sent.filter((x) => x.path.endsWith("/callback")).map((x) => x.body);
  assert.ok(refusals.every((b) => b.type === 4 && b.data.flags === 64));
  assert.equal(refusals[0]!.data.content, "Only the owner of this channel can use that.");
  assert.match(refusals[1]!.data.content, /from before a restart.*Nothing was done/);

  // The owner picks "Lunch": a private "working" answer at once, then the message, privately. Nothing is posted in the channel.
  const posts = h.posts().length;
  component(ws, "i4", menu.custom_id, { values: ["1"] });
  await h.until(() => h.sent.some((x) => x.method === "PATCH" && x.path === `/webhooks/${APP_ID}/tok-i4/messages/@original`));
  assert.deepEqual(acted, [["email_show", { conversation: "assistant", message: "m1", result: "list0", account: "k", id: "600001.102" }]], "the context the surface gave, kept here, not taken from Discord");
  assert.deepEqual(h.sent.find((x) => x.path === "/interactions/i4/tok-i4/callback")!.body, { type: 5, data: { flags: 64 } });
  const shown = h.sent.find((x) => x.path === `/webhooks/${APP_ID}/tok-i4/messages/@original`)!.body;
  assert.match(shown.content, /^\*\*Lunch\*\*\n/);
  assert.match(shown.content, /Noon\?/);
  assert.equal(h.posts().length, posts);

  // Mark as read: answered privately, and the confirmation card is posted in the channel with its own Confirm and Cancel.
  component(ws, "i5", buttonRow.components[0].custom_id);
  await h.until(() => h.posts().length === posts + 1);
  await h.ch.idle();
  assert.deepEqual(acted[1], ["email_mark_read", { conversation: "assistant", message: "m1", result: "list0", account: "k", ids: ["600001.101"], scope: "unread" }]);
  assert.equal(h.sent.find((x) => x.path === `/webhooks/${APP_ID}/tok-i5/messages/@original`)!.body.content, "Nothing has been marked yet: confirm the card below.");
  const posted = h.posts().at(-1)!.body;
  assert.equal(posted.content, "🔒 **Mark email as read**");
  assert.deepEqual(posted.components[0].components.map((b: any) => b.custom_id), [`orbit:confirm:${card.id}`, `orbit:cancel:${card.id}`]);
  // The same interaction delivered again by the gateway runs nothing.
  component(ws, "i5", buttonRow.components[0].custom_id);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(acted.length, 2);
  h.ch.stop();
});

test("a result without a way to act gets no controls: no hook on this install, or a surface with no buttons", async () => {
  const { surface } = await RESULT();
  const { labelsAddedSurface } = await import("../src/result-surfaces.ts");
  const none = harness(async () => ({ reply: "Mail.", surfaces: [surface] }));
  let ws = await none.ready();
  none.message(ws, {}, 2);
  await none.until(() => none.ch.handled() === 1);
  await none.ch.idle();
  assert.equal(none.posts()[1]!.body.components, undefined);
  none.ch.stop();
  const plain = harness(async () => ({ reply: "Done.", surfaces: [labelsAddedSurface({ labels: [{ name: "Clients" }], messages: 1 }, "r1")] }), { act: async () => ({ ok: true, text: "" }) });
  ws = await plain.ready();
  plain.message(ws, {}, 2);
  await plain.until(() => plain.ch.handled() === 1);
  await plain.ch.idle();
  assert.equal(plain.posts()[1]!.body.components, undefined);
  plain.ch.stop();
});

test("a card whose proposal expires is brought up to date when it stops waiting, with no press", async () => {
  const id = "22222222-2222-4333-8444-555555555555";
  let open = true;
  const decide = Object.assign(async () => ({ ok: true, text: "Done." }), {
    status: () => (open ? { open: true as const } : { open: false as const, settled: true, outcome: "expired" as const, text: "Expired: this proposal expired or was lost in a restart. Nothing was done.", card: { id, kind: "job_launch" as const, text: "**Build in orbit**\nThis expired before it was answered. Nothing was done; ask again if you still want it.", buttons: [] } }),
  }) as ChannelDecide;
  const card = { id, kind: "job_launch" as const, text: "**Start this build?**", buttons: [{ label: "Start build", style: "primary" as const, verb: "confirm" as const }, { label: "Cancel", style: "secondary" as const, verb: "cancel" as const }], expiresAt: new Date(Date.now() + 60).toISOString() };
  const h = harness(async () => ({ reply: "It is waiting for you.", cards: [card] }), { decide });
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  assert.equal(h.edits().length, 0);
  open = false;
  await h.until(() => h.edits().length === 1);
  const edit = h.edits()[0]!;
  assert.equal(edit.path, `/channels/${CHANNEL}/messages/p2`, "the card's own message");
  assert.deepEqual(edit.body.components, [], "its buttons are gone");
  assert.match(edit.body.content, /This expired before it was answered\. Nothing was done/);
  h.ch.stop();
});

// ---- photo galleries (docs/discord.md "Photos") ------------------------------------------------------------------------------------

const GALLERY = async () => {
  const { gallerySurface } = await import("../src/result-surfaces.ts");
  const { smallJpeg } = await import("./jpeg-fixture.ts");
  const refs = ["a", "b", "c"].map((c) => `ph_${c.repeat(32)}`);
  const surface = gallerySurface({ callId: "show1", at: "2026-12-08T10:00:00Z", items: [
    { position: 1, ref: refs[0]!, status: "ok", src: "/assistant/photos/x", caption: "Garden bed", source: { conversation: { id: "assistant", kind: "assistant" as never, title: "Assistant" }, message: null, sentAt: "2026-12-01T10:00:00Z", sentLocal: "Dec 1, 2:00 AM" } },
    { position: 2, ref: refs[1]!, status: "ok", src: "/assistant/photos/y" },
    { position: 3, ref: refs[2]!, status: "ok", src: "/assistant/photos/z", caption: "Fence" },
  ] });
  return { surface, refs, jpeg: (n: number) => smallJpeg(n, 40, 30) };
};
const runGallery = async (o: Parameters<typeof harness>[1]) => {
  const g = await GALLERY();
  const h = harness(async () => ({ reply: "Here they are.", surfaces: [g.surface] }), o);
  const ws = await h.ready();
  h.message(ws, {}, 2);
  await h.until(() => h.ch.handled() === 1);
  await h.ch.idle();
  return { h, g };
};

test("photos stay out of Discord unless the instance allows them: the gallery is a line saying where they are, and no photo is read", async () => {
  let read = 0;
  const { h } = await runGallery({ photo: () => (read++, Buffer.from([0xff, 0xd8])) });
  assert.deepEqual(h.posts().map((p) => p.body.content), ["Here they are.", "**3 photos**\n-# 1. Garden bed · Dec 1, 2:00 AM\n-# 3. Fence\n-# 📷 The photos are shown in the web app."]);
  assert.equal(h.posts()[1]!.body.files, undefined);
  assert.equal(read, 0, "nothing is read when nothing will be sent");
  h.ch.stop();
});

test("with photos allowed, a gallery is uploaded with its message: JPEGs named by position, captions as alt text, silent, never pinging", async () => {
  const asked: string[] = [];
  const g0 = await GALLERY();
  const { h, g } = await runGallery({ photos: true, photo: (ref) => (asked.push(ref), ref === g0.refs[1] ? undefined : g0.jpeg(asked.length)) });
  assert.deepEqual(asked, g.refs, "each photo is read by its reference, in order, through the server");
  const up = h.posts()[1]!.body;
  assert.equal(up.content, "**3 photos**\n-# 1. Garden bed · Dec 1, 2:00 AM\n-# 3. Fence\n-# 1 more in the web app.", "a photo that could not be read is counted, not faked");
  assert.equal(up.flags, 4096);
  assert.deepEqual(up.allowed_mentions, { parse: [] });
  assert.deepEqual(up.attachments, [{ id: 0, filename: "photo-1.jpg", description: "Garden bed" }, { id: 1, filename: "photo-2.jpg", description: "Fence" }]);
  assert.deepEqual(up.files.map((f: any) => [f.part, f.filename, f.type]), [["files[0]", "photo-1.jpg", "image/jpeg"], ["files[1]", "photo-2.jpg", "image/jpeg"]]);
  assert.ok(up.files.every((f: any) => f.size > 100));
  assert.ok(!JSON.stringify(up).includes("ph_"), "no photo reference leaves in a name or in the text");
  h.ch.stop();
});

test("an upload Discord refuses, or bytes that are not a JPEG, fall back to the line; the reply is never held back", async () => {
  const g0 = await GALLERY();
  const refused = await runGallery({ photos: true, photo: () => g0.jpeg(1), refuseUpload: true });
  const tried = refused.h.posts();
  assert.equal(tried.length, 3, "the reply, the refused upload, then the line");
  assert.equal(tried[1]!.body.files.length, 3);
  assert.equal(tried[2]!.body.files, undefined);
  assert.match(tried[2]!.body.content, /^\*\*3 photos\*\*\n[\s\S]*\n-# 📷 The photos could not be attached here \(the bot may lack Attach Files\); they are in the web app\.$/);
  refused.h.ch.stop();
  const junk = await runGallery({ photos: true, photo: () => Buffer.from("<html>not a photo</html>") });
  assert.match(junk.h.posts().at(-1)!.body.content, /could not be read here; they are in the web app\.$/);
  assert.equal(junk.h.posts().at(-1)!.body.files, undefined);
  junk.h.ch.stop();
});

// ---- the owner's own photos, sent on another surface (docs/discord.md "One conversation on every surface") -----------------------

test("photos sent with a web message are uploaded with the mirrored message under the owner's name; off by default they are only counted and never read", async () => {
  const { smallJpeg } = await import("./jpeg-fixture.ts");
  let read = 0;
  const images = () => (read++, [smallJpeg(1, 40, 30), smallJpeg(2, 40, 30)]);
  // Off (the default): the count, as before, and the photos are not even read.
  const off = harness(async () => ({ reply: "x" }), { webhooks: "allowed" });
  await off.ready();
  off.ch.mirror({ text: "Look at this", photos: 2, images })!.done({ reply: "Nice." });
  await off.ch.idle();
  assert.equal(read, 0);
  assert.equal(off.sent.find((x) => x.path.startsWith(`/webhooks/${HOOK}/`))!.body.content, "Look at this\n-# 📷 2 photos");
  off.ch.stop();
  // On: one webhook message carrying the text and both photos, as the owner.
  const on = harness(async () => ({ reply: "x" }), { webhooks: "allowed", photos: true });
  await on.ready();
  on.ch.mirror({ text: "Look at this", photos: 2, images })!.done({ reply: "Nice." });
  await on.ch.idle();
  assert.equal(read, 1);
  const said = on.sent.filter((x) => x.path.startsWith(`/webhooks/${HOOK}/`));
  assert.equal(said.length, 1);
  assert.equal(said[0]!.path, `/webhooks/${HOOK}/hook-token?wait=true`);
  assert.equal(said[0]!.body.content, "Look at this", "no count line: the photos themselves are there");
  assert.equal(said[0]!.body.username, "You");
  assert.equal(said[0]!.body.flags, 4096);
  assert.deepEqual(said[0]!.body.allowed_mentions, { parse: [] });
  assert.deepEqual(said[0]!.body.attachments, [{ id: 0, filename: "photo-1.jpg" }, { id: 1, filename: "photo-2.jpg" }]);
  assert.deepEqual(said[0]!.body.files.map((f: any) => [f.part, f.filename, f.type]), [["files[0]", "photo-1.jpg", "image/jpeg"], ["files[1]", "photo-2.jpg", "image/jpeg"]]);
  assert.equal(on.posts().at(-1)!.body.content, "Nice.");
  on.ch.stop();
});

test("photos only, a photo that is not a JPEG, and no webhook: the message is still whole and honest about what is not shown", async () => {
  const { smallJpeg } = await import("./jpeg-fixture.ts");
  // Photos with no text, one unusable: the usable one is attached and the other is counted.
  const mixed = harness(async () => ({ reply: "x" }), { webhooks: "allowed", photos: true });
  await mixed.ready();
  mixed.ch.mirror({ text: "", photos: 2, images: () => [smallJpeg(1, 40, 30), Buffer.from("not a photo")] })!.done({ reply: "ok" });
  await mixed.ch.idle();
  const one = mixed.sent.find((x) => x.path.startsWith(`/webhooks/${HOOK}/`))!.body;
  assert.equal(one.content, "-# 📷 1 photo more in the web app");
  assert.equal(one.files.length, 1);
  mixed.ch.stop();
  // No Manage Webhooks: the bot posts the quote and attaches the photos itself.
  const bot = harness(async () => ({ reply: "x" }), { webhooks: "forbidden", photos: true });
  await bot.ready();
  bot.ch.mirror({ text: "Look", photos: 1, images: () => [smallJpeg(3, 40, 30)] })!.done({ reply: "ok" });
  await bot.ch.idle();
  const posted = bot.posts()[0]!.body;
  assert.equal(posted.content, "> Look");
  assert.equal(posted.files.length, 1);
  assert.equal(posted.flags, 4096);
  bot.ch.stop();
  // The upload is refused: the quote with the count, as when photos are off.
  const refused = harness(async () => ({ reply: "x" }), { webhooks: "forbidden", photos: true, refuseUpload: true });
  await refused.ready();
  refused.ch.mirror({ text: "Look", photos: 1, images: () => [smallJpeg(3, 40, 30)] })!.done({ reply: "ok" });
  await refused.ch.idle();
  assert.deepEqual(refused.posts().filter((p) => !p.body.files).map((p) => p.body.content), ["> Look\n> -# 📷 1 photo", "ok"]);
  refused.ch.stop();
});
