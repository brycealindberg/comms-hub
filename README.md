# Comms Hub

**Run one self-hosted inbox for 11 channels.** Search across conversations, see who needs a reply and prepare an answer from the web dashboard, the CLI or an AI agent using MCP. Every outgoing message goes through the same fail-closed safety gate. Give contractors a separate workspace for just the conversations you share.

One Node process stores messages in SQLite with full-text search. You choose the channels, credentials and storage location. Every channel starts disabled. You can try the inbox without connecting an account.

[Quickstart](#quickstart) · [Channel capabilities and risks](docs/channel-matrix.md) · [Migrate from CommsKit](docs/migrating-from-comms-kit.md) · [Integrations](docs/integrations.md)

## Quickstart

Run commands from the repository root with **Node 22.18+** and npm. Choose one column. Docker needs Compose 2.24+ and uses Node on the host for the one-time setup.

| | Docker Compose | Local Node + CLI | Offline demo |
| --- | --- | --- | --- |
| First time | `npm ci && npm run cli -- init --yes` | `npm ci && npx --no-install comms-hub init` | `npm --prefix packages/web ci` |
| Start | `docker compose up` | Load the generated environment below, then `npm run start` | `npm run web:dev` |
| Try it | [Open the inbox](http://127.0.0.1:4741) | Run `comms-hub doctor` in a second terminal | [Open sample conversations](http://localhost:5173/?demo=1) |
| What runs | Hub and dashboard | Hub API, optional dashboard | Fictional data in the browser, no Hub or accounts |

`init` creates private `comms.config.json` and `.env` files (mode 0600) and refuses to overwrite either. Keep both out of version control. The demo needs the local development server. The web dashboard supports desktop and mobile browsers. This checkout does not ship an offline PWA.

### Run locally

For a fresh checkout, run these commands in a POSIX shell. If you already ran the setup in the table, skip `npm ci` and `comms-hub init`. Load only a trusted, shell-compatible `.env`, such as the one just generated.

```sh
npm ci
export PATH="$PWD/node_modules/.bin:$PATH"
comms-hub init
set -a
. ./.env
set +a
npm run start
```

Wait for the listening address. In a **second terminal** in the same directory, connect the CLI to the running Hub. `doctor` needs the server online.

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
set -a
. ./.env
set +a
comms-hub doctor
comms-hub recent
```

An empty inbox is expected before the first sync. To add the dashboard, run `npm --prefix packages/web ci && npm run web:build && npm run web:serve` in the second terminal. The same CLI setup works against a local Compose instance.

**Keep port 4741 private.** The dashboard adds the owner's bearer token to API requests. Anyone who can reach it can act as the owner. The Hub listens on `127.0.0.1:4740` by default. Check liveness with `curl http://127.0.0.1:4740/healthz`. Use authenticated `GET /api/health` for channel details.

## Connect a channel

1. Check the [channel matrix](docs/channel-matrix.md) for transport requirements and terms of service. **Unofficial bridges can lead to account restrictions or bans.** This repository tests with fake transports. Treat live operation as unverified, particularly for experimental channels.
2. Follow [channel setup](docs/integrations.md#modular-channel-selection). Set one channel's `enabled` to `true` in `comms.config.json`. Put credentials in the environment variables named by its `*Env` fields. See the [example config](comms.config.example.json). Keep `allowSends` off while checking reads.
3. Restart the local Hub with the updated environment, or run `docker compose up -d --force-recreate hub`. Run `comms-hub doctor` and compare `comms-hub recent` with the source inbox. A bridge on the host needs an address reachable **from the container**.
4. Before enabling `allowSends`, stop other senders for that account. Group sends also need `allowGroupSends` where supported. Start with a conversation you control.

| Channels | Connection and limits |
| --- | --- |
| WhatsApp, Instagram, Slack | Unofficial bridges. WhatsApp supports Matrix or wa-shim, Instagram uses Matrix, and Slack uses a session bridge. |
| Gmail, Google Chat | Google APIs. Gmail supports multiple OAuth mailboxes. Google Chat uses a user token and is experimental. |
| iMessage, Upwork | iMessage needs a Mac or compatible daemon. Upwork uses a bridge or edge worker for room messages, with text-only sends. |
| Calls, Instantly | Calls imports transcripts read-only. Instantly replies to received lead email. |
| Telegram, Chatwoot | Experimental bot updates or HTTP bridge for Telegram. Chatwoot supports customer replies, private notes and conversation status. |

Moving an existing account? Follow the [CommsKit migration guide](docs/migrating-from-comms-kit.md) for command equivalents, offline JSONL import and the single-writer handover.

## Self-Hosted Calls & Automatic Recording

Run this from the repository root on a Linux server with Docker Compose v2 and Python 3.

```sh
./scripts/setup-calls.sh
```

Setup finds Tailscale or asks how you want to connect. It creates passwords, starts the [Web Phone](docs/calls.md) and checks the services. Open the printed address and sign in as `operator` with `WEB_PHONE_PASSWORD` from `deploy/calls/.env`.

**Get everyone’s consent before joining.** New Calls installations record automatically with a gentle beep. For manual confirmation, open **Calls → Setup & Auto-Record → Recording notice → Ask me to confirm before recording**. Search `calls` in the inbox for saved recordings and local Whisper transcripts.

## Work from the terminal

Use `comms-hub --help` for flags or substitute `npm run --silent cli --` for `comms-hub` with the same environment. These commands read the Hub's stored data.

```sh
comms-hub digest --hours 8 --channels slack,gmail --json
comms-hub recent --limit 10
comms-hub find "launch date"
comms-hub receipts --json
```

`digest` summarizes conversations and alerts without contacting providers. Check for stale channels before acting. Use `--include-groups` or `--include-answered` to expand the default summary. Use `read <threadId>` for history. `receipts` returns a checkpoint for incoming messages. Save the cursor after processing each page and resume with `receipts --since N`. Start at 0 for all retained receipts.

### Review before sending

1. Run `comms-hub prepare <threadId> --text "Draft text"`. For files, first run `comms-hub upload <threadId> <filePath>` and add `--attachments <id>` to prepare. Neither command sends the message.
2. Review the destination, exact text, files and policy findings. The gate checks for secrets, contact holds, newer messages, restricted recipients, style, money and duplicates. A check that errors blocks the send. Prepare again if the draft changes.
3. Only after approval, use the returned draft ID and SHA-256 text hash with `comms-hub send <draftId> --hash <textHash> --request-id <uuid>`. The CLI generates a UUID if omitted. For retries, supply the same UUID for the same operation. If delivery is uncertain, check the destination and outbox before taking further action.

`react <messageId> <emoji>`, `edit <messageId> --text "..."` and `delete <messageId>` are **live actions** on supported channels. Use Hub message IDs from a thread read.

## Connect agents and apps

| Goal | Start here |
| --- | --- |
| Give an owner agent MCP tools | Run `comms-hub mcp` over stdio or connect to `http://127.0.0.1:4740/api/mcp` with bearer auth. Try `comms_digest`, `comms_read_thread` and `comms_search`. Writes use `comms_prepare_message` and `comms_send_message`. [MCP configuration](docs/integrations.md#mcp) |
| Build a REST client | Fetch [OpenAPI 3.1](docs/integrations.md#rest-and-openapi-31) from `GET /api/openapi.json`. Subscribe to `GET /api/events` for server-sent events. Use [durable receipts](docs/integrations.md#catch-up-without-a-public-endpoint) to recover after downtime. |
| Notify a service | Create a paused, metadata-only [webhook](docs/integrations.md#notify-an-agent-or-app). Verify signatures with a sample delivery before enabling it. |
| Share selected conversations | Set up [contractor access](docs/integrations.md#contractor-access) with a separate listener and Cloudflare Access application. Contractors can submit drafts for approval. Direct sending and AI sending require separate permission. Keep the owner token private. |
| Extend the Hub | Build a [custom frontend](docs/custom-frontends.md) using the typed client and React hooks, or [add a plugin or bridge](docs/plugins-and-bridges.md). |

```sh
curl -fsS -H "Authorization: Bearer $COMMS_HUB_TOKEN" http://127.0.0.1:4740/api/openapi.json
```

## Operate and develop

- **Storage** lives under `./data` for a local install or `/data` in the Compose volume `hub-data`. Back up SQLite and media together while the Hub is stopped. Protect backups like the inbox itself.
- **Classification** accepts exact domains in `classification.promoDomains`, full addresses in `automatedSenders` and client IDs in `partnerClientIds`. See the [configuration example](comms.config.example.json).
- **Services** include an optional [Mac dashboard](docs/integrations.md#keep-the-dashboard-running-on-a-mac), [Upwork worker](ops/linux/comms-hub-upwork.service) and [watchdog timer](ops/watchdog/comms-hub-watchdog.timer). Review the [Linux installer](ops/linux/install.sh) before use. It removes remote files absent from the source checkout.
- **Contributing** starts with the [architecture boundaries](docs/adr/0001-architecture-and-boundaries.md). Use fake transports and fictional data. The scrub check scans tracked paths and current contents, excluding untracked files and Git history.

```sh
npm ci && npm --prefix packages/web ci
npm run lint && npm run typecheck && npm test && npm run scrub:check
```

[MIT license](LICENSE)
