# Discord as a chat channel

An instance can take a Discord channel as a second front door to its **Assistant**. Each instance has its own bot and its own channel, and the channel has one human, the owner. The channel is meant to read as an ordinary Discord chat with an assistant that shows its work: you write, it types, it answers.

## How it behaves

- **Who it answers.** Only the owner's messages in that channel are run, and they are owner turns with the same tools, policy and storage as the web page. Messages from anyone else, from bots (itself included) and from other channels are ignored and never reach the model, as are edits, DMs and system messages. A message from someone else is logged with only the author's id.
- **Replies.** The reply is the next message in the channel. It is posted as a Discord reply (quoting your message) only when something else arrived in between, for example when you wrote a second message while the first was still being answered. Mentions in replies never ping anyone.
- **While it works.** The channel shows "typing…" for as long as a turn runs. When the turn uses tools, one small status message appears after the first tool call finishes and is edited in place (at most once every 1.5 s), never one message per step. It is sent silently. When the turn ends it becomes the turn's trace, and the reply follows as a new message, so the reply notifies like any chat message:
  - on the admin install: `⏳ Working… · 3 steps` with the last tool names, ending as `🔧 3 steps: email_search ×2 · ✗ calendar_events` (✗ marks a tool with a failed call);
  - on a standard install: `⏳ Working… · 3 steps`, ending as `✓ 3 steps`. Tool names are diagnostics that only the admin role sees on the web page (`src/post-details.ts`), and the same rule applies here.
  A turn that uses no tools shows typing and then the reply, nothing else. Tool calls are reported as they finish, not as they start.
- **Long replies and Markdown.** A long reply is split into ordered messages of at most 2,000 characters, at a paragraph or line break. A code block that crosses a split is closed in one message and reopened with its language in the next, so each message renders by itself; apart from those added fence lines nothing is dropped or repeated. Discord renders most Markdown (bold, italics, headings to three levels, lists, quotes, code blocks, links, small text), but not tables, horizontal rules, images or task boxes. Those are rewritten so nothing is shown raw:
  - **A table** becomes one line per row. Two columns read as `**alpha** — 2`, under one small line naming the columns. Three or four columns read as `**#54** · Status: merged · Owner: Rai`: each cell carries its column's name, and empty cells are left out. Bold and links inside cells keep working. Only a table of five or more columns stays a table, as an aligned code block, because a list would lose the comparison across columns.
  - A `####` (or deeper) heading becomes a bold line, a horizontal rule an empty line, an image a link to it, a task box `☐` or `☑`, and `<br>` a line break.
  - Text inside code blocks is never changed. Code: `src/discord-format.ts`.
- **Order.** Turns run one at a time, in order. If a reply is already running somewhere else (typed in the web app, or a task turn), the Discord message waits for it, with "typing…" showing, for up to a minute (20 tries, 3 s apart). Only if it is still busy then is the message refused with "Another reply is still running… Send it again in a moment."; it is never queued silently beyond that.
- **Errors.** A turn that fails posts `⚠️` and the error after whatever reply text exists. A turn that produced nothing posts "(No reply came back.)".
- **Confirmations.** Most things you ask for run without a confirmation (docs/confirmations.md). A card that still waits is posted in the channel after the reply, with the same wording as the page and two buttons, for example "Send email" and "Don't send". See "Confirmations" below for what can and cannot be answered here.
- **Photos and files.** Attached images become photos on the turn, the same as uploads on the page. They are fetched as JPEG at most 1,600 px on the long edge through Discord's media proxy, which converts PNG, WebP and HEIC. A photo still over 1 MB is refused, and at most 10 are sent per message. Small text files (up to 64 KB: .txt, .md, .csv, .json, .log, .yaml and similar) are added to the message as quoted text. Any other file is named in the reply as not read. Only Discord's own CDN hosts are fetched, and never with the bot token.
- **What needs the web app.** A confirmation the channel may not answer is announced with one line ("1 proposal is waiting for your confirmation on the web page. Nothing has run yet.") and, when the instance's address is `https://` with a real host name, a link button "Open the web app" that opens the conversation there (the persona's `url` with `#assistant`). A link button carries no id and sends nothing to the bot. With another kind of address (for example `http://<HOST>:<port>/`), or if Discord refuses the button, the address is written in the line instead. Nothing else in the channel names the web app.

## One conversation on every surface

- **One conversation per instance.** The Discord channel, the web page and the mobile app show the same Assistant conversation from the instance's store. A message typed on one is a message on all of them, with nothing shown about where it was typed.
- **Discord to web and app.** A turn from the channel is stored as an ordinary owner message and reply; the page and the app show it at their next refresh, like a message from another tab.
- **Web and app to Discord, as it happens.** When a turn starts on the web page or in the app, the channel shows your message at once, then "typing…", the same status message as for a Discord turn, and the reply when it is done, with its cards and buttons. All of it is sent silently: you are reading it where you typed it.
- **Your message under your name.** A bot cannot post as a person, so your message goes through a webhook the bot keeps in the channel (named "<instance> conversation"), with your Discord display name and picture. It reads as your own message; Discord marks it "APP". The name and picture come from your last message in the channel, or from Discord's user lookup. This needs the **Manage Webhooks** permission for the bot in that channel. Without it the bot posts your text itself, as a quote, and logs `mirror_webhook_unavailable` once.
- **A mirrored message never runs a turn.** Anything a webhook posts (`webhook_id` on the message), like anything a bot posts, is ignored by the bot whatever its author field says, so showing your message in the channel cannot start a second turn.
- **Photos you send on the web or in the app.** By default they are counted under your message ("📷 2 photos") and not uploaded. With `discord.photos` set to `true` they are attached to your message in Discord, up to ten, under your name like the text. They are read from the instance's photo store only then, named by position (`photo-1.jpg`), and sent silently. A photo that cannot be attached is counted ("1 photo more in the web app"). Without the webhook the bot attaches them to its quote of your message; if Discord refuses the upload, the count is shown instead.
- **Where a message was typed** is kept on the stored message as `origin` (`web` for the page and the app, which use the same route; `discord` for the channel). It is a record only; no surface displays it. Messages from before this change have none.
- **Nothing starts a fresh conversation.** The Assistant conversation has no "new thread": older turns are rolled into summaries (docs/assistant.md), so context is kept without you managing it. There is no reset command in Discord.
- **What is not shared.** Chat threads and task sessions of the web app are separate conversations and are never shown in Discord. Turns ORBIT starts itself (a supervisor wake) are not shown in the channel. A Discord thread under the channel, or a DM to the bot, is ignored.
- `discord.mirrorWeb: false` stops showing web and app turns in the channel. The conversation stays shared either way.

## Notifications

Notifications (a part going down, a job finishing, a PR ready) used to be posted into the chat channel, all of them. Now the rule depends on whether they would land in the conversation:

| Where the notification sink posts | Default | Urgent | Not urgent |
| --- | --- | --- | --- |
| The chat channel (the bot with no `notificationsChannelId`, or a webhook that Discord says posts in the chat channel) | `urgent` | Posted, labelled **Needs attention** | Not posted to Discord. Listed in the web app's notifications panel and by `/notifications` |
| A channel of their own (`notificationsChannelId`, or a webhook in another channel), or the instance has no chat channel | `all` | Posted, labelled **Needs attention** | Posted silently (no push or desktop notification), labelled "Notification" |

- **Urgent** is what the platform already marks urgent: a part that is down, a job that finished in any state but done, a PR that needs you after the auto-fix limit, a research bootstrap failure, results of server and host operations, and similar. Everything else is not urgent: a job that finished done, "PR ready", review results, a part that is live again, integrations changes, quiet jobs.
- **Nothing is dropped.** Every notification is stored and listed in the web app whatever this setting says. One that is kept out of Discord is recorded on the note as `notPushed` (not a delivery receipt, not a failure), and a job's alert line says "not posted to Discord by the notification setting".
- **`/notifications`.** A slash command in the channel's server. The answer is ephemeral: only you see it, and it is not a message in the channel. It lists what the web panel lists (not dismissed), newest first, with relative times. It only reads; it never runs a turn. Only the owner gets the list. The bot registers the command by itself for the channel's server when it connects; no new permission is needed, because the `bot` scope includes `applications.commands`.
- **Modes.** `discord.notifications`: `urgent` (urgent ones only), `all` (everything; non-urgent ones silently) or `off` (nothing is posted to Discord, urgent ones included: they are then only in the web app and `/notifications`). Unset means the default in the table.
- **Labels and silence.** Every notification message starts with one label line so it never reads as part of the conversation. Silent messages use Discord's `SUPPRESS_NOTIFICATIONS` message flag. Urgent ones are never silent.
- **Webhook or bot.** A webhook, when installed (ORBIT), still wins over the bot, and it posts wherever it was created: to move ORBIT's notifications, create the webhook in another channel and install its URL. The server asks Discord which channel the webhook posts in (a GET on the webhook's own URL). Until that answer is known, urgent notifications are posted and the others wait; nothing is skipped on a guess. `notificationsChannelId` moves the bot's notifications only.
- Quiet hours (23:00-08:00 Pacific) hold non-urgent notifications as before, and notes older than a day are never pushed.

## Settings

Optional, in `persona.json` under `discord`, or by environment variable (which wins):

| Setting | Values | Default |
| --- | --- | --- |
| `notifications` / `ORBIT_DISCORD_NOTIFICATIONS` | `urgent`, `all`, `off` | `urgent` in the chat channel, `all` in a channel of their own |
| `notificationsChannelId` / `ORBIT_DISCORD_NOTIFICATIONS_CHANNEL` | a channel id (string) the bot can post in | none: the chat channel |
| `mirrorWeb` / `ORBIT_DISCORD_MIRROR_WEB` | `true` / `false` (`on` / `off` in the environment) | `true` |
| `photos` / `ORBIT_DISCORD_PHOTOS` | `true` / `false` (`on` / `off` in the environment) | `false`: neither photos the assistant shows nor photos you send on the web or app are uploaded to Discord |

A bad value in `persona.json` stops startup with the reason, like the other persona settings; a bad environment value is logged (`discord_settings`) and ignored. The notify port's status line says which mode is in force and where notifications are posted.

## Cards and results after a reply

Everything structured comes from one A2UI description per card or result, the same one the web page draws (docs/a2ui.md).

- **A card that already ran.** Most actions run without asking. The page shows the settled card under the reply; the channel shows it too, as one silent message after the reply: its title, its sentence and what happened ("Job started. Done for you, no click needed…"). Details stay folded away and there is nothing to press. Admin-only execution cards go only to the admin install, and a settled Gmail label-change card is never sent to a channel, as before.
- **Results.** Email results, the labels a reply added and calendar results follow the reply as one silent message each: senders, subjects and times as the page lists them, with the same "Open in Gmail" and calendar links. A result too long for one message is cut at a row boundary and ends with "More in the web app.". An email result's message has a "Show a message…" menu and a "Mark N unread as read" button: picking a message shows it to you privately and leaves it unread; marking as read runs through the confirmation policy and, when that asks, posts the confirmation card here. Drafting a reply is on the page only (docs/a2ui.md "Result actions").
- **Photos.** When the assistant shows you photos (a gallery under the reply on the page), the channel gets one message after the reply with a line per photo: its caption and when it was sent. By default that message ends with "The photos are shown in the web app." and no photo leaves the instance. With `discord.photos` set to `true`, the photos are uploaded with that message, up to ten:
  - Each photo is read through the server at that moment, which checks again that the conversation may see it. One that is gone or no longer visible is left out and counted ("1 more in the web app.").
  - Files are named by position (`photo-1.jpg`); the caption is the alt text. No photo reference, title or path is in a name or in the text.
  - The message is silent and pings no one. If Discord refuses the upload (the bot needs Attach Files), the line is posted instead and `gallery_upload_failed` is logged.
  - The same setting covers photos you send from the web or the app (see "One conversation on every surface").
  - Turning this on sends your stored photos to Discord, where they stay under Discord's terms and are visible to anyone who can read the channel. Deleting a photo in ORBIT does not delete a copy already posted there.
- At most eight such messages follow one reply.

## Confirmations

Code: `src/channel-cards.ts` (the card as channel text and buttons, from its A2UI description), `src/discord.ts` (`postCard`, `pressed`), `src/server.ts` (`channelDecide`, `decideProposal`). Tests: `test/discord-cards.test.ts`.

- **What gets buttons here.** Job launches and steers, protected vault edits, Gmail labels, mark-as-read and sending an email. Under the default confirmation policy most of these already run without a card; a card appears when the policy asks (a duplicate-looking launch, the launch limit, automatic runs turned off) and always for an email.
- **What never does.** Server, host and workspace operations (restart, deploy, rollback, config, OS updates, reboot, Funnel, workspace writes and commands). They wait on the web page, and the reply says how many are waiting there, with the link button described above. A Discord account is a different identity check from the page's.
- **Only what you can read in full.** A card whose content does not fit a Discord message unclipped (a field over 1,200 characters, or the whole card over 1,900) gets no buttons here and waits on the web page. You never confirm from Discord something you could not read there.
- **Who can press.** Only the owner, in the configured channel. Anyone else gets a private "Only the owner of this channel can answer that." and nothing changes.
- **Once.** The first press is answered at once by updating the card's message: its buttons are disabled and it says the decision is in progress. The decision then runs once, in order behind any turn in progress, and the message is rewritten with the result and loses its buttons. Another press while it runs gets a private "In progress" answer; a press on a card already answered gets a private "Already answered" and the card keeps its result. A press on a card the server no longer waits on (answered on the web page, answered before an ORBIT restart, or expired) is answered from the server's record at once and never decided, claimed or sent again: if the card message still shows live buttons (it was answered elsewhere), the press's own acknowledgement rewrites it with the stored outcome ("Already sent", "Already cancelled", "Expired") and removes the buttons; if the message already shows its result, that result is left exactly as it is and the stored outcome is said privately. A press naming a card that is not this conversation's, or one confirmed on the web page only, is refused privately and no message is rewritten. The same interaction delivered twice by the gateway is answered once. A card that was confirmed but has no result on record yet (it is still running, or ORBIT stopped part-way) is reported as in progress or unknown, with where to check; "not sent" and "did not complete" are said only for a recorded failure. A press that changed nothing on the server (a refusal, or a failure before the card was claimed) is not an answer: the card keeps its buttons, says it is still waiting, and the next press asks the server again.
- **What the result says.** For an email, "Sent" appears only when Gmail's acceptance was recorded (that is not proof of delivery). A send whose handover got no answer says the outcome is unknown, and a refused one says it was not sent; neither is retried. If Discord cannot be updated after the decision, the result is posted as a new message; the action is never run again because of a Discord failure.
- **What a button carries.** Only the card's id and confirm or cancel. What runs is decided by the server from its own stored card and its digest, never by anything in the Discord message.
- **Answered somewhere else.** A card answered on the web page or in the app is rewritten in Discord at once with what happened, and loses its buttons; nobody has to press anything. The bot remembers which message shows which card across restarts (ids only, the newest 300). A card that expires unanswered is rewritten the same way when it stops waiting ("This expired before it was answered"), unless the bot restarted in between; then a press on it says it expired.

No new bot permission or scope is needed; button presses, menu picks and slash commands arrive on the connection the bot already has.

## Configuration

All three settings are needed:

| Setting | Where |
| --- | --- |
| Bot token | systemd credential `<persona id>.discord-bot`, at `/etc/credstore/<id>.discord-bot` (root, 0600). ORBIT's unit imports `orbit.*`; `deploy/install-instance.sh` gives other instances `ImportCredential=<id>.*`. |
| Channel | `persona.json` → `discord.channelId` (a string), or `ORBIT_DISCORD_CHANNEL` |
| Owner | `persona.json` → `discord.ownerUserId` (a string), or `ORBIT_DISCORD_OWNER` |

- **Nothing set:** Discord is off, has no port, and the `channel` line says it isn't configured.
- **Partly set or invalid:** the `discord` port is `down` with what's missing, so the watch reports it.
- **Discord refuses the token, or Message Content Intent is off (close 4014):** the port is `down` with the fix, and the bot does not retry until a restart.
- **A dropped connection** resumes the same session, backing off up to 60 s, and is `degraded` meanwhile.

## Creating the bot

1. In the Discord developer portal, create a **New Application**.
2. On the **Bot** tab:
   - Set the name and avatar.
   - Turn **Public Bot** off.
   - Turn **Message Content Intent** on.
   - **Reset Token** and copy the token.
3. In the **OAuth2 URL Generator**, choose scope `bot` with the permissions View Channels, Send Messages, Read Message History, Add Reactions, Attach Files and Manage Webhooks (for showing your web and app messages under your name; an existing bot can be given it on the channel's Permissions page). Open the URL to add the bot to the server, and add it to the channel if the channel is private.
4. On the host, run `sudo sh -c 'umask 077; cat > /etc/credstore/<id>.discord-bot'`, paste the token, then press Ctrl-D. Restart the service.

Only one process may use a bot token. Another program connected with the same token would also receive the owner's messages and answer them.

Implementation: `src/discord.ts`, `src/discord-format.ts`, and `src/notify.ts` (`notificationRoute`). It uses Gateway v10 over Node's built-in WebSocket and REST over fetch, with no dependency. Tests: `test/discord.test.ts`, `test/discord-cards.test.ts`, `test/discord-notifications.test.ts`.

## Checked against Discord's documentation, and not checked live

Checked in Discord's developer documentation (December 2026): 2,000 characters per message; `SUPPRESS_NOTIFICATIONS` (`1 << 12`) may be set on Create Message and on Execute Webhook; Get Webhook with Token needs no other authentication and returns `channel_id`; the typing indicator lasts 10 seconds; a bot may edit the content and components of its own message; link buttons (style 5) take a `url`, no `custom_id`, and send no interaction; interaction answers of type 4 with flag 64 are ephemeral; guild commands are registered with a bulk PUT, update at once, and need `applications.commands`, which the `bot` scope includes; `INTERACTION_CREATE` is delivered whatever the intents.

Also checked for mirroring: Create Webhook and Get Channel Webhooks need Manage Webhooks; a webhook name may not contain "clyde" or "discord"; Execute Webhook takes `username` and `avatar_url` overrides and `wait=true` returns the message; a message a webhook posted carries `webhook_id`, and its author is the webhook.

Not stated there, and relied on: that an edit does not notify, which Markdown a chat message renders (headings, `-#` small text, code blocks), and that Get Channel returns `guild_id` (if it does not, the command is registered from the `guild_id` of the owner's next message instead).

None of this has been run against a live bot. The tests use fakes shaped like Discord's gateway events and REST answers. Manual checks after a deploy:

1. Write "hi". Expect typing, then a plain message (not a quoted reply), and no status message.
2. Ask for something that uses tools (for example "what's on my calendar today and any unread email?"). Expect one small grey status line that changes in place and ends as the trace, then the reply as a new message. The status line must not trigger a phone notification; the reply should.
3. Ask for a long answer with a code block of 100+ lines and a table. Expect several messages, each with its code block rendered, and the table as a code block.
4. Write two messages quickly. The second reply should quote the second message.
5. On ORBIT, ask it to propose a restart. Expect the "waiting for your confirmation on the web page" line with an "Open the web app" button that opens the Assistant page, and no Confirm button. Then do not confirm it unless you want the restart.
6. Ask for something that posts a card with buttons (an email send if switched on). Confirm works as before.
7. Type `/notifications`. Expect the command to be offered, and a list only you can see. If the command is not offered, look for `commands_not_registered` in the service log.
8. Send a non-urgent test notification from the web app (or wait for a job to finish done). Expect nothing in the chat channel, and the note in the web panel and `/notifications`. An urgent one (stop a part, or `POST /notifications` with `urgent: true`) should appear labelled **Needs attention**.
9. Give the bot Manage Webhooks on the channel, then type something in the web app's Assistant (and in the mobile app). Expect your message in Discord at once under your own name and picture (marked APP), typing, then the reply, none of it buzzing your phone. Without the permission, expect your text as a quote posted by the bot and `mirror_webhook_unavailable` in the log. Then write in Discord and check the web page and the app show it.
10. `curl -s localhost:<port>/status` and read the `notify` line: it names the mode and whether the sink posts in the chat channel.
