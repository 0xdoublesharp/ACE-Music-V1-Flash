"""Local CPU worker, launched in the cover environment. Save only the vocal estimate."""

import hashlib
from pathlib import Path
import sys

import numpy as np
from scipy.signal import resample_poly
import torch
from torchaudio.models import hdemucs_high

NAME = "hdemucs_high_trained.pt"
DIGEST = "a004b2790d73ffeaa535db458a1a79b539dfdbafbccc31f275d07e632ebd7816"
WINDOW, OVERLAP = 48000 * 8, 48000


def model_for(models, install):
    candidates = (models / NAME, Path(torch.hub.get_dir()) / "torchaudio" / "models" / NAME)
    path = next((item for item in candidates if item.is_file()), None)
    if path is None:
        if not install:
            raise FileNotFoundError("model required")
        path = candidates[0]
        torch.hub.download_url_to_file(
            "https://download.pytorch.org/torchaudio/models/" + NAME, str(path), hash_prefix=DIGEST, progress=False
        )
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1048576), b""):
            digest.update(block)
    if digest.hexdigest() != DIGEST:
        raise ValueError("Unexpected Demucs weights")
    model = hdemucs_high(sources=["drums", "bass", "other", "vocals"])
    model.load_state_dict(torch.load(path, weights_only=True, map_location="cpu"))
    return model.eval()


def estimate(model, chunk):
    audio = resample_poly(chunk, 147, 160, axis=0)
    mean, scale = float(audio.mean()), float(audio.std())
    if scale < 1e-8:
        return np.zeros_like(chunk)
    # Give short final sections enough context for the model's STFT.
    if len(audio) < 44100 * 2:
        audio = np.pad(audio, ((0, 44100 * 2 - len(audio)), (0, 0)), mode="reflect")
    inputs = torch.from_numpy(((audio - mean) / scale).T.copy())
    vocals = model(inputs[None])[0, 3].numpy().T * scale
    return resample_poly(vocals, 160, 147, axis=0)[: len(chunk)]


def separate(model, path, output):
    audio = np.memmap(path, dtype="<f4", mode="r").reshape(-1, 2)
    fade = np.sin(np.linspace(0, np.pi / 2, OVERLAP, dtype=np.float32))[:, None] ** 2
    tail = None
    with torch.inference_mode(), output.open("wb") as handle:
        for start in range(0, len(audio), WINDOW - OVERLAP):
            block = estimate(model, audio[start : start + WINDOW])
            if not np.isfinite(block).all():
                raise ValueError("Invalid Demucs result")
            if tail is not None:
                block[:OVERLAP] = tail * (1 - fade) + block[:OVERLAP] * fade
            if start + WINDOW >= len(audio):
                block.astype("<f4", copy=False).tofile(handle)
                break
            tail = block[-OVERLAP:].copy()
            block[:-OVERLAP].astype("<f4", copy=False).tofile(handle)


if __name__ == "__main__":
    torch.set_num_threads(3)
    try:
        worker = model_for(Path(sys.argv[1]), sys.argv[4] == "install")
    except FileNotFoundError:
        sys.exit(42)
    separate(worker, Path(sys.argv[2]), Path(sys.argv[3]))
