#!/usr/bin/env bash
set -euo pipefail

HOST="${1:-agent-box-01}"
ROOT_HOST="${2:-agent-box-01-root}"
# WARNING: comms-hub.service hardcodes %h/.local/opt/comms-hub and %h/.config/comms-hub; edit the unit if you override COMMS_HUB_DEST or COMMS_HUB_CFG.
DEST="${COMMS_HUB_DEST:-\$HOME/.local/opt/comms-hub}"
CFG="${COMMS_HUB_CFG:-\$HOME/.config/comms-hub}"
PORT="${COMMS_HUB_PORT:-4740}"
TS_HOST="${TS_HOST:-}"

{ read -r DEST; read -r CFG; } < <(ssh "$HOST" "printf '%s\n%s\n' \"${DEST}\" \"${CFG}\"")
case "${DEST}" in /*) ;; *) echo "Remote DEST did not resolve to an absolute path: '${DEST}'" >&2; exit 1 ;; esac
case "${CFG}" in /*) ;; *) echo "Remote CFG did not resolve to an absolute path: '${CFG}'" >&2; exit 1 ;; esac

echo "Deploying comms-hub to ${HOST}:${DEST} (config ${CFG}, port ${PORT}, read-only default)..."
ssh "$HOST" "mkdir -p '${DEST}' '${CFG}' '${CFG}/data/media' && chmod 700 '${CFG}'"

rsync -az --delete \
  --exclude 'node_modules' \
  --exclude '.git' \
  --exclude '.worktrees' \
  --exclude 'data' \
  --exclude 'comms.config.json' \
  --exclude '*.sqlite*' \
  ./ "${HOST}:${DEST}/"

ssh "$HOST" "
set -euo pipefail
CFG='${CFG}'
DEST='${DEST}'
PORT='${PORT}'

if [ ! -f \"\${CFG}/env\" ]; then
  umask 077
  TOKEN=\$(/usr/bin/node -e 'console.log(require(\"node:crypto\").randomBytes(32).toString(\"hex\"))')
  EDGE_TOKEN=\$(/usr/bin/node -e 'console.log(require(\"node:crypto\").randomBytes(32).toString(\"hex\"))')
  printf 'COMMS_HUB_TOKEN=%s\nCOMMS_HUB_EDGE_TOKEN=%s\n' \"\${TOKEN}\" \"\${EDGE_TOKEN}\" > \"\${CFG}/env\"
  chmod 600 \"\${CFG}/env\"
  echo 'Generated fresh \${CFG}/env (mode 600).'
fi

if [ ! -f \"\${CFG}/comms.config.json\" ]; then
  umask 077
  cat > \"\${CFG}/comms.config.json\" <<'JSON'
{
  \"server\": {
    \"host\": \"127.0.0.1\",
    \"port\": ${PORT},
    \"dbPath\": \"${CFG}/data/comms-hub.sqlite\",
    \"mediaDir\": \"${CFG}/data/media\"
  },
  \"auth\": {
    \"bearerTokenEnv\": \"COMMS_HUB_TOKEN\",
    \"edgeTokenEnv\": \"COMMS_HUB_EDGE_TOKEN\",
    \"tailscaleAllowedLogins\": [],
    \"cloudflareAccess\": {
      \"enabled\": false,
      \"teamDomain\": \"\",
      \"audience\": \"\"
    }
  },
  \"policy\": {
    \"mode\": \"enforce\",
    \"duplicateWindowSeconds\": 86400,
    \"duplicateShortWindowSeconds\": 600,
    \"duplicateShortMaxChars\": 15,
    \"maxWords\": 160,
    \"doNotContact\": [],
    \"neverTellTerms\": [],
    \"quietHours\": {
      \"enabled\": false,
      \"timezone\": \"Australia/Sydney\",
      \"startHour\": 22,
      \"endHour\": 7
    }
  },
  \"media\": {
    \"maxAttachmentBytes\": 26214400,
    \"whisperUrl\": \"\",
    \"ttsUrl\": \"\"
  },
  \"clients\": [
    {
      \"id\": \"unsorted\",
      \"name\": \"Unsorted\",
      \"rules\": []
    }
  ],
  \"channels\": {
    \"whatsapp\": {
      \"enabled\": false,
      \"allowSends\": false,
      \"allowGroupSends\": false,
      \"shimBaseUrl\": \"http://127.0.0.1:3100\",
      \"apiKeyEnv\": \"WA_SHIM_API_KEY\",
      \"pollIntervalMs\": 5000
    },
    \"slack\": {
      \"enabled\": false,
      \"allowSends\": false,
      \"allowGroupSends\": false,
      \"bridgeBaseUrl\": \"http://127.0.0.1:3200\",
      \"apiKeyEnv\": \"SLACK_BRIDGE_API_KEY\",
      \"pollIntervalMs\": 5000
    },
    \"gmail\": {
      \"enabled\": false,
      \"allowSends\": false,
      \"accounts\": [],
      \"pollIntervalMs\": 15000
    },
    \"upwork\": {
      \"enabled\": false,
      \"allowSends\": false,
      \"bridgeCommand\": \"mcp-bridge\",
      \"pollIntervalMs\": 30000
    },
    \"imessage\": {
      \"enabled\": false,
      \"allowSends\": false,
      \"hostAffinity\": \"mac\",
      \"imsgBinary\": \"imsg\",
      \"pollIntervalMs\": 4000
    }
  }
}
JSON
  chmod 600 \"\${CFG}/comms.config.json\"
  echo 'Wrote initial read-only comms.config.json (all allowSends: false).'
fi

cd \"\${DEST}\"
npm ci --omit=dev
mkdir -p ~/.config/systemd/user
cp ops/agent-box-01/comms-hub.service ~/.config/systemd/user/comms-hub.service
systemctl --user daemon-reload
systemctl --user enable --now comms-hub.service
systemctl --user restart comms-hub.service
systemctl --user is-active comms-hub.service
"

if ssh -o BatchMode=yes -o ConnectTimeout=5 "$ROOT_HOST" "tailscale serve --bg --https=${PORT} http://127.0.0.1:${PORT}" >/dev/null 2>&1; then
  if [ -z "${TS_HOST}" ]; then
    TS_HOST="$(ssh -o BatchMode=yes -o ConnectTimeout=5 "$ROOT_HOST" "tailscale status --json" 2>/dev/null \
      | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)"
  fi
  if [ -n "${TS_HOST}" ]; then
    echo "Tailscale Serve configured: https://${TS_HOST}:${PORT} -> http://127.0.0.1:${PORT}"
  else
    echo "Tailscale Serve configured on ${HOST}: https://<tailnet hostname>:${PORT} -> http://127.0.0.1:${PORT} (set TS_HOST to print the exact URL)"
  fi
else
  echo "Note: tailscale serve step skipped or requires root on ${ROOT_HOST}."
fi
