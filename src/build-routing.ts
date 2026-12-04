import type { ChatTool } from "./agent.ts";
import type { CheckState } from "./follow-ups.ts";
import type { Notifier } from "./notify.ts";
import { httpFailure } from "./pull-requests.ts";
import type { ReviewCompleted } from "./review.ts";

// Build routing (docs/build-routing.md): which repository a build job should change, and catching the two ways a job goes nowhere.
//
// ORBIT and Nova are instances of the platform (README.md, "Platform and instances"). An instance repo holds only its own files
// (INSTANCE_FILES, at least persona/); everything else there must be exactly the platform's, and the instance's CI refuses anything
// else (tools/check-platform.sh, "Platform drift check"). So a job that edits platform code through an instance's routine ends in a
// pull request that can never merge. This module does three things about that, none of which launches, merges or confirms anything:
//
// 1. The model is told, on job_launch and in routines_list, which repository each build routine changes and what belongs there, and a
//    launch on an instance routine whose brief names platform paths is refused with the routine to use instead.
// 2. When ORBIT opens a job's PR in an instance repo, it reads the PR's changed files. If any is platform code, Rai is told at once,
//    with the files and where the change belongs, and no review job is spent on it.
// 3. When a review ends "no blocking issues" while checks have failed on the reviewed commit, Rai is told so: a clean verdict on a
//    red PR is not a PR that can merge.

export type RoutineChanges = "platform" | "instance" | "project";
export type RoutineInfo = { name: string; repo: string | null; changes: RoutineChanges };
// The platform repo and the instance repos, from trusted server configuration (the follow-up policies' sync source and targets).
export type RoutingConfig = { platform?: string; instances: string[] };

const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

export function routineInfo(routines: string[], repos: Map<string, string>, c: RoutingConfig): RoutineInfo[] {
  return routines.map((name) => {
    const repo = repos.get(name) ?? null;
    const changes: RoutineChanges = same(repo, c.platform) ? "platform" : c.instances.some((i) => same(i, repo)) ? "instance" : "project";
    return { name, repo, changes };
  });
}

const WHAT: Record<RoutineChanges, string> = {
  platform: "the shared platform: all application code, tests, docs and tools. A change here reaches every instance through its Platform sync",
  instance: "one instance's own files only (persona/ and what INSTANCE_FILES lists). Its CI refuses any other change, so platform code changed here can never merge",
  project: "that project's own repository",
};

// One sentence per routine, for the model.
export function routingText(info: RoutineInfo[]): string {
  if (!info.some((r) => r.changes === "instance")) return "";
  const platform = info.find((r) => r.changes === "platform");
  const lines = info.map((r) => `${r.name} changes ${r.repo ?? "(no repository configured)"}: ${WHAT[r.changes]}.`);
  return `Which routine: ${lines.join(" ")} ${platform ? `Anything outside an instance's own files (for example src/, test/, docs/, tools/, the web page) is platform code: launch it on ${platform.name}, never on an instance routine.` : "No routine for the platform repository is configured: say so instead of launching platform changes on an instance routine."}`;
}

// A path in a brief that is platform code, never an instance's own file.
const PLATFORM_PATH = /(?:^|[\s`'"(])((?:src|test|tools|deploy|docs|\.github)\/[\w./-]+|package\.json|tsconfig\.json|README\.md)\b/;

// Wraps job_launch (description and one refusal) and routines_list (what each routine changes). The tools themselves are untouched.
export function withBuildRouting(tools: ChatTool[], info: () => RoutineInfo[]): ChatTool[] {
  return tools.map((t) => {
    if (t.name === "job_launch") {
      const text = routingText(info());
      return {
        ...t,
        ...(text ? { description: `${t.description} ${text}` } : {}),
        run: async (a, ctx) => {
          const all = info();
          const chosen = all.find((r) => r.name === (typeof a.routine === "string" ? a.routine.trim() : ""));
          const named = typeof a.brief === "string" ? PLATFORM_PATH.exec(a.brief)?.[1] : undefined;
          if (chosen?.changes === "instance" && named) {
            const platform = all.find((r) => r.changes === "platform");
            throw new Error(`Not launched: routine ${chosen.name} changes ${chosen.repo}, an instance repository that only holds that instance's own files. The brief names platform code (${named}), which its CI would refuse. ${platform ? `Launch this on routine ${platform.name} (${platform.repo}) instead.` : "No routine for the platform repository is configured; tell Rai."}`);
          }
          return t.run(a, ctx);
        },
      };
    }
    if (t.name === "routines_list") {
      return {
        ...t,
        run: async (a, ctx) => {
          const result = await t.run(a, ctx);
          const v = result.value as { build?: { routines?: unknown } } | null;
          const all = info();
          if (!v?.build || !all.some((r) => r.changes !== "project")) return result;
          return { ...result, value: { ...v, build: { ...v.build, routines: all.map((r) => ({ name: r.name, projectRepo: r.repo, changes: r.changes, holds: WHAT[r.changes] })), whichRoutine: routingText(all) } } };
        },
      };
    }
    return t;
  });
}

// ---- a job PR in an instance repo ----

// The changed files of a PR that are not the instance's own (the same rule as tools/check-platform.sh: a kept entry is a file or a
// directory prefix; INSTANCE_FILES and PLATFORM_COMMIT are always the instance's).
export function platformFilesTouched(changed: string[], instanceFiles: string[]): string[] {
  const keep = [...instanceFiles.map((k) => k.replace(/#.*$/, "").trim().replace(/\/+$/, "")).filter(Boolean), "INSTANCE_FILES", "PLATFORM_COMMIT"];
  return changed.filter((f) => !keep.some((k) => f === k || f.startsWith(`${k}/`)));
}

export type PrFilesPort = { changedFiles(repo: string, pull: number): Promise<string[]>; instanceFiles(repo: string): Promise<string[] | undefined> };

export function githubPrFiles(token: () => string | undefined, fetcher: typeof fetch = fetch): PrFilesPort {
  const call = (path: string) => fetcher(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${token() ?? ""}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "orbit" }, signal: AbortSignal.timeout(15_000) });
  return {
    async changedFiles(repo, pull) {
      const out: string[] = [];
      for (let page = 1; page <= 10; page++) {
        const res = await call(`/repos/${repo}/pulls/${pull}/files?per_page=100&page=${page}`);
        if (!res.ok) await httpFailure("Listing the PR's files", res);
        const list = (await res.json()) as { filename?: unknown; previous_filename?: unknown }[];
        for (const f of list) for (const n of [f.filename, f.previous_filename]) if (typeof n === "string" && n) out.push(n.slice(0, 500));
        if (list.length < 100) break;
      }
      return [...new Set(out)];
    },
    async instanceFiles(repo) {
      const res = await call(`/repos/${repo}/contents/INSTANCE_FILES`);
      if (res.status === 404) return undefined;
      if (!res.ok) await httpFailure("Reading INSTANCE_FILES", res);
      const b = (await res.json()) as { content?: unknown };
      return typeof b.content === "string" ? Buffer.from(b.content, "base64").toString("utf8").split("\n") : undefined;
    },
  };
}

const PR_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/;

// Decides whether a freshly opened job PR should be reviewed. False only when it is in an instance repo and verifiably touches
// platform files: Rai is told once, and no review job is launched for a PR that cannot merge. Anything that cannot be read (no
// credential, a GitHub error, an instance without INSTANCE_FILES) lets the review go ahead as before.
export function instancePrGuard(d: { config: RoutingConfig; routines: () => RoutineInfo[]; files?: PrFilesPort; notify: Notifier; log?: (entry: Record<string, unknown>) => void }) {
  const log = d.log ?? ((entry) => console.log(JSON.stringify({ at: new Date().toISOString(), buildRouting: entry })));
  return async (job: string, prUrl: string): Promise<boolean> => {
    const m = PR_URL.exec(prUrl);
    if (!m || !d.files || !d.config.instances.some((i) => same(i, m[1]))) return true;
    const repo = m[1]!;
    let outside: string[];
    try {
      const keep = await d.files.instanceFiles(repo);
      if (!keep) return true;
      outside = platformFilesTouched(await d.files.changedFiles(repo, Number(m[2])), keep);
    } catch (err) {
      log({ job, pr: prUrl, guard: "unreadable", error: err instanceof Error ? err.message.slice(0, 200) : "error" });
      return true;
    }
    if (!outside.length) return true;
    const platform = d.routines().find((r) => r.changes === "platform");
    const shown = outside.slice(0, 8).join(", ");
    d.notify.send(
      `Job ${job} changed platform code in an instance repository: ${prUrl} touches ${outside.length} file(s) that are not ${repo}'s own (${shown}${outside.length > 8 ? ", …" : ""}). That PR cannot merge: the instance's Platform drift check refuses it. ${platform ? `Platform code is changed in ${platform.repo}; relaunch the job on routine ${platform.name}` : `Platform code is changed in ${d.config.platform ?? "the platform repository"}; relaunch the job there`} and close this PR. ORBIT did not start a review of it.`,
      true,
    );
    log({ job, pr: prUrl, guard: "platform-files-in-instance", files: outside.length });
    return false;
  };
}

// ---- a clean verdict on a red PR ----

// After a review ends "no blocking issues", reads the checks of the commit it reviewed. If any failed, Rai is told once: the verdict
// stands as the reviewer gave it, but the PR is not mergeable as it is. Pending checks say nothing yet and are left alone (the merge
// executor waits for them). Read failures are logged and never reported as a result.
export function checksAfterReview(d: { checks?: (repo: string, sha: string) => Promise<CheckState[]>; notify: Notifier; log?: (entry: Record<string, unknown>) => void }) {
  const log = d.log ?? ((entry) => console.log(JSON.stringify({ at: new Date().toISOString(), buildRouting: entry })));
  const told = new Set<string>();
  return async (e: ReviewCompleted): Promise<void> => {
    if (!d.checks || e.verdict !== "no blocking issues" || e.state !== "done" || !e.reviewedSha || told.has(e.id)) return;
    told.add(e.id);
    if (told.size > 500) told.delete(told.values().next().value!);
    let failed: string[];
    try {
      failed = (await d.checks(e.repo, e.reviewedSha)).filter((c) => c.state === "failure").map((c) => c.name);
    } catch (err) {
      log({ review: e.reviewJob, pr: e.prUrl, checks: "unreadable", error: err instanceof Error ? err.message.slice(0, 200) : "error" });
      return;
    }
    if (!failed.length) return;
    d.notify.send(`PR ${e.prUrl}: the review said no blocking issues, but ${failed.length === 1 ? "a check has" : `${failed.length} checks have`} failed on the reviewed commit ${e.reviewedSha.slice(0, 12)}: ${failed.slice(0, 8).join(", ")}. It cannot merge as it is; look at the failing check before relying on the verdict.`, false);
  };
}
