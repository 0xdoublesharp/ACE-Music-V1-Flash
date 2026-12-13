"""Make a drag-and-drop DMG from a signed ACE Music DS arm64 app on Scratch.

Build with src/tools/build_desktop.py --bundles app first, then pass --app
pointing to bundle/macos/ACE Music DS.app. The image goes in bundle/dmg by
default. No Finder session or automation permissions are needed.
"""

import argparse
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile

SCRATCH = Path("/Volumes/Scratch")
PRODUCT = "ACE Music DS"
IDENTIFIER = "com.doublesharp.acemusic.ds"


def package(app: Path, output_dir: Path) -> Path:
    output_dir = output_dir.resolve()
    if not SCRATCH.is_mount() or not output_dir.is_relative_to(SCRATCH):
        raise ValueError("Mount /Volumes/Scratch and choose an output directory on it.")
    with (app / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    if (
        info.get("CFBundleName") != PRODUCT
        or info.get("CFBundleIdentifier") != IDENTIFIER
        or info.get("CFBundleExecutable") != "acemusic-desktop"
    ):
        raise ValueError("Choose the ACE Music DS application bundle.")
    version = info.get("CFBundleShortVersionString", "")
    if not re.fullmatch(r"[0-9][0-9A-Za-z.+-]*", version):
        raise ValueError("The app is missing a valid release version.")
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / f"ACE-Music-DS-{version}-arm64.dmg"
    with tempfile.TemporaryDirectory(prefix=".ace-ds-", dir=output_dir) as temporary:
        def run(*command):
            subprocess.run(command, check=True, env={**os.environ, "TMPDIR": temporary})

        folder = Path(temporary) / "contents"
        folder.mkdir()
        bundle = folder / f"{PRODUCT}.app"
        run("/usr/bin/ditto", app, bundle)
        run("/usr/bin/codesign", "--verify", "--deep", "--strict", bundle)
        for binary in ("acemusic-desktop", "acemusic"):
            run("/usr/bin/lipo", bundle / "Contents/MacOS" / binary, "-verify_arch", "arm64")
        (folder / "Applications").symlink_to("/Applications", target_is_directory=True)
        # Publish only after verification so a failed rebuild keeps the prior DMG intact.
        image = Path(temporary) / destination.name
        run("/usr/bin/hdiutil", "create", "-volname", PRODUCT, "-format", "UDZO",
            "-fs", "HFS+", "-srcfolder", folder, image)
        run("/usr/bin/hdiutil", "verify", image)
        image.replace(destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True, type=Path, help="Path to the signed Tauri app")
    parser.add_argument("--output-dir", type=Path, help="Output directory under /Volumes/Scratch")
    args = parser.parse_args()
    app = args.app.resolve()
    try:
        print(package(app, args.output_dir or app.parent.parent / "dmg"))
    except (OSError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"Could not package {PRODUCT}: {exc}\n")


if __name__ == "__main__":
    main()
