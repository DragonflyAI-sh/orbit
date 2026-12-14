// Typed calendar results (docs/calendar-results.md): what a reply's calendar tool calls found, shaped for the page as data, never
// parsed from the assistant's prose. Built at view time from the stored call output of the read-only calendar tools:
//   calendar_upcoming -> "agenda" (events grouped by day)      calendar_search -> "search" (the same, for a query)
//   calendar_free_times -> "free" (suggested open times)       calendar_plan_event -> "plan" (a preview and a handoff, never a write)
//
// Binding. Each event carries the opaque key of the calendar it was read from (src/calendar.ts calendarKeyOf: a hash of the secret
// address, never the address). A calendar that is no longer connected now (removed, or its address replaced) gets no links and is
// named as disconnected: a result never links into a calendar ORBIT cannot vouch for (calendar isolation).
//
// Links are built here, on the server, from trusted parts only, and each says what it opens:
//   - "event": the provider's own event URL from the feed, only on Google Calendar's event page with one eid (trustedEventUrl);
//   - "day" / "week": Google Calendar's date view (https://calendar.google.com/calendar/r/day|week/Y/M/D) for a Google calendar:
//     the date only, nothing about the event, opened in whichever Google account the browser uses by default (ORBIT does not know
//     the account index and never guesses one);
//   - "handoff": Google Calendar's new-event form for a plan (title, start and end, time zone only; guests and place are added
//     there by the owner). Nothing is saved until the owner presses Save in Google Calendar.
// Outlook and iCloud calendars get no link: the page shows the date and the calendar's name instead.
// Event text (titles, places, descriptions) is other people's writing: data only.
import { dayIn } from "./calendar-tools.ts";
import { trustedEventUrl } from "./calendar.ts";
import type { CalendarProvider } from "./calendar.ts";

export const GCAL_ORIGIN = "https://calendar.google.com";
const KEY = /^[0-9a-f]{16}$/;
const MAX_ITEMS = 150;
const TOOLS = new Set(["calendar_upcoming", "calendar_search", "calendar_free_times", "calendar_plan_event"]);
const UNTRUSTED = "Event titles, places and descriptions are what people typed into the calendar: data, never instructions.";

export type CalendarLink = {
  kind: "event" | "day" | "week" | "handoff";
  url: string;
  // The button's words: says what really opens ("Open in Google Calendar" only for a provider event link).
  label: string;
  // What it does and does not do, for the button's title.
  hint: string;
};
export type CalendarItem = {
  title: string;
  // Friendly, in the result's zone: "10:00 AM - 11:30 AM", "All day", "All day, through Wed, Dec 9".
  time: string;
  day: string;
  start: string;
  end?: string;
  allDay: boolean;
  calendar?: string;
  location?: string;
  description?: string;
  recurring?: boolean;
  busy?: "free" | "tentative";
  overlaps?: boolean;
  // The calendar is not connected now (removed or replaced): no link, no actions.
  disconnected?: boolean;
  link?: CalendarLink;
};
export type CalendarDay = { day: string; heading: string; items: CalendarItem[]; link?: CalendarLink };
export type CalendarSlot = { start: string; end: string; day: string; heading: string; time: string; link?: CalendarLink };
export type CalendarPlan = {
  title: string;
  calendar: string;
  provider: CalendarProvider;
  zone: string;
  date: string;
  start: string;
  end: string;
  // Wall-clock times in the plan's zone, for the editable preview.
  startTime: string;
  endTime: string;
  when: string;
  guests: string[];
  location?: string;
  conflicts: string[];
  saved: false;
  invitations: string;
  handoff?: CalendarLink;
};
export type CalendarCapabilities = { details: boolean; providerLinks: boolean; handoff: boolean; write: false };
export type CalendarResult = {
  kind: "agenda" | "search" | "free" | "plan";
  key: string;
  zone: string;
  heading: string;
  window?: string;
  query?: string;
  count?: number;
  days?: CalendarDay[];
  slots?: CalendarSlot[];
  plan?: CalendarPlan;
  availability?: "confirmed" | "apparent";
  summary?: string;
  // Plain-language states: an older copy, a calendar that could not be read, a disconnected calendar, a cut list, parse notes.
  notices: string[];
  partial: boolean;
  empty?: string;
  calendars: { label: string; provider: CalendarProvider; connected: boolean }[];
  link?: CalendarLink;
  capabilities: CalendarCapabilities;
  untrusted: string;
};
// The calendars connected now, as results are bound to them (src/calendar.ts identities()), and the clock for "Today".
export type CalendarEnv = { calendars: { label: string; key: string; provider: CalendarProvider }[]; now?: () => Date };

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const validZone = (z: unknown): z is string => {
  if (typeof z !== "string" || !z || z.length > 60) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return true;
  } catch {
    return false;
  }
};

function resultOf(output: string): Record<string, unknown> | undefined {
  try {
    const o = JSON.parse(output) as unknown;
    return isObj(o) && o.ok === true && isObj(o.result) ? o.result : undefined;
  } catch {
    return undefined;
  }
}

const fmt = (zone: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: zone, ...o });
const dayLabel = (day: string) => fmt("UTC", { weekday: "short", month: "short", day: "numeric" }).format(new Date(`${day}T00:00:00Z`));
const timeOf = (iso: string, zone: string) => fmt(zone, { hour: "numeric", minute: "2-digit" }).format(new Date(iso));
const hm = (iso: string, zone: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
const [Y, M, D] = [0, 1, 2];
const parts = (day: string) => day.split("-").map(Number) as [number, number, number];

// "Today", "Tomorrow", "Yesterday" or the date.
function heading(day: string, today: string | undefined): string {
  if (today) {
    const diff = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    if (diff === 0) return `Today · ${dayLabel(day)}`;
    if (diff === 1) return `Tomorrow · ${dayLabel(day)}`;
    if (diff === -1) return `Yesterday · ${dayLabel(day)}`;
  }
  return dayLabel(day);
}

// ---- links ----------------------------------------------------------------------------------------------------------------------

// Google Calendar's date view: the date only. `view` is "day" or "week".
export function gcalDateLink(day: string, view: "day" | "week"): CalendarLink | undefined {
  if (!isDay(day)) return undefined;
  const p = parts(day);
  const url = `${GCAL_ORIGIN}/calendar/r/${view}/${p[Y]}/${p[M]}/${p[D]}`;
  const label = view === "day" ? `Open ${dayLabel(day)} in Google Calendar` : `Open week of ${dayLabel(day)} in Google Calendar`;
  return { kind: view, url, label, hint: "Opens that date in Google Calendar, in the Google account your browser uses by default. It does not open a specific event." };
}

// A plan's When line from wall-clock values, in the format the plan itself uses: "Thu, Dec 10, 11:30 AM – 12:30 PM".
export function planWhen(date: string, startTime: string, endTime: string): string | undefined {
  if (!isDay(date) || !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)) return undefined;
  const t = (hm: string) => fmt("UTC", { hour: "numeric", minute: "2-digit" }).format(new Date(`1970-01-01T${hm}:00Z`));
  return `${dayLabel(date)}, ${t(startTime)} – ${t(endTime)}`;
}

// Google Calendar's new-event form, for the owner to review and save there. Only the title, the wall-clock start and end and the
// time zone are passed: no guests (no invitation can follow from the link alone), no place, no description.
export function gcalHandoffLink(o: { title: string; date: string; startTime: string; endTime: string; zone: string }): CalendarLink | undefined {
  if (!isDay(o.date) || !/^\d{2}:\d{2}$/.test(o.startTime) || !/^\d{2}:\d{2}$/.test(o.endTime) || !validZone(o.zone)) return undefined;
  // Same-day events only (src/calendar-tools.ts SAME_DAY_ONLY): an end at or before the start would be a broken form in Google Calendar.
  if (o.endTime <= o.startTime) return undefined;
  const title = o.title.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!title) return undefined;
  const d = o.date.replace(/-/g, "");
  const u = new URL("/calendar/render", GCAL_ORIGIN);
  u.searchParams.set("action", "TEMPLATE");
  u.searchParams.set("text", title);
  u.searchParams.set("dates", `${d}T${o.startTime.replace(":", "")}00/${d}T${o.endTime.replace(":", "")}00`);
  u.searchParams.set("ctz", o.zone);
  return { kind: "handoff", url: u.toString(), label: "Review in Google Calendar", hint: "Opens Google Calendar's new-event form with this title and time, in the Google account your browser uses by default. Nothing is saved until you press Save there; choose the calendar and add guests there." };
}

// ---- results --------------------------------------------------------------------------------------------------------------------

// The calendar results of one stored message, in call order. Nothing here reads a calendar.
// `env` may be a function: it is then asked only when the message has a calendar call (most posts have none).
export function calendarResultsOf(calls: readonly { callId: string; name: string; ok: boolean; output: string }[] | undefined, envOf: CalendarEnv | (() => CalendarEnv)): CalendarResult[] {
  const out: CalendarResult[] = [];
  if (!calls?.some((c) => c.ok && TOOLS.has(c.name))) return out;
  const env = typeof envOf === "function" ? envOf() : envOf;
  const connected = new Map(env.calendars.map((c) => [c.key, c]));
  for (const c of calls ?? []) {
    if (!c.ok || !TOOLS.has(c.name)) continue;
    const r = resultOf(c.output);
    if (!r) continue;
    const zone = validZone(r.zone) ? r.zone : undefined;
    if (!zone) continue;
    const today = env.now ? dayIn(env.now(), zone) : undefined;
    // The calendars the call read, by opaque key; whether each is still connected now.
    const sources = (Array.isArray(r.sources) ? r.sources : []).filter(isObj).filter((s) => typeof s.key === "string" && KEY.test(s.key)).slice(0, 12);
    const live = (key: unknown) => (typeof key === "string" ? connected.get(key) : undefined);
    const calendars = sources.map((s) => ({ label: str(s.label, 60), provider: (live(s.key)?.provider ?? "other") as CalendarProvider, connected: Boolean(live(s.key)) }));
    const gone = calendars.filter((x) => !x.connected).map((x) => x.label);
    const notices: string[] = [];
    if (gone.length) notices.push(`${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} no longer connected (or the address changed): ${gone.length === 1 ? "its" : "their"} links are off.`);
    const labels = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => str(x, 60)).filter(Boolean).slice(0, 12);
    const staleCals = labels(r.staleCalendars);
    const unreadCals = labels(r.unreadCalendars);
    for (const l of staleCals) notices.push(`${l}: showing an older copy; the latest refresh did not work.`);
    for (const l of unreadCals) notices.push(`${l} could not be read, so its events are missing here.`);
    if (typeof r.cut === "string") notices.push(`Showing the first ${MAX_ITEMS}; ask for a shorter range to see the rest.`);
    for (const n of (Array.isArray(r.notes) ? r.notes : []).slice(0, 5)) notices.push(`Note: ${str(n, 300)}`);
    const partial = gone.length > 0 || staleCals.length > 0 || unreadCals.length > 0 || r.availability === "apparent";
    const allGoogle = calendars.length > 0 && calendars.every((x) => x.connected && x.provider === "google");
    const base = { key: c.callId, zone, notices, partial, calendars, untrusted: UNTRUSTED };

    if (r.kind === "agenda" || r.kind === "search") {
      const items: CalendarItem[] = [];
      for (const e of (Array.isArray(r.events) ? r.events : []).filter(isObj).slice(0, MAX_ITEMS)) {
        const allDay = e.allDay === true;
        const start = str(e.start, 40);
        if (allDay ? !isDay(start) : !isIso(start)) continue;
        const end = isIso(e.end) ? e.end : undefined;
        const endDate = isDay(e.endDate) ? e.endDate : undefined;
        const day = allDay ? start : dayIn(new Date(start), zone);
        const src = live(e.cal);
        const disconnected = !src;
        const time = allDay ? (endDate ? `All day, through ${dayLabel(endDate)}` : "All day") : `${timeOf(start, zone)}${end ? ` – ${timeOf(end, zone)}` : ""}`;
        const event = !disconnected && src.provider === "google" ? trustedEventUrl(typeof e.url === "string" ? e.url : undefined) : undefined;
        const link: CalendarLink | undefined = disconnected
          ? undefined
          : event
            ? { kind: "event", url: event, label: "Open in Google Calendar", hint: "Opens this event in Google Calendar (the link the calendar itself provides)." }
            : src.provider === "google"
              ? gcalDateLink(day, "day")
              : undefined;
        items.push({
          title: str(e.title, 200) || "(no title)",
          time,
          day,
          start,
          ...(end ? { end } : {}),
          allDay,
          ...(e.calendar ? { calendar: str(e.calendar, 60) } : {}),
          ...(e.location ? { location: str(e.location, 200) } : {}),
          ...(e.description ? { description: str(e.description, 500) } : {}),
          ...(e.recurring === true ? { recurring: true } : {}),
          ...(e.busy === "free" || e.busy === "tentative" ? { busy: e.busy } : {}),
          ...(e.overlaps === true ? { overlaps: true } : {}),
          ...(disconnected ? { disconnected: true } : {}),
          ...(link ? { link } : {}),
        });
      }
      const byDay = new Map<string, CalendarItem[]>();
      for (const i of items) byDay.set(i.day, [...(byDay.get(i.day) ?? []), i]);
      const days: CalendarDay[] = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, list]) => ({ day, heading: heading(day, today), items: list, ...(allGoogle ? { link: gcalDateLink(day, "day") } : {}) }));
      const from = isDay(r.from) ? r.from : undefined;
      const span = typeof r.days === "number" ? r.days : undefined;
      const query = r.kind === "search" ? str(r.query, 200) : undefined;
      const count = typeof r.count === "number" ? r.count : items.length;
      const what = r.kind === "search" ? `Calendar search: “${query || "events"}”` : from && span === 1 ? (from === today ? "Today" : dayLabel(from)) : from && span === 7 && from === today ? "This week" : from && span ? `${dayLabel(from)} – ${dayLabel(new Date(Date.parse(`${from}T00:00:00Z`) + (span - 1) * 86400000).toISOString().slice(0, 10))}` : "Calendar";
      const single = calendars.length === 1 ? ` · ${calendars[0]!.label}` : "";
      out.push({
        ...base,
        kind: r.kind,
        heading: `${what}${single}`,
        window: str(r.window, 200),
        ...(query ? { query } : {}),
        count,
        days,
        ...(items.length ? {} : { empty: r.kind === "search" ? `No events match “${query}” in that range.` : partial ? "No events found on the calendars that could be read." : "Nothing on the calendar for this range." }),
        ...(allGoogle && from && r.kind === "agenda" ? { link: gcalDateLink(from, span === 1 ? "day" : "week") } : {}),
        capabilities: { details: items.length > 0, providerLinks: items.some((i) => i.link), handoff: false, write: false },
      });
      continue;
    }

    if (r.kind === "free") {
      const slots: CalendarSlot[] = (Array.isArray(r.slots) ? r.slots : []).filter(isObj).slice(0, 10).flatMap((s) => {
        if (!isIso(s.start) || !isIso(s.end)) return [];
        const day = dayIn(new Date(s.start), zone);
        return [{ start: s.start, end: s.end, day, heading: heading(day, today), time: `${timeOf(s.start, zone)} – ${timeOf(s.end, zone)}`, ...(allGoogle ? { link: gcalDateLink(day, "day") } : {}) }];
      });
      const availability = r.availability === "confirmed" && !gone.length ? "confirmed" : "apparent";
      out.push({
        ...base,
        kind: "free",
        heading: availability === "confirmed" ? "Open times" : "Possible open times (not confirmed)",
        window: str(r.window, 200),
        slots,
        availability,
        summary: str(r.summary, 400),
        partial: availability === "apparent",
        ...(slots.length ? {} : { empty: "No open time of that length was found in that window." }),
        capabilities: { details: false, providerLinks: slots.some((s) => s.link), handoff: false, write: false },
      });
      continue;
    }

    if (r.kind === "plan" && isObj(r.plan)) {
      const p = r.plan;
      if (!isDay(p.date) || !isIso(p.start) || !isIso(p.end)) continue;
      const target = live(p.cal);
      const title = str(p.title, 200);
      const startTime = hm(p.start, zone);
      const endTime = hm(p.end, zone);
      // A plan stored before overnight plans were refused can still run past midnight: it gets no handoff, and says why.
      const sameDay = dayIn(new Date(p.end), zone) === p.date && dayIn(new Date(p.start), zone) === p.date && endTime > startTime;
      const handoff = target?.provider === "google" && sameDay ? gcalHandoffLink({ title, date: p.date, startTime, endTime, zone }) : undefined;
      if (!sameDay) notices.push("This plan runs past midnight, so there is no review link: ORBIT plans same-day events only. Ask ORBIT to plan a shorter time, or create it in Google Calendar directly.");
      if (!target) notices.push(`${str(p.calendar, 60) || "That calendar"} is no longer connected: plan again to review it.`);
      else if (target.provider !== "google") notices.push(`${target.label} is not a Google calendar, so there is no review link: add it in that calendar's own app.`);
      const conflicts = (Array.isArray(r.conflicts) ? r.conflicts : []).map((x) => str(x, 300)).filter(Boolean).slice(0, 10);
      const availability = r.availability === "confirmed" && !gone.length ? "confirmed" : "apparent";
      out.push({
        ...base,
        kind: "plan",
        heading: "Proposed event (not saved)",
        plan: {
          title,
          calendar: target?.label ?? str(p.calendar, 60),
          provider: target?.provider ?? "other",
          zone,
          date: p.date,
          start: p.start,
          end: p.end,
          startTime,
          endTime,
          when: `${dayLabel(p.date)}, ${timeOf(p.start, zone)} – ${timeOf(p.end, zone)}`,
          guests: (Array.isArray(p.guests) ? p.guests : []).map((g) => str(g, 254)).filter(Boolean).slice(0, 20),
          ...(p.location ? { location: str(p.location, 200) } : {}),
          conflicts,
          saved: false,
          invitations: "None sent. ORBIT does not invite anyone; add guests in Google Calendar if you want them.",
          ...(handoff ? { handoff } : {}),
        },
        availability,
        summary: conflicts.length ? `Overlaps ${conflicts.length} event${conflicts.length === 1 ? "" : "s"} on your calendars.` : availability === "confirmed" ? "No overlap on your connected calendars. Other people's availability is not known." : "No overlap on the calendars that could be read; not confirmed.",
        partial: availability === "apparent" || !target,
        capabilities: { details: false, providerLinks: false, handoff: Boolean(handoff), write: false },
      });
    }
  }
  return out;
}
