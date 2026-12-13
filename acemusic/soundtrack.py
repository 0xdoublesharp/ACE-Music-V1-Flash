"""Mix project cues on an absolute 48 kHz timeline with bounded working memory."""

from collections import Counter
from contextlib import ExitStack
from dataclasses import dataclass
from functools import lru_cache
from itertools import chain
from math import log10
from pathlib import Path
from shutil import copyfileobj
from tempfile import SpooledTemporaryFile, TemporaryFile
from zipfile import ZIP_STORED, ZipFile

import numpy as np
import soundfile

from .audio_output import BLOCK, CONTEXT, RATE, committed_pcm, processed_range, recording_gain
from .effects import BusEffects

BUSES = ("music", "voice", "sfx")
CEILING = 10 ** (-1 / 20)


@dataclass
class Clip:
    source: tuple[str, int]
    bus: int
    start: int
    end: int
    offset: int
    fade: int
    balance: np.ndarray
    part: str
    automation: list
    patch: dict | None


def _clip(root, cue, mix):
    song, frames = cue["song"], cue["samples"]
    start, length, offset = cue["start"], cue["length"], cue.get("offset", 0)
    if offset < 0 or offset + length > frames:
        raise ValueError(f"{cue['name']} needs a longer take or a shorter cue.")
    if (root / song / "audio.f32").stat().st_size != frames * 8:
        raise ValueError("The recording changed. Refresh the project.")
    track = cue.get("track", "music")
    gain = 10 ** ((cue["level"] + mix.get(track, 0)) / 20)
    pan = cue.get("pan", 0)
    # Stereo balance preserves both channels at center, muting the far side at the extremes.
    balance = np.float32(gain) * np.array([min(1, 1 - pan), min(1, 1 + pan)], dtype=np.float32)
    return Clip(
        (song, frames),
        BUSES.index(track),
        start,
        start + length,
        offset,
        cue["fade"],
        balance,
        cue.get("part", ""),
        cue.get("automation", []),
        cue.get("patch"),
    )


def overlap(position, size, a, b):
    """Destination offset, replacement offset, count. See verification/studio/Timeline.lean."""
    left, right = max(position, a), min(position + size, b)
    if left >= right:
        return None
    return left - position, left - a, right - left


def _punch(samples, replacement, position, patch):
    """Crossfade inside a selected interval, leaving every other sample alone."""
    a, b = patch["start"], patch["end"]
    span = overlap(position, len(samples), a, b)
    if span is None:
        return
    dst, src, count = span
    take = replacement((patch["song"], patch["samples"]), src, src + count)
    indices = np.arange(a + src, a + src + count)
    ramp = np.minimum(indices - a, b - 1 - indices) / min(RATE // 40, (b - a) // 2)
    weight = np.sin(np.minimum(ramp, 1) * np.pi / 2)[:, None] ** 2
    out = samples[dst : dst + count]
    out *= 1 - weight
    if take is not None:
        out += take * weight


def _blocks(root, clips, length):
    # The executor serializes media work. Limit open file mappings to this render.
    @lru_cache(maxsize=8)
    def source(song, frames):
        path = root / song / "audio.f32"
        audio = committed_pcm(path)
        if len(audio) != frames or path.stat().st_size != frames * 8:
            raise ValueError("The recording changed. Refresh the project.")
        return audio, recording_gain(path, audio)

    # Align to source time, independent of cue positions and render block edges.
    # At 48 kHz 16 stereo float tiles cost at most 6 MiB. Never modify a
    # shared tile, and never pin a recording between renders.
    uses = Counter(clip.source for clip in clips)
    uses.update((c.patch["song"], c.patch["samples"]) for c in clips if c.patch)
    tile_size = min(BLOCK, RATE)

    @lru_cache(maxsize=4)
    def vocals(key):
        audio = committed_pcm(root / key[0] / "ds-vocals.f32")
        if len(audio) != key[1]:
            raise ValueError("Separate vocals again.")
        return audio

    @lru_cache(maxsize=1)
    def vocal_range(key, begin, end):
        # Match the gain of the original. The complementary part is formed
        # after listening processing, so the two buses null against the take.
        return processed_range(vocals(key), begin, end, source(*key)[1])

    def process(key, begin, end):
        audio, gain = source(*key)
        if not np.any(audio[max(0, begin - CONTEXT) : end + CONTEXT]):
            return None
        return processed_range(audio, begin, end, gain)

    tile = lru_cache(maxsize=16)(process)

    def read(key, begin, end):
        if uses[key] < 2:
            return process(key, begin, end)
        result = None
        for start in range(begin // tile_size * tile_size, end, tile_size):
            # The two edge tiles may be partial. Tiny edits should not process
            # a full second of unused material just to fill the cache.
            a, b = max(start, begin), min(start + tile_size, end)
            chunk = tile(key, a, b)
            if chunk is not None:
                if result is None:
                    result = np.zeros((end - begin, 2), dtype=np.float32)
                result[a - begin : b - begin] = chunk
        return result

    for block in range(0, length, BLOCK):
        stop = min(block + BLOCK, length)
        buses = np.zeros((len(BUSES), stop - block, 2), dtype=np.float32)
        for clip in clips:
            left, right = max(clip.start, block), min(clip.end, stop)
            if left >= right:
                continue
            begin = clip.offset + left - clip.start
            end = begin + right - left
            samples = None if clip.part == "vocals" else read(clip.source, begin, end)
            if samples is None and (clip.patch or clip.part):
                samples = np.zeros((end - begin, 2), dtype=np.float32)
            if samples is None:
                continue
            if clip.part:
                vocal = vocal_range(clip.source, begin, end)
                if clip.part == "vocals":
                    samples[:] = vocal
                else:
                    samples -= vocal
            if clip.patch:
                _punch(samples, read, left - clip.start, clip.patch)
            if clip.automation:
                points, levels = zip(*clip.automation)
                db = np.interp(np.arange(left, right) - clip.start, points, levels)
                samples *= np.power(10, db / 20)[:, None]
            if clip.fade:
                index = np.arange(left, right)
                envelope = np.minimum(np.minimum(index - clip.start, clip.end - 1 - index) / clip.fade, 1)
                samples *= envelope[:, None]
            buses[clip.bus, left - block : right - block] += samples * clip.balance
        yield buses


def _ducked(blocks, depth):
    """Lower music in response to the post-fader voice bus, including pauses within a cue."""
    hop = RATE // 100  # 10 ms stereo RMS
    attack, hold, release = 4, 12, 30
    # At each control point take the strongest surrounding voice activity, weighted
    # by a raised-cosine attack and release. The zero at +attack is implicit.
    weights = np.concatenate(
        (
            np.sin(np.arange(release) * np.pi / (2 * release)) ** 2,
            np.ones(hold),
            np.cos(np.arange(attack) * np.pi / (2 * attack)) ** 2,
        )
    ).astype(np.float32)
    history = np.zeros(hold + release, dtype=np.float32)
    tail = np.empty((len(BUSES), 0, 2), dtype=np.float32)
    for block in chain(blocks, (None,)):
        if block is None:
            # Supply silent lookahead at EOF but emit exactly the remaining samples.
            count = tail.shape[1]
            padding = attack * hop + (-count) % hop
            buses = np.pad(tail, ((0, 0), (0, padding), (0, 0)))
        else:
            buses = np.concatenate((tail, block), axis=1)
            count = (buses.shape[1] // hop - attack) * hop
            if count <= 0:
                tail = buses
                continue
            tail = buses[:, count:].copy()

        hops = buses.shape[1] // hop
        voice = buses[1, : hops * hop].reshape(hops, hop * 2)
        power = np.square(voice).mean(axis=1)
        db = 10 * np.log10(np.maximum(power, 1e-12))
        activity = np.concatenate((history, np.clip((db + 54) / 18, 0, 1)))
        windows = np.lib.stride_tricks.sliding_window_view(activity, len(weights))
        envelope = (windows * weights).max(axis=1)
        ready = hops - attack
        history = activity[ready : ready + len(history)].copy()
        output = buses[:, :count]
        if envelope.any():
            # Interpolate dB per sample, including the next block's first control point.
            ramp = np.interp(np.arange(count), np.arange(ready + 1) * hop, envelope)
            output[0] *= (10 ** (-depth / 20 * ramp))[:, None]
        yield output


def _peak(samples):
    return max(float(samples.max()), -float(samples.min()))


def _wav(destination):
    return soundfile.SoundFile(destination, "w", samplerate=RATE, channels=2, format="WAV", subtype="PCM_24")


def _encode(staging, destination, scale):
    staging.seek(0)
    with _wav(destination) as output:
        while chunk := staging.read(BLOCK * 8):
            samples = np.frombuffer(chunk, dtype=np.float32).reshape(-1, 2)
            output.write(samples * np.float32(scale) if scale < 1 else samples.clip(-1, 1))


def _bundle(staged, destination, scale):
    # libsndfile seeks to finalize the WAV header. Keep only one temporary WAV
    # open, releasing its float source before copying it into the archive.
    with ZipFile(destination, "w", compression=ZIP_STORED) as archive:
        for name, staging in staged.items():
            with TemporaryFile() as wav:
                _encode(staging, wav, scale)
                staging.close()
                wav.seek(0)
                with archive.open(name + ".wav", "w") as target:
                    copyfileobj(wav, target, length=1024 * 1024)


def render(root: Path, cues, destination: Path, mix=None, stem=""):
    """Write PCM24 WAV or aligned stems. Legacy exports (no mix) saturate at full scale."""
    protect = mix is not None and mix.get("protect", True)
    mix = mix or {}
    bundle = stem == "bundle"
    selected = BUSES.index(stem) if stem and not bundle else None
    master = np.float32(10 ** (mix.get("master", 0) / 20))
    clips = [_clip(root, cue, mix) for cue in cues]
    length = max(clip.end for clip in clips)
    blocks = _blocks(root, clips, length)
    active = sorted({clip.bus for clip in clips})
    effects = {}
    for index in active:
        settings = mix.get("effects", {}).get(BUSES[index], {})
        if any(settings.values()):
            effects[index] = BusEffects(settings)
    if mix.get("duck", 0) and 0 in active and 1 in active:
        blocks = _ducked(blocks, mix["duck"])

    peak = common_peak = 0.0
    clipped = 0
    # One DSP pass for every output. Share the memory budget across spools and
    # spill longer renders to the process's temporary volume, never the library.
    with ExitStack() as files:
        staged = {}
        if protect or bundle:
            names = ["mix", *(BUSES[i] for i in active)] if bundle else [stem or "mix"]
            for name in names:
                staged[name] = files.enter_context(SpooledTemporaryFile(max_size=8 * 1024 * 1024 // len(names)))
        else:
            output = files.enter_context(_wav(destination))
        for buses in blocks:
            for index, effect in effects.items():
                buses[index] = effect.process(buses[index])
            buses *= master
            full = buses.sum(axis=0)
            samples = full if selected is None else buses[selected]
            block_peak = _peak(samples)
            peak = max(peak, block_peak)
            if block_peak > 1:
                clipped += int(np.count_nonzero((np.abs(samples) > 1).any(axis=1)))
            if protect:
                # Include isolated buses so phase cancellation in the mix cannot
                # overload a stem. Every stem gets the exact same attenuation.
                common_peak = max(common_peak, _peak(full) if selected is not None else block_peak, _peak(buses))
            if bundle:
                staged["mix"].write(full)
                for i in active:
                    staged[BUSES[i]].write(buses[i])
            elif protect:
                staged[stem or "mix"].write(samples)
            else:
                output.write(samples.clip(-1, 1))

        ceiling = 10 ** (mix["ceiling"] / 20) if "ceiling" in mix else CEILING
        scale = min(1.0, ceiling / common_peak) if common_peak else 1.0
        if bundle:
            _bundle(staged, destination, scale)
        elif protect:
            _encode(staged[stem or "mix"], destination, scale)

    return {
        "peak_db": 20 * log10(min(1.0, peak * scale)) if peak else None,
        "reduction_db": -20 * log10(scale) if scale < 1 else 0.0,
        "clipped": clipped,
        "seconds": length / RATE,
    }
