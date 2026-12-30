# Plugins and bridges

Any messaging platform can join the hub without changing the core. Pick the pattern that matches how the platform can be reached. Each one ends in the same place: inbound events in the store, outbound sends through the fail-closed `prepare` → `send` gate, and a channel entry in `GET /api/health`.

| Pattern | Use it when | Config `mode` | Code needed |
| --- | --- | --- | --- |
| Built-in adapter | The channel is `whatsapp`, `slack`, `gmail`, `upwork`, `imessage` or `instagram` | Channel-specific | None |
| Matrix bridge | A mautrix (or similar) bridge already puts the platform in Matrix | `matrix` | None |
| HTTP bridge | A small service (any language) wraps an official or unofficial API | `http-bridge` | The bridge service |
| Push webhook | The platform or a relay can only POST events to you | `webhook` | None |
| Remote edge worker | The platform must be reached from another machine | `edge` | The worker |
| JS/TS plugin | You want an adapter running inside the hub process | `plugin` | One module |

Channel ids are free-form strings such as `telegram`, `discord` or `crm`. The built-in ids keep their own behaviour, and the generic modes apply to every other channel id.

## Shared channel fields

Every channel accepts these fields next to `enabled`, `allowSends`, `allowGroupSends` and `pollIntervalMs`:

- `displayName`: the label frontends show, e.g. `"Discord"`.
- `displayMeta`: optional display hints `{ "label", "shortLabel", "accentHex", "icon" }`. All four are strings.
- `transport`: one of `official-api`, `unofficial-bridge`, `matrix-bridge`, `http-bridge`, `webhook`, `edge` or `plugin`. If you leave it out, it comes from the adapter or the mode.

`GET /api/health` returns `displayName`, `transport` and `displayMeta` on each channel, so a frontend can list every configured channel without a hard-coded list.

Sends stay off until `allowSends` is `true`, and group sends need `allowGroupSends` as well.

## Matrix bridges

```json
"telegram": {
  "enabled": true,
  "mode": "matrix",
  "displayName": "Telegram",
  "homeserverUrl": "https://matrix.example.org",
  "accessTokenEnv": "TELEGRAM_MATRIX_TOKEN",
  "managementRoom": "!management:example.org",
  "bot": "@telegrambot:example.org",
  "protocolId": "telegram",
  "botPattern": "^@telegrambot:"
}
```

The hub keeps rooms whose `m.bridge` state names `protocolId`, which defaults to the channel id. User ids that match `botPattern` are left out of the participant list. Sends need the bridge bot in the management room and a bridge delivery receipt, the same as WhatsApp over Matrix.

### Bridge login in channel health

A Matrix channel shows `degraded` when its bridge reports that the login is out, even if Matrix itself still syncs. The hub reads this from the notices that mautrix bridges post in the management room, so keep `bridge_status_notices` at `errors` (the default) or `all`. With `none` the hub cannot see a logout. The channel shows `connected` again after the bridge reports that it is connected, or when a newer message from someone else arrives.

### New WhatsApp chats over Matrix

Since v26.08 the bridge names direct chats by a hidden id (`@lid`), not by the phone number. So the hub first asks the bridge, in the management room, which id the number has (`resolve-identifier`). It then opens the chat (`start-chat`), and sends only if the new room belongs to exactly that id.

The bridge's answers do not name their command. The hub accepts only a single answer between its command and the bridge's own finished event for that command. It sends nothing, and says why, when:

- the finished event does not come in time
- there is no answer, or more than one
- an earlier command in the room has not finished, or someone else uses the room at the same time
- the id is missing, or the room belongs to another id
- the room also holds, or has invited, anyone besides this person, your own identities and the bridge bot

Without a double puppet, the bridge adds a user for your own WhatsApp contact to each direct chat. The hub recognises it by the bridge's own `io.element.functional_members` state. A room from before v26.08 can lack that mark. If the hub then calls your own user someone else, add it to `selfUsers`.

No extra bridge setting is needed. The finished event is the same `com.beeper.message_send_status` event that every send over Matrix already waits for (`message_status_events` under `matrix` in the bridge config). Phone numbers do not have to be in Matrix profiles.

## HTTP bridge contract

```json
"discord": {
  "enabled": true,
  "mode": "http-bridge",
  "displayName": "Discord",
  "baseUrl": "http://127.0.0.1:8085",
  "apiKeyEnv": "DISCORD_BRIDGE_KEY",
  "capabilities": { "markRead": true },
  "allowSends": false
}
```

Credentials: `apiKey` / `apiKeyEnv` goes in the `X-API-Key` header, or in the header that `authHeader` names. `bearerToken` / `bearerTokenEnv` goes in `Authorization: Bearer`. The hub never follows redirects and never puts credentials in health errors. `timeoutMs` defaults to 30000.

The bridge serves JSON on these routes:

| Route | Response |
| --- | --- |
| `GET /health` | `{ "status"?: "connected" \| "degraded" \| ..., "lastError"?: string, "details"?: {} }` |
| `GET /events?since=<cursor>` | `{ "events": InboundEvent[], "cursor"?: string }` or a bare `InboundEvent[]`. The cursor is left out on the first poll. |
| `GET /threads/:id/messages?limit=&before=&accountId=` | A `msgschema/2` `FullReadEnvelope` |
| `POST /send` | Body: the `AdapterSendRequest`, with `Idempotency-Key: <clientRequestId>`. Reply: `{ "outcome": "sent" \| "uncertain" \| "failed_before_send", "externalMessageId"?, "externalThreadId"?, "recipientIds"?, "ts"?, "error"? }` |
| `POST /threads/:id/read` | Any 2xx. Called only when `capabilities.markRead` is true. |
| `POST /threads/:id/actions` | `{ "ok": boolean, "externalDraftId"?, "applied"? }` |

Events can leave out `channel`, because the hub fills it in. Events for another channel are rejected. A `message.upserted` event needs `thread.externalId`, `message.externalId`, `message.text` and a numeric `message.ts`. Missing arrays such as `attachments` default to empty.

A later edit or reaction can be sent as its own `message.edited` event (`externalThreadId`, `externalMessageId`, `text`, `ts`) or `message.reaction` event (`externalThreadId`, `externalMessageId`, `reaction` with `key` and `sender`, and `removed` to take it back). If a channel does this, set `partial: true` on `message.upserted`, so a repeated message keeps the edits and reactions already stored.

Outcomes: a 4xx response becomes `failed_before_send`. A 5xx response, a timeout or an invalid reply becomes `uncertain`, so the hub never retries a send that may have been delivered. The bridge must treat a repeated `clientRequestId` as the same send.

### Starting new chats

Set `capabilities.startChats` to `true` only if `POST /send` can open a chat. `externalThreadId` is then the address: `+` and digits, or an email. Name the sending account in the `GET /health` details, as `accountId` or as `accounts: [{ "accountId", "email"?, "status"? }]`. Without it the hub refuses new chats.

Return the channel's own id for the new chat as `externalThreadId`. If the bridge cannot, the hub joins the two when an event reports a one-to-one chat with that address in `thread.participantHandles`, or with the `externalMessageId` that the send returned.

A new chat may join an existing one only if every phone number and email in it belongs to the person it was opened for or to your own accounts, and at least one is that person's. An unknown participant means no join: the hub logs it once and keeps the two chats apart. If your channel uses hidden ids, return the ones that belong to this person as `recipientIds`. Name an id there only if the channel confirmed it.

The hub checks the same rule before every later send in that chat. If someone else has joined it since, the hub refuses to send and says why.

## Push webhooks

```json
"alerts": { "enabled": true, "mode": "webhook", "displayName": "Alerts" }
```

The hub does not poll a webhook channel. It shows as `connected` as soon as it is registered. Senders POST to `/api/webhooks/alerts` with the shared secret from `auth.webhookSecret` (or `COMMS_HUB_WEBHOOK_SECRET`) in `X-Comms-Webhook-Secret`. The body uses the same event format as `GET /events`. Each accepted push updates the channel's `lastSyncAt`. A webhook channel cannot send, because it has no bridge to send through.

## Remote edge workers

```json
"crm": { "enabled": true, "mode": "edge", "edgeId": "custom-crm", "allowSends": true }
```

`edgeId` defaults to the channel id. It may use letters, digits, `.`, `_` and `-`, and it must not be `mac-edge`, `upwork` or another built-in edge id. Outbound drafts for the channel queue with `targetHost: "edge:custom-crm"`. The worker authenticates with the edge token (`COMMS_HUB_EDGE_TOKEN`) and uses three routes:

- `POST /api/edge/inbound` with `{ "edgeId": "custom-crm", "channels": [AdapterHealth], "events": [InboundEvent], "mode"?: "live" | "backfill" }`. `mode` defaults to `"live"`, which runs decisions, transcription and live events for each message. Send `"backfill"` for history imports: the hub only stores the messages, in chunks of 25 that let other requests run in between.
- `POST /api/edge/pull` with `{ "edgeId": "custom-crm", "channels"?: ["crm"], "limit"?: 25 }`, which returns `{ "items": EdgePullItem[] }`
- `POST /api/edge/ack` with `{ "edgeId": "custom-crm", "draftId", "outcome", "externalMessageId"?, "error"?, "ts"? }`

A worker can push, claim and acknowledge only its own channels. Other requests get 403 (push or pull) or 409 (ack). Custom workers never count as Mac Edge activity. Edge sends support text and replies only, with no attachments or voice notes.

## JS/TS adapter plugins

```json
"tickets": { "enabled": true, "mode": "plugin", "module": "./plugins/tickets.ts", "displayName": "Tickets" }
```

Relative paths resolve against the config file's directory. Package names resolve like any import. The module exports `createAdapter` (or a default function). It receives `{ channel, options, env }` and returns a `ChannelAdapter` (or a promise of one) whose `manifest.id` equals the channel id:

```ts
import type { ChannelAdapter } from "@comms-hub/contracts";
import { HttpBridgeAdapter } from "@comms-hub/adapter-sdk";

export function createAdapter({ channel, options, env }: {
  channel: string; options: Record<string, unknown>; env: NodeJS.ProcessEnv;
}): ChannelAdapter {
  return new HttpBridgeAdapter(channel, {
    baseUrl: String(options.baseUrl),
    bearerToken: env.TICKETS_TOKEN,
    transport: "official-api",
    displayName: "Tickets",
  });
}
```

Plugins load at startup through `loadHubWithAdaptersAsync`. A missing export or an invalid adapter stops startup with a clear error. Run `runAdapterConformanceSuite` from `@comms-hub/adapter-sdk` against your adapter in its own tests.

Code that embeds the hub can register factories without a module file. Pass an `AdapterRegistry` to `buildConfiguredCloudAdapters(config, env, registry)` or `loadConfiguredCloudAdapters(config, env, { registry })`. A factory is matched by the channel's `mode` first, then by its id.
