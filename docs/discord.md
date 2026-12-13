# Discord as a chat channel

An instance can take a Discord channel as a second front door to its **Assistant**. Each instance has its own bot and its own channel, and the channel has one human, the owner. The channel is meant to read as an ordinary Discord chat with an assistant that shows its work: you write, it types, it answers.

## How it behaves

- **Who it answers.** Only the owner's messages in that channel are run, and they are owner turns with the same tools, policy and storage as the web page. Messages from anyone else, from bots (itself included) and from other channels are ignored and never reach the model, as are edits, DMs and system messages. A message from someone else is logged with only the author's id.
- **Replies.** The reply is the next message in the channel. It is posted as a Discord reply (quoting your message) only when something else arrived in between, for example when you wrote a second message while the first was still being answered. Mentions in replies never ping anyone.
- **While it works.** The channel shows "typing…" for as long as a turn runs. When the turn uses tools, one small status message appears after the first tool call finishes and is edited in place (at most once every 1.5 s), never one message per step. It is sent silently. When the turn ends it becomes the turn's trace, and the reply follows as a new message, so the reply notifies like any chat message:
  - on the admin install: `⏳ Working… · 3 steps` with the last tool names, ending as `🔧 3 steps: email_search ×2 · ✗ calendar_events` (✗ marks a tool with a failed call);
  - on a standard install: `⏳ Working… · 3 steps`, ending as `✓ 3 steps`. Tool names are diagnostics that only the admin role sees on the web page (`src/post-details.ts`), and the same rule applies here.
  A turn that uses no tools shows typing and then the reply, nothing else. Tool calls are reported as they finish, not as they start.
- **Long replies and Markdown.** A long reply is split into ordered messages of at most 2,000 characters, at a paragraph or line break. A code block that crosses a split is closed in one message and reopened with its language in the next, so each message renders by itself; apart from those added fence lines nothing is dropped or repeated. Discord has no tables and only three heading levels, so a Markdown table is sent as an aligned code block and a `####` (or deeper) heading as a bold line. Text inside code blocks is never changed. Code: `src/discord-format.ts`.
- **Order.** Turns run one at a time, in order. If a reply is already running somewhere else (typed in the web app, or a task turn), the Discord message waits for it, with "typing…" showing, for up to a minute (20 tries, 3 s apart). Only if it is still busy then is the message refused with "Another reply is still running… Send it again in a moment."; it is never queued silently beyond that.
- **Errors.** A turn that fails posts `⚠️` and the error after whatever reply text exists. A turn that produced nothing posts "(No reply came back.)".
- **Confirmations.** Most things you ask for run without a confirmation (docs/confirmations.md). A card that still waits is posted in the channel after the reply, with the same wording as the page and two buttons, for example "Send email" and "Don't send". See "Confirmations" below for what can and cannot be answered here.
- **Photos and files.** Attached images become photos on the turn, the same as uploads on the page. They are fetched as JPEG at most 1,600 px on the long edge through Discord's media proxy, which converts PNG, WebP and HEIC. A photo still over 1 MB is refused, and at most 10 are sent per message. Small text files (up to 64 KB: .txt, .md, .csv, .json, .log, .yaml and similar) are added to the message as quoted text. Any other file is named in the reply as not read. Only Discord's own CDN hosts are fetched, and never with the bot token.
- **What needs the web app.** A confirmation the channel may not answer is announced with one line ("1 proposal is waiting for your confirmation on the web page. Nothing has run yet.") and, when the instance's address is `https://` with a real host name, a link button "Open the web app" that opens the conversation there (the persona's `url` with `#assistant`). A link button carries no id and sends nothing to the bot. With another kind of address (for example `http://<HOST>:<port>/`), or if Discord refuses the button, the address is written in the line instead. Nothing else in the channel names the web app.

## The conversation, and what starts a new one

- **One conversation per instance.** The channel and the web app's Assistant are the same conversation in the instance's store: what you say in Discord is context on the web and the other way round. This is deliberate: there is one owner and one assistant, and it should not forget in one place what you told it in the other.
- **Nothing starts a fresh conversation.** The Assistant conversation has no "new thread": older turns are rolled into summaries (docs/assistant.md), so context is kept without you managing it. There is no reset command in Discord.
- **Web turns are not shown in the channel.** By default a turn typed in the web app is not copied into Discord: the channel shows only what was said in the channel. (Until this change every web turn was posted here as a quoted "**You:**" message and the reply.) The assistant still knows about those turns. Set `discord.mirrorWeb` to `true` to get the old behaviour back.
- **Chat threads and task sessions** of the web app are never shown in Discord and cannot be continued from it.
- **Discord threads and DMs** are not used: a message in a Discord thread under the channel, or a DM to the bot, is ignored.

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
| `mirrorWeb` / `ORBIT_DISCORD_MIRROR_WEB` | `true` / `false` (`on` / `off` in the environment) | `false` |

A bad value in `persona.json` stops startup with the reason, like the other persona settings; a bad environment value is logged (`discord_settings`) and ignored. The notify port's status line says which mode is in force and where notifications are posted.

## Confirmations

Code: `src/channel-cards.ts` (the card as channel text and buttons, from its A2UI description), `src/discord.ts` (`postCard`, `pressed`), `src/server.ts` (`channelDecide`, `decideProposal`). Tests: `test/discord-cards.test.ts`.

- **What gets buttons here.** Job launches and steers, protected vault edits, Gmail labels, mark-as-read and sending an email. Under the default confirmation policy most of these already run without a card; a card appears when the policy asks (a duplicate-looking launch, the launch limit, automatic runs turned off) and always for an email.
- **What never does.** Server, host and workspace operations (restart, deploy, rollback, config, OS updates, reboot, Funnel, workspace writes and commands). They wait on the web page, and the reply says how many are waiting there, with the link button described above. A Discord account is a different identity check from the page's.
- **Only what you can read in full.** A card whose content does not fit a Discord message unclipped (a field over 1,200 characters, or the whole card over 1,900) gets no buttons here and waits on the web page. You never confirm from Discord something you could not read there.
- **Who can press.** Only the owner, in the configured channel. Anyone else gets a private "Only the owner of this channel can answer that." and nothing changes.
- **Once.** The first press is answered at once by updating the card's message: its buttons are disabled and it says the decision is in progress. The decision then runs once, in order behind any turn in progress, and the message is rewritten with the result and loses its buttons. Another press while it runs gets a private "In progress" answer; a press on a card already answered gets a private "Already answered" and the card keeps its result. A press on a card the server no longer waits on (answered on the web page, answered before an ORBIT restart, or expired) is answered from the server's record at once and never decided, claimed or sent again: if the card message still shows live buttons (it was answered elsewhere), the press's own acknowledgement rewrites it with the stored outcome ("Already sent", "Already cancelled", "Expired") and removes the buttons; if the message already shows its result, that result is left exactly as it is and the stored outcome is said privately. A press naming a card that is not this conversation's, or one confirmed on the web page only, is refused privately and no message is rewritten. The same interaction delivered twice by the gateway is answered once. A card that was confirmed but has no result on record yet (it is still running, or ORBIT stopped part-way) is reported as in progress or unknown, with where to check; "not sent" and "did not complete" are said only for a recorded failure. A press that changed nothing on the server (a refusal, or a failure before the card was claimed) is not an answer: the card keeps its buttons, says it is still waiting, and the next press asks the server again.
- **What the result says.** For an email, "Sent" appears only when Gmail's acceptance was recorded (that is not proof of delivery). A send whose handover got no answer says the outcome is unknown, and a refused one says it was not sent; neither is retried. If Discord cannot be updated after the decision, the result is posted as a new message; the action is never run again because of a Discord failure.
- **What a button carries.** Only the card's id and confirm or cancel. What runs is decided by the server from its own stored card and its digest, never by anything in the Discord message.
- **Not yet.** A card answered on the web page keeps its buttons in Discord until someone presses one (the press then says it was already answered).

No new bot permission or scope is needed; button presses and slash commands arrive on the connection the bot already has.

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
3. In the **OAuth2 URL Generator**, choose scope `bot` with the permissions View Channels, Send Messages, Read Message History, Add Reactions and Attach Files. Open the URL to add the bot to the server, and add it to the channel if the channel is private.
4. On the host, run `sudo sh -c 'umask 077; cat > /etc/credstore/<id>.discord-bot'`, paste the token, then press Ctrl-D. Restart the service.

Only one process may use a bot token. Another program connected with the same token would also receive the owner's messages and answer them.

Implementation: `src/discord.ts`, `src/discord-format.ts`, and `src/notify.ts` (`notificationRoute`). It uses Gateway v10 over Node's built-in WebSocket and REST over fetch, with no dependency. Tests: `test/discord.test.ts`, `test/discord-cards.test.ts`, `test/discord-notifications.test.ts`.

## Checked against Discord's documentation, and not checked live

Checked in Discord's developer documentation (December 2026): 2,000 characters per message; `SUPPRESS_NOTIFICATIONS` (`1 << 12`) may be set on Create Message and on Execute Webhook; Get Webhook with Token needs no other authentication and returns `channel_id`; the typing indicator lasts 10 seconds; a bot may edit the content and components of its own message; link buttons (style 5) take a `url`, no `custom_id`, and send no interaction; interaction answers of type 4 with flag 64 are ephemeral; guild commands are registered with a bulk PUT, update at once, and need `applications.commands`, which the `bot` scope includes; `INTERACTION_CREATE` is delivered whatever the intents.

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
9. Type something in the web app's Assistant. Expect nothing in Discord, and that a following Discord message still knows what was said.
10. `curl -s localhost:<port>/status` and read the `notify` line: it names the mode and whether the sink posts in the chat channel.
