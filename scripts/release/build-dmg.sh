#!/bin/bash
set -euo pipefail
umask 022

fail() { echo "build-dmg.sh: $1" >&2; exit 1; }

verify_dmg() {
  local dmg="$1"
  [[ -s "$dmg" ]] || fail "DMG missing or empty: $dmg"
  DMG_MNT=$(mktemp -d)
  DMG_MOUNTED=false
  cleanup_verify() {
    local rc=$?
    if [[ "${DMG_MOUNTED:-false}" == true && -n "${DMG_MNT:-}" ]]; then
      hdiutil detach "$DMG_MNT" -quiet 2>/dev/null || hdiutil detach "$DMG_MNT" -force -quiet 2>/dev/null || true
    fi
    if [[ -n "${DMG_MNT:-}" ]]; then
      rmdir "$DMG_MNT" 2>/dev/null || rm -rf "$DMG_MNT"
    fi
    exit "$rc"
  }
  trap cleanup_verify EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$DMG_MNT" "$dmg" >/dev/null
  DMG_MOUNTED=true
  [[ -d "$DMG_MNT/Offlook.app" ]] || fail "DMG missing Offlook.app"
  [[ -x "$DMG_MNT/Offlook.app/Contents/MacOS/OfflookDesktop" ]] || fail "DMG missing OfflookDesktop binary"
  [[ -s "$DMG_MNT/Offlook.app/Contents/Resources/build.json" ]] || fail "DMG missing build.json"
  [[ -L "$DMG_MNT/Applications" ]] || fail "DMG missing Applications symlink"
  local target
  target=$(readlink "$DMG_MNT/Applications")
  [[ "$target" == "/Applications" ]] || fail "Applications symlink points to '$target', expected '/Applications'"
  codesign --verify --deep --strict "$DMG_MNT/Offlook.app"
  hdiutil detach "$DMG_MNT" -quiet
  DMG_MOUNTED=false
  echo "build-dmg.sh: verified $dmg (Offlook.app + /Applications symlink)"
}

if [[ "${1:-}" == "--verify" ]]; then
  [[ $# -eq 2 ]] || fail "Usage: build-dmg.sh --verify <dmg-path>"
  verify_dmg "$2"
  exit 0
fi

root=$(cd "$(dirname "$0")/../.." && pwd)
app="${1:-$root/out/build/Offlook.app}"
dmg_out="${2:-$root/out/build/Offlook-mac.dmg}"
volname="${3:-Offlook}"

[[ -d "$app/Contents" ]] || fail "App bundle not found: $app"
mkdir -p "$(dirname "$dmg_out")"

tmp=$(mktemp -d)
cleanup_build() {
  rm -rf "$tmp"
}
trap cleanup_build EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

stage="$tmp/stage"
mkdir -p "$stage"
ditto "$app" "$stage/Offlook.app"
ln -s /Applications "$stage/Applications"

tmp_dmg="$tmp/out.dmg"
hdiutil create \
  -volname "$volname" \
  -srcfolder "$stage" \
  -ov \
  -format UDZO \
  -imagekey zlib-level=9 \
  "$tmp_dmg" >/dev/null
mv -f "$tmp_dmg" "$dmg_out"
echo "build-dmg.sh: $dmg_out ($(wc -c < "$dmg_out" | tr -d ' ') bytes)"
