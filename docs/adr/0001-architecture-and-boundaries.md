# ADR 0001: Modular Architecture, One Owner Per Concept, and Hermes-Safe Contracts

## Context
Per-channel scripts and out-of-tree relays duplicated outbound safety checks, contact resolution, and sync cursors across hosts.

## Decision
1. **One canonical Hub (`@comms-hub/core`)** owns:
   - Contact & identity resolution, client routing (`unsorted` fallback; never drop unknown senders)
   - SQLite WAL + FTS5 canonical store (`threads`, `messages`, `attachments`, `outbox`, `gate_audit`, `channel_health`)
   - Central fail-closed Outbound Policy Engine (`prepare` -> exact SHA-256 `textHash` + UUID `clientRequestId` -> `send`)
   - Real-time SSE event broker & Mac Edge outbox coordination
2. **Hermes-safe `@comms-hub/contracts`**:
   - Zero Node-only imports and zero unpolyfilled `Intl` constructors so BT3 Mobile (Expo/React Native), BT3 Web, custom dashboards, and CLIs import one wire contract verbatim.
3. **Strictly isolated adapters (`packages/adapters/*`)**:
   - Each adapter imports only `@comms-hub/contracts`, `@comms-hub/adapter-sdk`, and Node stdlib.
   - Cloud-affinity adapters run in-process or as separate processes on the Linux hub host. Mac-affinity adapters (`imessage`) run inside a single `comms-mac-edge` LaunchAgent on macOS.
4. **In-memory fakes in all tests**:
   - Zero live channel API calls in unit or conformance tests.
