#!/bin/bash
# Signs the built app with a self-signed certificate kept in a private keychain under .signing/.
# The certificate stays the same across rebuilds, so macOS keeps the app's permission grants.
# An ad-hoc signature changes with every build and loses them.
set -euo pipefail
cd "$(dirname "$0")/.."
APP=${1:-dist/mac-arm64/Yakusu.app}
DIR=.signing
KEYCHAIN="$PWD/$DIR/yakusu.keychain-db"
NAME="Yakusu Local Signing"
mkdir -p "$DIR"; chmod 700 "$DIR"
if [ ! -f "$KEYCHAIN" ]; then
  umask 077
  /usr/bin/openssl rand -hex 24 > "$DIR/pass"
  PASS=$(cat "$DIR/pass")
  cat > "$DIR/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$DIR/cert.cnf" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$DIR/key.pem" -in "$DIR/cert.pem" -name "$NAME" -out "$DIR/id.p12" -passout "pass:$PASS"
  security create-keychain -p "$PASS" "$KEYCHAIN"
  security set-keychain-settings "$KEYCHAIN"
  security unlock-keychain -p "$PASS" "$KEYCHAIN"
  security import "$DIR/id.p12" -k "$KEYCHAIN" -P "$PASS" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$PASS" "$KEYCHAIN" >/dev/null
  rm -f "$DIR/key.pem" "$DIR/id.p12" "$DIR/cert.cnf"
fi
security unlock-keychain -p "$(cat "$DIR/pass")" "$KEYCHAIN"
HASH=$(security find-certificate -c "$NAME" -Z "$KEYCHAIN" | awk '/SHA-1/ { print $NF }')
codesign --force --sign "$HASH" --keychain "$KEYCHAIN" --identifier local.yakusu.helper "$APP/Contents/Resources/bin/yakusu-helper"
codesign --force --deep --sign "$HASH" --keychain "$KEYCHAIN" "$APP"
codesign --verify --deep --strict "$APP"
codesign -d -r- "$APP" 2>&1 | grep designated
