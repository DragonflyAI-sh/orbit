# Build routing

Code: `src/build-routing.ts`, wired in `src/server.ts` (`prepare`) and `src/main.ts`. Tests: `test/build-routing.test.ts`.

## The problem

ORBIT and Nova are instances of the platform. An instance repo holds only its own files (`INSTANCE_FILES`, at least `persona/`); everything else there must be exactly the platform's, and the instance's CI refuses anything else (`tools/check-platform.sh`, the "Platform drift check"). A build job that edits platform code through an instance's routine therefore ends in a pull request that can never merge.

That happened on 2026-12-04: a small change to the Home page was launched on the `orbit` routine. Its PR in `DragonflyAI-sh/orbit` changed four platform files, the drift check failed, the review still said "no blocking issues", and nothing told Rai why the chain stopped.

## What ORBIT does about it

None of this launches, merges or confirms anything.

1. **Says which routine changes what.** The platform repo and the instance repos come from the sync policy's settings (`ORBIT_POLICY_SYNC_SOURCE`, `ORBIT_POLICY_SYNC_TARGETS`), and each build routine's repo from `ORBIT_ROUTINE_REPOS`. `job_launch`'s description and `routines_list` then name, per routine, the repository and what belongs there: `platform` (all application code, tests, docs, tools), `instance` (that instance's own files only) or `project` (any other repository). With no instance routine configured, nothing is added.
2. **Refuses the obvious mistake at launch.** A `job_launch` on an instance routine whose brief names a platform path (`src/…`, `test/…`, `tools/…`, `deploy/…`, `docs/…`, `.github/…`, `package.json`, `tsconfig.json`, `README.md`) is refused before any proposal exists, with the routine to use instead. A brief that names no path is not caught here; the next step catches the result.
3. **Checks a job PR in an instance repo.** When ORBIT opens it, it reads the PR's changed files and the repo's `INSTANCE_FILES` (same rule as the drift check). If any changed file is not the instance's own, Rai gets one urgent notification with the files and where the change belongs, and **no review job is started**. If the files cannot be read (no `orbit.github-orbit-prs` credential, a GitHub error, no `INSTANCE_FILES`), the review goes ahead as before.
4. **Reports a clean verdict on a red commit.** When a review ends "no blocking issues", ORBIT reads the checks of the reviewed commit. If any failed, Rai is told once that the PR cannot merge as it is. Pending checks say nothing yet (the merge executor waits for them).
5. **Tells the reviewer to read CI.** The review brief has a fourth step: read the checks of the reviewed commit; a failed check is a blocking finding; a failure is "also on main" only if the reviewer ran the same check on `main`.

## Limits

- The launch refusal is a pattern on the brief's text. It is a convenience; step 3 is the check that reads what actually changed.
- Step 3 runs when the PR is opened. A later push to the same PR is not re-checked (the instance's own CI still refuses it).
- Step 4 reads checks once, when the review completes. A check that fails afterwards is caught by the merge executor (it blocks the merge), not by this notice.
- Whether the review runner can read a PR's checks depends on its environment; the brief asks it to say so when it cannot.
