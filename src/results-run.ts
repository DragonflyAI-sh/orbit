import type { ChatTool } from "./agent.ts";
import type { PortStatus } from "./ports.ts";
import { addDays, cycleBlock, cyclesOf, dailyPlan, isoWeek, localDate, mondayOf, PLACE_RULE, projectsOf, weekday, weeklyReview } from "./results.ts";
import type { Notes, RoutineResult } from "./results.ts";
import type { Store } from "./store.ts";
import { dataBlock } from "./thread-context.ts";
import { nextDaily, zonedToUtc, ZONE } from "./time.ts";
import { applyEdit, classify, secretFindings, VaultError } from "./vault/edit.ts";
import type { Applied, VaultEdit, Verdict } from "./vault/edit.ts";
import type { VaultEdits, VaultSettlement } from "./vault/tools.ts";

// Running the results layer (src/results.ts) on a live ORBIT: when the two routines are due, how their edits reach the vault, what Rai
// is told, and the chat tools that run them on request and put a start or park up as a proposal card (docs/results-layer.md).
//
// Off unless the operator sets ORBIT_RESULTS=on (src/main.ts) and the instance has a writable vault clone. Every write goes through the
// vault pipeline as a direct write; a routine never confirms anything. If the policy would ask for confirmation for one of a routine's
// edits, the whole write fails and is reported: a routine's edits are meant to be direct by construction, so that is a bug to see.

// What the policy says about each edit when they are applied in order to `read`, without writing anything. The dry run and the tests use
// it to show which changes are direct and which would be proposals; the clone's own plan() does the same before a real write.
export type Planned = { edit: VaultEdit; applied: Applied; verdict: Verdict; secret: boolean };
export function planEdits(edits: VaultEdit[], read: (path: string) => string | undefined): { planned: Planned[]; files: Map<string, string | null> } {
  const files = new Map<string, string | null>();
  const overlay = (p: string) => (files.has(p) ? (files.get(p) ?? undefined) : read(p));
  const planned: Planned[] = [];
  for (const edit of edits) {
    const applied = applyEdit(edit, overlay);
    planned.push({ edit, applied, verdict: classify(applied), secret: secretFindings(applied.inserted) });
    for (const [p, c] of applied.writes) files.set(p, c);
  }
  return { planned, files };
}

export type ResultsState = {
  // The ISO week whose review this ORBIT wrote or found written, and the local date of the last daily plan.
  weekly?: string;
  daily?: string;
  lastRun?: { routine: string; at: string; outcome: string; commit?: string };
  lastError?: { routine: string; at: string; error: string };
  // Failed attempts on the current local date, so a routine that cannot write does not retry every tick.
  attempts?: { date: string; weekly: number; daily: number };
};

export const ATTEMPTS_PER_DAY = 3;
export const DEFAULT_WEEKLY_AT = "07:00";
export const DEFAULT_DAILY_AT = "06:30";

export type ResultsDeps = {
  // The notes as they are on the remote now (the caller fetches first). Throws when they cannot be read.
  notes: () => Promise<Notes>;
  // One commit holding these direct edits, pushed and verified. Throws VaultError otherwise (nothing written, or not confirmed).
  write: (edits: VaultEdit[], meta: { actor: string; summary: string }) => Promise<{ commit: string }>;
  notify: (text: string) => void;
  store: Store<ResultsState>;
  vaultEdits?: VaultEdits;
  // Housekeeping that rides the daily run (closing stale work sessions). Its failure never fails the plan.
  daily?: () => void;
  now?: () => Date;
  zone?: string;
  weeklyAt?: string;
  dailyAt?: string;
};

const localTime = (at: Date, zone: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false }).format(at);

// How long after a routine's scheduled time its result may be missing before /status calls it overdue. The tick runs every 30 seconds and
// a failing write is retried on the next ticks, so a healthy run lands within a minute or two; the grace also covers a restart or a
// slow vault push around the due time. It is not a TTL on the evidence: between due times a recorded result stays current however old.
export const RESULTS_GRACE_MS = 30 * 60_000;

// Whether each routine's latest scheduled result is recorded, by the same rules tick() uses to decide it is due (wall-clock time in
// `zone`, so a daylight-saving change moves the instants and not the local times). `period` is the daily plan's local date or the
// review's ISO week that should be recorded by now; `dueAt` the instant it became due; `overdue` is true once it is still missing
// RESULTS_GRACE_MS after that. `nextDaily` is when the next daily plan falls due.
export type ScheduledResult = { period: string; dueAt: string; recorded: string | undefined; overdue: boolean };
export type ResultsHealth = { daily: ScheduledResult; weekly: ScheduledResult; nextDaily: string };

// The first instant the zone's clock reads hh:mm or later on `date`. A time inside a spring-forward gap does not exist that day; the
// scheduler then fires on the first tick after the jump, so the due instant is moved past the gap (an hour later; never earlier).
function dueInstant(date: string, hhmm: string, zone: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hour, minute] = hhmm.split(":").map(Number);
  const at = zonedToUtc(y!, m!, d!, hour!, minute!, zone);
  return localDate(at, zone) === date && localTime(at, zone) >= hhmm ? at : new Date(at.getTime() + 60 * 60_000);
}

export function resultsHealth(s: ResultsState, at: Date, o: { zone: string; weeklyAt: string; dailyAt: string; graceMs?: number }): ResultsHealth {
  const grace = o.graceMs ?? RESULTS_GRACE_MS;
  const today = localDate(at, o.zone);
  const time = localTime(at, o.zone);
  const check = (period: string, dueAt: Date, recorded: string | undefined): ScheduledResult => ({
    period,
    dueAt: dueAt.toISOString(),
    recorded,
    overdue: (recorded ?? "") < period && at.getTime() - dueAt.getTime() > grace,
  });
  // The plan is due each day from dailyAt; before that time today, the latest one due is yesterday's.
  const day = time >= o.dailyAt ? today : addDays(today, -1);
  const daily = check(day, dueInstant(day, o.dailyAt, o.zone), s.daily);
  // The review is due from Monday at weeklyAt and stays due all week (tick(): weekday > 1 || time >= weeklyAt); before Monday's time,
  // the latest one due is last week's.
  const monday = weekday(today) > 1 || time >= o.weeklyAt ? mondayOf(today) : addDays(mondayOf(today), -7);
  const weekly = check(isoWeek(monday), dueInstant(monday, o.weeklyAt, o.zone), s.weekly);
  const next = (s.daily ?? "") >= day ? nextDaily(o.dailyAt, at, o.zone) : new Date(daily.dueAt);
  return { daily, weekly, nextDaily: next.toISOString() };
}

export type RunOutcome = { routine: RoutineResult["routine"]; state: "written" | "nothing-to-change" | "skipped" | "failed"; detail: string; commit?: string; files?: string[]; decisions: RoutineResult["decisions"]; message: string };
export type ResultsRoutines = ReturnType<typeof resultsRoutines>;

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

export function resultsRoutines(deps: ResultsDeps) {
  const now = deps.now ?? (() => new Date());
  const zone = deps.zone ?? ZONE;
  const weeklyAt = deps.weeklyAt ?? DEFAULT_WEEKLY_AT;
  const dailyAt = deps.dailyAt ?? DEFAULT_DAILY_AT;
  let running = false;
  const patch = (p: Partial<ResultsState>) => deps.store.write({ ...deps.store.read(), ...p });

  async function run(which: "weekly" | "daily"): Promise<RunOutcome> {
    const at = now();
    const routine = which === "weekly" ? "weekly-review" : "daily-plan";
    const fail = (error: string): RunOutcome => {
      patch({ lastError: { routine, at: at.toISOString(), error: error.slice(0, 400) } });
      return { routine, state: "failed", detail: error, decisions: [], message: "" };
    };
    let notes: Notes;
    try {
      notes = await deps.notes();
    } catch (e) {
      return fail(`The vault could not be read, so nothing was written: ${e instanceof Error ? e.message.slice(0, 300) : "error"}`);
    }
    const r = which === "weekly" ? weeklyReview(notes, at, zone) : dailyPlan(notes, at, zone);
    const mark = which === "weekly" ? { weekly: isoWeek(localDate(at, zone)) } : { daily: localDate(at, zone) };
    if (r.skipped) {
      // An existing review note is the done state; anything else that stops a routine is recorded, and not retried until tomorrow.
      patch({ ...mark, lastRun: { routine, at: at.toISOString(), outcome: `skipped: ${r.skipped}` } });
      return { routine, state: "skipped", detail: r.skipped, decisions: [], message: "" };
    }
    if (!r.edits.length) {
      patch({ ...mark, lastRun: { routine, at: at.toISOString(), outcome: "nothing to change" } });
      return { routine, state: "nothing-to-change", detail: "The vault already says this; no commit was made.", decisions: r.decisions, message: r.message };
    }
    try {
      const w = await deps.write(r.edits, { actor: routine, summary: r.summary });
      patch({ ...mark, lastRun: { routine, at: at.toISOString(), outcome: "written", commit: w.commit }, lastError: undefined });
      if (which === "weekly") deps.notify(r.message);
      return { routine, state: "written", detail: `Committed and pushed (${w.commit.slice(0, 12)}).`, commit: w.commit, files: r.edits.map((e) => e.path), decisions: r.decisions, message: r.message };
    } catch (e) {
      const code = e instanceof VaultError ? `${e.code}: ` : "";
      return fail(`NOT saved (${code}${e instanceof Error ? e.message.slice(0, 300) : "error"}). Nothing from this ${routine} is in the vault.`);
    }
  }

  // Called from the 30-second tick. The review is due from Monday at weeklyAt, and stays due all week until Reviews/<week>.md exists (a
  // missed Monday is caught up, not skipped). The plan is due each day from dailyAt. A failed write is tried at most ATTEMPTS_PER_DAY
  // times a day. The review runs first so the day is planned from the new week's commitments.
  async function tick(): Promise<RunOutcome[]> {
    if (running) return [];
    running = true;
    const out: RunOutcome[] = [];
    try {
      const at = now();
      const today = localDate(at, zone);
      const time = localTime(at, zone);
      const s = deps.store.read();
      const attempts = s.attempts?.date === today ? s.attempts : { date: today, weekly: 0, daily: 0 };
      const week = isoWeek(today);
      const weeklyDue = s.weekly !== week && (weekday(today) > 1 || time >= weeklyAt) && attempts.weekly < ATTEMPTS_PER_DAY;
      if (weeklyDue) {
        const r = await run("weekly");
        if (r.state === "failed") patch({ attempts: { ...attempts, weekly: ++attempts.weekly } });
        out.push(r);
      }
      const dailyDue = deps.store.read().daily !== today && time >= dailyAt && attempts.daily < ATTEMPTS_PER_DAY;
      if (dailyDue) {
        const r = await run("daily");
        if (r.state === "failed") patch({ attempts: { ...attempts, daily: ++attempts.daily } });
        else {
          try {
            deps.daily?.();
          } catch {
            /* housekeeping reports its own failures */
          }
        }
        out.push(r);
      }
    } finally {
      running = false;
    }
    return out;
  }

  // The block an owner turn carries so the model can place the request (AGENTS.md section 8). Undefined when the notes cannot be read:
  // the turn then goes ahead without it rather than with a stale or invented list.
  function placeNote(notes: Notes | undefined): string | undefined {
    if (!notes) return undefined;
    try {
      return dataBlock("cycle", `${PLACE_RULE}\n\nFrom the vault, read just now:\n${cycleBlock(notes, now(), zone)}`);
    } catch {
      return undefined;
    }
  }

  // ---- start / park as a proposal card -------------------------------------------------------------------------------------------

  // What to record once Rai confirms a card: the dated Decisions line on the project and the Changes line on the active cycle
  // (System/priority.md portfolio rule 4). In memory, like the proposal and its held edit: a restart drops all three together.
  const followUps = new Map<string, { project: string; line: string }>();
  let lastFollowUp: { at: string; proposal: string; outcome: string } | undefined;
  const headingLine = (text: string, name: string) => text.split("\n").find((l) => /^#{1,6} /.test(l) && l.replace(/^#+ +/, "").toLowerCase().startsWith(name.toLowerCase()))?.trim();
  async function recordDecision(proposal: string, outcome: VaultSettlement): Promise<void> {
    const f = followUps.get(proposal);
    if (!f) return;
    followUps.delete(proposal);
    if (outcome.state !== "committed") return;
    try {
      const notes = await deps.notes();
      const edits: VaultEdit[] = [];
      const p = notes.get(f.project);
      const ph = p ? headingLine(p, "Decisions") : undefined;
      if (ph) edits.push({ op: "append_section", path: f.project, heading: ph, text: f.line });
      const cycle = cyclesOf(notes).active;
      const ch = cycle ? headingLine(cycle.text, "Changes") : undefined;
      if (cycle && ch) edits.push({ op: "append_section", path: cycle.path, heading: ch, text: f.line.replace(/^- (\S+) /, `- $1 [[${f.project.split("/").pop()!.replace(/\.md$/, "")}]]: `) });
      if (!edits.length) throw new Error("neither the project's Decisions section nor an active cycle's Changes section was found");
      const w = await deps.write(edits, { actor: "portfolio-change", summary: `recorded Rai's decision on ${f.project}` });
      lastFollowUp = { at: now().toISOString(), proposal, outcome: `recorded in ${edits.map((e) => e.path).join(" and ")} (${w.commit.slice(0, 12)})` };
    } catch (e) {
      lastFollowUp = { at: now().toISOString(), proposal, outcome: `NOT recorded: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` };
      deps.notify(`The status change on ${f.project} was saved, but its Decisions and Changes lines were NOT written (${e instanceof Error ? e.message.slice(0, 160) : "error"}). The line to add: ${f.line}`);
    }
  }
  deps.vaultEdits?.onSettle((id, outcome) => void recordDecision(id, outcome));

  const live = (r: RunOutcome) => ({ value: r, provenance: "live" as const, source: r.commit ? `vault/clone@${r.commit.slice(0, 7)} (pushed to GitHub, remote head verified)` : "results/routines" });
  const tools: ChatTool[] = [
    {
      name: "vault_weekly_review",
      description:
        "Run the vault's weekly review now (AGENTS.md section 8): writes Reviews/<this ISO week>.md from the template, updates `current` on active projects only from dated `current:` evidence lines, scores last week's commitments, adds the active cycle's Scoreboard row and rewrites now.md, in one commit. Does nothing if this week's review note exists. It never changes a project's status, goal, target or stop rule: those come back as `decisions` for Rai. Tell Rai each decision in full; only `state: written` means saved.",
      parameters: obj({}, []),
      run: async () => live(await run("weekly")),
    },
    {
      name: "vault_daily_plan",
      description: "Write today's plan now: rewrites `## Today` in now.md from this week's commitments, capacity_hours and the open task notes, by System/priority.md's daily plan algorithm. No commit when nothing changes. Only `state: written` means saved.",
      parameters: obj({}, []),
      run: async () => live(await run("daily")),
    },
    {
      name: "vault_propose_portfolio_change",
      description:
        "Put ONE project start or park up for Rai to confirm, as a proposal card. Use it only after Rai said he wants that change, with his reason in his words. start: status becomes active (needs a free slot: at most 3 active). park: an active project becomes paused. Nothing is written until Rai confirms the card; once he does, ORBIT adds the dated line to the project's Decisions and the active cycle's Changes. Stopping a project, or changing a goal, target or stop rule, is not done here: use the ordinary vault write tools, which also ask for confirmation.",
      parameters: obj({ project: { type: "string", description: "The project note's path, for example Projects/money-noodle.md" }, change: { type: "string", enum: ["start", "park"] }, reason: { type: "string", description: "Why, in Rai's words (one line). Recorded in Decisions and Changes." } }, ["project", "change", "reason"]),
      run: async (a) => {
        if (!deps.vaultEdits) throw new Error("NOT proposed: vault writes are not enabled on this ORBIT.");
        const project = typeof a.project === "string" ? a.project : "";
        const reason = typeof a.reason === "string" ? a.reason.replace(/\s+/g, " ").trim().slice(0, 240) : "";
        if (a.change !== "start" && a.change !== "park") throw new Error("NOT proposed: change must be start or park.");
        if (!reason) throw new Error("NOT proposed: a reason is required; it is what gets recorded in Decisions.");
        const notes = await deps.notes();
        const all = projectsOf(notes);
        const p = all.find((x) => x.path === project);
        if (!p) throw new Error(`NOT proposed: ${project.slice(0, 80)} is not a project note in the vault.`);
        const active = all.filter((x) => x.status === "active");
        if (a.change === "start" && p.status === "active") throw new Error("NOT proposed: that project is already active.");
        if (a.change === "park" && p.status !== "active") throw new Error(`NOT proposed: that project is \`${p.status || "unset"}\`, not active, so there is nothing to park.`);
        if (a.change === "start" && active.length >= 3) throw new Error(`NOT proposed: ${active.length} projects are already active and the limit is 3 (System/priority.md). Park or finish one first.`);
        const to = a.change === "start" ? "active" : "paused";
        const out = await deps.vaultEdits.apply("set_frontmatter", { path: p.path, key: "status", value: to });
        const v = out.value as { status?: string; proposalId?: string };
        const today = localDate(now(), zone);
        const line = `- ${today} ${a.change === "start" ? "Started" : "Parked"} (status ${p.status || "unset"} → ${to}), confirmed by Rai: ${reason}`;
        if (v.status === "pending-confirmation" && v.proposalId) followUps.set(v.proposalId, { project: p.path, line });
        const warn = a.change === "start" && p.missing.length ? ` This project still has no ${p.missing.join(", ")}; ask Rai for them, do not invent them.` : "";
        const resume = a.change === "park" ? " Before it leaves active, make sure its `Resume here` is current (portfolio rule 5)." : "";
        return { ...out, value: { ...(out.value as object), note: `Nothing was written. Rai must confirm the card; then the Decisions and Changes lines are added.${warn}${resume}` } };
      },
    },
  ];

  return {
    run,
    tick,
    tools,
    placeNote,
    // Health follows the schedule (resultsHealth): a result that was due and is still missing past the grace, or a recorded error,
    // makes the port degraded; a quiet gap between due times does not. `verifiedAt` stays the time of the last run, whatever its
    // age, and the detail says what is next due. State that cannot be read, or no result recorded yet, is not reported as healthy.
    status(): PortStatus {
      const impl = `weekly review Mon ${weeklyAt}, daily plan ${dailyAt} (${zone})`;
      let s: ResultsState;
      try {
        s = deps.store.read();
      } catch (e) {
        return { port: "results", state: "degraded", impl, detail: `The results state could not be read, so whether the routines ran is unknown: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`, verifiedAt: new Date(0).toISOString() };
      }
      const h = resultsHealth(s, now(), { zone, weeklyAt, dailyAt });
      const late = (what: string, r: ScheduledResult) => `${what} ${r.period} OVERDUE: due ${r.dueAt}, not recorded ${RESULTS_GRACE_MS / 60_000} minutes later (last recorded: ${r.recorded ?? "none"})`;
      const overdue = [h.weekly.overdue ? late("weekly review", h.weekly) : "", h.daily.overdue ? late("daily plan", h.daily) : ""].filter(Boolean);
      return {
        port: "results",
        state: s.lastError || overdue.length ? "degraded" : "live",
        impl,
        detail: [
          s.weekly ? `last review week ${s.weekly}` : "no review written by this ORBIT yet",
          s.daily ? `last daily plan ${s.daily}` : "no daily plan yet",
          ...overdue,
          s.lastError ? `LAST ERROR (${s.lastError.routine}, ${s.lastError.at}): ${s.lastError.error}` : "",
          `next daily plan due ${h.nextDaily}`,
          s.lastRun ? `last run ${s.lastRun.routine} at ${s.lastRun.at} (${s.lastRun.outcome})` : "no run recorded yet",
          lastFollowUp ? `last decision record: ${lastFollowUp.outcome}` : "",
        ].filter(Boolean).join("; "),
        verifiedAt: s.lastRun?.at ?? new Date(0).toISOString(),
      };
    },
  };
}
