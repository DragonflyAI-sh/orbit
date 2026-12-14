import type { A2uiComponent, A2uiMessage } from "./a2ui.ts";

// The component catalog every surface of this platform must be able to draw (docs/a2ui.md). A structured thing shown to the owner
// (a confirmation card, a settled card, email or calendar results) is described once, on the server, as an A2UI v1.0 surface over
// this catalog, and each interface is a renderer of that same description: the web page, the mobile and desktop apps
// (src/web/a2ui.js) and a chat channel (src/discord-a2ui.ts).
//
// The catalog is deliberately small (a picture is only ever a reference to a stored photo). A surface that uses anything outside it is refused by `checkSurface` before it is stored or
// sent, so no renderer ever has to guess. Renderers do not walk the component graph themselves: `blocksOf` turns a surface into
// one ordered list of blocks, and every non-DOM renderer draws from that list, so they cannot disagree about order or content.
//
//   Card      child                    the surface's frame; the root
//   Column    children                 vertical group
//   Row       children                 horizontal group (the button row)
//   List      children, collapsed?     a list of rows; `collapsed` (a hint) folds it away where the renderer can
//   Text      text, variant?           Markdown: "### heading", "**bold**", backslash escapes and [label](https://…) links only;
//                                      variant "caption" is small supporting text
//   Divider                            a rule between parts
//   Button    child (a Text), variant?, action {event {name, context}}
//   Image     ref, description         one of the owner's stored photos, named by its photo reference ("ph_…", src/photo-ref.ts),
//                                      never by an address or bytes. A renderer gets the picture its own way, through a path
//                                      that re-authorizes the reference every time; one that cannot shows the description.
//   TextField name, label, value?, kind?, multiline?, maxLength?
//                                      one value the owner types: kind "text" (default), "date" (YYYY-MM-DD) or "time" (HH:MM).
//                                      When a button of the surface is pressed, the renderer adds every field's current value to
//                                      the raised action as context.fields[name]. A field carries no authority: the server
//                                      checks what it receives like any other input.
//
// Inside a List, a Column of exactly two Texts whose first is a caption is a detail row: a label and its value.
export const CATALOG: Readonly<Record<string, readonly string[]>> = {
  Card: ["child"],
  Column: ["children"],
  Row: ["children", "justify"],
  List: ["children", "direction", "collapsed"],
  Text: ["text", "variant"],
  Divider: [],
  Button: ["child", "variant", "action"],
  Image: ["ref", "description"],
  TextField: ["name", "label", "value", "kind", "multiline", "maxLength"],
};
export const SURFACE_MAX_COMPONENTS = 400;
const MAX_DEPTH = 12;
const ID = /^[A-Za-z0-9_]{1,80}$/;
const HTTPS = /^https:\/\/[^\s<>"'`\\]+$/;

// `row`: the line of the list row the button sits in (a message's subject), for an interface that offers a row's buttons as a menu.
export type SurfaceButton = { id: string; label: string; variant: "primary" | "secondary"; event: { name: string; context: Record<string, unknown> }; row?: string };
export type Block =
  | { t: "heading"; id: string; text: string }
  | { t: "text"; id: string; text: string; inList: boolean }
  | { t: "caption"; id: string; text: string; inList: boolean }
  // `folded`: the row belongs to a List the surface asks to keep folded away (a job card's whole brief).
  | { t: "detail"; id: string; label: string; value: string; folded: boolean }
  | { t: "divider"; id: string }
  | { t: "image"; id: string; ref: string; description: string }
  // A value the owner types. Only an interface that can take typing draws it; the others leave it out.
  | { t: "field"; id: string; name: string; label: string; value: string; kind: "text" | "date" | "time"; multiline: boolean };
export type SurfaceBlocks = { surfaceId: string; blocks: Block[]; buttons: SurfaceButton[] };

const kidsOf = (c: A2uiComponent): unknown[] => (Array.isArray(c.children) ? c.children : []);

// What is wrong with a surface, in words; empty when it is one every renderer can draw. Checked where surfaces are built (tests) and
// before a channel draws one: a surface with problems is never half-drawn.
export function checkSurface(msg: unknown): string[] {
  const s = (msg as A2uiMessage | null)?.createSurface;
  if (!s || (msg as A2uiMessage).version !== "1.0" || typeof s.surfaceId !== "string" || !Array.isArray(s.components)) return ["not an A2UI v1.0 createSurface message"];
  const problems: string[] = [];
  if (s.components.length > SURFACE_MAX_COMPONENTS) problems.push(`more than ${SURFACE_MAX_COMPONENTS} components`);
  const byId = new Map<string, A2uiComponent>();
  for (const c of s.components) {
    if (!c || typeof c.id !== "string" || !ID.test(c.id)) problems.push("a component without a valid id");
    else if (byId.has(c.id)) problems.push(`two components are called ${c.id}`);
    else byId.set(c.id, c);
  }
  if (byId.get("root")?.component !== "Card") problems.push("the root must be a Card");
  const names = [...byId.values()].filter((c) => c.component === "TextField").map((c) => String(c.name));
  if (new Set(names).size !== names.length) problems.push("two fields have the same name");
  for (const c of byId.values()) {
    const props = CATALOG[c.component];
    if (!props) {
      problems.push(`${c.id}: ${String(c.component).slice(0, 40)} is not in the catalog`);
      continue;
    }
    for (const k of Object.keys(c)) if (k !== "id" && k !== "component" && !props.includes(k)) problems.push(`${c.id}: ${c.component} has no property ${k.slice(0, 40)}`);
    for (const ref of [...(c.component === "Card" || c.component === "Button" ? [c.child] : []), ...(props.includes("children") ? kidsOf(c) : [])]) {
      if (typeof ref !== "string" || !byId.has(ref)) problems.push(`${c.id}: refers to a component that does not exist`);
    }
    if (c.component === "Text" && typeof c.text !== "string") problems.push(`${c.id}: Text needs text`);
    if (c.component === "Image" && !(typeof c.ref === "string" && /^ph_[0-9a-f]{32}$/.test(c.ref))) problems.push(`${c.id}: an Image names a photo reference`);
    if (c.component === "TextField") {
      if (typeof c.name !== "string" || !/^[a-zA-Z][A-Za-z0-9]{0,30}$/.test(c.name)) problems.push(`${c.id}: a TextField needs a plain name`);
      if (typeof c.label !== "string" || !c.label) problems.push(`${c.id}: a TextField needs a label`);
      if (c.kind !== undefined && c.kind !== "text" && c.kind !== "date" && c.kind !== "time") problems.push(`${c.id}: a TextField is text, date or time`);
      if (c.value !== undefined && typeof c.value !== "string") problems.push(`${c.id}: a TextField's value is text`);
    }
    if (c.component === "Button") {
      const event = (c.action as { event?: { name?: unknown } } | undefined)?.event;
      if (!event || typeof event.name !== "string" || !event.name) problems.push(`${c.id}: a Button needs an action event`);
      if (byId.get(String(c.child))?.component !== "Text") problems.push(`${c.id}: a Button's child is its Text label`);
    }
  }
  return problems;
}

// The surface as one ordered list of blocks plus its buttons, in the surface's own order. A missing component, a cycle or absurd
// nesting contributes nothing (the same rule as the page's renderer). Buttons are collected, never turned into text.
export function blocksOf(msg: A2uiMessage): SurfaceBlocks {
  const byId = new Map(msg.createSurface.components.map((x) => [x.id, x]));
  const blocks: Block[] = [];
  const buttons: SurfaceButton[] = [];
  const seen = new Set<string>();
  let rowLine: string | undefined;
  const textOf = (id: unknown): string => {
    const t = typeof id === "string" ? byId.get(id) : undefined;
    return t?.component === "Text" && typeof t.text === "string" ? t.text : "";
  };
  const walk = (id: unknown, depth: number, list: { folded: boolean } | undefined): void => {
    const x: A2uiComponent | undefined = typeof id === "string" ? byId.get(id) : undefined;
    if (!x || depth > MAX_DEPTH || seen.has(x.id)) return;
    seen.add(x.id);
    switch (x.component) {
      case "Card":
        return walk(x.child, depth + 1, list);
      case "List":
        return void kidsOf(x).forEach((k) => walk(k, depth + 1, { folded: x.collapsed === true }));
      case "Column":
      case "Row": {
        const kids = kidsOf(x);
        const [a, b] = kids.map((k) => (typeof k === "string" ? byId.get(k) : undefined));
        if (list && kids.length === 2 && a?.component === "Text" && a.variant === "caption" && b?.component === "Text") {
          seen.add(a.id).add(b.id);
          blocks.push({ t: "detail", id: x.id, label: textOf(a.id), value: textOf(b.id), folded: list.folded });
          return;
        }
        // A row of a list: its first plain Text is the row's line, which its buttons are said to belong to.
        const outer = rowLine;
        if (list && x.component === "Column") rowLine = a?.component === "Text" && a.variant !== "caption" ? textOf(a.id) : undefined;
        kids.forEach((k) => walk(k, depth + 1, list));
        rowLine = outer;
        return;
      }
      case "Text": {
        const t = textOf(x.id);
        if (!t) return;
        const heading = /^#{1,5} /.test(t);
        if (heading) blocks.push({ t: "heading", id: x.id, text: t.replace(/^#{1,5} /, "") });
        else blocks.push({ t: x.variant === "caption" ? "caption" : "text", id: x.id, text: t, inList: Boolean(list) });
        return;
      }
      case "Divider":
        blocks.push({ t: "divider", id: x.id });
        return;
      case "Image":
        if (typeof x.ref === "string" && /^ph_[0-9a-f]{32}$/.test(x.ref)) blocks.push({ t: "image", id: x.id, ref: x.ref, description: typeof x.description === "string" ? x.description : "" });
        return;
      case "TextField":
        if (typeof x.name === "string" && typeof x.label === "string") {
          blocks.push({ t: "field", id: x.id, name: x.name, label: x.label, value: typeof x.value === "string" ? x.value : "", kind: x.kind === "date" || x.kind === "time" ? x.kind : "text", multiline: x.multiline === true });
        }
        return;
      case "Button": {
        const event = (x.action as { event?: { name?: unknown; context?: unknown } } | undefined)?.event;
        const label = textOf(x.child);
        if (typeof x.child === "string") seen.add(x.child);
        if (event && typeof event.name === "string" && event.name && label) {
          buttons.push({ id: x.id, label, variant: x.variant === "primary" ? "primary" : "secondary", event: { name: event.name, context: event.context && typeof event.context === "object" ? (event.context as Record<string, unknown>) : {} }, ...(rowLine ? { row: rowLine } : {}) });
        }
        return;
      }
    }
  };
  walk("root", 0, undefined);
  return { surfaceId: msg.createSurface.surfaceId, blocks, buttons };
}

// The words of a block, for the blocks that are words (a heading, text, small text); undefined for the others.
export const wordsOf = (b: Block): string | undefined => (b.t === "heading" || b.t === "text" || b.t === "caption" ? b.text : undefined);

// A Markdown link for a Text: the label is literal, the address must be https and is kept from closing the link early.
export const mdLink = (label: string, url: string): string => (HTTPS.test(url) ? `[${label.replace(/([\\\[\]])/g, "\\$1")}](${url.replace(/\)/g, "%29").replace(/\(/g, "%28")})` : label);
