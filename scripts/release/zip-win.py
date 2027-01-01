"""Write the flat portable layout with forward slashes required by Invar."""
from pathlib import Path
import sys
import zipfile

root = Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_DEFLATED) as archive:
    for name in ("offlook.exe", "offlook-cli.exe", "offlook-updater.exe", "resources/build.json"):
        archive.write(root / name, name)
