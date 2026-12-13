"""Check the DS packaging contract without building or mounting an image."""

import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import package_ds_macos as ds

DESKTOP = Path(__file__).resolve().parents[1] / "desktop"


class DesktopBrandTest(unittest.TestCase):
    def test_mac_dictation_permission_and_hardened_runtime(self):
        root = DESKTOP / "src-tauri"
        bundle = json.loads((root / "tauri.conf.json").read_text())["bundle"]
        info = plistlib.loads((root / "Info.plist").read_bytes())
        entitlements = plistlib.loads((root / bundle["macOS"]["entitlements"]).read_bytes())
        self.assertTrue(info["NSMicrophoneUsageDescription"])
        self.assertTrue(entitlements["com.apple.security.device.audio-input"])

    def test_ds_bundle_keeps_the_existing_cli(self):
        config = json.loads((DESKTOP / "src-tauri/tauri.conf.json").read_text())
        self.assertEqual(config["productName"], ds.PRODUCT)
        self.assertEqual(config["identifier"], ds.IDENTIFIER)
        self.assertEqual(config["bundle"]["externalBin"], ["binaries/acemusic"])
        self.assertIn("<title>ACE Music DS</title>", (DESKTOP / "launcher/index.html").read_text())
        self.assertIn("github.com/0xdoublesharp/", config["plugins"]["updater"]["endpoints"][0])


@unittest.skipIf(os.name == "nt", "macOS disk images use POSIX symlinks")
class PackageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.app = self.root / "ACE Music DS.app"
        self.out = self.root / "output"
        (self.app / "Contents").mkdir(parents=True)
        (self.app / "Contents/Info.plist").write_bytes(plistlib.dumps({
            "CFBundleName": ds.PRODUCT,
            "CFBundleIdentifier": ds.IDENTIFIER,
            "CFBundleExecutable": "acemusic-desktop",
            "CFBundleShortVersionString": "0.1.2",
        }))
        self.enterContext(patch.object(ds, "SCRATCH", self.root))
        self.enterContext(patch.object(Path, "is_mount", return_value=True))
        self.run_tool = self.enterContext(patch.object(ds.subprocess, "run"))

    def test_stages_app_and_applications_link_then_checks_image(self):
        def fake(command, *, env, check):
            self.assertTrue(check)
            self.assertEqual(Path(env["TMPDIR"]).parent, self.out)
            if command[0] == "/usr/bin/ditto":
                self.assertEqual(command[1], self.app)
                command[2].mkdir()
            if command[:2] == ("/usr/bin/hdiutil", "create"):
                folder = command[command.index("-srcfolder") + 1]
                self.assertEqual(sorted(p.name for p in folder.iterdir()), ["ACE Music DS.app", "Applications"])
                self.assertEqual(os.readlink(folder / "Applications"), "/Applications")
                command[-1].write_bytes(b"image")

        self.run_tool.side_effect = fake
        result = ds.package(self.app, self.out)
        self.assertEqual(result.name, "ACE-Music-DS-0.1.2-arm64.dmg")
        self.assertEqual(result.read_bytes(), b"image")
        calls = [call.args[0] for call in self.run_tool.call_args_list]
        self.assertEqual(calls[1][:4], ("/usr/bin/codesign", "--verify", "--deep", "--strict"))
        self.assertEqual([cmd[1].name for cmd in calls if cmd[0] == "/usr/bin/lipo"],
                         ["acemusic-desktop", "acemusic"])
        self.assertEqual(calls[-1][:2], ("/usr/bin/hdiutil", "verify"))
        self.assertEqual(list(self.out.iterdir()), [result])

    def test_missing_scratch_or_unrelated_app_cannot_be_packaged(self):
        with patch.object(Path, "is_mount", return_value=False), self.assertRaises(ValueError):
            ds.package(self.app, self.out)
        with self.assertRaises(ValueError):
            ds.package(self.app, self.root.parent)
        (self.app / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleName": "ACE Music"}))
        with self.assertRaises(ValueError):
            ds.package(self.app, self.out)
        self.run_tool.assert_not_called()

    def test_bad_signature_does_not_replace_a_good_image(self):
        self.out.mkdir()
        previous = self.out / "ACE-Music-DS-0.1.2-arm64.dmg"
        previous.write_bytes(b"previous")
        self.run_tool.side_effect = [None, subprocess.CalledProcessError(1, "codesign")]
        with self.assertRaises(subprocess.CalledProcessError):
            ds.package(self.app, self.out)
        self.assertEqual(previous.read_bytes(), b"previous")
        self.assertEqual(list(self.out.iterdir()), [previous])
