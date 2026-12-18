#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

MAX_SOURCE_LINES=350
FAILED=0

echo "==> 1. Structural architecture checks (fail-closed, CLT-only)"

# Rule 1: File size budget in swift/Sources
while IFS= read -r file; do
  lines=$(wc -l < "$file" | tr -d ' ')
  if [ "$lines" -gt "$MAX_SOURCE_LINES" ]; then
    echo "FAIL [file-size]: $file has $lines lines (max $MAX_SOURCE_LINES)"
    FAILED=1
  fi
done < <(find swift/Sources -name '*.swift' | sort)

# Rule 2: Layer boundary — YakusuCore must never import UI/AppKit/Carbon (including access-qualified/@preconcurrency)
if grep -rnE '^\s*(@preconcurrency\s+)?((public|internal|package|fileprivate|private)\s+)?import\s+(SwiftUI|AppKit|Carbon)\b' swift/Sources/YakusuCore; then
  echo "FAIL [layer-boundary]: YakusuCore must not import SwiftUI, AppKit, or Carbon"
  FAILED=1
fi

# Rule 3: Zero external SwiftPM dependencies (via evaluated manifest)
DEP_COUNT=$(swift package --package-path swift dump-package | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("dependencies", [])))')
if [ "$DEP_COUNT" -ne 0 ]; then
  echo "FAIL [zero-deps]: swift/Package.swift has $DEP_COUNT external dependencies (must be 0)"
  FAILED=1
fi

# Rule 4: CLT macro safety — forbid @State (including end-of-line)
if grep -rnE '(^|[^A-Za-z0-9_])@State([^A-Za-z0-9_]|$)' swift/Sources; then
  echo "FAIL [clt-macro]: Use @Observable/@Bindable instead of @State (CLT lacks SwiftUIMacros)"
  FAILED=1
fi

# Rule 5: Concurrency escape-hatch audit (explicitly reviewed allowlist)
ALLOWED_ESCAPES='swift/Sources/YakusuCore/SecretStore.swift|swift/Sources/YakusuCore/SettingsStore.swift|swift/Sources/YakusuApp/HotKeyManager.swift'
if grep -rnE '(@unchecked\s+Sendable|nonisolated\(unsafe\)|MainActor\.assumeIsolated|Task\.detached)' swift/Sources | grep -Ev "^($ALLOWED_ESCAPES):" ; then
  echo "FAIL [concurrency-escape]: Unlisted concurrency escape hatch found. Review and justify before allowlisting."
  FAILED=1
fi

if [ "$FAILED" -ne 0 ]; then
  echo "Architectural checks failed."
  exit 1
fi
echo "OK: structural architecture checks passed."

echo "==> 2. swift-format lint (--strict)"
xcrun swift-format lint --configuration swift/.swift-format --strict -r swift/Sources swift/Tests

echo "==> 3. Swift 6 strict tests + release build (-warnings-as-errors)"
DEV_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
TESTING_ARGS=()
for candidate in \
  "$DEV_DIR/usr/lib/swift/host/plugins/testing/libTestingMacros.dylib" \
  "$DEV_DIR/Toolchains/XcodeDefault.xctoolchain/usr/lib/swift/host/plugins/testing/libTestingMacros.dylib"; do
  if [ -f "$candidate" ]; then
    TESTING_ARGS=(-Xswiftc -load-plugin-library -Xswiftc "$candidate")
    break
  fi
done

swift test --package-path swift \
  -Xswiftc -warnings-as-errors \
  "${TESTING_ARGS[@]}"

swift build --package-path swift -c release -Xswiftc -warnings-as-errors

echo "ALL CHECKS PASSED."
