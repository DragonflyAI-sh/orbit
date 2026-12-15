# Calendar & Scheduling results (v1)

> **December 2026:** the page no longer has its own renderer for these results (`src/web/email.js` and `src/web/calendar.js` were removed). It draws each result from the A2UI surface the server builds from the typed result described here (`src/result-surfaces.ts`, docs/a2ui.md). Where this document describes the page's own markup, buttons or scripts, read it as history; the typed results, the action routes and their rules are unchanged.

Status: **built (v1), read-only**. Code: `src/calendar.ts` (feed parsing: free/busy, provider event links, multi-day all-day;
calendar identity keys), `src/calendar-tools.ts` (the four chat tools), `src/calendar-results.ts` (typed results and Google
Calendar links), `src/server.ts` / `src/thread-service.ts` (views, `/calendar.js`), `src/web/calendar.js` (the page's cards),
`src/web/index.html` (`rawMessageParts`, styles). Tests: `test/calendar-results.test.ts` (plus `test/calendar.test.ts`).

This follows the email results work (docs/email-results.md, PR #45): ordinary results stay in the normal post flow for everyone,
diagnostics (tool calls) are only in the admin role's closed Details, and provider links use friendly labels that say what they
really open.

## 1. Inventory: email UX and what calendar does with it

| Email piece (main, after #45) | Where | Calendar |
|---|---|---|
| Typed results built at view time from stored tool output, never prose | `src/email-results.ts` `emailResultsOf` | **Reused pattern**: `calendarResultsOf` |
| Group (list/search) and single-message results | `email_list` → group, `email_read` → message | **Adapted**: agenda and search grouped by day; open times; a proposed event |
| Show (read one message as plain text) | `/email/show`, `email.js` | **Adapted**: "Show details" opens the event's details already in the result (no extra read, no route) |
| Quick actions pinned to the shown ids (draft reply, mark read) | `pinAction`, `/email/*` | **Not applicable** in v1: there is no calendar write; nothing to pin |
| Draft and confirmation flows (cards, confirm policy) | `email_send`, `email_mark_read`, `confirm-policy.ts` | **Deferred**: a calendar write would reuse the proposal/confirmation card path (section 5) |
| Post-action summaries and per-label links | `email-labels.ts`, mark-read outcome | **Deferred** with writes (only verified results would be reported) |
| Account binding (opaque `accountKeyOf`, stale account → no links/actions) | `email.ts`, `email-results.ts` | **Adapted**: per-calendar `calendarKeyOf` (hash of the secret address); a removed or replaced calendar → no links, named as disconnected |
| Provider links built on the server from trusted parts, labelled honestly | `gmailSearchLink`, `messageLink` | **Adapted**: Google event link only from the feed's own URL; otherwise a date view, labelled as such |
| Friendly copy, plain-language states | `email.js` | **Reused**: headings ("Today · Mon, Dec 7"), times, empty/partial/stale notices without ids |
| Admin-only diagnostics, collapsed Details; privileged cards admin-only | `src/post-details.ts` | **Reused unchanged**: calendar results are user-facing and survive `withoutDiagnostics`; calls do not |
| Task cards inside Details with an action cue | `post-details.ts`, `index.html` | **Not applicable**: calendar makes no cards |
| Browser checks at phone width, keyboard | `test/email-results.test.ts` | **Reused pattern** |

Shared chat/task renderers: `rawMessageParts` in `src/web/index.html` takes keyed parts; calendar adds its parts right after
email's, outside the Details footer. No shared renderer or email file was changed beyond that hook and the new `.calres` styles.

## 2. Tools (read-only)

| Tool | What it answers |
|---|---|
| `calendar_upcoming` | today/this week/a range, all calendars or one (`calendar`), optional `zone` |
| `calendar_search` | "when is X", by words, past and ahead |
| `calendar_free_times` | suggested open times across selected calendars (`calendars: [labels]`), duration, day hours, weekends, `zone` |
| `calendar_plan_event` | a proposed event checked for overlaps: the preview and a review handoff, never a write |

Each event in the tool output now also carries structured fields (title, start, end, last day of a multi-day all-day event,
calendar label and opaque key, busy/free/tentative, recurring, overlaps, a trusted provider URL). The model-facing `line` is
unchanged. The two listing tools' output bound is 40,000 characters (was the 8,000 default), so up to 150 events reach the page
whole; a cut output yields no card (the reply's text still answers).

**Time zones and recurrence.** Times are shown in the owner's zone (persona `zone`) or an explicit IANA `zone`. Repeating events
are expanded into instances in their own zone, so 9:00 stays 9:00 across daylight-saving changes (existing parser). All-day
events are dates, not instants, and a multi-day one shows "All day, through <last day>". A planned wall-clock time that does not
exist (skipped by a daylight-saving change) is refused with a plain message rather than moved.

**Busy/free.** From the feed: `TRANSP:TRANSPARENT` is free, `STATUS:TENTATIVE` tentative, otherwise busy (RFC 5545's default).
Open-time search and plan overlaps use the same rule (`blocksTime` in `src/calendar-tools.ts`): busy and tentative timed events
block; free ones do not; an all-day event blocks its days only when busy, so a plan on an out-of-office day reports that overlap.
Overlapping timed events are marked "overlaps" in the agenda.

**Confirmed vs apparent availability.** "Confirmed" only when every selected calendar was read fresh. Which calendars were stale
or unread is tracked by the calendar's identity (its id, reported as opaque keys), never by matching label text, and any failure
(including one while parsing a feed) makes the answer "apparent". If one could not be read
or only an older cached copy was available, the result is "Possible open times (not confirmed)" and names the calendar. Other
people's (attendees') availability is never known and every open-times result says so.

## 3. Typed results on the page

`message.calendar[]` in thread views and Assistant chunks: `kind` (`agenda`, `search`, `free`, `plan`), `key` (call id), `zone`,
`heading`, days with items (time, title, calendar, place, description, badges, `link`), slots, or the plan; `notices`
(plain-language partial/stale/disconnected/cut states), `partial`, `empty`, `capabilities` (`write: false` always).

- Never parsed from prose; built from the stored call output at view time.
- Everyone who can see the post sees the result (it is the user-facing answer). Tool calls stay admin-only, in closed Details
  (`withoutDiagnostics` is unchanged; a test checks a standard install's view has `calendar` and no `calls`).
- No internal ids: no UIDs, call arguments, feed addresses or calendar keys are shown. (The opaque key is in the stored tool
  output only, never on the page.)
- Event text is written with `textContent`; the description shows as plain text only under "Show details".
- Controls are native buttons and links with visible focus, at least 32px tall (36px for main controls), and wrap at phone width (tested at 375px).

## 4. Google Calendar links

Built on the server (`src/calendar-results.ts`), origin fixed to `https://calendar.google.com`; the page draws a link only on
that origin, in a new tab, `rel="noopener noreferrer"`.

| Link | When | Label | Carries |
|---|---|---|---|
| Event | the feed itself gives the event's Google URL: exactly `/calendar/event?eid=<token>` (`trustedEventUrl`) | "Open in Google Calendar" | the provider's own URL, unchanged |
| Day / week | a Google calendar, no trusted event URL | "Open Mon, Dec 7 in Google Calendar" / "Open week of …" | the date only |
| Handoff | a plan on a Google calendar | "Review in Google Calendar" | title, wall-clock start/end, time zone |
| none | Outlook or iCloud calendars, or a calendar no longer connected | — | the date and calendar name are shown instead |

Never guessed: event ids (Google's secret iCal feed does not include event URLs; the `eid` is not derivable from the UID without
guessing the calendar id encoding), account indexes (`authuser`, `/u/N/`), and calendar filters. Date and handoff links open in
whichever Google account the browser uses by default, and their titles say so. Fallback date links carry no event details; the
handoff carries no guests (so no invitation can follow from the link), place or description.

**Verification status:** link shapes are checked by construction and in tests. Whether Google Calendar's web UI opens them in the
intended account was **not verified against a live account** (no production calendar access in this work; synthetic fixtures only).

## 5. Scheduling: plan first, no writes

This repo connects calendars through **read-only secret iCal addresses**. There is no authorized calendar write support, so v1
does not add any: no scopes, no OAuth, no event creation.

Flow: the owner asks for times → `calendar_free_times` suggests slots (said to be suggestions) → the owner picks one →
`calendar_plan_event` returns a preview card: calendar, title, date/time, time zone, guests (listed only), "Invitations: None sent",
overlaps found, and "Not saved". On a Google calendar the card offers **Edit before review** (title, date, start, end; validated on
the page; the overlap check is not re-run and the card says so) and **Review in Google Calendar**, which opens Google's new-event
form; nothing is saved until the owner presses Save there. Other providers get the preview and a plain note.

Plans are **same-day only**: a plan whose end is on a later date (including one ending exactly at midnight), whether given by
duration, by an explicit end, or by an edit on the page, is refused with copy saying so, because the handoff and the overlap check
use the one date. A plan stored before this rule that runs past midnight is shown without a review link and says why. The edited
preview keeps the friendly "Thu, Dec 10, 11:30 AM – 12:30 PM" format.

| Action | v1 | Follow-up needs |
|---|---|---|
| Create event | handoff only | Google Calendar API OAuth with `calendar.events` (owner-approved), a `calendar_create` proposal card through the existing confirmation path showing the exact calendar, title, zone, start/end, guests and whether invitations go out (`sendUpdates`), digest-bound confirm, and reporting only the API's verified result with its `htmlLink` |
| Reschedule / edit | not supported | the same, plus the event's real id from the API and an "this occurrence / following / all" choice for recurring events |
| Cancel / delete | not supported | the same; never automatic; attendee notification choice explicit |
| RSVP | not supported | `calendar.events` scope; per-instance; explicit confirm |
| Recurring edits | not supported | instance vs series semantics from the API (`recurringEventId`) |
| Reminders | not supported | event `reminders` overrides via the API |

None of these may run automatically; each would be a confirmation card under docs/confirmations.md.

## Known limitations (v1)

- Results exist only for the reply's own calendar tool calls.
- Search matches title, place and description words only.
- Open times consider the owner's connected calendars only; working hours are one window per day.
- The edited preview's overlap check is from the original time.
- Events that run past midnight cannot be planned; create them in Google Calendar directly.
- Outlook and iCloud calendars have no provider links (their feeds give no trusted URL ORBIT validates).
- Google's iCal feed rarely includes event URLs, so most Google events get the day view, labelled as such.
