import { A2UI_BASIC_CATALOG, A2UI_VERSION, plain, type A2uiComponent, type A2uiMessage } from "./a2ui.ts";
import { mdLink } from "./a2ui-catalog.ts";
import type { CalendarItem, CalendarLink, CalendarResult } from "./calendar-results.ts";
import type { EmailResult, GmailLink, LabelsAdded } from "./email-results.ts";
import type { GalleryView } from "./photo-access.ts";

// A2UI surfaces for the typed results a reply carries (docs/a2ui.md, "Results"): email results, the labels a reply added, and
// calendar results. Each is built from the same typed result the page draws (src/email-results.ts, src/calendar-results.ts), which
// comes from ORBIT's stored tool calls, never from model text. Values from mail and calendars are other people's text: every one is
// written through `plain`, so it is shown literally and can never become markup or a link. The only links are the ones the typed
// result already carries (built by ORBIT for the connected account).
//
// Buttons (docs/a2ui.md, "Result actions"): an email result may carry "Show" and "Mark as read" buttons. A button only names the
// result and the messages (the same reference the page's own result renderer sends); the interface that draws it maps the event to
// the existing owner-only routes (/email/show, /email/mark-read), where the server finds the result again in the stored
// conversation and pins the ids to it (src/email-results.ts pinAction). So a button can never reach a message the result did not
// show, and marking as read still goes through the confirmation policy. Buttons are added only when the caller says which stored
// message the result is on (`ref`) and the result's own capabilities allow the action. Drafting a reply needs a text field, which
// the catalog does not have yet: it stays with the page's own renderer.
export const EMAIL_SHOW = "email_show";
// "Draft reply": the first asks for the form (a surface with one text field), the second saves what was typed as a Gmail draft.
export const EMAIL_DRAFT_FORM = "email_draft_form";
export const EMAIL_DRAFT = "email_draft";
// Puts away a surface that was opened by a button (an opened message, a form). Handled by the interface alone.
export const SURFACE_CLOSE = "surface_close";
// A proposed event's edited title and times: answered with a new preview and handoff link. Nothing is saved to a calendar.
export const CALENDAR_PLAN_PREVIEW = "calendar_plan_preview";
export const EMAIL_MARK_READ = "email_mark_read";
// Where a result is: the conversation ("assistant" or "thread:<id>") and the stored reply it belongs to.
export type ResultRef = { conversation: string; message: string };

const sid = (prefix: string, key: string) => `${prefix}_${key.replace(/[^0-9a-zA-Z]/g, "_").slice(0, 60)}`;

type Press = { label: string; name: string; context: Record<string, unknown>; primary?: true };
type Field = { name: string; label: string; value?: string; kind?: "text" | "date" | "time"; multiline?: true; maxLength?: number };
function builder(surfaceId: string) {
  const out: A2uiComponent[] = [];
  const kids: string[] = [];
  let n = 0;
  const add = (c: Omit<A2uiComponent, "id">, prefix: string): string => {
    const id = `${prefix}_${n++}`;
    out.push({ id, ...c } as A2uiComponent);
    return id;
  };
  const row = (buttons: Press[]): string =>
    add({ component: "Row", justify: "start", children: buttons.map((x) => add({ component: "Button", child: add({ component: "Text", text: x.label }, "bl"), variant: x.primary ? "primary" : "borderless", action: { event: { name: x.name, context: x.context } } }, "b")) }, "actions");
  return {
    text(value: string, variant?: "caption") {
      if (value) kids.push(add({ component: "Text", text: value, ...(variant ? { variant } : {}) }, "t"));
    },
    // A list of rows; each row is a line and, optionally, small supporting text under it.
    // `details`: label and value rows kept folded away under the row (an event's description), where the renderer can fold.
    rows(rows: { line: string; sub?: string; buttons?: Press[]; details?: [string, string][] }[]) {
      if (!rows.length) return;
      const ids = rows.map((r) => {
        const a = add({ component: "Text", text: r.line }, "r");
        const b = r.sub ? add({ component: "Text", text: r.sub, variant: "caption" }, "s") : undefined;
        const c = r.buttons?.length ? row(r.buttons) : undefined;
        const d = r.details?.length
          ? add({ component: "List", direction: "vertical", collapsed: true, children: r.details.map(([k, v]) => add({ component: "Column", children: [add({ component: "Text", text: k, variant: "caption" }, "dk"), add({ component: "Text", text: v }, "dv")] }, "d")) }, "details")
          : undefined;
        return add({ component: "Column", children: [a, ...(b ? [b] : []), ...(d ? [d] : []), ...(c ? [c] : [])] }, "row");
      });
      kids.push(add({ component: "List", children: ids, direction: "vertical" }, "list"));
    },
    buttons(buttons: Press[]) {
      if (buttons.length) kids.push(row(buttons));
    },
    image(ref: string, description: string) {
      kids.push(add({ component: "Image", ref, description }, "img"));
    },
    field(f: Field) {
      kids.push(add({ component: "TextField", ...f }, "f"));
    },
    done(): A2uiMessage {
      out.push({ id: "body", component: "Column", children: kids }, { id: "root", component: "Card", child: "body" });
      return { version: A2UI_VERSION, createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG, components: out } };
    },
  };
}

// A Gmail link the server built; with no trusted link, the exact search to paste into Gmail's search box by hand.
const gmail = (l: GmailLink | undefined, label = "Open in Gmail") => (l?.url ? mdLink(label, l.url) : "");
const gmailOrSearch = (l: GmailLink | undefined) => gmail(l) || (l?.search ? `Gmail search: ${plain(l.search)}` : "");
const cal = (l: CalendarLink | undefined) => (l?.url ? mdLink(l.label, l.url) : "");
const dot = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(" · ");
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function emailSurface(r: EmailResult, ref?: ResultRef): A2uiMessage {
  // "mail", not "email": a surface id is not a tool name and must not read like one (a result key can be "list0").
  const b = builder(sid("mail", r.key));
  // What every button of this result carries: which stored result it is. Never present for a result read from another account.
  const at = ref && !r.stale ? { conversation: ref.conversation, message: ref.message, result: r.key, account: r.account } : undefined;
  const itemButtons = (i: EmailResult["items"][number]): Press[] =>
    at
      ? [
          ...(r.capabilities.show ? [{ label: "Show", name: EMAIL_SHOW, context: { ...at, id: i.id } }] : []),
          ...(r.capabilities.draftReply ? [{ label: "Draft reply", name: EMAIL_DRAFT_FORM, context: { ...at, id: i.id } }] : []),
          ...(r.capabilities.markRead && i.unread ? [{ label: "Mark as read", name: EMAIL_MARK_READ, context: { ...at, ids: [i.id], scope: "one" } }] : []),
        ]
      : [];
  const n = r.grouped?.messages ?? r.total ?? r.items.length;
  b.text(`### ${r.kind === "message" ? "Email" : count(n, "email")}`);
  if (r.query) b.text(`Search: ${plain(r.query)}`, "caption");
  if (r.stale) b.text("Read from an account that is not the one connected now, so there are no links or actions.");
  if (r.grouped) {
    b.rows(r.grouped.groups.map((g) => ({ line: `**${plain(g.name)}**: ${g.count}`, sub: gmail(g.gmail) || undefined })));
    if (r.grouped.untagged) b.text(`${count(r.grouped.untagged, "email")} without one of your labels.`, "caption");
    if (r.grouped.unknown) b.text(`${count(r.grouped.unknown, "email")} whose labels were not read.`, "caption");
  } else {
    b.rows(r.items.map((i) => ({ line: `${i.unread ? "● " : ""}**${plain(i.subject || "(no subject)")}**`, sub: dot(plain(i.from), plain(i.when), gmailOrSearch(i.gmail)), buttons: itemButtons(i) })));
    if (typeof r.total === "number" && r.total > r.items.length) b.text(`${r.items.length} of ${r.total} shown.`, "caption");
  }
  if (at && r.kind === "group" && r.capabilities.markRead && r.unreadIds?.length) {
    const n = r.unreadIds.length;
    b.buttons([{ label: `Mark ${n} ${r.grouped ? "" : "shown "}unread as read`, name: EMAIL_MARK_READ, context: { ...at, ids: [...r.unreadIds], scope: "unread" } }]);
    b.text("Only the unread emails in this result; nothing else in the mailbox.", "caption");
  }
  if (r.search?.url) b.text(gmail(r.search, "Open this search in Gmail"), "caption");
  b.text(plain(r.untrusted), "caption");
  return b.done();
}

// The form "Draft reply" opens: who and what is being answered, one text field, and Save or Cancel. `context` is the button's own
// reference (the stored result and the one message), carried on to the save. The reply is saved as a Gmail draft and never sent.
export function draftFormSurface(context: Record<string, unknown>, to: { id: string; from: string; subject: string }): A2uiMessage {
  const b = builder(sid("draft", to.id));
  b.text(`### Reply to ${plain(to.from || "the sender")}`);
  b.text(`Subject: ${plain(to.subject || "(no subject)")}`, "caption");
  b.field({ name: "body", label: "Your reply", multiline: true, maxLength: 50_000 });
  b.buttons([{ label: "Save draft", name: EMAIL_DRAFT, context, primary: true }, { label: "Cancel", name: SURFACE_CLOSE, context: {} }]);
  b.text("Saved as a Gmail draft only. It is never sent from here: send it from Gmail.", "caption");
  return b.done();
}
export function draftSavedSurface(id: string, d: { to?: string; subject?: string }): A2uiMessage {
  const b = builder(sid("drafted", id));
  b.text(`Saved in Gmail Drafts as a reply in the same thread, to ${plain(d.to || "the sender")}, subject "${plain(d.subject || "")}". Not sent: send it from Gmail.`);
  return b.done();
}

// An edited preview of a proposed event (title and wall-clock times changed by the owner): its When line and the new handoff link.
export function planPreviewSurface(key: string, p: { title: string; when: string; zone: string; handoff: CalendarLink }): A2uiMessage {
  const b = builder(sid("preview", key));
  b.text("### Edited preview (not saved)");
  b.text(`**${plain(p.title)}**`);
  b.text(`${plain(p.when)} (${plain(p.zone)})`);
  b.text(cal(p.handoff));
  b.text("Overlaps were checked for the original time only; ask to plan it again to re-check. Nothing is saved until you save it in Google Calendar.", "caption");
  return b.done();
}

// A gallery the assistant showed under a reply (photos_show, docs/photo-recall.md), as a surface: each photo by its reference, with
// its caption and when it was sent. Built from the gallery view the page gets, so it is resolved under the same policy: a photo
// this conversation can no longer see is a line saying so, never a picture.
export function gallerySurface(g: GalleryView): A2uiMessage {
  const b = builder(sid("photos", g.callId));
  const shown = g.items.filter((i) => i.status === "ok").length;
  b.text(`### ${count(shown, "photo")}`);
  for (const i of g.items) {
    const about = dot(i.caption && plain(i.caption), i.source?.sentLocal && plain(i.source.sentLocal));
    if (i.status === "ok") {
      b.image(i.ref, i.caption ?? "");
      if (about) b.text(`${i.position}. ${about}`, "caption");
    } else b.text(`${i.position}. ${plain(i.note ?? "This photo is not available.")}`, "caption");
  }
  return b.done();
}

// One message opened with "Show" (the /email/show answer), as a surface: its headers, its text as plain text, and what it is.
export function messageSurface(m: { id: string; from?: string; to?: string; cc?: string; date?: string; subject?: string; unread?: boolean; text?: string; attachments?: unknown[]; truncated?: unknown }, untrusted: string): A2uiMessage {
  const b = builder(sid("message", m.id));
  b.text(`### ${plain(m.subject || "(no subject)")}`);
  b.text(`${m.unread ? "Still unread: showing it did not mark it read. " : ""}Plain text only; nothing from the message is loaded.`, "caption");
  b.rows([["From", m.from], ["To", m.to], ["Cc", m.cc], ["Date", m.date]].filter((x): x is [string, string] => typeof x[1] === "string" && x[1] !== "").map(([k, v]) => ({ line: `**${k}:** ${plain(v)}` })));
  b.text(plain(m.text || "(no readable text)"));
  const files = (m.attachments ?? []).map((a) => (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string" ? (a as { name: string }).name : String(a)));
  if (files.length) b.text(`Attachments (not opened): ${plain(files.join(", "))}`, "caption");
  if (m.truncated) b.text(plain(String(m.truncated)), "caption");
  b.text(plain(untrusted), "caption");
  return b.done();
}

export function labelsAddedSurface(l: LabelsAdded, key: string): A2uiMessage {
  const b = builder(sid("labels", key));
  b.text("### Labels added");
  b.text(`Added to ${l.processed && l.processed > l.messages ? `${l.messages} of ${count(l.processed, "email")}` : count(l.messages, "email")}.`);
  // "Mark as Read" opens Gmail's search for that label, to review and mark there (src/email-results.ts gmailMarkReadLink): a link only.
  b.rows(l.labels.map((x) => ({ line: `**${plain(x.name)}**${typeof x.count === "number" ? `: ${x.count}` : ""}`, sub: dot(gmail(x.gmail), x.markRead ? mdLink("Mark as Read", x.markRead) : "") || undefined })));
  if (l.note) b.text(plain(l.note), "caption");
  return b.done();
}

const itemRow = (i: CalendarItem, details: boolean) => ({
  // What people typed into the event, folded away as on the page's own "Show details".
  ...(details && i.description ? { details: [["Description", plain(i.description)]] as [string, string][] } : {}),
  line: `${plain(i.time)}: **${plain(i.title || "(no title)")}**`,
  sub: dot(i.calendar && plain(i.calendar), i.location && plain(i.location), i.recurring && "repeats", i.busy === "free" ? "free" : i.busy === "tentative" && "tentative", i.overlaps && "overlaps another event", i.disconnected && "calendar not connected now", cal(i.link)) || undefined,
});

export function calendarSurface(r: CalendarResult): A2uiMessage {
  const b = builder(sid("calendar", r.key));
  b.text(`### ${plain(r.heading)}`);
  if (r.window || r.query) b.text(dot(r.window && plain(r.window), r.query && `Search: ${plain(r.query)}`), "caption");
  if (r.summary) b.text(plain(r.summary));
  for (const note of r.notices) b.text(`**Heads up:** ${plain(note)}`);
  if (r.empty) b.text(plain(r.empty));
  for (const d of r.days ?? []) {
    b.text(`**${plain(d.heading)}**${d.link?.url ? ` ${cal(d.link)}` : ""}`);
    b.rows(d.items.map((i) => itemRow(i, r.capabilities?.details !== false)));
  }
  if (r.slots?.length) {
    if (r.availability) b.text(r.availability === "confirmed" ? "Free in every calendar that was read." : "Apparently free: not every calendar could be read.", "caption");
    b.rows(r.slots.map((s) => ({ line: `**${plain(s.heading)}**: ${plain(s.time)}`, sub: cal(s.link) || undefined })));
  }
  if (r.plan) {
    const p = r.plan;
    b.text(`**${plain(p.title)}**`);
    b.rows([
      { line: `When: ${plain(p.when)}` },
      { line: `Calendar: ${plain(p.calendar)}` },
      { line: `Time zone: ${plain(p.zone)}` },
      ...(p.location ? [{ line: `Place: ${plain(p.location)}` }] : []),
      { line: `Guests: ${p.guests.length ? plain(p.guests.join(", ")) : "None"}` },
    ]);
    for (const c of p.conflicts) b.text(`**Heads up:** ${plain(c)}`);
    b.text(dot("Not saved to the calendar.", plain(p.invitations), cal(p.handoff)), "caption");
    // An editable preview, when there is a handoff to rebuild: the title and the wall-clock times, then "Update preview".
    if (p.handoff?.url && r.capabilities.handoff !== false) {
      b.field({ name: "title", label: "Title", value: p.title, maxLength: 200 });
      b.field({ name: "date", label: "Date", value: p.date, kind: "date" });
      b.field({ name: "startTime", label: "Start", value: p.startTime, kind: "time" });
      b.field({ name: "endTime", label: "End", value: p.endTime, kind: "time" });
      b.buttons([{ label: "Update preview", name: CALENDAR_PLAN_PREVIEW, context: { result: r.key, zone: p.zone } }]);
    }
  }
  if (r.link?.url) b.text(cal(r.link), "caption");
  b.text(plain(r.untrusted), "caption");
  return b.done();
}
