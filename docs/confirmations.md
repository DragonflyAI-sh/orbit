# Confirmations

Code: `src/confirm-policy.ts` (the policy), `src/auto-run.ts` (the tool wrapper), `src/server.ts` (`runLaunch`, `settleAuto`, `decideProposal`, `POST /agui`), `src/a2ui.ts` (card surfaces), `src/agui.ts` (AG-UI events), `src/web/a2ui.js` (the page's renderer), `src/thread-service.ts` (`adopt`, `claim`). Tests: `test/confirmations.test.ts`.

## What changed

Every action with an effect outside the conversation used to end at a card with Confirm and Cancel. Most of those clicks told the owner nothing new: he had just asked for the thing, in his own conversation. The confirmation policy keeps the click where a mistake is costly or cannot be taken back, and drops it elsewhere.

| Action | Before | Now |
|---|---|---|
| Start a job (`job_launch`, `research_launch`) | card | runs straight away, within the launch limit |
| Steer a job (`job_steer`) | card | runs straight away |
| Protected vault edit, research report save (`vault_edit`) | card | runs straight away |
| Gmail labels add, remove, create (`email_labels`) | card | runs straight away |
| Mark email as read (`email_mark_read`) | card | runs straight away |
| Send an email (`email_send`) | card | card, always |
| Restart, deploy, rollback, vault refresh, config change (`ops_admin`) | card | card, always |
| OS updates, reboot, Funnel (`ops_sys`) | card | card, always |
| Workspace write, patch, command and activation (`workspace_op`) | card | card, always |

"Always" is a floor in code (`ALWAYS_ASK`): configuration cannot make those kinds automatic.

A launch still asks when:

- the brief closely matches a job from the last 24 hours (the duplicate warning),
- ORBIT proposed it itself (an auto-fix launch; those do not come from a tool call in the owner's turn),
- the launch limit is reached.

## What did not change

An automatic run is the same code path as a click, minus the click. `settleAuto` applies every gate the confirm route applies:

- the turn is the owner's (tools are only offered to the owner, and the wrapper is only installed for him);
- the `proposals` port, the kind's own port, and the admin install for job kinds (`src/policy.ts`);
- the proposal is bound to the conversation it was made in, and its card is stored there first;
- single use: the proposal store's `take()` and the card's open → confirmed compare-and-set;
- the service's own re-validation (vault pipeline, Gmail account and mailbox checks, digest of the held action);
- the work-session link, the job record, the audit line (`auto-confirm:<action>`).

The card records who decided: `decidedBy: "auto"` and `autoWhy`, the plain reason shown to the owner. A card the owner clicked has neither.

The tools are not edited (`src/chat-tools.ts` is pinned). `withAutoRun` wraps them, as `withDuplicateWarning` does. The model's tool result then says what happened:

- `status: "done"` or `"failed"`, `confirmation.needed: false`, and the real `outcome`: it already ran;
- `status: "pending-confirmation"`, `confirmation.needed: true`, `confirmation.why`: a card is waiting.

## Clicks on typed email results

"Mark as read" on a typed email result (docs/email-results.md) makes the same `email_mark_read` proposal and goes through the same
policy and the same `settleAuto` path, bound to the conversation and the post that showed the result. When the policy asks, the card
waits on that post.

## Launch limit

At most `ORBIT_AUTO_LAUNCHES_PER_DAY` automatic launches in any 24 hours (default 12, 0 to 200). The next launch gets a card that says so. The count is kept in `<state>/auto-confirm.json`; without a state directory it is in memory and a restart clears it.

This is the usage cap from the bounded-iteration decision (approve work once, within a budget). It is per install, not per task.

## Configuration

Trusted server-side configuration only, read at startup:

| Variable | Meaning |
|---|---|
| `ORBIT_AUTO_CONFIRM` | unset: the default kinds. `off`: every proposal asks, as before. A comma-separated list of kinds: only those. Naming an always-ask kind is reported on `/status` and ignored. |
| `ORBIT_AUTO_LAUNCHES_PER_DAY` | the launch limit. |

`buildServer` takes the policy as `confirmations`. Without it every proposal asks; the existing tests run that way.

## Supervised tasks

A task still asks its supervisor with `task_request`. For a job request the Assistant calls `job_launch` and links the launch with `task_respond link_proposal`, as before. The launch now runs under the policy instead of waiting for a card, and a launch the policy already started can still be linked: the routine and brief binding checks are the same, and a proposal still answers one request only. The request's status goes straight to `confirmed` and then `running`.

A supervised (background) task turn is still offered read-only tools only, so nothing runs automatically from a task's own turn.

## Cards (A2UI)

Each card is described as one A2UI v1.0 `createSurface` message over the basic catalog (`src/a2ui.ts`) and sent with the thread view as `card.a2ui`. The description is built from the stored, masked card, never from model text.

- Open card: title, one-line summary, warnings, the details, the question, and two buttons in plain words ("Send email" / "Don't send").
- **Job cards use the page's words** (`jobWordsOf`, which mirrors the page's `jobCardCopy`; `test/threads-page.test.ts` checks the two agree for every kind of job card): the question is the title ("Start this build?", "Start this research?", "Start this fix?", "Send this update?"), one sentence says what will happen ("Run a build in orbit: <the brief's first sentence>"), and the buttons are "Start build" (or "Start research", "Start fix", "Send update") and "Cancel". The whole brief or message is in the details. Once answered, the title is the card's name ("Build in orbit"). So a job card reads the same on the page, in a channel and in an app. The confirm button's action is the event `proposal_confirm` with `{proposalId, digest}`; cancel is `proposal_cancel`. Under the buttons: when it expires, and the first 16 characters of the digest ("Reference abab…"), as the page's own cards show it.
- An email card also says what a confirmation does, in the words the page's own card uses: "It will be SENT from <address> to everyone listed below when you confirm. Check every line. Nothing has been sent yet."
- Settled card: no buttons, and a status line ("Job started. Done for you, no click needed: you asked for this job in this conversation. Now: running.").

- Every other waiting card that changes something says that nothing has happened yet, in the closing words of the page's own cards: "Nothing has been written yet." (vault), "Nothing has been changed yet." or "…and no label has been created yet." (Gmail labels), "Nothing has been marked yet. Sender names and subjects below are other people's text." (mark as read), "Nothing has been done yet." (server, host, workspace).
- Done words claim only what a confirmation establishes: a workspace command is "accepted to run (its result is not verified by this card)", a server or host change is "sent (not verified by this card)", a label change "carried out; Gmail's read-back says what changed".

**A card is never cut** (December 2026). Every warning, every detail row and every value is on the surface whole, and so is the card's own summary sentence; only a job's brief and a steer's note are shortened in the one-line summary, because they are whole in the details. The owner confirms what the card shows, so the card never shows less than what will run. Before this, a detail value was cut at 2,000 characters, the rows at 24 and the warnings at 8: an email of up to 50,000 characters would have been confirmed from its first 2,000. A channel with less room than the page offers no buttons for a card it cannot show whole (`src/channel-cards.ts`, unchanged).

**A settled card says only what is recorded.** A card is claimed before its action runs and its result is written afterwards, so:

| The card's record | The status line |
|---|---|
| a result is recorded and it is not a failure | "<Done words>. You confirmed this." (or "Done for you, no click needed: <why>."), then the live record |
| nothing recorded yet | "You confirmed this. No result is recorded yet: it is still in progress, or its outcome is unknown. Do not assume it happened." |
| an error, or an HTTP status of 400 or more | "You confirmed this, but it did not complete: <the whole reason> Do not assume it happened." |

For an email the done words are "Gmail accepted the email for delivery (that is not proof of delivery)", never "sent". Before this, any confirmed card read "<Done>. … There was a problem: …", which claimed the action and its failure at once.

A surface carries no authority. `proposalActionOf` accepts only those two events for that card's own surface; the page turns them into the same owner-checked `POST /chat/proposals/:id/confirm` and `/cancel`.

## AG-UI

Code: `src/agui.ts` (parsing and events, pure), the `POST /agui` route in `src/server.ts`. AG-UI spec 1.0, written by hand.

One run is one `POST /agui` with a RunAgentInput body; the answer is `text/event-stream`, one event object per `data:` line.

| RunAgentInput | What ORBIT does |
|---|---|
| `threadId` | the session (chat thread) id. Task sessions are refused: write to those from the page. |
| `runId` | echoed in `RUN_STARTED` and `RUN_FINISHED`. |
| `messages` | ORBIT keeps the conversation itself. Only the last message is read, and only when it is the user's and the run answers no interrupt: it starts a turn, the same turn `POST /threads/:id/messages` runs. |
| `resume` | answers to interrupts: `{interruptId, status: "resolved" \| "cancelled", payload: {digest}}`. `resolved` is Confirm, `cancelled` is Cancel. |
| `forwardedProps.a2uiAction.userAction` | a button pressed on a card's A2UI surface; checked by `proposalActionOf` and treated as one more answer. |

Events of a run, in order: `RUN_STARTED`; for each answer a `CUSTOM` event `orbit.proposal_result` (the confirm route's status and body) and the card's new surface; for a turn, each tool call (`TOOL_CALL_START`, `_ARGS`, `_END`, `_RESULT` with the call's summary), each card as `ACTIVITY_SNAPSHOT` with `activityType: "a2ui-surface"` and the A2UI message under `content.a2ui_operations`, then the reply (`TEXT_MESSAGE_START`, `_CONTENT`, `_END`); `RUN_FINISHED`.

`RUN_FINISHED.outcome` is `{type: "interrupt", interrupts: [...]}` while any card of the session still waits for the owner, otherwise `{type: "success"}`. An interrupt's `id` is the proposal id, its `reason` is `confirmation`, and `metadata` names the card's kind, surface and digest.

Same rules as the page:

- owner only (`threads.messages`), checked before the stream starts; a refusal is an ordinary HTTP error;
- an answer is carried out by `decideProposal`, the function behind `POST /chat/proposals/:id/confirm` and `/cancel`: digest, single use, admin port for admin kinds, records;
- an answer for a card of another session is refused (409) and nothing runs.

Limits of this version: the reply is sent when the turn has finished, not token by token (`svc.turn` does not stream); a `resume` does not have to cover every open interrupt (cards are independent and expire on their own); photos are not accepted; the Assistant and task sessions are not served.

## The page

`src/web/a2ui.js` draws a card from `card.a2ui` (Card, Column, Row, List, Text, Divider, Button; literal values only; text written with `textContent`).

**This is the default** (December 2026): a card on the page is drawn from the same description a channel and an app draw, so it reads the same everywhere. Opening the page once with `?cards=classic` goes back to the page's own card code in that browser (`?cards=a2ui` returns to the default; kept in `localStorage["orbit.cards"]`). The page's own code also draws a card that has no description, and every card if `a2ui.js` did not load.

- **Where:** cards in Sessions, in the Assistant and on Home, waiting and settled. The "Waiting for your click" list on the Jobs page is still the page's own card: that list carries no description.
- **A waiting card shows what it asks about.** Its details are shown. A job card is the exception: its question and sentence already say what will happen, so its details (the whole brief or message) start folded away, as on the page's own job cards. The description marks that list `collapsed: true`, a hint outside the basic catalog that another renderer ignores.
- **One main action.** The confirm button is the primary; the other is the quiet secondary.
- **After a press** the answer replaces the buttons and takes the focus, in the same words as the page's own card (`proposalResultText` in `src/web/index.html`, shared by both: what was accepted, what is not verified yet, or why it was refused). A card still waiting on the server is drawn again, with its buttons, when its record changes.
- **A settled card** folds its details away and also carries the page's record lines (`cardStateNodes`: ids, what Gmail read back, the live record).
- **Style hooks.** The renderer gives the parts the stylesheet already knows their class by component id: `summary` → `psum`, `note` → `pnote`, `status` → `pstatus`, `ask` → `pask`, warnings → `dup`.

Checked in a browser by `test/a2ui-cards-browser.test.ts` (an email card end to end, the default and the way back) and by the page's existing card tests, whose shared fixture (`test/helpers/shell-fixture.ts`) now serves cards with their description as the real server does. Screenshots: `docs/ui-refresh/a2ui-cards/`.

## Discord

A waiting card is posted in the instance's Discord channel with its two buttons, built from the same A2UI description, and a press is carried out by `decideProposal` like a click on the page. Server, host and workspace operations get no buttons there, and neither does a card that cannot be shown whole. Details: docs/discord.md, "Confirmations".

## Not built yet

- The page still polls; it does not use `POST /agui` itself. Another AG-UI client can.
- The Jobs page's "Waiting for your click" list is drawn by the page's own card code (it has no description to draw from).
- The page's own cards say a little more than the description in two places: the per-kind opening line ("Proposed server action: <summary>") is the description's title and summary, not the same sentence; and a job card's extra detail rows (Kind, Routine, Expires, Reference) are not in the description, which shows the expiry and the digest's start under the buttons.
- Several browser fixtures of their own (`test/home-page.test.ts`, `test/assistant-page.test.ts`, `test/chat-browser.test.ts`) serve cards without a description, so they exercise the page's own card code, which stays as the fallback.
- Token-by-token streaming of replies.
- Task clarification and blocker requests as answerable A2UI prompts.
- Making restart, deploy, vault refresh or workspace writes automatic. They are in `ALWAYS_ASK` until Rai decides.
