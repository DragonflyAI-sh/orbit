# Mark email as read

Status: **built**. ORBIT and Nova can mark messages the owner picks as read in the connected Gmail account. Nothing is marked
until the mailbox owner confirms the exact messages on a card on the web page. Besides drafts, the only other Gmail change is
the separate owner-confirmed label change (`docs/email-labels.md`); the two have their own tools, cards and confirmations.

## What it does and never does

- **Does:** adds Gmail's read flag (IMAP `\Seen`) to exactly the messages named on the card. It uses one
  `UID STORE <uids> +FLAGS.SILENT (\Seen)` on All Mail, then reads every message back.
- **Never:** marks anything unread, archives, deletes, moves, labels, sends, or changes other messages in the same thread (over
  IMAP, Gmail's read state belongs to each message). It never marks anything on its own, from a wake turn or a supervised task
  turn, or because an email asks it to.
- **Reading stays read-only.** `email_list` and `email_read` still use `EXAMINE` and `BODY.PEEK`. The proposal step also opens the
  mailbox with `EXAMINE`. Only the confirmed step uses `SELECT`.

## Flow

Besides the chat tool, the owner can start the same proposal from a typed email result on the page ("Mark as read", "Mark shown
unread as read", docs/email-results.md): the ids are pinned to the result that was shown, and the proposal, policy and confirmation
below are the same.

1. The owner asks, for example "mark the two invoices from Miller as read". The model finds the ids with `email_list`, which
   returns `"<UIDVALIDITY>.<UID>"` ids such as `600001.102`.
2. The model calls `email_mark_read {ids: [...]}` with 1 to 25 ids. The tool checks the ids, then reads the messages without
   changing them:
   - It refuses a malformed id, a repeated id, ids from two different mailbox numberings, an id the current numbering does not
     match, or a message that does not exist.
   - When every message is already read, no card is made (`status: "already-read"`).
   - Otherwise it makes an `email_mark_read` proposal. The card shows the masked account and instance, each message's id,
     sender, subject and date (with a note that this is other people's text), which messages are already read, and a digest.
3. The owner clicks **Confirm**. The confirm route (`POST /chat/proposals/<id>/confirm {digest}`) needs the owner through the
   owner-only `integrations` policy port, the card's digest, and the card's conversation to match the proposal's origin. It can be
   used once: `take()` plus the card's compare-and-set.
4. The marker (`src/email-read-status.ts`) checks again before writing. Each failed check refuses the confirmation and writes nothing:
   - **Principal:** the confirming login (the server's identity lookup) must be the owner login the proposal was made for.
   - **Instance:** the proposal must have been made by this instance's marker (`persona.id`). Another instance holds nothing for it.
   - **Account:** the connected address, and a fingerprint of the stored credential, must be unchanged. The fingerprint is an
     HMAC with a per-process key; it is never stored, shown or sent. Reconnecting the account, or changing the app password,
     makes every open card stale.
   - **Mailbox:** All Mail must open read-write (`SELECT` without `[READ-ONLY]`), its UIDVALIDITY must equal the card's, and every
     UID must still exist. One missing message refuses the whole batch.
   - **Operation:** the held binding must hash to the card's digest.
5. It writes `\Seen` only to the messages that are still unread, then fetches the flags again for each one.

## Outcomes

| outcome | HTTP | meaning |
|---|---|---|
| `verified` | 200 | every unread message was marked and the read-back shows it |
| `already-read` | 200 | every message was already read at confirmation; nothing was written |
| `partial` | 207 | some were marked and read back; others are still unread (per-message list) |
| `unknown` | 202 | the connection failed after the change was sent, and a fresh read-only session could not read it back |
| `failed` | 502 | nothing is marked: the change was refused or did not apply, or the connection failed before it was sent |
| `refused` | 403/409/410 | a check failed before writing (permission, stale account, stale mailbox or message, digest, principal, expired or restarted card) |

Each result also lists the outcome for each message: `marked`, `already-read`, `not-marked` or `unknown`. A message whose other
flags look different after the change is reported with a note. ORBIT only ever adds `\Seen`.

Repeating is safe:
- A confirmed or cancelled card cannot run again.
- Asking again after a success makes no card, because the messages are already read.
- Two cards for the same message cannot double-apply anything, because adding `\Seen` twice changes nothing and the second card
  reports `already-read`.

## Adopting it (ORBIT and Nova)

- **Platform code, both instances.** Both instances run this code from the platform sync. `src/main.ts` builds the marker with the
  instance's persona id and the same account source as the other email tools. It is not an admin port, so Nova's owner confirms
  changes to Nova's mailbox and ORBIT's owner confirms changes to ORBIT's. Instance repos need no changes.
- **Permissions.** The existing Gmail connection already allows this: an IMAP app password has full mailbox access, the same
  access that already saves drafts. No new scope, credential or reconnection is needed, and nothing broadens access. The owner's
  consent is the per-card confirmation. The Integrations page now says the assistant never marks mail as read unless the owner
  confirms the exact messages. If an account's All Mail opens read-only, every confirmation is refused with 403 and nothing is
  written.
- **Who can confirm.** Only the instance owner, the single login in `owner`, can confirm. In Discord the model can propose, but
  the card is confirmed on the web page. Wake turns and supervised task turns are offered only read-only tools, so they never get
  `email_mark_read`.

## Confirmation UI limitations

- The card is confirmed on the web page (chat thread or Assistant). There is no Discord button.
- Cards expire after 15 minutes. Like every proposal, they are kept in memory, so a restart drops them. Confirming after a restart
  returns 410, and the owner asks again.
- Senders and subjects on the card are other people's text, shown as data and masked like other cards. The card lists at most 25
  messages.
- The card's state line says "every message on the card is read now" only for HTTP 200. Partial and unknown results show the
  problem text.

## Tests

`test/email-mark-read.test.ts` runs against a fake Gmail on a real socket (`test/helpers/fake-imap-flags.ts`) and uses no live
mailbox. It covers:
- the id rules and the 25-message limit
- proposing writes nothing and opens the mailbox read-only
- exact UIDs, with only `\Seen` added and other flags and messages unchanged
- already-read handling: no card, a mixed batch, and a message read between the card and the click
- replay safety
- a different account, a new credential, no account, another confirmer, another instance or a changed digest is refused
- a renumbered mailbox, a deleted message or an unknown id is refused
- a read-only mailbox is refused
- provider failures: refused, partial, lost after applying, lost without applying, and unknown
- listing, reading and drafting are unchanged and write nothing
- an end-to-end server run through a chat turn, the card and the confirm and cancel routes
