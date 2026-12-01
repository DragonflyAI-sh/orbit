import assert from "node:assert/strict";
import { test } from "node:test";
import { CapabilityError, MAX_ERRORS, RUN_FIND_MS, STEP_GAP_MS, emptyFollowUps, followUpConfig, githubInstances, githubUpstream, mergePrepBrief } from "../src/follow-ups.ts";
import type { FollowUpState, InstancePort } from "../src/follow-ups.ts";
import type { JobLauncher } from "../src/job-launch.ts";
import { jobs as jobRegistry } from "../src/jobs.ts";
import type { Job, Verdict } from "../src/jobs.ts";
import { notifier } from "../src/notify.ts";
import type { Notification } from "../src/notify.ts";
import { reviewer } from "../src/review.ts";
import type { ReviewCompleted } from "../src/review.ts";
import { jsonStore } from "../src/store.ts";
import { C, H, M, NOVA, ON, ORBIT, UP, prUrl, setup } from "./helpers/follow-ups-harness.ts";
import type { Gh } from "./helpers/follow-ups-harness.ts";

// Event-driven follow-ups (docs/follow-up-policies.md). Offline: fake GitHub ports, an in-memory job store, a fake launcher and a clock
// (test/helpers/follow-ups-harness.ts). Nothing here reaches a real repository or deployment.

test("both policies are off by default, on a standard install, and with a bad or empty allowlist", () => {
  const off = followUpConfig({}, "admin");
  assert.equal(off.mergePrep, false);
  assert.equal(off.platformSync, false);
  const standard = followUpConfig(ON, "standard");
  assert.equal(standard.mergePrep || standard.platformSync, false);
  assert.match(standard.problems.join(" "), /admin install/);
  assert.equal(followUpConfig({ ORBIT_POLICY_MERGE_PREP: "on" }, "admin").mergePrep, false, "an empty repo allowlist keeps it off");
  assert.equal(followUpConfig({ ORBIT_POLICY_MERGE_PREP: "maybe", ORBIT_POLICY_REPOS: UP }, "admin").mergePrep, false);
  assert.equal(followUpConfig({ ...ON, ORBIT_POLICY_JOB_KINDS: "work,review" }, "admin").mergePrep, false, "only work and fix kinds");
  const loop = followUpConfig({ ...ON, ORBIT_POLICY_SYNC_TARGETS: `${ORBIT},${UP}` }, "admin");
  assert.equal(loop.platformSync, false);
  assert.match(loop.problems.join(" "), /loop/);
  const on = followUpConfig(ON, "admin");
  assert.deepEqual([on.mergePrep, on.platformSync, on.bases, on.kinds, on.mergeMethod], [true, true, ["main"], ["work"], "merge"]);
});

test("default off: a non-blocking review launches nothing and records nothing", async () => {
  const s = setup({ env: {} });
  const { event } = s.reviewed();
  s.f.onReviewCompleted(event);
  await s.settle();
  assert.equal(s.launches.length, 0);
  assert.equal(s.f.view().mergePrep.length, 0);
  assert.equal(s.gh.merges.length, 0);
});

test("eligible review -> merge-prep job without a card -> executor merges the exact head -> verified result -> two-instance fan-out pinned to one SHA", async () => {
  const s = setup();
  const { event, work } = s.reviewed();
  s.f.onReviewCompleted(event);
  await s.f.sweep();
  assert.equal(s.launches.length, 1, "one merge-prep job");
  const prep = s.launches[0]!;
  assert.equal(prep.followUp?.policy, "review-merge-prep");
  assert.equal(prep.followUp?.headSha, H);
  assert.equal(prep.lane, "build");
  assert.match(prep.brief, /Never push to `orbit\/w1`/);
  assert.equal(s.proposals.list().length, 0, "no confirmation card");
  const prepId = s.f.view().mergePrep[0]!.prepJob!;
  assert.equal(s.jobs.get(prepId)!.kind, "merge-prep");
  s.finishJob(prepId);
  await s.settle();
  assert.deepEqual(s.gh.merges, [{ sha: H, method: "merge" }], "merged with the head-SHA guard");
  assert.equal(s.gh.ffs.length, 0, "no head change");
  const rec = s.f.view().mergePrep[0]!;
  assert.equal(rec.state, "done");
  assert.equal(rec.result?.outcome, "merged");
  assert.equal(rec.result?.finalCommit, M);
  assert.equal(s.results().length, 1);
  assert.match(s.results()[0]!, new RegExp(`job ${work}.*merged, verified on GitHub. Final commit ${M}`));
  // Fan-out: one follow-up per instance, both pinned to the same upstream merge commit.
  await s.settle(8);
  assert.deepEqual(s.inst.dispatched.map((x) => [x.repo, x.sha]), [[ORBIT, M], [NOVA, M]]);
  const syncs = s.f.view().sync;
  assert.deepEqual(syncs.map((x) => [x.instance, x.outcome]), [[ORBIT, "sync-pr-ready"], [NOVA, "sync-pr-ready"]]);
  assert.equal(s.versions().length, 1, "one version notification");
  const v = s.versions()[0]!;
  assert.match(v, new RegExp(M));
  assert.match(v, /not merged, not deployed/);
  assert.match(v, /deployment is not verified/);
  assert.doesNotMatch(v, /\bdeployed (to|on)\b/);
  // Audit trail links the event, jobs, PR, SHA and notifications.
  const audit = s.f.view().audit;
  assert.ok(audit.some((a) => a.what === "queued" && a.refs?.event === event.id && a.refs?.sha === H));
  assert.ok(audit.some((a) => a.what === "result:merged" && a.refs?.notification && a.refs.sha === M));
  assert.ok(audit.some((a) => a.what === "version-notified" && a.refs?.notification));
  // Nothing more happens on later ticks.
  await s.settle();
  assert.equal(s.gh.merges.length, 1);
  assert.equal(s.inst.dispatched.length, 2);
  assert.equal(s.versions().length, 1);
});

for (const [name, opts, why] of [
  ["blocking", { verdict: "blocking issues" as Verdict }, /blocking issues/],
  ["no verdict", { verdict: "no verdict" as Verdict }, /no verdict/],
  ["ambiguous", { verdict: "ambiguous" as Verdict }, /ambiguous/],
  ["unverified (no reviewed commit)", { sha: null }, /no reviewed commit/],
  ["failed review", { reviewState: "failed" as const }, /ended failed/],
  ["repo not allowlisted", { routine: "orbit" }, /not on the allowlist/],
] as const) {
  test(`a ${name} review never launches merge-prep`, async () => {
    const s = setup();
    const { event } = s.reviewed(opts);
    s.f.onReviewCompleted(event);
    await s.settle();
    assert.equal(s.launches.length, 0);
    assert.equal(s.gh.merges.length, 0);
    const rec = s.f.view().mergePrep[0]!;
    assert.equal(rec.state, "ineligible");
    assert.match(rec.reason!, why);
  });
}

test("the persisted record, not the event, is the authority: an event claiming non-blocking over a blocking record launches nothing", async () => {
  const s = setup();
  const { event } = s.reviewed({ verdict: "blocking issues" });
  s.f.onReviewCompleted({ ...event, verdict: "no blocking issues" });
  await s.settle();
  assert.equal(s.launches.length, 0);
  assert.ok(s.f.view().audit.some((a) => a.what === "verdict-mismatch"));
});

test("a stale verdict (head moved after the review), a draft and a disallowed base stop blocked without a launch", async () => {
  for (const [change, why] of [[{ headSha: C }, /stale/], [{ draft: true }, /draft/], [{ base: "release" }, /not an allowed base/]] as const) {
    const s = setup();
    s.gh.pr = { ...s.gh.pr, ...change };
    s.f.onReviewCompleted(s.reviewed().event);
    await s.settle();
    assert.equal(s.launches.length, 0);
    assert.equal(s.results().length, 1);
    assert.match(s.results()[0]!, /blocked/);
    assert.match(s.results()[0]!, why);
    assert.match(s.results()[0]!, /Nothing was merged/);
  }
});

test("duplicate, replayed and out-of-order events: one record, one launch, one result", async () => {
  const s = setup();
  const { event, rid } = s.reviewed();
  s.f.onReviewCompleted(event);
  s.f.onReviewCompleted(event);
  s.f.onReviewCompleted({ ...event, id: "review-completed:other-id" });
  // A follow-up review event that no record waits for is ignored.
  s.f.onReviewCompleted({ ...event, id: "review-completed:x", reviewJob: rid, followUp: "merge-prep:nope" });
  await s.f.sweep();
  assert.equal(s.f.view().mergePrep.length, 1);
  assert.equal(s.launches.length, 1);
  assert.ok(s.f.view().audit.some((a) => a.what === "duplicate-event"));
  assert.ok(s.f.view().audit.some((a) => a.what === "duplicate"));
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle();
  s.f.onReviewCompleted(event);
  await s.settle();
  assert.equal(s.gh.merges.length, 1);
  assert.equal(s.results().length, 1);
});

test("a conflict resolution changes the head: fast-forward only, old review invalidated, fresh review of the new head, merge of the new head", async () => {
  const s = setup();
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  const key = "merge-prep:w1";
  const prepId = s.f.view().mergePrep[0]!.prepJob!;
  s.gh.branches.set(`orbit/${prepId}`, C);
  s.finishJob(prepId);
  await s.f.sweep();
  assert.deepEqual(s.gh.ffs, [{ branch: "orbit/w1", sha: C }]);
  let rec = s.f.view().mergePrep[0]!;
  assert.equal(rec.state, "reviewing");
  assert.equal(rec.head, C);
  assert.ok(rec.heads.find((h) => h.sha === H)!.invalidatedAt, "the old head's review is invalidated");
  const review = s.launches[1]!;
  assert.equal(review.review?.reviewedSha, C);
  assert.equal(review.review?.followUp, key);
  assert.match(review.brief, new RegExp(`at exactly commit \`${C}\``));
  // Nothing merges while the fresh review runs, even if checks pass.
  await s.settle(3);
  assert.equal(s.gh.merges.length, 0);
  // The fresh review finishes non-blocking: its event advances the record.
  const rj = s.f.view().mergePrep[0]!.reviewJob!;
  s.jobs.setReview(rj, { ...s.jobs.get(rj)!.review!, verdict: "no blocking issues" });
  s.jobs.record(rj, { type: "summary", status: "done", text: "Verdict: no blocking issues" });
  s.f.onReviewCompleted({ id: `review-completed:${rj}`, reviewJob: rj, work: "w1", prUrl: prUrl(1), repo: UP, reviewedSha: C, verdict: "no blocking issues", state: "done", at: s.now().toISOString(), followUp: key });
  await s.settle();
  assert.deepEqual(s.gh.merges, [{ sha: C, method: "merge" }]);
  rec = s.f.view().mergePrep[0]!;
  assert.equal(rec.result?.outcome, "merged");
  assert.equal(s.launches.length, 2, "no second merge-prep and no review loop");
  // The work job's canonical review is untouched by the follow-up review.
  assert.equal(s.jobs.get("w1")!.reviewJob!.id, "w1-review");
});

test("a fresh review of the new head that is blocking stops blocked; nothing merges", async () => {
  const s = setup();
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  const prepId = s.f.view().mergePrep[0]!.prepJob!;
  s.gh.branches.set(`orbit/${prepId}`, C);
  s.finishJob(prepId);
  await s.f.sweep();
  const rj = s.f.view().mergePrep[0]!.reviewJob!;
  s.jobs.setReview(rj, { ...s.jobs.get(rj)!.review!, verdict: "blocking issues" });
  s.jobs.record(rj, { type: "summary", status: "done", text: "Verdict: blocking issues" });
  // No event (as after a restart): the persisted record still advances it.
  await s.settle();
  assert.equal(s.gh.merges.length, 0);
  assert.match(s.results()[0]!, /blocked: the fresh review .* recorded "blocking issues"/);
});

test("a merge-prep commit that does not build on the reviewed head is never applied", async () => {
  const s = setup();
  s.gh.compare = () => ({ status: "diverged", aheadBy: 1, behindBy: 2 });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  const prepId = s.f.view().mergePrep[0]!.prepJob!;
  s.gh.branches.set(`orbit/${prepId}`, C);
  s.finishJob(prepId);
  await s.settle();
  assert.equal(s.gh.ffs.length, 0);
  assert.equal(s.gh.merges.length, 0);
  assert.match(s.results()[0]!, /does not build on the reviewed head/);
});

test("a merge-prep job that stops blocked (unsafe changes) ends blocked with the job named", async () => {
  const s = setup();
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  const prepId = s.f.view().mergePrep[0]!.prepJob!;
  s.finishJob(prepId, "blocked");
  await s.settle();
  assert.equal(s.gh.merges.length, 0);
  assert.match(s.results()[0]!, new RegExp(`merge-prep job ${prepId} ended blocked`));
});

test("required-check failure, missing approvals, unprotected base and GitHub's own protection block the merge", async () => {
  const cases: [string, (g: Gh) => void, RegExp][] = [
    ["failed check", (g) => g.checks.set(H, [{ name: "checks", state: "failure" }]), /check\(s\) failed on .*: checks/],
    ["approvals", (g) => (g.protection = { ...g.protection, requiredApprovals: 1 }), /requires 1 approving review\(s\).*ORBIT never approves/],
    ["unprotected", (g) => (g.protection = { protected: false, requiredChecks: [], requiredApprovals: 0, strict: false, notes: [] }), /no branch protection with required checks/],
    ["protection says blocked", (g) => (g.pr = { ...g.pr, mergeableState: "blocked" }), /"blocked"/],
    ["merge refused", (g) => (g.mergeAnswer = { merged: false, message: "GitHub refused the merge (HTTP 405): Required status check is expected" }), /refused the merge/],
  ];
  for (const [name, change, why] of cases) {
    const s = setup();
    s.f.onReviewCompleted(s.reviewed().event);
    await s.f.sweep();
    s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
    change(s.gh);
    await s.settle();
    assert.equal(s.f.view().mergePrep[0]!.result?.outcome, "blocked", name);
    assert.match(s.results()[0]!, why, name);
    assert.doesNotMatch(s.results()[0]!, /is merged/, name);
  }
});

test("pending checks are waited for within the bounded window, then the follow-up stops blocked", async () => {
  const s = setup({ env: { ...ON, ORBIT_POLICY_CHECK_WAIT_MINUTES: "10" } });
  s.gh.checks.set(H, [{ name: "checks", state: "pending" }]);
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(2);
  assert.equal(s.results().length, 0, "still waiting");
  s.gh.checks.set(H, [{ name: "checks", state: "success" }]);
  await s.settle(2);
  assert.equal(s.gh.merges.length, 1, "merged once the checks passed");
  const t = setup({ env: { ...ON, ORBIT_POLICY_CHECK_WAIT_MINUTES: "10" } });
  t.gh.checks.set(H, [{ name: "checks", state: "pending" }]);
  t.f.onReviewCompleted(t.reviewed().event);
  await t.f.sweep();
  t.finishJob(t.f.view().mergePrep[0]!.prepJob!);
  await t.settle(10);
  assert.equal(t.gh.merges.length, 0);
  assert.match(t.results()[0]!, /still pending .* after 10 minutes/);
});

test("a conflict at merge time launches another merge-prep round, bounded by the round limit (no conflict loop)", async () => {
  const s = setup({ env: { ...ON, ORBIT_POLICY_MAX_PREP_ROUNDS: "2" } });
  s.gh.pr = { ...s.gh.pr, mergeable: false, mergeableState: "dirty" };
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.f.sweep();
  await s.f.sweep();
  assert.equal(s.launches.length, 2, "second round");
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle();
  assert.equal(s.launches.length, 2, "no third round");
  assert.match(s.results()[0]!, /after 2 merge-prep round\(s\), the policy's limit/);
  assert.equal(s.gh.merges.length, 0);
});

test("merge verification: GitHub saying merged is checked; a merge not visible on GitHub is reported failed, never merged", async () => {
  const s = setup();
  s.gh.afterMerge = { state: "open", mergeCommitSha: undefined };
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle();
  assert.equal(s.f.view().mergePrep[0]!.result?.outcome, "failed");
  assert.match(s.results()[0]!, /does not show PR .* as merged/);
  assert.equal(s.f.view().sync.length, 0, "no fan-out without a verified merge");
  // A merge commit not on the base is not a verified merge either.
  const t = setup();
  t.gh.compare = (b) => (b === M ? { status: "diverged", aheadBy: 1, behindBy: 1 } : { status: "ahead", aheadBy: 1, behindBy: 0 });
  t.f.onReviewCompleted(t.reviewed().event);
  await t.f.sweep();
  t.finishJob(t.f.view().mergePrep[0]!.prepJob!);
  await t.settle();
  assert.match(t.results()[0]!, /is not on main/);
});

test("without the merge credential nothing is merged and the result says why", async () => {
  const s = setup({ merge: false });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle();
  assert.match(s.results()[0]!, /no merge credential \(orbit\.github-merge\)/);
});

test("transient read failures are retried a bounded number of times, then the follow-up fails", async () => {
  const s = setup();
  s.f.onReviewCompleted(s.reviewed().event);
  s.gh.failReads = 2;
  await s.settle(4);
  assert.equal(s.launches.length, 1, "recovered after two failures");
  const t = setup();
  t.f.onReviewCompleted(t.reviewed().event);
  t.gh.failReads = 100;
  await t.settle(MAX_ERRORS + 2);
  assert.equal(t.launches.length, 0);
  assert.match(t.results()[0]!, /failed: GitHub could not be read 5 times/);
});

test("restart-safe: a new engine over the same stores resumes the record without relaunching", async () => {
  const store = jsonStore<FollowUpState>(undefined, "f", emptyFollowUps());
  const jobsStore = jsonStore<Job[]>(undefined, "j", []);
  const clock = { t: new Date("2026-12-01T08:00:00Z") };
  const s = setup({ store, jobsStore, clock });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  assert.equal(s.launches.length, 1);
  const prepId = s.f.view().mergePrep[0]!.prepJob!;
  s.finishJob(prepId);
  const again = s.make();
  for (let i = 0; i < 5; i++) {
    await again.sweep();
    s.advance(STEP_GAP_MS + 1000);
  }
  assert.equal(s.launches.length, 1, "no relaunch after restart");
  assert.equal(s.gh.merges.length, 1);
  assert.equal(again.view().mergePrep[0]!.result?.outcome, "merged");
});

test("partial sync failure: one instance cannot take a pinned ref, the other succeeds; the version notification says both truthfully", async () => {
  const s = setup({
    instances: {
      dispatch: async (repo, sha, request) => {
        if (repo === NOVA) throw new CapabilityError("GitHub refused the Platform sync dispatch (HTTP 422: Unexpected inputs provided: [\"ref\", \"request\"])");
        s.inst.dispatched.push({ repo, sha, request });
        s.inst.branch.set(repo, sha);
        s.inst.run.set(repo, { status: "completed", conclusion: "success" });
        s.inst.prs.set(repo, { url: `https://github.com/${repo}/pull/7`, number: 7, headSha: "9".repeat(40) });
        s.inst.checks.set(repo, [{ name: "checks", state: "success" }]);
      },
    },
  });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(10);
  const syncs = s.f.view().sync;
  assert.deepEqual(syncs.map((x) => [x.instance, x.upstreamSha, x.outcome]), [[ORBIT, M, "sync-pr-ready"], [NOVA, M, "failed"]]);
  assert.match(syncs[1]!.reason!, /must accept the `ref` and `request` inputs/);
  assert.equal(s.versions().length, 1);
  const v = s.versions()[0]!;
  assert.match(v, /1 of 2 instance sync\(s\) did not succeed/);
  assert.match(v, new RegExp(`${ORBIT}: sync PR open, checks passed \\(not merged, not deployed\\)`));
  assert.match(v, new RegExp(`${NOVA}: FAILED`));
  assert.equal(s.notes.read().find((x) => x.text === v)!.urgent, true);
});

test("sync outcomes are verified: failed run, superseded branch, missing run, failed sync-PR checks, already synced", async () => {
  const run = async (patch: Partial<InstancePort>, before?: (s: ReturnType<typeof setup>) => void) => {
    const s = setup({ instances: patch });
    before?.(s);
    s.f.onReviewCompleted(s.reviewed().event);
    await s.f.sweep();
    s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
    await s.settle(10);
    return s;
  };
  let s = await run({ run: async (repo) => ({ status: "completed", conclusion: "failure", url: `https://github.com/${repo}/actions/runs/55` }) });
  assert.match(s.f.view().sync[0]!.reason!, /concluded failure/);
  s = await run({ platformCommit: async (_repo, ref) => (ref === "main" ? "1".repeat(40) : "2".repeat(40)) });
  assert.match(s.f.view().sync[0]!.reason!, /a later sync replaced it/);
  s = await run({ findRun: async () => undefined });
  assert.ok(s.clock.t.getTime() - new Date(s.f.view().sync[0]!.dispatchedAt!).getTime() > RUN_FIND_MS);
  assert.match(s.f.view().sync[0]!.reason!, /A dispatch is not a sync/);
  s = await run({ checks: async () => [{ name: "checks", state: "failure" }] });
  assert.equal(s.f.view().sync[0]!.outcome, "sync-pr-checks-failed");
  s = await run({}, (x) => {
    x.inst.main.set(ORBIT, M);
    x.inst.main.set(NOVA, M);
  });
  assert.deepEqual(s.f.view().sync.map((x) => x.outcome), ["already-on-main", "already-on-main"]);
  assert.equal(s.inst.dispatched.length, 0);
});

test("without the platform-sync credential every instance follow-up fails closed and nothing is dispatched", async () => {
  const s = setup({ instances: null });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(6);
  assert.deepEqual(s.f.view().sync.map((x) => x.outcome), ["failed", "failed"]);
  assert.match(s.versions()[0]!, /orbit\.github-platform-sync/);
});

test("a merge made outside ORBIT is found on GitHub and fanned out once; instance PRs and non-source repos never fan out", async () => {
  const s = setup({ env: { ...ON, ORBIT_POLICY_MERGE_PREP: "off" } });
  s.reviewed();
  s.gh.pr = { ...s.gh.pr, state: "merged", mergeCommitSha: M };
  await s.settle(6);
  assert.deepEqual(s.inst.dispatched.map((x) => x.sha), [M, M]);
  assert.equal(s.f.view().versions[0]!.source.via, "merge-watch");
  await s.settle(6);
  assert.equal(s.inst.dispatched.length, 2, "never twice");
  // A job PR in an instance repo (orbit) merging is not a source merge.
  const t = setup({ env: { ...ON, ORBIT_POLICY_MERGE_PREP: "off" } });
  t.reviewed({ routine: "orbit" });
  t.gh.pr = { ...t.gh.pr, state: "merged", mergeCommitSha: M };
  await t.settle(6);
  assert.equal(t.inst.dispatched.length, 0);
  assert.equal(t.f.view().sync.length, 0);
});

test("merges from before the policy was switched on are not fanned out", async () => {
  const clock = { t: new Date("2026-12-01T08:00:00Z") };
  const s = setup({ env: { ...ON, ORBIT_POLICY_MERGE_PREP: "off" }, clock });
  s.reviewed();
  // The PR is recorded before activation.
  s.jobs.setPr("w1", { ...s.jobs.get("w1")!.pr!, at: "2026-11-30T08:00:00.000Z" });
  s.gh.pr = { ...s.gh.pr, state: "merged", mergeCommitSha: M };
  await s.settle(4);
  assert.equal(s.inst.dispatched.length, 0);
});

test("the reviewer emits the structured review-completed event from the stored verdict, and a follow-up review keeps the canonical outcome", async () => {
  const notify = notifier(jsonStore<Notification[]>(undefined, "n", []));
  const jobs = jobRegistry(jsonStore<Job[]>(undefined, "j", []), Buffer.alloc(32, 1), notify);
  const launch: JobLauncher = async () => ({ code: 202, body: { id: "x" } });
  const r = reviewer(jobs, launch, undefined, notify);
  const seen: ReviewCompleted[] = [];
  r.onCompleted((e) => seen.push(e));
  jobs.register("w");
  jobs.setReviewJob("w", { id: "canonical", at: new Date().toISOString(), verdict: "no blocking issues" });
  jobs.register("rv");
  jobs.setReview("rv", { of: "w", prUrl: prUrl(3), repo: UP, reviewedSha: C, followUp: "merge-prep:w" });
  jobs.record("rv", { type: "summary", status: "done", text: "## Findings\nnone\nVerdict: blocking issues" });
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0]!.verdict, seen[0]!.reviewedSha, seen[0]!.followUp, seen[0]!.work], ["blocking issues", C, "merge-prep:w", "w"]);
  assert.equal(jobs.get("rv")!.review!.verdict, "blocking issues", "stored before the event");
  assert.equal(jobs.get("w")!.reviewJob!.id, "canonical", "a follow-up review never replaces the canonical review outcome");
});

test("merge-prep jobs are marked at launch and never open a PR, start a review or join auto-fix", () => {
  const notify = notifier(jsonStore<Notification[]>(undefined, "n", []));
  const jobs = jobRegistry(jsonStore<Job[]>(undefined, "j", []), Buffer.alloc(32, 1), notify);
  jobs.register("mp");
  jobs.setFollowUp("mp", { key: "merge-prep:w", policy: "review-merge-prep", of: "w", prUrl: prUrl(1), headSha: H });
  jobs.setFollowUp("mp", { key: "other", policy: "review-merge-prep", of: "x", prUrl: prUrl(2), headSha: C });
  assert.equal(jobs.get("mp")!.kind, "merge-prep");
  assert.equal(jobs.get("mp")!.followUp!.key, "merge-prep:w", "never replaced");
  const brief = mergePrepBrief({ work: "w", repo: UP, prUrl: prUrl(1), head: H, base: "main", strict: false, round: 1, maxRounds: 2 });
  assert.match(brief, /Never force-push/);
  assert.match(brief, /Never open, edit, approve, merge or comment on any pull request/);
  assert.match(brief, /Stop \(status blocked, push nothing\)/);
});

test("chat launch confirmations are untouched: follow-ups never create, confirm or bypass a proposal", async () => {
  const s = setup();
  const p = s.proposals.propose({ kind: "job_launch", routine: "agent-platform", brief: "something" });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.settle();
  assert.equal(s.proposals.peek(p.id)?.id, p.id, "the chat card still waits for its click");
  assert.equal(s.proposals.list().length, 1);
  assert.ok(s.launches.every((l) => l.followUp || l.review?.followUp), "every follow-up launch is one of the two named kinds");
});

// The GitHub adapters: exact requests, the head-SHA guard and fast-forward-only writes, and the pinned dispatch body.
test("GitHub adapters: merge sends the head SHA, fast-forward never forces, dispatch pins the ref and maps a refusal to a capability error", async () => {
  const calls: { method: string; url: string; body?: any }[] = [];
  const fake = (answers: Record<string, { status: number; body?: unknown }>): typeof fetch =>
    (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ method: init?.method ?? "GET", url: u, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const key = Object.keys(answers).find((k) => u.includes(k));
      const a = key ? answers[key]! : { status: 404, body: { message: "Not Found" } };
      return new Response(a.status === 204 ? null : JSON.stringify(a.body ?? {}), { status: a.status });
    }) as typeof fetch;
  const t1 = "t" + "1";
  const up = githubUpstream(t1, t1, fake({ "/pulls/4/merge": { status: 200, body: { merged: true, sha: M } }, "/git/refs/heads/orbit/w": { status: 200, body: {} } }));
  const res = await up.merge!(UP, 4, H, "merge");
  assert.deepEqual(res, { merged: true, sha: M, message: "" });
  assert.deepEqual(calls.at(-1)!.body, { sha: H, merge_method: "merge" });
  await up.fastForward!(UP, "orbit/w", C);
  assert.deepEqual(calls.at(-1)!.body, { sha: C, force: false });
  assert.equal(calls.at(-1)!.method, "PATCH");
  const refused = githubUpstream(t1, t1, fake({ "/pulls/4/merge": { status: 405, body: { message: "Required status check \"checks\" is expected." } } }));
  assert.match((await refused.merge!(UP, 4, H, "merge")).message, /HTTP 405/);
  assert.equal(githubUpstream(t1, undefined).merge, undefined, "no merge credential, no write methods");
  const inst = githubInstances(t1, fake({ "/dispatches": { status: 204 } }));
  await inst.dispatch(ORBIT, M, "orbit-abc");
  assert.deepEqual(calls.at(-1)!.body, { ref: "main", inputs: { ref: M, request: "orbit-abc" } });
  assert.match(calls.at(-1)!.url, /actions\/workflows\/platform-sync\.yml\/dispatches$/);
  const old = githubInstances(t1, fake({ "/dispatches": { status: 422, body: { message: "Unexpected inputs provided" } } }));
  await assert.rejects(old.dispatch(NOVA, M, "orbit-abc"), CapabilityError);
});
