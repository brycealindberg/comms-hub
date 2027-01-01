# Channel matrix

Choose a transport before enabling a channel. **WhatsApp, Instagram and Slack use unofficial bridges that can put your account at risk.** Review the provider's terms of service and your workspace rules first. Even a read-only bridge may hold a session with full access. Keep one writer per account.

[Quickstart](../README.md#quickstart) · [Channel setup](integrations.md#modular-channel-selection) · [Example configuration](../comms.config.example.json) · [CommsKit migration](migrating-from-comms-kit.md)

## Connections and evidence

**Offline** means the Hub implementation has been checked against code and local tests with fake transports. **Experimental** means live behavior still needs confirmation, especially for new adapters and alternative backends. **Live-verified** would require evidence of the named operation on a real account through this Hub transport. No such claim is made here. [CommsKit's live checks](https://github.com/brycealindberg/comms-kit#what-was-tested-and-what-was-not) cover a separate Python implementation.

| Channel | Transport | API status | Verification | Before connecting |
| --- | --- | --- | --- | --- |
| WhatsApp | `wa-shim` HTTP or Matrix with mautrix-whatsapp | Unofficial bridge | Offline | A linked number can be banned. The bridge handles private messages. |
| Slack | HTTP session bridge | Unofficial bridge | Offline | Acts as the signed-in user. Get workspace approval first. Session automation may violate terms or cause suspension. |
| Gmail | Gmail REST with OAuth per mailbox | Official API | Offline | Limit OAuth scopes, respect quotas and check which mailbox will send. |
| iMessage | Mac Edge with `imsg` or `imessage-rs` over HTTP | Local macOS access or private daemon | Offline / experimental daemon | Protect the Mac and its Messages database. Full Disk Access is a broad permission. Apple offers no public iMessage automation API. |
| Instagram | Matrix with a signed-in Instagram bridge | Unofficial bridge | Experimental | Automation can trigger challenges, restrictions or permanent account loss. Pacing cannot prevent a ban. |
| Upwork | MCP command bridge, HTTP bridge or separate edge worker | Bridge to room and story tools | Offline | Confirm that your account permits the integration. Follow platform rules for automation and client contact. |
| Calls | Local JSONL, HTTP feed or inbound webhook | Local or supplied feed | Offline | Import only transcripts you may store. Check recording consent and retention rules. Hub does no recording. |
| Instantly | Email API v2 | Official API | Experimental | Replies go to real leads. Respect opt-outs and sending limits. |
| Telegram | Bot API polling or inbound updates, optional HTTP bridge | Official bot API or custom bridge | Experimental | Check bot privacy settings and bridge permissions. Spam can lead to restrictions. |
| Google Chat | Google Chat REST with a user access token | Official API | Experimental | Workspace permissions and scopes apply. Refresh the token outside Hub. |
| Chatwoot | Application API with an agent token | Official API | Experimental | Check the account and conversation. A public reply reaches the customer. |

## What the Hub can do

**Read** means ingest messages or transcripts. **Send**, **Media** and **Voice** mean outgoing text, files and voice notes respectively. Reactions, edits and deletes are also outbound actions. **Replies** describes what gets targeted. **Mark read** means updating the provider. Hub can clear its own unread count locally even where the provider column says No.

| Adapter ID | Transport | Read | Send | Media | Voice | Reactions | Edit | Delete | Replies | Mark read |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `whatsapp` | wa-shim | Yes | Yes | No | Voice endpoints | No | No | No | Voice only | No |
| `whatsapp` | Matrix | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Quote | Seen only |
| `slack` | Session bridge | Yes | Yes | Main chat | No | Bridge | Bridge | Bridge | Thread | No |
| `gmail` | OAuth | Yes | Yes | Yes | No | No | No | No | Reply / all | Yes |
| `imessage` | Mac Edge | Yes | Yes | Yes | No | No | No | No | No quote | No |
| `imessage` | imessage-rs | Yes | Yes | No | No | No | No | No | No quote | No |
| `instagram` | Matrix | Yes | Yes | One file | Yes | Yes | Yes | Yes | Quote | No |
| `upwork` | Bridge / edge | Yes | Yes | No | No | No | No | No | Room only | No |
| `calls` | Feed | Yes | No | No | No | No | No | No | No | No |
| `instantly` | API | Yes | Reply only | No | No | No | No | No | Received email | Yes |
| `telegram` | Bot API | Updates | Yes | No | No | No | No | No | Quote | Business only |
| `telegram` | HTTP bridge | Yes | Yes | No | No | No | No | No | Bridge | Bridge |
| `gchat` | Chat API | Yes | Yes | No | No | No | No | No | Thread | Whole space |
| `chatwoot` | Application API | Yes | Yes | No | No | No | No | No | Conversation | Last seen |

These are implemented paths. Provider permissions, bridge versions and the original message can narrow them. Check `GET /api/health` for current channel capabilities and `allowSends`. A connected status alone cannot prove delivery. A provider read update is best effort and can happen even with message sending disabled.

### Transport limits that matter

- **WhatsApp** requires the shim's voice endpoints for voice notes. The older v1 shim cannot send them. Matrix can send a read receipt with `seenMessageId` and sends enabled. A plain `mark-read` stays local. Voice previews require a configured speech provider.
- **Instagram** accepts one Matrix message at a time. Send a file without accompanying text. The adapter checks the bridge login, limits writes to 40 per rolling day, spaces them by at least 20 seconds and stores 24-hour restriction holds beside the database.
- **Slack** enables reactions, edits and deletes only when the bridge reports `message_actions: true`. Files go to the main conversation, up to 18 MiB each. **iMessage** can display received tapbacks and quotes. Opening files on Mac Edge requires a local download in Messages.
- **Upwork** posts text to the room without quoting a story. **Instantly** requires the received lead email's message ID as `replyToId`. **Chatwoot** also supports staff-only `private_note`, resolve and status changes.
- **Telegram** bots receive new updates and can download incoming files. The Bot API cannot backfill general chat history. Ordinary bot chats mark read locally. Business messages can update Telegram. An HTTP bridge must implement the requested operations.

For the implementation, see [channel registration](../src/bootstrap.ts), [feed adapter selection](../packages/core/src/channels/extraAdapters.ts), [shared Matrix behavior](../packages/sdk/src/matrix.ts) and [file limits](integrations.md#send-files). To add a transport, see [plugins and bridges](plugins-and-bridges.md).
