import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobs as jobRegistry } from "../src/jobs.ts";
import { vaultMemory } from "../src/memory.ts";
import { mockModel } from "../src/model.ts";
import { nodes as devicePresence } from "../src/nodes.ts";
import { notifier } from "../src/notify.ts";
import type { PortStatus } from "../src/ports.ts";
import { RESULTS_GRACE_MS, resultsHealth, resultsRoutines } from "../src/results-run.ts";
import type { ResultsState } from "../src/results-run.ts";
import type { Notes } from "../src/results.ts";
import { memoryReport, runner } from "../src/runs.ts";
import { scheduler } from "../src/schedule.ts";
import { buildServer, SCHEDULED_PORTS, withFreshness, withStaleness } from "../src/server.ts";
import { jsonStore } from "../src/store.ts";
import type { Store } from "../src/store.ts";
import { toolbox } from "../src/tools.ts";
import { watcher } from "../src/watch.ts";
import { vault } from "./results-fixture.ts";

// The results port's health (src/results-run.ts resultsHealth, docs/results-layer.md): it follows the routines' schedule, timezone and
// a grace window, not the 5-minute freshness rule every other port gets. Fixed clocks only; nothing touches the network or a real vault.

const LA = "America/Los_Angeles";
const mem = <T,>(initial: T): Store<T> => {
  let v = initial;
  return { read: () => v, write: (x) => void (v = x), persisted: true };
};
const routines = (state: ResultsState, at: () => Date, o: { zone?: string; dailyAt?: string; weeklyAt?: string; store?: Store<ResultsState> } = {}) =>
  resultsRoutines({
    notes: async () => vault() as Notes,
    write: async () => ({ commit: "c".repeat(40) }),
    notify: () => {},
    store: o.store ?? mem(state),
    now: at,
    zone: o.zone ?? LA,
    ...(o.dailyAt ? { dailyAt: o.dailyAt } : {}),
    ...(o.weeklyAt ? { weeklyAt: o.weeklyAt } : {}),
  });
// What /status, the assistant's limits and the watch see: the port's own status through the same freshness step (src/server.ts).
const seen = (r: ReturnType<typeof routines>, at: Date): PortStatus => withFreshness(r.status(), at);

// The observed case: Monday 2026-12-14 (2026-W51), the plan written at 06:30 and the review at 07:00 Pacific.
const OBSERVED: ResultsState = {
  weekly: "2026-W51",
  daily: "2026-12-14",
  lastRun: { routine: "weekly-review", at: "2026-12-14T15:00:21.764Z", outcome: "written", commit: "c".repeat(40) },
};

test("root cause: the generic 5-minute rule called Monday evening's results stale; the port is now judged by its schedule", () => {
  const at = new Date("2026-12-15T03:41:00Z"); // Monday 19:41 PST
  const r = routines(OBSERVED, () => at);
  const raw = r.status();
  // What /status used to show: the 5-minute staleness rule applied to a port whose evidence is the last scheduled run.
  const old = withStaleness(raw, at);
  assert.equal(old.state, "degraded");
  assert.match(old.detail, /^Not verified since 2026-12-14T15:00:21\.764Z\./);
  // Now: both current outputs are recorded and the next plan is not due until Tuesday 06:30 PST.
  assert.ok(SCHEDULED_PORTS.has("results"));
  const st = seen(r, at);
  assert.equal(st.state, "live", st.detail);
  assert.equal(st.verifiedAt, "2026-12-14T15:00:21.764Z", "the verification time stays truthful, however old");
  assert.match(st.detail, /last review week 2026-W51; last daily plan 2026-12-14/);
  assert.match(st.detail, /next daily plan due 2026-12-15T14:30:00\.000Z/);
  assert.match(st.detail, /last run weekly-review at 2026-12-14T15:00:21\.764Z \(written\)/);
  assert.doesNotMatch(st.detail, /OVERDUE|Not verified/);
});

test("Tuesday: before the plan is due, within its grace, overdue without it, and healthy once it is recorded", () => {
  let at = new Date("2026-12-15T14:20:00Z"); // Tuesday 06:20 PST: not due yet
  const store = mem<ResultsState>({ ...OBSERVED });
  const r = routines({}, () => at, { store });
  assert.equal(seen(r, at).state, "live");
  at = new Date("2026-12-15T14:45:00Z"); // 06:45: due 15 minutes ago, within the grace
  assert.equal(seen(r, at).state, "live");
  assert.match(seen(r, at).detail, /next daily plan due 2026-12-15T14:30:00\.000Z/, "a plan due and not yet recorded is what is next");
  at = new Date(Date.parse("2026-12-15T14:30:00Z") + RESULTS_GRACE_MS); // exactly at the end of the grace
  assert.equal(seen(r, at).state, "live");
  at = new Date(Date.parse("2026-12-15T14:30:00Z") + RESULTS_GRACE_MS + 1_000); // just past it, still missing
  const late = seen(r, at);
  assert.equal(late.state, "degraded");
  assert.match(late.detail, /daily plan 2026-12-15 OVERDUE: due 2026-12-15T14:30:00\.000Z, not recorded 30 minutes later \(last recorded: 2026-12-14\)/);
  assert.equal(late.verifiedAt, OBSERVED.lastRun!.at, "an overdue result does not rewrite the last verification time");
  // The plan lands: healthy again, and the next one is Wednesday's.
  store.write({ ...store.read(), daily: "2026-12-15", lastRun: { routine: "daily-plan", at: at.toISOString(), outcome: "written" } });
  const ok = seen(r, at);
  assert.equal(ok.state, "live", ok.detail);
  assert.match(ok.detail, /next daily plan due 2026-12-16T14:30:00\.000Z/);
  // Tuesday evening, many hours after the last run: still healthy (the gap is the schedule, not staleness).
  at = new Date("2026-12-16T05:00:00Z"); // Tuesday 21:00 PST
  assert.equal(seen(r, at).state, "live");
});

test("the real tick on a fixed clock: Monday's runs, Monday evening, Tuesday morning before and after the plan", async () => {
  let at = new Date("2026-12-14T14:30:05Z"); // Monday 06:30 PST
  const r = resultsRoutines({
    notes: async () => vault() as Notes,
    write: async () => ({ commit: "c".repeat(40) }),
    notify: () => {},
    store: mem<ResultsState>({ weekly: "2026-W50", daily: "2026-12-13" }),
    now: () => at,
    zone: LA,
  });
  assert.deepEqual((await r.tick()).map((x) => x.routine), ["daily-plan"]);
  assert.equal(seen(r, at).state, "live", "the review is not due until 07:00");
  at = new Date("2026-12-14T15:00:21.764Z");
  assert.deepEqual((await r.tick()).map((x) => x.routine), ["weekly-review"]);
  at = new Date("2026-12-15T03:41:00Z"); // 19:41 PST
  assert.deepEqual(await r.tick(), []);
  const evening = seen(r, at);
  assert.equal(evening.state, "live", evening.detail);
  assert.equal(evening.verifiedAt, "2026-12-14T15:00:21.764Z");
  at = new Date("2026-12-15T14:31:00Z"); // Tuesday 06:31 PST
  assert.deepEqual((await r.tick()).map((x) => x.routine), ["daily-plan"]);
  assert.equal(seen(r, at).state, "live");
});

test("weekly rollover: Monday before the review time, within its grace, overdue without it, and across the year end", () => {
  const base: ResultsState = { weekly: "2026-W51", daily: "2026-12-21", lastRun: { routine: "daily-plan", at: "2026-12-21T14:30:10Z", outcome: "written" } };
  let at = new Date("2026-12-21T14:50:00Z"); // Monday 2026-12-21 06:50 PST: last week's review is still the latest due
  const store = mem<ResultsState>({ ...base });
  const r = routines({}, () => at, { store });
  assert.equal(seen(r, at).state, "live");
  at = new Date("2026-12-21T15:20:00Z"); // 07:20: due, within the grace
  assert.equal(seen(r, at).state, "live");
  at = new Date("2026-12-21T15:31:00Z"); // 07:31: still missing
  const late = seen(r, at);
  assert.equal(late.state, "degraded");
  assert.match(late.detail, /weekly review 2026-W52 OVERDUE: due 2026-12-21T15:00:00\.000Z/);
  // Still overdue later in the week while the review is missing (it stays due all week).
  at = new Date("2026-12-24T20:00:00Z");
  store.write({ ...store.read(), daily: "2026-12-24" });
  assert.match(seen(r, at).detail, /weekly review 2026-W52 OVERDUE/);
  store.write({ ...store.read(), weekly: "2026-W52" });
  assert.equal(seen(r, at).state, "live");
  // Year end: 2026 has a week 53; the Monday of 2027-W01 is 2027-01-04.
  const h = (s: ResultsState, iso: string) => resultsHealth(s, new Date(iso), { zone: LA, weeklyAt: "07:00", dailyAt: "06:30" });
  const sunday = h({ weekly: "2026-W53", daily: "2027-01-03" }, "2027-01-04T05:00:00Z"); // Sunday 2027-01-03 21:00 PST
  assert.equal(sunday.weekly.period, "2026-W53");
  assert.equal(sunday.weekly.overdue || sunday.daily.overdue, false);
  const monday = h({ weekly: "2026-W53", daily: "2027-01-04" }, "2027-01-04T16:00:00Z"); // Monday 08:00 PST
  assert.equal(monday.weekly.period, "2027-W01");
  assert.equal(monday.weekly.overdue, true, "2026-W53 does not satisfy 2027-W01");
  assert.equal(h({ weekly: "2027-W01", daily: "2027-01-04" }, "2027-01-04T16:00:00Z").weekly.overdue, false);
});

test("daylight saving: due instants follow the zone's clock on both changes", () => {
  const opts = { zone: LA, weeklyAt: "07:00", dailyAt: "06:30" };
  // Spring forward, Sunday 2027-03-14: 06:30 is PDT, 13:30Z (it was 14:30Z the day before).
  const spring = (iso: string, daily?: string) => resultsHealth({ weekly: "2027-W10", daily }, new Date(iso), opts);
  assert.equal(spring("2027-03-14T13:55:00Z", "2027-03-13").daily.dueAt, "2027-03-14T13:30:00.000Z");
  assert.equal(spring("2027-03-14T13:55:00Z", "2027-03-13").daily.overdue, false, "06:55 PDT: within the grace");
  assert.equal(spring("2027-03-14T14:01:00Z", "2027-03-13").daily.overdue, true, "07:01 PDT: overdue");
  assert.equal(spring("2027-03-14T13:20:00Z", "2027-03-13").daily.period, "2027-03-13", "06:20 PDT: today's plan is not due yet");
  assert.equal(spring("2027-03-14T13:20:00Z", "2027-03-13").nextDaily, "2027-03-14T13:30:00.000Z");
  // Fall back, Sunday 2026-11-01: 06:30 is PST, 14:30Z. At 14:10Z it is 06:10 PST, so the plan is not due yet (an hour-off clock
  // would think it 07:10 and call it overdue).
  const fall = (iso: string, daily?: string) => resultsHealth({ weekly: "2026-W44", daily }, new Date(iso), opts);
  assert.equal(fall("2026-11-01T14:10:00Z", "2026-10-31").daily.period, "2026-10-31");
  assert.equal(fall("2026-11-01T14:10:00Z", "2026-10-31").daily.overdue, false);
  assert.equal(fall("2026-11-01T15:01:00Z", "2026-10-31").daily.dueAt, "2026-11-01T14:30:00.000Z");
  assert.equal(fall("2026-11-01T15:01:00Z", "2026-10-31").daily.overdue, true);
  // A configured time inside the spring-forward gap (02:30 does not exist on 2027-03-14): the scheduler first sees it at 03:00 PDT,
  // so the due instant is never put before that, and the plan is not overdue before it can have run.
  const gap = (iso: string) => resultsHealth({ weekly: "2027-W10", daily: "2027-03-13" }, new Date(iso), { ...opts, dailyAt: "02:30" });
  assert.ok(Date.parse(gap("2027-03-14T10:20:00Z").daily.dueAt) >= Date.parse("2027-03-14T10:00:00Z"));
  assert.equal(gap("2027-03-14T10:20:00Z").daily.overdue, false);
  assert.equal(gap("2027-03-14T11:30:00Z").daily.overdue, true);
});

test("another zone: the schedule is read on that zone's clock", () => {
  const at = new Date("2026-12-15T06:00:00Z"); // Tuesday 07:00 in Berlin; the plan was due at 05:30Z
  const r = routines({ weekly: "2026-W51", daily: "2026-12-14", lastRun: { routine: "weekly-review", at: "2026-12-14T06:00:10Z", outcome: "written" } }, () => at, { zone: "Europe/Berlin" });
  assert.equal(seen(r, at).state, "live", "within the grace");
  const later = new Date("2026-12-15T06:01:00Z");
  const r2 = routines({ weekly: "2026-W51", daily: "2026-12-14" }, () => later, { zone: "Europe/Berlin" });
  assert.match(seen(r2, later).detail, /daily plan 2026-12-15 OVERDUE: due 2026-12-15T05:30:00\.000Z/);
});

test("failed, missing and unreadable evidence is never shown as healthy", () => {
  const at = new Date("2026-12-15T03:41:00Z");
  // A recorded failure: degraded even though the schedule is otherwise met.
  const failed = seen(routines({ ...OBSERVED, lastError: { routine: "daily-plan", at: "2026-12-14T14:30:05Z", error: "NOT saved (push_failed: x)." } }, () => at), at);
  assert.equal(failed.state, "degraded");
  assert.match(failed.detail, /LAST ERROR \(daily-plan/);
  // Nothing recorded at all: unknown is not healthy.
  const none = seen(routines({}, () => at), at);
  assert.equal(none.state, "degraded");
  assert.match(none.detail, /weekly review 2026-W51 OVERDUE.*last recorded: none.*daily plan 2026-12-14 OVERDUE/);
  assert.match(none.detail, /no run recorded yet/);
  assert.equal(none.verifiedAt, new Date(0).toISOString());
  // A store that cannot be read.
  const broken: Store<ResultsState> = { read: () => { throw new Error("EACCES"); }, write: () => {}, persisted: true };
  const unreadable = seen(routines({}, () => at, { store: broken }), at);
  assert.equal(unreadable.state, "degraded");
  assert.match(unreadable.detail, /could not be read.*unknown: EACCES/);
  // A corrupt state file reads as empty (src/store.ts) and so reports as nothing recorded, not as healthy.
  const dir = mkdtempSync(join(tmpdir(), "orbit-results-"));
  writeFileSync(join(dir, "results.json"), "{not json");
  assert.equal(seen(routines({}, () => at, { store: jsonStore<ResultsState>(dir, "results", {}) }), at).state, "degraded");
  // Other scheduled-but-not-results ports keep the 5-minute rule.
  const old: PortStatus = { port: "nodes", state: "live", impl: "x", detail: "ok", verifiedAt: "2026-12-14T15:00:21.764Z" };
  assert.equal(withFreshness(old, at).state, "degraded");
});

test("/status and the watch read the same results health (the assistant limits are built from that same status list)", async () => {
  const at = new Date("2026-12-15T03:41:00Z");
  let state: ResultsState = { ...OBSERVED };
  const store: Store<ResultsState> = { read: () => state, write: (x) => void (state = x), persisted: true };
  const results = routines({}, () => at, { store });
  const notify = notifier(jsonStore(undefined, "n", []));
  const sent: string[] = [];
  const watchNotify = { ...notify, send: (text: string) => (sent.push(text), notify.send(text)) } as typeof notify;
  let watchAt = at;
  const watch = watcher(jsonStore(undefined, "w", { ports: {} }), watchNotify, () => watchAt);
  const vaultDir = mkdtempSync(join(tmpdir(), "orbit-vault-"));
  writeFileSync(join(vaultDir, "now.md"), "Top priority: synthetic.\n");
  const memory = vaultMemory(vaultDir);
  const nodes = devicePresence(async () => ({ Self: { HostName: "h", OS: "linux" }, User: {}, Peer: {} }), "rai@example.com");
  await nodes.refresh();
  const server = buildServer({
    ports: [],
    model: mockModel("test"),
    memory,
    notify,
    schedule: scheduler(jsonStore(undefined, "j", []), notify),
    runs: runner(jsonStore(undefined, "r", []), [memoryReport(memory)], notify),
    tools: toolbox([]),
    nodes,
    jobs: jobRegistry(jsonStore(undefined, "jc", []), Buffer.alloc(32, 1), notify),
    results,
    watch,
    commit: "0".repeat(40),
    owner: "rai@example.com",
    identify: async () => "rai@example.com",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const port = async () => ((await (await fetch(`${base}/status`)).json()).ports as PortStatus[]).find((p) => p.port === "results")!;
    const evening = await port();
    assert.equal(evening.state, "live", evening.detail);
    assert.equal(evening.verifiedAt, "2026-12-14T15:00:21.764Z");
    // The watch reads the same list; hours later on the same evening it has nothing to say about results.
    watchAt = new Date("2026-12-15T07:00:00Z");
    watch.tick();
    assert.deepEqual(sent.filter((t) => t.includes('"results"')), []);
    // Make the plan overdue: /status shows it, and the watch alerts once the problem has lasted.
    state = { ...state, daily: "2026-12-13" };
    const late = await port();
    assert.equal(late.state, "degraded");
    assert.match(late.detail, /daily plan 2026-12-14 OVERDUE/);
    watch.tick();
    watchAt = new Date("2026-12-15T09:00:00Z");
    watch.tick();
    assert.equal(sent.filter((t) => t.includes('"results" is degraded')).length, 1);
  } finally {
    server.close();
  }
});
