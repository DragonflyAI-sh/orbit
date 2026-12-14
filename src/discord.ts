// Discord as a chat channel (docs/discord.md). One bot, one channel, one human: messages the owner writes in the instance's channel
// are turns in the Assistant conversation, and the reply is posted back to the channel as an ordinary chat message. While a turn
// runs the channel shows "typing", and once it uses tools, one small status message that is edited in place (never a message per
// step). A turn typed in the web app or the mobile app is shown here too, as it happens: the owner's message (under the owner's own
// name and picture, through a webhook the bot keeps in the channel), then typing, the status message and the reply. It is one
// conversation on every surface; nothing shown says where a message was typed (discord.mirrorWeb: false turns this off).
//
// Configuration (all three, or the channel stays off):
//   token    the bot token, systemd credential <persona id>.discord-bot (/etc/credstore/<id>.discord-bot, root 0600)
//   channel  persona.json discord.channelId, or ORBIT_DISCORD_CHANNEL
//   owner    persona.json discord.ownerUserId, or ORBIT_DISCORD_OWNER: the only Discord account whose messages are run
//
// It speaks the Discord Gateway (v10, JSON) over Node's built-in WebSocket and the REST API over fetch: no dependency. Messages from
// anyone but the owner, from bots (itself included), from other channels, edits and DMs are ignored and never reach the model.
// Turns run one at a time, in arrival order. A card of a kind a channel may confirm is posted with Confirm and Cancel buttons
// (src/channel-cards.ts); any other card waits on the web page, and the reply says how many are waiting there.
import type { ChannelAct, ChannelCard, ChannelDecide, ChannelOutcome } from "./channel-cards.ts";
import { blocksOf } from "./a2ui-catalog.ts";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { discordMarkdown, splitDiscord } from "./discord-format.ts";
import { imagesOf, surfaceText } from "./discord-a2ui.ts";
import type { A2uiMessage } from "./a2ui.ts";
import type { PortState, PortStatus } from "./ports.ts";
import { notificationContent } from "./notify.ts";

export const API = "https://discord.com/api/v10";
export const MAX_CONTENT = 2000;
// Message flag SUPPRESS_NOTIFICATIONS (1 << 12): the message is shown but triggers no push or desktop notification.
export const SILENT = 1 << 12;
// GUILDS (1) | GUILD_MESSAGES (1 << 9) | MESSAGE_CONTENT (1 << 15, privileged: enabled on the app's Bot page).
export const INTENTS = 1 | (1 << 9) | (1 << 15);
const SNOWFLAKE = /^[0-9]{17,20}$/;
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_PHOTOS = 10; // MAX_ATTACHMENTS_PER_MESSAGE
const PHOTO_MAX_BYTES = 1_048_576; // JPEG_MAX_BYTES
const MAX_TEXT_FILE_BYTES = 64 * 1024;
const MAX_TURN_CHARS = 20_000; // MAX_MESSAGE_CHARS
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|log|ya?ml|xml|ini|toml)$/i;
const isTextFile = (name: string, type: string) => type.startsWith("text/") || /^application\/(json|xml|x-yaml|yaml|toml)/.test(type) || TEXT_EXT.test(name);
// Close codes after which reconnecting cannot help (https://discord.com/developers/docs/topics/opcodes-and-status-codes).
const FATAL: Record<number, string> = {
  4004: "Discord refused the bot token (authentication failed). Install a new token and restart.",
  4010: "Discord refused the shard settings.",
  4011: "Discord requires sharding for this bot.",
  4012: "Discord refused the gateway version.",
  4013: "Discord refused the intents.",
  4014: "Discord refused the intents: turn on Message Content Intent on the app's Bot page, then restart.",
};

// `proposals`: cards that wait on the web page only. `cards`: cards the owner may answer here, shown with their buttons
// (src/channel-cards.ts, docs/discord.md "Confirmations").
// `surfaces`: what the reply carries besides its text (cards that are no longer waiting, typed results), as A2UI surfaces; the
// channel draws each as one message after the reply (src/discord-a2ui.ts).
export type ChannelTurnResult = { reply?: string; error?: string; busy?: boolean; proposals?: number; cards?: ChannelCard[]; surfaces?: A2uiMessage[] };
// One finished tool call of the turn in progress. `name` is present only when the server lets this owner see tool details (the
// admin role, as on the web page: src/post-details.ts); otherwise the channel shows a count and nothing else.
export type ChannelStep = { name?: string; ok: boolean };
// `photos`: JPEG bytes from the message's image attachments (the server checks and stores them like a page upload).
// `onStep`: told as each tool call of the turn finishes, for the status message. It never changes the turn.
export type ChannelTurn = (text: string, extra?: { photos?: Buffer[]; onStep?: (step: ChannelStep) => void }) => Promise<ChannelTurnResult>;
// A notification as the /notifications command lists it (already worded for this persona).
export type ChannelNotice = { text: string; urgent: boolean; createdAt: string };

export type DiscordConfig = { token: string; channelId: string; ownerId: string };
// Which Discord message shows which card (card id -> message id), kept across restarts so a card answered on another surface
// can still be brought up to date here. Only ids: nothing about the card itself.
export type CardStore = { read(): Record<string, string>; write(v: Record<string, string>): void };
// Settings that are not needed to run the channel (docs/discord.md, "Settings"). Unset means the default.
// `photos`: whether galleries the assistant shows are uploaded into the channel. Off unless the instance says yes: it sends the
// owner's stored photos to Discord.
export type DiscordSettings = { notifications?: "urgent" | "all" | "off"; notificationsChannelId?: string; mirrorWeb: boolean; photos: boolean; problems: string[] };

export function discordSettings(env: NodeJS.ProcessEnv, persona: { discord?: { notifications?: string; notificationsChannelId?: string; mirrorWeb?: boolean; photos?: boolean } }): DiscordSettings {
  const problems: string[] = [];
  const mode = (env.ORBIT_DISCORD_NOTIFICATIONS || persona.discord?.notifications || "").trim().toLowerCase();
  if (mode && mode !== "urgent" && mode !== "all" && mode !== "off") problems.push(`discord.notifications is "${mode.slice(0, 20)}", not urgent, all or off: the default is used.`);
  const channel = (env.ORBIT_DISCORD_NOTIFICATIONS_CHANNEL || persona.discord?.notificationsChannelId || "").trim();
  if (channel && !SNOWFLAKE.test(channel)) problems.push("discord.notificationsChannelId is not a Discord id: notifications stay with the chat channel's rules.");
  const mirror = (env.ORBIT_DISCORD_MIRROR_WEB ?? "").trim().toLowerCase();
  const photos = (env.ORBIT_DISCORD_PHOTOS ?? "").trim().toLowerCase();
  return {
    ...(mode === "urgent" || mode === "all" || mode === "off" ? { notifications: mode } : {}),
    ...(channel && SNOWFLAKE.test(channel) ? { notificationsChannelId: channel } : {}),
    // On unless the instance says no: every surface shows the same conversation.
    mirrorWeb: mirror ? !(mirror === "off" || mirror === "false" || mirror === "0") : persona.discord?.mirrorWeb !== false,
    photos: photos ? photos === "on" || photos === "true" || photos === "1" : persona.discord?.photos === true,
    problems,
  };
}
export type DiscordSelection = { config: DiscordConfig } | { off: string } | { invalid: string };

export function selectDiscordChannel(env: NodeJS.ProcessEnv, persona: { id: string; discord?: { channelId?: string; ownerUserId?: string } }): DiscordSelection {
  const channelId = (env.ORBIT_DISCORD_CHANNEL || persona.discord?.channelId || "").trim();
  const ownerId = (env.ORBIT_DISCORD_OWNER || persona.discord?.ownerUserId || "").trim();
  const credential = `${persona.id}.discord-bot`;
  let token = "";
  try {
    if (env.CREDENTIALS_DIRECTORY) token = readFileSync(join(env.CREDENTIALS_DIRECTORY, credential), "utf8").trim();
  } catch {
    token = "";
  }
  if (!token && !channelId) return { off: "Discord is not configured (no channel and no bot token)." };
  const missing = [!token && `the bot token (credential ${credential})`, !channelId && "the channel id (persona.json discord.channelId)", !ownerId && "the owner's Discord user id (persona.json discord.ownerUserId)"].filter(Boolean);
  if (missing.length) return { invalid: `Discord is off: missing ${missing.join(", ")}.` };
  if (!SNOWFLAKE.test(channelId)) return { invalid: "Discord is off: the channel id is not a Discord id." };
  if (!SNOWFLAKE.test(ownerId)) return { invalid: "Discord is off: the owner user id is not a Discord id." };
  if (/\s/.test(token)) return { invalid: `Discord is off: the bot token in ${credential} contains whitespace.` };
  return { config: { token, channelId, ownerId } };
}

type WS = { send(data: string): void; close(code?: number, reason?: string): void; addEventListener(type: string, fn: (ev: any) => void): void };
type Deps = {
  fetch?: typeof fetch;
  WebSocket?: new (url: string) => WS;
  now?: () => Date;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  log?: (event: string, detail?: Record<string, unknown>) => void;
  random?: () => number;
};

export type DiscordChannel = ReturnType<typeof discordChannel>;

export function discordChannel(
  config: DiscordConfig,
  turn: ChannelTurn,
  // `notifications`: what /notifications lists (absent: the command is not registered). `progressMs`: the shortest time between two
  // edits of the status message. `busyWaitMs` x `busyTries`: how long a message waits for a reply already running elsewhere.
  o: { webUrl?: string; name?: string; decide?: ChannelDecide; notifications?: () => ChannelNotice[]; progressMs?: number; busyWaitMs?: number; busyTries?: number; mirrorMaxMs?: number; cardStore?: CardStore; act?: ChannelAct; expirySlackMs?: number; photos?: boolean; photo?: (ref: string) => Buffer | undefined } & Deps = {},
) {
  const http = o.fetch ?? fetch;
  const Socket = o.WebSocket ?? (globalThis.WebSocket as unknown as new (url: string) => WS);
  const now = o.now ?? (() => new Date());
  const later = o.setTimeout ?? setTimeout;
  const cancel = o.clearTimeout ?? clearTimeout;
  const every = o.setInterval ?? setInterval;
  const stopEvery = o.clearInterval ?? clearInterval;
  const random = o.random ?? Math.random;
  const log = o.log ?? ((event, detail) => console.log(JSON.stringify({ at: now().toISOString(), port: "discord", event, ...detail })));
  const auth = { authorization: `Bot ${config.token}`, "user-agent": "DiscordBot (https://github.com/DragonflyAI-sh/agent-platform, 1)" };

  let state: PortState = "down";
  let detail = "Connecting to Discord.";
  let verifiedAt = new Date(0).toISOString();
  let ws: WS | undefined;
  let seq: number | null = null;
  let sessionId: string | undefined;
  let resumeUrl: string | undefined;
  let botId: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let firstBeat: ReturnType<typeof setTimeout> | undefined;
  let acked = true;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  let stopped = false;
  let fatal = false;
  let queue: Promise<void> = Promise.resolve();
  let handled = 0;
  // The newest message seen in the channel, from anyone: a reply names the message it answers only when something came in between.
  let latestId: string | undefined;
  let appId: string | undefined;
  let registered = false;
  let registering = false;
  const progressMs = o.progressMs ?? 1500;
  const busyWaitMs = o.busyWaitMs ?? 3000;
  const busyTries = o.busyTries ?? 20;

  const set = (s: PortState, d: string) => {
    state = s;
    detail = d;
    verifiedAt = now().toISOString();
  };

  async function rest(method: string, path: string, body?: unknown, attempt = 0): Promise<Response> {
    const res = await http(`${API}${path}`, { method, headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
    if (res.status === 429 && attempt < 3) {
      const after = Number((await res.json().catch(() => ({})))?.retry_after);
      await new Promise((r) => later(r, Math.min(10_000, Math.max(250, Number.isFinite(after) ? after * 1000 : 1000))));
      return rest(method, path, body, attempt + 1);
    }
    return res;
  }

  // Posts a reply in order, each part within Discord's 2,000 characters and each rendering by itself (src/discord-format.ts).
  // `replyTo`: the first part names the owner's message (used only when other messages came in between). `components`: a row for
  // the last part (a link button). Mentions in the text never ping anyone. A part that fails is logged and the rest are not sent
  // (so the channel never shows a reply with a hole).
  async function post(text: string, opts: { replyTo?: string; components?: unknown[]; fallback?: string; silent?: boolean } = {}): Promise<boolean> {
    const parts = splitDiscord(discordMarkdown(text.trim() || "(empty reply)"), MAX_CONTENT);
    for (const [i, content] of parts.entries()) {
      const base = { content, allowed_mentions: { parse: [] }, ...(opts.silent ? { flags: SILENT } : {}), ...(i === 0 && opts.replyTo ? { message_reference: { message_id: opts.replyTo, fail_if_not_exists: false } } : {}) };
      const withRow = i === parts.length - 1 && opts.components?.length;
      let res = await rest("POST", `/channels/${config.channelId}/messages`, withRow ? { ...base, components: opts.components } : base).catch((e) => e as Error);
      // A row Discord refuses (a link it does not accept) never costs the reply: the part is sent again without it, the link as text.
      if (withRow && !(res instanceof Error) && res.status === 400) {
        log("components_refused", { part: i + 1 });
        const extra = opts.fallback && content.length + opts.fallback.length + 1 <= MAX_CONTENT ? `${content} ${opts.fallback}` : content;
        res = await rest("POST", `/channels/${config.channelId}/messages`, { ...base, content: extra }).catch((e) => e as Error);
      }
      if (res instanceof Error || !res.ok) {
        log("post_failed", { part: i + 1, of: parts.length, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
        return false;
      }
    }
    return true;
  }

  // One message with JPEG files (multipart/form-data: the JSON as `payload_json`, each file as `files[n]`, named by position only).
  const upload = async (path: string, payload: Record<string, unknown>, jpegs: Buffer[], attempt = 0): Promise<Response> => {
    const form = new FormData();
    form.set("payload_json", JSON.stringify(payload));
    jpegs.forEach((bytes, i) => form.set(`files[${i}]`, new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), `photo-${i + 1}.jpg`));
    const res = await http(`${API}${path}`, { method: "POST", headers: auth, body: form, signal: AbortSignal.timeout(60_000) });
    if (res.status === 429 && attempt < 2) {
      const after = Number((await res.json().catch(() => ({})))?.retry_after);
      await new Promise((r) => later(r, Math.min(10_000, Math.max(250, Number.isFinite(after) ? after * 1000 : 1000))));
      return upload(path, payload, jpegs, attempt + 1);
    }
    return res;
  };
  // Only what is really a JPEG of a sane size is ever sent on.
  const isJpeg = (bytes: Buffer | undefined): bytes is Buffer => Boolean(bytes && bytes.length <= 8 * 1024 * 1024 && bytes[0] === 0xff && bytes[1] === 0xd8);

  // A gallery (docs/discord.md "Photos"): its text and, when this instance allows photos in the channel (discord.photos), the
  // photos themselves, uploaded with the message. Each photo is read through the server's hook, which re-authorizes its reference
  // under the conversation's own reach at that moment; one that cannot be read is left out and counted. Files are named by
  // position only (photo-1.jpg): no reference, title or path leaves the instance in a name. Sent silently, never pinging.
  // Without the setting, or if Discord refuses the upload, the channel gets the text and a line saying where the photos are.
  async function postGallery(text: string, pictures: { ref: string; description: string }[]): Promise<void> {
    const elsewhere = (why: string) => post(`${text}\n-# 📷 ${why}`, { silent: true });
    if (!o.photos || !o.photo) return void (await elsewhere(`${pictures.length === 1 ? "The photo is" : "The photos are"} shown in the web app.`));
    const files: { bytes: Buffer; description: string }[] = [];
    for (const p of pictures.slice(0, 10)) {
      let bytes: Buffer | undefined;
      try {
        bytes = o.photo(p.ref);
      } catch {
        bytes = undefined;
      }
      if (isJpeg(bytes)) files.push({ bytes, description: p.description });
    }
    if (!files.length) return void (await elsewhere("The photos could not be read here; they are in the web app."));
    const missing = pictures.length - files.length;
    const content = `${text}${missing ? `\n-# ${missing} more in the web app.` : ""}`.slice(0, MAX_CONTENT);
    const attachments = files.map((f, i) => ({ id: i, filename: `photo-${i + 1}.jpg`, ...(f.description ? { description: f.description.slice(0, 1024) } : {}) }));
    const send = () => upload(`/channels/${config.channelId}/messages`, { content, allowed_mentions: { parse: [] }, flags: SILENT, attachments }, files.map((f) => f.bytes));
    const res = await send().catch((e) => e as Error);
    if (res instanceof Error || !res.ok) {
      log("gallery_upload_failed", { photos: files.length, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
      return void (await elsewhere("The photos could not be attached here (the bot may lack Attach Files); they are in the web app."));
    }
    log("gallery_uploaded", { photos: files.length });
  }

  const typing = () => void rest("POST", `/channels/${config.channelId}/typing`).catch(() => undefined);

  // A card the owner may answer here: its text and one row of two buttons. The button ids name the card and the answer only; what
  // the answer does is decided by the server from its own stored card (src/server.ts channelDecide), never by anything in Discord.
  // Where to go for what cannot be done in the channel (a confirmation that is not answered here, an outcome to check): a link
  // straight to the conversation in the web app when the instance's address is known, otherwise the words alone.
  const webLink = o.webUrl ? `${o.webUrl.replace(/\/*$/, "")}/#assistant` : undefined;
  const web = webLink ?? "the web page";
  // A link button, when Discord will take the address (https and a real host name); otherwise the address is written in the line.
  const linkRow = webLink && /^https:\/\/[^/\s]+\.[^/\s]+/.test(webLink) ? [{ type: 1, components: [{ type: 2, style: 5, label: "Open the web app", url: webLink }] }] : undefined;
  const webWords = linkRow ? "the web page" : web;
  // A line from the server that sends the owner to the web page gets that link added.
  const linked = (text: string) => (webLink && /\bweb page\b/.test(text) && !text.includes(webLink) ? `${text} ${webLink}` : text);
  const BUTTON_ID = /^orbit:(confirm|cancel):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
  async function postCard(card: ChannelCard): Promise<void> {
    if (!o.decide || card.buttons.length !== 2) return;
    const components = [{ type: 1, components: card.buttons.map((b) => ({ type: 2, style: b.style === "primary" ? 1 : 2, label: b.label.slice(0, 80), custom_id: `orbit:${b.verb}:${card.id}` })) }];
    const res = await rest("POST", `/channels/${config.channelId}/messages`, { content: `🔒 ${card.text}`.slice(0, MAX_CONTENT), allowed_mentions: { parse: [] }, components }).catch((e) => e as Error);
    if (!(res instanceof Error) && res.ok) {
      const id = ((await res.json().catch(() => ({}))) as { id?: unknown }).id;
      if (typeof id === "string" && id) {
        shows(card.id, id);
        // When the card stops waiting, its message is brought up to date from the server's record (it then reads "expired" and
        // has no buttons). Only for an expiry within two days; an older card is answered by a press on it, as before.
        const ms = card.expiresAt ? Date.parse(card.expiresAt) - now().getTime() : NaN;
        if (Number.isFinite(ms) && ms > 0 && ms < 48 * 3600_000) {
          const t = later(() => {
            expiries.delete(t);
            syncCard(card.id);
          }, ms + (o.expirySlackMs ?? 3000));
          expiries.add(t);
        }
      }
    }
    if (res instanceof Error || !res.ok) {
      log("card_post_failed", { card: card.id, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
      await post(`🔒 A confirmation is waiting, but it could not be shown here. Answer it on ${web}. Nothing has run yet.`);
    }
  }

  // ---- Result buttons (docs/a2ui.md "Result actions"). A result surface's buttons, as Discord controls under the result's message:
  // a menu "Show a message…" (one entry per message, by its subject) and the button that marks the shown unread messages as read.
  // A control's id is a random token; what it stands for (the event and the context the surface gave it) is kept here, in memory,
  // for the newest 200 results, and is never taken from Discord. After a restart an old control says so and nothing runs.
  const actions = new Map<string, { name: string; context: Record<string, unknown> }[]>();
  const keep = (events: { name: string; context: Record<string, unknown> }[]): string => {
    const token = randomBytes(6).toString("hex");
    actions.set(token, events);
    while (actions.size > 200) actions.delete(actions.keys().next().value!);
    return token;
  };
  const rowLabel = (line: string) => line.replace(/^● /, "").replace(/\*\*/g, "").replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim();
  function surfaceControls(surface: A2uiMessage): unknown[] | undefined {
    if (!o.act) return undefined;
    const { buttons } = blocksOf(surface);
    const shows = buttons.filter((b) => b.event.name === "email_show" && b.row).slice(0, 25);
    const markAll = buttons.find((b) => b.event.name === "email_mark_read" && b.event.context.scope === "unread");
    const rows: unknown[] = [];
    if (shows.length) {
      rows.push({ type: 1, components: [{ type: 3, custom_id: `orbit:pick:${keep(shows.map((b) => b.event))}`, placeholder: "Show a message…", options: shows.map((b, i) => ({ label: rowLabel(b.row!).slice(0, 100) || `Message ${i + 1}`, value: String(i) })) }] });
    }
    if (markAll) rows.push({ type: 1, components: [{ type: 2, style: 2, label: markAll.label.slice(0, 80), custom_id: `orbit:act:${keep([markAll.event])}` }] });
    return rows.length ? rows : undefined;
  }
  // A pressed result control. Only the owner; answered privately (ephemeral). The first answer only says "working" (Discord wants one
  // within 3 seconds and reading mail can take longer); the real answer then replaces it. Showing a message is read-only and runs
  // at once; marking as read runs in the channel's queue, and the confirmation card it leaves is posted in the channel with its
  // own buttons, so nothing is marked until that card is confirmed.
  function resultPress(d: any, kind: string, token: string) {
    const who = d.member?.user?.id ?? d.user?.id;
    const answer = answerTo(d);
    const privately = (content: string) => void answer({ type: 4, data: { content: content.slice(0, MAX_CONTENT), flags: 64, allowed_mentions: { parse: [] } } });
    if (who !== config.ownerId) {
      log("ignored_non_owner_press", { author: String(who).slice(0, 20) });
      return privately("Only the owner of this channel can use that.");
    }
    const events = actions.get(token);
    const picked = kind === "pick" ? Number(Array.isArray(d.data?.values) ? d.data.values[0] : NaN) : 0;
    const event = events && Number.isInteger(picked) ? events[picked] : undefined;
    if (!event || !o.act) return privately("These controls are from before a restart, or the result is too old. Ask again for a fresh result. Nothing was done.");
    const act = o.act;
    const run = async () => {
      // Without the application's id the first answer cannot be replaced later, so the answer waits for the result instead.
      const deferred = appId ? await answer({ type: 5, data: { flags: 64 } }) : false;
      let out: Awaited<ReturnType<ChannelAct>>;
      try {
        out = await act(event.name, event.context);
      } catch (e) {
        out = { ok: false, text: `It could not be done (${e instanceof Error ? e.message.slice(0, 160) : "error"}). Nothing was changed.` };
      }
      log("result_action", { action: event.name, ok: out.ok });
      const content = ((out.surface && surfaceText(out.surface)) || `${out.ok ? "" : "⚠️ "}${out.text || "Done."}`).slice(0, MAX_CONTENT);
      if (deferred) {
        const res = await rest("PATCH", `/webhooks/${appId}/${d.token}/messages/@original`, { content, allowed_mentions: { parse: [] } }).catch((e) => e as Error);
        if (res instanceof Error || !res.ok) log("result_answer_failed", { status: res instanceof Error ? res.message.slice(0, 120) : res.status });
      } else if (!appId) privately(content);
      for (const card of out.cards ?? []) await postCard(card);
    };
    if (event.name === "email_show") void run().catch((e) => log("result_action_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
    else queue = queue.then(run).catch((e) => log("result_action_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
  }

  // A card changed somewhere (decided on the web page or in the app, or its proposal expired). If this channel shows it and did not
  // decide it itself, its message is rewritten from the server's record: the stored outcome, and no buttons. Reads; never decides.
  function syncCard(cardId: string) {
    const messageId = shown.get(cardId);
    if (!messageId || !o.decide?.status || state === "down") return;
    queue = queue
      .then(async () => {
        // This channel's own press writes its own result (pressed, above).
        if (inFlight.has(cardId) || answered.has(cardId)) return;
        const status = o.decide!.status!(cardId);
        if (status.open || !status.settled) return;
        const line = `${MARK[status.outcome ?? "failed"]} ${linked(status.text)}`;
        // The settled card as the page shows it: its own text already says what happened ("You confirmed this", "Cancelled").
        // A settled Gmail label-change card is one neutral line in a channel, so the stored outcome is added to it.
        const synced = status.card && status.card.kind !== "email_labels" ? status.card.text : `${status.card ? `${status.card.text}\n\n` : ""}${line}`;
        const res = await rest("PATCH", `/channels/${config.channelId}/messages/${messageId}`, { content: synced.slice(0, MAX_CONTENT), allowed_mentions: { parse: [] }, components: [] }).catch((e) => e as Error);
        if (res instanceof Error || !res.ok) return log("card_sync_failed", { card: cardId, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
        remember(cardId, line);
        log("card_synced", { card: cardId, outcome: status.outcome });
      })
      .catch((e) => log("card_sync_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
  }

  // A pressed button (INTERACTION_CREATE, a message component). Discord wants an answer within 3 seconds, so the first valid press
  // is answered at once with an update of the card's own message (UPDATE_MESSAGE): the buttons are disabled and the message says the
  // decision is in progress. The decision then runs in the channel's queue, behind any turn in progress, exactly once: the card is
  // marked in progress here before anything is queued, so a repeated or concurrent press is answered privately ("in progress" or
  // "already answered") and never reaches the server's decision code. When the decision is made, the message is rewritten with
  // what happened and loses its buttons. A failure to update Discord never runs the decision again: the result is posted as a new
  // message instead. Anyone but the owner, in any channel but this one, changes nothing.
  // Where each card is shown, newest last, at most 300 (a card older than that is brought up to date by a press on it instead).
  const shown = new Map<string, string>();
  try {
    for (const [k, v] of Object.entries(o.cardStore?.read() ?? {})) if (typeof v === "string" && /^[0-9a-f-]{36}$/.test(k)) shown.set(k, v);
  } catch {
    // An unreadable record only means older cards are not updated from elsewhere.
  }
  const shows = (cardId: string, messageId: string) => {
    shown.delete(cardId);
    shown.set(cardId, messageId);
    while (shown.size > 300) shown.delete(shown.keys().next().value!);
    try {
      o.cardStore?.write(Object.fromEntries(shown));
    } catch {
      // Kept in memory for this run.
    }
  };
  const expiries = new Set<ReturnType<typeof setTimeout>>();
  const inFlight = new Set<string>();
  const answered = new Map<string, string>(); // card id -> the result line shown, for presses after it was answered
  const remember = (cardId: string, line: string) => {
    answered.set(cardId, line);
    if (answered.size > 200) answered.delete(answered.keys().next().value!);
  };
  const MARK: Record<ChannelOutcome, string> = { done: "✅", sent: "✅", cancelled: "🚫", already: "ℹ️", expired: "⌛", failed: "⚠️", unknown: "⚠️" };
  const disabled = (rows: unknown) =>
    Array.isArray(rows) ? rows.map((r: any) => ({ type: 1, components: (Array.isArray(r?.components) ? r.components : []).map((c: any) => ({ ...c, disabled: true })) })) : [];
  // Interactions already handled, by id: the gateway can deliver the same INTERACTION_CREATE again (a resumed session replays what
  // it had not seen acknowledged), and an interaction can be answered only once. A repeat is logged and dropped, never answered.
  const seenPresses = new Set<string>();
  const enabledButtons = (rows: unknown) => Array.isArray(rows) && rows.some((r: any) => Array.isArray(r?.components) && r.components.some((c: any) => c?.type === 2 && c.disabled !== true));
  // The one answer an interaction gets. One attempt only: an answer later than Discord's 3 seconds is useless, and a failure is
  // logged, never hidden.
  const answerTo = (d: any) => async (body: unknown): Promise<boolean> => {
    const res = await rest("POST", `/interactions/${d.id}/${d.token}/callback`, body, 3).catch((e) => e as Error);
    const ok = !(res instanceof Error) && res.ok;
    if (!ok) log("interaction_answer_failed", { type: (body as { type?: number }).type, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
    return ok;
  };

  // Slash commands (docs/discord.md, "Notifications"). /notifications answers privately (an ephemeral message only the person who
  // typed it sees) with what the web app's notifications panel lists. It reads; it never runs a turn or changes anything. Only the
  // owner is answered with content; the command is registered for the channel's server only, when READY names the application.
  const COMMANDS = [{ name: "notifications", type: 1, description: "Show your recent notifications (only you see this)" }];
  async function register(guild?: string) {
    if (!o.notifications || registered || registering || !appId) return;
    registering = true;
    try {
      let guildId = guild;
      if (!guildId) {
        const ch = await rest("GET", `/channels/${config.channelId}`);
        guildId = ch.ok ? String(((await ch.json().catch(() => ({}))) as { guild_id?: unknown }).guild_id ?? "") : "";
      }
      if (!SNOWFLAKE.test(guildId ?? "")) return log("commands_not_registered", { detail: "the channel's server is not known yet" });
      const res = await rest("PUT", `/applications/${appId}/guilds/${guildId}/commands`, COMMANDS);
      registered = res.ok;
      log(res.ok ? "commands_registered" : "commands_not_registered", res.ok ? { commands: COMMANDS.map((c) => c.name) } : { status: res.status });
    } catch (e) {
      log("commands_not_registered", { detail: e instanceof Error ? e.message.slice(0, 120) : "error" });
    } finally {
      registering = false;
    }
  }
  function noticesText(): string {
    const list = (o.notifications?.() ?? []).slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (!list.length) return "🔔 No notifications are waiting.";
    const lines = [`🔔 **Notifications** (${list.length})`];
    let shown = 0;
    for (const n of list) {
      const at = Math.floor(new Date(n.createdAt).getTime() / 1000);
      const one = n.text.replace(/\s*\n\s*/g, " ").trim();
      const line = `- ${n.urgent ? "⚠️ " : ""}${Number.isFinite(at) ? `<t:${at}:R> ` : ""}${one.length > 300 ? `${one.slice(0, 299)}…` : one}`;
      if (lines.join("\n").length + line.length > 1800) break;
      lines.push(line);
      shown++;
    }
    if (shown < list.length) lines.push(`-# ${list.length - shown} more in the web app.`);
    return lines.join("\n");
  }
  function command(d: any) {
    const id = String(d?.id ?? "");
    if (id) {
      if (seenPresses.has(id)) return log("duplicate_command_ignored", { interaction: id.slice(0, 24) });
      seenPresses.add(id);
      if (seenPresses.size > 500) seenPresses.delete(seenPresses.keys().next().value!);
    }
    const who = d.member?.user?.id ?? d.user?.id;
    const privately = (content: string) => void answerTo(d)({ type: 4, data: { content: content.slice(0, MAX_CONTENT), flags: 64, allowed_mentions: { parse: [] } } });
    if (who !== config.ownerId) {
      log("ignored_non_owner_command", { author: String(who).slice(0, 20) });
      return privately("Only the owner of this assistant can use that.");
    }
    if (d.data?.name === "notifications" && o.notifications) return privately(noticesText());
    return privately("That command is not one of mine.");
  }

  function pressed(d: any) {
    if (d?.type === 2) return command(d);
    if (d?.type !== 3 || d?.channel_id !== config.channelId) return;
    // A result control (a menu or a button under a result) or a card button; any other component is not this bot's.
    const control = /^orbit:(act|pick):([0-9a-f]{12})$/.exec(typeof d?.data?.custom_id === "string" ? d.data.custom_id : "");
    if (!control && d?.data?.component_type !== 2) return;
    const pressId = String(d.id ?? "");
    if (pressId) {
      if (seenPresses.has(pressId)) return log("duplicate_press_ignored", { interaction: pressId.slice(0, 24) });
      seenPresses.add(pressId);
      if (seenPresses.size > 500) seenPresses.delete(seenPresses.keys().next().value!);
    }
    if (control) return resultPress(d, control[1]!, control[2]!);
    const m = BUTTON_ID.exec(typeof d.data.custom_id === "string" ? d.data.custom_id : "");
    const who = d.member?.user?.id ?? d.user?.id;
    const answer = answerTo(d);
    const privately = (content: string) => void answer({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
    if (!m || !o.decide) return privately("That button is not one of mine.");
    if (who !== config.ownerId) {
      log("ignored_non_owner_press", { author: String(who).slice(0, 20) });
      return privately("Only the owner of this channel can answer that.");
    }
    const messageId = String(d.message?.id ?? "");
    const before = typeof d.message?.content === "string" ? d.message.content : "";
    const [, verb, cardId] = m as unknown as [string, "confirm" | "cancel", string];
    if (inFlight.has(cardId)) {
      log("press_in_progress", { card: cardId, verb });
      return privately("⏳ In progress: this is already being handled. Nothing will run twice; the result will appear on the card.");
    }
    const done = answered.get(cardId);
    if (done) {
      log("press_already_answered", { card: cardId, verb });
      return privately(`ℹ️ Already answered: ${done.slice(0, 1500)}\nNothing was done again.`);
    }
    // A card the server no longer waits on (answered on the web page, by an earlier press before a restart, or expired), or one that
    // cannot be answered here, is answered from the server's record at once: never claimed, decided or sent again. A card message that
    // already shows its result is left exactly as it is, and the owner is told privately; one still showing live buttons (stale
    // controls: it was answered elsewhere) is brought up to date with the stored outcome by this press's own acknowledgement.
    const status = o.decide.status?.(cardId);
    if (status && !status.open) {
      const line = `${MARK[status.outcome ?? "failed"]} ${linked(status.text)}`;
      if (!status.settled) {
        log("press_not_answerable", { card: cardId, verb });
        return privately(line);
      }
      remember(cardId, line);
      if (enabledButtons(d.message?.components)) {
        log("press_settled_elsewhere", { card: cardId, verb, outcome: status.outcome });
        return void answer({ type: 7, data: { content: `${status.card ? status.card.text : before.replace(/^🔒 /, "")}\n\n${line}`.slice(0, MAX_CONTENT), allowed_mentions: { parse: [] }, components: [] } });
      }
      log("press_already_settled", { card: cardId, verb, outcome: status.outcome });
      return privately(line);
    }
    inFlight.add(cardId);
    const working = verb === "confirm" ? "⏳ In progress: confirmed, working on it. The result will appear here." : "⏳ In progress: cancelling.";
    const acked = answer({ type: 7, data: { content: `${before}\n\n${working}`.slice(0, MAX_CONTENT), allowed_mentions: { parse: [] }, components: disabled(d.message?.components) } });
    queue = queue
      .then(async () => {
        let out: Awaited<ReturnType<ChannelDecide>>;
        try {
          out = await o.decide!(cardId, verb);
        } catch (e) {
          out = { ok: false, outcome: "unknown", text: `ORBIT could not finish this (${e instanceof Error ? e.message.slice(0, 160) : "error"}). The outcome is unknown: check ${web} before trying again.` };
        }
        log("card_answered", { card: cardId, verb, ok: out.ok, outcome: out.outcome });
        const line = `${MARK[out.outcome ?? (out.ok ? (verb === "confirm" ? "done" : "cancelled") : "failed")]} ${linked(out.text)}`;
        // A press that changed nothing on the server (the card is still open there) is not an answer: it is not remembered, and the
        // card keeps its buttons, so the owner can press again and the server decides again from its own record.
        const stillOpen = out.open === true;
        if (!stillOpen) remember(cardId, line);
        inFlight.delete(cardId);
        // The edit goes after the acknowledgement, so it can never be overtaken by it.
        await acked;
        const text = `${out.card ? out.card.text : before.replace(/^🔒 /, "")}\n\n${line}`;
        const res = messageId ? await rest("PATCH", `/channels/${config.channelId}/messages/${messageId}`, { content: (stillOpen ? `${before}\n\n${line}\nThis is still waiting: you can press again.` : text).slice(0, MAX_CONTENT), allowed_mentions: { parse: [] }, components: stillOpen && Array.isArray(d.message?.components) ? d.message.components : [] }).catch((e) => e as Error) : new Error("no message id");
        // The decision stands whether or not the message could be rewritten: say it in a new message instead (never decide again).
        if (res instanceof Error || !res.ok) {
          log("card_update_failed", { card: cardId, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
          await post(line);
        }
      })
      .catch((e) => log("press_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }))
      .finally(() => inFlight.delete(cardId));
  }

  // Attachments (owner messages only, docs/discord.md): images become photos on the turn, fetched as JPEG at most 1,600 px on the
  // long edge through Discord's media proxy (it converts PNG, WebP and HEIC), and refused if still over 1 MB; small text files
  // (.txt .md .csv .json .log .yaml ...) are added to the message as quoted text; anything else is named in the reply as
  // unread. Only Discord's own CDN hosts are fetched.
  async function readAttachments(list: unknown[]): Promise<{ photos: Buffer[]; text: string; notes: string[] }> {
    const photos: Buffer[] = [];
    const notes: string[] = [];
    let text = "";
    for (const raw of list) {
      const a = raw as { filename?: unknown; size?: unknown; url?: unknown; proxy_url?: unknown; content_type?: unknown; width?: unknown; height?: unknown };
      const name = typeof a.filename === "string" ? a.filename.slice(0, 120) : "a file";
      const type = typeof a.content_type === "string" ? a.content_type.toLowerCase() : "";
      const size = Number(a.size) || 0;
      try {
        if (type.startsWith("image/") && Number(a.width) > 0 && Number(a.height) > 0) {
          if (photos.length >= MAX_PHOTOS) {
            notes.push(`${name} was not sent: at most ${MAX_PHOTOS} photos per message.`);
            continue;
          }
          const photo = await fetchPhoto(String(a.proxy_url ?? a.url ?? ""), Number(a.width), Number(a.height));
          if (photo) photos.push(photo);
          else notes.push(`${name} could not be read as a photo (too large even when shrunk, or Discord would not convert it).`);
        } else if (isTextFile(name, type) && size <= MAX_TEXT_FILE_BYTES) {
          const res = await cdnFetch(String(a.url ?? ""), MAX_TEXT_FILE_BYTES);
          if (!res) {
            notes.push(`${name} could not be downloaded.`);
            continue;
          }
          const body = res.toString("utf8").replace(/\u0000/g, "");
          text += `\n\n[Attached file: ${name}]\n\`\`\`\n${body.replace(/\`\`\`/g, "\`\`\u200b\`")}\n\`\`\``;
        } else {
          notes.push(`${name} was not read: over Discord only photos and small text files (${Math.round(MAX_TEXT_FILE_BYTES / 1024)} KB) are supported.`);
        }
      } catch {
        notes.push(`${name} could not be downloaded.`);
      }
    }
    return { photos, text, notes };
  }

  async function cdnFetch(url: string, maxBytes: number): Promise<Buffer | undefined> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return undefined;
    }
    if (u.protocol !== "https:" || !CDN_HOSTS.has(u.hostname)) return undefined;
    const res = await http(u.toString(), { headers: { "user-agent": auth["user-agent"] }, redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return undefined;
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) return undefined;
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length > maxBytes ? undefined : bytes;
  }

  async function fetchPhoto(url: string, width: number, height: number): Promise<Buffer | undefined> {
    for (const edge of [1600, 1200, 900]) {
      const scale = Math.min(1, edge / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return undefined;
      }
      u.searchParams.set("format", "jpeg");
      u.searchParams.set("width", String(w));
      u.searchParams.set("height", String(h));
      const bytes = await cdnFetch(u.toString(), PHOTO_MAX_BYTES);
      if (bytes && bytes[0] === 0xff && bytes[1] === 0xd8) return bytes;
    }
    return undefined;
  }

  // The reply as posted in the channel: the answer, any error, and how many confirmations cannot be answered here.
  function formatResult(out: ChannelTurnResult): string {
    const lines: string[] = [];
    if (out.busy) lines.push(`⏳ Another reply is still running, so this message was not run. Send it again in a moment.`);
    else {
      if (out.reply) lines.push(out.reply);
      if (out.error) lines.push(`${out.reply ? "\n\n" : ""}⚠️ ${out.error}`);
      if (!out.reply && !out.error) lines.push("(No reply came back.)");
      // Cards that can be answered here follow as their own messages (postCard); without a decide hook they wait on the web page too.
      const waiting = (out.proposals ?? 0) + (out.cards?.length && !o.decide ? out.cards.length : 0);
      if (waiting) lines.push(`\n\n🔒 ${waiting === 1 ? "1 proposal is" : `${waiting} proposals are`} waiting for your confirmation on ${webWords}. Nothing has run yet.`);
    }
    return lines.join("");
  }
  const webOnly = (out: ChannelTurnResult) => !out.busy && (out.proposals ?? 0) + (out.cards?.length && !o.decide ? out.cards.length : 0) > 0;
  const rowFor = (out: ChannelTurnResult) => (linkRow && webOnly(out) ? { components: linkRow, fallback: webLink } : {});

  // The status message of a turn that uses tools (docs/discord.md, "While it works"): small text, sent silently, edited in place.
  const stepName = (name: string) => name.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 40);
  function statusText(steps: ChannelStep[], done: boolean): string {
    const count = `${steps.length} step${steps.length === 1 ? "" : "s"}`;
    const named = steps.filter((x): x is { name: string; ok: boolean } => Boolean(x.name && stepName(x.name)));
    if (!done) {
      const head = `-# ⏳ Working… · ${count}`;
      if (!named.length) return head;
      return `${head}\n-# ${named.length > 5 ? "… " : ""}${named.slice(-5).map((x) => `${x.ok ? "✓" : "✗"} \`${stepName(x.name)}\``).join("  ")}`;
    }
    if (!named.length) return `-# ✓ ${count}`;
    // Done: each tool once, in first-use order, with how often it ran and whether any call failed.
    const seen = new Map<string, { n: number; failed: boolean }>();
    for (const x of named) {
      const k = stepName(x.name);
      const e = seen.get(k) ?? { n: 0, failed: false };
      seen.set(k, { n: e.n + 1, failed: e.failed || !x.ok });
    }
    const all = [...seen].map(([k, e]) => `${e.failed ? "✗ " : ""}\`${k}\`${e.n > 1 ? ` ×${e.n}` : ""}`);
    return `-# 🔧 ${count}: ${all.slice(0, 8).join(" · ")}${all.length > 8 ? ` · +${all.length - 8} more` : ""}`;
  }

  // Shows one turn in the channel while it runs and when it ends: typing, the status message, then the reply and its cards. `run`
  // is the turn itself (a Discord message's, or one typed on another surface that the server reports here). `messageId`: the
  // owner's Discord message, named by the first thing posted only if something else arrived after it. `silent`: the reply does not
  // push (the owner is reading it where it was typed).
  async function present(run: (onStep: (step: ChannelStep) => void) => Promise<ChannelTurnResult>, p: { messageId?: string; notes?: () => string[]; silent?: boolean } = {}) {
    let statusId: string | undefined;
    const replyTo = () => (p.messageId && latestId && latestId !== p.messageId && latestId !== statusId ? p.messageId : undefined);
    typing();
    const keepTyping = every(typing, 8000);
    // Status: nothing until the first tool call finishes; then one message, edited at most once per `progressMs`.
    const steps: ChannelStep[] = [];
    let statusDead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let statusQ: Promise<void> = Promise.resolve();
    const writeStatus = (done: boolean) =>
      (statusQ = statusQ
        .then(async () => {
          if (statusDead) return;
          const content = statusText(steps, done);
          if (!statusId) {
            const ref = replyTo();
            const res = await rest("POST", `/channels/${config.channelId}/messages`, { content, flags: SILENT, allowed_mentions: { parse: [] }, ...(ref ? { message_reference: { message_id: ref, fail_if_not_exists: false } } : {}) });
            const id = res.ok ? ((await res.json().catch(() => ({}))) as { id?: unknown }).id : undefined;
            if (typeof id === "string" && id) statusId = id;
            else {
              statusDead = true;
              log("status_post_failed", { status: res.status });
            }
          } else {
            const res = await rest("PATCH", `/channels/${config.channelId}/messages/${statusId}`, { content, allowed_mentions: { parse: [] } });
            if (!res.ok) log("status_edit_failed", { status: res.status });
          }
        })
        .catch((e) => {
          statusDead = true;
          log("status_failed", { detail: e instanceof Error ? e.message.slice(0, 120) : "error" });
        }));
    const onStep = (step: ChannelStep) => {
      steps.push({ ok: step.ok === true, ...(typeof step.name === "string" ? { name: step.name } : {}) });
      if (timer || statusDead) return;
      timer = later(() => {
        timer = undefined;
        void writeStatus(false);
      }, steps.length === 1 ? 0 : progressMs);
    };
    let out: ChannelTurnResult;
    try {
      out = await run(onStep);
    } catch (e) {
      out = { error: e instanceof Error ? e.message : "the turn failed" };
    } finally {
      stopEvery(keepTyping);
    }
    if (timer) cancel(timer);
    timer = undefined;
    // The status message ends as the turn's compact trace; the reply is a new message, so it notifies like any chat message.
    if (statusId || steps.length) await writeStatus(true);
    const lines = [formatResult(out)];
    const notes = p.notes?.() ?? [];
    if (notes.length) lines.push(`\n\n📎 ${notes.join(" ")}`);
    await post(lines.join(""), { replyTo: replyTo(), ...(p.silent ? { silent: true } : {}), ...rowFor(out) });
    // What the reply carries besides its text, each as one silent message (the reply already notified): the same surfaces the page
    // draws under it. A surface outside the catalog is not drawn at all.
    for (const surface of (out.surfaces ?? []).slice(0, 8)) {
      const text = surfaceText(surface);
      const pictures = text ? imagesOf(surface) : [];
      if (text && pictures.length) {
        await postGallery(text, pictures);
        continue;
      }
      const controls = text ? surfaceControls(surface) : undefined;
      if (text) await post(text, { silent: true, ...(controls ? { components: controls } : {}) });
      else log("surface_not_drawn", { surface: String(surface?.createSurface?.surfaceId ?? "").slice(0, 60) });
    }
    for (const card of out.cards ?? []) await postCard(card);
  }

  async function handle(message: { id: string; content: string; attachments?: unknown[] }) {
    let text = message.content.trim();
    const files = message.attachments?.length ? await readAttachments(message.attachments) : { photos: [], text: "", notes: [] as string[] };
    text = (text + files.text).trim();
    if (text.length > MAX_TURN_CHARS) {
      text = text.slice(0, MAX_TURN_CHARS);
      files.notes.push(`The message with its attached text was longer than ${MAX_TURN_CHARS} characters, so the end was cut.`);
    }
    if (!text && !files.photos.length) {
      await post(files.notes.length ? files.notes.join("\n") : "That message had no text, so there was nothing to answer.", { replyTo: latestId && latestId !== message.id ? message.id : undefined });
      return;
    }
    await present(
      async (onStep) => {
        try {
          const extra = { ...(files.photos.length ? { photos: files.photos } : {}), onStep };
          let out = await turn(text, extra);
          // A reply already running (typed in the web app, or a task turn): wait for it instead of sending the owner away at once.
          for (let i = 0; out.busy && i < busyTries && !stopped; i++) {
            await new Promise((r) => later(r, busyWaitMs));
            out = await turn(text, extra);
          }
          return out;
        } finally {
          handled++;
        }
      },
      { messageId: message.id, notes: () => files.notes },
    );
  }

  // ---- The owner's message from another surface (docs/discord.md, "One conversation on every surface"). A bot cannot post as a
  // person, so the message goes through a webhook the bot keeps in the channel, with the owner's Discord name and picture: it
  // reads as the owner's own message (Discord marks it APP). The bot never runs a webhook's message as a turn (MESSAGE_CREATE
  // below), so showing it here can never start one. Without the Manage Webhooks permission the bot posts the text itself, as a quote.
  let hook: { id: string; token: string } | null | undefined; // undefined: not looked up yet; null: not permitted
  let owner: { name: string; avatar?: string } | undefined;
  const sawOwner = (d: any) => {
    const name = [d?.member?.nick, d?.author?.global_name, d?.author?.username].find((x) => typeof x === "string" && x.trim());
    if (name) owner = { name: String(name).trim().slice(0, 80), ...(typeof d.author.avatar === "string" && /^[a-z0-9_]{8,64}$/i.test(d.author.avatar) ? { avatar: d.author.avatar } : {}) };
  };
  async function ownerProfile() {
    if (!owner) {
      const res = await rest("GET", `/users/${config.ownerId}`).catch(() => undefined);
      if (res?.ok) sawOwner({ author: await res.json().catch(() => ({})) });
    }
    // Discord refuses these words in webhook names; a display name that has one is shown as "You".
    const name = owner && !/clyde|discord/i.test(owner.name) ? owner.name : "You";
    return { username: name, ...(owner?.avatar ? { avatar_url: `https://cdn.discordapp.com/avatars/${config.ownerId}/${owner.avatar}.png` } : {}) };
  }
  async function ownerHook(): Promise<{ id: string; token: string } | null> {
    if (hook !== undefined) return hook;
    const refused = () => {
      log("mirror_webhook_unavailable", { detail: "the bot may not manage webhooks in the channel (Manage Webhooks); messages typed elsewhere are shown as quotes" });
      return (hook = null);
    };
    try {
      const list = await rest("GET", `/channels/${config.channelId}/webhooks`);
      if (list.status === 403) return refused();
      if (!list.ok) return null;
      const all = (await list.json().catch(() => [])) as any[];
      const mine = (Array.isArray(all) ? all : []).find((w) => w?.type === 1 && typeof w.token === "string" && SNOWFLAKE.test(String(w.id)) && ((appId && w.application_id === appId) || (botId && w.user?.id === botId)));
      if (mine) return (hook = { id: String(mine.id), token: mine.token });
      const made = await rest("POST", `/channels/${config.channelId}/webhooks`, { name: `${(o.name ?? "Assistant").replace(/clyde|discord/gi, "").trim().slice(0, 40) || "Assistant"} conversation` });
      if (made.status === 403) return refused();
      const w = made.ok ? ((await made.json().catch(() => ({}))) as { id?: unknown; token?: unknown }) : {};
      return typeof w.id === "string" && typeof w.token === "string" && SNOWFLAKE.test(w.id) ? (hook = { id: w.id, token: w.token }) : null;
    } catch {
      return null;
    }
  }
  // `images`: the photos the owner sent with the message on the other surface. They are read and uploaded with the message only
  // when this instance allows photos in the channel (discord.photos); otherwise the message says how many there were, as before.
  async function postOwner(text: string, photos: number, images?: () => Buffer[]): Promise<void> {
    let jpegs: Buffer[] = [];
    if (photos && o.photos && images) {
      try {
        jpegs = images().filter(isJpeg).slice(0, 10);
      } catch {
        jpegs = [];
      }
    }
    // Photos that are not attached here are still counted, so the message never reads as if nothing was sent with it.
    const unsent = photos - jpegs.length;
    const body = [text.trim(), unsent > 0 ? `-# 📷 ${unsent === 1 ? "1 photo" : `${unsent} photos`}${jpegs.length ? " more" : ""}${o.photos && images ? " in the web app" : ""}` : ""].filter(Boolean).join("\n");
    const attachments = jpegs.map((_b, i) => ({ id: i, filename: `photo-${i + 1}.jpg` }));
    const h = await ownerHook();
    if (h) {
      const who = await ownerProfile();
      const parts = splitDiscord(body || (jpegs.length ? "" : "(empty message)"), MAX_CONTENT);
      let sent = 0;
      for (const [i, content] of parts.entries()) {
        // The photos go with the first part, so they sit with the start of the message.
        const withFiles = i === 0 && jpegs.length > 0;
        const payload = { ...(content ? { content } : {}), ...who, allowed_mentions: { parse: [] }, flags: SILENT };
        const res = await (withFiles ? upload(`/webhooks/${h.id}/${h.token}?wait=true`, { ...payload, attachments }, jpegs) : rest("POST", `/webhooks/${h.id}/${h.token}?wait=true`, payload)).catch((e) => e as Error);
        if (res instanceof Error || !res.ok) {
          // A webhook that is gone is looked up again next time; this message falls back to the bot's own post.
          if (!(res instanceof Error) && res.status === 404) hook = undefined;
          log("mirror_webhook_failed", { status: res instanceof Error ? res.message.slice(0, 120) : res.status, photos: withFiles ? jpegs.length : 0 });
          break;
        }
        sent++;
      }
      if (sent === parts.length) return;
      if (sent > 0) return void log("mirror_incomplete", { sent, of: parts.length });
    }
    // The bot's own post: the text as a quote, with the photos when it may attach them, otherwise their count.
    const quoted = (t: string) => t.split("\n").map((l) => `> ${l}`).join("\n");
    if (jpegs.length) {
      const res = await upload(`/channels/${config.channelId}/messages`, { ...(body ? { content: quoted(body).slice(0, MAX_CONTENT) } : {}), allowed_mentions: { parse: [] }, flags: SILENT, attachments }, jpegs).catch((e) => e as Error);
      if (!(res instanceof Error) && res.ok) return;
      log("mirror_upload_failed", { photos: jpegs.length, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
    }
    const counted = [text.trim(), photos ? `-# 📷 ${photos === 1 ? "1 photo" : `${photos} photos`}` : ""].filter(Boolean).join("\n") || "(empty message)";
    await post(quoted(counted), { silent: true });
  }

  function dispatch(t: string, d: any) {
    if (t === "READY") {
      sessionId = d?.session_id;
      resumeUrl = d?.resume_gateway_url;
      botId = d?.user?.id;
      appId = typeof d?.application?.id === "string" ? d.application.id : appId;
      void register();
      backoff = 1000;
      set("live", `Connected as ${d?.user?.username ?? "the bot"}; listening in channel ${config.channelId} for its owner only.`);
      log("ready", { bot: botId });
    } else if (t === "RESUMED") {
      backoff = 1000;
      set("live", `Connected (resumed); listening in channel ${config.channelId} for its owner only.`);
    } else if (t === "MESSAGE_CREATE") {
      if (d?.channel_id !== config.channelId) return;
      if (d?.id) latestId = String(d.id);
      // Never a turn: bots, this bot, and anything a webhook posted (the owner's own messages from other surfaces come back this way).
      if (!d?.author || d.webhook_id || d.author.bot || d.author.id === botId) return;
      if (d.author.id !== config.ownerId) {
        log("ignored_non_owner", { author: String(d.author.id).slice(0, 20) });
        return;
      }
      sawOwner(d);
      if (d.type !== 0 && d.type !== 19) return; // default messages and replies only
      if (!registered && typeof d.guild_id === "string") void register(d.guild_id);
      const message = { id: String(d.id), content: typeof d.content === "string" ? d.content : "", attachments: Array.isArray(d.attachments) ? d.attachments : [] };
      queue = queue.then(() => handle(message)).catch((e) => log("handle_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
    } else if (t === "INTERACTION_CREATE") pressed(d);
  }

  function stopHeartbeat() {
    if (heartbeat) stopEvery(heartbeat);
    if (firstBeat) cancel(firstBeat);
    heartbeat = undefined;
    firstBeat = undefined;
  }

  function reconnect(resume: boolean, why: string) {
    stopHeartbeat();
    const old = ws;
    ws = undefined;
    try {
      old?.close(4000, "reconnecting");
    } catch {
      /* already closed */
    }
    if (stopped || fatal) return;
    if (!resume) {
      sessionId = undefined;
      seq = null;
    }
    if (state === "live") set("degraded", `Reconnecting to Discord: ${why}`);
    const wait = backoff;
    backoff = Math.min(60_000, backoff * 2);
    if (retry) cancel(retry);
    retry = later(() => void connect(), wait);
  }

  async function connect() {
    retry = undefined;
    if (stopped || fatal) return;
    let url = resumeUrl && sessionId ? resumeUrl : undefined;
    if (!url) {
      try {
        const res = await rest("GET", "/gateway/bot");
        if (res.status === 401) {
          fatal = true;
          set("down", FATAL[4004]!);
          log("fatal", { detail: FATAL[4004] });
          return;
        }
        if (!res.ok) throw new Error(`gateway lookup answered ${res.status}`);
        url = String((await res.json())?.url ?? "");
        if (!/^wss:\/\//.test(url)) throw new Error("gateway lookup gave no wss:// URL");
      } catch (e) {
        set("down", `Cannot reach Discord: ${e instanceof Error ? e.message.slice(0, 160) : "error"}. Retrying.`);
        reconnect(false, "gateway lookup failed");
        return;
      }
    }
    const socket = new Socket(`${url}/?v=10&encoding=json`);
    ws = socket;
    socket.addEventListener("message", (ev) => {
      if (ws !== socket) return;
      let p: any;
      try {
        p = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (typeof p?.s === "number") seq = p.s;
      switch (p?.op) {
        case 10: {
          const interval = Number(p.d?.heartbeat_interval) || 41_250;
          stopHeartbeat();
          acked = true;
          const beat = () => {
            if (!acked) return reconnect(true, "no heartbeat acknowledgement");
            acked = false;
            socket.send(JSON.stringify({ op: 1, d: seq }));
          };
          firstBeat = later(() => {
            firstBeat = undefined;
            if (ws !== socket) return;
            beat();
            heartbeat = every(beat, interval);
          }, Math.floor(interval * random()));
          if (sessionId && seq !== null) socket.send(JSON.stringify({ op: 6, d: { token: config.token, session_id: sessionId, seq } }));
          else socket.send(JSON.stringify({ op: 2, d: { token: config.token, intents: INTENTS, properties: { os: "linux", browser: "agent-platform", device: "agent-platform" } } }));
          break;
        }
        case 11:
          acked = true;
          if (state === "live") verifiedAt = now().toISOString();
          break;
        case 1:
          socket.send(JSON.stringify({ op: 1, d: seq }));
          break;
        case 7:
          reconnect(true, "Discord asked for a reconnect");
          break;
        case 9:
          later(() => reconnect(p.d === true, "Discord invalidated the session"), 1000 + Math.floor(random() * 4000));
          break;
        case 0:
          dispatch(String(p.t), p.d);
          break;
      }
    });
    socket.addEventListener("close", (ev) => {
      if (ws !== socket) return;
      const code = Number(ev?.code);
      if (FATAL[code]) {
        fatal = true;
        stopHeartbeat();
        ws = undefined;
        set("down", FATAL[code]!);
        log("fatal", { code, detail: FATAL[code] });
        return;
      }
      reconnect(code !== 4007 && code !== 4009 && code !== 1000, `connection closed (${code || "no code"})`);
    });
    socket.addEventListener("error", () => undefined);
  }

  return {
    start() {
      stopped = false;
      void connect();
    },
    stop() {
      stopped = true;
      for (const t of expiries) cancel(t);
      expiries.clear();
      stopHeartbeat();
      if (retry) cancel(retry);
      try {
        ws?.close(1000, "shutting down");
      } catch {
        /* already closed */
      }
      ws = undefined;
    },
    status(): PortStatus {
      return { port: "discord", state, impl: "discord-gateway", detail, verifiedAt };
    },
    // A turn typed on another surface (the web page, the mobile app), shown in the channel as it happens. The server calls this
    // when the turn starts and gets back where to report its steps and its end. The channel shows the owner's message, then
    // typing and the status message while the turn runs, then the reply, all sent silently (the owner is reading it elsewhere).
    // Queued behind Discord turns, so the channel keeps the conversation's order; skipped while the bot is not connected. `done`
    // must be called once; if it never is, the channel stops waiting after `mirrorMaxMs`.
    mirror(start: { text: string; photos: number; images?: () => Buffer[] }): { onStep: (step: ChannelStep) => void; done: (result: ChannelTurnResult) => void } | undefined {
      if (state === "down") return undefined;
      const early: ChannelStep[] = [];
      let forward: ((step: ChannelStep) => void) | undefined;
      let finish!: (r: ChannelTurnResult) => void;
      const result = new Promise<ChannelTurnResult>((r) => (finish = r));
      queue = queue
        .then(async () => {
          await postOwner(start.text, start.photos, start.images);
          await present(
            (onStep) => {
              forward = onStep;
              early.splice(0).forEach(onStep);
              let giveUp: ReturnType<typeof setTimeout> | undefined;
              const waited = new Promise<ChannelTurnResult>((r) => (giveUp = later(() => r({ error: "The reply did not arrive here. It is in the web app." }), o.mirrorMaxMs ?? 30 * 60_000)));
              return Promise.race([result, waited]).finally(() => giveUp && cancel(giveUp));
            },
            { silent: true },
          );
        })
        .catch((e) => log("mirror_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
      return { onStep: (step) => (forward ? forward(step) : void early.push(step)), done: (r) => finish(r) };
    },
    // A card was decided on some surface (the server says so after every decision): see syncCard.
    cardChanged: (cardId: string) => syncCard(cardId),
    // Tests: wait for queued turns and replies.
    idle: () => queue,
    handled: () => handled,
  };
}

// The port status for a Discord channel that is configured wrongly (partly set): down, with the reason, so /status and the watch say so.
export function discordOffStatus(reason: string): PortStatus {
  return { port: "discord", state: "down", impl: "discord-gateway", detail: reason, verifiedAt: new Date().toISOString() };
}

// Notifications (src/notify.ts) through the instance's own bot, when no webhook is installed: the same message the webhook would
// send (at most 2,000 characters, never pinging anyone), with the persona's name and owner in place of ORBIT's in the platform's
// wording. They go to `channelId` when one is given (discord.notificationsChannelId: a channel of their own), otherwise to the chat
// channel, where src/notify.ts notificationRoute decides which ones are posted at all. Returns the Discord message id as the
// delivery receipt; any failure throws (recorded, retried at the next pump like a webhook failure).
export function discordBotSink(config: DiscordConfig, o: { fetch?: typeof fetch; rewrite?: (text: string) => string; channelId?: string } = {}) {
  const http = o.fetch ?? fetch;
  const channelId = o.channelId ?? config.channelId;
  return {
    name: "discord",
    channel: async (): Promise<string | undefined> => channelId,
    send: async (text: string, opts?: { urgent?: boolean; silent?: boolean }): Promise<string> => {
      const content = notificationContent(o.rewrite ? o.rewrite(text) : text, opts);
      const res = await http(`${API}/channels/${channelId}/messages`, {
        method: "POST",
        headers: { authorization: `Bot ${config.token}`, "content-type": "application/json", "user-agent": "DiscordBot (https://github.com/DragonflyAI-sh/agent-platform, 1)" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] }, ...(opts?.silent ? { flags: SILENT } : {}) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: unknown; retry_after?: unknown };
        const why = typeof body.message === "string" ? `: ${body.message.slice(0, 120)}` : "";
        throw new Error(`HTTP ${res.status}${why}${res.status === 429 && Number(body.retry_after) ? ` (retry after ${Number(body.retry_after)} s)` : ""}`);
      }
      const id = ((await res.json()) as { id?: string }).id;
      if (!id) throw new Error("Discord returned no message id");
      return id;
    },
  };
}
