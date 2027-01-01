#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
docker compose --env-file .env -f docker-compose.calls.yml --profile whatsapp \
  run --rm --no-deps --entrypoint /bin/sh mautrix-whatsapp -ec '
    umask 077
    cd /data
    if test -e config.yaml || test -e registration.yaml; then
      echo "Existing WhatsApp configuration found. Refusing to replace it." >&2
      exit 1
    fi
    mautrix-whatsapp -c /data/defaults.yaml -e
    yq -i "del(.bridge.permissions)" defaults.yaml
    yq eval-all "select(fileIndex == 0) * select(fileIndex == 1)" defaults.yaml /etc/whatsapp-overlay.yaml > config.yaml
    mautrix-whatsapp -g -c /data/config.yaml -r /data/registration.yaml
  '
