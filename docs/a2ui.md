# One description, every surface (A2UI)

Anything structured that the assistant shows you (a card that waits for your answer, a card that already ran, email results, calendar results) is described once, on the server, as an [A2UI](https://github.com/a2ui-project/a2ui) v1.0 surface. The web page, the mobile and desktop apps and the Discord channel are renderers of that same description. They do not each decide what a card says.

Code: `src/a2ui-catalog.ts` (the catalog, the check, the block list), `src/a2ui.ts` (card surfaces), `src/result-surfaces.ts` (result surfaces), `src/web/a2ui.js` (the page's renderer, used by the apps too), `src/discord-a2ui.ts` and `src/channel-cards.ts` (the channel's renderer). Tests: `test/a2ui-catalog.test.ts`, `test/discord-cards.test.ts`.

## The catalog

A surface may use only these components. `checkSurface` refuses anything else, and a refused surface is not drawn at all (never half-drawn).

| Component | Properties | Meaning |
| --- | --- | --- |
| `Card` | `child` | The frame; always the root |
| `Column` | `children` | Vertical group |
| `Row` | `children`, `justify` | Horizontal group (the button row) |
| `List` | `children`, `direction`, `collapsed` | Rows. `collapsed` asks the renderer to fold it away where it can |
| `Text` | `text`, `variant` | Markdown, but only `### heading`, `**bold**`, backslash escapes and `[label](https://…)` links. `variant: "caption"` is small supporting text |
| `Divider` | | A rule between parts |
| `Button` | `child` (its `Text` label), `variant`, `action` | Raises one named event with a context |
| `Image` | `ref`, `description` | One of the owner's stored photos, named by its photo reference (`ph_…`), never by an address or bytes. Each renderer gets the picture its own way, through a path that re-authorizes the reference every time |
| `TextField` | `name`, `label`, `value`, `kind`, `multiline`, `maxLength` | One value the owner types: `kind` is `text` (default), `date` or `time`. When a button of the same surface is pressed, the renderer adds every field's current value to the raised action as `context.fields[name]` |

Inside a `List`, a `Column` of two `Text`s whose first is a caption is a detail row: a label and its value. A list made only of detail rows is folded away as "Details" on the page; any other list (a result's rows) is shown as it is.

A picture is only ever a reference: a surface never carries an address, a file name or image data.

## How renderers stay the same

- **One block list.** `blocksOf(surface)` turns a surface into an ordered list of blocks (heading, text, caption, detail, divider) plus its buttons. The channel renderer draws from that list. The page's renderer walks the same components in the same order.
- **A conformance test.** `test/a2ui-catalog.test.ts` builds every surface the server can produce (each card kind, waiting and settled, and each kind of result), checks it against the catalog, and draws it with both renderers. It fails if the page and the channel do not show the same words in the same order, or do not offer exactly the same buttons.
- **Other people's text is literal.** Values from mail, calendars and records are escaped when the surface is built, so no renderer can turn a subject line into bold text or a link. The only links are the ones the server built (Gmail and Google Calendar addresses for the connected account), and only `https`.

## What each surface draws

| | Web page and apps | Discord |
| --- | --- | --- |
| Card waiting for your answer | The card with its two buttons | The same text, whole, with the same two buttons, for the kinds a channel may confirm (docs/discord.md). Other kinds are counted with a link to the web app |
| Card that already ran, or was refused or cancelled | The card, details folded away | One message after the reply: title, sentence and what happened; no details, no buttons |
| Card answered on another surface, or expired | Redrawn at the next refresh | Its message is rewritten at once with the stored outcome, and its buttons are removed |
| Email results, labels added, calendar results | The surfaces, with their buttons and fields. Opening the page once with `?results=classic` goes back to the page's own result renderers in that browser (`?results=a2ui` returns to the default). The surfaces are in every reply's view as `surfaces` either way | One message per result after the reply, from the surface. An email result has a "Show a message…" menu and a "Mark N unread as read" button |
| Photo galleries | Drawn by the page's own gallery viewer (the gallery surface is not sent to the page) | One message after the reply: a line per photo, and the photos themselves when the instance allows it (`discord.photos`); otherwise a line saying they are in the web app |

## Result actions

An email result's surface carries buttons when the result allows them: **Show** and **Draft reply** on each message, **Mark as read** on each unread message, and one **Mark N unread as read** for a search result. A proposed calendar event carries its title, date and times as fields with an **Update preview** button.

- A button carries only a reference: the conversation, the stored reply, the result, the account, and the message ids. Nothing else.
- The page maps each event to an owner-only route: `email_show` to `POST /email/show`, `email_draft_form` to `POST /email/draft-form`, `email_draft` to `POST /email/draft`, `email_mark_read` to `POST /email/mark-read`, `calendar_plan_preview` to `POST /calendar/plan-preview`. The email routes find the result again in the stored conversation and pin the ids to it, so a button cannot reach a message the result did not show or another account. Marking as read still goes through the confirmation policy and its card.
- **Draft reply** opens a form that is itself a surface (who is being answered, one text field, Save draft and Cancel). Opening it saves nothing. Save sends the button's own reference plus the typed text to the existing draft route: one Gmail draft, threaded under the message, never sent. The answer is a surface saying so.
- **Update preview** sends the typed title, date and times. The server answers with the new When line and Google Calendar link as a surface. It is a calculation only: no calendar is read and nothing is saved; a title or times Google Calendar would not accept are refused.
- A surface opened by a button (a message, the form, a preview) is drawn under the result with the same handler, and `surface_close` (Cancel) puts it away.
- A text field carries no authority: what is typed is checked by the route like any other input.
- **Show** answers with the message as a surface too (`surface` in the `/email/show` answer): headers, the text as plain text, and a line saying it is other people's writing. It has no buttons and never marks the message read.
- A result read from an account that is no longer the connected one has no buttons.
- **In Discord** an email result's message carries two controls, built from the same surface buttons: a menu "Show a message…" with one entry per message (by its subject), and "Mark N unread as read". Only the owner can use them, and the answer is private (only you see it).
  - Picking a message shows it privately, as plain text; it stays unread.
  - Mark as read goes through the same confirmation policy as on the page: it either runs, or leaves a confirmation card, which is then posted in the channel with its own Confirm and Cancel.
  - A control carries a random token, never a message id. What the token stands for is kept by the bot in memory for the newest 200 results, so a control from before a restart answers "ask again" and does nothing.
  - Both go through the same server code as the page's routes (`emailResultAction`), after the owner policy check: the ids are pinned to the stored result, and only a result of the Assistant conversation is accepted.
  - Draft reply, per-message Mark as read and the event preview are not offered in Discord: fields and long rows of buttons do not fit a chat message.

The page draws results from these surfaces by default. A calendar event's description is folded away under the event as "Details"; a message with no trusted Gmail link shows the exact search to paste into Gmail instead. Both modes were run in a real browser against the real server with a synthetic mailbox and calendar: Show, Draft reply, Mark as read, the event preview, and `?results=classic`.

Small differences from the page's own renderers, which remain available with `?results=classic`: an unread message is marked with a dot rather than a badge, the Gmail search is shown as text rather than a copy button, and a proposed event lists its guests and time zone only when it has them.

## Rules that do not change with the renderer

- **One action path.** A button on any surface sends only the card's id and confirm or cancel. The server decides from its own stored card and digest (`decideProposal`); nothing in a surface or a Discord message carries authority.
- **Policy is applied before rendering.** Which cards a viewer may see (admin-only execution cards, settled Gmail label-change cards) and which a channel may confirm are decided on the server. A renderer never receives what it may not show.
- **Whole or no buttons.** A card that does not fit a Discord message in full gets no buttons there. You never confirm from a surface something you could not read on it.
- **Degrade by rule.** A result longer than one Discord message is cut at a row boundary and ends with "More in the web app."; nothing is cut mid-row.

## Not done yet

- The page's own result renderers (`src/web/email.js`, `src/web/calendar.js`) are still shipped for `?results=classic` and for a reply without surfaces. Once the surface renderers have been in use for a while they can be removed, and with them the second description of a result.
- On the page, galleries are still drawn by the gallery viewer (`src/web/gallery.js`), not from the gallery surface: the viewer opens a photo large and links to where it was sent, which a surface does not describe.
- A Discord card posted before a restart is not updated when it later expires (the timer does not survive the restart); a press on it then says it expired, as before.
- Discord's container layout components are not used; surfaces are drawn as message text and buttons, which is what the confirmation flow has been tested with.
