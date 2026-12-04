import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTool } from "../src/agent.ts";
import { checksAfterReview, instancePrGuard, platformFilesTouched, routineInfo, routingText, withBuildRouting } from "../src/build-routing.ts";
import type { PrFilesPort, RoutingConfig } from "../src/build-routing.ts";
import { notifier } from "../src/notify.ts";
import type { Notification } from "../src/notify.ts";
import { reviewBrief } from "../src/review.ts";
import type { ReviewCompleted } from "../src/review.ts";
import { jsonStore } from "../src/store.ts";

// Build routing (docs/build-routing.md): which repository a build job changes, a job PR that changed platform files in an instance
// repo, and a clean review verdict on a commit whose checks failed. Synthetic repos and jobs; nothing reaches GitHub.

const UP = "DragonflyAI-sh/agent-platform";
const ORBIT = "DragonflyAI-sh/orbit";
const CONFIG: RoutingConfig = { platform: UP, instances: [ORBIT, "DragonflyAI-sh/nova"] };
const REPOS = new Map([["agent-platform", UP], ["orbit", ORBIT], ["money-noodle", "owner/money-noodle"]]);
const info = () => routineInfo(["agent-platform", "orbit", "money-noodle"], REPOS, CONFIG);
const notes = () => {
  const store = jsonStore<Notification[]>(undefined, "n", []);
  return { notify: notifier(store), texts: () => store.read().map((n) => n.text), urgent: () => store.read().map((n) => n.urgent) };
};

test("each build routine is classed by the repository it changes, and the model is told where platform code goes", () => {
  assert.deepEqual(info().map((r) => [r.name, r.changes]), [["agent-platform", "platform"], ["orbit", "instance"], ["money-noodle", "project"]]);
  const text = routingText(info());
  assert.match(text, /orbit changes DragonflyAI-sh\/orbit: one instance's own files only/);
  assert.match(text, /platform code: launch it on agent-platform, never on an instance routine/);
  assert.equal(routingText(routineInfo(["money-noodle"], REPOS, CONFIG)), "", "nothing to say without an instance routine");
  assert.match(routingText(routineInfo(["orbit"], REPOS, CONFIG)), /No routine for the platform repository is configured/);
});

const launched: unknown[] = [];
const tools: ChatTool[] = [
  { name: "job_launch", description: "Propose launching a job.", parameters: {}, run: async (a) => (launched.push(a), { value: { status: "pending-confirmation", proposalId: "p" }, provenance: "live", source: "t" }) },
  { name: "routines_list", readOnly: true, description: "List.", parameters: {}, run: async () => ({ value: { build: { state: "configured", routines: [{ name: "orbit", projectRepo: ORBIT }] }, research: {} }, provenance: "live", source: "t" }) },
  { name: "memory_search", readOnly: true, description: "Search.", parameters: {}, run: async () => ({ value: [], provenance: "live", source: "t" }) },
];

test("job_launch carries the routing rule, refuses platform paths on an instance routine, and lets everything else through", async () => {
  const [launch, list, other] = withBuildRouting(tools, info);
  assert.match(launch!.description, /Which routine: agent-platform changes DragonflyAI-sh\/agent-platform: the shared platform/);
  assert.equal(other, tools[2], "other tools are untouched");
  launched.length = 0;
  await assert.rejects(launch!.run({ routine: "orbit", brief: "On Home, change `src/web/index.html` so the empty section is omitted." }), /Not launched: routine orbit changes DragonflyAI-sh\/orbit.*names platform code \(src\/web\/index\.html\).*Launch this on routine agent-platform/);
  await assert.rejects(launch!.run({ routine: "orbit", brief: "Update the test in test/home-page.test.ts" }), /Not launched/);
  assert.equal(launched.length, 0, "a refused launch never reaches the tool");
  // An instance change on the instance routine, platform paths on the platform routine, and any other project: all go through.
  await launch!.run({ routine: "orbit", brief: "Change the greeting in persona/personality.md." });
  await launch!.run({ routine: "agent-platform", brief: "Change src/web/index.html." });
  await launch!.run({ routine: "money-noodle", brief: "Change src/api.ts." });
  assert.equal(launched.length, 3);
  const v = (await list!.run({})).value as any;
  assert.deepEqual(v.build.routines.map((r: any) => [r.name, r.changes]), [["agent-platform", "platform"], ["orbit", "instance"], ["money-noodle", "project"]]);
  assert.match(v.build.whichRoutine, /never on an instance routine/);
});

test("the instance's own files are INSTANCE_FILES entries, files or directories, plus the two marker files", () => {
  const keep = ["persona/", "# a comment", "", "extra.md"];
  assert.deepEqual(platformFilesTouched(["persona/persona.json", "extra.md", "PLATFORM_COMMIT", "INSTANCE_FILES"], keep), []);
  assert.deepEqual(platformFilesTouched(["src/web/index.html", "persona/x", "personality.md", "docs/home.md"], keep), ["src/web/index.html", "personality.md", "docs/home.md"]);
});

const port = (changed: string[], keep: string[] = ["persona/"]): PrFilesPort => ({ changedFiles: async () => changed, instanceFiles: async () => keep });

test("a job PR in an instance repo that changed platform files is reported once, urgently, and is not reviewed", async () => {
  const n = notes();
  const guard = instancePrGuard({ config: CONFIG, routines: info, files: port(["docs/home.md", "src/web/index.html", "test/home-page.test.ts"]), notify: n.notify, log: () => undefined });
  assert.equal(await guard("orbit-1", `https://github.com/${ORBIT}/pull/215`), false);
  assert.equal(n.texts().length, 1);
  assert.match(n.texts()[0]!, /Job orbit-1 changed platform code in an instance repository: https:\/\/github\.com\/DragonflyAI-sh\/orbit\/pull\/215 touches 3 file\(s\)/);
  assert.match(n.texts()[0]!, /relaunch the job on routine agent-platform and close this PR\. ORBIT did not start a review of it\./);
  assert.deepEqual(n.urgent(), [true]);
});

test("the guard lets the review go ahead for instance-only changes, other repos, and anything it cannot read", async () => {
  const n = notes();
  const run = (files: PrFilesPort | undefined, url: string) => instancePrGuard({ config: CONFIG, routines: info, files, notify: n.notify, log: () => undefined })("j", url);
  assert.equal(await run(port(["persona/personality.md"]), `https://github.com/${ORBIT}/pull/1`), true, "an instance's own files");
  assert.equal(await run(port(["src/a.ts"]), `https://github.com/${UP}/pull/1`), true, "the platform repo is not an instance");
  assert.equal(await run(port(["src/a.ts"]), "https://github.com/owner/money-noodle/pull/1"), true, "another project");
  assert.equal(await run({ changedFiles: async () => ["src/a.ts"], instanceFiles: async () => undefined }, `https://github.com/${ORBIT}/pull/1`), true, "no INSTANCE_FILES to judge by");
  assert.equal(await run(undefined, `https://github.com/${ORBIT}/pull/1`), true, "no credential");
  assert.equal(await run({ changedFiles: async () => Promise.reject(new Error("HTTP 502")), instanceFiles: async () => ["persona/"] }, `https://github.com/${ORBIT}/pull/1`), true, "a GitHub error never blocks a review");
  assert.deepEqual(n.texts(), []);
});

const done = (extra: Partial<ReviewCompleted> = {}): ReviewCompleted => ({ id: "review-completed:r1", reviewJob: "r1", work: "w1", prUrl: `https://github.com/${ORBIT}/pull/215`, repo: ORBIT, reviewedSha: "9".repeat(40), verdict: "no blocking issues", state: "done", at: "2026-12-04T02:25:15Z", ...extra });

test("a clean verdict on a commit with a failed check is reported once; pending checks, blocking verdicts and read errors say nothing", async () => {
  const n = notes();
  const red = checksAfterReview({ checks: async () => [{ name: "checks", state: "failure" }, { name: "lint", state: "success" }], notify: n.notify, log: () => undefined });
  await red(done());
  await red(done());
  assert.equal(n.texts().length, 1, "once per review");
  assert.match(n.texts()[0]!, /the review said no blocking issues, but a check has failed on the reviewed commit 999999999999: checks\. It cannot merge as it is/);
  const quiet = notes();
  await checksAfterReview({ checks: async () => [{ name: "checks", state: "pending" }], notify: quiet.notify, log: () => undefined })(done({ id: "a" }));
  await checksAfterReview({ checks: async () => [{ name: "checks", state: "failure" }], notify: quiet.notify, log: () => undefined })(done({ id: "b", verdict: "blocking issues" }));
  await checksAfterReview({ checks: async () => Promise.reject(new Error("HTTP 502")), notify: quiet.notify, log: () => undefined })(done({ id: "c" }));
  await checksAfterReview({ notify: quiet.notify, log: () => undefined })(done({ id: "d" }));
  assert.deepEqual(quiet.texts(), []);
});

test("the review brief tells the reviewer to read the PR's CI and treat a failed check as blocking", () => {
  const brief = reviewBrief("w1", UP, `https://github.com/${UP}/pull/9`, "a".repeat(40));
  assert.match(brief, /4\. Read the CI result of the commit you review/);
  assert.match(brief, /A failed check is a blocking finding/);
  assert.match(brief, /unless you ran that same check on `main` and saw it fail/);
});
