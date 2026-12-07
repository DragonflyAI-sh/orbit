# Integrations page (self-service) — design

Status: steps 1-3 are **built** (the page, calendars and email); steps 4-5 are design. Agreed 2026-11-28. Both instances get it. Jackie will set up Nova's integrations herself from Nova's
web page, and Rai ORBIT's from ORBIT's. Neither of them should need a shell on the host. Rai can send a link that opens one
integration directly.

## What the owner sees

A page of its own at `/integrations`, plus one view per integration at `/integrations/<name>`; the main page links to it from the
menu with Appearance ("Integrations…") and, for the owner, from the header itself: an Integrations link left of the theme
button (`#integrationsbtn`; its name shows from 900px, the plug icon alone on phones; hidden from 561 to 699px, where the page
links fill the row, on a phone's Sessions page, where the session title needs the room, and until the owner-only Assistant read succeeds, so nobody else sees it). The per-integration view is the link Rai sends: Nova's calendar is
`http://<host>:8792/integrations/calendar`. It is a separate page (`src/web/integrations.html`), not a view of the main app. As with every owner page, anyone who is
not the instance's owner (Tailscale login) gets the usual fallback.

Each integration shows:

| Part | Content |
| --- | --- |
| State | Connected, not connected, error (with the reason), or managed on the server |
| What it lets the bot do | In plain words, e.g. "read your calendar; cannot add or change events" |
| What it never does | e.g. "never sends email; replies are saved as drafts" |
| Controls | Connect, Test, Change, Disconnect |
| Last activity | Last successful use or check, and the last error |

## The integrations

| Integration | The owner provides | Test shows | First version can |
| --- | --- | --- | --- |
| **Calendar** | Google Calendar's "Secret address in iCal format" | The next 3 events | Read only |
| **Email** | Gmail address and an app password | Inbox and draft counts | Read and search; save drafts; never send |
| **Clients** | CSV upload (Pixieset Studio Manager → Contacts → Export) | Row count, columns found, a 3-row preview | Search and organize; never sends |
| **Discord** | Bot token, channel id, owner's Discord user id | Bot name and channel name (the same check as `curl /channels/<id>`) | The existing Discord channel |
| **ChatGPT** | The existing "Sign in with ChatGPT" flow, moved here | Model live | Unchanged |
| **OpenRouter fallback** | API key, model, caps, and the opening spend for ledger provisioning (`docs/openrouter-ledger-integrity.md`) | "Armed" line and key limit | Unchanged; provisioning happens in the UI instead of by file |
| **Vault** | Repo URL and a fine-grained token | Clone commit and note count | Unchanged |
| **Location** | Home area (persona `homeArea` until changed) | — | Later: orbit#196–198 |

## Secrets

- Typed into a write-only field and sent once over the existing owner-checked, same-origin POST. They are never shown again;
  the page shows "set (…last 4)" and when it was set.
- Stored by the service in `<state>/integrations/<name>.json`: 0600, under the instance's own DynamicUser state directory. So
  Nova's secrets are never readable by ORBIT, and the reverse. The disk is not encrypted beyond that, same as the ChatGPT
  token today.
- Never sent to the model, written to logs, put in notifications, or included in `/status`.
- **Precedence.** A systemd credential (`/etc/credstore/<id>.<name>`) installed by an admin wins, and the page shows the
  integration as "managed on the server" (read-only). Everything set up so far keeps working. To move an integration to
  self-service, delete the file on the host.
- A change takes effect without a restart: the integration's port reloads its configuration.

## Safety

- Owner only. Every route uses the existing policy port (`integrations.view`, `integrations.change`) and the cross-site
  refusal.
- Connect and Change validate first, then test; nothing is saved unless the test passes. Disconnect asks for confirmation and
  deletes the stored secret.
- Every change is recorded in the instance's audit log and posted as a notification in its channel (who, when, which
  integration, connected or disconnected; never the secret).
- Content the bot reads through an integration (email bodies, calendar entries, CSV cells) is untrusted data, never
  instructions, as with vault excerpts.
- Client data stays on the server (`<state>/clients/`). It is never written to the vault repo or GitHub.
- Sending email, SMS, social posts and calendar changes are Phase 3. Each will need an explicit "allow sending" switch here,
  plus per-action confirmation, as the brand plan's levels 2 and 3 describe. **Email is built** (`docs/email-sending.md`): one
  plain-text email at a time, behind the operator's `ORBIT_EMAIL_SEND=on`, the owner's "Sending" switch on the Email card, and the
  owner's Confirm on each message's card. Off by default.

## As built (steps 1-3)

- **Routes.** `GET /integrations[/<name>]` serves the page, which contains no data. Owner only:
  - `GET /integrations.json`: the list, never a secret. The calendar item lists each calendar (id, label, default, who manages it,
    a masked hint, and any read problem).
  - `POST /integrations/calendar/test {url}`: checks the address and returns the next 3 events, saving nothing;
  - `POST /integrations/calendar/connect {url, label?}`: the same check, then adds the calendar. The label defaults to the
    calendar's own name (made unique with a number). The same address twice, a duplicate name (any case), "default"/"all" as a
    name, or more than 12 calendars are refused. The first calendar becomes the default;
  - `POST /integrations/calendar/disconnect {id}`: removes one; removing the default moves it to the first calendar left;
  - `POST /integrations/calendar/default {id}`: makes one the default;
  - `POST /integrations/email/(test|connect|disconnect)`: `{address, password}`, a Gmail address and a 16-letter app password.
- **Several calendars.** The bot reads all of them together; each event line starts with its calendar's label when there is
  more than one. The default is the owner's main calendar: what "my calendar" means when no other is named, and, once events can
  be added (Phase 3), where new events go. Stored as `{list, default}`; the earlier single `{url}` form is read as one calendar
  called "Calendar".
- **Server-managed.** `<id>.calendar-ics` may hold several addresses, one per line, optionally `Label | address`. Those are
  listed on the page but can only be removed on the server (409); the owner can still add their own and choose any calendar as
  the default. A server-managed email account refuses connect and disconnect with 409. Changes are logged with a hint only, and
  posted as a notification.
- **Help.** The calendar's "Where do I find it?" shows two cropped Google Calendar settings pictures (no personal details),
  served at `/integrations-help/<name>.png`.
- **Store.** `src/integrations.ts`: `<state>/integrations/<name>.json`, 0600 in a 0700 directory, written atomically. A server
  credential wins.
- **Calendar.** `src/calendar.ts`.
  - **Addresses:** only https addresses on calendar.google.com (the `…/private-…/basic.ics` form), Outlook and iCloud hosts;
    webcal:// is accepted. Never redirects, at most 5 MB, a 15 s timeout, and a 5-minute cache per calendar. A failed refresh
    serves the last good copy, marked stale. One calendar failing is reported (`unreadable`) without hiding the others.
  - **Parser:** time zones, all-day events, and RRULE (DAILY, WEEKLY with BYDAY, MONTHLY with BYMONTHDAY, YEARLY, INTERVAL, COUNT,
    UNTIL) with EXDATE and RECURRENCE-ID overrides. Cancelled events are dropped. Unsupported rules (BYSETPOS, positional BYDAY
    such as "1TH", ...) show only the first occurrence, with a note.
  - **Port:** `calendar` on /status. `mock` when not connected (no alerts); `degraded` when some calendars cannot be read. It is
    used on demand, so it is never marked stale.
- **Calendar results and scheduling.** Typed agenda, search, open-time and plan-first results with Google Calendar links:
  docs/calendar-results.md. Still read-only: a plan is a preview and a "Review in Google Calendar" handoff, never a write.
- **Calendar tools.** `calendar_upcoming` (from a day, 1-60 days) and `calendar_search` (words, 30 days back to 120 ahead by
  default), each with an optional `calendar` (a label, or "default"). Both are read-only and offered to the owner, wake turns
  included. Times are in the owner's zone, and the event text is marked untrusted.
- **Email.** `src/imap.ts` (a small IMAP client over TLS to imap.gmail.com:993), `src/mime.ts` (reading and composing messages),
  `src/email.ts` (the service). Reads with EXAMINE and BODY.PEEK, so nothing is marked read; searches with Gmail's own syntax
  (X-GM-RAW) in All Mail. Drafts are appended to Gmail's Drafts with In-Reply-To and References when replying. It never sends
  (confirmed sending is a separate, opt-in service: `docs/email-sending.md`) and never deletes. Port `email`, `mock` when not connected.
- **Email tools.** `email_list {query?, limit?}` and `email_read {id}` (read-only), and `email_draft {body, to?, cc?, subject?,
  reply_to_id?}`, which saves a draft for the owner to review and send (not offered on wake turns). Message text is marked untrusted.
  `email_propose_send` (same arguments) is offered only while sending is switched on; it makes a card and never sends by itself
  (`docs/email-sending.md`).
- **Gmail labels** (docs/email-labels.md): `email_labels` (read-only: the owner's own labels and a message's current labels) and
  `email_label_propose` (add or remove 1-3 of the owner's own labels on 1-25 named messages, optionally creating up to 3 new
  labels in the instance's own namespace first: `ORBIT/<name>` on ORBIT, `Nova/<name>` on Nova). A proposal only: the owner
  confirms the exact batch on the web page, bound to the connected account, and every change is read back from Gmail. Never
  system labels, never labels outside the namespace, never filters, never archives, deletes or changes read state.
- **Mark as read** (`docs/email-mark-read.md`): `email_mark_read {ids}` only proposes; the mailbox owner confirms the exact messages
  on a card, and then only Gmail's read flag is added to them and read back. Never automatic, never mark unread, never thread-wide.
- **Tests.**
  - `test/email-labels.test.ts`: labels, proposals, confirmation, account binding, isolation and failures against a fake Gmail.
  - `test/email-label-create.test.ts`: creating labels in the instance's namespace: ORBIT and Nova, missing or invalid
    configuration, first use, reuse and races, exact preview, cancellation and expiry, account binding, partial failure and
    retry, backward compatibility, the server route and the web card.
  - `test/email-mark-read.test.ts`: mark as read: exact ids, confirmation, account and instance binding, failures, and labels
    and mark-as-read side by side, against a fake Gmail (`test/helpers/fake-imap-flags.ts`).
  - `test/email-send.test.ts`: confirmed sending: opt-in, account binding, exact-payload confirmation, single use, refusals and
    sanitized ledger diagnostics, against a fake SMTP server (`test/helpers/fake-smtp.ts`); no live mail.
  - `test/calendar.test.ts`: parser, address rules, reader, tools and several calendars.
  - `test/email.test.ts`: IMAP, MIME and the service against a fake Gmail (`test/helpers/fake-imap.ts`).
  - `test/integrations.test.ts`: store and routes; no route returns a secret.
  - `test/integrations-browser.test.ts`: a real browser: the help pictures, Test, Connect, a second calendar, Make default,
    Remove; the email form; and the view for anyone else.

## Build order (one small step each)

1. **Built.** Integrations page: a list built from `/status`, per-integration views and deep links. Shows the existing
   integrations read-only ("managed on the server").
2. **Built.** Calendar: self-service connect and test, plus the reader and tools (`calendar_upcoming`, `calendar_search`).
3. **Built.** Email: Gmail IMAP read, search and drafts. Several calendars with a default.
4. Clients: CSV upload and tools.
5. Move ChatGPT sign-in, OpenRouter provisioning, Discord and the vault into the page.

Tracking: DragonflyAI-sh/orbit (backlog issue "Integrations page").
