# Follow-up policies (admin automation)

Four named, narrowly scoped automation policies that act on **structured internal events and GitHub evidence**, never on notifications, Discord text, GitHub comment text or model output. All are **off by default**, run only on the admin install (ORBIT), and once the admin switches one on, it does not ask for a confirmation per event. Code: `src/follow-ups.ts`; tests: `test/follow-ups.test.ts` (mocked GitHub, no real repository or deployment).

| Policy | Trigger | What it does |
| --- | --- | --- |
| `review-merge-prep` | the review-completed event of an ORBIT review (`src/review.ts`) | verifies the persisted non-blocking verdict for the exact PR head, launches one merge-prep job, then ORBIT's executor re-checks and merges, verifies the merge on GitHub and sends one result notification |
| `review-repair` (extends `review-merge-prep`) | the same review-completed event, for a verified **blocking** review | clearly actionable, in-scope findings: one bounded repair job, adopted only by the verified fast-forward handoff, then a fresh review and required CI of the new head, then the same merge-prep / executor path; anything else: one notification to Rai naming the PR, head, blocker and the decision needed |
| `platform-sync` | a verified merge of an eligible agent-platform job PR into the configured branch | one follow-up per instance repo (orbit, nova), each pinned to the same upstream merge commit, through the existing Platform sync workflow; one version notification with each instance's verified outcome |
| `sync-merge` (extends `platform-sync`) | a platform-sync follow-up whose sync PR is verified, pinned and has passed its checks | ORBIT's executor re-checks that PR and merges it into the instance's protected `main`, then verifies the merge on GitHub; anything that stops it leaves the PR open for Rai, as before |

Nothing else changes. The existing PR review Actions follow-up (one review per ORBIT-opened PR, its comment and notification) works as before and is reused: policy 1 reads the review's persisted record and never launches a duplicate review of the same head. Every chat launch and steer confirmation is unchanged: these policies never create, confirm or skip a proposal card, and there is no generic bypass. Auto-fix proposals (`docs/auto-fix.md`) are unchanged except that auto-fix **defers** to a follow-up that holds a PR (see Policy 1b, coordination). Nova (a standard install) never runs any of them, and no Nova user can reach them.

## Scope

- **Repos** (`ORBIT_POLICY_REPOS`): the project repos whose ORBIT-opened job PRs `review-merge-prep` may act on. Empty means off.
- **Base branches** (`ORBIT_POLICY_BASES`, default `main`): a PR aimed at another base is left alone.
- **Job kinds** (`ORBIT_POLICY_JOB_KINDS`, default `work`): `work` and/or `fix` (a job launched from an auto-fix proposal). Review, research and merge-prep jobs never qualify.
- **Sync source** (`ORBIT_POLICY_SYNC_SOURCE`, default `DragonflyAI-sh/agent-platform`) and **branch** (`ORBIT_POLICY_SYNC_BRANCH`, default `main`); **targets** (`ORBIT_POLICY_SYNC_TARGETS`, for example `DragonflyAI-sh/orbit,DragonflyAI-sh/nova`). Empty targets mean off; a target equal to the source is refused (it would loop).

The PR must be the job's own: the job's routine maps to the repo (`ORBIT_ROUTINE_REPOS`), the job's recorded PR is the reviewed PR, its head is `orbit/<job>` in that repo, and the review is the job's canonical review.

## Opt-in

In `orbit.env` on the admin host (both are off when unset; any value other than on/off keeps the policy off and the startup log says why):

| Setting | Default | Meaning |
| --- | --- | --- |
| `ORBIT_POLICY_MERGE_PREP` | off | `on` enables `review-merge-prep` |
| `ORBIT_POLICY_PLATFORM_SYNC` | off | `on` enables `platform-sync` |
| `ORBIT_POLICY_REPOS` | (empty) | comma-separated `owner/name` allowlist for policy 1 |
| `ORBIT_POLICY_BASES` | `main` | allowed base branches |
| `ORBIT_POLICY_JOB_KINDS` | `work` | `work`, `fix` |
| `ORBIT_POLICY_MERGE_METHOD` | `merge` | `merge`, `squash` or `rebase` (the method GitHub uses; ORBIT never rewrites a branch) |
| `ORBIT_POLICY_CHECK_WAIT_MINUTES` | `60` | how long pending checks (and an uncomputed mergeability) are waited for, 5..360 |
| `ORBIT_POLICY_MAX_PREP_ROUNDS` | `2` | merge-prep jobs per PR, 1..3 |
| `ORBIT_POLICY_REVIEW_REPAIR` | off | `on` enables `review-repair`; `dry-run` verifies and triages blocking reviews and records what it would do, but launches, writes and notifies nothing. Needs `ORBIT_POLICY_MERGE_PREP=on` (it uses its allowlists, records and executor); otherwise it stays off and the startup line says why |
| `ORBIT_POLICY_MAX_REPAIR_ROUNDS` | `1` | repair jobs per PR, 1..2 |
| `ORBIT_POLICY_SYNC_SOURCE` / `_BRANCH` / `_TARGETS` | see above | policy 2 scope |
| `ORBIT_POLICY_SYNC_ALL_MERGES` | off | `on` also syncs after a merge into the sync branch that is **not** an ORBIT job's PR (for example Rai merging by hand): the branch head is read every 10 minutes. Needs platform-sync on. See "Sync reliability" |
| `ORBIT_POLICY_INSTANCE_STATUS` | (empty) | `owner/repo=http://host:port/status,...`: where each instance reports the commit it serves, so a merged sync can be confirmed deployed. An instance without an entry is not checked |
| `ORBIT_POLICY_SYNC_MERGE` | off | `on` enables `sync-merge`. Needs `ORBIT_POLICY_PLATFORM_SYNC=on` (it merges only the sync PRs that policy dispatched and verified); otherwise it stays off and the startup line says why |
| `ORBIT_POLICY_SYNC_MERGE_METHOD` | `merge` | `merge`, `squash` or `rebase` for sync PRs |

A policy only acts on events after it was switched on (its activation time is stored): turning it on never sweeps up older reviews or merges. `review-repair` keeps one activation time across `dry-run` and `on`, so switching from dry-run to on does not act on blocking reviews seen during the dry run. The startup line `follow-up policies: ...` says what is on, the scope, and which credential is missing.

## Credentials

Each is a systemd credential, read per use, never logged, never given to a runner. Use fine-grained tokens limited to the listed repos.

| Credential | Used for | Permissions |
| --- | --- | --- |
| `orbit.github-orbit-prs` (existing) | reading the PR, checks, statuses, reviews, branch protection summary and rules, compares | as today (Pull requests read/write, Contents read) |
| `orbit.github-merge` (new) | the merge (`PUT /pulls/<n>/merge` with the head SHA) and the fast-forward of `orbit/<job>` to a verified merge-prep or repair commit | Contents read/write and Pull requests read/write on the `ORBIT_POLICY_REPOS` repos only. **Not an admin** and not on a bypass list: GitHub must enforce branch protection against it. |
| `orbit.github-platform-sync` (new) | dispatching the instance's Platform sync workflow and reading its run, the `platform-sync` branch, the sync PR and its checks | Actions read/write, Contents read, Pull requests read, Checks/Commit statuses read on the instance repos only |
| `orbit.github-sync-merge` (new, sync-merge only) | the merge of an instance's sync PR (`PUT /pulls/<n>/merge` with the head SHA) | Contents read/write and Pull requests read/write on the instance repos only. **Not an admin** and not on a bypass list: GitHub must enforce each instance's branch protection against it. |

Missing credential: `review-merge-prep` stops blocked and says which one (nothing is merged without `orbit.github-merge`); `review-repair` launches no repair job without `orbit.github-merge` (it could never be adopted) and sends Rai the one decision notification instead; `platform-sync` fails closed per instance and nothing is dispatched.

## Policy 1: review completion → merge-prep → verified result

1. **Event.** When a review job's verdict is stored, the reviewer emits `ReviewCompleted` (`src/review.ts`) in the same synchronous step. The follow-up records it (event id deduplicated) and re-reads the **persisted** review record: the review job is `done`, its recorded verdict is `no blocking issues`, it recorded the reviewed commit (`reviewedSha`), and it is the job's canonical review. The event's own verdict is never trusted; a mismatch is logged and the record wins. Unknown, blocking, ambiguous, `no verdict`, failed, unverified (no reviewed commit) and non-allowlisted reviews are recorded as `ineligible` and launch nothing (the review's own notification already reported them).
2. **Eligibility on GitHub.** On the next tick ORBIT reads the PR: open, not a draft, an allowed base, head `orbit/<job>` in the repo, and the head is **exactly** the reviewed commit. A moved head means the verdict is stale: the follow-up stops blocked, nothing is launched.
3. **Merge-prep job.** ORBIT launches one job of kind `merge-prep` on the job's routine, without a confirmation card (dispatch origin `orbit-follow-up`). Its brief: test-merge the base; with no conflict, push nothing; otherwise merge the base into its own `orbit/<merge-prep job>` branch, resolve only mechanical conflicts, run typecheck and tests, push only that branch; stop blocked on anything ambiguous or unsafe (judgement-call conflicts, lockfiles, migrations, workflow files, credentials or security code, failing tests). The runner never pushes to the PR branch or the base, never force-pushes or rebases, and has no PR or merge authority. A merge-prep job never opens a PR, never starts a review, and is never watched by auto-fix.
4. **Applying a resolution.** What the runner pushed is read from GitHub, not its summary. A new commit is applied only if it **descends from the reviewed head** (compare: ahead, behind 0), and only as a **fast-forward** of `orbit/<job>` (`force: false`; GitHub refuses anything else). The old head's review and checks are then invalidated, and a **fresh review pinned to the new commit** is launched (it posts its findings like any review, but never replaces the job's canonical review outcome). Only a non-blocking verdict for the new head lets it continue; anything else stops blocked. The new head never gets another merge-prep job just because it is new, and merge-prep rounds are capped (`ORBIT_POLICY_MAX_PREP_ROUNDS`), so review/conflict loops end.
5. **Executor.** Before merging, ORBIT (not the runner) re-reads: the PR (open, non-draft, allowed base, head equal to the verified head; a head moved outside ORBIT stops it), the persisted non-blocking review **of that head**, branch protection (the base must be protected with at least one required check, else blocked), every check and status on the head (any failure blocks; pending or missing required checks wait up to `ORBIT_POLICY_CHECK_WAIT_MINUTES`, then block), approvals on the head against the readable requirement (ORBIT never approves), and GitHub's `mergeable_state` (`clean` or `has_hooks` only; `dirty`/`behind` start a bounded merge-prep round; `blocked` and the rest stop). It then merges with GitHub's head-SHA guard (`sha` = the verified head), so GitHub refuses if anything moved. Protection is never bypassed: the merge credential is not an admin.
6. **Verification and result.** A merge counts only when GitHub shows the PR merged and its merge commit on the base (compare). One result notification per PR: `merged` (job, PR, final commit), `blocked` or `failed` (job, PR, a clear reason, "Nothing was merged by ORBIT"). A merge request whose outcome is unknown (a transport error) is verified, never repeated; if it cannot be verified, the result is `failed`, not `merged`. A PR someone else merged meanwhile is verified and reported as merged outside ORBIT.

## Policy 1b: verified blocking review → one bounded repair, or one decision for Rai

`review-repair` extends policy 1; it is not a second pipeline. It uses the same structured `ReviewCompleted` event, the same record (`merge-prep:<job>`, so one PR never has a repair and a merge-prep in flight at once), the same allowlists, the same verified fast-forward handoff, fresh-review rule, executor and result notification. Nothing starts from a notification, an email, Discord text or a GitHub comment.

1. **Event and record.** As in policy 1, the event is deduplicated and the **persisted** review record is re-read; the record's verdict wins over the event's. Only a persisted `blocking issues` verdict of the job's canonical review, for a recorded `reviewedSha`, finished after review-repair was switched on, takes this route (`route: "repair"`). `no verdict`, `ambiguous`, failed, unverified or non-allowlisted reviews stay `ineligible` and write nothing, exactly as before.
2. **Pinned to the exact head.** On the next tick ORBIT reads the PR (open, non-draft, allowed base, `orbit/<job>` in the repo) and requires its head to be **exactly** the reviewed commit, and the persisted blocking review of that head to be on record. A moved head is stale: the record stops blocked and nothing is launched.
3. **Triage (deterministic, conservative).** ORBIT reads only the persisted review summary's `## Findings` section and splits it into findings (`findingItems`): a finding starts at a list marker in the first column, and its indented sub-points, examples and suggested fix belong to it. When the findings are numbered, only the numbered entries are findings, so an unnumbered list in the reviewer's closing remarks is prose. The section is actionable only if it exists, fits the brief limit, has at most 8 **findings** (sub-points do not count), at least one finding names a file or line, and no finding:
   - mentions security, authorization or permissions, credentials, secrets or tokens, branch protection or required checks, workflows or `.github/`, migrations or schema changes, data deletion, breaking or public-API changes, privacy (quoted code included: a finding about `token` handling goes to Rai);
   - asks for direction (`should we`, `decide`, `unclear`, a question...). Code the reviewer quotes is ignored for this check: a function called `decide` is not a request for a decision.

   The prose around the findings is checked for the same risky words, sentence by sentence, except a sentence that says a risk is absent ("I found no security problems", "the token handling is unchanged"). Anything else is **escalated**. The repair job gets the whole section either way, and it stops blocked itself on anything that needs direction, so a finding ORBIT cannot fix still comes back to Rai.
4. **Coordination with auto-fix.** If the PR already has an auto-fix proposal waiting for Rai's click, or an auto-fix job still running, ORBIT launches nothing and escalates ("confirm that card or cancel it"). Conversely, while a follow-up record holds a PR (from the event until the record is done), the auto-fix watch neither reads that PR nor proposes for it (`deferTo` in `src/auto-fix.ts`); afterwards it resumes as before, still card-confirmed.
5. **One repair job.** ORBIT launches one job of kind `review-repair` on the job's routine, without a card (dispatch origin `orbit-follow-up`; the job records `followUp.policy = "review-repair"`, the head and the round). Its brief carries the findings fenced as data, and says: start `orbit/<own job>` at the reviewed head, fix only the recorded findings with tests, run typecheck and the whole suite, push only its own branch; never push to the PR branch or base, never force-push or rebase, never touch a PR, never skip or weaken a test, never change CI, workflows, branch protection or required checks, never write exploit code; stop blocked on anything that needs direction, authorization, a risky behaviour change, or is ambiguous or out of scope. A repair job never opens a PR, never starts a review and is never watched by auto-fix.
6. **Adoption.** Exactly as for merge-prep: what the runner pushed is read from GitHub, must descend from the reviewed head, and is applied to `orbit/<job>` only as a fast-forward (`force: false`). The old head's review and checks are invalidated and a fresh review pinned to the new commit is launched. A non-blocking fresh review moves the record to the executor (which may still start a bounded merge-prep round for a conflict, and requires required CI on the new head); a blocking one starts another repair only while `ORBIT_POLICY_MAX_REPAIR_ROUNDS` allows, else escalates.
7. **Escalation.** One notification per PR, ever: `Review follow-up for job <job> needs your decision: PR <url> at head <sha>. Blocker: <what stops ORBIT>. Decision needed: <the specific decision>. ORBIT merged nothing and will not act on this PR again.` It is sent for: a finding that needs direction, authorization or a risky behaviour change; ambiguous, unlocated, oversize or missing findings; an auto-fix already in play; a repair job that stopped blocked or failed, pushed nothing, pushed a commit that does not build on the head, or did not finish within 6 hours; an interrupted launch with no job on record; a fresh review that is still blocking after the last allowed round; no merge credential. The record is then `done` with outcome `escalated` and the decision.
8. **Dry-run.** With `ORBIT_POLICY_REVIEW_REPAIR=dry-run`, steps 1-4 run for real (events, record, GitHub reads, triage), then the record ends `done` with outcome `dry-run` and an audit entry `dry-run:repair` (what would have been launched) or `dry-run:escalate` (the blocker and decision that would have been sent). Nothing is launched, written to GitHub or notified. Non-blocking reviews follow policy 1 as configured.

## Policy 2: verified upstream merge → ORBIT and Nova sync → version notification

1. **Trusted merge evidence.** Either policy 1's verified merge, or ORBIT's own read of an eligible upstream job PR (opened by ORBIT after the policy was switched on, within 14 days, polled every 10 minutes) that GitHub shows merged with its merge commit on the sync branch. Merges into instance repos (including their `Sync platform` PRs) and other repos never fan out.
2. **Fan-out.** One follow-up per target, keyed `sync:<upstream merge sha>:<instance>`, all pinned to the same upstream merge commit. A repeated event or poll finds the key and does nothing.
3. **Per instance**: if the instance's `main` already carries that commit (or a newer one that contains it), nothing is dispatched and that is the outcome. Otherwise ORBIT dispatches the **existing** Platform sync workflow (`.github/workflows/platform-sync.yml`, `workflow_dispatch`) with inputs `ref=<upstream sha>` and `request=<id>`; the run name carries the request id, so ORBIT finds its run. It waits for the run (10 minutes to appear, 90 to finish), then verifies on GitHub that the `platform-sync` branch's `PLATFORM_COMMIT` is exactly the pinned commit and that the open sync PR exists, and reads that PR's checks (bounded wait).
4. **Outcomes** (each verified): `sync-pr-ready` (sync PR open, carries the commit, checks passed: **not merged, not deployed**), `sync-pr-checks-failed`, `sync-pr-checks-pending`, `sync-pr-no-checks` (likely opened with the built-in token; `docs/platform-sync.md`), `already-on-main`, `already-newer`, `failed` (with the reason: dispatch refused, run failed or missing, a later sync replaced the pinned commit, no sync PR, credential missing).
5. **Version notification.** Once every instance has an outcome, one notification names the upstream repo, merge commit, PR and job, and each instance's outcome, run link and sync PR; it is urgent if any instance failed. It always says that a sync PR or a successful dispatch is not a deployment: merging the sync PR stays a person's decision, and deployment is not verified by this follow-up.

**Workflow contract.** The pinned dispatch needs the `ref` and `request` inputs this change adds to `.github/workflows/platform-sync.yml`. That file is a platform file, so it reaches orbit and nova through their normal Platform sync. Until an instance carries it, GitHub refuses the dispatch (HTTP 422, unexpected inputs) and that instance's follow-up **fails closed** with this requirement in its reason; nothing falls back to an unpinned sync. The workflow validates `ref` (40 lowercase hex) and `request` itself. Scheduled runs are unchanged (no inputs: `main`). The hourly run can replace the `platform-sync` branch with a newer `main`; ORBIT then reports the pinned version as replaced rather than claiming it.

## Policy 3: a verified sync PR → merged into the instance

`sync-merge` extends policy 2; it is not a second pipeline and has no scope of its own. It acts only on a platform-sync follow-up (`sync:<upstream sha>:<instance>`) that reached the point where policy 2 would report `sync-pr-ready`: the Platform sync run succeeded, the open sync PR's branch carries **exactly** the pinned upstream commit, and its checks passed. It never looks for sync PRs itself, so the hourly scheduled sync, a sync PR someone opened by hand and any other PR in an instance repo are never merged by it.

1. **Executor.** Before merging, ORBIT re-reads from GitHub: the PR (open, not a draft, into `main`, its head exactly the one whose checks passed), the platform commit on the `platform-sync` branch (still the pinned one), the base's protection (it must be protected with at least one required check), every check and status on the head, the approvals requirement (ORBIT never approves) and GitHub's `mergeable_state` (`clean` or `has_hooks` only). Pending or missing required checks and an uncomputed mergeability are waited for up to `ORBIT_POLICY_CHECK_WAIT_MINUTES`.
2. **Merge.** One request per sync PR, with GitHub's head-SHA guard, using `orbit.github-sync-merge`. The record is written as `verifying` before the request, so a restart in between verifies and never merges twice. Protection is never bypassed: the credential is not an admin.
3. **Verification.** The merge counts only when GitHub shows the PR merged **and** the instance's `main` carries the pinned platform commit (`PLATFORM_COMMIT`). If that does not show within 10 minutes the outcome is `failed`, no merge is claimed and the request is not repeated.
4. **Outcomes.** `sync-merged` (verified). Left open with the reason, as `sync-pr-ready` ("ORBIT did not merge it: ..."): no credential, a draft, another base, an unprotected base, a required approval, a conflict or a branch that is behind, GitHub reporting it blocked, checks still not ready after the wait, or GitHub refusing the merge. `sync-pr-checks-failed` if a check failed on the re-read. `failed` if the PR moved to another head or platform commit after its checks passed (a later sync replaced the pinned version), was closed, or the merge could not be verified.
5. **Version notification.** Unchanged in shape: one per upstream merge, once every instance has an outcome. It says `merged into every instance`, `merged into N of M instance(s); the rest are prepared`, or as before. It still says deployment is not verified: merging a sync PR starts the instance's own deploy timer, which this follow-up does not watch.

A sync PR someone else merges while ORBIT waits is verified and reported as merged outside ORBIT.

**What this removes.** With `review-merge-prep`, `platform-sync` and `sync-merge` all on, an ORBIT job PR with a clean review can go from review to both instances' `main` (and so to their deploys) with no click. The gates that remain are evidence, not a person: the review verdict for the exact head, required checks, branch protection on agent-platform and on each instance, and the pinned commit.

**Rollout.** After policy 2 has produced verified `sync-pr-ready` notifications: protect `main` on each instance repo with at least one required check (an instance whose `main` is unprotected is never merged into); install `orbit.github-sync-merge`; set `ORBIT_POLICY_SYNC_MERGE=on` and restart. The startup line shows `sync-merge on (method merge)`, or names the missing credential. Roll back by removing the setting and restarting; open sync PRs then wait for Rai again.

## Sync reliability

Three things that made a sync take more than one round on 2026-12-03, and what was changed.

1. **A sync is pinned to the newest commit that contains the merge.** Before the dispatch, ORBIT reads the sync branch's head once. If it contains the merge commit, the instance is synced to that head (`pinnedSha` on the record, audit `pinned-newer`), and every later check is against it. So two merges in a row no longer leave the instances one commit behind. If the head cannot be read or does not contain the merge, the merge commit itself is used, as before.
2. **Sync after any merge (opt-in, `ORBIT_POLICY_SYNC_ALL_MERGES=on`).** By default only an ORBIT job's merged PR fans out. With this on, the sync branch's head is read every 10 minutes; the first reading after it is switched on only records the head, and a later change fans out once for the new head (source `branch-watch`). **Together with sync-merge this means anything merged into the platform's `main`, by anyone, is merged into the instances and deployed without a further click.** The gates are then the platform's branch protection and each instance's own checks.
3. **Deployment is confirmed (opt-in per instance, `ORBIT_POLICY_INSTANCE_STATUS`).** After a sync PR's merge is verified, ORBIT reads the instance's own `/status` until its `commit` is the sync's merge commit (or a later commit that contains it), for at most 30 minutes. Then the outcome is `sync-deployed` and the version notification says `deployed on every instance`. If it is not seen, the outcome stays `sync-merged` and says what the instance was serving. ORBIT only reads; the instance's CI and deploy timer do the deploying. The status page must be reachable from ORBIT's host (the instance's tailnet address; ORBIT's own is `http://127.0.0.1:<port>/status`).

The sync workflow itself (`.github/workflows/platform-sync.yml`) now builds its branch on `main` as it is when the job runs (`git fetch origin main`, then branch from it), not on the commit the run was triggered for. A run that waited in the queue, or started the second a sync PR was merged, used to branch from a stale `main` and open a PR that conflicted. Runs already queue one at a time (`concurrency: platform-sync`); the last run still decides what the open sync PR carries, which ORBIT reports as "a later sync replaced it" rather than claiming the pinned version.

## Idempotency, restarts, loops, audit

- Records live in `<state>/follow-ups.json` (written atomically like every store), keyed per work job PR (`merge-prep:<job>`, shared by the merge-prep and repair routes) and per upstream merge and instance (`sync:<sha>:<instance>`), plus `version:<sha>`. Event ids are remembered (last 2,000), so a replayed or duplicate event does nothing. Each tick advances each record by one step; a restart resumes from the stored state and never relaunches a job it already launched (a fresh review that finished while ORBIT was down is read from its record). If ORBIT stopped between launching a merge-prep or repair job and recording its id, the job is found in the job store by its `followUp` mark (record key, policy, head, round) and adopted, never launched again; with no such job after 30 minutes the record ends (failed for merge-prep, escalated for repair).
- Out-of-order events: a follow-up review event that is not the one a record waits for, or a review of a head that is no longer current, is ignored and logged.
- Bounded: 5 consecutive GitHub read failures fail a record; pending checks wait at most the configured window; a merge-prep or repair job is waited for 6 hours, a fresh review 4 hours; merge-prep and repair rounds are capped; a merge is attempted once per head.
- Audit trail: every step is an entry (`at`, `key`, `what`, `detail`, and `refs`: source event, job, PR, commit, run, notification id) in the same file, so each outcome links its source event, jobs, GitHub evidence and notification.
- Nothing starts from a notification: notifications are outputs only, and their delivery (web or Discord) does not matter to the policies.

## Safe rollout

1. Deploy this change with all policies off (the default). Confirm the startup line says `follow-up policies: review-merge-prep off; review-repair off; platform-sync off`.
2. Let the normal Platform sync bring this `platform-sync.yml` into orbit and nova, and merge those sync PRs as usual.
3. Install `orbit.github-merge` and `orbit.github-platform-sync` with the permissions above; check the merge token's account is not an admin or bypass actor on the allowlisted repos.
4. Enable `review-merge-prep` with one repo in `ORBIT_POLICY_REPOS`. Watch the first result notifications and `<state>/follow-ups.json`.
5. Enable `review-repair` only after `review-merge-prep` has produced verified results (below: prerequisites and dry-run checklist).
6. Enable `platform-sync` with both targets after that. The first version notification should show the pinned commit and each instance's sync PR.

## review-repair: rollout prerequisites and dry-run / verification checklist (admin ORBIT)

This change enables nothing, provisions no credential, deploys nothing and merges nothing. Before anyone switches review-repair on:

**Prerequisites**

- This change is deployed on the admin host, and the startup line shows `review-repair off`. Nova (standard install) shows `review-merge-prep off; review-repair off; platform-sync off` whatever its env says.
- `review-merge-prep` is on, with a one-repo `ORBIT_POLICY_REPOS`, and has produced at least one verified `merged` and one `blocked` result notification.
- `orbit.github-merge` is installed as described above, and its account is confirmed **not** an admin or bypass actor on the allowlisted repo (repository settings: rulesets bypass list and classic protection "Do not allow bypassing"). The allowlisted base is protected with at least one required check.
- Auto-fix is on or off as intended (`auto-fix:` startup line); with it on, check `docs/auto-fix.md` still describes card-confirmed proposals.
- The job's routine can run a build job (a repair job uses the same routine as the work job).

**Dry run** (`ORBIT_POLICY_REVIEW_REPAIR=dry-run`, restart ORBIT)

1. Startup line: `review-repair dry-run (records what it would do; launches and notifies nothing)`.
2. Let a normal job get a **blocking** ORBIT review (or wait for one). In `<state>/follow-ups.json` find `merge-prep:<job>`: `route: "repair"`, then `state: "done"`, `result.outcome: "dry-run"`.
3. Audit entries for that key: `queued-repair` (refs: the event id, review job, PR, reviewed SHA), then `dry-run:repair` or `dry-run:escalate`. Check the triage matches your own reading of the findings: an actionable defect → `dry-run:repair`; anything security/auth/CI/direction/unclear → `dry-run:escalate` with a sensible decision.
4. Check nothing happened: no new job on the Jobs page, no push to `orbit/<job>`, no notification beyond the review's own, no proposal card created or consumed.
5. Negative checks (optional, on a scratch PR): push a commit to the PR after its review → the record ends `blocked` as stale with no launch; a `no verdict` review → `ineligible`.

**First live run** (`ORBIT_POLICY_REVIEW_REPAIR=on`, `ORBIT_POLICY_MAX_REPAIR_ROUNDS=1`, restart ORBIT)

1. Startup line: `review-repair on (at most 1 repair job(s) per PR)` with no missing-credential note.
2. On the first actionable blocking review: exactly one `review-repair` job appears (origin "Started by ORBIT (follow-up policy)"), its brief lists only that review's findings, and auto-fix shows no card for the PR while it runs.
3. When it finishes: audit `head-changed` (old → new SHA, fast-forward only), a fresh review pinned to the new SHA, and the executor's checks on the **new** SHA. A blocking fresh review must end in one escalation, not a second repair.
4. Exactly one result or escalation notification per PR. A merged result names the final commit; verify it on GitHub (PR merged, merge commit on the base, required checks green on the merged head).
5. Rollback: `ORBIT_POLICY_REVIEW_REPAIR=off` and restart. In-flight repair records stop advancing; a running repair job finishes on its own and is never adopted. Records left `repairing` can be read in `follow-ups.json`; no cleanup is needed.

## Disable and rollback

- Set `ORBIT_POLICY_MERGE_PREP=off`, `ORBIT_POLICY_REVIEW_REPAIR=off` and/or `ORBIT_POLICY_PLATFORM_SYNC=off` and restart ORBIT (review-repair is also off whenever review-merge-prep is). Records in flight stop advancing (nothing more is launched, merged or dispatched); jobs already running finish on their own and are not acted on. Removing a credential stops only what it allows: the records that need it end blocked or failed, with the credential named.
- A merge made by the policy is an ordinary merge commit: revert it with a normal revert PR. A sync PR is never merged by ORBIT; close it to drop it.
- Rolling back this code leaves `<state>/follow-ups.json` unused; job records keep the `followUp` / `kind: merge-prep` / `kind: review-repair` fields, which older code ignores (an older build would treat a `review-repair` job as an ordinary work job, so roll back only with no repair job running).

## What is and is not verified

Verified on GitHub by ORBIT: the PR's state, draft flag, base, head ref and exact head commit; check runs and statuses on that commit; the branch protection summary and branch rules readable without admin rights; approvals on that commit; mergeability; the merge (PR merged, merge commit on the base); that a merge-prep commit descends from the reviewed head; the dispatched run and its conclusion; `PLATFORM_COMMIT` on the instance's `platform-sync` branch and `main`; the sync PR and its checks.

Verified from ORBIT's own records: the review verdict (blocking or not) and the commit the review started at (`reviewedSha`; the brief of a fresh review pins that commit, and the executor requires the PR head to still equal it).

Not verified: that a review's findings are correct or complete (runner prose; triage only narrows what ORBIT does, and the repair job is told to confirm each finding); that the reviewer read exactly that commit (runner-reported; see `docs/pr-inspection.md`); classic-protection review requirements when not readable without admin rights (GitHub enforces them at merge and in `mergeable_state`, and ORBIT stops on anything but `clean`); that an instance deployed anything (merging the sync PR, the Delivery checks and the host's deploy timer are outside this follow-up); runner prose of any kind.
