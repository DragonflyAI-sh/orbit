import type { A2uiMessage } from "./a2ui.ts";
import { blocksOf, checkSurface, type Block } from "./a2ui-catalog.ts";

// The chat-channel renderer of A2UI surfaces (docs/a2ui.md): the same surfaces the page draws, written as Discord Markdown. It
// draws from the shared block list (src/a2ui-catalog.ts blocksOf), so it shows what the page shows, in the same order.
//   heading  -> a bold line (Discord headings are large)       caption -> small text ("-# ")
//   text     -> as it is (already Markdown, values escaped)     detail  -> a quoted "**Label:** value", every line quoted
//   divider -> nothing (a channel message has no rule)       field   -> nothing (a channel message cannot take typing)
// Buttons are never text: src/channel-cards.ts turns a waiting card's two buttons into Discord buttons, under its own rules.

const line = (b: Block): string | undefined => {
  switch (b.t) {
    case "heading":
      return `**${b.text}**`;
    case "caption":
      return `-# ${b.text.replace(/\n/g, "\n-# ")}`;
    case "text":
      return b.text;
    case "detail":
      return `> **${b.label}:** ${b.value.replace(/\n/g, "\n> ")}`;
    default:
      return undefined;
  }
};

// A card as the channel has always shown it: every block, details included (the owner confirms what he can read in full).
export const cardText = (blocks: readonly Block[]): string => blocks.map(line).filter((l): l is string => l !== undefined).join("\n");

// The pictures of a surface, in order: photo references and their descriptions. A channel uploads them itself (src/discord.ts),
// through the server's re-authorizing photo read, and only when the instance allows photos in the channel.
export const imagesOf = (surface: A2uiMessage): { ref: string; description: string }[] =>
  checkSurface(surface).length ? [] : blocksOf(surface).blocks.flatMap((b) => (b.t === "image" ? [{ ref: b.ref, description: b.description }] : []));

export const SURFACE_TEXT_MAX = 1900;
// A surface that only informs (a settled card, email or calendar results), as one channel message. Detail rows are left out, as the
// page keeps them folded away on anything that is not waiting for an answer. A surface longer than one message is cut at a block
// boundary and says so: nothing is cut in the middle, and the rest is on the page. Undefined for a surface outside the catalog.
export function surfaceText(surface: A2uiMessage, max = SURFACE_TEXT_MAX): string | undefined {
  if (checkSurface(surface).length) return undefined;
  const more = "-# More in the web app.";
  const lines = blocksOf(surface).blocks.filter((b) => b.t !== "detail").map(line).filter((l): l is string => l !== undefined);
  const out: string[] = [];
  let size = 0;
  for (const [i, l] of lines.entries()) {
    const last = i === lines.length - 1;
    if (size + l.length + 1 > max - (last ? 0 : more.length + 1)) {
      out.push(more);
      break;
    }
    out.push(l);
    size += l.length + 1;
  }
  return out.join("\n") || undefined;
}
