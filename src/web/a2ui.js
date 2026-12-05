// A small A2UI v1.0 renderer for the page (docs/confirmations.md, "Cards"). It draws one `createSurface` message built by
// src/a2ui.ts: the basic-catalog components ORBIT's cards use (Card, Column, Row, List, Text, Divider, Button), with literal values
// only. No data model, no bindings, no function calls: a component or value it does not know is skipped, never evaluated.
//
// Text is Markdown in A2UI v1.0. Only what the cards use is understood ("### heading", "**bold**", backslash escapes), and
// everything is written with textContent, so nothing from a card can become markup.
//
// window.A2UI.render(message, onAction) returns an element, or null when the message is not a surface this renderer can draw.
// onAction receives an A2UI v1.0 `action` message ({version, action: {name, surfaceId, sourceComponentId, timestamp, context}}) and
// may return a promise; the pressed surface's buttons stay disabled until it settles.
(function () {
  "use strict";
  const VERSION = "1.0";
  const MAX_DEPTH = 12;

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

  function render(message, onAction) {
    const surface = message && message.version === VERSION && message.createSurface;
    if (!surface || typeof surface.surfaceId !== "string" || !Array.isArray(surface.components)) return null;
    const byId = new Map();
    for (const c of surface.components) if (c && typeof c.id === "string" && typeof c.component === "string") byId.set(c.id, c);
    if (!byId.has("root")) return null;
    const buttons = [];
    const seen = new Set();

    const kidsOf = (c, depth) => (Array.isArray(c.children) ? c.children : []).map((id) => build(id, depth + 1));
    function build(id, depth) {
      const c = byId.get(id);
      // A missing component, a cycle or absurd nesting draws nothing.
      if (!c || depth > MAX_DEPTH || seen.has(id)) return null;
      seen.add(id);
      switch (c.component) {
        case "Card": return mk("div", { className: "proposal a2ui-card" }, build(c.child, depth + 1));
        case "Column": return mk("div", { className: "a2ui-column" }, ...kidsOf(c, depth));
        case "Row": return mk("div", { className: "pactions a2ui-row" }, ...kidsOf(c, depth));
        case "List": {
          const rows = kidsOf(c, depth).filter(Boolean);
          // Details stay out of the way until asked for, as on the page's own cards.
          const d = mk("details", { className: "pdetails a2ui-list" }, mk("summary", { textContent: rows.length === 1 ? "Details" : `Details (${rows.length})` }), ...rows);
          // ORBIT's hint (not in the basic catalog): this list starts folded away even while the card waits.
          if (c.collapsed === true) d.dataset.collapsed = "true";
          return d;
        }
        case "Divider": return mk("hr", { className: "a2ui-divider" });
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
              await onAction?.({ version: VERSION, action: { name: event.name, surfaceId: surface.surfaceId, sourceComponentId: c.id, timestamp: new Date().toISOString(), context: event.context && typeof event.context === "object" ? { ...event.context } : {} } });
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
