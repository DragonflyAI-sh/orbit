import type { Card } from "./threads.ts";

// A2UI surfaces for proposal cards (docs/confirmations.md, "Cards"). A card is described once, here, as A2UI v1.0 messages over the
// basic catalog (https://github.com/a2ui-project/a2ui, specification/v1_0), and any A2UI renderer can draw it: ORBIT's own page
// (src/web/a2ui.js) or another client. The description is built from the stored card only (already masked by the thread service),
// never from model text, and it carries no authority: pressing a button sends an A2UI `action` that the page turns into the same
// owner-checked POST /chat/proposals/:id/confirm or /cancel as before, with the digest that binds it to the exact action.
//
// Wire format, v1.0: every message has "version": "1.0"; createSurface may carry its components and data model inline; components are
// flat objects ({id, component, ...props}); one has id "root"; ids are identifiers (letters, digits, underscore); a button's action
// is {event: {name, context}}; headings are Markdown inside Text.

export const A2UI_VERSION = "1.0";
export const A2UI_BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
// The two events a card's buttons raise. The page maps them to the proposal routes; nothing else is accepted from a card surface.
export const A2UI_CONFIRM = "proposal_confirm";
export const A2UI_CANCEL = "proposal_cancel";

export type A2uiComponent = { id: string; component: string; [prop: string]: unknown };
export type A2uiMessage = { version: typeof A2UI_VERSION; createSurface: { surfaceId: string; catalogId: string; components: A2uiComponent[] } };
// What a renderer sends back when a button is pressed (A2UI v1.0 `action`).
export type A2uiAction = { version: string; action: { name: string; surfaceId: string; sourceComponentId: string; timestamp: string; context: Record<string, unknown> } };

export const surfaceIdOf = (cardId: string) => `card_${cardId.replace(/[^0-9a-zA-Z]/g, "_")}`;

type Live = { found: boolean; state?: string; health?: string } | undefined;
type Words = { title: string; ask: string; yes: string; no: string; done: string };

// Plain words for each kind: what it is, the question, the two buttons, and how it reads once it has happened.
function wordsOf(c: Card): Words {
  const n = (c.display && typeof c.display === "object" ? Object.keys(c.display).length : 0) || 0;
  switch (c.kind) {
    case "job_launch":
      return c.lane === "research"
        ? { title: "Start a research job", ask: "Start this research?", yes: "Start research", no: "Not now", done: "Research started" }
        : { title: "Start a job", ask: "Start this job?", yes: "Start job", no: "Not now", done: "Job started" };
    case "job_steer":
      return { title: "Send a note to a running job", ask: "Send this to the job?", yes: "Send note", no: "Don't send", done: "Note sent to the job" };
    case "vault_edit":
      return { title: "Change a protected note", ask: "Make this change to your vault?", yes: "Save change", no: "Leave it", done: "Saved to your vault" };
    case "email_send":
      return { title: c.action === "reply" ? "Send a reply" : "Send an email", ask: "Send this exactly as shown?", yes: "Send email", no: "Don't send", done: "Email sent" };
    case "email_labels":
      return { title: c.action === "remove" ? "Remove Gmail labels" : "Add Gmail labels", ask: "Change these labels?", yes: "Change labels", no: "Leave them", done: "Labels changed" };
    case "email_mark_read":
      return { title: "Mark email as read", ask: "Mark these as read?", yes: "Mark as read", no: "Leave unread", done: "Marked as read" };
    case "ops_admin":
      return { title: "Server change", ask: "Go ahead with this on the server?", yes: "Go ahead", no: "Cancel", done: "Sent to the server" };
    case "ops_sys":
      return { title: "Host change", ask: "This affects the whole host. Go ahead?", yes: "Go ahead", no: "Cancel", done: "Sent to the host" };
    case "workspace_op":
      return { title: c.action === "exec" ? "Run a command" : c.action?.startsWith("ws_") ? "Workspace setup" : "Change a file", ask: "Go ahead?", yes: "Go ahead", no: "Cancel", done: "Done" };
    default:
      return { title: "Action", ask: n ? "Go ahead?" : "Go ahead?", yes: "Go ahead", no: "Cancel", done: "Done" };
  }
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
// Text props are Markdown in v1.0: values that come from records are shown literally, never as markup.
const plain = (s: string) => s.replace(/([\\`*_{}\[\]<>#|~])/g, "\\$1");
const label = (k: string) => {
  const s = k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : k;
};

// One line saying what the action is, in the owner's terms.
function summaryOf(c: Card): string {
  if (c.kind === "job_launch") return `On ${c.routine ?? "a runner"}: ${clip((c.brief ?? "").replace(/\s+/g, " ").trim(), 220)}`;
  if (c.kind === "job_steer") return `To job ${c.job ?? "?"}: ${clip((c.text ?? "").replace(/\s+/g, " ").trim(), 220)}`;
  return clip(c.summary ?? "", 300);
}

function statusOf(c: Card, w: Words, live: Live): string | undefined {
  if (c.state === "open") return undefined;
  if (c.state === "cancelled") return "Cancelled. Nothing was done.";
  if (c.state === "expired") return "This expired before it was answered. Nothing was done; ask again if you still want it.";
  if (c.state === "refused") return `Not done${c.outcome?.error ? `: ${clip(c.outcome.error, 240)}` : "."}`;
  const how = c.decidedBy === "auto" ? "Done for you, no click needed" : "You confirmed this";
  const record = live?.found && live.state ? ` Now: ${live.state}${live.health ? ` (${live.health})` : ""}.` : "";
  const problem = c.outcome?.error ? ` There was a problem: ${clip(c.outcome.error, 240)}` : "";
  return `${w.done}. ${how}${c.decidedBy === "auto" && c.autoWhy ? `: ${c.autoWhy}` : ""}.${record}${problem}`;
}

// The surface for one card: a Card holding a Column of title, summary, status or question, details, warnings and (while open) the
// two buttons. `live` is the state of what a confirmed card produced, read from the records when the card is shown.
export function cardSurface(c: Card, live?: Live): A2uiMessage {
  const w = wordsOf(c);
  const out: A2uiComponent[] = [];
  const kids: string[] = [];
  const text = (id: string, value: string, variant?: "caption") => {
    out.push({ id, component: "Text", text: value, ...(variant ? { variant } : {}) });
    kids.push(id);
  };
  text("title", `### ${w.title}`);
  const summary = summaryOf(c);
  if (summary) text("summary", plain(summary));
  const status = statusOf(c, w, live);
  if (status) text("status", plain(status));
  for (const [i, warning] of (c.warnings ?? []).slice(0, 8).entries()) text(`warning_${i}`, `**Heads up:** ${plain(clip(warning, 400))}`);
  if (c.duplicates?.length) text("similar", plain(`This looks like ${c.duplicates.map((d) => `${d.job} (${d.state})`).join(", ")}, started in the last day.`));
  // A job card's full brief and a steer's full note are details too: the summary above only shows their beginning.
  const own: [string, string][] = c.kind === "job_launch" && c.brief ? [["Brief", c.brief]] : c.kind === "job_steer" && c.text ? [["Note", c.text]] : [];
  const rows = [...own, ...Object.entries(c.display ?? {}).filter(([, v]) => typeof v === "string" && v !== "")].slice(0, 24);
  if (rows.length) {
    out.push({ id: "divider", component: "Divider" });
    kids.push("divider");
    const ids: string[] = [];
    for (const [i, [k, v]] of rows.entries()) {
      out.push({ id: `detail_${i}_label`, component: "Text", text: plain(label(k)), variant: "caption" }, { id: `detail_${i}_value`, component: "Text", text: plain(clip(String(v), 2000)) }, { id: `detail_${i}`, component: "Column", children: [`detail_${i}_label`, `detail_${i}_value`] });
      ids.push(`detail_${i}`);
    }
    out.push({ id: "details", component: "List", children: ids, direction: "vertical" });
    kids.push("details");
  }
  if (c.state === "open") {
    text("ask", `**${w.ask}**`);
    const context = { proposalId: c.id, ...(c.digest ? { digest: c.digest } : {}) };
    out.push(
      { id: "yes_label", component: "Text", text: w.yes },
      { id: "yes", component: "Button", child: "yes_label", variant: "primary", action: { event: { name: A2UI_CONFIRM, context } } },
      { id: "no_label", component: "Text", text: w.no },
      { id: "no", component: "Button", child: "no_label", variant: "borderless", action: { event: { name: A2UI_CANCEL, context: { proposalId: c.id } } } },
      { id: "buttons", component: "Row", children: ["yes", "no"], justify: "start" },
    );
    kids.push("buttons");
    text("expiry", `Waits until ${c.expiresAt.slice(11, 16)} UTC, then nothing happens.`, "caption");
  }
  out.push({ id: "body", component: "Column", children: kids }, { id: "root", component: "Card", child: "body" });
  return { version: A2UI_VERSION, createSurface: { surfaceId: surfaceIdOf(c.id), catalogId: A2UI_BASIC_CATALOG, components: out } };
}

// Checks an A2UI `action` a renderer sent for a card surface and says which proposal route it means. Anything else is refused: a
// surface never widens what a click can do.
export function proposalActionOf(msg: unknown): { ok: true; proposalId: string; confirm: boolean; digest?: string } | { ok: false; why: string } {
  const a = (msg as A2uiAction | null)?.action;
  if (!a || typeof a !== "object") return { ok: false, why: "not an A2UI action" };
  if (a.name !== A2UI_CONFIRM && a.name !== A2UI_CANCEL) return { ok: false, why: "this surface has no such action" };
  const ctx = a.context && typeof a.context === "object" ? a.context : {};
  const proposalId = typeof ctx.proposalId === "string" ? ctx.proposalId : "";
  if (!/^[0-9a-f-]{36}$/.test(proposalId) || a.surfaceId !== surfaceIdOf(proposalId)) return { ok: false, why: "the action does not belong to this card" };
  return { ok: true, proposalId, confirm: a.name === A2UI_CONFIRM, ...(typeof ctx.digest === "string" ? { digest: ctx.digest } : {}) };
}
