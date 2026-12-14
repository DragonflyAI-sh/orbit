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
type Words = { title: string; ask: string; yes: string; no: string; done: string; note?: string };

// Job cards (a build or research launch, an auto-fix launch, an update to a running job) in the words of the page's own cards
// (`jobCardCopy` in src/web/index.html, which this mirrors): a short question, one plain sentence saying what will happen, and a
// clear main action. One set of words wherever a job card is shown: the page, a channel, another client.
type AutoFix = { prUrl?: string; reason?: string; attempt?: number; maxRetries?: number };
type JobWords = { question: string; label: string; what: string; yes: string; warnings: string[] };
const clipText = (text: string | undefined, n: number): string => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1), sp = cut.lastIndexOf(" ");
  return `${(sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
};
// The first sentence of a brief's first line of prose, without Markdown marks.
const briefGist = (text: string | undefined, n = 160): string => {
  const line = String(text ?? "").split("\n").map((l) => l.replace(/^\s*(#{1,6}|[-*+>]|\d+[.)])\s+/, "").replace(/\*\*|__|`/g, "").trim()).find((l) => l) || "";
  return clipText(line.match(/^.*?[.!?](?=\s|$)/)?.[0] || line, n);
};
export function jobWordsOf(c: Card): JobWords | undefined {
  if (c.kind !== "job_launch" && c.kind !== "job_steer") return undefined;
  if (c.kind === "job_steer") {
    const job = String(c.job ?? "").trim();
    const gist = clipText(c.text, 160);
    return { question: "Send this update?", label: job ? `Update for job ${job}` : "Update for a job", yes: "Send update", warnings: [],
      what: `${job ? `Send job ${job}` : "Send the job"} ${gist ? `this message: “${gist}”` : "a message"}. It reads it at its next check-in.` };
  }
  const routine = String(c.routine ?? "").trim();
  const where = routine ? ` in ${routine}` : "";
  const gist = briefGist(c.brief);
  // An older build stored vault notes to copy at launch; that is no longer supported and the launch will be refused.
  const warnings = c.context?.length ? ["This request was made by an older build that copied vault notes at launch. That is no longer supported, so starting it will be refused: ask for a new one that names the notes in the brief."] : [];
  const a = (c as Card & { autoFix?: AutoFix }).autoFix;
  if (a) {
    const why = a.reason === "conflict" ? "a merge conflict" : a.reason === "checks" ? "failed CI checks" : "failed CI checks and a merge conflict";
    return { question: "Start this fix?", label: `Fix build${where}`, yes: "Start fix", warnings,
      what: `Run a build${where} to fix ${why} on ${a.prUrl || "the pull request"}${a.attempt ? ` (attempt ${a.attempt}${a.maxRetries ? ` of ${a.maxRetries}` : ""})` : ""}.` };
  }
  if (c.lane === "research") return { question: "Start this research?", label: "Research", yes: "Start research", warnings, what: gist ? `Research on the internet, with no repository access: ${gist}` : "Research on the internet, with no repository access." };
  return { question: "Start this build?", label: `Build${where}`, yes: "Start build", warnings, what: gist ? `Run a build${where}: ${gist}` : `Run a build${where}.` };
}

// Plain words for each kind: what it is, the question, the two buttons, how it reads once it has happened, and (`note`) the
// sentence a waiting card carries so that nobody reads a proposal as something already done. The notes are the closing words of
// the page's own cards ("Proposed server action: … Nothing has been done yet."), whose opening is this card's title and summary.
function wordsOf(c: Card): Words {
  const n = (c.display && typeof c.display === "object" ? Object.keys(c.display).length : 0) || 0;
  switch (c.kind) {
    case "job_launch":
    case "job_steer": {
      // While it waits the title is the question itself, so there is no second question line; once answered it is the card's name.
      const j = jobWordsOf(c)!;
      return { title: c.state === "open" ? j.question : j.label, ask: "", yes: j.yes, no: "Cancel", done: c.kind === "job_steer" ? "Update sent to the job" : c.lane === "research" ? "Research started" : "Job started" };
    }
    case "vault_edit":
      return { title: "Change a protected note", ask: "Make this change to your vault?", yes: "Save change", no: "Leave it", done: "Saved to your vault", note: "Nothing has been written yet." };
    case "email_send":
      // What pressing the button does, in the words the page's own card has always used (docs/email-sending.md): who it is sent
      // from, that every listed recipient gets it, and that nothing has been sent yet. "Done" is Gmail's acceptance, never delivery.
      return { title: c.action === "reply" ? "Send a reply" : "Send an email", ask: "Send this exactly as shown?", yes: "Send email", no: "Don't send", done: "Gmail accepted the email for delivery (that is not proof of delivery)",
        note: `It will be SENT${typeof c.display?.From === "string" && c.display.From ? ` from ${c.display.From}` : ""} to everyone listed below when you confirm. Check every line. Nothing has been sent yet.` };
    case "email_labels":
      // "Done" is the confirmation, not a count: some messages may not have changed, and the record lines say which (Gmail's read-back).
      return { title: c.action === "remove" ? "Remove Gmail labels" : "Add Gmail labels", ask: "Change these labels?", yes: "Change labels", no: "Leave them", done: "Label change carried out; Gmail's read-back says what changed",
        note: `Nothing has been changed${c.display?.namespace ? " and no label has been created" : ""} yet.` };
    case "email_mark_read":
      return { title: "Mark email as read", ask: "Mark these as read?", yes: "Mark as read", no: "Leave unread", done: "Marked as read", note: "Nothing has been marked yet. Sender names and subjects below are other people's text." };
    case "ops_admin":
      return { title: "Server change", ask: "Go ahead with this on the server?", yes: "Go ahead", no: "Cancel", done: "Sent to the server (not verified by this card)", note: "Nothing has been done yet." };
    case "ops_sys":
      return { title: "Host change", ask: "This affects the whole host. Go ahead?", yes: "Go ahead", no: "Cancel", done: "Sent to the host (not verified by this card)", note: "Nothing has been done yet." };
    case "workspace_op": {
      // A command is only accepted to run: its result is the run's own status, never this card's "done".
      const exec = c.action === "exec";
      return { title: exec ? "Run a command" : c.action?.startsWith("ws_") ? "Workspace setup" : "Change a file", ask: "Go ahead?", yes: "Go ahead", no: "Cancel",
        done: exec ? "Command accepted to run (its result is not verified by this card)" : "Done", note: "Nothing has been done yet." };
    }
    default:
      return { title: "Action", ask: n ? "Go ahead?" : "Go ahead?", yes: "Go ahead", no: "Cancel", done: "Done" };
  }
}

// Text props are Markdown in v1.0: values that come from records are shown literally, never as markup.
export const plain = (s: string) => s.replace(/([\\`*_{}\[\]<>#|~])/g, "\\$1");
const label = (k: string) => {
  const s = k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : k;
};

// One line saying what the action is, in the owner's terms. A job card's sentence carries only the gist of its brief or message,
// which are shown whole in the details; every other summary is the card's own sentence and is never cut.
function summaryOf(c: Card): string {
  return jobWordsOf(c)?.what ?? c.summary ?? "";
}

// Whether a confirmed card has a recorded result. The card is claimed before its action runs and the result is written after it
// returns, so a confirmed card with nothing recorded is still running, or ORBIT stopped part-way: never "done".
function recordedOf(c: Card, live: Live): boolean {
  const o = c.outcome;
  return Boolean(live?.found || (o && (typeof o.httpStatus === "number" || o.jobId || o.opId || o.steerN || o.commit || o.labels)));
}

function statusOf(c: Card, w: Words, live: Live): string | undefined {
  if (c.state === "open") return undefined;
  if (c.state === "cancelled") return "Cancelled. Nothing was done.";
  if (c.state === "expired") return "This expired before it was answered. Nothing was done; ask again if you still want it.";
  if (c.state === "refused") return `Not done${c.outcome?.error ? `: ${c.outcome.error}` : "."}`;
  const auto = c.decidedBy === "auto";
  const record = live?.found && live.state ? ` Now: ${live.state}${live.health ? ` (${live.health})` : ""}.` : "";
  // A confirmed card is only said to be done when a result is recorded and it is not a failure. Otherwise it says what is known.
  const failed = Boolean(c.outcome?.error) || (typeof c.outcome?.httpStatus === "number" && c.outcome.httpStatus >= 400);
  const who = auto ? `Started for you, no click needed${c.autoWhy ? `: ${c.autoWhy}` : ""}` : "You confirmed this";
  if (failed) return `${who}, but it did not complete${c.outcome?.error ? `: ${c.outcome.error}` : "."} Do not assume it happened.${record}`;
  if (!recordedOf(c, live)) return `${who}. No result is recorded yet: it is still in progress, or its outcome is unknown. Do not assume it happened.`;
  const how = auto ? "Done for you, no click needed" : "You confirmed this";
  return `${w.done}. ${how}${auto && c.autoWhy ? `: ${c.autoWhy}` : ""}.${record}`;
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
  if (c.state === "open" && w.note) text("note", plain(w.note));
  const status = statusOf(c, w, live);
  if (status) text("status", plain(status));
  // Everything a card asks about is shown whole: every warning, every detail row and every value, uncut. The owner confirms what
  // the card shows, so a card never shows less than what will run (a channel that cannot fit it offers no buttons: channel-cards.ts).
  for (const [i, warning] of [...(jobWordsOf(c)?.warnings ?? []), ...(c.warnings ?? [])].entries()) text(`warning_${i}`, `**Heads up:** ${plain(warning)}`);
  if (c.duplicates?.length) text("similar", plain(`This looks like ${c.duplicates.map((d) => `${d.job} (${d.state})`).join(", ")}, started in the last day.`));
  // A job card's full brief and a steer's full note are details too: the summary above only shows their beginning.
  const own: [string, string][] = c.kind === "job_launch" && c.brief ? [["Brief", c.brief]] : c.kind === "job_steer" && c.text ? [["Message", c.text]] : [];
  const rows = [...own, ...Object.entries(c.display ?? {}).filter(([, v]) => typeof v === "string" && v !== "")];
  if (rows.length) {
    out.push({ id: "divider", component: "Divider" });
    kids.push("divider");
    const ids: string[] = [];
    for (const [i, [k, v]] of rows.entries()) {
      out.push({ id: `detail_${i}_label`, component: "Text", text: plain(label(k)), variant: "caption" }, { id: `detail_${i}_value`, component: "Text", text: plain(String(v)) }, { id: `detail_${i}`, component: "Column", children: [`detail_${i}_label`, `detail_${i}_value`] });
      ids.push(`detail_${i}`);
    }
    // A job card's question and sentence already say what will happen, so its details (the whole brief or message) start folded
    // away, as on the page's own job cards. `collapsed` is a hint outside the basic catalog: a renderer that does not know it shows
    // the list. Every other waiting card asks the owner to read its details, so they are shown.
    out.push({ id: "details", component: "List", children: ids, direction: "vertical", ...(jobWordsOf(c) ? { collapsed: true } : {}) });
    kids.push("details");
  }
  if (c.state === "open") {
    if (w.ask) text("ask", `**${w.ask}**`);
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
    // The first part of the digest that binds the buttons to exactly this action, as the page's own cards show it.
    const hex = (c.digest ?? "").replace(/^sha256:/, "").slice(0, 16);
    if (hex) text("digest", `Reference ${hex}`, "caption");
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
