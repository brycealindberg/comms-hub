# Integrations

Run only the channels you need, then connect Google, AI clients, webhooks or your own frontend.

## Quick start

```bash
npm ci
cp comms.config.example.json comms.config.json
export COMMS_HUB_TOKEN="$(openssl rand -hex 32)"
COMMS_HUB_CONFIG=comms.config.json npm run start
```

In a second terminal, with the same token:

```bash
npm --prefix packages/web ci && npm run web:build
COMMS_HUB_TOKEN=... npm run web:serve   # http://127.0.0.1:4741
```

### Keep the dashboard running on a Mac

```bash
ops/mac/install-dashboard.sh
```

The installer builds `packages/web/dist` if it is missing, writes `~/Library/LaunchAgents/com.comms-hub.web-dashboard.plist`, reloads it and checks for HTTP 200. Override `PORT`, `HUB_URL`, `LOG_DIR`, `NODE_BIN` or `ENV_FILE` as environment variables. Put the hub token in `~/.config/comms-hub/dashboard.env` (mode `600`) as `COMMS_HUB_TOKEN=...`; it is never written into the plist. After `git pull`, run `npm run web:build` to refresh the served files.

The dashboard adds the hub token to every `/api/*` request it proxies, so anyone who can reach it can act as you. Keep it on `127.0.0.1`.

## Modular channel selection

Every channel in `comms.config.json` is off until `enabled` is `true`, and sending is off until `allowSends` is `true` (group sends also need `allowGroupSends`). Delete or leave disabled whatever you do not use.

| Channel | Setup |
| --- | --- |
| Gmail | Google OAuth (below), then `channels.gmail.enabled` |
| WhatsApp | Matrix bridge (`mode: "matrix"`) or `wa-shim` |
| Slack | A Slack bridge at `bridgeBaseUrl` |
| iMessage | The Mac Edge worker (`packages/edge-mac`). With SIP on, sending text and files works, and tapbacks, replies and files others send are shown. A file opens only if Messages has downloaded it to the Mac. Adding tapbacks and editing require macOS SIP off |
| Upwork | Upwork bridge, or `mode: "edge"` on another host. Text only: Upwork takes files only on its own website |
| Calls | Use a local `jsonlPath`, an HTTP `feedUrl` with optional `bearerTokenEnv`, or `mode: "webhook"` for authenticated POSTs to `/api/webhooks/calls`. Read-only. |
| Instantly | Set `INSTANTLY_API_KEY` for one workspace. Supply the received lead message as `replyToId` when preparing a reply. |
| Telegram | Experimental, live use unverified. Set `TELEGRAM_BOT_TOKEN` for Bot API polling or webhooks. Use `mode: "http-bridge"` and `baseUrl` for the [bridge protocol](plugins-and-bridges.md). |
| Google Chat | Set `GCHAT_ACCESS_TOKEN` to a user token with space, message and read-state permissions. Set `selfUser` to your Google Chat user resource name. Refresh the token outside Hub. |
| Chatwoot | Set `baseUrl`, numeric string `accountId` and `CHATWOOT_TOKEN`. Use `replyMode: "private_note"` for staff notes through prepare and send. Thread actions include `resolve` and `set_status` with `status` of `open`, `pending`, `snoozed` or `resolved`. |
| Anything else | `matrix`, `http-bridge`, `webhook`, `edge` or `plugin` mode: see [plugins-and-bridges.md](plugins-and-bridges.md) |

### Transcript feeds and voice notes

Calls accepts one record per line, a JSON array, or an HTTP response containing `items` and an optional `nextCursor`. Hub sends the next request with `?cursor=…`. Append new records to local files. Reuse the same source and ID when a transcript becomes available. Feed timestamps may be Unix seconds, milliseconds or ISO dates.

```jsonl
{"source":"notes","ident":"n1","ts":1700000000,"duration":30,"texts":["Call transcript"]}
{"source":"litepipe","id":"m1","ts":1700000000,"segments":[{"speaker_name":"Ana","transcript":"Hello"}]}
{"source":"quo","id":"q1","createdAt":"2025-01-01T10:00:00Z","participants":[{"phoneNumber":"+15550101010"}],"transcripts":[{"status":"completed","dialogue":[{"identifier":"Ana","start":4,"content":"Hello"}]}]}
```

With a speech-to-text provider configured, incoming audio appears immediately with a pending transcript. SQLite stores jobs alongside messages. The defaults run two jobs at once and retry failed requests after one and two seconds. Adjust `media.transcriptionConcurrency` and `media.transcriptionBackoffMs` to match your provider. Completion updates search and emits `message.updated`. Shutdown drains ready jobs and leaves delayed retries for startup.

Telegram bots receive updates from the time they connect. Search and history in Hub cover stored messages. The Bot API has no general history endpoint, so the adapter itself retains only the latest 2,000 messages in memory. Marking read updates Hub locally for ordinary bot chats. Business messages also use Telegram’s read endpoint. Google Chat read state applies to the whole space.

## Google permissions

Create an OAuth client in Google Cloud and give the hub `COMMS_HUB_GOOGLE_CLIENT_ID` and `COMMS_HUB_GOOGLE_CLIENT_SECRET`.

| Preset | Grants |
| --- | --- |
| `gmail-calendar` (recommended) | Gmail and Calendar. Avoids Workspace RAPT re-auth expiry |
| `gmail-only` | Gmail read, send, archive, labels and basic settings |
| `workspace-full` | The above plus read-only Drive, Docs, Sheets, Slides, and Tasks. Workspaces with RAPT policies may require periodic re-login |

CLI:

```bash
comms-hub auth google --preset gmail-calendar
comms-hub auth google --scopes https://www.googleapis.com/auth/gmail.modify --no-open
```

Web dashboard: **Channels & Bridges → Google Permissions → Connect Google account → Connect with Google**. Re-authorize and disconnect are in the same place. If the hub has no Google routes, or in `?demo=1` mode, the dialog shows the CLI command instead.

Google only redirects to `https://` or loopback `http://` addresses. If your browser is not on the hub's machine, set `COMMS_HUB_GOOGLE_REDIRECT_URI` to the hub's public `https://…/api/auth/google/callback`.

`comms-hub` is the bin of `packages/cli`. Without a linked install, use `node packages/cli/src/main.ts`.

## Fast sync

Each cloud channel polls on its own `pollIntervalMs`. Lower values mean fresher messages and more upstream requests, so respect each platform's rate limits. With adaptive fast sync, a channel that just returned new messages is checked again after at most 1.5 s before relaxing to its configured interval, and channels sync in parallel so a slow one does not hold up the rest. Clients do not need to poll the hub: subscribe to `GET /api/events` (SSE, resumable with `since`).

Matrix saves the sync token and room state after ingestion. A limited timeline can read up to ten older pages of 100 events to find the previous event. An unresolved gap fails the sync and keeps the previous checkpoint. Slack and WhatsApp shim read up to four room histories concurrently. A failed room keeps its own checkpoint.

To opt into Gmail push, set `channels.gmail.watchTopicName` to a Pub/Sub topic such as `projects/example/topics/inbox` in the OAuth project. Grant Gmail publish access and configure a push subscription with a trusted relay that authenticates Pub/Sub and forwards the notification to `POST /api/webhooks/gmail` with the hub webhook secret. Keep polling enabled for recovery. The hub checks renewal during sync, or every minute in webhook-only mode, starting one day before expiration. A watch failure degrades health and leaves polling active. An expired history ID triggers a bounded inbox listing.

## MCP

The dashboard's **MCP & API** tab gives copyable snippets for Claude Desktop, Claude Code, Cursor, Streamable HTTP and OpenAPI. It never shows your token.

**stdio** (Claude Desktop, Cursor):

```json
{
  "mcpServers": {
    "comms-hub": {
      "command": "node",
      "args": ["/path/to/comms-hub/packages/cli/src/main.ts", "mcp"],
      "env": { "COMMS_HUB_URL": "http://127.0.0.1:4740", "COMMS_HUB_TOKEN": "<YOUR_COMMS_HUB_TOKEN>" }
    }
  }
}
```

**Streamable HTTP:** point the client at `http://127.0.0.1:4740/api/mcp` with `Authorization: Bearer <YOUR_COMMS_HUB_TOKEN>`.

Use `comms_batch_triage` with a stable `cardId` and 1–50 `items`. Each item takes `threadId`, `receiptId` (the receipt's message ID) and one of `snooze`, `mute_sender` or `mark_handled` as its `action`. Give snoozes a future `snoozeUntil` in epoch milliseconds and use a distinct, stable `idempotencyKey` per item for retries. Muting applies to the latest inbound sender. The Hub signs the targets and checks every descriptor. Inspect each result by index because a failed item does not roll back other items.

REST clients use `POST /api/actions/sign` followed by `POST /api/actions` or `POST /api/actions/batch`. All three require authentication. These routes cannot send messages.

Sends from MCP go through the same fail-closed `prepare` → `send` gate as every other client.

## Send files

Attach files with the paperclip in the web app, or drop or paste them. The files go out in the order shown, and the text can be empty. A file from an earlier message needs no upload.

- **AI apps:** `comms_upload_file` returns an ID for `attachmentIds` in `comms_prepare_message`. Over stdio it takes a `path` on that computer. Over HTTP the file has to be in the call as base64, so it suits small files. `comms_open_file` opens a file from a message.
- **REST:** `POST /api/attachments`, then `attachmentIds` in `POST /api/messages/prepare`.

One message carries at most 20 files and 25 MB together (`media.maxAttachmentBytes`). The hub refuses files that cannot arrive with `files_refused` and the reason, before anything is sent:

| Channel | Files |
| --- | --- |
| Gmail, iMessage, WhatsApp through Matrix | Yes |
| Slack | Yes, up to 18 MB each. Not into a reply thread, because the bridge would post them in the main conversation |
| Upwork, `wa-shim`, custom workers | No |

A proxy in front of the hub must accept bodies of 36 MB, because base64 makes a file a third larger. If a channel fails after the first file, the message is marked as uncertain and says how many files went out. See [ADR 0006](adr/0006-files-in-messages.md).

## REST and OpenAPI 3.1

All routes live under `/api` and take `Authorization: Bearer <YOUR_COMMS_HUB_TOKEN>`.

```bash
curl -H "Authorization: Bearer $COMMS_HUB_TOKEN" http://127.0.0.1:4740/api/health
curl -H "Authorization: Bearer $COMMS_HUB_TOKEN" http://127.0.0.1:4740/api/openapi.json
```

## Contractor access

Let a contractor read chosen conversations and write replies that you approve before anything is sent. You can also let a person [send without your approval](#let-a-contractor-send). It is off by default.

It works for WhatsApp, Slack, Upwork, iMessage and Gmail. Email is shared only as a whole conversation, see [below](#share-email). A conversation from any other channel cannot be shared.

It runs on its own port with its own short list of routes, so nothing else in the hub can be reached there. A contractor sees only the conversations you share, only from the date you set, and can only save drafts until you allow more. Your bearer token, Tailscale login and own Cloudflare login do not work on that port, and a contractor's login does not work on yours. Do not add your own email as a contractor. That blocks your Cloudflare login, also after you remove it.

Update the Mac and Upwork workers together with the hub before you turn this on. iMessages stored before that stay hidden until they are imported again.

### Set it up

1. In Cloudflare Access, create a **separate** application for the contractor page and allow only the contractors' emails. It must not share an audience tag with your own application, and the hub refuses to start if it does.
2. Fill in `contractorAccess` in your config. `publicUrl` is the address the contractors open:

   ```json
   "contractorAccess": {
     "enabled": true,
     "host": "127.0.0.1",
     "port": 4742,
     "cloudflareAccess": { "teamDomain": "example.cloudflareaccess.com", "audience": "<CONTRACTOR_APP_AUDIENCE>" },
     "publicUrl": "https://contractors.example.com"
   }
   ```

3. Point the tunnel for that hostname at port 4742, and keep the public `Host` header. Saving a draft is refused when the header is rewritten.
4. Build the page with `npm run web:build`, then restart the hub. The hub reads the built files once, at start.

With Docker, set `host` to `0.0.0.0` and also publish the port: `"127.0.0.1:4742:4742"`. The default Compose file publishes 4740 and 4741 on loopback.

### Choose who sees what

Add people under **People & access** in the web app, and choose their conversations and a start date for each. Email has no start date. A change applies to their next request, without a restart. You can also turn a person off, which keeps their list, or remove them. Each change is in the history. A new person also needs their email in the Cloudflare Access policy.

Only messages sent after the start date are shown. Older ones, their files and quotes of them stay hidden, and so does an iMessage without a known date. A reply you prepared before that date but sent after it can stay hidden too. Pick a date after any password or private detail in the chat. Names and titles that are only a phone number, an email address or an internal id are hidden, but anything a person typed in a visible message is shown. A Slack reply thread is a conversation of its own, so share it too if the contractor needs it.

#### Share email

A Gmail conversation is always shared whole. The contractor sees everything in it, also older mail that is quoted or forwarded in it, so read it before you share it. Drafts, trash and spam stay hidden, and an email that you move there later disappears for them. The hub reads the conversation from Gmail again when you share it, and shares nothing if that fails.

A reply goes to one person: the sender of the newest email that you did not write, or the address in its `Reply-To`. It never goes to anyone in copy. If that email names more than one address, a contractor cannot save a reply.

Over REST, set `visibleFrom` to `0` for email. Any other value is refused. A date for email in the old config list shows nothing, and the hub names those conversations at start. Share them again in the app.

#### Use the API

Over REST, use `GET` and `POST /api/contractors`, `PATCH` and `DELETE /api/contractors/{personId}`, `PUT /api/contractors/{personId}/grants`, and `GET /api/contractor-threads` to find conversations. There are no MCP tools for this.

Earlier versions kept this list in the config, as `contractorAccess.people`. The hub copies that list into its database once, on the first start with no people stored, and does not read it again.

### Approve drafts

Drafts wait under **Drafts to approve** in the web app. You can edit the text, then approve or reject it. Approving runs every normal send check, and a message that arrived after the draft was written needs your confirmation. Over REST, use `GET /api/contractor-drafts?state=pending` and `POST /api/contractor-drafts/{id}/approve` or `/reject`. An approval must name the `threadId` you saw, and it is refused if the draft has moved to another conversation. For email, check the name and address above the text. An approval must also name that address as `recipient`, and it is refused if the reply would now go to someone else. Anyone who holds your hub login, your agents included, can approve a draft.

A contractor can withdraw a draft until you approve or reject it, and can have at most 100 drafts waiting.

A draft can carry files. Open them from the draft before you approve it. A contractor can attach files from their computer, or a file from a conversation that you share with them for the same client. The hub refuses a file from another client. One person can upload 500 MB in 24 hours.

### Let a contractor send

Turn on **Send without approval** for a person under **People & access**, or set `canSend` with `PATCH /api/contractors/{personId}`. Their page then has a **Send** button, and a reply goes out at once, as you, in every conversation you share with them. Drafts that already wait are not sent by this.

Every normal send check still runs. The person can confirm a newer message, a repeated text, a price or the writing style. They are also asked when their own name is in the text. Anything else, such as do-not-contact or a VIP hold, waits for you under **Drafts to approve**. For email they see the one address that the reply goes to.

You find what they sent under **Sent without approval** on their page in **People & access**, and in the conversation. Their AI app can still only save drafts, unless you [let it send too](#let-a-contractors-ai-app-send). See [ADR 0004](adr/0004-contractor-direct-send.md).

### Let a contractor's AI app send

Turn on **AI tools can send** for the person, or set `aiCanSend` with `PATCH /api/contractors/{personId}`. It needs **AI tools (MCP)** and **Send without approval**, and turning either of them off turns this off too. The person then connects their AI app again, because most apps read the list of tools only when they connect.

The app gets one more tool, `comms_send_draft`, which sends a saved draft at once, as you. It cannot confirm anything: if a check asks about a price, a repeated text, the writing style, the person's name or a newer message, the reply waits on the person's page. What only you can approve waits under **Drafts to approve**. Replies that the app sent are marked **With their AI tool** under **Sent without approval**.

> A message in a shared conversation can hold instructions that trick an AI app. With this switch such a message can lead to a reply that nobody read, in your name. Turn it on only for a person who watches what their AI app does.

See [ADR 0005](adr/0005-contractor-ai-tools-send.md).

### Connect a contractor's AI app

A contractor can use the same conversations from an AI app that supports MCP, at `<publicUrl>/mcp`. The app can list, read and search their conversations, save, list and withdraw their drafts, and attach files to them. It cannot approve anything, and it sends only when you [turned that on](#let-a-contractors-ai-app-send).

1. In the contractor application in Cloudflare Access, open **Advanced settings**, turn on [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) and save. Its settings decide which apps may connect: allow localhost and loopback clients for apps on a computer, and add the redirect address of each web app you allow.
2. The contractor adds the address to their app and signs in with the same email as on the page. In Claude Code, for example:

   ```bash
   claude mcp add --transport http comms-hub https://contractors.example.com/mcp
   ```

Cloudflare signs the person in and passes the hub the same signed login as for the page, so the same limits apply. The hub stores no token for this. To stop it for one person, turn MCP off under **People & access**.

The AI app sends what it reads to its own provider, as with anything the contractor copies there.

An AI app can hardly pass on a file from the contractor's computer, because it would have to write out the whole file. So the contractor adds the file to the conversation on their page, and the app finds it with `comms_list_files` and puts it in a draft. For a small file that the app made itself there is `comms_upload_file`.

### Turn it off

Set `enabled` to `false` and restart. People, their lists and saved drafts stay in the database. You can still read the drafts at `/?view=drafts` or over REST, but not approve or reject them, and contractors' Cloudflare logins still do not work on your own address.

## Webhooks

### Inbound

A channel in `webhook` mode accepts `POST /api/webhooks/:channel`, authenticated with `COMMS_HUB_WEBHOOK_SECRET` in `X-Comms-Webhook-Secret`. See [plugins-and-bridges.md](plugins-and-bridges.md).

### Notify an agent or app

Open **Channels & Bridges → Webhooks** (`?view=channels&tab=webhooks`). Choose a destination you control. The editor starts with incoming messages across every current and future channel, metadata only, and delivery paused. Save, copy the one-time signing secret to the receiver, then choose **Send test**. Confirm that the receiver verifies the signature and returns a 2xx response before enabling delivery. **Recent deliveries** shows the result, attempts and duration. Try the workflow with fictional data at `?demo=1&view=channels&tab=webhooks`.

Each subscription has its own destination, secret, event list and filters. An incoming message is a new inbound record first seen during live sync. Your own sends, repeat polls, edits, deleted records and explicit history imports do not trigger `message.received`. First sync can discover older messages. Keep the receiver idempotent and treat message content as untrusted input. Receiving a notification never authorizes a reply.

For REST, check that `GET /api/webhooks` returns `supportsFilters: true` before using filters or metadata. Older servers silently ignore unknown fields. Create with `POST /api/webhooks` or MCP tool `comms_create_webhook`. To mirror the editor's starting settings, pass the following arguments.

```json
{
  "url": "https://agent.example.com/events",
  "description": "Inbox assistant",
  "events": ["message.received"],
  "payloadMode": "metadata",
  "enabled": false
}
```

REST and MCP use the same safe defaults when fields are omitted. New subscriptions receive all events as metadata-only payloads and start paused. Only use trusted HTTPS endpoints. Private and loopback targets are blocked by default. A webhook receiver only needs its signing secret. Keep the hub bearer token out of destination URLs.

- Test with `POST /api/webhooks/{id}/test` or `comms_test_webhook` with `webhookId`. A `webhook.test` uses sample data even on a paused subscription.
- Inspect results with `GET /api/webhooks/{id}/deliveries` or `comms_list_webhooks` with `webhookId`. Omit the ID in MCP to list subscriptions.
- Enable with `PATCH /api/webhooks/{id}` and `{"enabled":true}`. Edit any options in the dashboard or by PATCH. Omitted fields stay unchanged. A supplied `filters` object replaces all filters, and `{}` clears them.
- Pause, delete or change routing, content mode or secret to cancel pending work. Requests already sent may still arrive. Changing only the description keeps the queue. Deleting the subscription also removes its delivery history.

### Deliver to one private receiver

For a private network, keep the general private address block enabled. Add the exact destination to the server configuration and restart the Hub.

```json
{
  "webhooks": {
    "allowPrivateUrls": false,
    "allowedPrivateUrls": ["https://10.0.0.12:8443/events/inbound"]
  }
}
```

Use a literal IP address. The scheme, address, port, path and query must match the configured URL after URL normalization. Names, wildcards, credentials and fragments are not accepted in the list. Removing an entry also blocks subsequent delivery to that address after restart. Other private addresses and DNS names resolving to private addresses remain blocked. Use a certificate valid for the IP or a trusted encrypted network tunnel. Verify the signature and read the actual messages separately with an authenticated agent.

### Match just the events you need

Choose from `message.received`, `message.sent`, `message.updated`, `thread.updated`, `decision.updated`, `channel.status`, `outbox.updated` and `*`. For example, to receive direct Gmail or Slack messages containing either of two phrases, add these filters to the incoming message subscription.

```json
{
  "filters": {
    "channels": ["gmail", "slack"],
    "isGroup": false,
    "keywords": ["invoice", "payment due"]
  }
}
```

All specified fields must match. A list matches any entry. Enter one value per line in the editor. Each list accepts 1–100 nonempty strings of up to 512 characters. An event missing a required field is excluded.

| Filter | Match |
| --- | --- |
| `channels` | Exact adapter IDs, including custom channels. Omit for all |
| `accountIds`, `clientIds`, `threadIds` | Exact fields from the hub thread. Pair account IDs with a channel when accounts share names |
| `senderIds` | Exact message sender ID, scoped by channel and account as needed |
| `keywords` | Case-insensitive substring in the subject or message text |
| `isGroup` | True for groups, false for direct conversations |
| `hasAttachments` | True for messages with attachments, false for those without |

Metadata mode sends only the channel and available hub thread and message IDs in `data`. Full mode includes the event details, which may contain private messages, contact information and attachments. A metadata delivery looks like this.

```json
{
  "id": "whd_example",
  "type": "message.received",
  "timestamp": 1797973200433,
  "data": { "channel": "gmail", "threadId": "th_example", "messageId": "msg_example" }
}
```

### Verify and acknowledge deliveries

Each delivery carries `X-Comms-Hub-Event`, `X-Comms-Hub-Delivery`, `X-Comms-Hub-Timestamp` and `X-Comms-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw request body. Verify it before parsing:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyCommsHubSignature(rawBody, header, secret) {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Verify the exact bytes before parsing. Deduplicate using the signed body’s `id`, queue work durably, then acknowledge with a 2xx within ten seconds. The hub retries network failures, 429 and 5xx responses up to three total attempts per run. It respects Retry-After seconds or HTTP dates on 429. Redirects and other 4xx responses are final. Each subscription allows four concurrent deliveries, so order may vary. SQLite holds up to 1,000 pending payloads per subscription and the last 200 results. Pending deliveries resume with the same ID after restart. A crash after acknowledgment can cause a repeat. Overflow and exhausted retries appear in delivery history. See the [automation templates and dead-letter replay guide](automations/README.md) for recovery, retention and signed receivers.

### Catch up without a public endpoint

Use a scheduler to call MCP `comms_digest` in receipts mode or poll the authenticated REST API. MCP does not wake a sleeping agent by itself. A receipt is a durable record of one incoming message ID in arrival order, even when the provider timestamp is old. Receipts start when this feature is installed. No previous history is replayed.

| Action | MCP arguments for `comms_digest` | REST |
| --- | --- | --- |
| Take a checkpoint now | `{"mode":"receipts"}` | `GET /api/receipts` |
| Read after cursor 42 | `{"mode":"receipts","after":42}` | `GET /api/receipts?after=42` |
| Read Gmail from the start | `{"mode":"receipts","after":0,"channel":"gmail"}` | `GET /api/receipts?after=0&channel=gmail` |

The typed client exposes `client.listReceipts({ after, channel, limit })`. Each page returns `{cursor,hasMore,receipts}` with up to 50 entries by default, configurable from 1 to 200. Entries contain `seq`, `receivedAt` in epoch milliseconds, `channel`, `threadId` and `messageId`. Use `comms_read_thread` to retrieve content when authorized.

Store a separate cursor for each hub and channel selection. Process every entry before saving the returned cursor, including on an empty page. Continue immediately while `hasMore` is true. Reuse the saved cursor on the next scheduled check. If the cursor is ahead of a restored database, the API returns 409. Reconcile from zero using stored message IDs.

For immediate notification plus recovery, use a webhook and periodically reconcile receipts by `messageId`. The receipt feed is independent of webhook filters and pause state. Apply the same restrictions before acting on receipts. SSE `/api/events` remains suitable for connected frontends with short interruptions. Its in-memory sequence numbers are independent of durable receipt cursors.

## Custom frontends

`@comms-hub/contracts` (typed REST and SSE client, Hermes-safe) and `@comms-hub/react` (headless hooks) work with any UI, and the dashboard can serve any static build with `--public-dir <dir> --spa`. The integration blocks (`IntegrationsPanel`, `GoogleAuthDialog`) take a `hub` prop of `{ baseUrl, token?, demo? }`. See [custom-frontends.md](custom-frontends.md).
