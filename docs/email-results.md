# Email results and per-post Details (v1)

Status: **built (v1)**. Code: `src/email-results.ts` (typed results, Gmail links, pinning), `src/post-details.ts` (who gets
diagnostics), `src/server.ts` (`/email/show`, `/email/draft`, `/email/mark-read`, view options), `src/thread-service.ts` (`view`),
`src/web/email.js` (the page's result cards), `src/web/index.html` (`rawMessageParts`). Tests: `test/email-results.test.ts`.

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
- **Never behind Details:** the reply's text, photos, warnings and errors, typed email results, and every card. A confirmation or
  clarification card that is waiting is always in the normal flow and keeps its A2UI surface (`card.a2ui`), so the shared A2UI
  renderer, the app and channel mirrors draw it as before. Cards never carried tool calls, so channel mirrors (Discord) had nothing
  to leak and are unchanged.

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
| **Open in Gmail** | a link | Gmail's search for that message in that account (below) | — |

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

**Verification status:** the link shape is checked by construction and in tests (origin, `authuser`, encoded operator). Whether
Gmail's web UI routes such a link to the right account and message was **not verified against live Gmail** (no production mailbox
access in this work); the links say `verified: false`.

## Known limitations (v1)

- Results exist only for the reply's own `email_list` / `email_read` calls. A reply that describes mail in prose without those
  calls gets no result card.
- Unread badges are as of the listing; after an action the page updates the badges it acted on, and the card states the outcome.
- Actions on an Assistant result work while the message is in the Assistant's active turns; an archived turn's result is shown but
  its actions answer 404.
- The legacy /chat route answers non-admin callers without `calls` or `memory`.
- Out of v1: archive, trash, spam, labels from the result card, sending, forwarding, attachments, and HTML mail rendering.
