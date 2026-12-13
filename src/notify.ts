import { PERSONA } from "./persona.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PortStatus } from "./ports.ts";
import type { Store } from "./store.ts";
import { quietUntil } from "./time.ts";

export type Receipt = { at: string; detail: string };

export type Notification = {
  id: string;
  text: string;
  urgent: boolean;
  createdAt: string;
  holdUntil?: string;
  // A receipt exists only once a sink proves delivery; a failure is recorded, never a guess.
  // `shown` is a display receipt, not a read receipt. With `listed: true` the web page reported that the note was listed in
  // its open notifications panel in a visible tab (docs/assistant.md, "Notifications"). Without it, the receipt came from an
  // older page that acknowledged on arrival; what it means cannot be told afterwards, so such receipts are kept as written.
  shown?: Receipt & { listed?: true };
  // Dismissed by Rai (× in the web page). Kept on the note in ORBIT's store, so a dismissal holds across reloads, other
  // browsers and devices, and ORBIT restarts. It is not a delivery receipt: it never changes `shown` or `discord`.
  dismissed?: Receipt;
  discord?: Receipt & { ok: boolean; messageId?: string };
  // Deliberately not posted to Discord (docs/discord.md, "Notifications"): the routing rule in force when it came due kept it out
  // of the chat channel. Not a delivery receipt and not a failure. The note is still listed on the web page and by /notifications.
  notPushed?: Receipt;
};

// `urgent` picks the label the message carries; `silent` sends it without a push or desktop notification (Discord's
// SUPPRESS_NOTIFICATIONS message flag). `channel`: the Discord channel this sink posts in, when it can tell.
export type SendOptions = { urgent?: boolean; silent?: boolean };
export type Sink = { name: string; send(text: string, opts?: SendOptions): Promise<string>; channel?: () => Promise<string | undefined> };

// A notification as a Discord message: one label line, so it never reads as part of the conversation, then the text.
export const notificationContent = (text: string, opts?: SendOptions): string => `${opts?.urgent ? "⚠️ **Needs attention**" : "-# 🔔 Notification"}\n${text}`.slice(0, 2000);

// Where a due notification goes. "post": sent normally. "silent": sent without a push. "skip": not sent to Discord, recorded as
// `notPushed`. "later": not decided yet (the sink's channel is not known); asked again at the next pump.
export type Route = "post" | "silent" | "skip" | "later";
export type NotificationMode = "urgent" | "all" | "off";

// The routing rule (docs/discord.md, "Notifications"). What matters is whether the sink posts into the chat channel, where the
// owner talks to the assistant, or into a channel of its own:
// - into the chat channel (default mode "urgent"): only urgent notifications are posted; the rest stay out of the conversation.
// - into its own channel, or no chat channel exists (default mode "all"): everything is posted, non-urgent ones silently.
// Mode "all" posts everything in either place (non-urgent silently); "off" posts nothing. While the sink's channel cannot be read
// (a webhook lookup failed) it is treated as the chat channel, except that nothing is skipped for good: non-urgent notes wait.
export function notificationRoute(o: { mode?: NotificationMode; chatChannel?: string; sinkChannel?: () => Promise<string | undefined> }) {
  let known: string | undefined;
  const describe = () => {
    const separate = !o.chatChannel || (known !== undefined && known !== o.chatChannel);
    const mode = o.mode ?? (separate ? "all" : "urgent");
    const where = !o.chatChannel ? "its channel" : known === undefined ? "a channel not read yet (treated as the chat channel)" : separate ? "a channel of their own" : "the chat channel";
    return `Discord notifications: mode ${mode}${o.mode ? "" : " (default)"}, posted in ${where}${mode === "urgent" ? "; non-urgent ones stay on the web page and in /notifications" : mode === "off" ? "; none are posted" : "; non-urgent ones are silent"}`;
  };
  const route = async (n: { urgent: boolean }): Promise<Route> => {
    if (o.mode === "off") return "skip";
    if (o.chatChannel && known === undefined) known = (await o.sinkChannel?.().catch(() => undefined)) || undefined;
    if (o.chatChannel && known === undefined) return n.urgent ? "post" : o.mode === "all" ? "silent" : "later";
    const separate = !o.chatChannel || known !== o.chatChannel;
    const mode = o.mode ?? (separate ? "all" : "urgent");
    if (n.urgent) return "post";
    return mode === "all" ? "silent" : "skip";
  };
  return Object.assign(route, { describe });
}

type Fetch = typeof fetch;

export function discordWebhook(url: string, fetcher: Fetch = fetch): Sink {
  return {
    name: "discord",
    // The channel the webhook posts in, from Discord (GET on the webhook's own URL needs no other authentication).
    channel: async () => {
      const res = await fetcher(url, { method: "GET" });
      if (!res.ok) return undefined;
      const id = ((await res.json()) as { channel_id?: unknown }).channel_id;
      return typeof id === "string" && /^[0-9]{17,20}$/.test(id) ? id : undefined;
    },
    send: async (text, opts) => {
      const res = await fetcher(`${url}?wait=true`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: notificationContent(text, opts), allowed_mentions: { parse: [] }, ...(opts?.silent ? { flags: 1 << 12 } : {}) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const id = ((await res.json()) as { id?: string }).id;
      if (!id) throw new Error("Discord returned no message id");
      return id;
    },
  };
}

export function selectDiscord(env: NodeJS.ProcessEnv): Sink | undefined {
  try {
    const url = readFileSync(join(env.CREDENTIALS_DIRECTORY ?? "", `${PERSONA.id}.discord-webhook`), "utf8").trim();
    return env.CREDENTIALS_DIRECTORY && url.startsWith("https://") ? discordWebhook(url) : undefined;
  } catch {
    return undefined;
  }
}

const KEEP = 200;
export const PUSH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PUSH_SPACING_MS = 1200;

export type Notifier = ReturnType<typeof notifier>;

// `route`: where each due notification goes (notificationRoute). Absent: every due notification is posted, as before.
export function notifier(store: Store<Notification[]>, discord?: Sink, now: () => Date = () => new Date(), opts: { route?: ((n: Notification) => Route | Promise<Route>) & { describe?: () => string } } = {}) {
  let lastPump: string | undefined;
  const list = () => store.read();
  const save = (items: Notification[]) => store.write(items.slice(-KEEP));
  const due = (n: Notification) => !n.holdUntil || new Date(n.holdUntil) <= now();

  return {
    send(text: string, urgent = false): Notification {
      const at = now();
      const hold = urgent ? undefined : quietUntil(at);
      const n: Notification = { id: randomUUID(), text, urgent, createdAt: at.toISOString(), holdUntil: hold?.toISOString() };
      save([...list(), n]);
      return n;
    },

    // Delivers due notifications to Discord when it is connected. Runs on the schedule tick.
    async pump(): Promise<void> {
      lastPump = now().toISOString();
      if (!discord) return;
      // Notes older than a day are not pushed (they stay on the web page): a sink connected for the first time, or back after a long
      // outage, must not flood the channel with a stale backlog. Sends are paced so a burst stays under Discord's rate limit.
      const fresh = (x: Notification) => now().getTime() - new Date(x.createdAt).getTime() <= PUSH_MAX_AGE_MS;
      let sent = 0;
      for (const n of list().filter((x) => due(x) && !x.discord?.ok && !x.notPushed && fresh(x))) {
        let where: Route = "post";
        try {
          where = opts.route ? await opts.route(n) : "post";
        } catch {
          where = "later";
        }
        if (where === "later") continue;
        if (where === "skip") {
          const notPushed: Receipt = { at: now().toISOString(), detail: "Not posted to Discord: the notification setting keeps it out of the channel. It is listed on the web page and by /notifications." };
          save(list().map((x) => (x.id === n.id ? { ...x, notPushed } : x)));
          continue;
        }
        if (sent++ > 0) await new Promise((r) => setTimeout(r, PUSH_SPACING_MS));
        const at = now().toISOString();
        let receipt: Notification["discord"];
        try {
          receipt = { at, ok: true, messageId: await discord.send(n.text, { urgent: n.urgent, silent: where === "silent" }), detail: where === "silent" ? "Discord accepted the message (sent silently)" : "Discord accepted the message" };
        } catch (err) {
          receipt = { at, ok: false, detail: `Discord send failed: ${err instanceof Error ? err.message : err}` };
        }
        save(list().map((x) => (x.id === n.id ? { ...x, discord: receipt } : x)));
      }
    },

    // Due and not yet shown (unchanged, for older pages and callers).
    inbox: (): Notification[] => list().filter((n) => due(n) && !n.shown && !n.dismissed),

    // What the web page lists until it is dismissed there: notes not yet shown, plus those shown under the listing receipt,
    // oldest first. Quiet hours hold only pushed delivery (Discord, `pump`): a held note is listed at once, because the page
    // is only read when someone opens it, so a job that finishes at 23:30 Pacific is on the page then, not at 08:00. Notes
    // acknowledged by an older page (a receipt without `listed`) are not included: their receipts may predate this rule, and
    // nothing here claims to recover them. Notes dismissed in ORBIT (`dismiss`) are never included.
    current: (): Notification[] => list().filter((n) => !n.dismissed && (!n.shown || n.shown.listed === true)),

    recent: (): Notification[] => list().slice(-50).reverse(),

    get: (id: string): Notification | undefined => list().find((n) => n.id === id),

    // Records the shown receipt. Idempotent: a note that already has one keeps it unchanged (a retry or a second tab never
    // rewrites it, and an old receipt is never upgraded), and the note is returned as it is. `listed` is the web page saying
    // the note was listed in its open, visible panel. Undefined only for an unknown id.
    ack(id: string, opts: { listed?: boolean } = {}): Notification | undefined {
      const existing = list().find((n) => n.id === id);
      if (!existing || existing.shown) return existing;
      const shown: Notification["shown"] = opts.listed
        ? { at: now().toISOString(), detail: "Listed in the open notifications panel of the ORBIT web page", listed: true }
        : { at: now().toISOString(), detail: "Shown in the ORBIT web page" };
      let found: Notification | undefined;
      save(list().map((n) => (n.id === id && !n.shown ? (found = { ...n, shown }) : n)));
      return found ?? list().find((n) => n.id === id);
    },

    // Records that Rai dismissed the note, so no page lists it again. Idempotent: a note already dismissed keeps its first
    // dismissal and is returned unchanged (a retry, a second tab or a page syncing older browser-only dismissals never
    // rewrites it). Delivery is untouched: `shown` and `discord` stay as they are, and `pump` still sends a due note to
    // Discord. Undefined only for an unknown id.
    dismiss(id: string): Notification | undefined {
      const existing = list().find((n) => n.id === id);
      if (!existing || existing.dismissed) return existing;
      const dismissed: Receipt = { at: now().toISOString(), detail: "Dismissed in the ORBIT web page" };
      let found: Notification | undefined;
      save(list().map((n) => (n.id === id && !n.dismissed ? (found = { ...n, dismissed }) : n)));
      return found ?? list().find((n) => n.id === id);
    },

    status(): PortStatus {
      const failed = list().filter((n) => n.discord && !n.discord.ok).length;
      const sinks = [
        "web inbox live",
        discord ? `Discord live${failed ? `, ${failed} failed sends (retried at each pump; see each note's discord receipt)` : ""}` : `Discord not connected (no ${PERSONA.id}.discord-webhook credential and no Discord bot channel)`,
      ];
      const persisted = store.persisted ? "" : " Not persisted: notifications are lost on restart.";
      return {
        port: "notify",
        state: !store.persisted || failed ? "degraded" : "live",
        impl: discord ? "web-inbox+discord" : "web-inbox",
        detail: `${sinks.join("; ")}.${discord && opts.route?.describe ? ` ${opts.route.describe()}.` : ""} Quiet hours 23:00-08:00 Pacific hold non-urgent messages.${persisted}`,
        verifiedAt: lastPump ?? now().toISOString(),
      };
    },
  };
}
