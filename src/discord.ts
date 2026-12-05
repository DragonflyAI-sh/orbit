// Discord as a chat channel (docs/discord.md). One bot, one channel, one human: messages the owner writes in the instance's channel
// are turns in the Assistant conversation (the same one the web page shows), and the reply is posted back to the channel.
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
import type { ChannelCard, ChannelDecide, ChannelOutcome } from "./channel-cards.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { splitText } from "./split-text.ts";
import type { PortState, PortStatus } from "./ports.ts";

export const API = "https://discord.com/api/v10";
export const MAX_CONTENT = 2000;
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
export type ChannelTurnResult = { reply?: string; error?: string; busy?: boolean; proposals?: number; cards?: ChannelCard[] };
// `photos`: JPEG bytes from the message's image attachments (the server checks and stores them like a page upload).
export type ChannelTurn = (text: string, extra?: { photos?: Buffer[] }) => Promise<ChannelTurnResult>;

export type DiscordConfig = { token: string; channelId: string; ownerId: string };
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

export function discordChannel(config: DiscordConfig, turn: ChannelTurn, o: { webUrl?: string; name?: string; decide?: ChannelDecide } & Deps = {}) {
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

  // Posts a reply in order, each part within Discord's 2,000 characters; the first part answers the owner's message. Mentions in the
  // text never ping anyone. A part that fails is logged and the rest are not sent (so the channel never shows a reply with a hole).
  async function post(text: string, replyTo?: string): Promise<boolean> {
    const parts = splitText(text.trim() || "(empty reply)", MAX_CONTENT);
    for (const [i, content] of parts.entries()) {
      const res = await rest("POST", `/channels/${config.channelId}/messages`, { content, allowed_mentions: { parse: [] }, ...(i === 0 && replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}) }).catch((e) => e as Error);
      if (res instanceof Error || !res.ok) {
        log("post_failed", { part: i + 1, of: parts.length, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
        return false;
      }
    }
    return true;
  }

  const typing = () => void rest("POST", `/channels/${config.channelId}/typing`).catch(() => undefined);

  // A card the owner may answer here: its text and one row of two buttons. The button ids name the card and the answer only; what
  // the answer does is decided by the server from its own stored card (src/server.ts channelDecide), never by anything in Discord.
  // Where to go for what cannot be done in the channel (a confirmation that is not answered here, an outcome to check): a link
  // straight to the conversation in the web app when the instance's address is known, otherwise the words alone.
  const webLink = o.webUrl ? `${o.webUrl.replace(/\/*$/, "")}/#assistant` : undefined;
  const web = webLink ?? "the web page";
  // A line from the server that sends the owner to the web page gets that link added.
  const linked = (text: string) => (webLink && /\bweb page\b/.test(text) && !text.includes(webLink) ? `${text} ${webLink}` : text);
  const BUTTON_ID = /^orbit:(confirm|cancel):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
  async function postCard(card: ChannelCard): Promise<void> {
    if (!o.decide || card.buttons.length !== 2) return;
    const components = [{ type: 1, components: card.buttons.map((b) => ({ type: 2, style: b.style === "primary" ? 1 : 2, label: b.label.slice(0, 80), custom_id: `orbit:${b.verb}:${card.id}` })) }];
    const res = await rest("POST", `/channels/${config.channelId}/messages`, { content: `🔒 ${card.text}`.slice(0, MAX_CONTENT), allowed_mentions: { parse: [] }, components }).catch((e) => e as Error);
    if (res instanceof Error || !res.ok) {
      log("card_post_failed", { card: card.id, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
      await post(`🔒 A confirmation is waiting, but it could not be shown here. Answer it on ${web}. Nothing has run yet.`);
    }
  }

  // A pressed button (INTERACTION_CREATE, a message component). Discord wants an answer within 3 seconds, so the first valid press
  // is answered at once with an update of the card's own message (UPDATE_MESSAGE): the buttons are disabled and the message says the
  // decision is in progress. The decision then runs in the channel's queue, behind any turn in progress, exactly once: the card is
  // marked in progress here before anything is queued, so a repeated or concurrent press is answered privately ("in progress" or
  // "already answered") and never reaches the server's decision code. When the decision is made, the message is rewritten with
  // what happened and loses its buttons. A failure to update Discord never runs the decision again: the result is posted as a new
  // message instead. Anyone but the owner, in any channel but this one, changes nothing.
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
  function pressed(d: any) {
    if (d?.type !== 3 || d?.data?.component_type !== 2 || d?.channel_id !== config.channelId) return;
    const pressId = String(d.id ?? "");
    if (pressId) {
      if (seenPresses.has(pressId)) return log("duplicate_press_ignored", { interaction: pressId.slice(0, 24) });
      seenPresses.add(pressId);
      if (seenPresses.size > 500) seenPresses.delete(seenPresses.keys().next().value!);
    }
    const m = BUTTON_ID.exec(typeof d.data.custom_id === "string" ? d.data.custom_id : "");
    const who = d.member?.user?.id ?? d.user?.id;
    // One attempt only: an answer later than Discord's 3 seconds is useless, and a failure is logged, never hidden.
    const answer = async (body: unknown): Promise<boolean> => {
      const res = await rest("POST", `/interactions/${d.id}/${d.token}/callback`, body, 3).catch((e) => e as Error);
      const ok = !(res instanceof Error) && res.ok;
      if (!ok) log("interaction_answer_failed", { type: (body as { type?: number }).type, status: res instanceof Error ? res.message.slice(0, 120) : res.status });
      return ok;
    };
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

  // The reply as posted in the channel: the answer, any error, and how many proposals wait on the web page.
  function formatResult(out: ChannelTurnResult): string {
    const lines: string[] = [];
    if (out.busy) lines.push(`A reply is already in progress. This message was not run; send it again when that reply is done.`);
    else {
      if (out.reply) lines.push(out.reply);
      if (out.error) lines.push(`${out.reply ? "\n\n" : ""}⚠️ ${out.error}`);
      if (!out.reply && !out.error) lines.push("(The turn finished without a reply.)");
      if (out.proposals) lines.push(`\n\n🔒 ${out.proposals === 1 ? "1 proposal is" : `${out.proposals} proposals are`} waiting for your confirmation on ${web}. Nothing has run yet.`);
      // Cards that can be answered here follow as their own messages (postCard); without a decide hook they wait on the web page too.
      if (out.cards?.length && !o.decide) lines.push(`\n\n🔒 ${out.cards.length === 1 ? "1 proposal is" : `${out.cards.length} proposals are`} waiting for your confirmation on ${web}. Nothing has run yet.`);
    }
    return lines.join("");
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
      await post(files.notes.length ? files.notes.join("\n") : "That message had no text, so there was nothing to answer.", message.id);
      return;
    }
    typing();
    const keepTyping = every(typing, 8000);
    let out: ChannelTurnResult;
    try {
      out = await turn(text, files.photos.length ? { photos: files.photos } : undefined);
    } catch (e) {
      out = { error: e instanceof Error ? e.message : "the turn failed" };
    } finally {
      stopEvery(keepTyping);
    }
    handled++;
    const lines = [formatResult(out)];
    if (files.notes.length) lines.push(`\n\n📎 ${files.notes.join(" ")}`);
    await post(lines.join(""), message.id);
    for (const card of out.cards ?? []) await postCard(card);
  }

  function dispatch(t: string, d: any) {
    if (t === "READY") {
      sessionId = d?.session_id;
      resumeUrl = d?.resume_gateway_url;
      botId = d?.user?.id;
      backoff = 1000;
      set("live", `Connected as ${d?.user?.username ?? "the bot"}; listening in channel ${config.channelId} for its owner only.`);
      log("ready", { bot: botId });
    } else if (t === "RESUMED") {
      backoff = 1000;
      set("live", `Connected (resumed); listening in channel ${config.channelId} for its owner only.`);
    } else if (t === "MESSAGE_CREATE") {
      if (d?.channel_id !== config.channelId || !d?.author || d.author.bot || d.author.id === botId) return;
      if (d.author.id !== config.ownerId) {
        log("ignored_non_owner", { author: String(d.author.id).slice(0, 20) });
        return;
      }
      if (d.type !== 0 && d.type !== 19) return; // default messages and replies only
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
    // A turn sent from another interface (the web page, the app), shown in the channel too: it is one conversation, so the channel
    // shows the owner's message, quoted under "You", and the reply, without saying where it was typed. Queued behind Discord turns so the channel keeps the conversation's order;
    // skipped while the bot is not connected.
    mirror(turn: { text: string; photos: number; reply?: string; error?: string; proposals: number; cards?: ChannelCard[] }) {
      if (state === "down") return;
      const said = turn.text.trim() ? turn.text.trim().split("\n").map((l) => `> ${l}`).join("\n") : "> (photos only)";
      const photos = turn.photos ? `\n> 📷 ${turn.photos === 1 ? "1 photo" : `${turn.photos} photos`}` : "";
      queue = queue
        .then(async () => {
          if (await post(`**You:**\n${said}${photos}`) && (await post(formatResult(turn)))) for (const card of turn.cards ?? []) await postCard(card);
        })
        .catch((e) => log("mirror_failed", { detail: e instanceof Error ? e.message.slice(0, 200) : "error" }));
    },
    // Tests: wait for queued turns and replies.
    idle: () => queue,
    handled: () => handled,
  };
}

// The port status for a Discord channel that is configured wrongly (partly set): down, with the reason, so /status and the watch say so.
export function discordOffStatus(reason: string): PortStatus {
  return { port: "discord", state: "down", impl: "discord-gateway", detail: reason, verifiedAt: new Date().toISOString() };
}

// Notifications (src/notify.ts) through the instance's own bot, posted in its channel, when no webhook is installed: the same
// message the webhook would send (at most 2,000 characters, never pinging anyone), with the persona's name and owner in place of
// ORBIT's in the platform's wording. Returns the Discord message id as the delivery receipt; any failure throws (recorded, retried
// at the next pump like a webhook failure).
export function discordBotSink(config: DiscordConfig, o: { fetch?: typeof fetch; rewrite?: (text: string) => string } = {}) {
  const http = o.fetch ?? fetch;
  return {
    name: "discord",
    send: async (text: string): Promise<string> => {
      const content = (o.rewrite ? o.rewrite(text) : text).slice(0, MAX_CONTENT);
      const res = await http(`${API}/channels/${config.channelId}/messages`, {
        method: "POST",
        headers: { authorization: `Bot ${config.token}`, "content-type": "application/json", "user-agent": "DiscordBot (https://github.com/DragonflyAI-sh/agent-platform, 1)" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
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
