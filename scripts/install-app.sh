#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
APP=dist/mac-arm64/Yakusu.app
DEST=/Applications/Yakusu.app
[ -d "$APP" ] || { echo "Run npm run dist first" >&2; exit 1; }
osascript -e 'tell application id "local.yakusu" to quit' 2>/dev/null || true
while pgrep -xq Yakusu; do sleep 0.2; done
rm -rf "$DEST"
ditto "$APP" "$DEST"
codesign --verify --deep --strict "$DEST"
open "$DEST"
