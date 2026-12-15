# The vault's results layer

Status: implemented and tested in this repository; **not active on any host**. Everything here is off unless the operator sets `ORBIT_RESULTS=on` and the instance has a writable vault clone. No deploy file in this repository sets it.

The vault's `AGENTS.md` (section 8), `System/priority.md` and `System/conventions.md` describe a results layer: 12-week cycles, at most 3 active projects with a measurable outcome each, a weekly review, a small `now.md`, and one store for tasks. This document is how ORBIT operates it.

Code: `src/results.ts` (the routines, pure), `src/results-run.ts` (scheduling, chat tools, the proposal follow-up), `src/results-dry-run.ts` (dry run), `src/task-notes.ts` (task notes), `src/vault/edit.ts` (`resultsReasons`, the write policy), `src/work-sessions.ts` (`closeStale`), `src/recent-context.ts` (`dailyVaultRecentContext`). Tests: `test/results.test.ts`, `test/results-run.test.ts`, `test/results-status.test.ts`.

## What ORBIT writes directly, and what it only proposes

`classify()` judges every edit from the note before and after it, so the rule holds for a front matter field, a replaced passage and a whole-note save alike.

| Change | Result |
| --- | --- |
| `Reviews/<YYYY-Www>.md` with `type: review` | Direct. Any other name under `Reviews/` is refused. |
| `Cycles/<YYYY-MM-DD>.md`: a Scoreboard row, a Changes line, a new note with `status: draft` | Direct. |
| A cycle's `status` (activating, closing), its `Outcomes` section, a new cycle that is not a draft | **Proposal.** |
| A project's `current`, `Resume here`, `Log`, `Decisions`, `queue`, and any status change that does not involve `active` | Direct. |
| A project entering or leaving `status: active` (start, park, stop; creating or archiving an active project) | **Proposal.** |
| A project's `measure`, `goal`, `target`, `stop_by`, or the text of its `Stop rule` section | **Proposal.** |

A note under `Projects/` counts as a project unless its `type` says otherwise both before and after the edit, so removing `type` is not a way around the rule.

## The weekly review

Due from Monday 07:00 (the persona's zone; `ORBIT_RESULTS_WEEKLY_AT=HH:MM` moves it) until `Reviews/<this week>.md` exists, so a Monday on which ORBIT was down is caught up on the next tick. Also on request: the chat tool `vault_weekly_review`. Run in week W it scores week W-1 and plans week W, in **one commit**:

* `Reviews/<W>.md` from the vault's template, every section filled from the notes.
* `current` on an active project, **only from evidence**: the newest dated line that states it, `- 2026-12-17 current: 1 (first paying customer)`, in the project's `Log` or in the `Notes` of one of its task notes. No such line: the value is carried and Rai is asked.
* The execution score: last week's commitments (from `now.md` while it still describes last week, otherwise the last review's "Next week" list), done ÷ made. A commitment is done only when it links a task note whose `status` is `done`. One that links no task note is counted as not done and marked "Rai to confirm".
* One row in the active cycle's Scoreboard.
* `now.md` rewritten in place: this week, the scoreboard, today, at most 7 questions (questions that do not fit are listed in the review), not now. Under 8 KB.

What it does not do: it never sets `capacity_hours` to a number Rai did not give (last week's is carried and marked `(carried)`), never fills hours spent (nothing records them), and never changes a status, goal, target or stop rule. Those come back as **decisions**: Rai gets one notification listing them, and they are written into the review and `now.md` → Questions for Rai.

**Proposal cards.** A card lives in a conversation and expires after 30 minutes, so the Monday routine does not create cards that nobody is there to see. When Rai answers in chat, `vault_propose_portfolio_change {project, change: start|park, reason}` puts up the card for that one status change. On confirmation ORBIT appends the dated line to the project's `Decisions` and to the active cycle's `Changes`. Any other protected change (a goal, a target, a stop rule, activating a cycle) goes through the ordinary vault write tools, which now return a card for it.

With no active cycle, or with more than 3 projects marked active, the review is still written. It scores nothing it cannot score, says so, and asks.

## The daily plan

Due each day from 06:30 (`ORBIT_RESULTS_DAILY_AT`), and on request (`vault_daily_plan`). It applies the daily plan algorithm in `System/priority.md` to the open task notes and this week's commitments:

* at most 3 musts: this week's commitments first, then overdue and due-today P1/P2 tasks;
* at most 5 shoulds: other overdue and due-today tasks, one next action for each outcome in play, tasks scheduled today;
* waiting items whose `follow_up` has come, as "Chase …";
* the day's hours are `capacity_hours` × 80% ÷ 5, or 4 when no capacity is set for this week. Shoulds that do not fit are left out and stay `next`; an overdue item is never left out to make the day fit.

It rewrites only `## Today` (and `updated`) in `now.md`, and fills the `Plan` section of `Journal/<today>.md` when that note exists and its plan is empty. It never creates a journal note. Nothing to change means no commit.

## Place the work

Every owner turn (not a task's own session) carries a block read from the vault just then: the active cycle, the outcomes in play, the areas kept up, this week's commitments, commitments to people, and deadlines in the next 7 days, with the rule from `AGENTS.md` section 8: say which of these the request serves, or capture it, say it is outside the cycle, and do it only if Rai says to. Whether a request fits is the model's judgment; the tests cover the block, not the judgment.

"In play" means the active cycle's outcomes. With no active cycle it means the active projects, but only while there are at most 3.

## Tasks: one store

Before: a supervised task reached the vault only when Rai had linked an existing note to it by hand **and** someone then called the sync (`retry: "manual"`; no note was ever created). That is why a task's `vault.sync.state` stays `never` with 0 attempts.

Now every supervised task has a task note in the vault's own schema:

* A task with no linked note gets `Tasks/<kebab-title>.md` (`type: task`, `origin: orbit`, `orbit_task: <id>`, goal and acceptance criteria under `## Context`) and is linked to it.
* The note's `status` follows the task: active → `next`, or `waiting` while a request to Rai is open; paused → `someday`; done → `done`; cancelled → `dropped`, with `completed` set. ORBIT changes front matter only in notes it created. A note Rai linked by hand only ever gets the appended status line.
* The dated status line of `src/task-vault.ts` is appended automatically whenever the task's facts change.
* A failed write is retried after 5 minutes, 30 minutes, 2 hours, then daily.

`tasks.json` keeps what is only ORBIT's: turns, requests, evidence records, sync bookkeeping.

**Existing tasks are not swept in.** Notes are created automatically only for tasks created after the switch was first turned on. For older ones, `task_notes_backfill` lists the notes it would create; `apply: true` creates them, 20 per call, when Rai asks.

Not done here: reading the note back. If Rai marks a task note `done` in Obsidian, the ORBIT task does not end; ORBIT writes `status` again at the task's next change. That direction needs its own design.

## Work sessions

A work session used to stay `open` for ever. It is now closed (`lifecycle: "closed"`, with `closedAt` and `closedWhy`) by the daily run when every launch is settled, every run's job has ended (done, failed or blocked) and nothing happened for 7 days. A run whose job has left the job store counts as over only after 30 days. A closed work session takes no new launch; its record and links are kept. The sessions list shows it as archived.

## The rolling recent-work note

`Memory/recent-context.md` was committed to the vault on every rewrite (at most every 10 minutes). With the results layer on, every rewrite is saved in ORBIT's state directory, and only the first rewrite of each day is also written to the vault file. Other machines see a note up to a day old; this ORBIT always reads its own latest. The vault write still carries the caller of the request that caused it; there is no scheduled, ownerless write.

## Dry run

```bash
node src/results-dry-run.ts --vault ~/orbit-vault --date 2026-12-14 --keep
```

Reads a local vault checkout, copies it (without `.git`) to a temporary directory, runs the weekly review and the daily plan on the copy through the same policy as the live pipeline, and runs the vault's `scripts/check.sh` before and after. Nothing is committed, pushed or written back. It exits 0 only when every routine edit was a direct write, every decision's edit came out as a proposal, and `check.sh` passed with no more warnings than before. `--keep` leaves the copy so the review note and `now.md` can be read.

## Status

The `results` port in `/status` (also what the assistant's limits and the watch read) follows the schedule, not the 5-minute freshness rule other ports get (`SCHEDULED_PORTS` in `src/server.ts`; `resultsHealth` in `src/results-run.ts`). For each routine it works out the latest result that should exist by now, by the same rules the tick uses on the zone's wall clock: today's plan once `dailyAt` has passed (otherwise yesterday's), and this week's review from Monday at `weeklyAt` (otherwise last week's). The port is `degraded` when such a result is still not recorded `RESULTS_GRACE_MS` (30 minutes) after it fell due, when a routine's last attempt left an error, when the state cannot be read, or when nothing has been recorded yet; otherwise it is `live`, however long ago the last run was. `verifiedAt` stays the time of the last run, and the detail names any overdue result, the next daily plan's due time, and the last run.

## Activation (later; nothing below has been done)

1. Run the dry run against a current checkout and read the two notes.
2. Record the vault's `AGENTS.md` hash as the policy baseline if it is still unrecorded (`docs/vault-writes.md`, "Drift check"): the rules here were written against the `AGENTS.md` of 2026-12-12.
3. Set `ORBIT_RESULTS=on` in the instance's environment through the usual config proposal and restart.
4. Check `/status`: a `results` port with the two times, and "orbit results layer: on" in the start log.
5. Ask for `task_notes_backfill` (list only), and apply it if the list is right.
6. Roll back by unsetting `ORBIT_RESULTS` and restarting. Notes already written stay; closed work sessions stay closed; the rolling note goes back to the vault file on its next rewrite.

## Known limits

* Hours spent are not recorded, so the review leaves them empty and "Hours last week" says "not recorded".
* The calendar is not consulted: a day's hours come from `capacity_hours` alone.
* The "resume point current?" column is a check of length and of the note's `updated` date, not of content.
* A proposal card and the Decisions/Changes lines that follow it are held in memory; a restart between the card and the confirmation drops both, and the card says so.
