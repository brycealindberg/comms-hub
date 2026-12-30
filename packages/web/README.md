# @comms-hub/web

The composable web frontend for comms-hub: **Vite 6 + React 19 + TypeScript + Tailwind CSS v4 + shadcn/ui on Base UI (`@base-ui/react`) + Lucide icons**.

It is a self-contained Vite app. It is not a root npm workspace, so it has its own `package.json` and `package-lock.json`. It imports `@comms-hub/contracts` straight from `../contracts/src` through a Vite alias and tsconfig `paths`, so there is no extra build step.

## Run it

```bash
cd packages/web
npm install
npm run dev            # http://localhost:5173, /api proxied to the dashboard
npm run typecheck
npm run build          # writes dist/
npm run build:contractor  # writes dist-contractor/
npm run preview
```

- **Live hub:** `/api` is proxied to `COMMS_DASHBOARD_URL` (default `http://127.0.0.1:4741`). The proxy turns off buffering for `text/event-stream`, so `/api/events` streams cleanly.
- **Offline demo:** open `http://localhost:5173/?demo=1`. This uses `src/lib/demoClient.ts`, an in-memory `CommsHubClient` with fully fictional data and no network calls (see below).
- **Theme:** `?theme=dark` or `?theme=light` forces a theme for deterministic screenshots. Otherwise the saved choice in `localStorage` (`comms-hub-theme`) applies, then the OS preference.

## The contractor's app (`src/contractor/`)

A contractor gets the same app with only the conversations that were shared with them (see [ADR 0003](../../docs/adr/0003-contractor-workspace.md)). A person who may [send without approval](../../docs/adr/0004-contractor-direct-send.md) gets a Send button. It is a second Vite entry, `contractor.html`, built from the same components.

- **Try it:** `http://localhost:5173/contractor.html?demo=1` on the dev server. Add `&send=1` for a person who can send, and `&ai=1` for one whose AI tools can send too. The demo is in `src/contractor/demo.ts` and is not part of a build.
- **Build:** `npm run build:contractor` writes `dist-contractor/` with an `index.html`. The hub serves that folder on the contractor listener, and the Docker image builds it.
- **Data:** `client.ts` calls the contractor's API and `adapt.ts` turns its answers into the types the shared components take. There is no event stream: lists load every 10 seconds, the open conversation every 5, and nothing while the tab is hidden.
- **Content security policy:** no inline scripts, no `<style>` elements and no other origins. Styles that Base UI would add in a `<style>` element are in `contractor.css`.
- **Imports:** import shared components from their own files, not from `components/comms/index.ts`. The index puts the owner's views in this build too.

## Theming

All colour comes from semantic CSS variables in [`src/index.css`](src/index.css), with `:root` for light and `.dark` for dark. Every foreground/background pair was pre-checked at ≥ 4.8:1 (WCAG AA). Components only use the semantic utilities that map to these variables:

| Token | Utility examples |
| --- | --- |
| `--background` / `--foreground` | `bg-background`, `text-foreground` |
| `--card`, `--popover` (+ `-foreground`) | `bg-card`, `text-popover-foreground` |
| `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive` (+ `-foreground`) | `bg-primary text-primary-foreground`, `text-muted-foreground` |
| `--border`, `--input`, `--ring` | `border-border`, `border-input`, `ring-ring/50` |
| `--status-{success,warning,danger}-{bg,fg}` | `bg-status-warning text-status-warning-foreground` |
| `--sidebar`, `--sidebar-foreground`, `--sidebar-border` | `bg-sidebar text-sidebar-foreground` |

To re-theme, override the variables (in `src/index.css` or in a stylesheet loaded after it). Don't edit the components. House rules for this package:

- Use semantic tokens only. No raw palette classes (`bg-blue-500`) and no `dark:` colour overrides in components; `.dark` swaps the variables instead.
- Use `flex`/`gap-*` for spacing, never `space-x-*`/`space-y-*`. Use `size-*` for square boxes, `truncate`, `cn()` for conditional classes, and `minmax(0, 1fr)` grid tracks (Tailwind's `grid-cols-N` already does this).
- Keep the hues to teal and warm neutrals.

[`components.json`](components.json) is configured for the shadcn CLI (`style: base-nova`, `baseColor: stone`, Lucide, `@/` aliases). `npx shadcn@latest add <component>` will drop new Base UI components into `src/components/ui/`. After adding one, replace any raw palette or `dark:` classes it brings with tokens.

## UI kit (`src/components/ui/`)

These are shadcn/ui components written against Base UI 1.10 primitives. No Radix and no cmdk:

`alert`, `avatar`, `badge`, `button`, `card`, `checkbox`, `command`, `dialog`, `dropdown-menu`, `empty`, `field`, `input`, `label`, `popover`, `scroll-area`, `select`, `separator`, `sheet`, `skeleton`, `switch`, `tabs`, `textarea`, `toggle`, `toggle-group`, `tooltip`.

Base UI conventions (they differ from Radix-based shadcn):

```tsx
// Custom triggers use `render`, never `asChild`.
<DialogTrigger render={<Button variant="outline" />}>Open</DialogTrigger>

// A Button rendered as a non-button needs nativeButton={false}.
<Button render={<a href="/docs" />} nativeButton={false}>Docs</Button>

// Select takes `items`, and the placeholder is a `{ value: null }` item.
const items = [{ label: "Any channel", value: null }, { label: "Gmail", value: "gmail" }];
<Select items={items}>
  <SelectTrigger><SelectValue /></SelectTrigger>
  <SelectContent>{items.map((i) => <SelectItem key={i.label} value={i.value}>{i.label}</SelectItem>)}</SelectContent>
</Select>

// ToggleGroup values are arrays. Single-select is the default; add `multiple` for multi-select.
<ToggleGroup value={[filter]} onValueChange={(v) => setFilter(v[0])}>...</ToggleGroup>

// Command is built on Base UI's inline Autocomplete: pass `items` and render items from a function.
<Command items={threads} itemToStringValue={(t) => t.title}>
  <CommandInput />
  <CommandEmpty>No results.</CommandEmpty>
  <CommandList>{(t) => <CommandItem key={t.id} value={t}>{t.title}</CommandItem>}</CommandList>
</Command>
```

Badges and alerts also have `success`, `warning` and `danger` variants, which use the status tokens.

## Building a custom frontend

- **Data:** `createHubClient()` in `src/lib/hubClient.ts` returns `{ client, demo }`. `client` matches the public surface of `CommsHubClient` from `@comms-hub/contracts` (`CommsHubClientLike`), so the live client and the demo client can be swapped freely.
- **Components:** copy `src/components/ui/*`, `src/lib/utils.ts` and the variable blocks from `src/index.css` into another Vite or React app, or import them from this package through a path alias.
- **Theme helpers:** `src/lib/theme.ts` (`resolveInitialTheme`, `applyTheme`, `setTheme`, `toggleTheme`) and the `useTheme()` hook.

## Demo client (`?demo=1`)

`DemoCommsHubClient` is entirely fictional (example.com addresses and 555 numbers):

- **Teams:** Northstar Studio, Harbor Freight Co. and Alder Systems.
- **Channels:** Gmail (official API), WhatsApp (Matrix bridge), Telegram (custom HTTP bridge), Linear (webhook), iMessage (Mac Edge) and Upwork (remote edge, shown as degraded).
- **Noise threads:** a newsletter and an OTP.
- **Voice note:** includes a Whisper transcript.
- **Contractor drafts:** three replies wait under "Drafts to approve". One is an email and names its recipient.
- **People & access:** `?demo=1&view=people` opens four made-up people in different states. Add `&fail=save` to make every save there fail, or `&fail=load` to make the list fail to load.
- **Outbox:** one item already sits in `queued (Mac Edge)`.
- **Also seeded:** style profiles, contacts (one do-not-contact, one VIP hold), a digest and an SSE-style event stream.

`prepareMessage` / `sendMessage` simulate the fail-closed Outbound Policy Engine. Checks run in order: markup/secrets → DNC/holds → race guard → dev guard (group-send lock) → draft style → money lock (`$`, invoice, rate…) → dedup. A check that throws produces a `gate_error` and the send is refused. `sendMessage` enforces all of these:

- a UUID `clientRequestId`, with idempotent replays;
- an exact SHA-256 text-hash match against the prepared draft;
- draft expiry;
- every required confirmation (`moneyOk`, `raceOk`, `devOk`, `resendOk`, `typedYes`).
