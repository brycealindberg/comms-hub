# CommsHub Calls

## One-Command Setup (`./scripts/setup-calls.sh`)

Run this from the repository root on the computer that will host your Web Phone.

```sh
./scripts/setup-calls.sh
```

Use a Linux computer with Bash, Python 3, Docker Engine and Docker Compose v2. Start with two CPU cores and 4 GiB of RAM. The first run downloads the images and a speech model. You won’t need a cloud speech key or a paid calling service.

1. **Choose how to connect.** For private calls, sign in to Tailscale on the server and your browser device. Enable MagicDNS and HTTPS. Setup finds the server and turns on Tailscale Serve. If it can’t find Tailscale, choose private or public access and enter your hostname and IPv4 address. For public access, [point your domain at the server first](#public-vps-with-automatic-https).
2. **Sign in.** Setup creates private passwords, starts the services and checks them. Open the printed HTTPS address as `operator`. Find `WEB_PHONE_PASSWORD` in `deploy/calls/.env` on the server. Keep that file private.
3. **Check your microphone.** Open **Calls → Setup & Auto-Record → Test my setup**. Allow microphone access if your browser asks.

**Get everyone’s consent before you join.** On new installations the recorder starts automatically when you join, with a gentle beep and no extra click. A beep doesn’t establish consent. If you need to ask first, choose **Recording notice → Ask me to confirm before recording** before joining. Recording will wait for your confirmation.

## Setup & Auto-Record

Use **Record every call automatically** to turn automatic recording on or off. Choose **Automatic gentle beep** to return to the default. **Keep recordings for** sets how long audio stays on the server. Changes are saved for the next call.

The wizard uses these authenticated Hub requests. The browser checks the microphone separately.

| Request | What it does |
| --- | --- |
| `GET /api/calls/setup-status` | Shows readiness, individual service checks and current settings. |
| `PATCH /api/calls/settings` | Saves changes. Send `{"consentMode":"announcement","requireConsentConfirmation":true}` for manual confirmation, or `{"autoRecord":true,"consentMode":"beep","requireConsentConfirmation":false}` for automatic recording with a beep. |
| `POST /api/calls/self-test` | Repeats the service checks without making or recording a call. |

The initial Compose settings are `COMMS_CALLS_AUTO_RECORD=true`, `COMMS_CALLS_CONSENT=beep` and `COMMS_CALLS_REQUIRE_CONFIRMATION=false`. Set the last value to `true` with a non-silent notice to require confirmation on a fresh installation. In a Hub configuration file the equivalent field is `calls.requireNoticeConfirmation`. Saved wizard settings take precedence over these defaults.

## Check or repeat setup

- `./scripts/setup-calls.sh --dry-run` previews setup without changing files or starting services.
- `./scripts/setup-calls.sh --no-start` creates the settings without starting Docker services. Rerun without this flag to start.
- `./scripts/setup-calls.sh --verify-only` checks the running stack. It verifies LiveKit, recorder access with and without a key, Whisper and Hub readiness. Manual confirmation or disabled auto-recording can make the Hub report that automatic recording needs attention.

For another deployment, run the verifier with Node.js 22.18+ from a trusted host that can reach the services. Use a private file containing `RECORDER_API_KEY` and `COMMS_HUB_TOKEN` as separate `KEY=value` lines. Omit `--hub-url` to skip the Hub check. Use HTTPS beyond loopback.

```bash
./deploy/calls/probes/verify-calls-stack.sh --env-file deploy/calls/.env \
  --livekit-url http://127.0.0.1:7880 --recorder-url http://127.0.0.1:8091 \
  --whisper-url http://127.0.0.1:8000 --hub-url http://127.0.0.1:4740
```

The example assumes local listeners. The default stack keeps these endpoints inside Docker. Use `--verify-only` there.

## How calls work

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

All five interfaces are swappable. For silent recordings, the recorder joins with a hidden, subscribe-only token. For an audible notice, it joins as a visible recorder (`hidden: false`, `recorder: true`, `canPublish: true`) so browsers and apps can subscribe to the chime track and play it. Clients exclude recorders when counting people in the call.

The recorder writes one Ogg Opus file per audio track and can mix them for playback. Skipping a headless Chrome recording session keeps the recorder's target near **40 MB RAM** before mixing. Budget extra for FFmpeg, concurrent calls and transcription.

Track identity gives you speaker labels even during overlap. Transcribe the individual tracks and apply their start offsets before merging. Whisper estimates segment boundaries in seconds. A shared microphone or a mixed SIP leg still counts as one speaker.

## Network and maintenance

The stack starts its own Hub and dashboard with named volumes. It leaves the root Compose project alone. Existing credentials and recording preferences survive setup. The installer stores the settings and generated files under `deploy/calls` with owner-only access.

### Tailscale with zero public ports

Use `./scripts/setup-calls.sh --network tailscale` to require private access. The server needs a Tailscale IPv4 address and its MagicDNS hostname. Leave HTTPS port 443 available for the Web Phone.

Here `public-tls` adds Caddy for routing only. Caddy binds to loopback and Serve terminates TLS. Media binds only to the tailnet IPv4. Restrict tailnet access to TCP 443 and 7881 plus UDP 7882 and 3478 for authorized devices. Keep public ingress closed, including Docker forwarding rules. Use Serve, never Funnel.

### Public VPS with automatic HTTPS

Point your domain’s DNS A record at the server. Forward TCP 80/443 to Caddy, TCP 7881 and UDP 7882 to LiveKit, and UDP 3478 to its built-in STUN/TURN listener. Leave 7880 private. On a NAT host, forward the same ports without remapping. Replace the sample hostname and address below with your own.

```bash
./scripts/setup-calls.sh --network public --domain calls.example.com --ip 203.0.113.10
```

Caddy obtains and renews a certificate through ACME. It routes `/livekit/sfu/*` to LiveKit, `/livekit/jwt/*` to MatrixRTC authorization, and the Web Phone to the dashboard.

Both modes set `rtc.node_ip` explicitly, disable automatic external IP discovery and advertise the local STUN listener. An empty STUN list in LiveKit can select public defaults. The core needs no external API for media or transcription. Image and model downloads, public certificates, tailnet coordination and optional phone networks have their own connectivity requirements.

### Verify a call

For the maintenance commands below, define this helper from the repository root in a fresh shell. Shell exports override Compose’s env file.

```bash
cd deploy/calls
calls() {
  docker compose --env-file .env -f docker-compose.calls.yml \
    --profile calls --profile public-tls "$@"
}
```

1. Check `calls ps`. Use `calls logs --tail=50 livekit call-recorder whisper` for startup failures. Never share unredacted logs or expanded Compose configuration.
2. Visit `/api/calls` on the signed-in origin. Expect a JSON list. A 401 or 404 here means the Hub token mapping or calls router needs integration.
3. With consent, join a test room from two distinct participants and speak in turn. Confirm both tracks, playback and labeled timestamps. A healthy container alone cannot confirm the media path.

Bootstrap preserves existing credentials, refreshes the ignored `.runtime/` files and prints exact startup commands. To change network modes, stop the old stack with `calls down`, remove any previous Serve route, update DNS and firewall rules, and rerun bootstrap with the new IP and mode. Never use `down -v` unless you intend to erase stored data. After template edits, run `./bootstrap.sh` and `calls up -d --build --force-recreate --wait` to remount updated files.

## Wire the Hub

For an existing hub, copy the top-level `calls` block from [the example](../comms.config.example.json), configure the service URLs and set `enabled` to true. Use distinct environment variables for the hub token, recorder key and LiveKit credentials. Leave `channels.calls` unchanged. It imports external feeds independently. The [Compose entry point](../deploy/calls/server.ts) configures the same hub on port 4740 with SQLite at `/data/calls.sqlite` and private recordings under `/data/calls/<callId>/`.

**The Compose operator has full owner access to this hub.** Keep the dashboard private behind Caddy authentication. The dashboard injects the owner bearer token server-side and forwards audio ranges. Never share operator credentials with callers. Matrix participants authenticate separately through OpenID.

1. Open **Calls** to answer a MatrixRTC ring or create a WebRTC room. A room label identifies the conversation. Starting a room does not place a phone call or invite a remote participant. A bridge or trusted integration must connect the other party.
2. With everyone’s prior consent, join the room. A Hub join starts automatic capture once. Issuing a Matrix grant alone never starts capture.
3. In manual confirmation mode, deliver the notice and confirm consent in the Web Phone or send `POST /api/calls/:id/consent` with `{"granted":true,"notice":"announcement"}` using the effective notice mode.
4. Hang up to finalize. Search the inbox or use `comms_search` with channel `calls`. Each message uses the contact thread and a stable `livekit:<callId>` identifier. `comms_read_thread` returns the speaker transcript and mixed audio attachment.

| Endpoint | Authentication and behavior |
| --- | --- |
| `/api/calls` | Owner auth. GET lists calls and POST creates a WebRTC room with `{"contact":"Studio"}`. POST `/:id/join` returns a short-lived participant token and `livekitPublicUrl` or the internal URL as `livekitUrl`. |
| `/api/calls/events` | Owner-authenticated server-sent events for ringing and lifecycle updates. |
| `/api/calls/:id/audio` and `/:id/tracks/:name/audio` | Owner auth. Ogg playback supports full 200 and single-range 206 responses. Invalid ranges return 416. |
| `/api/calls/webhook/livekit` | LiveKit signs the raw event digest. A room-finished event also initiates finalization. |
| `/api/calls/:id/recording-status` | Recorder bearer key only. POST `{"status":"recording"}` once audio starts or `{"status":"failed"}` on failure. |
| `/api/calls/:id/recording-complete` | Recorder bearer key only. The hub sends this URL and a room grant for the selected notice mode to `recorderUrl/recordings/start`. |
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

2. Provision the local `operator` Matrix admin via the [homeserver admin tools](https://continuwuity.org/reference/admin/users). Public registration is disabled and every other Matrix server is blocked. Keep `allow_federation = true`: Continuwuity serves the OpenID check only with federation on, and without it every call ends as soon as it starts. `GET /api/calls/setup-status` shows `matrix` as `ready` when the check works. The helper merges the [VoIP settings](../deploy/calls/mautrix-whatsapp.yaml.tmpl) into image defaults once. Review the admin permission and keep the unencrypted bridge isolated.
3. Privately [register the bridge appservice](https://continuwuity.org/appservices) using `.runtime/whatsapp/registration.yaml`. Invite and join a dedicated Matrix service user to each call room. Set its access token as `MATRIX_SERVICE_TOKEN` in the private `.env`. Leaving it empty disables the focus. Run `calls --profile whatsapp up -d --build --wait` once the HTTPS route is reachable from the bridge.
4. Check `/.well-known/matrix/client`, Matrix OpenID and token issuance for a joined test user. Confirm nonmembers are denied before pairing any account. Connect the Hub's Matrix source to the same homeserver and route membership, ring and hangup events to the calls adapter.

#### Calling out

`GET /api/calls/contacts` lists the people in your one-to-one WhatsApp chats. Pass a contact's `id` to `POST /api/calls/dial` with `{"sourceId":"matrix-rtc","contact":"<id>"}`, then join the call. It rings on the other phone, and recording starts once they answer. Groups and numbers without a chat can't be called.

The bridge needs two things that the upstream calls branch doesn't have:

- Your Matrix user may send `org.matrix.msc3401.call.member` and `org.matrix.msc4143.rtc.member` state events in WhatsApp rooms. By default Matrix refuses them with 403, which also stops you from answering calls.
- The bridge sends an `io.commshub.call.answered` message event from the contact's user when they pick up. Without it a call keeps ringing in the Hub and is hung up after `ringingTimeoutMs`.

Both are in [the bridge patch](../deploy/calls/mautrix-whatsapp-call-out.patch). Apply it with `git am` on a checkout of the calls branch. It also makes a hang-up in the Hub end the WhatsApp call, and lets you call the same person again straight after a call.

Then bring in the newer voice library, or calls that cross WhatsApp regions connect without sound (for example a server in Europe and a phone in the US). Build the image after both steps:

```bash
deploy/calls/vendor-meowcaller.sh <bridge checkout>
git -C <bridge checkout> am "$PWD/deploy/calls/mautrix-whatsapp-call-audio.patch"
```

The bridge log shows `relay accepted our allocate` when sound can flow, and `relay refused our allocate` with a code when it can't.

When you answer, the Hub marks its `org.matrix.msc3401.call.member` event with `io.commshub.call.answer`. If the caller is already gone, the bridge clears that event and doesn't call them back.

For another host, pass a `MatrixRtcJwtFocus` with `matrixHomeservers` mapping exact Matrix server names to trusted base URLs, `media`, `publicLiveKitUrl` and `serviceToken`. Use a token map keyed by server for separate credentials or provide `membershipChecker(roomId, userId, serverName)`. Only a verified subject and a positive membership result authorize a five-minute LiveKit token. Redirects and unknown servers fail closed. Pass `calls` to link a room and slot to an open call. Without it, the focus uses a deterministic room alias. Protect OpenID query strings from access logging.

### Phone and SIP

1. Allowlist only your trunk or gateway peers for TCP/UDP 5060 and UDP 10000–10100 in the host's Docker forwarding firewall. Tailscale mode requires a reachable private peer. For a trusted private PBX, set `SIP_ALLOW_PRIVATE=true` and rerun bootstrap.
2. Run `calls --profile sip up -d --build --wait`. LiveKit and the SIP service share a private Redis bus.
3. Use the [LiveKit SIP API](https://docs.livekit.io/sip/) to create a trunk with authentication, source restrictions and an inbound dispatch rule targeting the Hub's room names. Route Asterisk, FreeSWITCH, a carrier trunk or a local GSM/SIM gateway to it. Register the SIP source in the Hub so incoming rooms trigger ringing and the same recording and transcription path.

A trunk and dispatch rule are operator-specific. Never enable anonymous dialing. Carrier and SIM charges can apply.

### Native iOS CallKit

The browser uses server-sent events. For a native app, register an `apns-voip` notifier in the Hub with a server-only Apple signing key, team ID, key ID, bundle ID and matching sandbox or production environment. Register the PushKit device token through `POST /api/calls/devices` using `calls:devices`. Report each incoming VoIP push promptly to CallKit and request a short-lived room grant on answer. This optional route contacts Apple directly and requires Apple credentials.

## Consent and storage

- **Get every participant’s consent before recording.** Both `beep` and `announcement` request the same two-tone chime. Deliver any spoken announcement yourself. A playback failure does not stop recording and late arrivals can miss the chime. Test the notice on every leg. The `off` mode silences the notice and bypasses confirmation. Disable automatic recording separately.
- Issue short-lived JWTs for one room and one identity. Keep silent recorders hidden. Allow visible recorders to publish audio only for the chime. Restrict access to the Docker daemon and keep the recorder, Whisper, Redis and Hub API off host ports.
- Set `retentionDays` to a positive number to remove stored mixes and speaker files at startup and hourly after expiry. Zero retains them indefinitely. The inbox attachment uses the same file. Call metadata and searchable transcripts remain.
- Encrypt and expire the Hub media, database, Matrix store, bridge state, recorder spool and backups. Monitor free space and failed callbacks. Keep `.env` and `.runtime/` private. Rotate exposed credentials at both ends.
