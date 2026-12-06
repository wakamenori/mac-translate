#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
APP=dist/mac-arm64/Yakusu.app
DEST=/Applications/Yakusu.app
NEXT=/Applications/.Yakusu.app.next
[ -d "$APP" ] || { echo "Run npm run dist first" >&2; exit 1; }
rm -rf "$NEXT"
ditto "$APP" "$NEXT"
codesign --verify --deep --strict "$NEXT"
osascript -e 'tell application id "local.yakusu" to quit' 2>/dev/null || true
for _ in $(seq 50); do
  pgrep -xq -u "$UID" Yakusu || break
  sleep 0.2
done
if pgrep -xq -u "$UID" Yakusu; then
  rm -rf "$NEXT"
  echo "Quit Yakusu and run this again" >&2
  exit 1
fi
rm -rf "$DEST"
mv "$NEXT" "$DEST"
open "$DEST"
