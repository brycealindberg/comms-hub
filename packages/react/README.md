# @comms-hub/react

Headless inbox hooks for React 18.3+ and React 19. Supply React and `@comms-hub/contracts` 0.1.0 as peers. This package exports TypeScript source. In Next.js, add both hub packages to `transpilePackages` and use the hooks in a client component.

```tsx
"use client";
import { useState } from "react";
import { CommsHubProvider, useThreads, useThreadMessages } from "@comms-hub/react";

function Inbox() {
  const [id, select] = useState<string | null>(null);
  const { threads } = useThreads();
  const { messages } = useThreadMessages(id);
  return <main>
    {threads.map(t => <button key={t.id} onClick={() => select(t.id)}>{t.title}</button>)}
    {messages.map(m => <p key={m.id}>{m.text}</p>)}
  </main>;
}

export default () => <CommsHubProvider><Inbox /></CommsHubProvider>;
```

By default, serve the hub through a same-origin proxy at `/api` with unbuffered SSE at `/api/events`. Keep server credentials in the proxy. Pass a stable `client` for a custom transport or demo, or configure `baseUrl` and `apiPrefix`. An explicit `eventSourceUrl` uses browser credentials. Bearer-authenticated streams otherwise use the client. Set `enableEvents={false}` to disable streaming.

Use `useCommsHub()` for connection status and `refreshAll()`. Health, profiles, digest and debounced search are available through `useHubHealth`, `useProfiles`, `useDigest` and `useSearch`.

With `useComposer(id)`, call `prepare({ text })` and show the draft verdict, findings and any voice preview. Collect required approvals explicitly before calling `send({ confirmations })`. Retry the same draft with `send()` and the same approvals to preserve its request ID. Call `discard()` on edits. Rewriting clears the prepared draft. The server verifies every send.
