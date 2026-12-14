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
RUNNING=$(lsappinfo find bundleID=local.yakusu)
if [ -n "$RUNNING" ]; then
  osascript -e 'tell application id "local.yakusu" to quit' 2>/dev/null || true
  for _ in $(seq 50); do
    RUNNING=$(lsappinfo find bundleID=local.yakusu)
    [ -z "$RUNNING" ] && break
    sleep 0.2
  done
fi
if [ -n "$RUNNING" ]; then
  rm -rf "$NEXT"
  echo "Quit Yakusu and run this again" >&2
  exit 1
fi
rm -rf "$DEST"
mv "$NEXT" "$DEST"
env -u ELECTRON_RUN_AS_NODE open "$DEST"
