# `@comms-hub/dashboard`

Ultra-lightweight, zero-dependency, bundler-free reference web dashboard and BFF reverse-proxy for [`comms-hub`](../../README.md).

## Why this exists

- **Zero bundler / zero runtime dependencies**: Plain Node 22+ `node:http` server + static HTML/CSS/ESM UI.
- **Browser never holds `COMMS_HUB_TOKEN`**: All `/api/*` REST and `/api/events` SSE traffic proxies through the local dashboard server, which injects `Authorization: Bearer <COMMS_HUB_TOKEN>` server-side.
- **Full `msgschema/2` + Fail-Closed Policy Gate UX**: Needs You inbox, collapsible By Client groups, channel filters, instant FTS5 search (`Cmd/Ctrl+K`), quoted replies, attachment & voice-transcript display, pending outbox status badges (`queued (Mac Edge)`, `sent`, `failed`), and inline two-phase `prepare -> Gate Confirmation -> send` flow.

## Run locally

```bash
COMMS_HUB_URL=http://127.0.0.1:4740 \
COMMS_HUB_TOKEN=your-hub-token \
node packages/dashboard/src/main.ts
```

Open [http://127.0.0.1:4741](http://127.0.0.1:4741).

### Options

| Flag / Env | Default | Purpose |
| --- | --- | --- |
| `--host` / `COMMS_DASHBOARD_HOST` | `127.0.0.1` | Bind host |
| `--port` / `COMMS_DASHBOARD_PORT` | `4741` | Bind port |
| `--hub-url` / `COMMS_HUB_URL` | `http://127.0.0.1:4740` | Upstream `comms-hub` base URL |
| `COMMS_HUB_TOKEN` | _(unset)_ | Server-side Bearer token injected into `/api/*` |
| `--public-dir` / `COMMS_DASHBOARD_PUBLIC_DIR` | built-in `public/` | Directory of built static assets to serve (e.g. `packages/web/dist` or a custom Vite/Next/Svelte static build) |
| `--spa` / `COMMS_DASHBOARD_SPA=true` | `false` | Serve `index.html` for extensionless non-`/api/*` GET/HEAD routes so client-side routers work on refresh |
| `--no-proxy` / `COMMS_DASHBOARD_PROXY=false` | `true` | Serve static assets only |

## Serving `@comms-hub/web` or a custom frontend

Point `--public-dir` (or `COMMS_DASHBOARD_PUBLIC_DIR`) at any built static frontend directory and pass `--spa` (or `COMMS_DASHBOARD_SPA=true`) when using client-side routing:

```bash
COMMS_HUB_URL=http://127.0.0.1:4740 \
COMMS_HUB_TOKEN=your-hub-token \
node packages/dashboard/src/main.ts \
  --public-dir packages/web/dist \
  --spa
```

All `/api/*` REST and `/api/events` SSE calls continue proxying through the BFF with server-side Bearer injection, `/api/edge/*` stays blocked (`403`), missing static assets with file extensions still return `404`, and `COMMS_HUB_TOKEN` never reaches the browser.

See [docs/custom-frontends.md](../../docs/custom-frontends.md) for using `@comms-hub/contracts` directly from React, Vue, Svelte, React Native (Hermes), CLI, or MCP clients.
