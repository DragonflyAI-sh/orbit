import { proposals as newProposals } from "../../src/agent.ts";
import { STEP_GAP_MS, emptyFollowUps, followUpConfig, followUps } from "../../src/follow-ups.ts";
import type { CheckState, Compare, FollowUpConfig, FollowUpState, InstancePort, PrSnapshot, Protection, UpstreamPort } from "../../src/follow-ups.ts";
import type { JobLauncher } from "../../src/job-launch.ts";
import { jobs as jobRegistry } from "../../src/jobs.ts";
import type { Job, Verdict } from "../../src/jobs.ts";
import { notifier } from "../../src/notify.ts";
import type { Notification } from "../../src/notify.ts";
import type { ReviewCompleted } from "../../src/review.ts";
import { jsonStore } from "../../src/store.ts";

// The offline follow-up harness (docs/follow-up-policies.md) shared by test/follow-ups.test.ts and test/review-repair.test.ts: fake GitHub
// ports, an in-memory job store, a fake launcher and a clock. Nothing here reaches a real repository or deployment.
export const UP = "DragonflyAI-sh/agent-platform";
export const ORBIT = "DragonflyAI-sh/orbit";
export const NOVA = "DragonflyAI-sh/nova";
export const H = "a".repeat(40);
export const C = "c".repeat(40);
export const M = "e".repeat(40);
export const prUrl = (n: number) => `https://github.com/${UP}/pull/${n}`;

export const ON: NodeJS.ProcessEnv = { ORBIT_POLICY_MERGE_PREP: "on", ORBIT_POLICY_PLATFORM_SYNC: "on", ORBIT_POLICY_REPOS: UP, ORBIT_POLICY_SYNC_TARGETS: `${ORBIT},${NOVA}` };

export type Gh = {
  pr: PrSnapshot;
  checks: Map<string, CheckState[]>;
  protection: Protection;
  approvals: number;
  branches: Map<string, string>;
  compare: (base: string, head: string) => Compare;
  merges: { sha: string; method: string }[];
  ffs: { branch: string; sha: string }[];
  mergeAnswer?: { merged: boolean; sha?: string; message: string };
  afterMerge?: Partial<PrSnapshot>;
  failReads: number;
};

// `syncMerge`: give the engine the instance repos' generic port (sync-merge, Policy 3); "no-credential" leaves out its merge method.
// `served`: what each instance's status page says it serves (deploy verification); absent means the engine has no status reader.
export function setup(o: { env?: NodeJS.ProcessEnv; role?: string; merge?: boolean; syncMerge?: boolean | "no-credential"; served?: (statusUrl: string) => Promise<string | undefined>; instances?: Partial<InstancePort> | null; store?: ReturnType<typeof jsonStore<FollowUpState>>; jobsStore?: ReturnType<typeof jsonStore<Job[]>>; clock?: { t: Date } } = {}) {
  const clock = o.clock ?? { t: new Date("2026-12-01T08:00:00Z") };
  const now = () => clock.t;
  const advance = (ms: number) => (clock.t = new Date(clock.t.getTime() + ms));
  const notes = jsonStore<Notification[]>(undefined, "n", []);
  const notify = notifier(notes, undefined, now);
  const jobsStore = o.jobsStore ?? jsonStore<Job[]>(undefined, "j", []);
  const jobs = jobRegistry(jobsStore, Buffer.alloc(32, 1), notify, now);
  const proposals = newProposals(now);
  const gh: Gh = {
    pr: { state: "open", draft: false, base: "main", headRef: "orbit/w1", headRepo: UP, headSha: H, mergeable: true, mergeableState: "clean" },
    checks: new Map([[H, [{ name: "checks", state: "success" }]], [C, [{ name: "checks", state: "success" }]]]),
    protection: { protected: true, requiredChecks: ["checks"], requiredApprovals: 0, strict: false, notes: [] },
    approvals: 0,
    branches: new Map(),
    // Upstream commits build on each other; an instance's older PLATFORM_COMMIT ("1"/"2" repeated) is behind the merge.
    compare: (_base, head) => (/^[12]+$/.test(head) ? { status: "behind", aheadBy: 0, behindBy: 3 } : { status: "ahead", aheadBy: 1, behindBy: 0 }),
    merges: [],
    ffs: [],
    failReads: 0,
  };
  const upstream: UpstreamPort = {
    pr: async () => {
      if (gh.failReads > 0) {
        gh.failReads--;
        throw new Error("GitHub returned HTTP 502");
      }
      return { ...gh.pr };
    },
    checks: async (_r, sha) => gh.checks.get(sha) ?? [],
    protection: async () => gh.protection,
    approvals: async () => gh.approvals,
    branchHead: async (_r, b) => gh.branches.get(b),
    compare: async (_r, b, h) => gh.compare(b, h),
    ...(o.merge === false
      ? {}
      : {
          fastForward: async (_r: string, branch: string, sha: string) => {
            gh.ffs.push({ branch, sha });
            gh.pr = { ...gh.pr, headSha: sha };
          },
          merge: async (_r: string, _p: number, sha: string, method: string) => {
            gh.merges.push({ sha, method });
            if (sha !== gh.pr.headSha) return { merged: false, message: "GitHub refused the merge (HTTP 409): Head branch was modified" };
            const ans = gh.mergeAnswer ?? { merged: true, sha: M, message: "Pull Request successfully merged" };
            if (ans.merged) gh.pr = { ...gh.pr, state: "merged", mergeCommitSha: ans.sha, ...gh.afterMerge };
            return ans;
          },
        }),
  };
  const inst = {
    dispatched: [] as { repo: string; sha: string; request: string }[],
    main: new Map<string, string>([[ORBIT, "1".repeat(40)], [NOVA, "1".repeat(40)]]),
    branch: new Map<string, string>(),
    run: new Map<string, { status: string; conclusion: string | null }>(),
    prs: new Map<string, { url: string; number: number; headSha: string }>(),
    checks: new Map<string, CheckState[]>(),
  };
  const instances: InstancePort | undefined =
    o.instances === null
      ? undefined
      : {
          platformCommit: async (repo, ref) => (ref === "main" ? inst.main.get(repo) : inst.branch.get(repo)),
          dispatch: async (repo, sha, request) => {
            inst.dispatched.push({ repo, sha, request });
            inst.branch.set(repo, sha);
            inst.run.set(repo, { status: "completed", conclusion: "success" });
            inst.prs.set(repo, { url: `https://github.com/${repo}/pull/7`, number: 7, headSha: "9".repeat(40) });
            inst.checks.set(repo, [{ name: "checks", state: "success" }]);
          },
          findRun: async (repo) => (inst.run.has(repo) ? { id: 55, url: `https://github.com/${repo}/actions/runs/55` } : undefined),
          run: async (repo) => ({ ...(inst.run.get(repo) ?? { status: "queued", conclusion: null }), url: `https://github.com/${repo}/actions/runs/55` }),
          syncPr: async (repo) => inst.prs.get(repo),
          checks: async (repo) => inst.checks.get(repo) ?? [],
          ...(o.instances ?? {}),
        };
  // The instance repos as sync-merge sees them: each sync PR's state, the base's protection, and the merges ORBIT asked for.
  const im = {
    pr: new Map<string, Partial<PrSnapshot>>(),
    protection: new Map<string, Protection>(),
    merges: [] as { repo: string; pull: number; sha: string; method: string }[],
    answer: undefined as ((repo: string) => { merged: boolean; sha?: string; message: string }) | undefined,
    // false: GitHub answers "merged" but the instance's main never shows the commit (so the merge must not be claimed).
    lands: true,
  };
  const instanceMerge: UpstreamPort | undefined = o.syncMerge
    ? {
        pr: async (repo) => ({ state: "open", draft: false, base: "main", headRef: "platform-sync", headRepo: repo, headSha: inst.prs.get(repo)?.headSha ?? "9".repeat(40), mergeable: true, mergeableState: "clean", ...im.pr.get(repo) }),
        checks: async (repo) => inst.checks.get(repo) ?? [],
        protection: async (repo) => im.protection.get(repo) ?? { protected: true, requiredChecks: ["checks"], requiredApprovals: 0, strict: false, notes: [] },
        approvals: async () => 0,
        branchHead: async () => undefined,
        // Instance commits are unrelated unless they are the same one (the deploy check asks whether the served commit contains the merge).
        compare: async (_r, base, head) => (base === head ? { status: "identical", aheadBy: 0, behindBy: 0 } : { status: "diverged", aheadBy: 1, behindBy: 1 }),
        ...(o.syncMerge === "no-credential"
          ? {}
          : {
              merge: async (repo: string, pull: number, sha: string, method: string) => {
                im.merges.push({ repo, pull, sha, method });
                const ans = im.answer?.(repo) ?? { merged: true, sha: "f".repeat(40), message: "Pull Request successfully merged" };
                if (ans.merged && im.lands) {
                  im.pr.set(repo, { ...im.pr.get(repo), state: "merged", mergeCommitSha: ans.sha });
                  inst.main.set(repo, inst.branch.get(repo)!);
                }
                return ans;
              },
            }),
      }
    : undefined;
  const launches: { routine: string; brief: string; review?: Job["review"]; followUp?: Job["followUp"]; lane?: string }[] = [];
  let n = 0;
  const launch: JobLauncher = async (routine, brief, review, _work, lane, followUp) => {
    const id = `run-${++n}`;
    jobs.register(id);
    jobs.setLaunch(id, { routine, at: now().toISOString() });
    if (review) jobs.setReview(id, review);
    else if (followUp) jobs.setFollowUp(id, followUp);
    launches.push({ routine, brief, ...(review ? { review } : {}), ...(followUp ? { followUp } : {}), ...(lane ? { lane } : {}) });
    return { code: 202, body: { id } };
  };
  const store = o.store ?? jsonStore<FollowUpState>(undefined, "f", emptyFollowUps());
  const config: FollowUpConfig = followUpConfig(o.env ?? ON, o.role ?? "admin");
  const make = () => followUps({ jobs, launch, notify, store, config, routineRepos: new Map([["agent-platform", UP], ["orbit", ORBIT]]), upstream, instances, ...(instanceMerge ? { instanceMerge } : {}), ...(o.served ? { served: o.served } : {}), now });
  const f = make();

  // A finished work job whose PR ORBIT opened, and its finished review of head `sha` with `verdict`.
  // `findings`: the review summary's `## Findings` section (default "None."); `noSummary` leaves the review without a stored summary text.
  const reviewed = (o2: { work?: string; pull?: number; verdict?: Verdict; sha?: string | null; reviewState?: "done" | "failed"; routine?: string; findings?: string } = {}) => {
    const work = o2.work ?? "w1";
    const pull = o2.pull ?? 1;
    jobs.register(work);
    jobs.setLaunch(work, { routine: o2.routine ?? "agent-platform", at: now().toISOString() });
    jobs.record(work, { type: "summary", status: "done", text: "## PR title\nA change\n## PR body\nbody" });
    jobs.setPr(work, { at: now().toISOString(), url: prUrl(pull), title: "A change", titleSource: "pr-title-section" });
    const rid = `${work}-review`;
    jobs.register(rid);
    jobs.setLaunch(rid, { routine: o2.routine ?? "agent-platform", at: now().toISOString() });
    const sha = o2.sha === null ? undefined : (o2.sha ?? H);
    jobs.setReview(rid, { of: work, prUrl: prUrl(pull), repo: UP, ...(sha ? { reviewedSha: sha } : {}), verdict: o2.verdict ?? "no blocking issues" });
    jobs.record(rid, { type: "summary", status: o2.reviewState ?? "done", text: `## Findings\n${o2.findings ?? "None."}\nVerdict: ${o2.verdict ?? "no blocking issues"}` });
    jobs.setReviewJob(work, { id: rid, at: now().toISOString(), verdict: o2.verdict ?? "no blocking issues" });
    const event: ReviewCompleted = { id: `review-completed:${rid}`, reviewJob: rid, work, prUrl: prUrl(pull), repo: UP, ...(sha ? { reviewedSha: sha } : {}), verdict: o2.verdict ?? "no blocking issues", state: o2.reviewState ?? "done", at: now().toISOString() };
    return { work, rid, event };
  };
  const finishJob = (id: string, status: "done" | "blocked" | "failed" = "done") => jobs.record(id, { type: "summary", status, text: "Merge-prep: no changes needed" });
  // Runs the tick enough times (advancing past the step gap) for the state machine to settle.
  const settle = async (times = 6) => {
    for (let i = 0; i < times; i++) {
      await f.sweep();
      advance(STEP_GAP_MS + 1000);
    }
  };
  const texts = () => notes.read().map((x) => x.text);
  const results = () => texts().filter((t) => t.startsWith("Merge follow-up"));
  const escalations = () => texts().filter((t) => t.startsWith("Review follow-up"));
  const versions = () => texts().filter((t) => t.startsWith("Platform version"));
  return { f, make, jobs, gh, inst, im, launches, notes, texts, results, escalations, versions, reviewed, finishJob, settle, advance, proposals, store, clock, now };
}
