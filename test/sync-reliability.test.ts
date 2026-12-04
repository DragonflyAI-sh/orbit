import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEPLOY_WAIT_MS, MERGE_WATCH_GAP_MS, followUpConfig, followUpStartupLog } from "../src/follow-ups.ts";
import { M, NOVA, ON, ORBIT, UP, setup } from "./helpers/follow-ups-harness.ts";

// Sync reliability (docs/follow-up-policies.md): pin a sync to the newest commit that contains the merge, optionally sync after merges
// that are not an ORBIT job's PR, confirm an instance serves a merged sync, and build the sync branch on the current main.
// Offline: fake GitHub ports and a clock.

const NEWER = "d".repeat(40);
const STATUS = `${ORBIT}=http://127.0.0.1:8790/status,${NOVA}=http://100.64.0.2:8792/status`;
type S = ReturnType<typeof setup>;
const through = async (s: S, sweeps = 16) => {
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(sweeps);
  return s.f.view().sync;
};

test("configuration: both are off by default, need platform-sync, and the startup line says how syncs start and whether deploys are checked", () => {
  const off = followUpConfig(ON, "admin");
  assert.equal(off.syncAllMerges, false);
  assert.equal(off.instanceStatus.size, 0);
  const on = followUpConfig({ ...ON, ORBIT_POLICY_SYNC_ALL_MERGES: "on", ORBIT_POLICY_INSTANCE_STATUS: STATUS }, "admin");
  assert.equal(on.syncAllMerges, true);
  assert.deepEqual([...on.instanceStatus], [[ORBIT, "http://127.0.0.1:8790/status"], [NOVA, "http://100.64.0.2:8792/status"]]);
  assert.equal(followUpConfig({ ORBIT_POLICY_SYNC_ALL_MERGES: "on" }, "admin").syncAllMerges, false, "needs platform-sync");
  assert.equal(followUpConfig({ ...ON, ORBIT_POLICY_SYNC_ALL_MERGES: "on" }, "standard").syncAllMerges, false, "admin only");
  const bad = followUpConfig({ ...ON, ORBIT_POLICY_INSTANCE_STATUS: "not-a-repo=file:///etc/passwd, DragonflyAI-sh/orbit=javascript:alert(1)" }, "admin");
  assert.equal(bad.instanceStatus.size, 0);
  assert.equal(bad.problems.filter((p) => /ORBIT_POLICY_INSTANCE_STATUS/.test(p)).length, 2);
  const creds = { read: true, merge: true, sync: true, syncMerge: true };
  assert.match(followUpStartupLog(off, creds), /platform-sync on \(.*; after ORBIT job PRs only; deploys not checked\)/);
  assert.match(followUpStartupLog(on, creds), /after every merge; deploy checked on DragonflyAI-sh\/orbit, DragonflyAI-sh\/nova\)/);
});

test("a sync is pinned to the newest head of the sync branch that contains the merge, so a second merge comes along", async () => {
  const s = setup();
  s.gh.branches.set("main", NEWER);
  const syncs = await through(s);
  assert.deepEqual(s.inst.dispatched.map((x) => x.sha), [NEWER, NEWER], "both instances are dispatched to the newer commit");
  assert.deepEqual(syncs.map((x) => [x.upstreamSha, x.pinnedSha, x.outcome]), [[M, NEWER, "sync-pr-ready"], [M, NEWER, "sync-pr-ready"]]);
  assert.match(syncs[0]!.reason!, new RegExp(`carries ${NEWER}`));
  assert.ok(s.f.view().audit.some((a) => a.what === "pinned-newer"));
});

test("a branch head that does not contain the merge, or cannot be read, leaves the sync pinned to the merge itself", async () => {
  const diverged = setup();
  diverged.gh.branches.set("main", NEWER);
  const usual = diverged.gh.compare;
  diverged.gh.compare = (base, head) => (head === NEWER ? { status: "diverged", aheadBy: 1, behindBy: 1 } : usual(base, head));
  await through(diverged);
  assert.deepEqual(diverged.inst.dispatched.map((x) => x.sha), [M, M]);
  const plain = setup();
  await through(plain);
  assert.deepEqual(plain.inst.dispatched.map((x) => x.sha), [M, M], "no branch head known: the merge commit");
});

test("off: a merge that is not an ORBIT job's PR is not synced; on: the first reading only records the head, a later change fans out once", async () => {
  const off = setup();
  off.gh.branches.set("main", M);
  await off.settle(3);
  off.gh.branches.set("main", NEWER);
  off.advance(MERGE_WATCH_GAP_MS + 1000);
  await off.settle(6);
  assert.deepEqual(off.f.view().sync, []);

  const s = setup({ env: { ...ON, ORBIT_POLICY_SYNC_ALL_MERGES: "on" } });
  s.gh.branches.set("main", M);
  await s.settle(3);
  assert.deepEqual(s.f.view().sync, [], "switching it on never sweeps up the current head");
  s.gh.branches.set("main", NEWER);
  s.advance(MERGE_WATCH_GAP_MS + 1000);
  await s.settle(12);
  const syncs = s.f.view().sync;
  assert.deepEqual(syncs.map((x) => [x.instance, x.upstreamSha, x.source.via, x.outcome]), [[ORBIT, NEWER, "branch-watch", "sync-pr-ready"], [NOVA, NEWER, "branch-watch", "sync-pr-ready"]]);
  assert.deepEqual(s.inst.dispatched.map((x) => x.sha), [NEWER, NEWER]);
  assert.match(s.versions()[0]!, new RegExp(`a merge into main outside an ORBIT job: https://github.com/${UP}/commit/${NEWER}`));
  // The same head again: nothing new.
  s.advance(MERGE_WATCH_GAP_MS + 1000);
  await s.settle(6);
  assert.equal(s.f.view().sync.length, 2);
  assert.equal(s.versions().length, 1);
});

const MERGE_ON = { ...ON, ORBIT_POLICY_SYNC_MERGE: "on", ORBIT_POLICY_INSTANCE_STATUS: STATUS };

test("deploy check: a merged sync is 'deployed' only once the instance's own status page serves that merge commit", async () => {
  let live = false;
  const s = setup({ env: MERGE_ON, syncMerge: true, served: async () => (live ? "f".repeat(40) : "0".repeat(40)) });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(14);
  assert.deepEqual(s.f.view().sync.map((x) => x.state), ["deploying", "deploying"], "merged and verified, not yet claimed as deployed");
  assert.equal(s.versions().length, 0, "no version notification while a deploy is still being watched");
  live = true;
  await s.settle(4);
  const syncs = s.f.view().sync;
  assert.deepEqual(syncs.map((x) => x.outcome), ["sync-deployed", "sync-deployed"]);
  assert.match(syncs[0]!.reason!, /is serving ffffffffffff, read from its own status page/);
  assert.match(s.versions()[0]!, /deployed on every instance/);
  assert.match(s.versions()[0]!, /Deployment was read from each instance's own status page/);
});

test("deploy check: an instance that never serves the merge is reported as merged but NOT seen deployed, with what it served", async () => {
  const s = setup({ env: MERGE_ON, syncMerge: true, served: async (url) => (url.includes("8792") ? undefined : "0".repeat(40)) });
  s.f.onReviewCompleted(s.reviewed().event);
  await s.f.sweep();
  s.finishJob(s.f.view().mergePrep[0]!.prepJob!);
  await s.settle(14);
  s.advance(DEPLOY_WAIT_MS + 1000);
  await s.settle(4);
  const syncs = s.f.view().sync;
  assert.deepEqual(syncs.map((x) => x.outcome), ["sync-merged", "sync-merged"]);
  assert.match(syncs[0]!.reason!, /NOT seen deployed within 30 minutes: DragonflyAI-sh\/orbit is serving 000000000000/);
  assert.match(syncs[1]!.reason!, /DragonflyAI-sh\/nova did not answer on its status page/);
  assert.match(s.versions()[0]!, /merged into every instance\./);
  assert.match(s.versions()[0]!, /deployment is not verified by this follow-up/);
});

test("without a status URL for an instance, a merged sync is reported as merged with deployment not verified, as before", async () => {
  const s = setup({ env: { ...ON, ORBIT_POLICY_SYNC_MERGE: "on" }, syncMerge: true, served: async () => "f".repeat(40) });
  const syncs = await through(s);
  assert.deepEqual(syncs.map((x) => x.outcome), ["sync-merged", "sync-merged"]);
  assert.match(syncs[0]!.reason!, /Deployment is not verified here/);
});

test("the sync workflow builds its branch on main as it is when the job runs, and queues instead of racing", () => {
  const yml = readFileSync(new URL("../.github/workflows/platform-sync.yml", import.meta.url), "utf8");
  const fetchAt = yml.indexOf("git fetch -q origin main");
  const branchAt = yml.indexOf("git checkout -q -B platform-sync FETCH_HEAD");
  const syncAt = yml.indexOf('tools/sync-platform.sh "$ref"');
  assert.ok(fetchAt > 0 && branchAt > fetchAt && syncAt > branchAt, "fetch main, branch from it, then sync");
  assert.ok(!/git checkout -q -B platform-sync\n/.test(yml), "never branches from the commit the run was triggered on");
  assert.ok(yml.indexOf('old="$(tr') > branchAt, "the old platform commit is read from the fresh main");
  assert.match(yml, /concurrency:\n  group: platform-sync\n  cancel-in-progress: false/);
});
