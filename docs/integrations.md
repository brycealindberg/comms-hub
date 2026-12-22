# Integrations

Run only the channels you need, then connect Google, AI clients, webhooks or your own frontend.

> **Availability.** The web dashboard, the Mac LaunchAgent, the stdio MCP server, the REST API and inbound webhooks are in this tree. `comms-hub auth google`, `/api/auth/google/*`, outbound webhooks (`/api/webhooks` management), Streamable HTTP MCP (`/api/mcp`), `/api/openapi.json` and adaptive fast sync ship as separate core and CLI changes. If your build does not have them, the dashboard says so and the calls return 404.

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
| iMessage | The Mac Edge worker (`packages/edge-mac`). With SIP on, sends and attachments work; tapbacks and edits require macOS SIP off |
| Upwork | Upwork bridge, or `mode: "edge"` on another host |
| Anything else | `matrix`, `http-bridge`, `webhook`, `edge` or `plugin` mode: see [plugins-and-bridges.md](plugins-and-bridges.md) |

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

Sends from MCP go through the same fail-closed `prepare` → `send` gate as every other client.

## REST and OpenAPI 3.1

All routes live under `/api` and take `Authorization: Bearer <YOUR_COMMS_HUB_TOKEN>`.

```bash
curl -H "Authorization: Bearer $COMMS_HUB_TOKEN" http://127.0.0.1:4740/api/health
curl -H "Authorization: Bearer $COMMS_HUB_TOKEN" http://127.0.0.1:4740/api/openapi.json
```

## Webhooks

### Inbound

A channel in `webhook` mode accepts `POST /api/webhooks/:channel`, authenticated with `COMMS_HUB_WEBHOOK_SECRET` in `X-Comms-Webhook-Secret`. See [plugins-and-bridges.md](plugins-and-bridges.md).

### Outbound

Add a webhook in the dashboard's **Webhooks** tab or with `POST /api/webhooks` (`url`, `events`, `description`). Events: `message.received`, `message.sent`, `decision.updated`, `channel.status`, or `*`. The signing secret is returned once, on creation. Failed deliveries with a 5xx or network error are retried up to three times. Private and loopback targets are blocked unless `webhooks.allowPrivateUrls` is `true` in the config.

Each delivery carries `X-Comms-Hub-Event`, `X-Comms-Hub-Delivery`, `X-Comms-Hub-Timestamp` and `X-Comms-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw request body. Verify it before parsing:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyCommsHubSignature(rawBody, header, secret) {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

`rawBody` must be the exact bytes received, not re-serialized JSON. Use `X-Comms-Hub-Delivery` to ignore duplicates.

## Custom frontends

`@comms-hub/contracts` (typed REST and SSE client, Hermes-safe) and `@comms-hub/react` (headless hooks) work with any UI, and the dashboard can serve any static build with `--public-dir <dir> --spa`. The integration blocks (`IntegrationsPanel`, `GoogleAuthDialog`) take a `hub` prop of `{ baseUrl, token?, demo? }`. See [custom-frontends.md](custom-frontends.md).
