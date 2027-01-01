#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../deploy/calls"

fail() {
  printf '[FAIL] %s\n' "$1" >&2
  exit 1
}

dry_run=false
verify_only=false
start=true
network=
options=()
while (($#)); do
  case "$1" in
    --dry-run) dry_run=true; options+=("$1") ;;
    --no-start) start=false ;;
    --verify-only) verify_only=true ;;
    --network|--domain|--ip)
      [[ -n ${2:-} && $2 != --* ]] || fail "Give $1 a value. Run ./scripts/setup-calls.sh --help for examples."
      if [[ $1 == --network ]]; then network=$2; fi
      options+=("$1" "$2")
      shift ;;
    -h|--help)
      cat <<'HELP'
Run ./scripts/setup-calls.sh to set up a private Web Phone with Tailscale.
For a public server, use --network public --domain calls.example.com --ip 203.0.113.10.
Use --network tailscale to require private access. You can also supply --domain and --ip.
  --dry-run      Preview setup without writing files or starting services.
  --no-start     Save settings and passwords without starting services.
  --verify-only  Check the running services without changing anything.
HELP
      exit 0 ;;
    *) fail "Unknown option. Run ./scripts/setup-calls.sh --help." ;;
  esac
  shift
done

if "$verify_only" && { ! "$start" || (("${#options[@]}" > 0)); }; then
  fail "Use --verify-only on its own to check the running phone."
fi
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  message="Install Docker Engine with Docker Compose v2 from https://docs.docker.com/engine/install/."
  if "$start" && ! "$dry_run"; then fail "$message"; fi
  printf '%s\n' "Before starting the phone, $message"
fi
if ! "$verify_only"; then
  command -v python3 >/dev/null || fail "Install Python 3 and run setup again."
  ./bootstrap.sh --auto "${options[@]}"
  if "$dry_run"; then
    echo "Setup would save private passwords and settings in deploy/calls."
    if "$start"; then
      case "$network" in
        public) https="HTTPS for your domain" ;;
        tailscale) https="private HTTPS for Tailscale" ;;
        *) https="HTTPS" ;;
      esac
      echo "It would start the phone, set up $https and check all services."
    fi
    exit 0
  fi
  if ! "$start"; then
    echo "Settings saved. Run ./scripts/setup-calls.sh when you're ready to start the phone."
    exit 0
  fi
fi

[[ -f .env ]] || fail "Run ./scripts/setup-calls.sh first to create your settings."
while IFS='=' read -r key _; do
  if [[ $key =~ ^[A-Z][A-Z0-9_]*$ ]]; then unset "$key"; fi
done < .env.example
unset CALLS_HTTP_BIND CALLS_HTTPS_BIND COMPOSE_PROFILES
if "$verify_only"; then exec ./probes/verify-calls-stack.sh; fi

domain=$(sed -n 's/^CALLS_DOMAIN=//p' .env)
private=false
if grep -qx 'COMMS_CALLS_NETWORK=tailscale' .env; then
  private=true
  command -v tailscale >/dev/null || fail "Install Tailscale from https://tailscale.com/download and sign in on this computer."
  if ! tailscale serve status --json 2>/dev/null | python3 -c '
import json, sys
try:
    state = json.load(sys.stdin) or {}
    for site, config in state.get("Web", {}).items():
        if site.endswith(":443"):
            root = config.get("Handlers", {}).get("/")
            if root and root.get("Proxy") != "http://127.0.0.1:8080":
                sys.exit(1)
    if any(active and site.endswith(":443") for site, active in state.get("AllowFunnel", {}).items()):
        sys.exit(1)
except (ValueError, AttributeError):
    sys.exit(1)
'; then
    fail "Check 'tailscale serve status'. Sign in and make sure HTTPS port 443 is free of other sites and public Funnel routes."
  fi
fi

echo "Starting the Web Phone. Docker downloads the speech model on the first run."
docker compose --env-file .env -f docker-compose.calls.yml --profile calls --profile public-tls \
  up -d --build --wait || fail "Check that Docker is running and the required ports are free, then run setup again."
if "$private"; then
  tailscale serve --bg http://127.0.0.1:8080 || fail "Enable HTTPS and Serve in Tailscale, then run setup again."
fi
printf '\nOpen https://%s/ and sign in as operator.\n' "$domain"
echo "Your password is saved as WEB_PHONE_PASSWORD in deploy/calls/.env. Keep this file private."
./probes/verify-calls-stack.sh
echo "Open Calls → Setup & Auto-Record → Test my setup to check your microphone."
echo "Get everyone's consent before joining. New installations record automatically with a gentle beep."
