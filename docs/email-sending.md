# Confirmed email sending (Gmail)

Status: **built**, off by default. Shared by every instance (Nova and ORBIT): it is an ordinary owner action, not an admin one.

The bot can send **one plain-text email at a time** (a new message or a reply) from the owner's connected Gmail, and only after the
owner confirms the exact message on its card on the web page. The draft-only action (`email_draft`) is unchanged and stays the
default way to prepare email.

## What it never does

No bulk sending, scheduling or automatic sending; no attachments; no Bcc; no From other than the connected address; no HTML. Inbound
email and model output can fill in a proposal, never confirm one. No chat message, Discord message, tool or wake turn can confirm a
send: only the owner's click on the card on the web page (`POST /chat/proposals/<id>/confirm` with the card's digest).

## Two switches

1. **Operator (per instance, deploy time):** `ORBIT_EMAIL_SEND=on` in the instance's environment. Without it the sender is not built:
   no route, no tool, no change in behaviour. The startup log says `email-send: not built` / `built (...)`.
2. **Owner (web only, per account):** on the Integrations page, Email → Sending → type the connected Gmail address and press
   "Switch sending on". The server signs in to Gmail's sending server (no message) and stores the consent bound to a one-way
   fingerprint of the account address and app password. Reconnecting the account, a new app password or a different account switches it
   off; so do "Switch sending off" and Disconnect. A server-managed account (`<id>.gmail` credential) can be switched on the same way.

Only while both are on is the `email_propose_send` tool offered in chat.

## Transport and permissions

Gmail SMTP submission over implicit TLS (`smtp.gmail.com:465`, `src/smtp.ts`), authenticated with the same app password the IMAP
integration already holds. This adds no new Google permission: a Gmail app password already grants IMAP and SMTP. The narrower option,
the Gmail API with only the `gmail.send` OAuth scope, needs an OAuth client and consent flow that this platform does not have; if one
is added later, the transport can move there without changing the proposal and confirmation flow. Until the owner's explicit switch
is on, nothing sends, even though the credential technically could.

## The flow

1. The owner asks; the model calls `email_propose_send {body, to?, cc?, subject?, reply_to_id?}`. A reply goes to the sender (Reply-To
   first) unless `to` is given, with `Re: <subject>`, threaded with In-Reply-To and References.
2. The message is checked (below) and composed into its exact bytes, which are held in memory. A card is stored in the conversation
   showing **From, To, Cc, "Sent to exactly" (the envelope recipients, no Bcc), Subject, the reply context (original subject, sender,
   date, Message-ID) and the full body**. Nothing is clipped. Nothing is sent.
3. The owner clicks **Confirm and send** within 10 minutes. The route checks the owner (policy port `integrations.send`), the digest,
   and the conversation the card belongs to; `take()` and the card's compare-and-set make it single use.
4. The sender checks everything again (below), records a ledger entry in state `sending` **before** any byte goes to Gmail, submits
   the exact held bytes to exactly the envelope recipients, and records Gmail's answer.

### What the approval is bound to

The digest the owner confirms covers: the instance (persona id), the owner login allowed to confirm it, the account fingerprint, From,
To, Cc, the envelope recipients, subject, body, reply context, the generated Message-ID and the hash of the exact message bytes. At
confirmation the sender refuses when any of these no longer match: another owner or instance, a reconnected or changed account, sending
switched off, a changed digest, a reply whose original changed, or an expired proposal.

### Checks (at proposal and again at confirmation)

- Recipients: `Name <a@b.c>` or `a@b.c`, comma-separated; plain ASCII addresses only; at most 20 in To and Cc together; at least one
  To. A line break anywhere in a recipient or the subject is refused (no header injection, no hidden Bcc).
- Subject: required, at most 300 characters, no control characters. Body: required, plain text, at most 50,000 characters, no control
  characters except tab and newline.
- Every header line of the exact bytes is at most 998 characters (nothing is folded or cut after the owner saw it).
- Secret-shaped text (the same by-value filter the cards use) is refused, so the card always shows the message unchanged.
- A reply needs the original's Message-ID; it is read again just before sending and must be unchanged.

### Duplicates, replays, restarts

- Concurrent clicks and replays: one confirmation wins (`take()` + card compare-and-set); the rest get 409/404 and nothing is sent.
- An in-flight guard per message stops two different cards for the identical message from sending at once.
- An identical message (same account, recipients, subject, body and thread) that was accepted, is being sent, or has an unknown
  outcome in the last 24 hours is refused, at proposal and at confirmation. The owner checks Gmail's Sent folder, and changes the text if
  a second copy is really wanted.
- A restart drops open proposals and their held messages: no approval survives one (the card shows Expired). A ledger entry left in
  `sending` becomes `unknown` at startup. Nothing is ever retried automatically.

### Outcomes

| Outcome | Meaning | Card / response |
| --- | --- | --- |
| `accepted` | Gmail answered 2xx to the end of DATA: it took the message for delivery | 200; "accepted for delivery", never "delivered" |
| `rejected` | Gmail refused it (sign-in, sender, any recipient, or the message). A refused recipient resets the transaction before DATA, so nobody gets it | 502, not sent |
| `not_sent` | The connection failed before the whole message was handed over | 502, not sent |
| `unknown` | The whole message was handed over but no answer came (timeout, reset) | 504, outcome unknown; not retried; check Sent |

The ledger (`<state>/email-send.json`) keeps the send id, proposal id, state, times, the masked account, the number of recipients,
the generated Message-ID and Gmail's short reply with every address-shaped token replaced by `[address]` (a refusal such as
553 5.1.3 can repeat the refused address; the reply code and the rest of the text stay). It never holds the body, subject,
addresses or the credential, and the logs
(`email_send_attempt`, `email_send_result`, `email_sending_on/off`) hold the same minimum.

## Routes

- `POST /integrations/email/sending {enable: true, address}` / `{enable: false}`: owner only (`integrations.change`). Switching on or
  off is posted as a notification.
- `GET /integrations.json`: the email item carries `sending: {enabled, address?, setAt?, reason?}` when the sender is built.
- `POST /chat/proposals/<id>/confirm {digest}` and `/cancel`: as for every proposal; email sends need `integrations.send` (owner).

## Adoption

Both instances get the same code from this repo; nothing in the instance repos has to change.

- **ORBIT (admin install) and Nova (standard install):** the operator sets `ORBIT_EMAIL_SEND=on` in that instance's environment and
  restarts it. The owner of that instance (Rai for ORBIT, Jackie for Nova) then opens `/integrations/email` **on that instance's web
  page**, makes sure Gmail is connected, and switches sending on by typing the address. Each instance's consent lives in its own state
  directory; switching on one never affects the other.
- Confirmation is **web only**: Discord turns may propose (the reply says a proposal waits on the web page), but cannot confirm.
- To roll back: switch sending off on the page, or remove `ORBIT_EMAIL_SEND` and restart. Drafts keep working either way.

## Who can start a send

Only an owner turn (chat, the Assistant, or the owner's Discord) is offered `email_propose_send`, and even then it only makes a card.
Supervised and automatic task turns (the task runner, which the follow-up schedule starts) and the supervisor wake are offered only
read-only tools, so the propose tool is withheld there and a call to it is refused before any proposal exists
(`test/email-send-scope.test.ts`). Text in an email, a task's output or a job's result can never confirm a card.

## Activation and verification checklist (each instance separately)

Minimum permission: the Gmail app password the Email integration already holds (IMAP + SMTP submission). No OAuth scope and no new
Google permission are added; with sending off, the same credential is only used to read and to save drafts.

1. Operator: set `ORBIT_EMAIL_SEND=on` in that instance's environment (ORBIT: admin install; Nova: standard install) and restart it.
   Verify: the startup log says `email-send: built (off until the owner switches it on)`; without the variable it says `not built`.
2. Owner (Rai on ORBIT, Jackie on Nova), on that instance's own web page: Integrations → Email → Sending, type the connected address,
   "Switch sending on". Verify: `GET /integrations.json` shows the email item with `sending.enabled: true` and the address; a failed
   sign-in leaves it off with the reason (nothing is sent by the check).
3. Optional end-to-end check, done by the owner only: ask for an email to your own address, read the card (From, To, Cc, "Sent to
   exactly", Subject, Body), and press Confirm. Verify the card settles as "accepted by Gmail for delivery" and the message appears
   in Gmail's Sent folder. Cancel a second card and confirm it never sends.
4. Switching on one instance never affects the other: each keeps its consent and ledger in its own state directory.
5. Roll back: "Switch sending off" (or Disconnect) on the page, or remove `ORBIT_EMAIL_SEND` and restart. Drafts keep working.

## Files

`src/smtp.ts` (transport), `src/email-send.ts` (checks, proposal, confirmation, ledger, tool), `src/server.ts` (routes and card
confirmation), `src/main.ts` (the operator switch), `src/web/index.html` (the card), `src/web/integrations.html` (the owner switch).
Tests: `test/email-send.test.ts` with a fake SMTP server (`test/helpers/fake-smtp.ts`) and a fake mailbox; nothing talks to Gmail.
