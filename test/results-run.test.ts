import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { proposals as newProposals } from "../src/agent.ts";
import type { Proposal } from "../src/agent.ts";
import type { Job } from "../src/jobs.ts";
import type { MemoryPort } from "../src/memory.ts";
import { dailyVaultRecentContext } from "../src/recent-context.ts";
import type { RecentContext, RecentContextPort } from "../src/recent-context.ts";
import { loadNotes } from "../src/results-dry-run.ts";
import { resultsRoutines } from "../src/results-run.ts";
import type { ResultsState } from "../src/results-run.ts";
import type { Notes } from "../src/results.ts";
import type { Store } from "../src/store.ts";
import { noteContent, slugOf, taskNoteSync } from "../src/task-notes.ts";
import { cloneTaskVault, taskVaultSync } from "../src/task-vault.ts";
import { parseCreate, taskFile, taskStore } from "../src/tasks.ts";
import type { Observers, Provenance } from "../src/tasks.ts";
import { VaultError } from "../src/vault/edit.ts";
import type { VaultEdit } from "../src/vault/edit.ts";
import { vaultEdits as newVaultEdits } from "../src/vault/tools.ts";
import { workFile, workSessions } from "../src/work-sessions.ts";
import { MONDAY, vault } from "./results-fixture.ts";
import { rig, say, scripted } from "./threads-fixture.ts";
import { makeFixture, SEED } from "./vault-fixture.ts";

// Running the results layer (docs/results-layer.md): when the routines are due, the real vault pipeline end to end (a throwaway bare
// git repository stands in for GitHub), start/park as a proposal card, task notes, closing work sessions and the daily rolling note.
// Synthetic data only; nothing touches the network, the real vault or a real credential.

const mem = <T,>(initial: T): Store<T> => {
  let v = initial;
  return { read: () => v, write: (x) => void (v = x), persisted: true };
};
const seed = () => ({ ...SEED, ...Object.fromEntries(vault()) });
const noMemory = { invalidate() {} } as unknown as MemoryPort;

test("tick: the review is due from Monday 07:00 and the plan from 06:30; each runs once; a missed Monday is caught up", async () => {
  let at = new Date("2026-12-21T14:20:00Z"); // Monday 06:20 Pacific
  const notes = vault();
  const writes: { paths: string[]; actor: string }[] = [];
  const sent: string[] = [];
  let housekeeping = 0;
  const r = resultsRoutines({
    notes: async () => notes as Notes,
    write: async (edits, meta) => {
      writes.push({ paths: edits.map((e) => e.path), actor: meta.actor });
      // Stand in for the pipeline: the review note now exists.
      for (const e of edits) if (e.op === "create_note") notes.set(e.path, e.content); else if (e.op === "rewrite_note") notes.set(e.path, e.text);
      return { commit: "c".repeat(40) };
    },
    notify: (t) => void sent.push(t),
    store: mem<ResultsState>({}),
    daily: () => void housekeeping++,
    now: () => at,
  });
  assert.deepEqual(await r.tick(), [], "06:20: nothing is due");
  at = new Date("2026-12-21T14:40:00Z"); // 06:40: the plan only
  assert.deepEqual((await r.tick()).map((x) => `${x.routine} ${x.state}`), ["daily-plan written"]);
  at = new Date("2026-12-21T15:01:00Z"); // 07:01: the review
  assert.deepEqual((await r.tick()).map((x) => `${x.routine} ${x.state}`), ["weekly-review written"]);
  assert.deepEqual(writes.map((w) => w.actor), ["daily-plan", "weekly-review"]);
  assert.equal(sent.length, 1, "Rai is told once, by the review; the daily plan is quiet");
  assert.match(sent[0]!, /Weekly review 2026-W52 is written/);
  assert.equal(housekeeping, 1);
  assert.deepEqual(await r.tick(), [], "nothing runs twice");
  at = new Date("2026-12-22T15:00:00Z");
  assert.deepEqual((await r.tick()).map((x) => x.routine), ["daily-plan"], "Tuesday: only the plan");
  // A week in which ORBIT was down on Monday: the review runs on the first tick after, whatever the day.
  at = new Date("2026-12-31T18:00:00Z"); // Thursday of 2026-W53
  assert.deepEqual((await r.tick()).map((x) => x.routine), ["weekly-review", "daily-plan"]);
  assert.match(r.status().detail, /last review week 2026-W53; last daily plan 2026-12-31/);
});

test("tick: a write that fails is reported, retried at most three times that day, and never marked done", async () => {
  const at = MONDAY;
  let tries = 0;
  const store = mem<ResultsState>({});
  const r = resultsRoutines({
    notes: async () => vault() as Notes,
    write: async () => {
      tries++;
      throw new VaultError("push_failed", "The push failed: remote rejected");
    },
    notify: () => assert.fail("nothing is announced when nothing was saved"),
    store,
    now: () => at,
  });
  for (let i = 0; i < 5; i++) await r.tick();
  assert.equal(tries, 6, "three attempts each for the review and the plan, then it waits for tomorrow");
  assert.equal(store.read().weekly, undefined);
  assert.equal(r.status().state, "degraded");
  assert.match(r.status().detail, /LAST ERROR .*NOT saved \(push_failed/);
});

test("pipeline: the weekly review is one verified commit on the remote, with its Log line; the daily plan after it changes nothing", async () => {
  const fx = makeFixture(seed());
  const clone = fx.make({ now: () => MONDAY });
  const sent: string[] = [];
  const r = resultsRoutines({
    notes: async () => {
      await clone.sync();
      return loadNotes(fx.cloneDir) as Notes;
    },
    write: async (edits, meta) => ({ commit: (await clone.write(edits, { kind: "direct" }, { ...meta, batch: true })).commit }),
    notify: (t) => void sent.push(t),
    store: mem<ResultsState>({}),
    now: () => MONDAY,
  });
  const before = fx.remoteLog().trim().split("\n").length;
  const out = await r.run("weekly");
  assert.equal(out.state, "written", out.detail);
  assert.equal(fx.remoteLog().trim().split("\n").length, before + 1, "one commit");
  assert.equal(fx.remoteHead(), out.commit);
  assert.match(fx.remoteLog().split("\n")[0]!, /ORBIT <orbit@users\.noreply\.github\.com>\torbit: weekly review 2026-W52/);
  assert.match(fx.remoteFile("Reviews/2026-W52.md"), /^type: review$/m);
  assert.match(fx.remoteFile("Projects/alpha-shop.md"), /^current: 1$/m);
  assert.match(fx.remoteFile("Cycles/2026-12-14.md"), /\| 2026-W52 \| 20 \|/);
  assert.match(fx.remoteFile("now.md"), /^week: 2026-W52$/m);
  assert.match(fx.remoteFile("Log/2026/2026-12-21-orbit.md"), /orbit: weekly review 2026-W52 \(weekly-review\)/);
  assert.match(fx.remoteFile("Projects/delta-idea.md"), /^status: paused$/m);
  assert.equal(sent.length, 1);
  assert.equal((await r.run("weekly")).state, "skipped");
  assert.equal((await r.run("daily")).state, "nothing-to-change");
  assert.equal(fx.remoteLog().trim().split("\n").length, before + 1);
  // A batch is only for routines: the ordinary limit of 3 edits per write still holds without it.
  const four: VaultEdit[] = [1, 2, 3, 4].map((i) => ({ op: "create_note", path: `Inbox/n${i}.md`, content: "x" }));
  await assert.rejects(clone.write(four, { kind: "direct" }, { actor: "chat" }), /A write holds 1 to 3 edits/);
});

test("start/park: the tool only makes a proposal card; on Rai's confirmation the status changes and the Decisions and Changes lines are written", async () => {
  const fx = makeFixture({ ...seed(), "Projects/gamma-app.md": vault().get("Projects/gamma-app.md")!.replace("status: active", "status: paused") });
  const clone = fx.make();
  const proposals = newProposals(() => MONDAY);
  const edits = newVaultEdits({ clone, memory: noMemory, proposals, now: () => MONDAY });
  const told: string[] = [];
  const r = resultsRoutines({
    notes: async () => {
      await clone.sync();
      return loadNotes(fx.cloneDir) as Notes;
    },
    write: async (e, meta) => ({ commit: (await clone.write(e, { kind: "direct" }, { ...meta, batch: true })).commit }),
    notify: (t) => void told.push(t),
    store: mem<ResultsState>({}),
    vaultEdits: edits,
    now: () => MONDAY,
  });
  const tool = r.tools.find((t) => t.name === "vault_propose_portfolio_change")!;
  await assert.rejects(tool.run({ project: "Projects/alpha-shop.md", change: "start", reason: "x" }), /already active/);
  await assert.rejects(tool.run({ project: "Projects/delta-idea.md", change: "park", reason: "x" }), /not active, so there is nothing to park/);
  await assert.rejects(tool.run({ project: "Projects/delta-idea.md", change: "start", reason: " " }), /a reason is required/);
  await assert.rejects(tool.run({ project: "Projects/nope.md", change: "start", reason: "x" }), /not a project note/);

  const head = fx.remoteHead();
  const out = (await tool.run({ project: "Projects/delta-idea.md", change: "start", reason: "gamma is parked, so a slot is free" })).value as { status: string; proposalId: string; reasons: string[] };
  assert.equal(out.status, "pending-confirmation");
  assert.match(out.reasons.join(), /making a project active/);
  assert.equal(fx.remoteHead(), head, "nothing is written until Rai confirms");
  const card = proposals.peek(out.proposalId) as Proposal & { kind: "vault_edit" };
  assert.equal(card.kind, "vault_edit");

  const confirmed = await edits.confirm(card);
  assert.equal(confirmed.code, 200, JSON.stringify(confirmed.body));
  // The follow-up write is started by the settlement; wait for the remote to move past the confirmed commit.
  for (let i = 0; i < 100 && fx.remoteHead() === confirmed.body.commit; i++) await new Promise((res) => setTimeout(res, 50));
  assert.match(fx.remoteFile("Projects/delta-idea.md"), /^status: active$/m);
  assert.match(fx.remoteFile("Projects/delta-idea.md"), /## Decisions\n- 2026-12-12 Made active as a cycle outcome \(Rai\)\.\n- 2026-12-21 Started \(status paused → active\), confirmed by Rai: gamma is parked, so a slot is free\n/);
  assert.match(fx.remoteFile("Cycles/2026-12-14.md"), /## Changes \(dated, with the reason\)\n- 2026-12-12 cycle activated by Rai\.\n- 2026-12-21 \[\[delta-idea\]\]: Started \(status paused → active\), confirmed by Rai: gamma is parked/);
  assert.deepEqual(told, []);

  // A fourth active project is refused before any card is made.
  await assert.rejects(tool.run({ project: "Projects/gamma-app.md", change: "start", reason: "x" }), /3 projects are already active and the limit is 3/);
});

// ---- task notes ----------------------------------------------------------------------------------------------------------------

const HUMAN: Provenance = { actor: "human", via: "task-panel" };
const noObs: Observers = { proposal: () => ({ state: "unknown" }), job: () => ({ found: false, why: "none" }) };

test("task notes: a new task gets a note in the vault's task schema, and the note follows the task; older tasks wait for the backfill", async () => {
  const fx = makeFixture(seed());
  const clone = fx.make();
  let at = new Date("2026-12-21T18:00:00Z");
  const now = () => at;
  const tasks = taskStore(taskFile(mkdtempSync(join(tmpdir(), "orbit-tasknotes-"))), now);
  const make = (title: string, project?: string) => tasks.create(parseCreate({ title, goal: "A synthetic goal that is long enough to be one.", acceptance: ["It works", "A test proves it"], ...(project ? { project } : {}) } as never, at), HUMAN, () => randomUUID()).task;
  const old = make("Old import cleanup");
  at = new Date("2026-12-21T19:00:00Z");
  const since = at.toISOString();
  const port = {
    read: async (p: string) => {
      await clone.sync();
      return clone.readNoteQueued(p);
    },
    write: async (edits: VaultEdit[], summary: string) => ({ commit: (await clone.write(edits, { kind: "direct" }, { actor: "task-notes", summary })).commit }),
  };
  const lines = taskVaultSync({ tasks, port: cloneTaskVault(clone), observers: noObs, now });
  const sync = taskNoteSync({ tasks, port, statusLine: (id) => lines.sync(id), since, now });

  assert.deepEqual(await sync.sweep(), [], "a task from before the switch is not swept in");
  at = new Date("2026-12-21T19:05:00Z");
  const t = make("Wire the Payment link!", "alpha-shop");
  const made = await sync.sweep();
  assert.deepEqual(made.map((r) => `${r.action} ${r.note}`), ["created Tasks/wire-the-payment-link.md"]);
  const note = fx.remoteFile("Tasks/wire-the-payment-link.md");
  // What scripts/check.sh requires of a task note, and what the Bases views read.
  assert.match(note, /^type: task$/m);
  assert.match(note, /^status: next$/m);
  assert.match(note, /^priority: [1-4]$/m);
  assert.match(note, /^aliases:\n  - "Wire the Payment link!"$/m);
  assert.match(note, /^project: "\[\[alpha-shop\]\]"$/m);
  assert.match(note, /^origin: orbit$/m);
  assert.match(note, new RegExp(`^orbit_task: ${t.id}$`, "m"));
  assert.match(note, /^created: 2026-12-21\nupdated: 2026-12-21\ncompleted:$/m);
  assert.match(note, /## Context\n[\s\S]*Goal: A synthetic goal[\s\S]*Done when:\n- It works\n- A test proves it\n\n## Notes\n/);
  assert.deepEqual(tasks.get(t.id)!.vault && { note: tasks.get(t.id)!.vault!.note, heading: tasks.get(t.id)!.vault!.heading }, { note: "Tasks/wire-the-payment-link.md", heading: "## Notes" });

  // The first status line follows, with no manual sync; an unchanged task then costs nothing.
  assert.deepEqual((await sync.sweep()).map((r) => r.action), ["line"]);
  assert.match(fx.remoteFile("Tasks/wire-the-payment-link.md"), /## Notes\n- 2026-12-21 Note created by ORBIT from its task record\.\n- 2026-12-21 ORBIT task status: active; next: not set; acceptance evidence: 0\/2 criteria; requests waiting: 0 \(orbit-task /);
  assert.equal(tasks.get(t.id)!.vault!.sync.state, "synced");
  const head = fx.remoteHead();
  assert.deepEqual(await sync.sweep(), []);
  assert.equal(fx.remoteHead(), head);

  // Paused -> someday; cancelled -> dropped with a completed date. Rai's own edit to the note is kept.
  fx.elsewhere({ "Tasks/wire-the-payment-link.md": fx.remoteFile("Tasks/wire-the-payment-link.md").replace("priority: 3", "priority: 1") + "- Rai: do this first.\n" });
  tasks.setLifecycle(t.id, tasks.get(t.id)!.rev, "paused", HUMAN, "later");
  assert.deepEqual((await sync.sweep()).map((r) => r.action), ["status"]);
  assert.match(fx.remoteFile("Tasks/wire-the-payment-link.md"), /^status: someday$/m);
  tasks.setLifecycle(t.id, tasks.get(t.id)!.rev, "cancelled", HUMAN, "not needed");
  await sync.sweep();
  const ended = fx.remoteFile("Tasks/wire-the-payment-link.md");
  assert.match(ended, /^status: dropped$/m);
  assert.match(ended, /^completed: 2026-12-21$/m);
  assert.match(ended, /^priority: 1$/m);
  assert.match(ended, /- Rai: do this first\.\n/);
  assert.match(ended, /ORBIT task status: cancelled/);

  // The backfill lists first, and writes only when asked.
  const listed = await sync.backfill(false);
  assert.deepEqual(listed.map((r) => `${r.action} ${r.note}`), ["would-create Tasks/old-import-cleanup.md"]);
  assert.equal(tasks.get(old.id)!.vault, undefined);
  const applied = await sync.backfill(true);
  assert.deepEqual(applied.map((r) => `${r.action} ${r.note}`), ["created Tasks/old-import-cleanup.md"]);
  assert.match(fx.remoteFile("Tasks/old-import-cleanup.md"), /^created: 2026-12-21$/m);
  assert.equal(noteContent(tasks.get(old.id)!, at, undefined).includes("project:"), false);
});

test("task notes: a taken name gets the date; a note Rai linked by hand only ever gets the status line; a failed write backs off", async () => {
  const fx = makeFixture({ ...seed(), "Tasks/pay-water-bill.md": vault().get("Tasks/pay-water-bill.md")!, "Tasks/hand-linked.md": "---\ntype: task\nstatus: next\npriority: 2\n---\n## Status\n" });
  const clone = fx.make();
  let at = new Date("2026-12-21T19:00:00Z");
  const now = () => at;
  const tasks = taskStore(taskFile(undefined), now);
  const make = (input: Record<string, unknown>) => tasks.create(parseCreate({ goal: "A synthetic goal that is long enough to be one.", acceptance: ["It works"], ...input } as never, at), HUMAN, () => randomUUID()).task;
  let broken = false;
  const port = {
    read: async (p: string) => {
      await clone.sync();
      return clone.readNoteQueued(p);
    },
    write: async (edits: VaultEdit[], summary: string) => {
      if (broken) throw new VaultError("sync_failed", "no network");
      return { commit: (await clone.write(edits, { kind: "direct" }, { actor: "task-notes", summary })).commit };
    },
  };
  const lines = taskVaultSync({ tasks, port: cloneTaskVault(clone), observers: noObs, now });
  const sync = taskNoteSync({ tasks, port, statusLine: (id) => lines.sync(id), since: "2026-01-01T00:00:00.000Z", now });
  assert.equal(slugOf("  Émile's ’quoted’ — title/with: stuff  "), "emile-s-quoted-title-with-stuff");
  assert.equal(slugOf("!!!"), "task");

  make({ title: "Pay water bill" });
  assert.deepEqual((await sync.sweep()).map((r) => r.note), ["Tasks/pay-water-bill-2026-12-21.md"], "Rai's own note of that name is not touched");
  assert.match(fx.remoteFile("Tasks/pay-water-bill.md"), /^origin: laptop$/m);

  const linked = make({ title: "Hand linked", vaultNote: "Tasks/hand-linked.md", vaultHeading: "## Status" });
  await sync.sweep();
  await sync.sweep();
  tasks.setLifecycle(linked.id, tasks.get(linked.id)!.rev, "paused", HUMAN, "later");
  await sync.sweep();
  const hand = fx.remoteFile("Tasks/hand-linked.md");
  assert.match(hand, /^status: next$/m, "front matter of a note ORBIT did not create is never changed");
  assert.match(hand, /## Status\n\n- 2026-12-21 ORBIT task status: active[\s\S]*- 2026-12-21 ORBIT task status: paused/);

  broken = true;
  const t = make({ title: "Cannot be saved" });
  assert.match((await sync.sweep())[0]!.detail, /NOT saved \(sync_failed: no network\)/);
  assert.deepEqual(await sync.sweep(), [], "not retried straight away");
  assert.equal(sync.failures()[0]!.task, t.id);
  broken = false;
  at = new Date(at.getTime() + 6 * 60_000);
  assert.deepEqual((await sync.sweep()).map((r) => r.action), ["created"]);
  assert.deepEqual(sync.failures(), []);
});

// ---- work sessions -------------------------------------------------------------------------------------------------------------

test("work sessions: closeStale closes the ones that are over and quiet, and leaves the rest open", () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-work-"));
  const now = new Date("2026-12-21T18:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const ws = (n: number, days: number) => ({ id: `work:00000000-0000-4000-8000-00000000000${n}`, createdAt: ago(days), origin: { session: "assistant:assistant", basis: "server-turn" }, createdBy: `p${n}`, lifecycle: "open" });
  const link = (n: number, days: number, state: string, job?: string) => ({ proposal: `p${n}`, workSession: `work:00000000-0000-4000-8000-00000000000${n}`, origin: { session: "assistant:assistant", basis: "server-turn" }, attachment: "new", confirmedAt: ago(days), launch: { state, ...(job ? { job } : {}) } });
  const job = (id: string, state: Job["state"], lastDays: number) => ({ id, state, lastEventAt: ago(lastDays), events: [] }) as unknown as Job;
  const J = (n: number) => `${"0".repeat(11)}${n}`;
  writeFileSync(join(dir, "work-sessions.json"), JSON.stringify({
    v: 1,
    sessions: [ws(1, 30), ws(2, 30), ws(3, 30), ws(4, 30), ws(5, 2), ws(6, 40), ws(7, 20), { future: "record this build does not understand" }],
    links: [link(1, 30, "launched", J(1)), link(2, 30, "launched", J(2)), link(3, 30, "launched", J(3)), link(4, 30, "ambiguous", J(4)), link(5, 2, "failed"), link(6, 40, "launched", J(6)), link(7, 20, "launched", J(7))],
  }));
  const jobs = { all: () => [job(J(1), "done", 10), job(J(2), "running", 10), job(J(3), "failed", 3), job(J(4), "done", 10)], health: () => "ok" };
  const work = workSessions(workFile(dir), () => now);
  assert.equal(work.sessions().length, 7);
  assert.deepEqual(work.closeStale(undefined), [], "no job store, nothing is closed");
  const closed = work.closeStale(jobs);
  assert.deepEqual(closed.map((s) => s.id.slice(-1)).sort(), ["1", "6"]);
  // 1: its run ended 10 days ago. 2: still running. 3: ended 3 days ago (not quiet for 7). 4: an unresolved launch. 5: 2 days old.
  // 6: its job left the job store more than 30 days ago. 7: its job left the job store, but too recently to call it over.
  const one = work.session(closed.find((s) => s.id.endsWith("1"))!.id)!;
  assert.equal(one.lifecycle, "closed");
  assert.equal(one.closedAt, now.toISOString());
  assert.match(one.closedWhy!, /expired: every run ended and nothing happened for 7 days/);
  assert.match(work.session(closed.find((s) => s.id.endsWith("6"))!.id)!.closedWhy!, /1 run\(s\) are no longer in the job store; their end is not known/);
  assert.deepEqual(work.closeStale(jobs), [], "closing is done once");
  assert.equal(work.status().state === "live" && work.status().open, 5);
  // A closed work session takes no new launch; the record this build does not understand is still in the file.
  assert.throws(() => work.plan({ workSession: one.id, as: "follow-up" }, { session: "assistant:assistant", basis: "server-turn" }), /cannot take this launch/);
  const reread = workSessions(workFile(dir), () => now);
  assert.equal(reread.sessions().filter((s) => s.lifecycle === "closed").length, 2);
  assert.equal(JSON.parse(JSON.stringify(workFile(dir).load())).sessions.length, 8);
  assert.equal(reread.close(ws(2, 30).id, "Rai closed it")!.closedWhy, "Rai closed it");
  assert.equal(reread.close(ws(2, 30).id, "again"), undefined);
});

// ---- the rolling note ------------------------------------------------------------------------------------------------------------

test("rolling note: every rewrite is saved locally, the vault gets the first of each day, and a failed vault write does not lose the note", async () => {
  let at = new Date("2026-12-21T17:00:00Z");
  const port = (fail = () => false) => {
    let note: RecentContext | undefined;
    const writes: string[] = [];
    const p: RecentContextPort = {
      read: async () => note,
      write: async (n) => {
        if (fail()) throw new Error("vault down");
        note = n;
        writes.push(n.text);
      },
      describe: () => "fake",
    };
    return { p, writes };
  };
  const local = port();
  let down = false;
  const inVault = port(() => down);
  const daily = dailyVaultRecentContext({ local: local.p, vault: inVault.p, now: () => at, zone: "America/Los_Angeles" });
  const write = (text: string) => daily.write({ text, updatedAt: at.toISOString(), sources: ["t1"] }, { isOwner: true });
  await write("one");
  at = new Date("2026-12-21T20:00:00Z");
  await write("two");
  at = new Date("2026-12-22T06:00:00Z"); // still Monday evening in Pacific time
  await write("three");
  assert.deepEqual(local.writes, ["one", "two", "three"]);
  assert.deepEqual(inVault.writes, ["one"], "one vault write for the day");
  assert.equal((await daily.read())!.text, "three", "ORBIT reads its own latest");
  at = new Date("2026-12-22T17:00:00Z");
  down = true;
  await write("four");
  assert.deepEqual(local.writes.at(-1), "four");
  assert.match(daily.describe(), /today's vault copy was NOT written: vault down/);
  down = false;
  at = new Date("2026-12-22T18:00:00Z");
  await write("five");
  assert.deepEqual(inVault.writes, ["one", "five"], "the next rewrite carries it once the vault is back");
  assert.equal(daily.describe().includes("NOT written"), false);
});

// ---- place the work, on a real server turn ----------------------------------------------------------------------------------------

test("server: an owner turn carries the place-the-work block and the routine tools; without the results layer nothing changes", async () => {
  const model = scripted([say("ok")]);
  const routines = resultsRoutines({ notes: async () => vault() as Notes, write: async () => assert.fail("no write in this test"), notify: () => {}, store: mem<ResultsState>({}), now: () => new Date("2026-12-18T18:00:00Z") });
  const r = rig({ model, vault: Object.fromEntries(vault()), extra: () => ({ results: routines }) });
  const id = (await r.create()).id;
  assert.equal((await r.send(id, "please add dark mode to the gamma app")).status, 200);
  const owner = model.seen.at(-1)!;
  assert.match(owner.notes ?? "", /<orbit-data name="cycle">\nPlace the work \(the vault's AGENTS\.md section 8\)/);
  assert.match(owner.notes ?? "", /If it fits none, do not refuse and do not silently switch: capture it/);
  assert.match(owner.notes ?? "", /Active outcomes:\n- alpha shop \(alpha-shop\): paying customers, now 0 of 3, due 2027-03-07/);
  assert.match(owner.notes ?? "", /This week's commitments:\n- Wire the payment link for alpha-shop/);
  for (const t of ["vault_weekly_review", "vault_daily_plan", "vault_propose_portfolio_change"]) assert.ok(owner.tools.includes(t), t);
  // Without the results layer (the default) nothing changes for the owner either.
  const plain = scripted([say("ok")]);
  const off = rig({ model: plain, vault: Object.fromEntries(vault()) });
  await off.send((await off.create()).id, "hello");
  assert.equal((plain.seen.at(-1)!.notes ?? "").includes("Place the work"), false);
  assert.equal(plain.seen.at(-1)!.tools.some((t) => t.startsWith("vault_weekly")), false);
});
