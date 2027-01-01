# LiveKit call recorder

This service subscribes to Opus audio and can play a short recording chime when it joins. It writes one Ogg file per subscription without transcoding. After capture, FFmpeg applies each track's start delay and mixes the tracks into a 64 kbps Opus file. No browser or external egress service is required.

## Run

Build from the repository root. Supply a strong `RECORDER_API_KEY` through the environment and mount private storage writable by UID 65534.

```sh
docker build -t comms-call-recorder:test packages/call-recorder
docker run --rm -p 127.0.0.1:8091:8091 -e RECORDER_API_KEY \
  -v recordings:/recordings comms-call-recorder:test
```

For a single room, set `LIVEKIT_TOKEN` to a short-lived JWT. The equivalent explicit option is `--token`.

```sh
docker run --rm -e LIVEKIT_TOKEN -v recordings:/recordings \
  comms-call-recorder:test --url wss://example.com --room demo --out /recordings
```

The CLI uses the room name as the call ID by default. Use `--call-id` for repeated calls in one room. Existing call directories are never overwritten.

## HTTP contract

All routes require `Authorization: Bearer <RECORDER_API_KEY>`. Bind with `RECORDER_LISTEN_ADDR` (default `:8091`). Only trusted backend services should have access. The caller chooses both network destinations. Restrict outbound access to approved services and use TLS outside isolated test networks.

1. `GET /health` returns `{"status":"ok"}`.
2. `POST /recordings/start` accepts the JSON below and returns 202. Repeating the same call ID returns 200 with its current status. The process remembers terminal results for 24 hours.
3. `POST /recordings/{callId}/stop` requests finalization and returns 202 while stopping. Repeat to check for `completed` or `failed`. Unknown jobs return 404.

```json
{
  "callId": "demo-1",
  "roomName": "demo",
  "livekitUrl": "wss://example.com",
  "token": "<visible recorder JWT>",
  "callbackUrl": "https://example.com/api/calls/demo-1/recording-complete",
  "callbackToken": "<callback bearer>",
  "consentNotice": "beep",
  "participantLabels": {"caller": "Caller", "agent": "Agent"}
}
```

Issue a LiveKit token with `video.roomJoin: true`, the matching `video.room`, `canSubscribe: true` and `canPublishData: false`. LiveKit verifies the JWT.

- For silent recordings, set `hidden: true` and `canPublish: false`.
- For audible notices, set `hidden: false`, `recorder: true` and `canPublish: true` so WebRTC clients can receive and play the chime track.

Both `consentNotice: "beep"` and `"announcement"` request the same two-tone chime. An omitted or empty notice or `"off"` is silent unless the legacy `consentBeep` flag is true. The recorder waits up to 1.5 seconds for a listener, publishes the chime once and removes the track. Missing permission or playback failure logs a warning while recording continues. Metadata records whether a chime was requested. It cannot confirm that anyone heard it or gave consent.

Use a unique call ID of 1–128 ASCII letters, digits, underscores, dots or hyphens, with no leading dot. Start near participant arrival. An empty room, including a newly joined one, ends capture after `EMPTY_ROOM_GRACE_MS` (default 3000). SIGTERM and SIGINT also finalize. Allow time for mixing and delivery before force-stopping the container. A call with no audio fails.

## Output and delivery

For a `/recording-complete` destination, the recorder also posts authenticated JSON to the sibling `/recording-status` endpoint. It reports `recording` after the first audio packet is written and `failed` on join, capture or mixing errors. Each status has up to three attempts.

Under `RECORDER_WORK_DIR` (the working directory by default) or `--out`, each call directory contains the following files.

- `job.json` stores the recovery stage, callback URL and track metadata. The recorder writes it atomically with mode 0600. It reloads the shared callback key from `RECORDER_API_KEY` on restart. A separate callback token stays in the private manifest until delivery succeeds. Keep the spool writable only by the recorder.
- `tracks/<identity>-<trackSid>.ogg` uses safe filename characters. A repeated name gets a numeric suffix.
- `metadata.json` contains `callId`, `roomName`, `consentBeep`, `mixBytes`, `tracks`, and `startedAtMs` (UTC Unix milliseconds when recording began, before joining). Each track has `identity`, optional `label`, `trackSid`, `file`, `bytes`, `packetCount`, and first/last packet arrival offsets `startedAtMs` and `endedAtMs`. Their difference is `durationMs`. Add the track offset to transcript times to place them on the recording timeline. Network jitter can affect arrival times.
- `call.ogg` contains the time-aligned mix. Gaps are handled by FFmpeg during finalization.

With a callback URL, the recorder sends multipart form data with a JSON text field `metadata`, repeated file parts `tracks`, and file part `mix`. It sets bearer authorization from `callbackToken` and `Idempotency-Key` to the call ID. The receiver should deduplicate retries. Each request has a two-minute timeout. Failed deliveries retry after 1, 2 and 4 seconds. The recorder repeats this sequence after a minute until confirmed or shutting down. On startup it resumes unfinished jobs from available tracks or the finalized mix. It cannot recover audio that was never written. Redirects are refused. Only a 2xx response permits cleanup. Omit the callback or pass `--keep-files` to retain local output. Protect retained recordings and manage their retention separately.

## Verification

The Docker builder runs `go test ./...`. Run `python3 packages/call-recorder/e2e/live.py` after building the image for a live test with Docker and Python 3. It uses an internal network, LiveKit Server v1.14.0, LiveKit CLI, and a Python callback receiver. It checks delayed 440 Hz and 880 Hz tones, validates all files with ffprobe, compares multipart retries byte for byte, measures memory during capture, and removes its containers and network.
