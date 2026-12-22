# Agent rules for comms-hub

Modular, single-tenant, self-hostable omnichannel communications hub (WhatsApp, Slack, Gmail, iMessage, Upwork, and pluggable future channels).

## Architecture invariants

1. **Node 22.18+ direct `.ts` execution**: Use `erasableSyntaxOnly` TypeScript, `.ts` import extensions, and zero native C++ addons (`node:sqlite` + FTS5, `node:test`, built-in `fetch`).
2. **Hermes-safe `@comms-hub/contracts`**: `packages/contracts/` MUST have ZERO Node-only imports (`node:*`, `fs`, `path`, `crypto`, `Buffer`) and ZERO unpolyfilled `Intl` constructors (such as `Intl.RelativeTimeFormat` / `Intl.ListFormat`) so BT3 Mobile (React Native / Hermes), BT3 Web, and custom frontends can import it directly.
3. **Strict adapter isolation**: Every package under `packages/adapters/<name>/` may import ONLY `@comms-hub/contracts`, `@comms-hub/adapter-sdk`, and Node stdlib. Adapters MUST NEVER import `@comms-hub/core` internals or another adapter.
4. **Fail-closed Outbound Policy Engine**: Every outbound send from any client (BT3, CLI, MCP, custom dashboard) MUST pass through `prepare` -> `send` with exact SHA-256 text-hash verification, UUID `clientRequestId` idempotency, and ordered checks (markup/secret block -> DNC/holds -> race guard -> dev guard -> draft style -> money lock -> dedup). A check that errors refuses to send.
5. **No live network calls in tests**: All unit and conformance tests use in-memory SQLite (`:memory:`) and deterministic fake channel transports. Never point a test at live WhatsApp, Slack, Gmail, iMessage, or Upwork endpoints.
6. **Checks**: Verify every change with `npm run lint`, `npm run typecheck`, and `npm test`. Design-system lint (`@shadcn/lint`) runs on `packages/web/src` inside `npm run lint` (reproduce a single file with `npx eslint <file>`).
