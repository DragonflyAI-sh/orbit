import assert from "node:assert/strict";
import { test } from "node:test";
import { VERIFY_SYNC_MS, followUpConfig, followUpStartupLog } from "../src/follow-ups.ts";
import { M, NOVA, ON, ORBIT, setup } from "./helpers/follow-ups-harness.ts";

// sync-merge (docs/follow-up-policies.md, "Policy 3"): once platform-sync has a verified, pinned sync PR whose checks passed, ORBIT's
// executor re-checks it and merges it into the instance's protected main. Offline: fake GitHub ports and a clock.

const MERGE_ON: NodeJS.ProcessEnv = { ...ON, ORBIT_POLICY_SYNC_MERGE: "on" };
type S = ReturnType<typeof setup>;
// A verified upstream merge (review -> merge-prep -> executor), which fans out to both instances; then the syncs run to an outcome.
const through = async (s: S, sweeps = 14) => {
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(sweeps);
  return s.f.view().sync;
};

test("configuration: off by default, admin only, needs platform-sync, and the startup line says what is missing", () => {
  assert.equal(followUpConfig(ON, "admin").syncMerge, false);
  assert.equal(followUpConfig(MERGE_ON, "admin").syncMerge, true);
  assert.equal(followUpConfig(MERGE_ON, "standard").syncMerge, false);
  const alone = followUpConfig({ ORBIT_POLICY_SYNC_MERGE: "on" }, "admin");
  assert.equal(alone.syncMerge, false);
  assert.ok(alone.problems.some((p) => /needs platform-sync on/.test(p)));
  assert.equal(followUpConfig({ ...MERGE_ON, ORBIT_POLICY_SYNC_MERGE_METHOD: "squash" }, "admin").syncMergeMethod, "squash");
  assert.equal(followUpConfig({ ...MERGE_ON, ORBIT_POLICY_SYNC_MERGE_METHOD: "yolo" }, "admin").syncMergeMethod, "merge");
  const creds = { read: true, merge: true, sync: true };
  assert.match(followUpStartupLog(followUpConfig(ON, "admin"), { ...creds, syncMerge: true }), /platform-sync on .*; sync-merge off/);
  assert.match(followUpStartupLog(followUpConfig(MERGE_ON, "admin"), { ...creds, syncMerge: true }), /sync-merge on \(method merge\)$/);
  assert.match(followUpStartupLog(followUpConfig(MERGE_ON, "admin"), { ...creds, syncMerge: false }), /sync-merge on .*orbit\.github-sync-merge is missing/);
  assert.doesNotMatch(followUpStartupLog(followUpConfig({}, "admin"), creds), /sync-merge/);
});

test("off: a ready sync PR is left open exactly as before, even with the credential installed", async () => {
  const s = setup({ env: ON, syncMerge: true });
  const syncs = await through(s);
  assert.deepEqual(syncs.map((x) => x.outcome), ["sync-pr-ready", "sync-pr-ready"]);
  assert.deepEqual(s.im.merges, []);
});

test("on: each instance's sync PR is re-checked, merged at its exact head, verified on main, and reported once", async () => {
  const s = setup({ env: MERGE_ON, syncMerge: true });
  const syncs = await through(s);
  assert.deepEqual(syncs.map((x) => [x.instance, x.outcome]), [[ORBIT, "sync-merged"], [NOVA, "sync-merged"]]);
  assert.deepEqual(s.im.merges, [{ repo: ORBIT, pull: 7, sha: "9".repeat(40), method: "merge" }, { repo: NOVA, pull: 7, sha: "9".repeat(40), method: "merge" }], "one merge per instance, with the head SHA guard");
  assert.equal(s.inst.main.get(ORBIT), M);
  assert.match(syncs[0]!.reason!, /is merged .* main carries agent-platform e{40}\. Merged by ORBIT after re-checking/);
  assert.match(syncs[0]!.reason!, /Deployment is not verified here/);
  assert.equal(s.versions().length, 1);
  assert.match(s.versions()[0]!, /merged into every instance/);
  assert.match(s.versions()[0]!, /sync PR MERGED into main \(deployment not verified\)/);
  // More sweeps change nothing: no second merge, no second notification.
  await s.settle(6);
  assert.equal(s.im.merges.length, 2);
  assert.equal(s.versions().length, 1);
  const audit = s.f.view().audit.filter((a) => a.key === syncs[0]!.key).map((a) => a.what);
  assert.ok(audit.includes("sync-merge:queued") && audit.includes("sync-merge:requested") && audit.includes("sync:sync-merged"), audit.join(","));
});

test("an unprotected base, a required approval, a conflict or a missing credential leaves the PR open and says why; the other instance still merges", async () => {
  const cases: [string, (s: S) => void, RegExp][] = [
    ["unprotected", (s) => s.im.protection.set(NOVA, { protected: false, requiredChecks: [], requiredApprovals: 0, strict: false, notes: [] }), /no branch protection with required checks/],
    ["approval", (s) => s.im.protection.set(NOVA, { protected: true, requiredChecks: ["checks"], requiredApprovals: 1, strict: false, notes: [] }), /requires 1 approving review\(s\) and it has 0; ORBIT never approves/],
    ["conflict", (s) => s.im.pr.set(NOVA, { mergeable: false, mergeableState: "dirty" }), /GitHub reports it as dirty/],
    ["draft", (s) => s.im.pr.set(NOVA, { draft: true }), /it is a draft/],
    ["blocked by GitHub", (s) => s.im.pr.set(NOVA, { mergeableState: "blocked" }), /GitHub reports it as "blocked"/],
  ];
  for (const [name, arrange, why] of cases) {
    const s = setup({ env: MERGE_ON, syncMerge: true });
    arrange(s);
    const syncs = await through(s);
    assert.deepEqual(syncs.map((x) => x.outcome), ["sync-merged", "sync-pr-ready"], name);
    assert.match(syncs[1]!.reason!, why, name);
    assert.match(syncs[1]!.reason!, /ORBIT did not merge it: .*It is not merged and not deployed\./, name);
    assert.deepEqual(s.im.merges.map((m) => m.repo), [ORBIT], name);
    assert.match(s.versions()[0]!, /merged into 1 of 2 instance\(s\); the rest are prepared/, name);
  }
  const none = setup({ env: MERGE_ON, syncMerge: "no-credential" });
  const syncs = await through(none);
  assert.deepEqual(syncs.map((x) => x.outcome), ["sync-pr-ready", "sync-pr-ready"]);
  assert.match(syncs[0]!.reason!, /no sync-merge credential \(orbit\.github-sync-merge\) is installed/);
});

test("a sync PR that moved after its checks passed is never merged: the pinned version is no longer what it holds", async () => {
  const s = setup({ env: MERGE_ON, syncMerge: true });
  s.im.pr.set(ORBIT, { headSha: "8".repeat(40) });
  const syncs = await through(s);
  assert.equal(syncs[0]!.outcome, "failed");
  assert.match(syncs[0]!.reason!, /moved .* a later sync replaced the pinned/);
  assert.ok(!s.im.merges.some((m) => m.repo === ORBIT));
});

test("GitHub refusing the merge leaves the PR open with GitHub's reason; a required check that is missing is waited for, then left", async () => {
  let s = setup({ env: MERGE_ON, syncMerge: true });
  s.im.answer = (repo) => (repo === ORBIT ? { merged: false, message: "GitHub refused the merge (HTTP 405): Required status check is expected" } : { merged: true, sha: "f".repeat(40), message: "ok" });
  let syncs = await through(s);
  assert.deepEqual(syncs.map((x) => x.outcome), ["sync-pr-ready", "sync-merged"]);
  assert.match(syncs[0]!.reason!, /GitHub refused the merge \(HTTP 405\)/);
  assert.equal(s.im.merges.filter((m) => m.repo === ORBIT).length, 1, "tried once, not repeated");

  s = setup({ env: MERGE_ON, syncMerge: true });
  s.im.protection.set(ORBIT, { protected: true, requiredChecks: ["checks", "deploy-gate"], requiredApprovals: 0, strict: false, notes: [] });
  syncs = await through(s, 60);
  assert.equal(syncs[0]!.outcome, "sync-pr-ready");
  assert.match(syncs[0]!.reason!, /still not ready after 60 minutes \(required, not passed: deploy-gate\)/);
  assert.ok(!s.im.merges.some((m) => m.repo === ORBIT));
});

test("a merge GitHub answered but that never shows on main is reported failed, never merged, and never repeated", async () => {
  const s = setup({ env: MERGE_ON, syncMerge: true });
  s.im.lands = false;
  const syncs = await through(s, 30);
  assert.deepEqual(syncs.map((x) => x.outcome), ["failed", "failed"]);
  assert.match(syncs[0]!.reason!, new RegExp(`GitHub does not show .* merged .* ${VERIFY_SYNC_MS / 60_000} minutes after the merge request; no merge is claimed and it was not repeated`));
  assert.equal(s.im.merges.length, 2, "one request per instance");
  assert.match(s.versions()[0]!, /2 of 2 instance sync\(s\) did not succeed/);
});

test("restart between the merge request and its verification: a new engine verifies and does not merge again", async () => {
  const s = setup({ env: MERGE_ON, syncMerge: true });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  for (let i = 0; i < 40 && s.im.merges.length < 2; i++) await s.settle(1);
  assert.equal(s.im.merges.length, 2);
  const again = s.make();
  for (let i = 0; i < 6; i++) {
    await again.sweep();
    s.advance(60_000);
  }
  assert.deepEqual(again.view().sync.map((x) => x.outcome), ["sync-merged", "sync-merged"]);
  assert.equal(s.im.merges.length, 2);
});
