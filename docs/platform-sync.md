# Platform sync token

Instance repos (orbit, nova, ...) get platform changes through the **Platform sync** workflow (`.github/workflows/platform-sync.yml`): every hour at :23, and on demand, it runs `tools/sync-platform.sh`, tests the result and opens or updates one pull request from the branch `platform-sync`. Merging is a person's decision. A manual or API dispatch may pin the platform commit with the `ref` input (a full 40-character agent-platform commit) and tag the run with `request`; ORBIT's opt-in platform-sync follow-up uses both (`docs/follow-up-policies.md`). Scheduled runs take no inputs and sync to `main`.

## Why it needs its own token

GitHub does not start other workflows for pushes and pull requests made with a workflow's built-in token. So with only the built-in token:

- the sync pull request never gets the **Delivery** `checks` run, and an instance whose merge rule requires `checks` (orbit) cannot merge it until someone closes and reopens it;
- a platform change to a file in `.github/workflows/` cannot be pushed at all (the built-in token has no workflow permission), so that sync fails.

With the repository secret `PLATFORM_SYNC_TOKEN` set, the job pushes and opens the pull request with that token instead: Delivery starts by itself, and workflow changes come through. Without the secret the job still works as before, says so in a warning and in the pull request, and the close-and-reopen step starts the checks.

## Setting it up (once per instance repo)

1. **Create the token.** On GitHub: your avatar → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token.
   - Resource owner: **DragonflyAI-sh**.
   - Repository access: **Only select repositories** → the instance repos (for example `orbit` and `nova`; one token can cover both).
   - Repository permissions: **Contents: Read and write**, **Pull requests: Read and write**, **Workflows: Read and write**. (Metadata: Read is added automatically.) Nothing else.
   - Expiration: your choice; note the date, because the sync falls back to the built-in token when it expires.
   - If the organization requires approval for fine-grained tokens, approve it under the organization's Settings → Personal access tokens → Pending requests.
2. **Store it in each instance repo.** Repo → Settings → Secrets and variables → Actions → **New repository secret**. Name: `PLATFORM_SYNC_TOKEN`; value: the token. Repeat for every instance repo the token covers.
3. **Check it.** Repo → Actions → Platform sync → Run workflow. The step "Say which token is in use" should say `Using PLATFORM_SYNC_TOKEN`, and if there was anything to sync, the pull request shows the Delivery `checks` run starting on its own.

The token never reaches the bots or the server; only this workflow uses it. Commits made by the job keep the `github-actions[bot]` author; the token only decides who pushes and who opens the pull request (it will show as opened by the token's owner).

## When it expires or is revoked

The job does not fail: it falls back to the built-in token and warns. Create a new token and replace the secret's value in each instance repo.
