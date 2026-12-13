"""Exercise the standalone cover installer without a network or inference libraries."""

import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).resolve().parents[1] / "crates/acemusic/src/daemon/cover_setup.py"
SPEC = importlib.util.spec_from_file_location("cover_setup", SCRIPT)
installer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(installer)


class CoverSetupTest(unittest.TestCase):
    def test_reuse_cached_snapshot_without_copying_weights(self):
        with tempfile.TemporaryDirectory() as temp:
            cached = Path(temp) / "cache"
            cached.mkdir()
            weights = cached / "model.safetensors"
            weights.touch()
            hub = Mock()
            hub.try_to_load_from_cache.return_value = str(weights)
            hub.snapshot_download.return_value = str(cached)
            root = Path(temp) / "models/sheetsage2"
            with patch.dict("sys.modules", {"huggingface_hub": hub}):
                try:
                    installer.install_model(root, "SheetSage2")
                except OSError as error:
                    if getattr(error, "winerror", None) == 1314:
                        self.skipTest("Windows symlink privilege missing")
                    raise
                installer.install_model(root, "SheetSage2")
            self.assertTrue((root / "SheetSage2/model.safetensors").samefile(weights))
            hub.snapshot_download.assert_called_once_with(
                "m-a-p/SheetSage2", revision=installer.REVISIONS["SheetSage2"]
            )

    def test_setup_does_not_accept_arbitrary_repositories(self):
        with patch.object(installer, "tool", return_value="tool"):
            with self.assertRaises(ValueError):
                installer.setup(Path("."), "other/repo")
