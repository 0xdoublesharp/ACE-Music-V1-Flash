"""Mix a DS project or one cue on an absolute 48 kHz timeline, in bounded blocks."""

from functools import lru_cache
from pathlib import Path

import numpy as np
import soundfile

from .audio_output import BLOCK, RATE, committed_pcm, processed_range, recording_gain


def render(root: Path, cues, destination: Path):
    # Rust resolves session IDs and checks ownership before submitting a render.
    @lru_cache(maxsize=8)
    def source(song, samples):
        path = root / song / "audio.f32"
        if path.stat().st_size != samples * 8:
            raise ValueError("The recording changed. Refresh the project.")
        audio = committed_pcm(path)
        if len(audio) != samples:
            raise ValueError("The recording changed. Refresh the project.")
        return audio, recording_gain(path, audio)

    clips = []
    for cue in cues:
        key = (cue["song"], cue["samples"])
        start, count = cue["start"], cue["length"]
        if count > cue["samples"]:
            raise ValueError(f'{cue["name"]} needs a longer take or a shorter cue.')
        if (root / cue["song"] / "audio.f32").stat().st_size != cue["samples"] * 8:
            raise ValueError("The recording changed. Refresh the project.")
        clips.append((start, start + count, key, cue["fade"], 10 ** (cue["level"] / 20)))
    length = max(end for _, end, *_ in clips)
    with soundfile.SoundFile(str(destination), "w", samplerate=RATE, channels=2,
                             format="WAV", subtype="PCM_24") as output:
        for block in range(0, length, BLOCK):
            stop = min(block + BLOCK, length)
            mix = np.zeros((stop - block, 2), dtype=np.float32)
            for start, end, key, fade, level in clips:
                left, right = max(start, block), min(end, stop)
                if left >= right:
                    continue
                audio, gain = source(*key)
                samples = processed_range(audio, left - start, right - start, gain)
                if fade:
                    index = np.arange(left, right)
                    envelope = np.minimum(np.minimum(index - start, end - 1 - index) / fade, 1)
                    samples *= envelope[:, None]
                mix[left - block : right - block] += samples * level
            output.write(np.clip(mix, -1, 1))
