// The calendar integration (docs/integrations.md): the owner's calendar, read-only, from its private iCal address (Google
// Calendar: Settings > the calendar > Integrate calendar > "Secret address in iCal format"). Nothing is ever written to the
// calendar. The address is a secret: it is kept in the integration store or a systemd credential, never shown, logged or sent to
// the model. Event text (titles, places, descriptions) is other people's writing and reaches the model as untrusted data.
//
// Fetching: only https addresses on known calendar hosts (no other host, no redirects), at most 5 MB, 15 s. The feed is cached
// for 5 minutes; when a refresh fails the last good copy is used and the status says how old it is.
//
// Parsing: RFC 5545 VEVENTs with SUMMARY, LOCATION, DESCRIPTION, DTSTART/DTEND/DURATION (UTC, TZID with an IANA zone, floating,
// or all-day VALUE=DATE), STATUS:CANCELLED dropped, RRULE (FREQ DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL, BYDAY,
// BYMONTHDAY), EXDATE, and RECURRENCE-ID overrides. Anything else (an unknown TZID, BYSETPOS, ...) is read in the owner's zone
// or as the first occurrence only, and the result says so rather than guessing.
import { createHash } from "node:crypto";
import type { PortStatus } from "./ports.ts";
import { ZONE, zonedToUtc } from "./time.ts";

export const CALENDAR_HOSTS = ["calendar.google.com", "outlook.office365.com", "outlook.live.com"];
const ICLOUD = /^p\d{1,3}-caldav\.icloud\.com$/;
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_MS = 15_000;
const CACHE_MS = 5 * 60_000;
const MAX_OCCURRENCES = 2000;

// The address the owner pasted, checked and normalized (webcal:// becomes https://). Throws a plain reason.
export function checkCalendarUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("Paste the calendar's secret iCal address.");
  let s = raw.trim();
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:\/\//i, "https://");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("That is not a web address.");
  }
  if (u.protocol !== "https:") throw new Error("The address must start with https:// (or webcal://).");
  if (u.username || u.password) throw new Error("The address must not contain a user name or password.");
  if (u.port) throw new Error("The address must not name a port.");
  const host = u.hostname.toLowerCase();
  if (!CALENDAR_HOSTS.includes(host) && !ICLOUD.test(host)) throw new Error(`Only Google Calendar, Outlook and iCloud calendar addresses are accepted (got ${host}).`);
  if (host === "calendar.google.com" && !/^\/calendar\/ical\/[^/]+\/(private-[0-9a-f]+|public)\/basic\.ics$/.test(u.pathname)) {
    throw new Error('That is not a Google Calendar iCal address. Use "Secret address in iCal format" under Settings > your calendar > Integrate calendar; it ends in /basic.ics.');
  }
  if (u.hash) u.hash = "";
  return u.toString();
}

// A short, safe way to show which address is set: host and the last 4 characters, never the secret part.
export function maskCalendarUrl(url: string): string {
  try {
    const u = new URL(url);
    const tail = u.pathname.replace(/\/basic\.ics$/, "").slice(-4);
    return `${u.hostname} …${tail}`;
  } catch {
    return "set";
  }
}

// `busy`: the event's own free/busy mark (TRANSP:TRANSPARENT is "free", STATUS:TENTATIVE "tentative", otherwise "busy"; RFC 5545
// makes OPAQUE the default). `endDate`: an all-day event's last day (inclusive), when it spans more than one day. `url`: the
// provider's own link for this event, only when it is one ORBIT trusts (trustedEventUrl); never built or guessed.
export type CalendarEvent = { title: string; start: string; end?: string; endDate?: string; allDay: boolean; location?: string; description?: string; recurring: boolean; busy?: "busy" | "free" | "tentative"; url?: string; calendar?: string; calendarKey?: string };

// The provider of a calendar address, from its host only (checkCalendarUrl allows these hosts only).
export type CalendarProvider = "google" | "outlook" | "icloud" | "other";
export function providerOf(url: string): CalendarProvider {
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (h === "calendar.google.com") return "google";
    if (h === "outlook.office365.com" || h === "outlook.live.com") return "outlook";
    if (ICLOUD.test(h)) return "icloud";
  } catch {
    /* not a URL */
  }
  return "other";
}
// An opaque key of one connected calendar (its secret address, hashed): what a result is bound to. Not a provider id, never the
// address; a calendar that is removed or replaced by another address gets another key.
export const calendarKeyOf = (url: string): string => createHash("sha256").update(`orbit-calendar\n${url}`).digest("hex").slice(0, 16);

// A provider event link ORBIT may show as "Open in Google Calendar": exactly Google Calendar's event page with one `eid` token,
// nothing else. Anything else (another host, other parameters, a token with odd characters) is no link at all.
export function trustedEventUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.hostname !== "calendar.google.com" || u.port || u.username || u.password || u.hash) return undefined;
  if (u.pathname !== "/calendar/event" && u.pathname !== "/calendar/r/event") return undefined;
  const keys = [...u.searchParams.keys()];
  const eid = u.searchParams.get("eid");
  if (keys.length !== 1 || !eid || !/^[A-Za-z0-9_-]{8,300}$/.test(eid)) return undefined;
  return `https://calendar.google.com${u.pathname}?eid=${eid}`;
}
export type ParsedCalendar = { name?: string; zone?: string; events: CalendarEvent[]; notes: string[] };

type Prop = { name: string; params: Record<string, string>; value: string };
type Raw = { props: Prop[] };

// Unfolds continuation lines and splits each into name, parameters and value.
function lines(text: string): Prop[] {
  const out: Prop[] = [];
  const unfolded = text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "");
  for (const line of unfolded.split("\n")) {
    if (!line) continue;
    let i = 0;
    let inQuote = false;
    for (; i < line.length; i++) {
      const c = line[i];
      if (c === '"') inQuote = !inQuote;
      else if (c === ":" && !inQuote) break;
    }
    if (i >= line.length) continue;
    const head = line.slice(0, i);
    const value = line.slice(i + 1);
    const [name, ...ps] = head.split(";");
    const params: Record<string, string> = {};
    for (const p of ps) {
      const eq = p.indexOf("=");
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
    }
    out.push({ name: name!.toUpperCase(), params, value });
  }
  return out;
}

const unescape = (v: string) => v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
export const validZone = (z: string | undefined): boolean => {
  if (!z) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return true;
  } catch {
    return false;
  }
};

type When = { at: Date; allDay: boolean; date?: string };

// A DATE or DATE-TIME value as an instant. All-day dates are kept as a calendar date (and an instant at local midnight).
function when(p: Prop | undefined, fallbackZone: string, notes: Set<string>): When | undefined {
  if (!p) return undefined;
  const v = p.value.trim();
  const d = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (d || p.params.VALUE === "DATE") {
    const m = v.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return undefined;
    return { at: zonedToUtc(+m[1]!, +m[2]!, +m[3]!, 0, 0, fallbackZone), allDay: true, date: `${m[1]}-${m[2]}-${m[3]}` };
  }
  const t = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!t) return undefined;
  const [, y, mo, da, h, mi, s, z] = t;
  if (z) return { at: new Date(Date.UTC(+y!, +mo! - 1, +da!, +h!, +mi!, +s!)), allDay: false };
  let zone = fallbackZone;
  const tzid: string | undefined = p.params.TZID;
  if (tzid) {
    if (validZone(tzid)) zone = tzid;
    else notes.add(`some events use the time zone "${tzid.slice(0, 40)}", which is not a standard name; they were read in ${fallbackZone}`);
  }
  return { at: zonedToUtc(+y!, +mo!, +da!, +h!, +mi!, zone), allDay: false };
}

function duration(v: string | undefined): number | undefined {
  const m = v?.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return undefined;
  const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
  return m[1] === "-" ? -ms : ms;
}

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// The wall-clock parts of an instant in a zone.
function partsIn(at: Date, zone: string) {
  const f = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" })
      .formatToParts(at)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value]),
  );
  return { y: +f.year!, mo: +f.month!, d: +f.day!, h: +f.hour!, mi: +f.minute!, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(f.weekday!) };
}

type Rule = { freq: string; interval: number; count?: number; until?: Date; byDay?: number[]; byMonthDay?: number[]; unsupported?: string };
function rule(v: string, zone: string, notes: Set<string>): Rule | undefined {
  const kv = Object.fromEntries(v.split(";").map((x) => x.split("=") as [string, string]));
  const freq = kv.FREQ;
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq ?? "")) {
    notes.add(`a repeating event uses FREQ=${String(freq).slice(0, 12)}, which is not supported; only its first occurrence is shown`);
    return undefined;
  }
  const r: Rule = { freq: freq!, interval: Math.max(1, Number(kv.INTERVAL) || 1) };
  if (kv.COUNT) r.count = Math.max(1, Number(kv.COUNT) || 1);
  if (kv.UNTIL) r.until = when({ name: "UNTIL", params: {}, value: kv.UNTIL }, zone, notes)?.at;
  if (kv.BYDAY) {
    const days = kv.BYDAY.split(",").map((d) => d.trim());
    if (days.some((d) => !/^[A-Z]{2}$/.test(d))) {
      r.unsupported = "BYDAY with a position (like 2nd Tuesday)";
    } else r.byDay = days.map((d) => DAYS.indexOf(d)).filter((i) => i >= 0);
  }
  if (kv.BYMONTHDAY) r.byMonthDay = kv.BYMONTHDAY.split(",").map(Number).filter((n) => n >= 1 && n <= 31);
  for (const k of ["BYSETPOS", "BYWEEKNO", "BYYEARDAY", "BYHOUR", "BYMINUTE"]) if (kv[k]) r.unsupported = k;
  if (r.unsupported) notes.add(`a repeating event uses ${r.unsupported}, which is not supported; only its first occurrence is shown`);
  return r;
}

// The start instants of a series that fall before `to`, from its first start, in the event's own zone (so 9:00 stays 9:00 across
// daylight-saving changes).
function occurrences(start: When, r: Rule, zone: string, to: Date): Date[] {
  const out: Date[] = [];
  const base = partsIn(start.at, zone);
  const make = (y: number, mo: number, d: number) => (start.allDay ? zonedToUtc(y, mo, d, 0, 0, zone) : zonedToUtc(y, mo, d, base.h, base.mi, zone));
  const push = (at: Date) => {
    if (at < start.at) return true;
    if (r.until && at > r.until) return false;
    if (at > to) return false;
    out.push(at);
    return !(r.count && out.length >= r.count) && out.length < MAX_OCCURRENCES;
  };
  if (r.unsupported) return [start.at];
  for (let step = 0, guard = 0; guard < 20000; step += r.interval, guard++) {
    if (r.freq === "DAILY") {
      const dt = new Date(Date.UTC(base.y, base.mo - 1, base.d + step));
      if (!push(make(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()))) break;
    } else if (r.freq === "WEEKLY") {
      const days = r.byDay?.length ? [...r.byDay].sort((a, b) => a - b) : [base.wd];
      const weekStart = new Date(Date.UTC(base.y, base.mo - 1, base.d - base.wd + step * 7));
      let go = true;
      for (const wd of days) {
        const dt = new Date(weekStart.getTime() + wd * 86400000);
        if (!push(make(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()))) {
          go = false;
          break;
        }
      }
      if (!go) break;
    } else if (r.freq === "MONTHLY") {
      const m0 = new Date(Date.UTC(base.y, base.mo - 1 + step, 1));
      const y = m0.getUTCFullYear(), mo = m0.getUTCMonth() + 1;
      const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      const days = r.byMonthDay?.length ? r.byMonthDay : [base.d];
      let go = true;
      for (const d of [...days].sort((a, b) => a - b)) {
        if (d > last) continue;
        if (!push(make(y, mo, d))) {
          go = false;
          break;
        }
      }
      if (!go) break;
    } else {
      const y = base.y + step;
      const last = new Date(Date.UTC(y, base.mo, 0)).getUTCDate();
      if (base.d > last) continue;
      if (!push(make(y, base.mo, base.d))) break;
    }
  }
  return out;
}

// Parses a feed and expands it into the events that overlap [from, to], sorted by start.
export function parseCalendar(text: string, from: Date, to: Date, ownerZone = ZONE): ParsedCalendar {
  const notes = new Set<string>();
  const props = lines(text);
  const calZone = props.find((p) => p.name === "X-WR-TIMEZONE")?.value.trim();
  const zone = calZone && validZone(calZone) ? calZone : ownerZone;
  const name = props.find((p) => p.name === "X-WR-CALNAME")?.value;
  const raws: Raw[] = [];
  let cur: Raw | undefined;
  let depth = 0;
  for (const p of props) {
    if (p.name === "BEGIN" && p.value === "VEVENT") {
      cur = { props: [] };
      depth = 0;
      continue;
    }
    if (!cur) continue;
    if (p.name === "BEGIN") depth++;
    else if (p.name === "END" && p.value === "VEVENT" && depth === 0) {
      raws.push(cur);
      cur = undefined;
    } else if (p.name === "END") depth--;
    else if (depth === 0) cur.props.push(p);
  }
  const get = (r: Raw, n: string) => r.props.find((p) => p.name === n);
  const all = (r: Raw, n: string) => r.props.filter((p) => p.name === n);
  // RECURRENCE-ID overrides, by UID and original start instant.
  const overrides = new Map<string, Raw>();
  for (const r of raws) {
    const rid = when(get(r, "RECURRENCE-ID"), zone, notes);
    const uid = get(r, "UID")?.value;
    if (rid && uid) overrides.set(`${uid}|${rid.at.getTime()}`, r);
  }
  const events: CalendarEvent[] = [];
  const emit = (r: Raw, at: Date, length: number, allDay: boolean, recurring: boolean, date?: string) => {
    if (get(r, "STATUS")?.value.toUpperCase() === "CANCELLED") return;
    const end = new Date(at.getTime() + length);
    // The window is [from, to): an event that starts exactly at `to` belongs to the next window.
    if (end <= from || at >= to) return;
    const text = (n: string, max: number) => {
      const v = get(r, n)?.value;
      return v ? unescape(v).trim().slice(0, max) : undefined;
    };
    const transp = get(r, "TRANSP")?.value.trim().toUpperCase();
    const busy = transp === "TRANSPARENT" ? "free" : get(r, "STATUS")?.value.trim().toUpperCase() === "TENTATIVE" ? "tentative" : "busy";
    const url = trustedEventUrl(get(r, "URL")?.value);
    // An all-day event's last day (DTEND is exclusive), when it covers more than one day.
    const lastDay = allDay && date && length > 86400000 ? new Date(Date.parse(`${date}T00:00:00Z`) + Math.round(length / 86400000) * 86400000 - 86400000).toISOString().slice(0, 10) : undefined;
    events.push({
      title: text("SUMMARY", 200) || "(no title)",
      start: allDay && date ? date : at.toISOString(),
      ...(length > 0 && !allDay ? { end: end.toISOString() } : {}),
      ...(lastDay ? { endDate: lastDay } : {}),
      allDay,
      ...(text("LOCATION", 200) ? { location: text("LOCATION", 200) } : {}),
      ...(text("DESCRIPTION", 500) ? { description: text("DESCRIPTION", 500) } : {}),
      recurring,
      busy,
      ...(url ? { url } : {}),
    });
  };
  for (const r of raws) {
    if (get(r, "RECURRENCE-ID")) continue;
    const start = when(get(r, "DTSTART"), zone, notes);
    if (!start) continue;
    const endW = when(get(r, "DTEND"), zone, notes);
    const length = endW ? endW.at.getTime() - start.at.getTime() : (duration(get(r, "DURATION")?.value) ?? (start.allDay ? 86400000 : 0));
    const rrule = get(r, "RRULE");
    const ruleOf = rrule ? rule(rrule.value, zone, notes) : undefined;
    if (!ruleOf) {
      emit(r, start.at, length, start.allDay, false, start.date);
      continue;
    }
    const ex = new Set(all(r, "EXDATE").flatMap((p) => p.value.split(",").map((v) => when({ ...p, value: v }, zone, notes)?.at.getTime()).filter((t): t is number => t !== undefined)));
    const uid = get(r, "UID")?.value;
    const evZone = validZone(get(r, "DTSTART")?.params.TZID) ? get(r, "DTSTART")!.params.TZID! : zone;
    for (const at of occurrences(start, ruleOf, evZone, to)) {
      if (ex.has(at.getTime())) continue;
      const o = uid ? overrides.get(`${uid}|${at.getTime()}`) : undefined;
      if (o) {
        const os = when(get(o, "DTSTART"), zone, notes) ?? { at, allDay: start.allDay };
        const oe = when(get(o, "DTEND"), zone, notes);
        emit(o, os.at, oe ? oe.at.getTime() - os.at.getTime() : length, os.allDay, true, os.date);
        continue;
      }
      const p = partsIn(at, evZone);
      emit(r, at, length, start.allDay, true, start.allDay ? `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}` : undefined);
    }
  }
  events.sort((a, b) => (a.allDay && a.start.length === 10 ? zonedToUtc(+a.start.slice(0, 4), +a.start.slice(5, 7), +a.start.slice(8, 10), 0, 0, zone).getTime() : Date.parse(a.start)) - (b.allDay && b.start.length === 10 ? zonedToUtc(+b.start.slice(0, 4), +b.start.slice(5, 7), +b.start.slice(8, 10), 0, 0, zone).getTime() : Date.parse(b.start)));
  return { ...(name ? { name: unescape(name).slice(0, 100) } : {}), zone, events, notes: [...notes] };
}

// One event as a line in the owner's zone: "Sat, Nov 28, 10:00 AM - 11:00 AM: Family session (Duvall Park)".
export function eventLine(e: CalendarEvent, zone = ZONE): string {
  const day = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: e.allDay ? "UTC" : zone, weekday: "short", month: "short", day: "numeric" }).format(e.allDay ? new Date(`${iso}T00:00:00Z`) : new Date(iso));
  const time = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  const when = e.allDay ? `${day(e.start)}, all day` : `${day(e.start)}, ${time(e.start)}${e.end ? ` - ${time(e.end)}` : ""}`;
  return `${when}: ${e.title}${e.location ? ` (${e.location})` : ""}${e.recurring ? " [repeats]" : ""}`;
}

type Fetch = typeof fetch;

export type CalendarSourceEntry = { id: string; label: string; url: string; managed: "server" | "self"; isDefault: boolean };
export type CalendarSource = () => CalendarSourceEntry[];

// Which calendars a request means: all of them, the default, or one by label (any case).
export function pickCalendars(all: CalendarSourceEntry[], which?: string | string[]): CalendarSourceEntry[] {
  if (Array.isArray(which)) {
    const names = which.map((n) => n.trim()).filter(Boolean);
    if (!names.length) return all;
    const out: CalendarSourceEntry[] = [];
    for (const n of names) for (const c of pickCalendars(all, n)) if (!out.includes(c)) out.push(c);
    return out;
  }
  const w = which?.trim().toLowerCase();
  if (!w || w === "all") return all;
  if (w === "default") return all.filter((c) => c.isDefault);
  const hit = all.filter((c) => c.label.toLowerCase() === w);
  if (!hit.length) throw new Error(`There is no calendar called "${which!.slice(0, 40)}". Calendars: ${all.map((c) => `${c.label}${c.isDefault ? " (default)" : ""}`).join(", ")}.`);
  return hit;
}

// The calendar port: reads every connected calendar (each cached 5 minutes), merges their events with each event's calendar
// label, and answers the tools and the integrations page. One calendar failing does not hide the others.
export function calendarReader(source: CalendarSource, o: { fetch?: Fetch; now?: () => Date; zone?: string } = {}) {
  const http = o.fetch ?? fetch;
  const now = o.now ?? (() => new Date());
  const zone = o.zone ?? ZONE;
  const cache = new Map<string, { text: string; at: number }>();
  const errors = new Map<string, { at: string; detail: string }>();
  let lastOk: string | undefined;

  async function download(url: string): Promise<string> {
    const res = await http(url, { redirect: "error", signal: AbortSignal.timeout(FETCH_MS), headers: { accept: "text/calendar" } });
    if (res.status === 404 || res.status === 403 || res.status === 401) throw new Error(`the calendar address was refused (HTTP ${res.status}); it may have been reset in the calendar's settings`);
    if (!res.ok) throw new Error(`the calendar server answered HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BYTES) throw new Error("the calendar is larger than 5 MB");
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new Error("the calendar is larger than 5 MB");
    if (!/BEGIN:VCALENDAR/.test(text.slice(0, 2000))) throw new Error("the address did not return a calendar (no BEGIN:VCALENDAR)");
    return text;
  }

  // One calendar's feed: cached for 5 minutes; a failed refresh falls back to the last good copy, marked stale.
  async function feed(c: CalendarSourceEntry): Promise<{ text: string; stale?: string }> {
    const t = now().getTime();
    const hit = cache.get(c.url);
    if (hit && t - hit.at < CACHE_MS) return { text: hit.text };
    try {
      const text = await download(c.url);
      cache.set(c.url, { text, at: t });
      errors.delete(c.id);
      lastOk = now().toISOString();
      return { text };
    } catch (err) {
      const detail = err instanceof Error ? err.message : "the calendar could not be read";
      errors.set(c.id, { at: now().toISOString(), detail });
      if (hit) return { text: hit.text, stale: `${c.label}: the latest refresh failed (${detail}); using the copy from ${new Date(hit.at).toISOString()}` };
      throw new Error(detail);
    }
  }

  async function events(fromDay: Date, days: number, which?: string | string[]) {
    const all = source();
    if (!all.length) throw new Error("No calendar is connected. The owner can connect one on the Integrations page.");
    const picked = pickCalendars(all, which);
    const to = new Date(fromDay.getTime() + days * 86400000);
    const notes: string[] = [];
    const stale: string[] = [];
    const failed: string[] = [];
    // Which calendars were stale or unread, by the calendar's own id (never by parsing the message text, so a label that is a
    // prefix of another, or an error raised while parsing, is still put on the right calendar).
    const staleIds = new Set<string>();
    const failedIds = new Set<string>();
    const merged: CalendarEvent[] = [];
    await Promise.all(
      picked.map(async (c) => {
        // Parse into locals first, so a calendar that fails part-way adds no events and is counted as unread, never as read.
        try {
          const f = await feed(c);
          const parsed = parseCalendar(f.text, fromDay, to, zone);
          if (f.stale) {
            stale.push(f.stale);
            staleIds.add(c.id);
          }
          for (const n of parsed.notes) notes.push(`${c.label}: ${n}`);
          for (const e of parsed.events) merged.push({ ...e, calendar: c.label, calendarKey: calendarKeyOf(c.url) });
        } catch (err) {
          failedIds.add(c.id);
          failed.push(`${c.label}: ${err instanceof Error && err.message ? err.message : "could not be read"}`);
        }
      }),
    );
    if (failed.length === picked.length) throw new Error(failed.join("; "));
    const key = (e: CalendarEvent) => (e.allDay && e.start.length === 10 ? zonedToUtc(+e.start.slice(0, 4), +e.start.slice(5, 7), +e.start.slice(8, 10), 0, 0, zone).getTime() : Date.parse(e.start));
    merged.sort((a, b) => key(a) - key(b));
    return {
      calendars: picked.map((c) => ({ label: c.label, default: c.isDefault, key: calendarKeyOf(c.url), provider: providerOf(c.url) })),
      // Which picked calendars were read from a stale copy or not at all, by label and by opaque key (the plain-language reasons
      // are in stale/failed). Tracked by calendar identity, not by matching label text.
      staleLabels: picked.filter((c) => staleIds.has(c.id)).map((c) => c.label),
      failedLabels: picked.filter((c) => failedIds.has(c.id)).map((c) => c.label),
      staleKeys: picked.filter((c) => staleIds.has(c.id)).map((c) => calendarKeyOf(c.url)),
      failedKeys: picked.filter((c) => failedIds.has(c.id)).map((c) => calendarKeyOf(c.url)),
      events: merged,
      notes,
      ...(stale.length ? { stale: stale.join("; ") } : {}),
      ...(failed.length ? { failed } : {}),
    };
  }

  return {
    // Checks an address without saving it: the calendar's own name and the next 3 events from now.
    async test(url: string) {
      const text = await download(url);
      const parsed = parseCalendar(text, now(), new Date(now().getTime() + 366 * 86400000), zone);
      return { name: parsed.name, next: parsed.events.slice(0, 3).map((e) => eventLine(e, zone)), count: parsed.events.length, notes: parsed.notes };
    },
    events,
    // The connected calendars as results are bound to them: label, opaque key and provider; never an address.
    identities: () => source().map((c) => ({ label: c.label, key: calendarKeyOf(c.url), provider: providerOf(c.url), default: c.isDefault })),
    // Which calendars have failed to read lately (for the page), by id.
    problems: () => new Map(errors),
    forget() {
      cache.clear();
      errors.clear();
      lastOk = undefined;
    },
    status(): PortStatus {
      const all = source();
      const at = now().toISOString();
      // Not connected is a choice, not a fault: "mock" (no alerts), and the model is told it has no calendar.
      if (!all.length) return { port: "calendar", state: "mock", impl: "none", detail: "No calendar is connected, so you know nothing about the owner's schedule from it. The owner can connect one on the Integrations page.", verifiedAt: at };
      const names = all.map((c) => `${c.label}${c.isDefault ? " (default)" : ""}${c.managed === "server" ? " [server]" : ""}`).join(", ");
      const bad = all.filter((c) => errors.has(c.id));
      if (bad.length) {
        const first = errors.get(bad[0]!.id)!;
        return { port: "calendar", state: bad.length === all.length && !lastOk ? "down" : "degraded", impl: "ics", detail: `Calendars ${names}, read-only. Not readable: ${bad.map((c) => `${c.label} (${errors.get(c.id)!.detail})`).join("; ")}.`, verifiedAt: first.at };
      }
      // Used on demand: an epoch verifiedAt until the first read means "not used yet", never stale or broken.
      return { port: "calendar", state: "live", impl: "ics", detail: `Calendars ${names}, read-only.${lastOk ? ` Last read ${lastOk}.` : " Not read yet in this process."}`, verifiedAt: lastOk ?? new Date(0).toISOString() };
    },
  };
}
export type CalendarReader = ReturnType<typeof calendarReader>;
