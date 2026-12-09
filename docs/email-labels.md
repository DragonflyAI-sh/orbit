# Gmail labels: the first inbox-organization feature

Status: **built** (platform). It is shared by every install: ORBIT (admin) and Nova (standard) get the same code, and neither
needs the admin role to label its own owner's mailbox. Code: `src/email.ts` (IMAP label operations),
`src/email-labels.ts` (tools, proposals, confirmation), the `email_labels` branch of `POST /chat/proposals/<id>/confirm` in
`src/server.ts`, the namespace in `src/persona.ts` (`labelNamespaceOf`). Tests: `test/email-labels.test.ts`,
`test/email-label-create.test.ts` and `test/email-label-attribution.test.ts` (fake Gmail on a real socket; no real mailbox).

## What it does

| Step | Who | What happens in Gmail |
| --- | --- | --- |
| List labels (`email_labels`) | the model, for the owner | Nothing. Read-only (`EXAMINE`, `BODY.PEEK`): nothing is marked read |
| Suggest labels | the model, using `email_list`, `email_read` and `email_labels` | Nothing. A suggestion is chat text; it never executes |
| Propose (`email_label_propose`) | the model, when the owner asks | Nothing. A card appears on the web page with the exact batch, and any labels it would create |
| Confirm | **the owner, on the web page**, with the card's digest | Missing labels on the card are created (namespace only), then the named labels are added to or removed from exactly the named messages (an add also puts the instance's `ORBIT` / `Nova` marker on them, below); everything is read back |

`email_labels` lists the owner's own labels (Gmail's system labels and folders are left out) and, given up to 25 message ids,
each message's sender, subject and current labels. `email_label_propose {op: "add"|"remove", labels: [1-3], message_ids: [1-25]}`
checks everything against Gmail read-only and stores a proposal; it is not read-only, so it is never offered on wake turns
(nothing labels mail automatically or on a schedule). It also takes an optional `create_labels: [1-3]` (see "Creating labels"
below); then `labels` and `message_ids` may be empty.

### Organizing: which messages (default: all unread)

When the owner asks to "organize" the inbox or their mail without naming which messages, the default is **all unread inbox
messages**, however many there are, and the model does not ask "which ones?". When the owner names a subset ("organize these 5", "organize from yesterday", a sender or a label), exactly
that subset is used instead. This is guidance in the `email_labels` and `email_label_propose` tool descriptions
(`ORGANIZE_DEFAULT_SCOPE`, `src/email-labels.ts`); it changes no authorization, batch cap or confirmation: every label change is
still a card the owner confirms. Tests: `test/email-label-create.test.ts` ("tool guidance: organize defaults to all unread").

### Organizing: every unread message (pagination)

`email_list` returns at most 25 messages per call (the newest), so on its own it would only ever reach the first page. The organize
flow therefore starts with `email_organize_collect` (`src/email-organize.ts`, read-only, offered with the label tools): it pages
through every message matching `in:inbox is:unread` (or a query the model gives), 25 at a time, with the mail service's UID cursor
(`list(query, limit, { before })` returns `next`, the oldest UID of the page, while older matches remain; each page continues
strictly below the previous one, so it always ends). A mailbox renumbered between pages (a new UIDVALIDITY) stops the collection
rather than mixing two numberings. It returns every id split into batches of at most 25 (`email_label_propose`'s cap), and the
model reads and proposes for **every** batch; each card is still confirmed by the owner. `email_list`, `email_labels` and
`email_label_propose` are unchanged: the cursor is an optional argument `email_list` never passes.

The display threshold (16 or more grouped by label, 15 or fewer one by one; `EMAIL_GROUP_AT`) is presentation only: it adds a
`presentation` note and never changes how many messages are collected, batched or proposed. The "Labels added" summary counts every
message labelled across all batches and, when the reply collected messages, carries `processed` (the collected total), shown as
"to 25 of 40 emails" when fewer were labelled than collected. Tests: `test/email-organize.test.ts`.

## Out of scope, by construction

There is no code path here for: archiving, moving, deleting or trashing mail; marking read or unread (marking read is the
separate, owner-confirmed `email_mark_read` proposal in `docs/email-mark-read.md`; nothing marks unread); sending; creating labels
outside the instance's own namespace (below), and renaming or deleting any label; filters; Gmail's system labels (Inbox, Starred, Important, Spam, Trash, Sent, Drafts, categories, `[Gmail]/…`);
another account or mailbox (the tools take no account or mailbox argument and refuse unknown arguments); automatic or scheduled
labeling.

## Authorization: checked when proposed and again when it runs

At proposal (`email_label_propose`):

- the arguments are checked before Gmail is contacted: `op` is add/remove, 1-3 distinct labels, 1-25 distinct message ids of the
  form `<UIDVALIDITY>.<UID>`, no other argument; oversized input is refused, never trimmed;
- the account is the instance's connected Gmail account (its own integration store or systemd credential), never one named in
  the request;
- every label in `labels` must be one of the owner's own labels **now** (exact id, or exact decoded name resolved to its id);
  system labels and unknown labels are refused, so a label in `labels` is never created (only `create_labels` creates, below);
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

## Creating labels (namespace only, owner-confirmed)

An instance may create labels in exactly one namespace in its connected Gmail account: **ORBIT** creates the parent `ORBIT` and
direct children `ORBIT/<name>`; **Nova** creates `Nova` and `Nova/<name>`. Nothing else is ever created.

**Where the namespace comes from.** Trusted startup configuration only (`src/persona.ts` `labelNamespaceOf`): the persona's
`emailLabelNamespace` if set, otherwise the built-in default for the persona id (`orbit` → `ORBIT`, `nova` → `Nova`). It is never
read from a request, a tool argument, model output or email text. A namespace is one plain label name (a letter, then letters,
digits, `_` or `-`, at most 30; not a Gmail system name); an invalid persona value stops startup. **Fail closed:** an instance with
no valid namespace (any other persona id without `emailLabelNamespace`) refuses `create_labels` before Gmail is contacted, and its
existing add/remove of custom labels works as before.

**Proposing** (`email_label_propose {op: "add", labels, message_ids, create_labels: ["ORBIT/Needs reply", ...]}`):

- only when the owner asks for a new label or agrees to one the model suggested; never because an email asks, never as a default
  set, never automatically. The tool guidance gives optional naming ideas (`Needs reply`, `Worth a look`, `Promotions`,
  `Verify sender`), not a taxonomy, and tells the model to prefer a suitable existing label;
- each name must be exactly `<namespace>/<name>`: other namespaces (`Nova/…` on ORBIT), another capitalization of the namespace
  (`orbit/…`), the bare parent, nested paths (`ORBIT/a/b`), top-level names, leading/trailing or double spaces, more than 40
  characters, non-NFC text, and anything but letters, digits, marks, single spaces and `' & ( ) + , . ! ? _ -` are refused (so no
  `/`, `\`, quotes, `*`, `%`, brackets or invisible characters). Non-ASCII names are stored in Gmail's modified UTF-7;
- at most 3 labels per card counting the ones to create, at most 25 labels in the namespace in all, and `op` must be `add`;
- **reuse, never duplicate**: a label that already exists, exactly or in another capitalization (Gmail treats those as the same
  label), is reused and shown on the card as reused. Two existing labels that differ only in case, or a parent such as `Orbit`
  that differs from the namespace only in case, are ambiguous and refused. A card where everything already exists and no message
  is named is refused (nothing to create);
- `message_ids` may be empty: the card then creates labels only and says **no message changes**;
- nothing is written: no `CREATE`, `SELECT` or `STORE`. The card shows the namespace, whether the parent will be created
  (`create parent`) or already exists (`parent`), each label to create (`create N`), each reused label (`reuse N`), the change,
  and every message that will receive the labels. The digest (version 2 when anything is created) also covers the namespace and
  the exact labels to create.

**Confirming** (the same owner-only route, digest, conversation and single-use checks as above), then:

1. the labeler checks the held change against the digest and that every label to create is a direct child of this instance's
   configured namespace (a changed or removed namespace refuses it);
2. the account binding is checked before connecting;
3. before any write: the label extension, that every existing label is still the owner's own, that a label to create has not
   appeared since in another capitalization or as a non-owner label (refused, nothing written), and, if there are messages, that
   All Mail opens read-write with the same UIDVALIDITY;
4. only the missing labels are created, with IMAP `CREATE`: the parent first and only if a child is missing and the parent is
   too, then the children. A `CREATE` that loses a race (`NO [ALREADYEXISTS]` while the label is now listed) is reported
   `existed` and reused;
5. Gmail's label list is read back: a label is reported `created` only if Gmail lists it;
6. only if every label is listed are the messages changed (`STORE` of a label that does not exist would create it implicitly, so
   it is never sent then), one at a time, and read back as before.

Per-label outcomes on the result: `created`, `existed` (reused), `failed`, `unverified`, `unknown`, `not-attempted`; the card
records the counts (`created`, `reused`, `notCreated`) next to the message counts. **Partial failure is reported, never rolled
back**: if the parent was created but a child was not, the parent stays, no message is changed, and the reply says so. If the
labels were created but a message write failed, the reply says exactly which. **Retries are safe**: asking again makes a new card
that reuses whatever now exists (no duplicate parent or child) and only changes the messages still missing the label. Cancelling,
not confirming, or letting the card expire (15 minutes, or a restart) writes nothing.

## Assistant attribution (the `ORBIT` / `Nova` marker)

So the owner can always find mail the assistant labelled, every owner-confirmed **add** on messages that the assistant proposed
also puts the instance's root label on **each of those exact messages**: `ORBIT` on ORBIT, `Nova` on Nova. It goes on alongside
the requested labels, whatever they are: an existing label outside the namespace (`Clients`), a namespace label
(`ORBIT/Needs reply`), or a label the message already had.

**What the owner sees.** The card says so in its summary ("Each one also gets this assistant's "ORBIT" marker", plus "(a new
label, created first)" the first time), shows a `marker` row (automatic, from this instance's configuration, and whether it is
reused or created), lists it in `change` as `"ORBIT" (automatic marker)`, and lists every message that gets it. A message that
already has both the requested labels and the marker is shown "(already done)" and is not written. The reply after Confirm says
`Gmail shows "Clients" and the "ORBIT" marker now on N messages (read back)`, and the result carries `marker`.

**Where it comes from.** The same trusted namespace as label creation (`src/persona.ts` `labelNamespaceOf`), in its exact
canonical spelling. It is never a tool argument (an unknown `marker` argument is refused), never read from model output, a request
or email text. An install with no namespace adds no marker (fail closed) and labels exactly as before.

**Bound to the confirmation.** The held change carries the marker; the digest is **version 3** (account, mailbox, UIDVALIDITY,
UIDs, labels, operation, namespace, marker, and labels to create if any), so the card the owner confirmed is exactly what runs. At
Confirm the labeler re-checks the marker against the instance's current namespace (a changed or removed namespace refuses, 409),
then the account binding and every pre-write check above apply. A card made without the marker (digest v1/v2) runs without it: a
pending approval is never widened silently. Proposals are held in memory, so cards from before an upgrade simply expire at the
restart that deploys it and are asked for again.

**How it is written.** One `UID STORE <uid> +X-GM-LABELS ("Clients" "ORBIT")` per message, so the label and the marker land
together; a message is `changed` only if the read-back shows all of them. The marker is reused when it exists as one of the
owner's labels; when missing it is created with `CREATE` at Confirm (never at proposal), listed back, and only then are messages
written. A marker in another capitalization (`Orbit`) is ambiguous: refused at proposal, or at Confirm if it appeared since, with
nothing written. A root made concurrently is reused (`existed`), never duplicated. If the marker cannot be created (refused,
accepted but not listed, or the connection drops) no message is written, every message is `not-attempted`, and the reply says so
(`verified: false`). Per-message refusals and unverified writes are reported per message, as for every label change. Inbox,
other labels, folders and read/unread state are untouched.

**When there is no marker.** Removals (`op: "remove"`), cards that only create labels (no messages), the read-only
`email_labels` tool, mark-as-read, drafts, anything else in Gmail, and labels the owner applies by hand in Gmail. Nothing is
backfilled: mail labelled before this change, or by hand, does not get the marker.

**History and removal.** Removing a category label later leaves the marker: it records that the assistant labelled the message.
The owner can remove it in Gmail, or ask for it (`op: "remove"`, `labels: ["ORBIT"]`): an ordinary owner-confirmed removal of
their own label, which itself adds nothing.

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
  full IMAP access to the mailbox, and IMAP has no label-only or read-only grant. Reading labels, changing message labels and
  creating labels (IMAP `CREATE`, which Gmail maps to a new label) therefore need **no new permission and no reconnection**; the
  existing connection already allowed them. Least privilege is enforced by the code above (the only writes are `CREATE` of the
  namespace labels on the card (including the `ORBIT` / `Nova` marker root) and `±X-GM-LABELS` on named UIDs, after confirmation; there is no `DELETE`, `RENAME`, `EXPUNGE`,
  flag change or `APPEND` in this feature), not by the credential. This is the unavoidable breadth of the existing connector,
  unchanged by this feature.
- **If the platform moves to the Gmail API (OAuth)**, the least scopes would be: creating and listing labels with
  `gmail.labels` (it manages label definitions only, not messages); adding or removing labels on messages
  (`users.messages.modify` / `batchModify`) only with `gmail.modify`. `gmail.modify` also allows trash and read-state changes,
  so the same code-level limits would still be needed, and the owner would have to reconnect explicitly to grant both scopes.
  Not done here; no account was reauthorized.
- **Fail closed**: no connected account, no `X-GM-EXT-1` (not Gmail), a read-only All Mail, or no configured namespace (for
  creation) refuses with nothing written.

## Rolling out assistant attribution to ORBIT and Nova (not done by this change)

Nothing is deployed, synced or merged into the instance repos by this change, and no live mail is touched or backfilled.

- **`DragonflyAI-sh/orbit`** (persona id `orbit`, marker `ORBIT`) and **`DragonflyAI-sh/nova`** (persona id `nova`, marker
  `Nova`): merge the Platform sync pull request that brings this change (docs/platform-sync.md). No persona, role, credential or
  environment change and no Gmail reconnection is needed. If a persona sets `"emailLabelNamespace"`, that value is the marker.
- **Before deploying**, the owner can check Gmail for a label that differs from the marker only in capitalization (`Orbit`,
  `NOVA`, …): with one present, label adds are refused with a message saying so until it is renamed or removed.
- **Deploying restarts the service**, which expires any open label card; ask for it again and the new card shows the marker.
- **Check after deploy** (owner, own mailbox, one message): ask the bot to add an existing label to one message you pick; the card
  shows the `marker` row and the message; Confirm; Gmail shows both labels on that message (and `ORBIT` / `Nova` in the label
  list, created the first time). Ask to remove the category label: the card has no marker and the marker stays. Ask to remove
  the marker: it is removed.
- **Rolling back**: revert the platform sync. Markers already applied stay in Gmail (nothing deletes them); remove them in Gmail
  (search `label:ORBIT` / `label:Nova`) if wanted. Older builds add no marker.

## Adopting it in the instance repos (not done by this change)

Nothing needs configuring: the tools appear wherever an email account is connected, on both installs, and the namespaces come
from the persona ids already in the instance repos (`orbit` → `ORBIT`, `nova` → `Nova`).

- **`DragonflyAI-sh/orbit`** and **`DragonflyAI-sh/nova`**: merge the Platform sync pull request that brings this change
  (docs/platform-sync.md). No persona, role, credential or environment change is needed, and no Gmail reconnection or
  reauthorization. Optional: set `"emailLabelNamespace"` in `persona/persona.json` only to override the default (an invalid value
  stops startup, so check it on a branch first).
- **Another install** (a new persona id) cannot create labels until its `persona/persona.json` sets `"emailLabelNamespace"`.
- **Check after deploy** (by the owner, on their own mailbox): ask the bot to list your labels; ask it to make a label such as
  "Needs reply" and put it on one message you pick; read the card (it names `ORBIT` / `Nova` as a new parent the first time, the
  new label, and the one message); confirm it; see `ORBIT/Needs reply` (or `Nova/…`) in Gmail on that message. Ask again for
  the same label: the card says it is reused. Discord shows the "waiting for your confirmation" line.
- **Rolling back**: revert the platform sync. Labels already created stay in Gmail (nothing deletes them); the owner can remove
  them in Gmail if wanted. Older builds simply do not offer `create_labels`.
- **Turning it off** for an instance: disconnect the email integration (it removes all email tools). There is no separate switch
  yet.

## Follow-up

- A per-instance switch to offer or withhold the label tools (Integrations page), if an owner wants reading without labeling.
- Batch confirmation from Discord would need its own owner-verified confirmation design; it is deliberately not added.
- If labeling needs more than 25 messages per batch or per-message label differences, extend the proposal shape rather than
  loosening the bounds.
- Renaming or deleting namespace labels is deliberately not offered; it would need its own owner-confirmed design.
