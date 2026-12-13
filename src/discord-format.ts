// How a reply is written for Discord (docs/discord.md, "Replies"). Discord renders Markdown, but not all of it: there are no
// tables and only three heading levels, and a message holds at most 2,000 characters. So a reply is adapted, never cut:
// - a Markdown table becomes an aligned code block (Discord would show the pipes and dashes raw);
// - a heading deeper than ### becomes a bold line (Discord would show the #### raw);
// - a long reply is split into ordered messages, and a code block that crosses a split is closed in one message and reopened, with
//   its language, in the next, so every message renders by itself.
// Text inside code blocks is never changed.

const FENCE = /^\s{0,3}(```+|~~~+)\s*([A-Za-z0-9_+.#-]*)\s*$/;
const isRow = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const isDivider = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-") && line.includes("|");
const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|").replace(/\*\*|__|`/g, ""));

function table(rows: string[][]): string[] {
  const cols = Math.max(...rows.map((r) => r.length));
  const width = Array.from({ length: cols }, (_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (c ?? "").padEnd(width[i]!)).join("  ").trimEnd();
  const [head, ...body] = rows;
  return ["```", line(head!), width.map((w) => "-".repeat(w)).join("  "), ...body.map(line), "```"];
}

export function discordMarkdown(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const f = FENCE.exec(line);
    if (f) {
      if (!fence) fence = f[1]![0]!;
      else if (f[1]![0] === fence && !f[2]) fence = undefined;
      out.push(line);
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    if (isRow(line) && i + 1 < lines.length && isDivider(lines[i + 1]!)) {
      const rows = [cells(line)];
      let j = i + 2;
      while (j < lines.length && isRow(lines[j]!)) rows.push(cells(lines[j++]!));
      out.push(...table(rows));
      i = j - 1;
      continue;
    }
    const deep = /^(\s{0,3})#{4,6}\s+(.+?)\s*#*\s*$/.exec(line);
    out.push(deep ? `${deep[1]}**${deep[2]!.replace(/\*\*/g, "")}**` : line);
  }
  return out.join("\n");
}

// Splits text into messages of at most `limit` characters, at a paragraph or line break where one is near. A code block open at a
// split is closed at the end of that message and reopened (same language) at the start of the next. Nothing is dropped: without
// the added fence lines, the parts joined are the text.
export function splitDiscord(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  let reopen = ""; // the fence line to put back at the start of the next part
  const ROOM = 24; // kept free for a closing fence and a reopened one
  while (reopen.length + rest.length > limit) {
    const room = limit - reopen.length - ROOM;
    const window = rest.slice(0, room);
    let cut = window.lastIndexOf("\n\n");
    if (cut >= room / 2) cut += 2;
    else {
      cut = window.lastIndexOf("\n");
      cut = cut >= room / 2 ? cut + 1 : room;
    }
    const c = rest.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut--;
    const body = reopen + rest.slice(0, cut);
    const open = openFence(body);
    parts.push(open ? `${body}${body.endsWith("\n") ? "" : "\n"}${open.mark}` : body);
    reopen = open ? `${open.mark}${open.lang}\n` : "";
    rest = rest.slice(cut);
  }
  parts.push(reopen + rest);
  return parts;
}

// The code fence still open at the end of `text`, if any.
function openFence(text: string): { mark: string; lang: string } | undefined {
  let open: { mark: string; lang: string } | undefined;
  for (const line of text.split("\n")) {
    const f = FENCE.exec(line);
    if (!f) continue;
    if (!open) open = { mark: f[1]!.slice(0, 3), lang: f[2]!.slice(0, 12) };
    else if (f[1]![0] === open.mark[0] && !f[2]) open = undefined;
  }
  return open;
}
