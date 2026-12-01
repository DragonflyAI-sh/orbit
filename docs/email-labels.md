# Gmail labels: the first inbox-organization feature

Status: **built** (platform). It is shared by every install: ORBIT (admin) and Nova (standard) get the same code, and neither
needs the admin role to label its own owner's mailbox. Code: `src/email.ts` (IMAP label operations),
`src/email-labels.ts` (tools, proposals, confirmation), the `email_labels` branch of `POST /chat/proposals/<id>/confirm` in
`src/server.ts`. Tests: `test/email-labels.test.ts` (fake Gmail on a real socket; no real mailbox).

## What it does

| Step | Who | What happens in Gmail |
| --- | --- | --- |
| List labels (`email_labels`) | the model, for the owner | Nothing. Read-only (`EXAMINE`, `BODY.PEEK`): nothing is marked read |
| Suggest labels | the model, using `email_list`, `email_read` and `email_labels` | Nothing. A suggestion is chat text; it never executes |
| Propose (`email_label_propose`) | the model, when the owner asks | Nothing. A card appears on the web page with the exact batch |
| Confirm | **the owner, on the web page**, with the card's digest | The named labels are added to or removed from exactly the named messages, then read back |

`email_labels` lists the owner's own labels (Gmail's system labels and folders are left out) and, given up to 25 message ids,
each message's sender, subject and current labels. `email_label_propose {op: "add"|"remove", labels: [1-3], message_ids: [1-25]}`
checks everything against Gmail read-only and stores a proposal; it is not read-only, so it is never offered on wake turns
(nothing labels mail automatically or on a schedule).

## Out of scope, by construction

There is no code path here for: archiving, moving, deleting or trashing mail; marking read or unread (marking read is the
separate, owner-confirmed `email_mark_read` proposal in `docs/email-mark-read.md`; nothing marks unread); sending; creating, renaming or
deleting labels; filters; Gmail's system labels (Inbox, Starred, Important, Spam, Trash, Sent, Drafts, categories, `[Gmail]/…`);
another account or mailbox (the tools take no account or mailbox argument and refuse unknown arguments); automatic or scheduled
labeling.

## Authorization: checked when proposed and again when it runs

At proposal (`email_label_propose`):

- the arguments are checked before Gmail is contacted: `op` is add/remove, 1-3 distinct labels, 1-25 distinct message ids of the
  form `<UIDVALIDITY>.<UID>`, no other argument; oversized input is refused, never trimmed;
- the account is the instance's connected Gmail account (its own integration store or systemd credential), never one named in
  the request;
- every label must be one of the owner's own labels **now** (exact id, or exact decoded name resolved to its id); system labels
  and unknown labels are refused, so a label is never created;
- every message must exist in All Mail with the same UIDVALIDITY; a batch where nothing would change is not proposed;
- the proposal holds the exact change (account address, UIDVALIDITY, UIDs, label ids, operation) server-side; the card shows it
  (account masked) and a SHA-256 digest of all of it.

At confirmation (`POST /chat/proposals/<id>/confirm {digest}`):

1. **Owner only**, through the owner-only `integrations` port (Tailscale identity checked by the server; cross-site requests are
   refused as for every owner route). It is not an admin port: a standard install's owner confirms changes to their own mailbox.
2. The request's `digest` must equal the card's; a missing or different digest changes nothing and leaves the card open.
3. The card must belong to the conversation the proposal was made in.
4. Single use: the proposal store's `take` and the card's open → confirmed compare-and-set.
5. The held change is hashed again and must match the digest.
6. **Account binding**: the connected account must still be the account the proposal was made for; otherwise (another account
   connected, or none) it is refused before connecting.
7. Before any write: Gmail's label extension (`X-GM-EXT-1`) must be offered, each label must still be one of the owner's own (a
   `STORE` of a missing label would create it, so a deleted or renamed label refuses the whole batch), All Mail must open
   read-write, and its UIDVALIDITY must be unchanged.

Email text is untrusted data. Nothing in this feature reads authority from a message: the only way to write is the owner's
Confirm on the page, bound to a digest of a change the server built from the owner's request and Gmail's own state. An email
that "approves" something, or asks for labels, approves nothing.

## Confirmation is web-only

The platform's confirmation mechanism is the proposal card on the web page (thread or Assistant). Discord turns can produce a
proposal but cannot confirm it: the reply says a proposal is waiting and links the page (`src/discord.ts`), as for every other
proposal kind. There is no chat bypass, by design.

## Results: never more than Gmail showed

The change is written one message at a time (`UID STORE <uid> ±X-GM-LABELS (...)`) and every written message is read back
(`UID FETCH ... X-GM-LABELS`). Each message gets one outcome:

| Outcome | Meaning |
| --- | --- |
| `changed` | Gmail accepted it and the read-back shows the requested state |
| `already` | already in the requested state before anything was written; nothing written |
| `not-found` | the message no longer exists in All Mail; nothing written |
| `failed` | Gmail refused the `STORE`; not changed |
| `unverified` | Gmail accepted it but the read-back does not show it, or could not be done |
| `unknown` | the connection failed during this message's write: it may or may not have changed |
| `not-attempted` | an earlier failure stopped the batch; nothing written |

The card records the counts; the reply and the card say plainly which messages need checking in Gmail. A refusal before any
write (stale label, account changed, read-only mailbox, no label extension, Gmail unreachable) returns an error that says nothing
was changed. Proposals are in memory: after a restart the card says it expired and nothing runs.

## Permissions (least privilege)

- **This connector** is Gmail over IMAP with an app password (docs/integrations.md). An app password has no scopes: it grants
  full IMAP access to the mailbox, and IMAP has no label-only or read-only grant. Reading labels and changing message labels
  therefore need **no new permission and no reconnection**; the existing connection already allowed it. Least privilege is
  enforced by the code above (the only write is `±X-GM-LABELS` on named UIDs, after confirmation), not by the credential. This
  is the unavoidable breadth of the existing connector, unchanged by this feature.
- **If the platform moves to the Gmail API (OAuth)**, the least scopes would be: listing labels with `gmail.labels` (or
  `gmail.metadata` / `gmail.readonly`); adding or removing labels on messages (`users.messages.modify` / `batchModify`) only
  with `gmail.modify` (`gmail.labels` alone manages label definitions, not message labels). `gmail.modify` also allows trash and
  read-state changes, so the same code-level limits would still be needed, and the owner would have to reconnect explicitly to
  grant it. Not done here; no account was reauthorized.
- **Fail closed**: no connected account, no `X-GM-EXT-1` (not Gmail), or a read-only All Mail refuses with nothing written.

## Adopting it in the instance repos (not done by this change)

Nothing needs configuring: the tools appear wherever an email account is connected, on both installs.

- **`DragonflyAI-sh/orbit`** and **`DragonflyAI-sh/nova`**: merge the Platform sync pull request that brings this change
  (docs/platform-sync.md). No persona, role, credential or environment change is needed. The owner keeps their current Gmail
  connection; no reconnection.
- **Check after deploy** (by the owner, on their own mailbox): ask the bot to list your labels; ask it to label two messages you
  pick; confirm the card on the web page; see the labels in Gmail. Discord shows the "waiting for your confirmation" line.
- **Turning it off** for an instance: disconnect the email integration (it removes all email tools). There is no separate switch
  yet.

## Follow-up

- A per-instance switch to offer or withhold the label tools (Integrations page), if an owner wants reading without labeling.
- Batch confirmation from Discord would need its own owner-verified confirmation design; it is deliberately not added.
- If labeling needs more than 25 messages per batch or per-message label differences, extend the proposal shape rather than
  loosening the bounds.
