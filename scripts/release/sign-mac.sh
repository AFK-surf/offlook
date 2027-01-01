#!/bin/bash
set -euo pipefail
umask 077
required=false
notarize=false
for arg in "$@"; do
  case "$arg" in
    --require-signing) required=true ;;
    --notarize) notarize=true; required=true ;;
    *) echo "Unknown argument $arg" >&2; exit 2 ;;
  esac
done
fail() { echo "$1" >&2; exit 1; }
if [[ -n ${MAC_DEVELOPER_P12_B64:-} && -n ${MAC_DEVELOPER_P12_PASSWORD:-} && -n ${MAC_SIGNING_SHA1:-} ]]; then
  use_p12=true
elif [[ -n ${MACOS_DEVELOPER_ID_KEYCHAIN_B64_1:-} && -n ${MACOS_DEVELOPER_ID_KEYCHAIN_B64_2:-} && -n ${KEYCHAIN_PASSWORD_AFK:-} ]]; then
  use_p12=false
else
  if $required; then fail "Missing Developer ID P12, password and SHA1 or complete split keychain credentials"; fi
  echo "Dry run without Developer ID credentials, keeping ad hoc signature"
  exit 0
fi
if $notarize; then
  [[ -n ${ASC_PRIVATE_KEY_B64:-} && -n ${ASC_KEY_ID:-} && -n ${ASC_ISSUER_ID:-} ]] || fail "Missing ASC notarization credentials"
fi
team=${APPLE_TEAM_ID:-D9AAN3VJK8}
[[ "$team" == D9AAN3VJK8 ]] || fail "Unexpected Developer ID team"
app="$(cd "$(dirname "$0")/../.." && pwd)/out/build/Offlook.app"
tmp=$(mktemp -d)
kc="$tmp/sign.keychain-db"
cleanup() {
  security delete-keychain "$kc" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
if $use_p12; then
  password=$(openssl rand -hex 32)
  security create-keychain -p "$password" "$kc"
  security unlock-keychain -p "$password" "$kc"
  printf %s "$MAC_DEVELOPER_P12_B64" | base64 -D > "$tmp/sign.p12"
  security import "$tmp/sign.p12" -k "$kc" -P "$MAC_DEVELOPER_P12_PASSWORD" -T /usr/bin/codesign
else
  password=$KEYCHAIN_PASSWORD_AFK
  printf %s "$MACOS_DEVELOPER_ID_KEYCHAIN_B64_1" "$MACOS_DEVELOPER_ID_KEYCHAIN_B64_2" | base64 -D > "$kc"
  security unlock-keychain -p "$password" "$kc"
fi
security set-keychain-settings -lut 1800 "$kc"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$kc" >/dev/null
identity=$(security find-identity -v -p codesigning "$kc" |
  awk -v team="($team)" -v id="${MAC_SIGNING_SHA1:-}" '/Developer ID Application:/ && index($0,team) && (!id || toupper(id)==$2) {print $2}')
[[ "$identity" =~ ^[A-Fa-f0-9]{40}$ ]] || fail "Expected one matching Developer ID Application identity"
sign() {
  codesign --keychain "$kc" --options runtime --timestamp --force --sign "$identity" "$1"
}
bin="$app/Contents/MacOS"
sign "$bin/offlook-updater"
sign "$bin/offlook"
if [[ -f "$bin/offlook-cli" ]]; then sign "$bin/offlook-cli"; fi
sign "$bin/OfflookDesktop"
sign "$app"
codesign --verify --deep --strict --verbose=2 "$app"
if $notarize; then
  printf %s "$ASC_PRIVATE_KEY_B64" | base64 -D > "$tmp/AuthKey.p8"
  ditto -c -k --keepParent "$app" "$tmp/submit.zip"
  xcrun notarytool submit "$tmp/submit.zip" --wait --timeout 8m --key "$tmp/AuthKey.p8" \
    --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" --output-format json > "$tmp/result.json"
  [[ $(plutil -extract status raw "$tmp/result.json") == Accepted ]] || fail "Notarization was not accepted"
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
fi
# The published ZIP must contain the final signature and, if requested, the ticket.
ditto -c -k --keepParent "$app" "$tmp/Offlook-mac.zip"
mv "$tmp/Offlook-mac.zip" "$(dirname "$app")/Offlook-mac.zip"
