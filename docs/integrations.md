# Integrations page (self-service) — design

Status: steps 1 and 2 are **built** (the page and the calendar, PR "Integrations page and calendar"); steps 3-5 are design. Agreed 2026-11-28. Both instances get it. Jackie will set up Nova's integrations herself from Nova's
web page, and Rai ORBIT's from ORBIT's. Neither of them should need a shell on the host. Rai can send a link that opens one
integration directly.

## What the owner sees

A page of its own at `/integrations`, plus one view per integration at `/integrations/<name>`; the main page links to it from the
menu with Appearance ("Integrations…"). The per-integration view is the link Rai sends: Nova's calendar is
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
  plus per-action confirmation, as the brand plan's levels 2 and 3 describe.

## As built (steps 1 and 2)

- **Routes.** `GET /integrations[/<name>]` serves the page, which contains no data. Owner only:
  - `GET /integrations.json`: the list, never a secret;
  - `POST /integrations/calendar/test`: checks the address and returns the next 3 events, saving nothing;
  - `POST /integrations/calendar/connect`: the same check, then save;
  - `POST /integrations/calendar/disconnect`.
- **Refusals.** A calendar set up on the server (`<id>.calendar-ics`) refuses connect and disconnect with 409, and the page shows
  it as read-only. Changes are logged with a hint only, and posted as a notification.
- **Store.** `src/integrations.ts`: `<state>/integrations/<name>.json`, 0600 in a 0700 directory, written atomically. A server
  credential wins.
- **Calendar.** `src/calendar.ts`.
  - **Addresses:** only https addresses on calendar.google.com (the `…/private-…/basic.ics` form), Outlook and iCloud hosts;
    webcal:// is accepted. Never redirects, at most 5 MB, a 15 s timeout, and a 5-minute cache. A failed refresh serves the last
    good copy, marked stale.
  - **Parser:** time zones, all-day events, and RRULE (DAILY, WEEKLY with BYDAY, MONTHLY with BYMONTHDAY, YEARLY, INTERVAL, COUNT,
    UNTIL) with EXDATE and RECURRENCE-ID overrides. Cancelled events are dropped. Unsupported rules (BYSETPOS, positional BYDAY
    such as "1TH", ...) show only the first occurrence, with a note.
  - **Port:** `calendar` on /status. `mock` when not connected (no alerts). It is used on demand, so it is never marked stale.
- **Tools.** `calendar_upcoming` (from a day, 1-60 days) and `calendar_search` (words, 30 days back to 120 ahead by default).
  Both are read-only and offered to the owner, wake turns included. Times are in the owner's zone, and the event text is
  marked untrusted.
- **Tests.**
  - `test/calendar.test.ts`: parser, address rules, reader and tools.
  - `test/integrations.test.ts`: store and routes; no route returns the secret.
  - `test/integrations-browser.test.ts`: a real browser deep link, Test, Connect, Disconnect, and the view for anyone else.

## Build order (one small step each)

1. **Built.** Integrations page: a list built from `/status`, per-integration views and deep links. Shows the existing
   integrations read-only ("managed on the server").
2. **Built.** Calendar: self-service connect and test, plus the reader and tools (`calendar_upcoming`, `calendar_search`).
3. Email: Gmail IMAP read, search and drafts.
4. Clients: CSV upload and tools.
5. Move ChatGPT sign-in, OpenRouter provisioning, Discord and the vault into the page.

Tracking: DragonflyAI-sh/orbit (backlog issue "Integrations page").
