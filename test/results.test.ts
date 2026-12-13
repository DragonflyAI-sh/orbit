import assert from "node:assert/strict";
import { test } from "node:test";
import { cycleBlock, dailyPlan, isoWeek, mondayOf, planDay, weeklyReview } from "../src/results.ts";
import { dryRunRoutine } from "../src/results-dry-run.ts";
import { planEdits } from "../src/results-run.ts";
import { applyEdit, areaOf, classify } from "../src/vault/edit.ts";
import type { VaultEdit } from "../src/vault/edit.ts";
import { CYCLE, MONDAY, project, task, vault } from "./results-fixture.ts";

// The vault's results layer (docs/results-layer.md): the write policy for it, the weekly review, the daily plan and the "place the
// work" block. Pure functions over synthetic notes; no disk, git, model or network.

const verdict = (files: Map<string, string>, edit: VaultEdit) => classify(applyEdit(edit, (p) => files.get(p)));
const apply = (files: Map<string, string>, edits: VaultEdit[]) => {
  const { planned, files: out } = planEdits(edits, (p) => files.get(p));
  const next = new Map(files);
  for (const [p, t] of out) if (t === null) next.delete(p); else next.set(p, t);
  return { planned, next };
};

test("ISO weeks: year boundaries and Mondays", () => {
  assert.equal(isoWeek("2026-12-14"), "2026-W51");
  assert.equal(isoWeek("2026-12-20"), "2026-W51");
  assert.equal(isoWeek("2026-12-21"), "2026-W52");
  assert.equal(isoWeek("2026-12-28"), "2026-W53");
  assert.equal(isoWeek("2027-01-03"), "2026-W53");
  assert.equal(isoWeek("2027-01-04"), "2027-W01");
  assert.equal(isoWeek("2024-12-30"), "2025-W01");
  assert.equal(mondayOf("2026-12-20"), "2026-12-14");
});

test("policy: Reviews/ and Cycles/ are writable only in their exact shapes", () => {
  assert.equal(areaOf("Reviews/2026-W52.md").area, "direct");
  assert.equal(areaOf("Cycles/2026-12-14.md").area, "direct");
  for (const p of ["Reviews/notes.md", "Reviews/2026-W5.md", "Reviews/sub/2026-W52.md", "Cycles/next.md", "reviews/2026-W52.md"]) assert.equal(areaOf(p).area, "outside", p);
  const v = vault();
  assert.equal(verdict(v, { op: "create_note", path: "Reviews/2026-W52.md", content: "---\ntype: review\n---\nx" }).kind, "direct");
  assert.equal(verdict(v, { op: "create_note", path: "Reviews/2026-W50.md", content: "just text" }).kind, "refused");
  assert.equal(verdict(v, { op: "archive_note", path: "Cycles/2026-12-14.md" }).kind, "refused");
});

test("policy: starting, parking, stopping a project and changing its goal, target or stop rule need Rai; `current` and the log do not", () => {
  const v = vault();
  const protectedBy = (edit: VaultEdit) => {
    const r = verdict(v, edit);
    return r.kind === "protected" ? r.reasons.join("; ") : r.kind;
  };
  assert.match(protectedBy({ op: "set_frontmatter", path: "Projects/alpha-shop.md", key: "status", value: "paused" }), /parking or stopping an active project/);
  assert.match(protectedBy({ op: "set_frontmatter", path: "Projects/alpha-shop.md", key: "status", value: "done" }), /parking or stopping/);
  assert.match(protectedBy({ op: "set_frontmatter", path: "Projects/delta-idea.md", key: "status", value: "active" }), /making a project active/);
  assert.match(protectedBy({ op: "archive_note", path: "Projects/alpha-shop.md" }), /archiving an active project/);
  for (const key of ["measure", "goal", "target", "stop_by"]) assert.match(protectedBy({ op: "set_frontmatter", path: "Projects/alpha-shop.md", key, value: "9" }), new RegExp(`changing a project's ${key}`), key);
  assert.match(protectedBy({ op: "replace_text", path: "Projects/alpha-shop.md", find: "cut scope to one platform and ship", replace: "carry on" }), /stop rule/);
  // The same change through a whole-note save or a replaced passage is judged the same way.
  const text = v.get("Projects/alpha-shop.md")!;
  assert.match(protectedBy({ op: "replace_text", path: "Projects/alpha-shop.md", find: "status: active", replace: "status: paused" }), /parking or stopping/);
  assert.match(protectedBy({ op: "replace_text", path: "Projects/alpha-shop.md", find: "type: project\n", replace: "" }), /direct/);
  const untyped = new Map(v).set("Projects/alpha-shop.md", text.replace("type: project\n", ""));
  assert.equal(verdict(untyped, { op: "set_frontmatter", path: "Projects/alpha-shop.md", key: "status", value: "paused" }).kind, "protected", "removing `type` is not a way around the rule");
  // Direct: the number, the resume point, the log, a paused project's own bookkeeping, a new idea, archiving a paused project.
  assert.equal(protectedBy({ op: "set_frontmatter", path: "Projects/alpha-shop.md", key: "current", value: 1 }), "direct");
  assert.equal(protectedBy({ op: "append_section", path: "Projects/alpha-shop.md", heading: "## Log", text: "- 2026-12-21 current: 2" }), "direct");
  assert.equal(protectedBy({ op: "append_section", path: "Projects/alpha-shop.md", heading: "## Resume here", text: "- next step" }), "direct");
  assert.equal(protectedBy({ op: "set_frontmatter", path: "Projects/delta-idea.md", key: "queue", value: 2 }), "direct");
  assert.equal(protectedBy({ op: "set_frontmatter", path: "Projects/delta-idea.md", key: "status", value: "idea" }), "direct");
  assert.equal(protectedBy({ op: "create_note", path: "Projects/new-idea.md", content: "---\ntype: project\nstatus: idea\nmeasure: \"signups\"\n---\n" }), "direct");
  assert.match(protectedBy({ op: "create_note", path: "Projects/new-active.md", content: "---\ntype: project\nstatus: active\n---\n" }), /making a project active/);
  assert.equal(protectedBy({ op: "archive_note", path: "Projects/delta-idea.md" }), "direct");
});

test("policy: a cycle's status and Outcomes need Rai; a Scoreboard row, a Changes line and a new draft do not", () => {
  const v = vault();
  const kind = (edit: VaultEdit) => verdict(v, edit).kind;
  assert.equal(kind({ op: "set_frontmatter", path: "Cycles/2026-12-14.md", key: "status", value: "closed" }), "protected");
  assert.equal(kind({ op: "replace_text", path: "Cycles/2026-12-14.md", find: "| 3 | [[gamma-app]] |", replace: "| 3 | [[delta-idea]] |" }), "protected");
  assert.equal(kind({ op: "append_section", path: "Cycles/2026-12-14.md", heading: "## Scoreboard (one row per weekly review)", text: "| 2026-W52 | 20 |  | 1/3 | 1 / 3 | 0 / 4 |  | [[2026-W52]] |" }), "direct");
  assert.equal(kind({ op: "append_section", path: "Cycles/2026-12-14.md", heading: "## Changes (dated, with the reason)", text: "- 2026-12-21 x" }), "direct");
  assert.equal(kind({ op: "create_note", path: "Cycles/2027-03-08.md", content: CYCLE.replace("status: active", "status: draft") }), "direct");
  assert.equal(kind({ op: "create_note", path: "Cycles/2027-03-08.md", content: CYCLE }), "protected");
});

test("weekly review: one direct commit with the review note, `current` from evidence, the cycle row and now.md", () => {
  const v = vault();
  const r = weeklyReview(v, MONDAY);
  assert.equal(r.skipped, undefined);
  assert.deepEqual(r.edits.map((e) => `${e.op} ${e.path}`), ["set_frontmatter Projects/alpha-shop.md", "create_note Reviews/2026-W52.md", "rewrite_note Cycles/2026-12-14.md", "rewrite_note now.md"]);
  const { planned, next } = apply(v, r.edits);
  assert.deepEqual(planned.map((p) => p.verdict.kind), ["direct", "direct", "direct", "direct"], "every routine edit is a direct write");
  assert.equal(planned.some((p) => p.secret), false);

  // `current` moved only where a dated line states it.
  assert.match(next.get("Projects/alpha-shop.md")!, /^current: 1$/m);
  assert.match(next.get("Projects/beta-tool.md")!, /^current: 0$/m);
  assert.equal(next.get("Projects/beta-tool.md"), v.get("Projects/beta-tool.md"), "no evidence: the note is not touched");

  const review = next.get("Reviews/2026-W52.md")!;
  assert.match(review, /^type: review$/m);
  assert.match(review, /^week: 2026-W52$/m);
  assert.match(review, /^cycle: "\[\[2026-12-14\]\]"$/m);
  assert.match(review, /^capacity_planned: 20$/m);
  assert.match(review, /^hours_spent:$/m, "hours are not recorded anywhere, so none are claimed");
  assert.match(review, /^commitments_made: 3$/m);
  assert.match(review, /^commitments_done: 1$/m);
  assert.match(review, /Execution score: done ÷ made = 1 ÷ 3 = 33%/);
  assert.match(review, /\| \[\[wire-payment-link\]\] for \[\[alpha-shop\]\] \| \[\[alpha-shop\]\] \| yes \| \[\[wire-payment-link\]\] is `done` \(completed 2026-12-17\) \|/);
  assert.match(review, /\| no \| \[\[write-first-review\]\] is `next` \|/);
  assert.match(review, /\| no \| not linked to a task note, so ORBIT cannot verify it; Rai to confirm \|/);
  assert.match(review, /\| \[\[alpha-shop\]\] \| paying customers \| 0 \| 0 \| 1 \| 3 \| 2027-03-07 \|.*updated from \[\[alpha-shop\]\] Log, 2026-12-17/);
  assert.match(review, /- \[\[wire-payment-link\]\] \(completed 2026-12-17\)/);
  assert.match(review, /call-the-plumber\]\]: waiting on the plumber, follow-up was 2026-12-15/);
  assert.match(review, /send-slides-to-sam\]\]: commitment, due 2026-12-23/);
  for (const h of ["## Scoreboard", "## Last week's commitments", "## Shipped / finished", "## Stop rules and targets", "## Active projects", "## Portfolio changes", "## Queue", "## Waiting and commitments to people", "## Next week", "## Not next week"]) assert.ok(review.includes(h), h);
  assert.match(review, /Capacity: 20 focused hours \(carried\) from 2026-W51/);

  // The cycle got exactly one new row, and nothing else in it changed.
  const cycle = next.get("Cycles/2026-12-14.md")!;
  assert.match(cycle, /\| 2026-W51 \| 20 \|.*\n\| 2026-W52 \| 20 \|  \| 1\/3 \| 1 \/ 3 \| 0 \/ 4 \| no value \/ no goal \| \[\[2026-W52\]\] \|\n\n## Changes/);
  assert.match(cycle, /^updated: 2026-12-21$/m, "dates are written bare, as the vault writes them");
  assert.equal(cycle.replace(/\| 2026-W52 .*\n/, "").replace("updated: 2026-12-21", "updated: 2026-12-12"), CYCLE);

  // now.md: this week, carried capacity marked, unfinished commitments carried, sections in the conventions' order, under 8 KB.
  const now = next.get("now.md")!;
  assert.match(now, /^updated: 2026-12-21\nweek: 2026-W52\ncapacity_hours: 20$/m);
  assert.match(now, /## This week \(2026-W52, starts Mon 2026-12-21\)\nCapacity: 20 focused hours \(carried\) from 2026-W51\. Rai, how many focused hours do you expect this week\?\nReview: \[\[2026-W52\]\]\. Last week's execution score: 1\/3\./);
  assert.match(now, /Commitments \(at most 4\):\n1\. \[\[write-first-review\|Write the first review\]\] for \[\[beta-tool\]\]\n2\. \[\[gamma-app\]\]: Rai sets the measure\.\n3\. \[\[email-five-prospects\|email five prospects\]\] for \[\[alpha-shop\]\] \(suggested: its top open task\)\n/);
  assert.match(now, /\| \[\[alpha-shop\]\] \| paying customers \| 1 \| 3 \| 2027-03-07 \|/);
  const order = ["## This week", "## Scoreboard", "## Today", "## Questions for Rai", "## Not now"].map((h) => now.indexOf(h));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every((i) => i > 0));
  assert.match(now, /1\. \(2026-12-21\) \[\[gamma-app\]\] is a cycle outcome but has no measure, goal, target, stop_by, stop rule\./);
  assert.match(now, /2\. \(2026-12-12\) Which areas exist/, "open questions are kept");
  assert.match(now, /## Today\nPlan for 2026-12-21 \(Mon\)/);
  assert.ok(Buffer.byteLength(now) < 8192);
  assert.equal(now.includes("old plan"), false, "now.md holds no history");

  // Decisions: asked, never applied. No edit among the routine's edits touches a status, goal, target or stop rule.
  assert.deepEqual(r.decisions.map((d) => d.kind).sort(), ["capacity", "current", "incomplete"]);
  assert.match(r.message, /Weekly review 2026-W52 is written.*1 of 3 commitments done/);
  assert.match(r.message, /I need these from you:/);
});

test("weekly review: idempotent, and it says when a week was missed", () => {
  const v = vault();
  const { next } = apply(v, weeklyReview(v, MONDAY).edits);
  const again = weeklyReview(next, new Date(MONDAY.getTime() + 3 * 86_400_000));
  assert.match(again.skipped ?? "", /Reviews\/2026-W52\.md already exists/);
  assert.deepEqual(again.edits, []);
  // Two weeks later with no W53 review in between: the review says so in now.md.
  const late = weeklyReview(next, new Date("2027-01-04T16:00:00Z"));
  const now = late.edits.find((e) => e.path === "now.md") as { text: string };
  assert.match(now.text, /Missed review: there is no Reviews\/2026-W53\.md, so 2026-W53 was not reviewed\./);
});

test("weekly review: a project past its target or stop date is a decision for Rai with no edit; a free slot proposes the queue head as a protected edit", () => {
  const v = vault({
    "Projects/beta-tool.md": project({ id: "beta-tool", measure: "weeks in a row", goal: "4", current: "1", target: "2026-12-20", stopBy: "2026-12-15" }),
    "Projects/gamma-app.md": project({ id: "gamma-app", status: "paused" }),
  });
  const r = weeklyReview(v, MONDAY);
  const target = r.decisions.find((d) => d.kind === "target")!;
  assert.match(target.text, /\[\[beta-tool\]\] is at or past target 2026-12-20 and stop_by 2026-12-15 with weeks in a row at 1 \(goal 4\)\. Decide one: ship what exists, cut scope, set a new date with a new stop rule, or stop\./);
  assert.equal(target.edit, undefined, "which of the four it is, is Rai's call");
  const start = r.decisions.find((d) => d.kind === "start")!;
  assert.match(start.text, /A slot is free \(2 of 3 active\) and \[\[delta-idea\]\] is first in the queue/);
  assert.deepEqual(start.edit, { op: "set_frontmatter", path: "Projects/delta-idea.md", key: "status", value: "active" });
  assert.equal(verdict(v, start.edit!).kind, "protected", "the decision's edit can only ever be a proposal");
  assert.equal(r.edits.some((e) => e.path === "Projects/delta-idea.md" || (e.op === "set_frontmatter" && e.key !== "current")), false);
  const { planned } = apply(v, r.edits);
  assert.ok(planned.every((p) => p.verdict.kind === "direct"));
  const review = (r.edits.find((e) => e.op === "create_note") as { content: string }).content;
  assert.match(review, /- Start: A slot is free/);
  assert.match(review, /## Stop rules and targets\n.*\n- \[\[beta-tool\]\] is at or past/);
});

test("weekly review: with no active cycle and too many active projects it writes the review, scores nothing and invents nothing", () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 6; i++) many[`Projects/extra-${i}.md`] = project({ id: `extra-${i}`, measure: "", goal: "", target: "", stopBy: "", stop: "" });
  const v = vault({ ...many, "Cycles/2026-12-14.md": CYCLE.replace("status: active", "status: draft"), "Reviews/2026-W51.md": undefined, "now.md": vault().get("now.md")!.replace("week: 2026-W51", "week: 2026-W52").replace("capacity_hours: 20", "capacity_hours:") });
  const r = weeklyReview(v, MONDAY);
  const { planned, next } = apply(v, r.edits);
  assert.deepEqual(r.edits.map((e) => e.path), ["Projects/alpha-shop.md", "Reviews/2026-W52.md", "now.md"], "no cycle row without an active cycle");
  assert.ok(planned.every((p) => p.verdict.kind === "direct"));
  const review = next.get("Reviews/2026-W52.md")!;
  assert.match(review, /No active cycle, so there are no outcomes to score\./);
  assert.match(review, /Execution score: none\. No commitments were recorded for 2026-W51\./);
  assert.match(review, /- Park: 9 projects are `active`; the limit is 3\. Rai chooses which 6 to park/);
  assert.match(review, /^cycle: ""$/m);
  const now = next.get("now.md")!;
  assert.match(now, /Capacity: not set\. Rai, how many focused hours/);
  assert.match(now, /^capacity_hours:$/m);
  assert.match(now, /No active cycle yet, so no numbers\./);
  // now.md already described this week: its commitments are kept as they are, not replaced by suggestions.
  assert.match(now, /1\. \[\[wire-payment-link\|Wire the payment link\]\] for \[\[alpha-shop\]\]\n2\. /);
  assert.deepEqual(r.decisions.map((d) => d.kind).sort(), ["capacity", "cycle", "limit"]);
});

test("daily plan: commitments first, then overdue; fits the day's hours; rewrites only Today; no change means no edit", () => {
  const v = vault();
  const after = apply(v, weeklyReview(v, MONDAY).edits).next;
  const plan = planDay(after, "2026-12-21");
  assert.equal(plan.hours, 3.2);
  assert.match(plan.basis, /20 h this week × 80% ÷ 5 days/);
  assert.deepEqual(plan.must.map((l) => l.replace(/\|[^\]]*\]\]/, "]]")), [
    "[[gamma-app]]: Rai sets the measure. (this week's commitment; no task note)",
    "[[write-first-review]] (P2, 1h) this week's commitment",
    "[[email-five-prospects]] (P2, 2h) this week's commitment",
  ]);
  assert.deepEqual(plan.should.map((l) => l.slice(0, 17)), ["[[pay-water-bill|"], "an overdue item is never dropped to make the day fit");
  assert.equal(plan.carried, 0);
  assert.match(plan.chase[0]!, /^Chase the plumber: \[\[call-the-plumber/);

  // The daily routine on the next day touches only `## Today` and `updated`.
  const tuesday = new Date("2026-12-22T15:00:00Z");
  const d = dailyPlan(after, tuesday);
  assert.deepEqual(d.edits.map((e) => `${e.op} ${e.path}`), ["rewrite_note now.md"]);
  const { planned, next } = apply(after, d.edits);
  assert.equal(planned[0]!.verdict.kind, "direct");
  const strip = (t: string) => t.replace(/## Today\n[\s\S]*?\n## Questions/, "## Questions").replace(/^updated: .*$/m, "");
  assert.equal(strip(next.get("now.md")!), strip(after.get("now.md")!));
  assert.match(next.get("now.md")!, /^updated: 2026-12-22$/m);
  assert.match(next.get("now.md")!, /## Today\nPlan for 2026-12-22 \(Tue\): about 3\.2 focused hours/);
  assert.deepEqual(dailyPlan(next, tuesday).edits, [], "a second run the same day changes nothing");

  // An existing journal note with an empty Plan section gets the plan; one with a plan, or no journal note, is left alone.
  const withJournal = new Map(after).set("Journal/2026-12-22.md", "# Tuesday\n\n## Plan\n\n## Notes\nRai's own words.\n");
  const j = dailyPlan(withJournal, tuesday);
  assert.deepEqual(j.edits.map((e) => `${e.op} ${e.path}`), ["rewrite_note now.md", "append_section Journal/2026-12-22.md"]);
  assert.ok(apply(withJournal, j.edits).planned.every((p) => p.verdict.kind === "direct"));
  assert.match(apply(withJournal, j.edits).next.get("Journal/2026-12-22.md")!, /## Plan\n\nPlan for 2026-12-22[\s\S]*\n## Notes\nRai's own words\.\n$/);
  const filled = new Map(after).set("Journal/2026-12-22.md", "## Plan\n- already planned\n");
  assert.equal(dailyPlan(filled, tuesday).edits.some((e) => e.path.startsWith("Journal/")), false);

  assert.match(dailyPlan(new Map(), tuesday).skipped ?? "", /now\.md does not exist/);
});

test("daily plan: with no capacity it assumes 4 hours, and an empty week says so plainly", () => {
  const v = new Map([["now.md", "---\ntype: now\nupdated: 2026-12-01\nweek: 2026-W40\ncapacity_hours:\n---\n# Now\n\n## Today\n- old\n\n## Questions for Rai\n1. None open.\n"]]);
  const d = dailyPlan(v, MONDAY);
  const text = (d.edits[0] as { text: string }).text;
  assert.match(text, /Plan for 2026-12-21 \(Mon\): about 4 focused hours \(no capacity set for this week, so the default of 4\)\.\n- Nothing planned: no open commitment this week, nothing due, and no next action on an active project\.\n\n## Questions for Rai/);
});

test("place the work: the block lists outcomes, areas, commitments and deadlines from the notes, and nothing else", () => {
  const v = vault({ "Areas/health.md": "---\ntype: area\naliases:\n  - \"Health\"\nstatus: active\n---\n", "Tasks/renew-passport.md": task({ id: "renew-passport", due: "2026-12-24" }) });
  const block = cycleBlock(v, new Date("2026-12-18T18:00:00Z"));
  assert.match(block, /^Cycle: 2026-12-14 to 2027-03-07 \(active\)\./);
  assert.match(block, /Active outcomes:\n- alpha shop \(alpha-shop\): paying customers, now 0 of 3, due 2027-03-07\n- beta tool \(beta-tool\): weeks in a row, now 0 of 4, due 2027-01-31\n- gamma app \(gamma-app\): no measure set/);
  assert.match(block, /Areas kept up: Health; Home and property\./);
  assert.match(block, /This week's commitments:\n- Wire the payment link for alpha-shop\n/);
  assert.match(block, /Commitments to people:\n- send slides to sam, due 2026-12-23/);
  assert.match(block, /Deadlines in the next 7 days \(or overdue\):\n- pay water bill, due 2026-12-19\n- send slides to sam, due 2026-12-23\n- renew passport, due 2026-12-24/);
  assert.equal(block.includes("delta"), false, "a paused project is not something to place work against");
  const none = cycleBlock(new Map([["now.md", "# Now\n"]]), MONDAY);
  assert.match(none, /Cycle: none is active, so no request can be placed against an outcome yet\./);
  assert.match(none, /Areas kept up: none are recorded\./);
});

test("dry run: routine edits are direct, a decision's edit is a proposal, and the notes come out as the routines left them", () => {
  const v = vault({ "Projects/gamma-app.md": project({ id: "gamma-app", status: "paused" }) });
  const weekly = dryRunRoutine(v, "weekly", MONDAY);
  assert.deepEqual(weekly.proposals, []);
  assert.deepEqual(weekly.refused, []);
  assert.equal(weekly.direct.length, 4);
  assert.deepEqual(weekly.decisionVerdicts, ["start Projects/delta-idea.md: protected (making a project active (AGENTS.md section 4))"]);
  assert.match(v.get("Projects/delta-idea.md")!, /^status: paused$/m, "the start was not applied");
  assert.ok(v.has("Reviews/2026-W52.md"));
  const daily = dryRunRoutine(v, "daily", MONDAY);
  assert.deepEqual(daily.direct, [], "the review already planned today");
});
