#!/usr/bin/env bash
set -euo pipefail

LABEL="com.comms-hub.web-dashboard"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${REPO_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
PORT="${PORT:-4741}"
HUB_URL="${HUB_URL:-http://127.0.0.1:4740}"
LOG_DIR="${LOG_DIR:-$HOME/Library/Logs/comms-hub}"
ENV_FILE="${ENV_FILE:-$HOME/.config/comms-hub/dashboard.env}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
AGENT_DIR="$HOME/Library/LaunchAgents"
PLIST="$AGENT_DIR/$LABEL.plist"

fail() {
  echo "error: $*" >&2
  exit 1
}

[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || fail "node not found; set NODE_BIN to a Node 22.18+ binary"
"$NODE_BIN" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' \
  || fail "Node 22.18+ is required (found $("$NODE_BIN" --version))"
[[ "$PORT" =~ ^[0-9]{1,5}$ && "$PORT" -ge 1 && "$PORT" -le 65535 ]] || fail "PORT must be 1-65535"
[[ "$HUB_URL" =~ ^https?:// ]] || fail "HUB_URL must start with http:// or https://"

render() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [template, out, ...pairs] = process.argv.slice(1);
    const xml = (v) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    let text = fs.readFileSync(template, "utf8");
    for (let i = 0; i < pairs.length; i += 2) text = text.replaceAll(pairs[i], () => xml(pairs[i + 1]));
    fs.writeFileSync(out, text);
  ' "$SCRIPT_DIR/$LABEL.plist.template" "$1" \
    __NODE_BIN__ "$NODE_BIN" __REPO_DIR__ "$REPO_DIR" __PORT__ "$PORT" \
    __HUB_URL__ "$HUB_URL" __LOG_DIR__ "$LOG_DIR" __ENV_FILE__ "$ENV_FILE"
  chmod 0644 "$1"
}

if [[ "${1:-}" == "--render-only" ]]; then
  [[ -n "${2:-}" ]] || fail "usage: $0 --render-only <output.plist>"
  render "$2"
  exit 0
fi
[[ $# -eq 0 ]] || fail "usage: $0 [--render-only <output.plist>]"
[[ "$(uname -s)" == "Darwin" ]] || fail "this installer is for macOS"

if [[ ! -f "$REPO_DIR/packages/web/dist/index.html" ]]; then
  echo "Building the web app..."
  [[ -d "$REPO_DIR/packages/web/node_modules" ]] || npm --prefix "$REPO_DIR/packages/web" ci
  npm --prefix "$REPO_DIR/packages/web" run build
fi

mkdir -p "$AGENT_DIR" "$LOG_DIR"
render "$PLIST"
plutil -lint "$PLIST" >/dev/null

DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || echo "No previous $LABEL was loaded."

URL="http://127.0.0.1:$PORT/"
for _ in 1 2 3 4 5; do
  curl -s -o /dev/null --max-time 2 "$URL" || break
  sleep 1
done
if curl -s -o /dev/null --max-time 2 "$URL"; then
  fail "something else is already listening on port $PORT; stop it or set PORT"
fi

loaded=0
for _ in 1 2 3 4 5; do
  if launchctl bootstrap "$DOMAIN" "$PLIST"; then
    loaded=1
    break
  fi
  sleep 1
done
((loaded)) || fail "launchctl bootstrap failed for $PLIST"

status=000
for _ in $(seq 1 20); do
  status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$URL")" || status=000
  [[ "$status" == "200" ]] && break
  sleep 0.5
done
[[ "$status" == "200" ]] || fail "$URL returned HTTP $status; see $LOG_DIR/comms-hub-web-dashboard.err.log"

echo "Dashboard is running at $URL (HTTP 200)."
if [[ ! -f "$ENV_FILE" ]]; then
  echo "If your hub requires a token, create $ENV_FILE (chmod 600) with COMMS_HUB_TOKEN=... and rerun."
fi
