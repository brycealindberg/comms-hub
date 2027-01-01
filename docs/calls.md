# CommsHub Calls

Run a Web Phone, record each speaker and search the transcript on your own hardware. A browser and microphone are enough. The core path needs no cloud speech key, hosted SFU or paid calling API.

**Before you start** — Use a checkout with the calls-enabled Hub, Web Phone and `packages/call-recorder/Dockerfile`. An older Hub can pass its health check while rejecting `/api/calls`. The [WhatsApp integration](#whatsapp-and-matrixrtc) needs a dedicated Matrix account in each call room.

```mermaid
flowchart LR
  browser[Web Phone] --> source
  matrix[WhatsApp via MatrixRTC] --> source
  pstn[SIP trunk or GSM gateway] --> source
  source["CallSourceAdapter<br/>normalize ring and hangup"] --> hub[CommsHub]
  hub --> notify["CallNotifier<br/>SSE or apns-voip"]
  notify --> browser
  hub --> media["CallMediaEngine<br/>LiveKit rooms and grants"]
  media --> recorder["CallRecorder<br/>native Opus tracks"]
  recorder --> stt["CallTranscriber<br/>local Whisper per track"]
  stt --> archive[Speaker timeline and playback]
```

All five interfaces are swappable. A recorder joins once with a hidden, subscribe-only room token. It writes one Ogg Opus file per audio track and can mix them for playback. Skipping a headless Chrome recording session keeps the recorder's target near **40 MB RAM** before mixing. Budget extra for FFmpeg, concurrent calls and transcription.

Track identity gives you speaker labels even during overlap. Transcribe the individual tracks and apply their start offsets before merging. Whisper estimates segment boundaries in seconds. A shared microphone or a mixed SIP leg still counts as one speaker.

## Five-minute setup

Allow extra time for the first image builds and model download. Use a Linux host with Docker Engine, Compose v2, Bash, Python 3 and OpenSSL. Start with two CPU cores and 4 GiB RAM. The stack starts its own Hub and dashboard with named volumes. It leaves the root Compose project alone.

Run these once from the repository root in a fresh shell. Shell exports override Compose's env file.

```bash
cd deploy/calls
test -f ../../packages/call-recorder/Dockerfile
calls() {
  docker compose --env-file .env -f docker-compose.calls.yml \
    --profile calls --profile public-tls "$@"
}
```

### Tailscale with zero public ports

1. Join the host and browser device to the same tailnet. Enable HTTPS for Tailscale Serve. Use the host's actual Serve DNS name for `CALLS_DOMAIN`.
2. Run the following in `deploy/calls`.

```bash
CALLS_DOMAIN="$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')" \
CALLS_NODE_IP="$(tailscale ip -4)" ./bootstrap.sh --network tailscale
calls up -d --build --wait
tailscale serve --bg http://127.0.0.1:8080
```

3. Open the HTTPS address printed by Serve. Sign in as `operator` with `WEB_PHONE_PASSWORD` from the local `.env`. Allow microphone access.

Here `public-tls` adds Caddy for routing only. Caddy binds to loopback and Serve terminates TLS. Media binds only to the tailnet IPv4. Restrict tailnet access to TCP 443 and 7881 plus UDP 7882 and 3478 for authorized devices. Keep public ingress closed, including Docker forwarding rules. Use Serve, never Funnel.

### Public VPS with automatic HTTPS

1. Point a DNS A record at the VPS. Set the example domain and IPv4 below to your own. Forward TCP 80/443 to Caddy, TCP 7881 and UDP 7882 to LiveKit, and UDP 3478 to its built-in STUN/TURN listener. Leave 7880 private. On a NAT host, forward the same ports without remapping.
2. Run these commands instead of the Tailscale steps.

```bash
CALLS_DOMAIN=calls.example.com CALLS_NODE_IP=203.0.113.10 ./bootstrap.sh --network public
calls up -d --build --wait
calls ps
```

3. Open your HTTPS URL and sign in as `operator` with `WEB_PHONE_PASSWORD`. Caddy obtains and renews a certificate through ACME. It routes `/livekit/sfu/*` to LiveKit, `/livekit/jwt/*` to MatrixRTC authorization, and the Web Phone to the dashboard.

Both modes set `rtc.node_ip` explicitly, disable automatic external IP discovery and advertise the local STUN listener. An empty STUN list in LiveKit can select public defaults. The core needs no external API for media or transcription. Image and model downloads, public certificates, tailnet coordination and optional phone networks have their own connectivity requirements.

### Verify a call

1. Check `calls ps`. Use `calls logs --tail=50 livekit call-recorder whisper` for startup failures. Never share unredacted logs or expanded Compose configuration.
2. Visit `/api/calls` on the signed-in origin. Expect a JSON list. A 401 or 404 here means the Hub token mapping or calls router needs integration.
3. With consent, join a test room from two distinct participants and speak in turn. Confirm both tracks, playback and labeled timestamps. A healthy container alone cannot confirm the media path.

Bootstrap preserves existing credentials, refreshes the ignored `.runtime/` files and prints exact startup commands. To change network modes, stop the old stack with `calls down`, remove any previous Serve route, update DNS and firewall rules, and rerun bootstrap with the new IP and mode. Never use `down -v` unless you intend to erase stored data. After template edits, run `./bootstrap.sh` and `calls up -d --build --force-recreate --wait` to remount updated files.

## Wire the Hub

For an existing hub, copy the top-level `calls` block from [the example](../comms.config.example.json), configure the service URLs and set `enabled` to true. Use distinct environment variables for the hub token, recorder key and LiveKit credentials. Leave `channels.calls` unchanged. It imports external feeds independently. The [Compose entry point](../deploy/calls/server.ts) configures the same hub on port 4740 with SQLite at `/data/calls.sqlite` and private recordings under `/data/calls/<callId>/`.

**The Compose operator has full owner access to this hub.** Keep the dashboard private behind Caddy authentication. The dashboard injects the owner bearer token server-side and forwards audio ranges. Never share operator credentials with callers. Matrix participants authenticate separately through OpenID.

1. Open **Calls** to answer a MatrixRTC ring or create a WebRTC room. A room label identifies the conversation. Starting a room does not place a phone call or invite a remote participant. A bridge or trusted integration must connect the other party.
2. Get all participants’ consent. Deliver any configured notice yourself. The Go recorder publishes no audio. Click **Confirm consent and record** after the notice, or send `POST /api/calls/:id/consent` with `{"granted":true,"notice":"announcement"}` using the effective notice mode. With `beep` or `announcement`, capture waits for confirmation even if automatic recording is enabled.
3. For calls with prior consent where no notice is required, set `autoRecordDefault` to true and `consentPolicy` to `"off"`. In Compose these are `COMMS_CALLS_AUTO_RECORD=true` and `COMMS_CALLS_CONSENT=off`. A hub join starts the recorder once. Issuing a Matrix grant alone never starts capture.
4. Hang up to finalize. Search the inbox or use `comms_search` with channel `calls`. Each message uses the contact thread and a stable `livekit:<callId>` identifier. `comms_read_thread` returns the speaker transcript and mixed audio attachment.

| Endpoint | Authentication and behavior |
| --- | --- |
| `/api/calls` | Owner auth. GET lists calls and POST creates a WebRTC room with `{"contact":"Studio"}`. POST `/:id/join` returns a short-lived participant token and `livekitPublicUrl` or the internal URL as `livekitUrl`. |
| `/api/calls/events` | Owner-authenticated server-sent events for ringing and lifecycle updates. |
| `/api/calls/:id/audio` and `/:id/tracks/:name/audio` | Owner auth. Ogg playback supports full 200 and single-range 206 responses. Invalid ranges return 416. |
| `/api/calls/webhook/livekit` | LiveKit signs the raw event digest. A room-finished event also initiates finalization. |
| `/api/calls/:id/recording-status` | Recorder bearer key only. POST `{"status":"recording"}` once audio starts or `{"status":"failed"}` on failure. |
| `/api/calls/:id/recording-complete` | Recorder bearer key only. The hub sends this URL and a hidden subscribe-only grant to `recorderUrl/recordings/start`. |
| `/livekit/jwt/sfu/get` | Matrix OpenID and joined membership. Set `matrixAllowedHomeservers` to exact server names served by `matrixHomeserverUrl`. |

Use `recordingStatus` for the capture indicator. An accepted recorder request stays `starting` until audio arrives. The Hub checks for abandoned calls every 15 seconds. The `calls` settings `ringingTimeoutMs` and `recordingStartTimeoutMs` default to 90000 each. `recordingProcessingTimeoutMs` defaults to 3600000. A late delivery with `Idempotency-Key` equal to the call ID can still resume after a processing timeout. The Hub checkpoints persisted audio and transcription before inbox delivery.

The recorder sends multipart `metadata`, repeated `tracks` and a `mix`. Synchronized `remote.ogg`, `local.ogg` and `call.ogg` fields are also accepted. `maxRecordingUploadBytes` defaults to 256 MiB including multipart overhead. Budget memory for parsing. Only speaker tracks go to `whisperUrl` with `response_format=verbose_json`. The hub applies each track’s start offset before sorting turns. Omit the URL for audio-only capture.

Whisper runs CPU int8 with one inference at a time. Set `WHISPER_MODEL=small` in `.env` and run `calls up -d --build whisper` for a larger model. The image includes the weights and runs offline. Split long tracks before the 64 MiB request limit or the caller's timeout. To check readiness without opening a host port, run

```bash
calls exec whisper python -c 'from urllib.request import urlopen; print(urlopen("http://127.0.0.1:8000/health").read())'
```

## Optional sources and notifications

### WhatsApp and MatrixRTC

CommsHub serves MatrixRTC directly, removing the separate JWT container and its appservice registration. Continuwuity v26.11.1 advertises `https://<domain>/livekit/jwt` in `org.matrix.msc4143.rtc_foci`. The bridge requires HTTPS. Caddy preserves the path for `GET /livekit/jwt/healthz` and `POST /livekit/jwt/sfu/get`.

The focus sends the OpenID token only to the configured homeserver’s `/_matrix/federation/v1/openid/userinfo`. It checks the verified user in `/_matrix/client/v3/rooms/:roomId/joined_members` using a dedicated account. This avoids MSC4502, which returns 404 on Continuwuity. The same standard APIs support Synapse and Conduit deployments with OpenID and joined-member access enabled. Only Continuwuity was tested here.

1. Supply a calls-capable image in `MAUTRIX_WHATSAPP_IMAGE`. For a local build from the matching upstream revision, use

   ```bash
   docker build -t mautrix-whatsapp-calls:3f846000 \
     'https://github.com/mautrix/whatsapp.git#3f8460006f6c84d77e3f79295262f5ecbc8709d1'
   calls --profile whatsapp up -d --build continuwuity
   ./prepare-whatsapp.sh
   ```

2. Provision the local `operator` Matrix admin via the [homeserver admin tools](https://continuwuity.org/reference/admin/users). Public registration and federation are disabled. The helper merges the [VoIP settings](../deploy/calls/mautrix-whatsapp.yaml.tmpl) into image defaults once. Review the admin permission and keep the unencrypted bridge isolated.
3. Privately [register the bridge appservice](https://continuwuity.org/appservices) using `.runtime/whatsapp/registration.yaml`. Invite and join a dedicated Matrix service user to each call room. Set its access token as `MATRIX_SERVICE_TOKEN` in the private `.env`. Leaving it empty disables the focus. Run `calls --profile whatsapp up -d --build --wait` once the HTTPS route is reachable from the bridge.
4. Check `/.well-known/matrix/client`, Matrix OpenID and token issuance for a joined test user. Confirm nonmembers are denied before pairing any account. Connect the Hub's Matrix source to the same homeserver and route membership, ring and hangup events to the calls adapter.

For another host, pass a `MatrixRtcJwtFocus` with `matrixHomeservers` mapping exact Matrix server names to trusted base URLs, `media`, `publicLiveKitUrl` and `serviceToken`. Use a token map keyed by server for separate credentials or provide `membershipChecker(roomId, userId, serverName)`. Only a verified subject and a positive membership result authorize a five-minute LiveKit token. Redirects and unknown servers fail closed. Pass `calls` to link a room and slot to an open call. Without it, the focus uses a deterministic room alias. Protect OpenID query strings from access logging.

### Phone and SIP

1. Allowlist only your trunk or gateway peers for TCP/UDP 5060 and UDP 10000–10100 in the host's Docker forwarding firewall. Tailscale mode requires a reachable private peer. For a trusted private PBX, set `SIP_ALLOW_PRIVATE=true` and rerun bootstrap.
2. Run `calls --profile sip up -d --build --wait`. LiveKit and the SIP service share a private Redis bus.
3. Use the [LiveKit SIP API](https://docs.livekit.io/sip/) to create a trunk with authentication, source restrictions and an inbound dispatch rule targeting the Hub's room names. Route Asterisk, FreeSWITCH, a carrier trunk or a local GSM/SIM gateway to it. Register the SIP source in the Hub so incoming rooms trigger ringing and the same recording and transcription path.

A trunk and dispatch rule are operator-specific. Never enable anonymous dialing. Carrier and SIM charges can apply.

### Native iOS CallKit

The browser uses server-sent events. For a native app, register an `apns-voip` notifier in the Hub with a server-only Apple signing key, team ID, key ID, bundle ID and matching sandbox or production environment. Register the PushKit device token through `POST /api/calls/devices` using `calls:devices`. Report each incoming VoIP push promptly to CallKit and request a short-lived room grant on answer. This optional route contacts Apple directly and requires Apple credentials.

## Consent and storage

- **Get every participant's consent before recording.** Map `COMMS_CALLS_CONSENT` to the Hub's consent policy. Use `announcement` (default) or `beep` only when you can deliver the notice. `off` silences the notice. Disable the recorder separately to stop capture. Refuse recording when consent or the required notice is unavailable. Test the notice on every leg.
- Issue short-lived JWTs for one room and one identity. Keep recorder grants hidden and subscribe-only. Restrict access to the Docker daemon and keep the recorder, Whisper, Redis and Hub API off host ports.
- Set `retentionDays` to a positive number to remove stored mixes and speaker files at startup and hourly after expiry. Zero retains them indefinitely. The inbox attachment uses the same file. Call metadata and searchable transcripts remain.
- Encrypt and expire the Hub media, database, Matrix store, bridge state, recorder spool and backups. Monitor free space and failed callbacks. Keep `.env` and `.runtime/` private. Rotate exposed credentials at both ends.
