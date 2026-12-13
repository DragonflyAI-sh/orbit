import assert from "node:assert/strict";
import { test } from "node:test";
import { discordWebhook, notificationRoute, notifier } from "../src/notify.ts";
import { alertDelivery } from "../src/job-progress.ts";
import { jsonStore } from "../src/store.ts";
import type { Notification, SendOptions } from "../src/notify.ts";

// Where notifications go in Discord (docs/discord.md "Notifications"). Offline: sinks are fakes shaped like Discord's answers.

const CHAT = "1575982468467531787";
const ALERTS = "1600000000000000003";
const NOON = new Date("2026-12-08T20:00:00Z"); // 12:00 Pacific, outside quiet hours

function setup(route: ReturnType<typeof notificationRoute>) {
  const sent: { text: string; opts?: SendOptions }[] = [];
  const n = notifier(jsonStore<Notification[]>(undefined, "notifications", []), { name: "discord", send: async (text, opts) => (sent.push({ text, opts }), `m${sent.length}`) }, () => NOON, { route });
  n.send("PR ready: https://github.com/o/r/pull/1", false);
  n.send('ORBIT part "memory" is down', true);
  return { n, sent };
}

test("in the chat channel only urgent notifications are posted by default; the rest are recorded as not pushed and stay listed", async () => {
  const { n, sent } = setup(notificationRoute({ chatChannel: CHAT, sinkChannel: async () => CHAT }));
  await n.pump();
  assert.deepEqual(sent, [{ text: 'ORBIT part "memory" is down', opts: { urgent: true, silent: false } }]);
  const quiet = n.recent().find((x) => !x.urgent)!;
  assert.equal(quiet.discord, undefined, "no delivery receipt and no failure: it was never sent");
  assert.match(quiet.notPushed?.detail ?? "", /Not posted to Discord/);
  assert.equal(n.current().length, 2, "both are still listed on the web page and by /notifications");
  assert.doesNotMatch(n.status().detail, /failed sends/, "a notification kept out of the channel is not a failed send");
  assert.match(n.status().detail, /mode urgent \(default\), posted in the chat channel; non-urgent ones stay on the web page and in \/notifications/);
  await n.pump();
  assert.equal(sent.length, 1, "decided once: nothing is sent or re-decided at the next pump");
  const told = alertDelivery({ at: NOON.toISOString(), notificationId: quiet.id } as any, n.get(quiet.id), true, NOON)!;
  assert.match(told.discord, /not posted to Discord by the notification setting/);
  assert.equal(told.receipt, "none");
});

test("a notifications channel of its own gets everything, non-urgent ones silently; mode all does the same in the chat channel; off posts nothing", async () => {
  const own = setup(notificationRoute({ chatChannel: CHAT, sinkChannel: async () => ALERTS }));
  await own.n.pump();
  assert.deepEqual(own.sent.map((s) => s.opts), [{ urgent: false, silent: true }, { urgent: true, silent: false }]);
  assert.match(own.n.status().detail, /mode all \(default\), posted in a channel of their own; non-urgent ones are silent/);
  const all = setup(notificationRoute({ mode: "all", chatChannel: CHAT, sinkChannel: async () => CHAT }));
  await all.n.pump();
  assert.deepEqual(all.sent.map((s) => s.opts), [{ urgent: false, silent: true }, { urgent: true, silent: false }]);
  const off = setup(notificationRoute({ mode: "off", chatChannel: CHAT, sinkChannel: async () => CHAT }));
  await off.n.pump();
  assert.equal(off.sent.length, 0);
  assert.ok(off.n.recent().every((x) => x.notPushed), "urgent ones too: recorded, and still on the web page");
  assert.equal(off.n.current().length, 2);
  const noChat = setup(notificationRoute({}));
  await noChat.n.pump();
  assert.equal(noChat.sent.length, 2, "an instance with a webhook and no chat channel keeps getting everything");
});

test("while the webhook's channel cannot be read, urgent ones are posted and the others wait; nothing is skipped for good", async () => {
  let channel: string | undefined;
  const { n, sent } = setup(notificationRoute({ chatChannel: CHAT, sinkChannel: async () => channel }));
  await n.pump();
  assert.deepEqual(sent.map((s) => s.opts?.urgent), [true]);
  assert.equal(n.recent().find((x) => !x.urgent)?.notPushed, undefined, "not decided yet");
  channel = ALERTS;
  await n.pump();
  assert.deepEqual(sent.map((s) => s.opts), [{ urgent: true, silent: false }, { urgent: false, silent: true }], "once the channel is known to be its own, the waiting note is sent");
});

test("webhook: reads its own channel from Discord, labels the message, and sends a silent one with SUPPRESS_NOTIFICATIONS", async () => {
  const URL_ = "https://discord.com/api/webhooks/1500000000000000004/secret-token";
  const calls: { url: string; method: string; body?: any }[] = [];
  const fake = (async (url: string, init: any) => {
    calls.push({ url, method: init.method, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    // Shaped like Get Webhook with Token (no user) and Execute Webhook with wait=true (the created message).
    if (init.method === "GET") return new Response(JSON.stringify({ type: 1, id: "1500000000000000004", name: "ORBIT", channel_id: ALERTS, guild_id: "1300000000000000001", token: "secret-token" }), { status: 200 });
    return new Response(JSON.stringify({ id: "1700000000000000005", channel_id: ALERTS, webhook_id: "1500000000000000004" }), { status: 200 });
  }) as typeof fetch;
  const hook = discordWebhook(URL_, fake);
  assert.equal(await hook.channel!(), ALERTS);
  assert.equal(await hook.send("PR ready", { urgent: false, silent: true }), "1700000000000000005");
  assert.equal(await hook.send("memory is down", { urgent: true }), "1700000000000000005");
  assert.deepEqual(calls[1], { url: `${URL_}?wait=true`, method: "POST", body: { content: "-# 🔔 Notification\nPR ready", allowed_mentions: { parse: [] }, flags: 4096 } });
  assert.deepEqual(calls[2]!.body, { content: "⚠️ **Needs attention**\nmemory is down", allowed_mentions: { parse: [] } });
});
