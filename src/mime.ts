// Reading and writing email messages for the email integration (src/email.ts). Reading: headers (with RFC 2047 encoded words
// and folded lines), multipart bodies, quoted-printable and base64, UTF-8 / Latin-1 / Windows-1252 / ASCII; the readable text is
// the first text/plain part, else the first text/html part with tags removed. Attachments are listed by name, size and type,
// never decoded. Writing: a plain-text draft (UTF-8, base64), with threading headers when it answers a message.
import { randomBytes } from "node:crypto";

export type Headers = Map<string, string[]>;

export function parseHeaders(raw: string): Headers {
  const h: Headers = new Map();
  const unfolded = raw.replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, " ");
  for (const line of unfolded.split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    h.set(k, [...(h.get(k) ?? []), v]);
  }
  return h;
}
export const header = (h: Headers, k: string) => h.get(k.toLowerCase())?.[0];

function decodeBytes(bytes: Buffer, charset = "utf-8"): string {
  const cs = charset.toLowerCase().replace(/^"|"$/g, "");
  const label = cs === "us-ascii" || cs === "ascii" ? "utf-8" : cs;
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return bytes.toString("latin1");
  }
}

function qp(s: string): Buffer {
  const out: number[] = [];
  const t = s.replace(/=\r?\n/g, "");
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      out.push(parseInt(t.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(...Buffer.from(c, "latin1"));
  }
  return Buffer.from(out);
}

// "=?UTF-8?B?...?=" and "=?ISO-8859-1?Q?...?=" in header values; whitespace between adjacent encoded words is dropped.
export function decodeWords(v: string): string {
  return v
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs: string, enc: string, text: string) => {
      const bytes = enc.toUpperCase() === "B" ? Buffer.from(text, "base64") : qp(text.replace(/_/g, " "));
      return decodeBytes(bytes, cs.split("*")[0]);
    });
}

const param = (v: string | undefined, name: string) => {
  const m = v?.match(new RegExp(`(?:^|;)\\s*${name}\\*?=\\s*("([^"]*)"|[^;\\s]+)`, "i"));
  return m ? (m[2] ?? m[1]!).replace(/^"|"$/g, "") : undefined;
};

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type Attachment = { name: string; type: string; bytes: number };
export type Parsed = { headers: Headers; text: string; attachments: Attachment[]; truncated: boolean };

// Splits a raw message (or part) into its header block and body.
function split(raw: Buffer): { head: string; body: Buffer } {
  let i = raw.indexOf("\r\n\r\n");
  let skip = 4;
  if (i < 0) {
    i = raw.indexOf("\n\n");
    skip = 2;
  }
  if (i < 0) return { head: raw.toString("latin1"), body: Buffer.alloc(0) };
  return { head: raw.subarray(0, i).toString("latin1"), body: raw.subarray(i + skip) };
}

function decodeBody(body: Buffer, h: Headers): Buffer {
  const enc = (header(h, "content-transfer-encoding") ?? "").toLowerCase();
  if (enc === "base64") return Buffer.from(body.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (enc === "quoted-printable") return qp(body.toString("latin1"));
  return body;
}

// Parses a message. `truncated` says the fetch stopped early (so the end of the text or later parts may be missing).
export function parseMessage(raw: Buffer, truncated = false): Parsed {
  const attachments: Attachment[] = [];
  let plain: string | undefined;
  let html: string | undefined;
  const walk = (part: Buffer, depth: number) => {
    if (depth > 8) return;
    const { head, body } = split(part);
    const h = parseHeaders(head);
    const ct = header(h, "content-type") ?? "text/plain";
    const type = ct.split(";")[0]!.trim().toLowerCase();
    const disp = (header(h, "content-disposition") ?? "").toLowerCase();
    const filename = param(header(h, "content-disposition"), "filename") ?? param(ct, "name");
    if (type.startsWith("multipart/")) {
      const b = param(ct, "boundary");
      if (!b) return;
      const marker = Buffer.from(`--${b}`);
      let at = body.indexOf(marker);
      while (at >= 0) {
        const start = at + marker.length;
        if (body.subarray(start, start + 2).toString() === "--") break;
        const next = body.indexOf(marker, start);
        const chunk = body.subarray(start, next < 0 ? body.length : next).toString("latin1").replace(/^\r?\n/, "").replace(/\r?\n$/, "");
        walk(Buffer.from(chunk, "latin1"), depth + 1);
        at = next;
      }
      return;
    }
    if (disp.startsWith("attachment") || (filename && !type.startsWith("text/"))) {
      attachments.push({ name: decodeWords(filename ?? "(unnamed)").slice(0, 120), type, bytes: decodeBody(body, h).length });
      return;
    }
    if (type === "message/rfc822") {
      walk(body, depth + 1);
      return;
    }
    const charset = param(ct, "charset");
    if (type === "text/plain" && plain === undefined) plain = decodeBytes(decodeBody(body, h), charset);
    else if (type === "text/html" && html === undefined) html = decodeBytes(decodeBody(body, h), charset);
  };
  const { head } = split(raw);
  walk(raw, 0);
  const text = (plain ?? (html !== undefined ? htmlToText(html) : "")).replace(/\r\n/g, "\n").trim();
  return { headers: parseHeaders(head), text, attachments, truncated };
}

// An address header as written ("Jackie <j@example.com>, b@example.com"), decoded.
export const addresses = (v: string | undefined) => (v ? decodeWords(v) : "");

const ADDR = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
// Checks recipients: a comma-separated list of "Name <a@b.c>" or "a@b.c". Returns the header value, encoded as needed.
export function checkRecipients(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new Error("Needs at least one recipient (to).");
  const parts = v.split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length > 20) throw new Error("At most 20 recipients.");
  return parts
    .map((p) => {
      const m = p.match(/^(.*?)\s*<([^<>]+)>$/);
      const addr = (m ? m[2]! : p).trim();
      if (!ADDR.test(addr)) throw new Error(`"${p.slice(0, 80)}" is not an email address.`);
      const name = m?.[1]?.replace(/^"|"$/g, "").trim();
      if (!name) return addr;
      return `${/^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "")}"` : encodeWord(name)} <${addr}>`;
    })
    .join(", ");
}

const encodeWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

// The References header (RFC 5322 3.6.4) for a reply: the parent's References plus its Message-ID. Only message-id tokens are kept,
// each once (its latest position wins, so the parent stays last). A long thread keeps the first id and the most recent ones, and the
// line is folded between ids at about 78 characters, so no header line ever nears SMTP's 998-character limit (a long thread must not
// make a legitimate reply unsendable). Folding is only whitespace: the ids, their order and the threading are unchanged.
export const MAX_REFERENCES = 20;
export function referencesHeader(refs: string): string | undefined {
  const tokens = refs.split(/\s+/).filter((r) => /^<[^<>\s]{1,998}>$/.test(r));
  const ids: string[] = [];
  for (let i = tokens.length - 1; i >= 0; i--) if (!ids.includes(tokens[i]!)) ids.unshift(tokens[i]!);
  if (!ids.length) return undefined;
  const kept = ids.length > MAX_REFERENCES ? [ids[0]!, ...ids.slice(-(MAX_REFERENCES - 1))] : ids;
  const lines: string[] = [];
  let cur = "References:";
  for (const id of kept) {
    if (cur.length + 1 + id.length > 78 && cur !== "References:") (lines.push(cur), (cur = ""));
    cur += ` ${id}`;
  }
  lines.push(cur);
  return lines.join("\r\n");
}

// A plain-text draft. `reply` threads it under a message (In-Reply-To and References).
export function composeDraft(o: { from: string; to: string; cc?: string; subject: string; body: string; reply?: { messageId?: string; references?: string }; date?: Date }): { raw: Buffer; messageId: string } {
  const domain = o.from.split("@")[1]?.replace(/[^A-Za-z0-9.-]/g, "") || "localhost";
  const messageId = `<${randomBytes(12).toString("hex")}@${domain}>`;
  const refs = referencesHeader([o.reply?.references, o.reply?.messageId].filter(Boolean).join(" "));
  const subject = o.subject.replace(/[\r\n]+/g, " ").slice(0, 300);
  const lines = [
    `From: ${o.from}`,
    `To: ${o.to}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
    `Subject: ${encodeWord(subject)}`,
    `Date: ${(o.date ?? new Date()).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    ...(o.reply?.messageId ? [`In-Reply-To: ${o.reply.messageId}`] : []),
    ...(refs ? [refs] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...(Buffer.from(o.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").match(/.{1,76}/g) ?? [""]),
    "",
  ];
  return { raw: Buffer.from(lines.join("\r\n"), "utf8"), messageId };
}
