// How a reply is written for Discord (docs/discord.md, "Replies"). Discord renders most Markdown (bold, italics, headings to three
// levels, lists, quotes, code blocks, links, small text) but not all of it, and a message holds at most 2,000 characters. So a
// reply is adapted, never cut:
// - a table becomes a list a phone can read: one row per line, the first cell bold, the other cells after it with their column
//   names. Bold and links inside cells keep working. Only a wide table (five or more columns) stays a table, as an aligned code
//   block, because a list would lose the comparison across columns;
// - a heading deeper than ### becomes a bold line (Discord would show the #### raw);
// - a horizontal rule becomes an empty line, an image becomes a link to it, a task list item gets a box, and <br> a line break;
// - a long reply is split into ordered messages, and a code block that crosses a split is closed in one message and reopened, with
//   its language, in the next, so every message renders by itself.
// Text inside code blocks is never changed.

const FENCE = /^\s{0,3}(```+|~~~+)\s*([A-Za-z0-9_+.#-]*)\s*$/;
const isRow = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const isDivider = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-") && line.includes("|");
// A row's cells as written (inline Markdown kept), and as plain words (for an aligned code block).
const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|").replace(/<br\s*\/?>/gi, " "));
const bare = (cell: string) => cell.replace(/\*\*|__|`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
const WIDE_TABLE = 5;

function grid(rows: string[][]): string[] {
  const plain = rows.map((r) => r.map(bare));
  const cols = Math.max(...plain.map((r) => r.length));
  const width = Array.from({ length: cols }, (_, i) => Math.max(...plain.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (c ?? "").padEnd(width[i]!)).join("  ").trimEnd();
  const [head, ...body] = plain;
  return ["```", line(head!), width.map((w) => "-".repeat(w)).join("  "), ...body.map(line), "```"];
}

// A table of up to four columns as lines. Two columns read as "**key** — value"; with more, each further cell carries its column's
// name ("**alpha** · Count: 2 · Owner: Sam"), so no header row is needed and nothing depends on alignment. Empty cells are left out.
function rowsAsList(rows: string[][]): string[] {
  const [head, ...body] = rows;
  const strong = (c: string) => (/^\*\*.*\*\*$/.test(c) || !c ? c : `**${c}**`);
  if (!body.length) return [head!.filter(Boolean).map(strong).join(" · ")];
  const list = body.map((r) => {
    const first = strong(r[0] ?? "");
    const rest = r.slice(1).map((c, i) => (c ? (head!.length === 2 ? c : `${bare(head![i + 1] ?? "") ? `${bare(head![i + 1]!)}: ` : ""}${c}`) : "")).filter(Boolean);
    if (!rest.length) return `- ${first}`;
    return head!.length === 2 ? `- ${first} — ${rest[0]}` : `- ${[first, ...rest].filter(Boolean).join(" · ")}`;
  });
  // Two columns have no room for names on each line, so the column names go once, small, above the rows.
  const names = head!.map(bare);
  return head!.length === 2 && names.every(Boolean) ? [`-# ${names.join(" — ")}`, ...list] : list;
}

// Inline things Discord shows raw, outside code: an image is a link to it, a task box is a box, <br> is a line break.
const inline = (line: string) =>
  line
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_m, alt: string, url: string) => `[${alt || "image"}](${url})`)
    .replace(/^(\s*[-*+] )\[ \] /, "$1☐ ")
    .replace(/^(\s*[-*+] )\[[xX]\] /, "$1☑ ")
    .replace(/<br\s*\/?>/gi, "\n");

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
      out.push(...(Math.max(...rows.map((r) => r.length)) >= WIDE_TABLE ? grid(rows) : rowsAsList(rows)));
      i = j - 1;
      continue;
    }
    // A rule between sections: Discord has none, so the gap is an empty line (never a row of dashes).
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      if (out.length && out.at(-1) !== "") out.push("");
      // One empty line in all: the one usually written after the rule is not added to it.
      if (lines[i + 1]?.trim() === "") i++;
      continue;
    }
    const deep = /^(\s{0,3})#{4,6}\s+(.+?)\s*#*\s*$/.exec(line);
    out.push(deep ? `${deep[1]}**${deep[2]!.replace(/\*\*/g, "")}**` : inline(line));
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
