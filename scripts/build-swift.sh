#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

echo "Running YakusuCore tests..."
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
swift test --package-path swift "${TESTING_ARGS[@]}"

echo "Building release binary..."
swift build --package-path swift -c release

BIN_DIR=$(swift build --package-path swift -c release --show-bin-path)
APP="dist/swift-arm64/Yakusu.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN_DIR/Yakusu" "$APP/Contents/MacOS/Yakusu"
cp resources/icon.icns "$APP/Contents/Resources/icon.icns"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>ja</string>
  <key>CFBundleExecutable</key>
  <string>Yakusu</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>local.yakusu</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Yakusu</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.2.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>NSAccessibilityUsageDescription</key>
  <string>選択した文章をコピーして翻訳するために使います。</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

KEYCHAIN="$PWD/.signing/yakusu.keychain-db"
PASS_FILE="$PWD/.signing/pass"
if [ -n "${YAKUSU_SIGN_IDENTITY:-}" ]; then
  echo "Signing with Developer ID + Hardened Runtime: $YAKUSU_SIGN_IDENTITY"
  codesign --force --deep --options runtime --timestamp --sign "$YAKUSU_SIGN_IDENTITY" "$APP"
elif [ -f "$KEYCHAIN" ] && [ -f "$PASS_FILE" ]; then
  security unlock-keychain -p "$(cat "$PASS_FILE")" "$KEYCHAIN"
  HASH=$(security find-certificate -c "Yakusu Local Signing" -Z "$KEYCHAIN" | awk '/SHA-1/ { print $NF }')
  codesign --force --deep --options runtime --sign "$HASH" --keychain "$KEYCHAIN" "$APP"
else
  codesign --force --deep --options runtime --sign - "$APP"
fi

codesign --verify --deep --strict "$APP"
echo "Built & signed: $APP"
du -sh "$APP"
