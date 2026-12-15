// A small A2UI v1.0 renderer for the page (docs/confirmations.md, "Cards"). It draws one `createSurface` message built by
// src/a2ui.ts: the catalog's components (Card, Column, Row, List, Text, Divider, Button, TextField: src/a2ui-catalog.ts), with literal values
// only. No data model, no bindings, no function calls: a component or value it does not know is skipped, never evaluated.
//
// Text is Markdown in A2UI v1.0. Only what the catalog allows is understood ("### heading", "**bold**", backslash escapes and
// [label](https://…) links: src/a2ui-catalog.ts), and everything is written with textContent, so nothing from a surface can
// become markup. A link is always https, opens in a new tab, and its label is literal text.
//
// window.A2UI.render(message, onAction) returns an element, or null when the message is not a surface this renderer can draw.
// onAction receives an A2UI v1.0 `action` message ({version, action: {name, surfaceId, sourceComponentId, timestamp, context}}) and
// may return a promise; the pressed surface's buttons stay disabled until it settles.
(function () {
  "use strict";
  const VERSION = "1.0";
  const MAX_DEPTH = 12;
  const LINK = /^\[((?:\\.|[^\]\\])*)\]\((https:\/\/[^\s()<>"'`\\]+)\)/;

  const mk = (tag, props, ...kids) => {
    const e = Object.assign(document.createElement(tag), props || {});
    e.append(...kids.filter((k) => k !== null && k !== undefined));
    return e;
  };

  // "a \*literal\* **bold** b" -> text and <strong> nodes. Escapes are resolved; unmatched ** is kept as text.
  function inline(text) {
    const out = [];
    let buf = "";
    let bold = null;
    const flush = () => {
      if (!buf) return;
      (bold || out).push(document.createTextNode(buf));
      buf = "";
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) { buf += text[++i]; continue; }
      // [label](https://…): the only link form, and only https. The label is literal text; anything else stays as written.
      if (ch === "[") {
        const m = LINK.exec(text.slice(i));
        if (m) {
          flush();
          const link = mk("a", { href: m[2], target: "_blank", rel: "noopener noreferrer", textContent: m[1].replace(/\\(.)/g, "$1") });
          (bold || out).push(link);
          i += m[0].length - 1;
          continue;
        }
      }
      if (ch === "*" && text[i + 1] === "*") {
        if (bold) { flush(); out.push(mk("strong", null, ...bold)); bold = null; i++; continue; }
        if (text.indexOf("**", i + 2) !== -1) { flush(); bold = []; i++; continue; }
      }
      buf += ch;
    }
    flush();
    if (bold) out.push(document.createTextNode("**"), ...bold);
    return out;
  }

  // The parts of ORBIT's cards that the page's stylesheet already knows, by the component's id: the one-sentence summary, the
  // note that nothing has happened yet, the status of a settled card, the question, and a warning. Only a class name: an id the
  // renderer does not know gets none.
  const PART_CLASS = { summary: "psum", note: "pnote", status: "pstatus", ask: "pask", similar: "dup" };
  function textNode(c) {
    const raw = typeof c.text === "string" ? c.text : "";
    const heading = /^(#{1,5}) (.*)$/s.exec(raw);
    if (heading) return mk("div", { className: "ptitle a2ui-heading", role: "heading", ariaLevel: String(Math.min(6, heading[1].length + 1)) }, ...inline(heading[2]));
    const part = Object.prototype.hasOwnProperty.call(PART_CLASS, c.id) ? ` ${PART_CLASS[c.id]}` : /^warning_\d+$/.test(c.id) ? " dup" : "";
    return mk("div", { className: `${c.variant === "caption" ? "a2ui-text a2ui-caption" : "a2ui-text"}${part}` }, ...inline(raw));
  }

  function render(message, onAction, options) {
    const imageSrc = options && typeof options.imageSrc === "function" ? options.imageSrc : null;
    const surface = message && message.version === VERSION && message.createSurface;
    if (!surface || typeof surface.surfaceId !== "string" || !Array.isArray(surface.components)) return null;
    const byId = new Map();
    for (const c of surface.components) if (c && typeof c.id === "string" && typeof c.component === "string") byId.set(c.id, c);
    if (!byId.has("root")) return null;
    const buttons = [];
    let inRows = false;
    const fields = [];
    const seen = new Set();

    const kidsOf = (c, depth) => (Array.isArray(c.children) ? c.children : []).map((id) => build(id, depth + 1));
    function build(id, depth) {
      const c = byId.get(id);
      // A missing component, a cycle or absurd nesting draws nothing.
      if (!c || depth > MAX_DEPTH || seen.has(id)) return null;
      seen.add(id);
      switch (c.component) {
        // A confirmation card (its surface id is "card_…", src/a2ui.ts surfaceIdOf) keeps the page's proposal frame, which says
        // something is waiting for an answer. Anything else (a result, an opened message, a form) gets a plain frame.
        case "Card": return mk("div", { className: /^card_/.test(surface.surfaceId) ? "proposal a2ui-card" : "a2ui-card a2ui-plain" }, build(c.child, depth + 1));
        case "Column": {
          const col = mk("div", { className: "a2ui-column" }, ...kidsOf(c, depth));
          // In a row of a list, several rows carry the same link words ("Open in Gmail"). Each such link is named with its
          // row's own line, so a list of links read aloud says which row each one belongs to.
          const first = Array.isArray(c.children) ? byId.get(c.children[0]) : null;
          if (inRows && first && first.component === "Text" && first.variant !== "caption" && col.firstElementChild) {
            const line = col.firstElementChild.textContent || "";
            for (const a of col.querySelectorAll ? col.querySelectorAll("a") : []) if (line && !a.getAttribute("aria-label")) a.setAttribute("aria-label", `${line} — ${a.textContent}`);
          }
          return col;
        }
        case "Row": return mk("div", { className: "pactions a2ui-row" }, ...kidsOf(c, depth));
        case "List": {
          // A list of detail rows (a label and its value) is folded away as "Details"; any other list (a result's rows) is shown
          // as it is. The same rule the server's block list uses (src/a2ui-catalog.ts blocksOf).
          const isDetail = (id) => {
            const row = byId.get(id);
            const kids = row && row.component === "Column" && Array.isArray(row.children) ? row.children.map((k) => byId.get(k)) : [];
            return kids.length === 2 && kids[0] && kids[0].component === "Text" && kids[0].variant === "caption" && kids[1] && kids[1].component === "Text";
          };
          const ids = Array.isArray(c.children) ? c.children : [];
          if (!ids.length || !ids.every(isDetail)) {
            const outer = inRows;
            inRows = true;
            const rows = kidsOf(c, depth).filter(Boolean);
            inRows = outer;
            return mk("div", { className: "a2ui-rows", role: "list" }, ...rows);
          }
          const rows = kidsOf(c, depth).filter(Boolean);
          // Details stay out of the way until asked for, as on the page's own cards.
          const d = mk("details", { className: "pdetails a2ui-list" }, mk("summary", { textContent: rows.length === 1 ? "Details" : `Details (${rows.length})` }), ...rows);
          // ORBIT's hint (not in the basic catalog): this list starts folded away even while the card waits.
          if (c.collapsed === true) d.dataset.collapsed = "true";
          return d;
        }
        case "Divider": return mk("hr", { className: "a2ui-divider" });
        case "Image": {
          // One of the owner's photos, by reference. The host page says where a reference is fetched (a route that re-authorizes
          // it); without that, or for anything that is not a photo reference, only the description is shown.
          if (typeof c.ref !== "string" || !/^ph_[0-9a-f]{32}$/.test(c.ref)) return null;
          const alt = typeof c.description === "string" ? c.description : "";
          const src = imageSrc ? imageSrc(c.ref) : null;
          if (typeof src !== "string" || !src.startsWith("/")) return mk("div", { className: "a2ui-text a2ui-caption", textContent: alt || "Photo" });
          return mk("img", { className: "a2ui-image", src, alt, loading: "lazy" });
        }
        case "TextField": {
          // One value the owner types (src/a2ui-catalog.ts). The label is literal text; the value is only ever read as text.
          if (typeof c.name !== "string" || typeof c.label !== "string") return null;
          const max = Number.isInteger(c.maxLength) && c.maxLength > 0 ? c.maxLength : c.multiline === true ? 50000 : 500;
          const value = typeof c.value === "string" ? c.value : "";
          const box = c.multiline === true
            ? mk("textarea", { className: "a2ui-input", name: c.name, rows: 5, maxLength: max, value })
            : mk("input", { className: "a2ui-input", name: c.name, type: c.kind === "date" || c.kind === "time" ? c.kind : "text", maxLength: max, value });
          fields.push(box);
          return mk("label", { className: "a2ui-field" }, mk("span", { className: "a2ui-text a2ui-caption", textContent: c.label }), box);
        }
        case "Text": return textNode(c);
        case "Button": {
          const event = c.action && c.action.event;
          if (!event || typeof event.name !== "string") return null;
          const b = mk("button", { type: "button", className: c.variant === "primary" ? "a2ui-button primary" : "a2ui-button secondary cancel" }, build(c.child, depth + 1));
          b.addEventListener("click", async () => {
            if (b.disabled) return;
            for (const x of buttons) x.disabled = true;
            b.setAttribute("aria-busy", "true");
            try {
              await onAction?.({ version: VERSION, action: { name: event.name, surfaceId: surface.surfaceId, sourceComponentId: c.id, timestamp: new Date().toISOString(), context: { ...(event.context && typeof event.context === "object" ? event.context : {}), ...(fields.length ? { fields: Object.fromEntries(fields.map((f) => [f.name, String(f.value)])) } : {}) } } });
            } finally {
              b.removeAttribute("aria-busy");
              // Still on the page: the action did not replace the surface, so it can be tried again.
              if (b.isConnected) for (const x of buttons) x.disabled = false;
            }
          });
          buttons.push(b);
          return b;
        }
        default: return null;
      }
    }
    const root = build("root", 0);
    if (!root) return null;
    // A card that still asks a question shows exactly what it is asking about; a settled one keeps its details folded away.
    if (buttons.length) for (const d of root.querySelectorAll("details")) d.open = d.dataset.collapsed !== "true";
    root.dataset.a2uiSurface = surface.surfaceId;
    return root;
  }

  window.A2UI = { version: VERSION, render };
})();
