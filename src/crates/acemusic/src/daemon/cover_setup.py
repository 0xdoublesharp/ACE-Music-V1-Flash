"""Install optional cover transcription beside the ACE weights, on explicit request."""

import os
from pathlib import Path
import shutil
import subprocess
import sys

# The runner imports model code. Review revisions and requirements together before updating.
REVISIONS = {
    "SheetSage2": "fc5537d158e6045d5f45b3410c831fce638ca4c1",
    "MERT-v2-FullSong": "ef3b0e441d17b9f6ecd3b031d8d6d2d8f25fc683",
}


def tool(name):
    search = os.pathsep.join([os.environ.get("PATH", ""), "/opt/homebrew/bin", "/usr/local/bin",
                              str(Path.home() / ".local/bin")])
    path = shutil.which(name, path=search)
    if not path:
        raise RuntimeError(f"Install {name} first, then retry.")
    return path


def install_model(root, name):
    from huggingface_hub import snapshot_download, try_to_load_from_cache

    repo = f"m-a-p/{name}"
    revision = REVISIONS[name]
    root.mkdir(parents=True, exist_ok=True)
    folder = root / name
    cached = try_to_load_from_cache(repo, "model.safetensors", revision=revision)
    if isinstance(cached, str) and not folder.exists():
        # Complete a partial cache at the pinned revision and share its weights.
        folder.symlink_to(snapshot_download(repo, revision=revision), target_is_directory=True)
        return
    if folder.is_symlink():
        if isinstance(cached, str) and folder.resolve() == Path(cached).parent.resolve():
            return
        raise RuntimeError(f"Check the existing {name} link before installing.")
    snapshot_download(repo, revision=revision, local_dir=folder, max_workers=3,
                      ignore_patterns=["benchmarks/*", "assets/*"])


def setup(root, step):
    uv = tool("uv")
    tool("ffmpeg")
    if step in REVISIONS:
        install_model(root, step)
    elif step == "environment":
        env = root / ".venv"
        python = env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if not python.is_file():
            subprocess.run([uv, "venv", "--python", "3.11", env], cwd=root, check=True)
        subprocess.run([uv, "pip", "install", "--python", python, "-r",
                        root / "SheetSage2/requirements.txt"], check=True)
    else:
        raise ValueError("Unknown cover setup step")


if __name__ == "__main__":
    setup(Path(sys.argv[1]), sys.argv[2])
