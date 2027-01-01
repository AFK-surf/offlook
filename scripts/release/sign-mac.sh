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
if ! $required; then
  echo "Dry run (--require-signing not set), keeping ad hoc signature"
  exit 0
fi
if [[ -n ${MAC_DEVELOPER_P12_B64:-} && -n ${MAC_DEVELOPER_P12_PASSWORD:-} && -n ${MAC_SIGNING_SHA1:-} ]]; then
  use_p12=true
elif [[ -n ${MACOS_DEVELOPER_ID_KEYCHAIN_B64_1:-} && -n ${MACOS_DEVELOPER_ID_KEYCHAIN_B64_2:-} && -n ${KEYCHAIN_PASSWORD_AFK:-} ]]; then
  use_p12=false
else
  fail "Missing Developer ID P12, password and SHA1 or complete split keychain credentials"
fi
if $notarize; then
  [[ -n ${ASC_PRIVATE_KEY_B64:-} && -n ${ASC_KEY_ID:-} && -n ${ASC_ISSUER_ID:-} ]] || fail "Missing ASC notarization credentials"
fi
team=${APPLE_TEAM_ID:-D9AAN3VJK8}
[[ "$team" == D9AAN3VJK8 ]] || fail "Unexpected Developer ID team"
app="$(cd "$(dirname "$0")/../.." && pwd)/out/build/Offlook.app"
tmp=$(mktemp -d)
kc="$tmp/sign.keychain-db"
orig_kcs=()
restore=false
cleanup() {
  local rc=$?
  if $restore && ! security list-keychains -d user -s ${orig_kcs[@]+"${orig_kcs[@]}"}; then
    echo "Could not restore keychain search list" >&2
    rc=1
  fi
  if [[ -f "$kc" ]] && ! security delete-keychain "$kc"; then rc=1; fi
  rm -rf "$tmp"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# create-keychain may itself change the search list.
security list-keychains -d user | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//' > "$tmp/search-list"
while IFS= read -r path; do
  [[ -z "$path" ]] || orig_kcs+=("$path")
done < "$tmp/search-list"
restore=true
if $use_p12; then
  password=$(openssl rand -hex 32)
  security create-keychain -p "$password" "$kc"
  printf %s "$MAC_DEVELOPER_P12_B64" | base64 -D > "$tmp/sign.p12"
else
  password=$KEYCHAIN_PASSWORD_AFK
  printf %s "$MACOS_DEVELOPER_ID_KEYCHAIN_B64_1" "$MACOS_DEVELOPER_ID_KEYCHAIN_B64_2" | base64 -D > "$kc"
fi
security unlock-keychain -p "$password" "$kc"
security list-keychains -d user -s "$kc" ${orig_kcs[@]+"${orig_kcs[@]}"}
if $use_p12; then
  security import "$tmp/sign.p12" -k "$kc" -P "$MAC_DEVELOPER_P12_PASSWORD" -T /usr/bin/codesign
fi
security set-keychain-settings -lut 1800 "$kc"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$kc" >/dev/null
find_identity() {
  security find-identity -v -p codesigning "$kc" |
    awk -v team="($team)" -v id="${MAC_SIGNING_SHA1:-}" '/Developer ID Application:/ && index($0,team) && (!id || toupper(id)==$2) {print $2}'
}
identity=$(find_identity)
if [[ -z "$identity" ]]; then
  for cert in DeveloperIDCA DeveloperIDG2CA; do
    curl --fail --silent --show-error --max-time 15 "https://www.apple.com/certificateauthority/$cert.cer" -o "$tmp/$cert.cer"
    security import "$tmp/$cert.cer" -k "$kc" >/dev/null
  done
  identity=$(find_identity)
fi
[[ "$identity" =~ ^[A-Fa-f0-9]{40}$ ]] || fail "Expected one matching Developer ID Application identity"
if $notarize; then
  printf %s "$ASC_PRIVATE_KEY_B64" | base64 -D > "$tmp/AuthKey.p8"
fi
umask 022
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
notarize_submit() {
  local target="$1"
  local result_file="$2"
  local rc=0
  xcrun notarytool submit "$target" --wait --timeout 8m "${auth[@]}" --output-format json > "$result_file" || rc=$?
  local status
  status=$(plutil -extract status raw "$result_file" 2>/dev/null || true)
  if [[ "$rc" != 0 || "$status" != Accepted ]]; then
    local id
    id=$(plutil -extract id raw "$result_file" 2>/dev/null || true)
    if [[ "$id" =~ ^[a-fA-F0-9-]{36}$ ]]; then
      xcrun notarytool log "$id" "${auth[@]}" >&2 || true
    fi
    fail "Notarization failed for $(basename "$target") (${status:-unknown}, exit $rc)"
  fi
}
if $notarize; then
  ditto -c -k --keepParent "$app" "$tmp/submit.zip"
  auth=(--key "$tmp/AuthKey.p8" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID")
  notarize_submit "$tmp/submit.zip" "$tmp/result.json"
  xcrun stapler staple "$app"
  if [[ -f "$app/Contents/CodeResources" ]]; then chmod 0644 "$app/Contents/CodeResources"; fi
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
fi
# Clear stale unsigned/ad-hoc artifacts before writing signed outputs so a failed run never leaves mixed states.
out_dir="$(dirname "$app")"
rm -f "$out_dir/Offlook-mac.zip" "$out_dir/Offlook-mac.dmg"
# The published ZIP must contain the final signature and, if requested, the ticket.
ditto -c -k --keepParent "$app" "$tmp/Offlook-mac.zip"

# Build the user-facing DMG from the signed/stapled .app, then sign and notarize the DMG itself.
script_dir="$(cd "$(dirname "$0")" && pwd)"
bash "$script_dir/build-dmg.sh" "$app" "$tmp/Offlook-mac.dmg"
codesign --keychain "$kc" --timestamp --force --sign "$identity" "$tmp/Offlook-mac.dmg"
codesign --verify --verbose=2 "$tmp/Offlook-mac.dmg"
if $notarize; then
  notarize_submit "$tmp/Offlook-mac.dmg" "$tmp/dmg-result.json"
  xcrun stapler staple "$tmp/Offlook-mac.dmg"
  xcrun stapler validate "$tmp/Offlook-mac.dmg"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$tmp/Offlook-mac.dmg"
fi
mv -f "$tmp/Offlook-mac.zip" "$out_dir/Offlook-mac.zip"
mv -f "$tmp/Offlook-mac.dmg" "$out_dir/Offlook-mac.dmg"
