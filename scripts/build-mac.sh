#!/bin/bash
set -eu
umask 022
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

mkdir -p out/Release out/build
PIONC="${PIONC:-pionc}"
"$PIONC" build --release cmd/mail_app -o out/Release/Offlook
echo "build-mac.sh: out/Release/Offlook"

app="$root/out/build/Offlook.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
info="$app/Contents/Resources/build.json"
node scripts/release/build-info.mjs "$info"
ver=$(plutil -extract version raw "$info")
build=$(plutil -extract build raw "$info")
"$PIONC" build --release cmd/offlook_updater -o "$app/Contents/MacOS/offlook-updater"
cp "$root/out/Release/Offlook" "$app/Contents/MacOS/OfflookDesktop"
# The default macOS volume cannot distinguish Offlook from offlook.
"$PIONC" build --release cmd/offlook_cli -o "$app/Contents/MacOS/offlook"
chmod 755 "$app/Contents/MacOS/OfflookDesktop" "$app/Contents/MacOS/offlook"

python3 "$root/scripts/generate-app-icon.py" --icns "$app/Contents/Resources/AppIcon.icns"
if [ ! -s "$app/Contents/Resources/AppIcon.icns" ]; then
  echo "build-mac.sh: AppIcon.icns missing or empty" >&2
  exit 1
fi

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>Offlook</string>
  <key>CFBundleExecutable</key><string>OfflookDesktop</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>surf.afk.offlook</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Offlook</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${ver}</string>
  <key>CFBundleVersion</key><string>${build}</string>
  <key>InvarUpdaterHelper</key><string>Contents/MacOS/offlook-updater</string>
  <key>LSMinimumSystemVersion</key><string>${MACOSX_DEPLOYMENT_TARGET}</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
rm -f "$root/out/build/Offlook-mac.zip"
python3 - "$app" "$root/out/build/Offlook-mac.zip" <<'PY'
import os
from pathlib import Path
import sys
import zipfile

app = Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2], "w") as archive:
    for path in sorted(app.rglob("*")):
        if path.is_symlink() or path.is_file():
            entry = zipfile.ZipInfo(path.relative_to(app.parent).as_posix())
            entry.create_system = 3
            if path.is_symlink():
                entry.external_attr = 0o120777 << 16
                archive.writestr(entry, os.fsencode(os.readlink(path)))
            else:
                entry.external_attr = (0o100755 if path.stat().st_mode & 0o111 else 0o100644) << 16
                archive.writestr(entry, path.read_bytes(), zipfile.ZIP_DEFLATED)
PY
bash "$root/scripts/release/build-dmg.sh" "$app" "$root/out/build/Offlook-mac.dmg"
echo "build-mac.sh: out/build/Offlook.app, out/build/Offlook-mac.zip ($(wc -c < "$root/out/build/Offlook-mac.zip" | tr -d ' ') bytes), out/build/Offlook-mac.dmg ($(wc -c < "$root/out/build/Offlook-mac.dmg" | tr -d ' ') bytes)"
