# Email results and per-post Details (v1)

> **December 2026:** the page no longer has its own renderer for these results (`src/web/email.js` and `src/web/calendar.js` were removed). It draws each result from the A2UI surface the server builds from the typed result described here (`src/result-surfaces.ts`, docs/a2ui.md). Where this document describes the page's own markup, buttons or scripts, read it as history; the typed results, the action routes and their rules are unchanged.

Status: **built (v1)**. Code: `src/email-results.ts` (typed results, Gmail links, pinning), `src/post-details.ts` (who gets
diagnostics, task provenance, privileged cards), `src/server.ts` (`/email/show`, `/email/draft`, `/email/mark-read`, view options), `src/thread-service.ts` (`view`),
`src/web/email.js` (the page's result cards), `src/web/index.html` (`rawMessageParts`). Tests: `test/email-results.test.ts`, `test/task-cards.test.ts`.

## 1. Details: diagnostics stay out of the normal post flow

A post's **diagnostics** are its tool calls (names, arguments, summaries, states), the vault notes its reply read, the round-limit
flag, the Assistant's context report and, in a task's session, the prompt ORBIT's task supervisor (or the wake) wrote to start a
turn ("task execution").

- **Who gets them: the admin role.** An authenticated owner (the server's identity check, `isOwnerOf`) of the admin install
  (`persona.json` `"role": "admin"`, docs/instance-roles.md). There is no other role in the platform; a standard install (Nova) is
  "not admin" for everyone, its owner included. `diagnosticsAllowed` fails closed.
- **Enforced on the server.** For anyone else the fields are removed before anything is sent, not hidden by style:
  thread and task-session views (`GET /threads/:id`, the message routes' answers), the Assistant's chunks (`/assistant`,
  `/assistant/history`, including the context report), the legacy `/chat` answer, and AG-UI runs (`POST /agui`: no `TOOL_CALL_*`
  events, because they are built from the redacted view). A task-execution post keeps its place, author and time with no text
  (`redacted: "task-execution"`). Every view says which it is (`diagnostics: true|false`).
- **On the page, for the admin role:** diagnostics are only inside the post's **Details** disclosure, which is closed when it is
  drawn (a native `<details>`, so it is keyboard and screen-reader operable). A task-execution post shows one line, "ORBIT started
  a task turn here.", and its instructions are inside Details.
- **Never behind Details:** the reply's text, photos, warnings and errors, typed email results, and the cards of every post that is
  not a task post. Such a card keeps its A2UI surface (`card.a2ui`), so the shared A2UI renderer, the app and channel mirrors draw
  it as before. Cards never carried tool calls, so channel mirrors (Discord) had nothing to leak and are unchanged.

### Task cards (task and task-run transcripts)

- **Which posts.** Explicit provenance only, set by the server on every message view as `task`: `"session"` for every post of a
  thread created as a supervised task's session (`Thread.taskSession`), `"wake"` for the posts of an Assistant turn ORBIT's
  supervisor wake started (its user message is authored `orbit-wake`; a chunk is one turn). Never a title (`Task: …`) or text. A
  task session made before `taskSession` existed is therefore not treated as one.
- **Where their cards go.** Every card attached to a task post (launch, steer, operation, vault, email decision; waiting or
  settled, with its live status) is inside that post's Details disclosure, closed when drawn: on the first draw, while the reply is
  still being written (a card added mid-turn), after a reload, and through card updates (the footer is reconciled in place, so an
  open one stays open and a closed one stays closed). Both card paths (A2UI and classic) are drawn inside it. The post's typed
  email results stay in the normal flow.
- **Action needed.** When a task post's card waits for a decision, the normal flow shows one compact cue ("A task decision is
  waiting for you.", with a "Review in Details" button). It carries no card content. The button opens the post's Details and moves
  keyboard focus to the first waiting card, where the owner confirms or cancels exactly as before.
- **Privileged execution cards are admin-only.** The proposal kinds of the admin ports (`src/policy.ts` `adminPortOfProposal`:
  `job_launch`, `job_steer`, `ops_admin`, `ops_sys`, `workspace_op`) are removed on the server, with every reference to them
  (`message.cards`), from every view served without diagnostics (thread and task-session views, the Assistant's chunks, AG-UI
  activities and interrupts, which are built from the view) and from the legacy `/chat` answer's `proposals` for a non-admin
  caller. Owner-facing decisions (`vault_edit`, `email_labels`, `email_mark_read`, `email_send`) stay, so the owner of a standard
  install can still open Details and act on them (a settled Gmail label change does not stay: see below); Details then holds only the cards, because the diagnostics were never sent. A
  standard install cannot confirm the privileged kinds anyway (docs/instance-roles.md).

### Settled label changes (every post)

A Gmail label-change card (`email_labels`, shown as "Add Gmail labels" or "Remove Gmail labels") that is no longer waiting
(confirmed by a click, run automatically by the confirmation policy, cancelled, expired or refused) is execution detail in every
post, not only a task's: an Assistant reply, a chat session reply or a task post. The rule is decided on the server
(`src/post-details.ts` `settledDetailCard`, `placeSettledCards`) with the same authority as diagnostics:

- **Admin role**: the card stays in the view with `details: true`, and the page draws it only inside that post's Details
  disclosure, closed when drawn, on streaming, polls and reloads, in both renderers (A2UI and classic). It is never drawn inline.
- **Everyone else**: the card and every reference to it (`cards` of the view, each message's `cards` ids) are removed from thread
  views and Assistant chunks, so no response or event carries one.
- **AG-UI and chat channels** have no admin-only disclosure, so they never carry a settled one, whatever the role: AG-UI sends
  no activity for it, and a channel message that showed the waiting card is reduced to one neutral line ("Gmail label change")
  plus the outcome.

What stays in view for everyone: the reply's text (its summary of what changed) and the typed email results with their actions.
A label card that still waits for the owner (`state: "open"`, for example with `ORBIT_AUTO_CONFIRM=off`) is untouched: inline,
with its digest, Confirm and Cancel and every server-side gate. When the owner answers it, the page replaces it with the answer
line only, and the next refresh moves the card into Details (admin) or removes it. A card the confirmation policy runs
automatically is stored and claimed in the same synchronous step (`settleAuto`: `adopt`, then `claim`), so no view ever carries it
as waiting. No policy, gate or other card kind changes.

### Labels added (every reply, everyone who sees it)

After Gmail labels were added to messages (by a click or automatically), the reply shows a short summary in its normal flow,
outside Details, for everyone who sees the reply: "Added the label "Newsletters" to 3 emails." (or "Added 2 labels …"), then one
line per distinct label with its **Open in Gmail** link, for example "Newsletters — Open in Gmail". It is built at view time
(`src/email-results.ts` `labelsAddedOf`, as the message view's `labelsAdded`) from the reply's confirmed label cards' recorded
outcome only, never from the reply's text:

- **Which labels.** Only labels Gmail shows on at least one of the messages after the change (read back as changed, or already
  there), by the exact name Gmail lists (`src/email-labels.ts` confirm, `applied`). The assistant's automatic marker ("ORBIT" or
  "Nova") is not listed unless it was asked for as a label. Removals show no summary.
- **Which link.** `gmailLabelLink`: Gmail's own origin, `authuser` set to the connected address, and Gmail's label view for that
  exact name (`#label/<name>`, a nested label's "/" encoded, a space written "+", as Gmail writes it). A label is linked only when
  the account it was added in (its opaque key, recorded with the outcome) is the one connected now; otherwise its name is shown
  without a link. Nothing is guessed. This route is Gmail's own sidebar link for a label; it was not checked against a live mailbox
  here (no live mailbox access).
- **Mark as Read.** Each linked label also has a **Mark as Read** link next to **Open in Gmail** (`gmailMarkReadLink`):
  Gmail's search for exactly that label, `https://mail.google.com/mail/u/0/#search/label%3A<name>` with the name URL-encoded
  (for example `ORBIT/Newsletters` gives `label%3AORBIT%2FNewsletters`; a name with a space is quoted, `label:"Big Clients"`).
  It is display only: it opens Gmail so the owner can review those emails and mark them read there. Nothing is marked read from
  the page, no Gmail call is made, and it is shown under the same condition as the label's Open in Gmail link (same account).
- **What didn't happen.** A short note in everyday words: emails that couldn't be labelled ("2 emails couldn't be labelled. Check
  them in Gmail, or ask me to try again."), a new label that couldn't be made, or no label added at all. Technical detail (counts,
  Gmail's answers) stays in the admin's Details.

### Large results (16 or more emails): grouped by label

One email result, or one reply's "Labels added" summary, that covers **16 or more distinct messages** (`EMAIL_GROUP_AT`,
`src/email-results.ts`) is shown as label groups only. 15 or fewer keep the individual presentation unchanged.

- **What is shown.** One row per Gmail label the owner has: its name, how many of the result's emails carry it, and its
  **Open in Gmail** label link (`gmailLabelLink`, only in the account the result was read from). There are no per-message rows,
  senders or subjects: the view's `items` is empty and `grouped` holds `{ messages, groups, untagged?, unknown? }`. Show and Draft
  reply need a row, so they are off; the result's own Gmail search link and "Mark N unread as read" (pinned to the same ids as
  before, through the same confirmation) stay. The server's action checks always use the full result.
- **Counting.** The threshold is on distinct message ids, never on summed group counts. Within a group each message counts once; a
  message with two labels counts under each. "Labels added" counts the messages its cards covered, deduplicated across batches
  (each confirmed add now records the ids Gmail showed the labels on, `outcome.messageIds`; a card stored before that adds its own
  count).
- **Where the labels come from.** Only what the reply read or confirmed: an `email_labels` read (each message's current labels,
  the owner's own) and confirmed label adds. Nothing is guessed. A message whose labels were read and carry none of the owner's
  labels is **Untagged**; a message whose labels were not read is counted in a plain "Labels not checked" note, never as untagged.
  The assistant marker (`ORBIT` / `Nova`) and anything shaped like a system label are never a group.
- **The reply that goes with it.** `email_list` (and `email_labels`) output for 16 or more messages carries a `presentation` note
  telling the model the page groups them, so its reply summarizes instead of listing every email. A single `email_read` (detail the
  owner asked for) is never grouped. Gmail reads and writes, labeling and read/unread state are unchanged.

## 2. Typed email results

A reply's successful `email_list` call becomes a **group** and its `email_read` call a **single message** result
(`message.email[]` in the view). They are built at view time from the stored, masked tool output, never from the assistant's prose.
Each result has: `kind`, `key` (the call id), `provider: "gmail-imap"`, `account` (an opaque key of the account it was read from,
`accountKeyOf`: a short hash of the address, not a Gmail id), the items (`id`, `from`, `subject`, `when`, `unread`, `gmail`), for a
group the query, the total and `unreadIds`, and the `capabilities` the provider offers now.

Senders, subjects and text are other people's writing: the page writes them with `textContent`, nothing in them is loaded, run or
treated as an instruction.

### Actions (owner only; `integrations` port)

Every action names its result (`conversation` = `"thread:<id>"` or `"assistant"`, `message`, `result`, `account`). The server finds
the result again in the **stored** conversation and pins the ids to it (`pinAction`); it never trusts the request's description of
the result, and never re-runs the search.

| Action | Route | What it does | Never |
|---|---|---|---|
| **Show** | `POST /email/show {…, id}` | reads one message the result showed (`EXAMINE` + `BODY.PEEK`), returns headers, plain text and attachment names | marks read, loads images or remote content |
| **Draft reply** | `POST /email/draft {…, id, body}` | the existing draft path (`email.draft`): a reply threaded under that message (`In-Reply-To`, `References`), saved in Gmail Drafts | sends |
| **Mark as read** (one) | `POST /email/mark-read {…, ids: [id], scope: "one"}` | the existing `email_mark_read` proposal for that message, then the existing confirmation policy | marks anything else |
| **Mark shown unread as read** (group) | `POST /email/mark-read {…, ids: unreadIds, scope: "unread"}` | the same, for exactly the ids the result showed as unread (all of them, no subset, no additions), at most 25 | widens to the mailbox or a new search |
| **Open in Gmail** | a link | Gmail's search for that exact message's Message-ID in that account (below), or a direct route only once one is validated | claims in its supporting text to open the message directly when it is a search |

Mark as read follows docs/email-mark-read.md and docs/confirmations.md unchanged: the proposal re-reads the messages read-only and
refuses anything stale; with the default policy it runs straight away through the same `settleAuto` path a tool call uses (card
recorded with `decidedBy: "auto"`); with `ORBIT_AUTO_CONFIRM=off` (or no policy) a card waits on the post that showed the result
and the owner confirms it on the page. Partial, already-read, unknown and refused outcomes are reported as the marker reports them.
A shown message that was read meanwhile is reported as already read (nothing written to it).

Refusals: a result not in that message (404), another account than the connected one (409), an id the result did not show (409), a
group set that is not exactly the shown unread (409), a non-owner (403). Nothing is read, saved or written on a refusal.

## 3. Gmail links

The IMAP integration does not supply web URLs, and ORBIT's ids (`<UIDVALIDITY>.<UID>`) are not Gmail ids. So links are built on the
server from trusted parts only:

- origin fixed to `https://mail.google.com` (the page draws a link only if it starts with that, and opens it in a new tab with
  `rel="noopener noreferrer"`);
- `authuser=<the connected address>`, so a browser signed in to several Google accounts opens the account the result was read
  from rather than the default one; a result from another account gets **no link**;
- the hash `#search/<encoded search>`: for a message, the exact Message-ID operator `rfc822msgid:<id>` (Google Gmail Help, "Search
  operators you can use with Gmail", answer 7190); for a group, the result's own Gmail query (which carries any `label:` or
  `is:unread` filter).

A Message-ID that is not one clean printable token gets neither link nor search. When no link can be trusted (stale account), the
page offers the exact search to copy instead ("Copy Gmail search").

Every link says what it is (`gmail.kind`): `"search"` (the Message-ID search above, or a group's label/search) or `"message"`. Every
Gmail navigation link is labelled "Open in Gmail" (a message's and a group's alike), except the "Labels added" summary's
per-label **Mark as Read** search link ("Labels added" above), which sits next to that label's Open in Gmail link. A search link's supporting text (its title,
which is also its accessible description) says it opens Gmail's search and does not open the message directly; only a `"message"`
link with `verified: true` says it opens that message. The label never changes which URL is used: that is the server's choice
above. "Copy Gmail search" is unchanged.

**Direct links to one message (not enabled).** A direct link would need a Gmail-native, account-bound locator from the connected
provider, Gmail's IMAP `X-GM-MSGID` (Google, "Gmail IMAP Extensions"), and a Gmail web route for it that was validated in an
approved test account. As traced: the IMAP provider (`src/email.ts`) fetches `UID`, `FLAGS` and header fields only, no
`X-GM-MSGID` or `X-GM-THRID`; ORBIT's ids (`<UIDVALIDITY>.<UID>`) and the RFC Message-ID are not Gmail ids and are never put into a
direct route; and Google documents no web URL for a message id (the `#all/<id>`-style URLs seen in the browser are undocumented
and may name a conversation rather than a message). No approved synthetic or test Gmail account was available to validate one,
signed in next to a second account, on a multi-message thread. So `VALIDATED_DIRECT_ROUTE` (`src/email-results.ts`) is undefined
and `messageLink` always returns the search. The selection is in place and tested with a synthetic route: a direct link only with a
validated route, a numeric provider locator, a built URL on Gmail's origin whose `authuser` is the connected address, and a result
read from the connected account; anything else falls back to the search, and a stale account gets no link at all.

**Verification status:** the link shape is checked by construction and in tests (origin, `authuser`, encoded operator, one
distinct search per message of a thread). Whether Gmail's web UI routes such a link to the right account and message was **not
verified against live Gmail** (no production mailbox access, no approved test account in this work); search links say
`verified: false`.

## Known limitations (v1)

- Results exist only for the reply's own `email_list` / `email_read` calls. A reply that describes mail in prose without those
  calls gets no result card.
- Unread badges are as of the listing; after an action the page updates the badges it acted on, and the card states the outcome.
- Actions on an Assistant result work while the message is in the Assistant's active turns; an archived turn's result is shown but
  its actions answer 404.
- The legacy /chat route answers non-admin callers without `calls` or `memory`.
- Out of v1: archive, trash, spam, labels from the result card, sending, forwarding, attachments, and HTML mail rendering.
