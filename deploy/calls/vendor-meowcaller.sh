#!/usr/bin/env bash
# Puts the WhatsApp voice library into a mautrix-whatsapp checkout as third_party/meowcaller and commits it.
# Upstream now builds on a fork of whatsmeow. The bridge keeps the original, so the import paths are changed back.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REV=c1b157f253b1b185f6e4e8a0f1ddfeeebb2c610f
cd "${1:?usage: vendor-meowcaller.sh <mautrix-whatsapp checkout>}"
out=third_party/meowcaller
[ ! -e "$out" ] || { echo "$out already exists" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q https://github.com/purpshell/meowcaller "$tmp/src"
mkdir -p "$out"
git -C "$tmp/src" archive "$REV" | tar -x -C "$out"
(
  cd "$out"
  rm -rf e2e examples docs datasheets scripts testdata diag/extension-server \
    AGENTS.md CLAUDE.md CHANGELOG.md CODE_OF_CONDUCT.md
  find . -name '*_test.go' -delete
  find . -name testdata -type d -prune -exec rm -rf {} +
  grep -rl --include='*.go' github.com/polymorfa . | xargs sed -i \
    's#github.com/polymorfa/hypermeow#go.mau.fi/whatsmeow#g; s#github.com/polymorfa/libsignal-protocol-go#go.mau.fi/libsignal#g'
)
cp "$here"/meowcaller/go.{mod,sum} "$out/"
printf '\nreplace github.com/purpshell/meowcaller => ./%s\n' "$out" >> go.mod
sed -i '/^github.com\/purpshell\/meowcaller /d' go.sum
git add -f "$out" go.mod go.sum
git commit -q -m "third_party: add meowcaller ${REV:0:7}"
