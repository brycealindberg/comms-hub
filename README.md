# comms-hub

Modular, self-hostable, headless omnichannel communications hub with a typed REST + SSE API, fail-closed outbound safety engine, Mac Edge Worker for macOS-bound channels (iMessage), and pluggable channel adapters.

Built to power **BT3 Mobile & Web**, custom frontends/dashboards, and AI agent CLIs/MCP servers over one unified contract (`@comms-hub/contracts`).

## Architecture

- **`@comms-hub/contracts`**: Zero-dependency, Hermes/React-Native-safe TypeScript wire contract (`msgschema/2`, `ChannelAdapter`, `GateVerdict`, REST + SSE client, client-grouping & "Needs You" helpers).
- **`@comms-hub/adapter-sdk`**: Plugin authoring utilities (backoff, phone/email normalization, cursor store, reusable `runAdapterConformanceSuite`), a generic `MatrixAdapter` for any bridged protocol, and the config-only `HttpBridgeAdapter`.
- **`@comms-hub/core`**: Lightweight Node 22+ daemon using built-in `node:sqlite` (WAL + FTS5), central fail-closed Outbound Policy Engine, contact/client router, media/Whisper pipeline, Tailscale/Cloudflare Access auth, and SSE event broker.
- **`packages/adapters/*`**: Strictly isolated adapters for **WhatsApp** (`mautrix`/`wa-shim`), **Instagram** (Matrix), **Slack** (session bridge), **Gmail** (multi-account OAuth API), **Upwork** (rooms/stories), **Calls** (read-only transcripts), **Instantly**, **Telegram** (experimental), **Google Chat**, **Chatwoot**, and **iMessage** (Mac Edge pinned `imsg` or optional `imessage-rs`).
- **`packages/edge-mac`**: Single macOS LaunchAgent hosting Mac-affinity adapters (iMessage) with durable outbox pull and offline queuing.
- **`packages/cli`**: Thin `comms-hub` CLI + stdio MCP server over the Hub API.
- **`packages/react`**: Headless React 19 hooks (`CommsHubProvider`, resumable SSE, optimistic reactions/edits/deletes, fail-closed `useComposer`).
- **`packages/web`**: Composable **Base UI (`@base-ui/react`) + shadcn/ui** web inbox and reusable component blocks (`src/components/comms/`) supporting dynamic channels, emoji reactions, inline edits/deletes, voice notes, Gmail actions, and offline `?demo=1` mode.
- **`packages/dashboard`**: Same-origin BFF that serves `@comms-hub/web` (or any custom SPA via `--public-dir <dir> --spa`) while keeping Hub bearer credentials server-side.

## Quickstart

```bash
npm ci
cp comms.config.example.json comms.config.json
export COMMS_HUB_TOKEN="$(openssl rand -hex 32)"
COMMS_HUB_CONFIG=comms.config.json npm run start
```

Verify a change with `npm run lint && npm run typecheck && npm test && npm run scrub:check`. CI also type-checks and builds the web app.

The scrub check scans tracked paths and current file contents for likely credentials, phone numbers, WhatsApp IDs and known private names. It reports locations without printing matching text. It does not scan Git history or untracked files.

Use `.test` or `.example` for fixture domains, `+1555010xxxx` or North American `555-01xx` numbers for phones, and `1000000000000xx` for WhatsApp LIDs. Existing normalization tests also use the fictional 555 area code, the Australian fiction number `0491 570 006` and its normalized forms, a UK-prefixed 555 collision case, and repeated eight-digit LIDs of 8s or 9s.

### Docker Compose

From a fresh checkout with Node 22.18+ and Docker Compose 2.24+:

```bash
npm ci
npm run cli -- init --yes
docker compose up --build
```

Open [the inbox](http://127.0.0.1:4741). The Hub listens on `127.0.0.1:4740` for REST and `/mcp`. Only `GET /healthz` provides public liveness. Detailed health requires authentication. The dashboard injects the bearer token server-side, so **keep the dashboard port private**. Anyone with access to it can use the owner's API.

`init` prompts for an optional name in a terminal. Use `--owner "Sam"` or `--yes` for unattended setup. It refuses to overwrite either file. Both files are private (0600), and every channel starts disabled. Edit `comms.config.json` and add channel credentials to `.env`, then recreate the Hub with `docker compose up -d --force-recreate hub`. Keep one writer per channel.

The named volume `hub-data` holds SQLite and media under `/data`. Container defaults override local file settings via `COMMS_HUB_HOST`, `COMMS_HUB_PORT`, `COMMS_HUB_DB_PATH` and `COMMS_HUB_MEDIA_DIR`. Keep the container host reachable from the dashboard and the storage paths under `/data`.

### Terminal and agent commands

```bash
node --env-file=.env packages/cli/src/main.ts doctor
docker compose exec hub node packages/cli/src/main.ts digest --hours 8 --channels slack,gmail --json
```

With `COMMS_HUB_TOKEN` exported, use `npm run --silent cli -- <command>`. Try `recent` for threads with previews, `find "invoice"` for full-text search, or `receipts` to checkpoint arrivals. Pass the returned cursor to `receipts --since N` after processing each page. Start at 0 to read all retained receipts.

`upload <threadId> <filePath>` checks the thread and stages a reusable attachment. It sends nothing. Use the returned ID with `prepare <threadId> --attachments <id>`, review the draft, and use the standard hash-checked send command. Run `--help` for reactions, edits, deletion and decision feedback.

### Import CommsKit full reads

`@comms-hub/contracts` exports `fromMsgschemaV1`, `toMsgschemaV1` and `importKitArchive`. Pass an iterable of JSONL lines for one account. The importer accepts messages, single-chat and multi-room full reads, and full reads stored as JSON in a row's `body`. It yields Hub events without opening files or making requests.

```ts
import { importKitArchive } from "@comms-hub/contracts";

for (const event of importKitArchive(jsonl.split("\n"), "workspace-id")) {
  hub.ingestInboundEvent(event);
}
```

Use a separate offline Hub for historical imports to avoid triggering live notifications. Attachment metadata is preserved without copying file contents. A missing timestamp maps to zero. Conversion errors identify the source line and stop iteration.

## Use only what you need

Every channel is off until you enable it in `comms.config.json`, and sending stays off until `allowSends` is `true`. [docs/integrations.md](docs/integrations.md) covers channel selection, Google permissions, fast sync, MCP, REST and OpenAPI, webhooks, custom frontends and the Mac dashboard service (`ops/mac/install-dashboard.sh`).

### Customize mail classification

In your private `comms.config.json`, set `classification.promoDomains` to exact domains and `classification.automatedSenders` to full email addresses. Matching ignores case and adds to the built-in rules. A domain entry does not include subdomains. Known contacts and actionable alerts retain their existing priority. Use `classification.partnerClientIds` for client IDs that should default to Partner when no contact role is known. See [the example config](comms.config.example.json).

### Notify agents and apps

Use **Channels & Bridges → Webhooks** to [subscribe to incoming messages](docs/integrations.md#notify-an-agent-or-app) across all channels or filter by channel, account, client, thread, sender, conversation type, attachment or keyword. Test a paused subscription with sample data. Agents without a public URL can [poll individual message receipts](docs/integrations.md#catch-up-without-a-public-endpoint) through MCP or REST and resume after downtime.

### Work with contractors

Give a contractor their own page, and tools for their AI app, with only the conversations you choose. They write drafts, and nothing is sent until you approve it, or you let a person you trust, and their AI app, send on their own. See [Contractor access](docs/integrations.md#contractor-access) for the setup, including [MCP with Cloudflare Access](docs/integrations.md#connect-a-contractors-ai-app).

### Build a custom dashboard or frontend

Run the built-in Base UI + shadcn web app or build your own UI on `@comms-hub/react` and `@comms-hub/contracts`:

```bash
npm --prefix packages/web ci && npm run web:build
npm run web:dev   # offline demo at http://localhost:5173/?demo=1
npm run web:serve # serve dist/ behind @comms-hub/dashboard BFF
```

See [docs/custom-frontends.md](docs/custom-frontends.md) for CSS-variable theming, composable UI blocks, headless `@comms-hub/react` hooks, and `--public-dir` SPA serving.

## Cached digest

Use the normal hub bearer credential for `GET /api/digest` or call `client.digest()`. The endpoint reads SQLite thread summaries, latest messages and stored channel health. It makes no upstream requests. `Server-Timing` reports digest processing in milliseconds.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `hours` | 24 | Look back this many hours, up to 8760 |
| `channels` | All enabled | Comma-separated channel IDs |
| `since` | 0 | Only include messages newer than this epoch millisecond within the window |
| `includeGroups` | false | Expand group chatter. The response always includes the full group count |
| `includeAnswered` | false | Include conversations where the owner sent the last message |
| `limit` | 100 | Maximum per section, from 1 through 1000 |

`items` contains direct conversations, mentions and asks. `alerts` contains automated notices. The digest excludes muted, snoozed and deleted conversations. Channel counts cover the window before filtering. The item timestamp uses epoch seconds. The cursor and health timestamps use epoch milliseconds. A disconnected adapter or a sync older than ten minutes sets `stale`.

## Channel setup

1. Set WhatsApp `mode` to `matrix` or keep `wa-shim`. Set the Matrix homeserver URL and the environment references in [the example](comms.config.example.json). Configure the management room, bot Matrix ID and comma-separated self puppet IDs. For hosts without private DNS, `homeserverAddress` selects a private IP while HTTPS verifies the original hostname.
2. Enable Instagram after the owner signs in through the bridge. The hub reads joined Instagram portals without typing indicators or read receipts. It reports a degraded state if there are no portals. Keep sends disabled unless the hub is the sole writer. Gated sends check the bot login, reserve one of 40 writes per rolling day, enforce a 20-second gap and persist restriction holds for 24 hours in `instagram-guard.json` beside the database.
3. Add each Gmail mailbox to `channels.gmail.accounts` with `email`, a stable `accountId`, `clientIdEnv`, `clientSecretEnv` and `refreshTokenEnv`. Store the referenced values in a private environment file.
4. For Upwork on a separate host, set `mode` to `edge`. Install the persistent user service from [ops/linux](ops/linux) beside a checkout at `~/.local/opt/comms-hub-upwork` with production dependencies. Set `COMMS_HUB_URL` and `COMMS_HUB_EDGE_TOKEN` (and `UPWORK_ALLOW_SENDS=1` / `UPWORK_ALLOW_GROUP_SENDS=1` when outbound sends are enabled) in a mode-600 `~/.config/comms-hub/upwork.env`. The worker polls the Upwork outbox every 2.5s using a crash-safe ledger and direct `mcp2cli` streamable sends against the box OAuth lane, and reads the 100 most recent rooms through `mcp-bridge` each minute without signaling Mac Edge connectivity.
5. Keep `edge-mac` until the Rust daemon is ready. Set its credential and change `channels.imessage.backend` to `imessage-rs` to route reads and gated sends to the daemon. It accepts bearer-authenticated `GET /health`, `GET /chats?limit=N`, `GET /chats/:chatId/messages?limit=N&since=MS` and `POST /send`. The runner accepts imsg-style chat and message arrays or wrapped lists. Sends use `chatId`, `text` and `clientRequestId` and require a positive acknowledgment.

## Connect any other platform

Any other channel id can connect through a Matrix bridge (`mode: "matrix"`), an HTTP bridge in any language (`"http-bridge"`), push webhooks (`"webhook"`), a remote edge worker (`"edge"`) or an in-process JS/TS plugin (`"plugin"`). Each channel reports `displayName`, `transport` and `displayMeta` in `/api/health`, so frontends can render it without a hard-coded channel list. See [docs/plugins-and-bridges.md](docs/plugins-and-bridges.md) for the config and the HTTP contract.

## Linux deployment

Run [the installer](ops/linux/install.sh) from the repository root with the SSH host and optional root SSH alias as arguments. The defaults are `comms-hub-host` and `comms-hub-host-root`. The installer mirrors the checkout into the remote installation directory, removing files absent locally. It initializes quiet hours in UTC, disabled by default.

## Watchdog

Install [the watchdog units](ops/watchdog) in the hub user's systemd directory. Run `systemctl --user daemon-reload` and `systemctl --user enable --now comms-hub-watchdog.timer`. It checks the loopback health endpoint every five minutes and writes `health.json` and transition-only `watchdog.log` under `~/.local/state/comms-hub`. It restarts an unreachable hub or one with every local cloud poll stalled for more than ten minutes. Restarts are at least 30 minutes apart and limited to two in six hours. An authorization failure or a sleeping edge alone never triggers a restart.

## License

[MIT](LICENSE)

