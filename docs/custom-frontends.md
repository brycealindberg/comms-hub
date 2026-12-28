# Custom Frontends & UI Kit

Comms Hub separates its real-time client state from its visual shell so you can run the built-in Base UI + shadcn web app out of the box, theme it with CSS variables, or build your own custom frontend in React, Next.js, Vite, or Tauri.

## Architecture

| Layer | Package | Role |
|---|---|---|
| Typed HTTP + SSE SDK | `@comms-hub/contracts` | `CommsHubClient`, types, policy gate contracts, FTS5 search, attachment URLs, message mutations (`reactMessage`, `editMessage`, `deleteMessage`, `uploadAttachment`, `syncNow`) |
| Headless React hooks | `@comms-hub/react` | `CommsHubProvider`, resumable SSE (`lastSeq`), optimistic reactions/edits/deletes with rollback, two-phase fail-closed `useComposer`, `useThreads`, `useThreadMessages`, `useSearch`, `useDigest`, `useHubHealth`, `useProfiles` |
| Reference web app + UI blocks | `@comms-hub/web` | Vite + React 19 + Tailwind CSS v4 + **Base UI (`@base-ui/react`) + shadcn/ui** primitives (`src/components/ui/`) and 12 composable inbox blocks (`src/components/comms/`) |
| Same-origin BFF | `@comms-hub/dashboard` | Serves any static SPA (`--public-dir <dir> --spa`), proxies `/api/*` with hub bearer auth kept server-side, strips `/api/edge/*`, streams `/api/events` SSE |

## Running the Reference Web UI

```bash
# Install & build the web app
npm --prefix packages/web ci
npm run web:build

# Serve behind the authenticated same-origin BFF
COMMS_HUB_URL=http://127.0.0.1:4740 \
COMMS_HUB_TOKEN=... \
npm run web:serve
```

For fast local development with hot reload:

```bash
# Offline fictional demo mode (zero live data, zero outbound sends)
npm run web:dev
# Open http://localhost:5173/?demo=1
# Dark theme: http://localhost:5173/?demo=1&theme=dark
# Deep links: ?view=needs-you | ?view=all | ?view=noise | ?view=digest | ?view=channels
```

## Building Your Own Frontend

### Option 1 — Restyle `@comms-hub/web` via CSS tokens

All colors in `packages/web/src/components/ui/` and `packages/web/src/components/comms/` read exclusively from semantic CSS variables in `packages/web/src/index.css` (`--background`, `--card`, `--sidebar`, `--foreground`, `--muted-foreground`, `--primary`, `--accent`, `--border`, `--status-success-*`, `--status-warning-*`, `--status-danger-*`). Swap the `:root` and `.dark` token blocks to match any brand without editing a single component.

### Option 2 — Compose the Base UI blocks in a custom layout

Import any subset of the 12 blocks from `packages/web/src/components/comms`:

```tsx
import { CommsHubClient } from "@comms-hub/contracts";
import { CommsHubProvider, useHubHealth, useThreads } from "@comms-hub/react";
import { ThreadList, ConversationView, ComposerBar } from "@comms-hub/web/src/components/comms";
```

Every block is capability-driven: channels, transport badges (`Official API`, `Matrix`, `HTTP Bridge`, `Webhook`, `Edge`, `Plugin`), and per-platform controls (replies, emoji reactions, inline edit, delete, attachments, voice notes, Gmail archive/trash/labels/reply-all/forward) render dynamically from `GET /api/health` without hardcoding channel IDs.

### Option 3 — Pure headless with `@comms-hub/react`

Build a completely custom UI (mobile shell, Tauri menu-bar inbox, CRM sidebar) on top of `@comms-hub/react`:

```tsx
import { CommsHubClient } from "@comms-hub/contracts";
import {
  CommsHubProvider,
  useThreads,
  useThreadMessages,
  useComposer,
} from "@comms-hub/react";

const client = new CommsHubClient({ baseUrl: window.location.origin });

export function CustomInbox() {
  return (
    <CommsHubProvider client={client}>
      {/* Your own components using useThreads / useThreadMessages / useComposer */}
    </CommsHubProvider>
  );
}
```

### Starting a chat with someone new

1. `client.listNewChatOptions({ contactId })`, or `{ address }` for one the person typed. It lists every enabled channel with the sending account and address, or a plain `reason` when `available` is false.
2. `client.prepareNewChat({ channel, contactId, address, accountId, text, subject })`. A new email needs a `subject`. If a one-to-one chat with that address exists, the draft goes there and `newChat` is false. If the chat under that address also lists someone else, the call fails with `new_chat_unavailable`, and the option's `threadId` names the chat to open.
3. Show the person the exact `address` and text. Send with `client.sendMessage` as for a reply, plus `confirmations.newChatTo` set to that address when `newChat` is true. The hub refuses a first message without it, also when the policy mode is `report`. If the chat started in the meantime, it also needs `raceOk`: show the new messages first. If an earlier message to that address may have gone out, it also needs `resendOk`.

`policy.firstMessagesPerDay` limits new chats per account in 24 hours. It defaults to 10. Use the `threadId` you get back: it stays valid when the channel reports the chat under its own id.

`client.getContactLatestThread(contactId)` returns the newest one-to-one chat with a contact, matched by address and never by name. It skips a chat that also holds someone else's number or email.

### Deploying a Custom Frontend on `@comms-hub/dashboard`

Point `@comms-hub/dashboard` at any compiled static SPA directory:

```bash
node packages/dashboard/src/main.ts \
  --public-dir /path/to/your-frontend/dist \
  --spa
```

Or via environment variables:

```bash
COMMS_DASHBOARD_PUBLIC_DIR=/path/to/your-frontend/dist
COMMS_DASHBOARD_SPA=true
```
