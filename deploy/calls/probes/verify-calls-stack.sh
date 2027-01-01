#!/usr/bin/env bash
set -euo pipefail

calls_dir=$(cd -- "$(dirname -- "$0")/.." && pwd)
env_file="$calls_dir/.env"
urls=()
fail() {
  printf '[FAIL] %s\n' "$1" >&2
  exit 1
}
while (($#)); do
  case "$1" in
    --env-file|--livekit-url|--recorder-url|--whisper-url|--hub-url)
      [[ -n ${2:-} && $2 != --* ]] || fail "Give $1 a value."
      if [[ $1 == --env-file ]]; then env_file=$2; else urls+=("$1" "$2"); fi
      shift ;;
    -h|--help)
      cat <<'HELP'
Run without arguments to check the private services inside Docker Compose.
To check another installation, use Node 22.18+ and pass the service base URLs:
  verify-calls-stack.sh --env-file FILE --livekit-url URL --recorder-url URL --whisper-url URL [--hub-url URL]
The file supplies RECORDER_API_KEY and, for the Hub check, COMMS_HUB_TOKEN.
HELP
      exit 0 ;;
    *) fail "Unknown option. Run verify-calls-stack.sh --help." ;;
  esac
  shift
done

[[ -r $env_file ]] || fail "Cannot read the settings file. Run setup first or supply --env-file FILE."
if ((${#urls[@]})); then
  command -v node >/dev/null || fail "Install Node.js 22.18 or newer to check a remote installation."
  runner=(node --input-type=module - --env-file "$env_file" "${urls[@]}")
else
  command -v docker >/dev/null || fail "Start Docker and run this check again."
  runner=(docker compose --env-file "$env_file" -f "$calls_dir/docker-compose.calls.yml"
    --profile calls --profile public-tls exec -T comms-hub node --input-type=module -)
fi

if ! "${runner[@]}" <<'JS'
import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";

const { values } = parseArgs({ args: process.argv.slice(2), options: {
  "env-file": { type: "string" }, "livekit-url": { type: "string" }, "recorder-url": { type: "string" },
  "whisper-url": { type: "string" }, "hub-url": { type: "string" },
}});
const remote = values["env-file"];
let env = process.env;
if (remote) {
  try {
    env = parseEnv(readFileSync(remote, "utf8"));
  } catch {
    console.error("[FAIL] Check that the settings file contains one KEY=value per line.");
    process.exit(1);
  }
}
const livekit = values["livekit-url"] ?? env.LIVEKIT_URL;
const recorder = values["recorder-url"] ?? env.COMMS_CALLS_RECORDER_URL;
const whisper = values["whisper-url"] ?? env.COMMS_CALLS_WHISPER_URL;
const hub = remote ? values["hub-url"] : "http://127.0.0.1:4740";

async function check(label, hint, test) {
  try {
    if (await test()) {
      console.log("[OK] " + label);
      return;
    }
  } catch {}
  console.error("[FAIL] " + hint);
  process.exitCode = 1;
}

function request(base, path = "", token) {
  const url = new URL(base.replace(/^ws(s?):/, "http$1:"));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
  url.search = url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  return fetch(url, {
    headers: token ? { Authorization: "Bearer " + token } : {},
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
}

await check("LiveKit is responding.", "Check that LiveKit is running and its HTTP address is correct.", async () => {
  const result = await request(livekit);
  await result.body?.cancel();
  return result.ok;
});
await check("The recorder blocks access without a key.", "The recorder must reject requests without a key with 401 or 403.", async () => {
  const result = await request(recorder, "/health");
  await result.body?.cancel();
  return [401, 403].includes(result.status);
});
await check("The recorder accepts its key and is ready.", "Check the recorder address and RECORDER_API_KEY.", async () => {
  if (!env.RECORDER_API_KEY || env.RECORDER_API_KEY === "REPLACE_ME") return false;
  const result = await request(recorder, "/health", env.RECORDER_API_KEY);
  return result.ok && (await result.json()).status === "ok";
});
await check("Whisper is ready to transcribe.", "Check the Whisper address and allow time for the model to load.", async () => {
  const result = await request(whisper.replace(/\/v1\/transcribe\/?$/, ""), "/health");
  return result.ok && (await result.json()).ok === true;
});
if (hub) {
  await check("The Hub is ready for automatic recording.", "Check the Hub token and open Calls → Setup & Auto-Record to see what needs attention.", async () => {
    if (!env.COMMS_HUB_TOKEN || env.COMMS_HUB_TOKEN === "REPLACE_ME") return false;
    const result = await request(hub, "/api/calls/setup-status", env.COMMS_HUB_TOKEN);
    return result.ok && (await result.json()).ready === true;
  });
}
JS
then
  fail "Calls checks did not pass. Check the services and run the checks again."
fi
