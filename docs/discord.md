# Discord as a chat channel

An instance can take a Discord channel as a second front door to its **Assistant** conversation, the same one the web page shows. Each instance has its own bot and its own channel, and the channel has one human, the owner.

## How it behaves

- **Who it answers.** Only the owner's messages in that channel are run, and they are owner turns with the same tools, policy and storage as the web page. Messages from anyone else, from bots (itself included) and from other channels are ignored and never reach the model, as are edits, DMs and system messages. A message from someone else is logged with only the author's id.
- **Replies.** The reply posts as a Discord reply to your message. A long reply is split into ordered messages of at most 2,000 characters that, joined, are exactly the reply. Mentions in replies never ping anyone, and the channel shows "typing…" while a turn runs.
- **Order.** Turns run one at a time, in order. If the web page already has a reply running, the Discord message is refused with a note to send it again, never queued silently. The same happens in the other direction.
- **Confirmations.** Most things you ask for now run without a confirmation (docs/confirmations.md). A card that still waits is posted in the channel after the reply, with the same wording as the page and two buttons, for example "Send email" and "Don't send". Pressing one is carried out by the same code as the page's Confirm and Cancel, and the message is rewritten with what happened and loses its buttons. See "Confirmations" below for what can and cannot be answered here.
- **Photos and files.** Attached images become photos on the turn, the same as uploads on the page. They are fetched as JPEG at most 1,600 px on the long edge through Discord's media proxy, which converts PNG, WebP and HEIC. A photo still over 1 MB is refused, and at most 10 are sent per message. Small text files (up to 64 KB: .txt, .md, .csv, .json, .log, .yaml and similar) are added to the message as quoted text. Any other file is named in the reply as not read. Only Discord's own CDN hosts are fetched, and never with the bot token.
- **One conversation, whichever interface.** A turn sent from the web page or the app is shown in the channel too: your message, quoted under "You:", then the reply. The channel does not say where a message was typed (it used to mark these "From the web page"), and a busy conversation is reported as "A reply is already in progress", without a guess about where from. So the channel, the page and the app show the same conversation, in order.
- **A link for what the channel cannot do.** When something has to be done in the web app (a confirmation the channel may not answer or could not show, an outcome to check), the line links straight to the conversation there: the instance's address with `#assistant` (the persona's `url`, or `http://<HOST>:<port>/`). With no address known it says "the web page". A refusal from the server that names the web page gets the same link added.
- **Alerts.** With no webhook installed, notifications (a part going down, a job finishing) are posted in the channel by the bot. Quiet hours apply as they do for the webhook. ORBIT keeps its webhook if one is installed.

## Confirmations

Code: `src/channel-cards.ts` (the card as channel text and buttons, from its A2UI description), `src/discord.ts` (`postCard`, `pressed`), `src/server.ts` (`channelDecide`, `decideProposal`). Tests: `test/discord-cards.test.ts`.

- **What gets buttons here.** Job launches and steers, protected vault edits, Gmail labels, mark-as-read and sending an email. Under the default confirmation policy most of these already run without a card; a card appears when the policy asks (a duplicate-looking launch, the launch limit, automatic runs turned off) and always for an email.
- **What never does.** Server, host and workspace operations (restart, deploy, rollback, config, OS updates, reboot, Funnel, workspace writes and commands). They wait on the web page, and the reply says how many are waiting there, as before. A Discord account is a different identity check from the page's.
- **Only what you can read in full.** A card whose content does not fit a Discord message unclipped (a field over 1,200 characters, or the whole card over 1,900) gets no buttons here and waits on the web page. You never confirm from Discord something you could not read there.
- **Who can press.** Only the owner, in the configured channel. Anyone else gets a private "Only the owner of this channel can answer that." and nothing changes.
- **Once.** The first press is answered at once by updating the card's message: its buttons are disabled and it says the decision is in progress. The decision then runs once, in order behind any turn in progress, and the message is rewritten with the result and loses its buttons. Another press while it runs gets a private "In progress" answer; a press on a card already answered gets a private "Already answered" and the card keeps its result. A press on a card the server no longer waits on (answered on the web page, answered before an ORBIT restart, or expired) is answered from the server's record at once and never decided, claimed or sent again: if the card message still shows live buttons (it was answered elsewhere), the press's own acknowledgement rewrites it with the stored outcome ("Already sent", "Already cancelled", "Expired") and removes the buttons; if the message already shows its result, that result is left exactly as it is and the stored outcome is said privately. A press naming a card that is not this conversation's, or one confirmed on the web page only, is refused privately and no message is rewritten. The same interaction delivered twice by the gateway is answered once. A card that was confirmed but has no result on record yet (it is still running, or ORBIT stopped part-way) is reported as in progress or unknown, with where to check; "not sent" and "did not complete" are said only for a recorded failure. A press that changed nothing on the server (a refusal, or a failure before the card was claimed) is not an answer: the card keeps its buttons, says it is still waiting, and the next press asks the server again.
- **What the result says.** For an email, "Sent" appears only when Gmail's acceptance was recorded (that is not proof of delivery). A send whose handover got no answer says the outcome is unknown, and a refused one says it was not sent; neither is retried. If Discord cannot be updated after the decision, the result is posted as a new message; the action is never run again because of a Discord failure.
- **What a button carries.** Only the card's id and confirm or cancel. What runs is decided by the server from its own stored card and its digest, never by anything in the Discord message.
- **Not yet.** A card answered on the web page keeps its buttons in Discord until someone presses one (the press then says it was already answered).

No new bot permission or scope is needed; button presses arrive on the connection the bot already has.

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

Implementation: `src/discord.ts`. It uses Gateway v10 over Node's built-in WebSocket and REST over fetch, with no dependency. Tests: `test/discord.test.ts`.
