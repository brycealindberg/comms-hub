# @comms-hub/calls

Node 22.18+ with no runtime packages. Run `node --test packages/calls/test/*.test.ts` from the repository root. Tests use in-memory SQLite, loopback HTTP and fake provider transports.

## Host integration

1. Construct `CallsStore` from an existing `DatabaseSync` or a path. The default is in memory. The host owns the database lifetime.
2. Construct `CallsService` with the store, media engine and transcriber. Configure trusted source adapters, notifiers and an optional recorder. Pass the same store as `devices` to `ApnsVoipNotifier`. Supply `onError` to observe isolated notification failures.
3. Feed authenticated bridge events through `source.normalize(input)`. Pass each non-null result to `await service.handleEvent(event)`. Use a unique source ID for each bridge account. The Matrix adapter handles inbound signaling. Register a dial-capable source for outbound calls.
4. Mount `createCallsRouter(service, auth, focus)` before any request body parser. Await the handler. The optional `MatrixRtcJwtFocus` also handles `/livekit/jwt/healthz` and `/livekit/jwt/sfu/get` outside `/api/calls`. See [MatrixRTC setup](../../docs/calls.md#whatsapp-and-matrixrtc). The host verifies credentials and returns `{ identity, scopes }` or null. The host should enforce its outbound policy before granting dial access.
5. Set `mediaDir` for durable playback or persist audio yourself in `onCallCompleted({ call, recordings })`. Each recording carries a Blob. SQLite keeps metadata, structured turns and transcript text. The callback runs after completion and has no built-in retry queue. Arrange durable attachment storage in the host.

An outgoing WhatsApp call stays `ringing` until the other person answers. It then becomes `active` and automatic recording starts. Joining while it rings connects your audio but records nothing. Dialing returns 409 while another call from the same source is open. Calls include `contactName` when the `directory` knows the room.

One service instance serializes lifecycle operations per call. Call IDs double as LiveKit room names. Configure the client with the corresponding LiveKit server URL. Participant tokens last five minutes.

## HTTP contract

All paths below are relative to `/api/calls`. Only exact scopes are accepted.

| Scope | Request | Body or result |
| --- | --- | --- |
| `calls:read` | GET / or /:id | Latest 100 calls or one call with track metadata |
| `calls:read` | GET /:id/audio or /:id/tracks/:name/audio | Ogg mix or individual track, supports a single byte range |
| `calls:read` | GET /events | SSE `call` events with the updated call as JSON |
| `calls:dial` | POST /dial | `{ "sourceId": "plugin", "contact": "alice" }`. For WhatsApp, `{ "sourceId": "matrix-rtc", "contact": "<contact id>" }` |
| `calls:dial` | GET /contacts?q=&limit= | People to call, newest chat first. `[{ "id", "name", "sourceId", "lastMessageAt" }]`, up to 50. Empty without a `directory` |
| `calls:join` | POST /:id/join | Optional `{ "record": true }`. Returns call, room, token and consent mode |
| `calls:join` | POST /:id/decline or /:id/hangup | No body |
| `calls:devices` | POST /devices or DELETE /devices/:id | Register with `{ "id": "phone", "kind": "apns-voip", "token": "abcd" }` or disable by ID |
| `calls:ingest` | POST /:id/recordings | Multipart form up to `maxRecordingBytes` (250 MiB default) |
| LiveKit JWT | POST /webhooks/livekit | Raw body verified against the signed SHA-256 digest |

## Recording

A configured recorder starts on join, or on answer for an outgoing WhatsApp call, and receives the effective consent mode. Contact overrides take precedence. With no recorder, request native recording by setting `record` on join. This is allowed only with notice mode `off`. A beep or announcement requires a recorder that implements it.

Upload the [native recorder](../call-recorder/README.md) multipart form with track offsets or three Opus-in-Ogg files with multipart field names `remote.ogg`, `local.ogg` and `call.ogg`. Synchronize both speaker tracks to the same start time. Hangup sets `endedAt` and leaves recorded calls in `recording` until upload. Uploading while still connected keeps the call active and persists tracks and transcript without deleting the room; hanging up later completes the call once. Only speaker tracks go to Whisper. Plain-text responses have no timing data and use a single turn at 00:00. The mixed track goes to the completion callback alongside both originals.
