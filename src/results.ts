import { all, first, frontmatter, sections } from "./sidebar.ts";
import type { Frontmatter } from "./sidebar.ts";
import { setFrontmatter, sha, splitFrontmatter } from "./vault/edit.ts";
import type { VaultEdit } from "./vault/edit.ts";
import { ZONE } from "./time.ts";

// The vault's results layer (vault AGENTS.md section 8, System/priority.md, System/conventions.md), as pure functions over a snapshot
// of the notes (path -> text). Nothing here reads a disk, a clock other than the `now` it is given, git, a model or the network, and
// nothing here writes: each routine returns the vault edits it wants, which the caller sends through the normal vault write pipeline
// (src/vault/clone.ts), where the policy in src/vault/edit.ts decides direct, proposal or refused.
//
// Truthfulness (AGENTS.md section 5): nothing is invented. A value with no evidence is carried and asked about, never filled in. Hours
// spent are not recorded anywhere, so they are left empty. A commitment counts as done only when it links a task note whose status is
// `done`. Starting, parking or stopping a project, and anything about goals, targets and stop rules, is returned as a decision for
// Rai, never as a direct edit.

export type Notes = ReadonlyMap<string, string>;

// ---- dates ---------------------------------------------------------------------------------------------------------------------

const DAY = 86_400_000;
const utc = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => iso(utc(d) + n * DAY);
export const localDate = (at: Date, zone = ZONE) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
// 1 = Monday … 7 = Sunday.
export const weekday = (d: string) => new Date(utc(d)).getUTCDay() || 7;
export const mondayOf = (d: string) => addDays(d, 1 - weekday(d));
// The ISO 8601 week of a date, as the vault writes it (2026-W51).
export function isoWeek(d: string): string {
  const thursday = utc(mondayOf(d)) + 3 * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY)) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateOf = (v: string) => (ISO_DATE.test(v) ? v : "");

// ---- reading the vault ---------------------------------------------------------------------------------------------------------

const linkIds = (s: string): string[] => [...s.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)].map((m) => m[1]!.split("/").pop()!.trim());
const cell = (s: string) => s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
const idOfPath = (p: string) => p.split("/").pop()!.replace(/\.md$/, "");
const titleOf = (path: string, data: Frontmatter) => first(data.aliases) || idOfPath(path);
const num = (v: string): number | null => (v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

export type TaskNote = { path: string; id: string; title: string; status: string; priority: number; project: string; kind: string; due: string; scheduled: string; followUp: string; estimate: string; completed: string; promisedTo: string; waitingOn: string };
export type ProjectNote = {
  path: string; id: string; title: string; status: string; queue: number | null; updated: string;
  measure: string; baseline: string; goal: string; current: string; target: string; lead: string; leadTarget: string; hoursWeek: string; stopBy: string;
  missing: string[]; resumeLines: number; text: string;
};
export type CycleNote = { path: string; id: string; status: string; start: string; end: string; text: string; outcomes: string[] };
export type Commitment = { text: string; task?: string; project?: string };
export type NowNote = { text: string; week: string; capacity: number | null; commitments: Commitment[]; questions: string[]; notNow: string[] };

const OPEN = new Set(["next", "scheduled", "waiting"]);

export function tasksOf(notes: Notes): TaskNote[] {
  const out: TaskNote[] = [];
  for (const [path, text] of notes) {
    if (!/^Tasks\/[^/]+\.md$/.test(path)) continue;
    const { data } = frontmatter(text);
    if (first(data.type) !== "task") continue;
    out.push({
      path, id: idOfPath(path), title: titleOf(path, data), status: first(data.status).toLowerCase(), priority: num(first(data.priority)) ?? 3,
      project: linkIds(all(data.project).join(" "))[0] ?? "", kind: first(data.kind), due: dateOf(first(data.due)), scheduled: dateOf(first(data.scheduled)),
      followUp: dateOf(first(data.follow_up)), estimate: first(data.estimate), completed: dateOf(first(data.completed)), promisedTo: first(data.promised_to), waitingOn: first(data.waiting_on),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const sectionLines = (text: string, name: string): string[] | undefined => sections(frontmatter(text).body).find((s) => s.heading.toLowerCase().startsWith(name.toLowerCase()))?.lines;

export function projectsOf(notes: Notes): ProjectNote[] {
  const out: ProjectNote[] = [];
  for (const [path, text] of notes) {
    if (!/^Projects\/([^/]+\/)?[^/]+\.md$/.test(path)) continue;
    const { data } = frontmatter(text);
    if (first(data.type) !== "project") continue;
    const f = (k: string) => first(data[k]);
    const stopRule = (sectionLines(text, "Stop rule") ?? []).join("").trim();
    const missing: string[] = ["measure", "goal", "target", "stop_by"].filter((k) => !f(k));
    if (!stopRule) missing.push("stop rule");
    out.push({
      path, id: idOfPath(path), title: titleOf(path, data), status: f("status").toLowerCase(), queue: num(f("queue")), updated: dateOf(f("updated")),
      measure: f("measure"), baseline: f("baseline"), goal: f("goal"), current: f("current"), target: dateOf(f("target")), lead: f("lead"), leadTarget: f("lead_target"), hoursWeek: f("hours_week"), stopBy: dateOf(f("stop_by")),
      missing, resumeLines: (sectionLines(text, "Resume here") ?? []).filter((l) => l.trim()).length, text,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// The cycle with `status: active` (the newest by start date if the vault ever holds two), and the newest draft.
export function cyclesOf(notes: Notes): { active?: CycleNote; draft?: CycleNote } {
  const list: CycleNote[] = [];
  for (const [path, text] of notes) {
    if (!/^Cycles\/\d{4}-\d{2}-\d{2}\.md$/.test(path)) continue;
    const { data } = frontmatter(text);
    if (first(data.type) !== "cycle") continue;
    const rows = (sectionLines(text, "Outcomes") ?? []).filter((l) => /^\|\s*\d+\s*\|/.test(l));
    list.push({ path, id: idOfPath(path), status: first(data.status).toLowerCase(), start: dateOf(first(data.start)), end: dateOf(first(data.end)), text, outcomes: rows.map((r) => linkIds(r)[0] ?? "") });
  }
  list.sort((a, b) => b.id.localeCompare(a.id));
  return { active: list.find((c) => c.status === "active"), draft: list.find((c) => c.status === "draft") };
}

const numbered = (lines: string[]): string[] => lines.map((l) => /^\s*\d+[.)]\s+(.*\S)\s*$/.exec(l)?.[1]).filter((x): x is string => Boolean(x));
const bullets = (lines: string[]): string[] => lines.map((l) => /^\s*[-*]\s+(.*\S)\s*$/.exec(l)?.[1]).filter((x): x is string => Boolean(x));

function commitmentsIn(lines: string[], notes: Notes): Commitment[] {
  const at = lines.findIndex((l) => /^commitments\b/i.test(l.trim()));
  const items = numbered(at < 0 ? lines : lines.slice(at + 1));
  return items.map((text) => {
    const ids = linkIds(text);
    const task = ids.find((i) => notes.has(`Tasks/${i}.md`));
    const project = ids.find((i) => notes.has(`Projects/${i}.md`));
    return { text, ...(task ? { task } : {}), ...(project ? { project } : {}) };
  });
}

export function nowOf(notes: Notes): NowNote | undefined {
  const text = notes.get("now.md");
  if (text === undefined) return undefined;
  const { data } = frontmatter(text);
  return {
    text, week: first(data.week), capacity: num(first(data.capacity_hours)),
    commitments: commitmentsIn(sectionLines(text, "This week") ?? [], notes),
    questions: numbered(sectionLines(text, "Questions for Rai") ?? []),
    notNow: bullets(sectionLines(text, "Not now") ?? []),
  };
}

// Sets a front matter date as the vault writes dates: bare (`updated: 2026-12-14`), which is what scripts/check.sh and Obsidian's date
// type read. setFrontmatter quotes anything YAML could misread, dates included, so the line is then rewritten bare.
export function setDate(text: string, key: string, date: string): string {
  return setFrontmatter(text, key, date).replace(new RegExp(`^${key}: "${date}"$`, "m"), `${key}: ${date}`);
}

// What is in play: the active cycle's outcomes when a cycle is active; otherwise the active projects, but only while they respect the
// limit of 3 (with more than 3 marked active, "active" does not say what is in play, and nothing is assumed).
export function inPlay(projects: ProjectNote[], cycle: CycleNote | undefined): ProjectNote[] {
  const active = projects.filter((p) => p.status === "active");
  if (cycle) return cycle.outcomes.map((id) => active.find((p) => p.id === id)).filter((p): p is ProjectNote => Boolean(p));
  return active.length <= 3 ? active : [];
}

// ---- evidence for `current` -----------------------------------------------------------------------------------------------------

// A project's `current` is updated only from a dated line that states it: `- 2026-12-15 current: 2 (two paying customers)` in the
// project's Log section, or in the Notes of one of its task notes. The newest such line wins. No such line means no update.
const CURRENT_LINE = /^\s*[-*]\s+(\d{4}-\d{2}-\d{2})\b.*?\bcurrent:\s*([^\s(;,]+)/i;
export function currentEvidence(p: ProjectNote, tasks: TaskNote[], notes: Notes): { value: string; date: string; source: string } | undefined {
  let best: { value: string; date: string; source: string } | undefined;
  const scan = (lines: string[] | undefined, source: string) => {
    for (const l of lines ?? []) {
      const m = CURRENT_LINE.exec(l);
      if (m && (!best || m[1]! >= best.date)) best = { value: m[2]!, date: m[1]!, source };
    }
  };
  scan(sectionLines(p.text, "Log"), `[[${p.id}]] Log`);
  for (const t of tasks) if (t.project === p.id) scan(sectionLines(notes.get(t.path)!, "Notes"), `[[${t.id}]] Notes`);
  return best;
}

// ---- the daily plan ---------------------------------------------------------------------------------------------------------------

const HOURS: Record<string, number> = { "15m": 0.25, "30m": 0.5, "1h": 1, "2h": 2, "4h": 4, "1d": 4 };
export const DEFAULT_DAY_HOURS = 4;
export const MUST_MAX = 3;
export const SHOULD_MAX = 5;
const byUrgency = (a: TaskNote, b: TaskNote) => a.priority - b.priority || (a.due || "9999").localeCompare(b.due || "9999") || (a.scheduled || "9999").localeCompare(b.scheduled || "9999") || a.id.localeCompare(b.id);
const taskLine = (t: TaskNote, why: string) => `[[${t.id}|${t.title.replace(/[|\]]/g, " ")}]] (P${t.priority}${t.due ? `, due ${t.due}` : ""}${t.estimate ? `, ${t.estimate}` : ""}) ${why}`;

export type DayPlan = { date: string; hours: number; basis: string; must: string[]; should: string[]; chase: string[]; carried: number };

// System/priority.md "Daily plan algorithm": overdue and due-today first, then this week's commitments; at most 3 musts (P1/P2) and 5
// shoulds; one next action per active project; chase waiting items whose follow-up has come; fit the day's hours, dropping shoulds
// from the bottom. Nothing is rescheduled and no due date is moved.
export function planDay(notes: Notes, today: string): DayPlan {
  const tasks = tasksOf(notes);
  const now = nowOf(notes);
  const open = tasks.filter((t) => OPEN.has(t.status));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const thisWeek = now && now.week === isoWeek(today);
  const capacity = thisWeek ? now!.capacity : null;
  const hours = capacity === null ? DEFAULT_DAY_HOURS : Math.round(((capacity * 0.8) / 5) * 10) / 10;
  const basis = capacity === null ? "no capacity set for this week, so the default of 4" : `${capacity} h this week × 80% ÷ 5 days`;

  const picked = new Set<string>();
  const must: TaskNote[] = [];
  const should: TaskNote[] = [];
  const why = new Map<string, string>();
  const take = (list: TaskNote[], t: TaskNote, max: number, reason: string) => {
    if (picked.has(t.id) || list.length >= max) return;
    picked.add(t.id);
    list.push(t);
    why.set(t.id, reason);
  };
  const urgent = open.filter((t) => t.status !== "waiting" && t.due && t.due <= today).sort(byUrgency);
  const week = thisWeek ? now!.commitments : [];
  // Musts come from this week's commitments first, then overdue and due-today P1/P2 items. A commitment with no task note is listed as
  // written; one whose task is done, dropped or waiting is not a must.
  const loose: string[] = [];
  for (const c of week) {
    const t = c.task ? byId.get(c.task) : undefined;
    if (t && OPEN.has(t.status) && t.status !== "waiting") take(must, t, MUST_MAX, "this week's commitment");
    else if (!c.task && must.length + loose.length < MUST_MAX) loose.push(`${c.text} (this week's commitment; no task note)`);
  }
  for (const t of urgent) if (t.priority <= 2) take(must, t, MUST_MAX - loose.length, t.due < today ? "overdue" : "due today");
  for (const t of urgent) take(should, t, SHOULD_MAX, t.due < today ? "overdue" : "due today");
  for (const p of inPlay(projectsOf(notes), cyclesOf(notes).active)) {
    const next = open.filter((t) => t.project === p.id && t.status !== "waiting" && !picked.has(t.id)).sort(byUrgency)[0];
    if (next && !must.concat(should).some((t) => t.project === p.id)) take(should, next, SHOULD_MAX, `next action on [[${p.id}]]`);
  }
  for (const t of open.filter((x) => x.scheduled === today && x.status !== "waiting").sort(byUrgency)) take(should, t, SHOULD_MAX, "scheduled today");

  // Fit the day: musts stay, and so does anything overdue or due today (a real deadline is not dropped to make the day fit); any other
  // should is kept, in order, only while the estimates still fit the hours. Unestimated items count as 0.
  const est = (t: TaskNote) => HOURS[t.estimate] ?? 0;
  let total = must.reduce((s, t) => s + est(t), 0);
  const fits: TaskNote[] = [];
  for (const t of should) {
    if (!(t.due && t.due <= today) && total + est(t) > hours) continue;
    total += est(t);
    fits.push(t);
  }
  const carried = should.length - fits.length;
  const short = (x: string) => (x.length > 60 ? `${x.slice(0, 59)}…` : x);
  const chase = open.filter((t) => t.status === "waiting" && t.followUp && t.followUp <= today).sort(byUrgency).slice(0, 5).map((t) => `Chase ${short(t.waitingOn) || "the other side"}: [[${t.id}|${t.title.replace(/[|\]]/g, " ")}]] (follow-up ${t.followUp})`);
  return { date: today, hours, basis, must: [...loose, ...must.map((t) => taskLine(t, why.get(t.id)!))], should: fits.map((t) => taskLine(t, why.get(t.id)!)), chase, carried };
}

export function todaySection(plan: DayPlan): string[] {
  const out = [`Plan for ${plan.date} (${DAYS[weekday(plan.date) - 1]}): about ${plan.hours} focused hours (${plan.basis}).`];
  if (!plan.must.length && !plan.should.length && !plan.chase.length) return [...out, "- Nothing planned: no open commitment this week, nothing due, and no next action on an active project."];
  if (plan.must.length) out.push("Must:", ...plan.must.map((l, i) => `${i + 1}. ${l}`));
  if (plan.should.length) out.push("Should:", ...plan.should.map((l) => `- ${l}`));
  if (plan.chase.length) out.push("Chase:", ...plan.chase.map((l) => `- ${l}`));
  if (plan.carried) out.push(`${plan.carried} more item(s) did not fit today's hours and stay \`next\`.`);
  return out;
}

// Replaces the lines of one `## ` section of a note's body (the heading line is kept). Undefined when the section is not there.
export function replaceSection(text: string, name: string, lines: string[]): string | undefined {
  const all = text.split("\n");
  const start = all.findIndex((l) => /^## /.test(l) && l.slice(3).trim().toLowerCase().startsWith(name.toLowerCase()));
  if (start < 0) return undefined;
  let end = all.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  if (end < 0) end = all.length;
  const tail = all.slice(end);
  return [...all.slice(0, start + 1), ...lines, ...(tail.length ? ["", ...tail] : [""])].join("\n");
}

export type RoutineResult = {
  routine: "weekly-review" | "daily-plan";
  // Direct edits, in the order they are to be applied in one commit. Empty when nothing would change.
  edits: VaultEdit[];
  // What Rai must decide. Protected changes ride here (with the exact edit when one edit expresses the decision), never in `edits`.
  decisions: Decision[];
  // One plain-text message for Rai (the notification), and a one-line commit summary.
  message: string;
  summary: string;
  skipped?: string;
};
export type Decision = { kind: "capacity" | "start" | "park" | "target" | "limit" | "cycle" | "incomplete" | "current"; project?: string; text: string; edit?: VaultEdit };

// The daily routine: rewrites `## Today` in now.md (and `updated`), and fills an empty `## Plan` section of today's journal note when
// that note already exists. It never creates a journal note and never touches Rai's prose.
export function dailyPlan(notes: Notes, at: Date, zone = ZONE): RoutineResult {
  const today = localDate(at, zone);
  const base: RoutineResult = { routine: "daily-plan", edits: [], decisions: [], message: "", summary: `daily plan for ${today}` };
  const text = notes.get("now.md");
  if (text === undefined) return { ...base, skipped: "now.md does not exist in the vault; the daily plan has nowhere to go." };
  if (text.includes("\r")) return { ...base, skipped: "now.md uses CRLF line endings; it was left alone." };
  const lines = todaySection(planDay(notes, today));
  const replaced = replaceSection(text, "Today", lines);
  if (replaced === undefined) return { ...base, skipped: "now.md has no `## Today` section; it was left alone." };
  const unchangedPlan = replaced === text;
  const next = unchangedPlan ? text : setDate(replaced, "updated", today);
  const edits: VaultEdit[] = [];
  if (next !== text) edits.push({ op: "rewrite_note", path: "now.md", expectSha: sha(text), text: next });
  const journal = `Journal/${today}.md`;
  const jt = notes.get(journal);
  if (jt !== undefined && !jt.includes("\r")) {
    const plan = sectionLines(jt, "Plan");
    const heading = jt.split("\n").find((l) => /^#{1,6} +plan\b/i.test(l));
    if (plan && heading && !plan.some((l) => l.trim())) edits.push({ op: "append_section", path: journal, heading: heading.trim(), text: lines.join("\n") });
  }
  return { ...base, edits, message: lines.join("\n") };
}

// ---- the weekly review ------------------------------------------------------------------------------------------------------------

const NOW_MAX_BYTES = 8 * 1024;
export const COMMITMENTS_MAX = 4;
export const QUESTIONS_MAX = 7;
const yesNo = (b: boolean) => (b ? "yes" : "no");

type Scored = Commitment & { done: boolean; evidence: string };

function scoreCommitments(list: Commitment[], tasks: Map<string, TaskNote>): Scored[] {
  return list.map((c) => {
    const t = c.task ? tasks.get(c.task) : undefined;
    if (!t) return { ...c, done: false, evidence: "not linked to a task note, so ORBIT cannot verify it; Rai to confirm" };
    if (t.status === "done") return { ...c, done: true, evidence: `[[${t.id}]] is \`done\`${t.completed ? ` (completed ${t.completed})` : ""}` };
    return { ...c, done: false, evidence: `[[${t.id}]] is \`${t.status || "unset"}\`` };
  });
}

// The weekly routine (AGENTS.md section 8 "Weekly"). Run on a day in week W it writes Reviews/<W>.md, which scores week W-1 and
// plans week W. It is idempotent: when the review note for W already exists it does nothing.
export function weeklyReview(notes: Notes, at: Date, zone = ZONE): RoutineResult {
  const today = localDate(at, zone);
  const week = isoWeek(today);
  const monday = mondayOf(today);
  const prev = isoWeek(addDays(monday, -7));
  const reviewPath = `Reviews/${week}.md`;
  const base: RoutineResult = { routine: "weekly-review", edits: [], decisions: [], message: "", summary: `weekly review ${week}` };
  if (notes.has(reviewPath)) return { ...base, skipped: `${reviewPath} already exists; the review for ${week} was already written.` };
  const now = nowOf(notes);
  if (!now) return { ...base, skipped: "now.md does not exist in the vault; the review was not written." };
  if (now.text.includes("\r")) return { ...base, skipped: "now.md uses CRLF line endings; the review was not written." };

  const tasks = tasksOf(notes);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const projects = projectsOf(notes);
  const active = projects.filter((p) => p.status === "active");
  const { active: cycle, draft } = cyclesOf(notes);
  const decisions: Decision[] = [];
  const edits: VaultEdit[] = [];
  const questions: string[] = [];

  // Last week's commitments: now.md when it still describes last week, else the last review's "Next week" list.
  const prevReview = notes.get(`Reviews/${prev}.md`);
  const lastCommitments = now.week === prev ? now.commitments : prevReview ? commitmentsIn(sectionLines(prevReview, "Next week") ?? [], notes) : [];
  const scored = scoreCommitments(lastCommitments, taskById);
  const made = scored.length;
  const done = scored.filter((c) => c.done).length;
  const score = made ? `${done}/${made}` : "";
  const lastCapacity = now.week === prev ? now.capacity : num(prevReview ? first(frontmatter(prevReview).data.capacity_planned) : "");

  // `current` on each active project, from evidence only.
  const currentNow = new Map<string, string>();
  const currentNote = new Map<string, string>();
  for (const p of active) {
    const ev = currentEvidence(p, tasks, notes);
    if (ev && ev.value !== p.current) {
      if (!p.text.includes("\r")) edits.push({ op: "set_frontmatter", path: p.path, key: "current", value: num(ev.value) ?? ev.value });
      currentNow.set(p.id, ev.value);
      currentNote.set(p.id, `updated from ${ev.source}, ${ev.date}`);
    } else {
      currentNow.set(p.id, p.current);
      currentNote.set(p.id, ev ? `unchanged (${ev.source}, ${ev.date})` : "no evidence line since the last value; carried");
      if (!ev && p.measure && inPlay(projects, cycle).some((x) => x.id === p.id)) decisions.push({ kind: "current", project: p.id, text: `What is "${p.measure}" for [[${p.id}]] now? No dated \`current:\` line in its Log, so the number was carried${p.current ? ` at ${p.current}` : " empty"}.` });
    }
  }

  // Stop rules and targets (portfolio rule 6: no silent extensions).
  const stopLines: string[] = [];
  for (const p of active) {
    const reached = p.goal !== "" && currentNow.get(p.id) === p.goal;
    const hit = [p.target && p.target <= today ? `target ${p.target}` : "", p.stopBy && p.stopBy <= today ? `stop_by ${p.stopBy}` : ""].filter(Boolean);
    if (hit.length && !reached) {
      const text = `[[${p.id}]] is at or past ${hit.join(" and ")} with ${p.measure || "its measure"} at ${currentNow.get(p.id) || "no recorded value"} (goal ${p.goal || "not set"}). Decide one: ship what exists, cut scope, set a new date with a new stop rule, or stop.`;
      stopLines.push(text);
      decisions.push({ kind: "target", project: p.id, text });
    } else if (hit.length && reached) stopLines.push(`[[${p.id}]] reached its goal (${p.goal}); mark it done at this review if Rai agrees.`);
  }

  // Portfolio: the limit, incomplete active projects, a free slot.
  const start: string[] = [];
  const park: string[] = [];
  if (!cycle) {
    const text = `No cycle is active${draft ? ` (draft: [[${draft.id}]])` : ""}, so there are no outcomes to score. Rai chooses up to 3 outcomes and activates the cycle.`;
    decisions.push({ kind: "cycle", text });
    if (!draft || !now.questions.some((q) => q.includes(`[[${draft.id}]]`))) questions.push(text);
  }
  if (active.length > 3) {
    const text = `${active.length} projects are \`active\`; the limit is 3. Rai chooses which ${active.length - 3} to park; ORBIT then proposes each status change for confirmation.`;
    park.push(text);
    decisions.push({ kind: "limit", text });
  }
  const playing = inPlay(projects, cycle);
  const asked = (p: ProjectNote) => now.questions.some((q) => q.includes(`[[${p.id}]]`) || q.toLowerCase().includes(p.title.toLowerCase()));
  for (const p of playing.filter((x) => x.missing.length)) {
    const text = `[[${p.id}]] is ${cycle ? "a cycle outcome" : "active"} but has no ${p.missing.join(", ")}. What are they? ORBIT does not invent them.`;
    decisions.push({ kind: "incomplete", project: p.id, text });
    // Not asked twice: a question already open in now.md about this project stands.
    if (!asked(p)) questions.push(text);
  }
  const queue = projects.filter((p) => p.queue !== null && (p.status === "paused" || p.status === "idea")).sort((a, b) => a.queue! - b.queue! || a.id.localeCompare(b.id));
  if (cycle && active.length < 3 && queue[0]) {
    const p = queue[0];
    const text = `A slot is free (${active.length} of 3 active) and [[${p.id}]] is first in the queue. Start it?${p.missing.length ? ` It still needs: ${p.missing.join(", ")}.` : ""}`;
    start.push(text);
    decisions.push({ kind: "start", project: p.id, text, ...(p.text.includes("\r") ? {} : { edit: { op: "set_frontmatter" as const, path: p.path, key: "status", value: "active" } }) });
  }
  for (const p of active) {
    if (cycle && !cycle.outcomes.includes(p.id) && active.length <= 3) {
      const text = `[[${p.id}]] is active but is not an outcome of [[${cycle.id}]]. Park it, or add it to the cycle's Outcomes?`;
      park.push(text);
      decisions.push({ kind: "park", project: p.id, text, ...(p.text.includes("\r") ? {} : { edit: { op: "set_frontmatter" as const, path: p.path, key: "status", value: "paused" } }) });
    }
  }

  // Next week: capacity and commitments.
  const planned = now.week === week;
  const capacity = planned && now.capacity !== null ? now.capacity : null;
  const carriedCapacity = capacity === null ? lastCapacity : null;
  const capacityLine =
    capacity !== null
      ? `Capacity: ${capacity} focused hours (set by Rai). Plan to about ${Math.round(capacity * 0.8 * 10) / 10} (80%).`
      : carriedCapacity !== null
        ? `Capacity: ${carriedCapacity} focused hours (carried) from ${prev}. Rai, how many focused hours do you expect this week?`
        : "Capacity: not set. Rai, how many focused hours do you expect this week?";
  if (capacity === null) decisions.push({ kind: "capacity", text: carriedCapacity !== null ? `How many focused hours this week? Carrying ${carriedCapacity} from ${prev} until you say.` : "How many focused hours do you expect this week? None is set, so days are planned at the default of 4." });

  let commitments: string[];
  if (planned && now.commitments.length) commitments = now.commitments.map((c) => c.text);
  else {
    const carry = scored.filter((c) => !c.done).map((c) => c.text);
    const fresh: string[] = [];
    const open = tasks.filter((t) => OPEN.has(t.status) && t.status !== "waiting");
    for (const p of playing) {
      if (carry.some((c) => linkIds(c).includes(p.id) || linkIds(c).some((i) => taskById.get(i)?.project === p.id))) continue;
      const next = open.filter((t) => t.project === p.id).sort(byUrgency)[0];
      if (next) fresh.push(`[[${next.id}|${next.title.replace(/[|\]]/g, " ")}]] for [[${p.id}]] (suggested: its top open task)`);
    }
    commitments = [...carry, ...fresh];
  }
  const cut = commitments.slice(COMMITMENTS_MAX);
  commitments = commitments.slice(0, COMMITMENTS_MAX);

  // The review note.
  const scoreRows = (cycle ? cycle.outcomes.map((id) => projects.find((p) => p.id === id)).filter((p): p is ProjectNote => Boolean(p)) : []).map(
    (p) => `| [[${p.id}]] | ${cell(p.measure)} | ${cell(p.baseline)} | ${cell(p.current)} | ${cell(currentNow.get(p.id) ?? p.current)} | ${cell(p.goal)} | ${p.target} | not recorded / ${cell(p.leadTarget)} | not given (${cell(currentNote.get(p.id) ?? "not an active project")}) |`,
  );
  const openByProject = (id: string) => tasks.some((t) => t.project === id && OPEN.has(t.status) && t.status !== "waiting");
  const stale = addDays(today, -14);
  const activeRows = active.map((p) => `| [[${p.id}]] | not recorded | ${yesNo(openByProject(p.id))} | ${p.resumeLines === 0 ? "no (empty)" : p.resumeLines > 10 ? `no (${p.resumeLines} lines; the limit is 10)` : p.updated && p.updated < stale ? `unclear (note last updated ${p.updated})` : "yes"} | Rai decides |`);
  const shipped = tasks.filter((t) => t.status === "done" && t.completed && t.completed >= addDays(monday, -7) && t.completed < monday).map((t) => `[[${t.id}]] (completed ${t.completed})`);
  const waiting = tasks.filter((t) => OPEN.has(t.status) && ((t.status === "waiting" && t.followUp && t.followUp <= today) || t.kind === "commitment")).sort(byUrgency).slice(0, 12)
    .map((t) => (t.kind === "commitment" ? `[[${t.id}]]: commitment${t.promisedTo ? ` to ${t.promisedTo}` : ""}${t.due ? `, due ${t.due}` : ""} (\`${t.status}\`)` : `[[${t.id}]]: waiting on ${t.waitingOn || "someone"}, follow-up was ${t.followUp}; chase or drop`));
  const stamped = [...questions.map((q) => `(${today}) ${q}`), ...now.questions];
  const kept = stamped.slice(0, QUESTIONS_MAX);
  const overflow = stamped.slice(QUESTIONS_MAX);
  const list = (items: string[], empty: string) => (items.length ? items.map((x) => `- ${x}`) : [`- ${empty}`]);
  const review = [
    "---", "type: review", `week: ${week}`, `cycle: "${cycle ? `[[${cycle.id}]]` : ""}"`, `capacity_planned:${lastCapacity !== null ? ` ${lastCapacity}` : ""}`, "hours_spent:", `commitments_made: ${made}`, `commitments_done: ${done}`, `created: ${today}`, "---",
    `Written by ORBIT on ${today}. It scores ${prev} and plans ${week}. Hours spent are not recorded anywhere, so they are left empty. Nothing below changes a project's status, goal, target or stop rule: those are Rai's decisions.`,
    "",
    "## Scoreboard",
    ...(scoreRows.length
      ? ["| Outcome | Measure | Start | Last week | Now | Goal | Due | Lead done / planned | Confidence 1-10 (and why it moved) |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |", ...scoreRows]
      : [cycle ? `[[${cycle.id}]] lists no outcomes that link to a project note.` : "No active cycle, so there are no outcomes to score."]),
    "",
    "## Last week's commitments",
    made ? `Execution score: done ÷ made = ${done} ÷ ${made} = ${Math.round((done / made) * 100)}%` : `Execution score: none. No commitments were recorded for ${prev}.`,
    ...(made ? ["| Commitment | Project | Done? | Evidence |", "| --- | --- | --- | --- |", ...scored.map((c) => `| ${cell(c.text.replace(/\[\[([^\]|]+)\|[^\]]*\]\]/g, "[[$1]]"))} | ${c.project ? `[[${c.project}]]` : c.task && taskById.get(c.task)?.project ? `[[${taskById.get(c.task)!.project}]]` : ""} | ${yesNo(c.done)} | ${cell(c.evidence)} |`)] : []),
    "",
    "## Shipped / finished",
    ...list(shipped, `No task note was marked done with a completed date in ${prev}.`),
    "",
    "## Stop rules and targets",
    "Any project at or past `target` or `stop_by`? Decide: ship, cut scope, new date with new stop rule, or stop.",
    ...list(stopLines, "No active project is at or past its target or stop_by date."),
    "",
    "## Active projects",
    ...(active.length ? ["| Project | Hours last week | Next action exists? | Resume point current? | Keep active? |", "| --- | --- | --- | --- | --- |", ...activeRows] : ["No project is active."]),
    "",
    "## Portfolio changes (Rai decides; record in Decisions and in the cycle's Changes)",
    `- Start: ${start.join(" ") || "nothing proposed."}`,
    `- Park: ${park.join(" ") || "nothing proposed."}`,
    `- Stop: ${stopLines.length ? "see Stop rules and targets above." : "nothing proposed."}`,
    "",
    "## Queue (re-rank; new ideas from the inbox land here)",
    ...(queue.length ? queue.map((p, i) => `${i + 1}. [[${p.id}]] (queue ${p.queue}, \`${p.status}\`)`) : ["1. No paused or idea project has a `queue` rank."]),
    "",
    "## Waiting and commitments to people (chase or drop)",
    ...list(waiting, "Nothing is waiting past its follow-up date, and no commitment to a person is open."),
    "",
    "## Next week",
    capacityLine,
    "Commitments (at most 4; each moves a measure or a lead):",
    ...(commitments.length ? commitments.map((c, i) => `${i + 1}. ${c}`) : ["1. None set. Rai to choose; ORBIT found no carried commitment and no open task on an active project to suggest."]),
    "",
    "## Not next week (said no to, on purpose)",
    ...list([...cut.map((c) => `${c} (cut: a week has at most 4 commitments)`), ...now.notNow], "Nothing was set aside."),
    ...(overflow.length ? ["", "## Questions that did not fit in now.md (it holds at most 7)", ...overflow.map((q, i) => `${i + 1}. ${q}`)] : []),
    "",
  ].join("\n");
  edits.push({ op: "create_note", path: reviewPath, content: review });

  // One row in the active cycle's Scoreboard.
  if (cycle && !cycle.text.includes("\r") && !cycle.text.includes(`[[${week}]]`)) {
    const o = [0, 1, 2].map((i) => {
      const p = projects.find((x) => x.id === cycle.outcomes[i]);
      return p ? `${cell(currentNow.get(p.id) ?? p.current) || "no value"} / ${cell(p.goal) || "no goal"}` : "";
    });
    const row = `| ${week} | ${lastCapacity ?? ""} |  | ${score} | ${o[0]} | ${o[1]} | ${o[2]} | [[${week}]] |`;
    const lines = cycle.text.split("\n");
    const head = lines.findIndex((l) => /^## Scoreboard/.test(l));
    if (head >= 0) {
      let end = lines.findIndex((l, i) => i > head && /^#{1,2} /.test(l));
      if (end < 0) end = lines.length;
      let last = -1;
      for (let i = head + 1; i < end; i++) if (lines[i]!.trim().startsWith("|")) last = i;
      if (last >= 0) {
        lines.splice(last + 1, 0, row);
        edits.push({ op: "rewrite_note", path: cycle.path, expectSha: sha(cycle.text), text: setDate(lines.join("\n"), "updated", today) });
      }
    }
  }

  // now.md, rewritten in place: this week, the scoreboard, today, questions, not now. No history.
  const missed = !prevReview && [...notes.keys()].some((p) => /^Reviews\/\d{4}-W\d{2}\.md$/.test(p)) ? [`Missed review: there is no Reviews/${prev}.md, so ${prev} was not reviewed.`] : [];
  const board = cycle
    ? scoreRows.length
      ? ["| Outcome | Measure | Now | Goal | Due |", "| --- | --- | --- | --- | --- |", ...cycle.outcomes.map((id) => projects.find((p) => p.id === id)).filter((p): p is ProjectNote => Boolean(p)).map((p) => `| [[${p.id}]] | ${cell(p.measure)} | ${cell(currentNow.get(p.id) ?? p.current)} | ${cell(p.goal)} | ${p.target} |`)]
      : [`[[${cycle.id}]] lists no outcomes that link to a project note.`]
    : ["No active cycle yet, so no numbers."];
  // The scoreboard is judged against the notes as they will be after this review (the new `current` values), and so is today's plan.
  const after = new Map(notes);
  const nowLines = (qs: string[], notNow: string[]) => [
    "# Now",
    "",
    `## This week (${week}, starts Mon ${monday})`,
    capacityLine,
    ...missed,
    `Review: [[${week}]]${made ? `. Last week's execution score: ${done}/${made}.` : "."}`,
    "",
    "Commitments (at most 4):",
    ...(commitments.length ? commitments.map((c, i) => `${i + 1}. ${c}`) : ["1. None set yet. Rai to choose (see the review)."]),
    "",
    "## Scoreboard",
    ...board,
    "",
    "## Today",
    "- Not planned yet.",
    "",
    "## Questions for Rai",
    ...(qs.length ? qs.map((q, i) => `${i + 1}. ${q}`) : ["1. None open."]),
    "",
    "## Not now",
    ...list(notNow, "Nothing was set aside this week."),
    "",
  ];
  const head = (() => {
    let t = setDate(now.text, "updated", today);
    t = setFrontmatter(t, "week", week);
    if (capacity === null && carriedCapacity !== null) t = setFrontmatter(t, "capacity_hours", carriedCapacity);
    return splitFrontmatter(t).head;
  })();
  let notNow = [...cut.map((c) => `${c} (cut: a week has at most 4 commitments)`), ...now.notNow];
  let qs = kept;
  let nowText = `${head}${nowLines(qs, notNow).join("\n")}`;
  after.set("now.md", nowText);
  const withToday = () => replaceSection(nowText, "Today", todaySection(planDay(after, today)))!;
  nowText = withToday();
  // Under 8 KB, always: the oldest "Not now" lines go first (they are in the review), then the last questions.
  while (Buffer.byteLength(nowText) > NOW_MAX_BYTES - 256 && (notNow.length > 1 || qs.length > 1)) {
    if (notNow.length > 1) notNow = notNow.slice(0, -1);
    else qs = qs.slice(0, -1);
    nowText = `${head}${nowLines(qs, notNow).join("\n")}`;
    after.set("now.md", nowText);
    nowText = withToday();
  }
  if (nowText !== now.text) edits.push({ op: "rewrite_note", path: "now.md", expectSha: sha(now.text), text: nowText });

  const message = [
    `Weekly review ${week} is written (Reviews/${week}.md).${made ? ` Last week: ${done} of ${made} commitments done.` : ` No commitments were recorded for ${prev}, so there is no score.`}`,
    decisions.length ? "I need these from you:" : "Nothing needs a decision from you.",
    ...decisions.map((d, i) => `${i + 1}. ${d.text.replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, "$1")}`),
    ...(decisions.some((d) => d.edit) ? ["Say which changes you want and I will put each one up as a card to confirm. I have not changed any project's status."] : []),
  ].join("\n");
  return { ...base, edits, decisions, message };
}

// ---- place the work -----------------------------------------------------------------------------------------------------------------

export const CYCLE_BLOCK_MAX = 2400;

// What a request can be placed against (AGENTS.md section 8 "Place the work"): the active outcomes, the areas kept up, this week's
// commitments, commitments to people, and hard deadlines in the next 7 days. Read from the notes; nothing is inferred.
export function cycleBlock(notes: Notes, at: Date, zone = ZONE): string {
  const today = localDate(at, zone);
  const projects = projectsOf(notes);
  const active = projects.filter((p) => p.status === "active");
  const { active: cycle } = cyclesOf(notes);
  const playing = inPlay(projects, cycle);
  const now = nowOf(notes);
  const tasks = tasksOf(notes).filter((t) => OPEN.has(t.status));
  const areas: string[] = [];
  for (const [path, text] of notes) if (/^Areas\/[^/]+\.md$/.test(path) && first(frontmatter(text).data.type) === "area") areas.push(titleOf(path, frontmatter(text).data));
  for (const l of cycle ? (sectionLines(cycle.text, "Kept up") ?? []) : []) {
    const m = /^\|\s*([^|]+?)\s*\|/.exec(l);
    if (m && !/^(area|-+)$/i.test(m[1]!.replace(/[ :]/g, "")) && !areas.includes(m[1]!)) areas.push(m[1]!.replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, "$1"));
  }
  const soon = addDays(today, 7);
  const deadlines = tasks.filter((t) => t.due && t.due <= soon).sort(byUrgency).slice(0, 8);
  const people = tasks.filter((t) => t.kind === "commitment").sort(byUrgency).slice(0, 6);
  const plainLinks = (s: string) => s.replace(/\[\[([^\]|]+)\|([^\]]*)\]\]/g, "$2").replace(/\[\[([^\]]+)\]\]/g, "$1");
  const lines = [
    `Cycle: ${cycle ? `${cycle.id} to ${cycle.end || "no end date"} (active)` : "none is active, so no request can be placed against an outcome yet"}.`,
    active.length > 3 ? `${active.length} projects are marked active (the limit is 3). Only the ones listed as outcomes here are in play; the others being "active" places nothing.` : "",
    ...(playing.length ? ["Active outcomes:", ...playing.map((p) => `- ${p.title} (${p.id}): ${p.measure || "no measure set"}${p.goal ? `, now ${p.current || "?"} of ${p.goal}` : ""}${p.target ? `, due ${p.target}` : ""}`)] : []),
    areas.length ? `Areas kept up: ${areas.slice(0, 10).join("; ")}.` : "Areas kept up: none are recorded.",
    ...(now && now.week === isoWeek(today) && now.commitments.length ? ["This week's commitments:", ...now.commitments.map((c) => `- ${plainLinks(c.text)}`)] : ["This week's commitments: none are recorded for this week."]),
    ...(people.length ? ["Commitments to people:", ...people.map((t) => `- ${t.title}${t.promisedTo ? ` (to ${t.promisedTo})` : ""}${t.due ? `, due ${t.due}` : ""}`)] : []),
    ...(deadlines.length ? ["Deadlines in the next 7 days (or overdue):", ...deadlines.map((t) => `- ${t.title}, due ${t.due}`)] : []),
  ].filter(Boolean);
  const text = lines.join("\n");
  return text.length > CYCLE_BLOCK_MAX ? `${text.slice(0, CYCLE_BLOCK_MAX - 1)}…` : text;
}

export const PLACE_RULE = [
  "Place the work (the vault's AGENTS.md section 8). Before you start on what Rai asks, decide which of these it serves: an active outcome, an area kept up, a commitment to a person, or a hard deadline, using only the list below.",
  "- If it fits one, do it and say which in one short line.",
  "- If it fits none, do not refuse and do not silently switch: capture it (one line in the vault inbox, or an `idea` project), tell Rai in one line that it is outside this cycle, and do it only if he says to.",
  "- Small talk, questions about ORBIT itself and quick lookups need no placement line.",
  "Never state as fact that something serves an outcome when the list does not show it; say you are unsure and ask.",
].join("\n");
