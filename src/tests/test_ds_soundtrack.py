"""Exercise DS renders and playback through the media executor without loading models."""

from collections import OrderedDict
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import weakref

import numpy as np
import soundfile

from acemusic import audio_output as audio, soundtrack
from acemusic.engine import Executor


def master(samples):
    """Independent whole-recording reference for the range-based player and mixer."""
    return audio.soft_clip(samples * np.float32(audio.track_gain(samples)))


class SoundtrackTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.executor = Executor(SimpleNamespace(out=Path(temp.name), fixed_window=False), lambda _: None)
        self.root = self.executor.root
        self.destination = self.root / "mix.wav"
        cache = patch.object(audio, "_recording_gains", OrderedDict())
        cache.start()
        self.addCleanup(cache.stop)

    def take(self, name, samples):
        path = self.root / name / "audio.f32"
        path.parent.mkdir()
        samples.astype("<f4").tofile(path)
        return dict(song=name, samples=len(samples), name=name, start=0, length=len(samples), fade=0, level=0)

    def mix(self, *cues):
        request = {"file": self.destination.name, "cues": cues}
        self.assertEqual(self.executor.handle("soundtrack", request), {"file": self.destination.name})
        with soundfile.SoundFile(self.destination) as wav:
            self.assertEqual((wav.format, wav.subtype, wav.channels, wav.samplerate), ("WAV", "PCM_24", 2, 48000))
            return wav.read(dtype="float32")

    def test_absolute_offsets_trim_overlap_and_fades_across_blocks(self):
        rng = np.random.default_rng(13)
        first, second = (rng.normal(size=(12000, 2)).astype("<f4") for _ in range(2))
        a = dict(self.take("a", first), start=1981, length=6100, fade=384, level=-6)
        b = dict(self.take("b", second), start=5731, length=4900, level=-12)
        # Neither the cue order nor a block boundary should restart a fade or reset a take.
        with patch.object(soundtrack, "BLOCK", 2048):
            actual = self.mix(b, a)
        expected = np.zeros((10631, 2), dtype="<f4")
        faded = master(first)[:6100]
        ramp = np.arange(384)[:, None] / 384
        faded[:384] *= ramp
        faded[-384:] *= ramp[::-1]
        expected[1981:8081] = faded * 10 ** (-6 / 20)
        expected[5731:] += master(second)[:4900] * 10 ** (-12 / 20)
        np.testing.assert_allclose(actual, expected, atol=2**-22, rtol=0)
        np.testing.assert_array_equal(actual[:1982], 0)

    def test_repeated_take_is_processed_in_blocks_and_saturates_without_wrap(self):
        samples = np.random.default_rng(14).normal(size=(9301, 2)).astype("<f4")
        cue = self.take("repeat", samples)
        with (
            patch.object(soundtrack, "BLOCK", 2048),
            patch.object(soundtrack, "processed_range", wraps=audio.processed_range) as process,
            patch.object(audio, "track_gain", wraps=audio.track_gain) as gain,
        ):
            actual = self.mix(*([cue] * 6))
            self.assertEqual(gain.call_count, 1)
            for call in process.call_args_list:
                source, start, stop, _ = call.args
                self.assertIsInstance(source, np.memmap)
                self.assertLessEqual(stop - start, 2048)
        expected = master(samples) * 6
        self.assertLess(expected.min(), -1)
        self.assertGreater(expected.max(), 1)
        np.testing.assert_allclose(actual, expected.clip(-1, 1), atol=2**-21, rtol=0)

    def test_rejects_changed_recording_and_short_take_before_writing(self):
        cue = self.take("take", np.zeros((6000, 2)))
        with self.assertRaisesRegex(ValueError, "shorter cue"):
            self.mix(dict(cue, length=6001))
        for extra in (4, 8):
            with self.subTest(extra=extra):
                (self.root / "take" / "audio.f32").write_bytes(bytes(6000 * 8 + extra))
                with self.assertRaisesRegex(ValueError, "recording changed"):
                    self.mix(cue)
        self.assertFalse(self.destination.exists())

    def test_live_pcm_bypasses_gain_and_finished_ranges_match_whole_track(self):
        samples = np.random.default_rng(15).normal(size=(23000, 2)).astype("<f4")
        cue = self.take("pcm", samples)

        def read(start, end, track):
            data = dict(id="pcm", file="fragment.f32", start=start, end=end, samples=len(samples), track=track)
            result = self.executor.handle("pcm", data)
            return np.fromfile(self.root / "pcm" / result["file"], dtype="<f4").reshape(-1, 2)

        with patch.object(audio, "track_gain", wraps=audio.track_gain) as gain:
            np.testing.assert_array_equal(read(10, 73, False), samples[10:73])
            gain.assert_not_called()
            cuts = (0, 5, 10002, 10003, 16731, 22999, 23000)
            chunks = [read(start, end, True) for start, end in zip(cuts, cuts[1:])]
            output = self.mix(cue)
            self.assertEqual(gain.call_count, 1)
        reference = master(samples)
        np.testing.assert_allclose(np.concatenate(chunks), reference, atol=1e-7, rtol=0)
        np.testing.assert_allclose(output, reference, atol=2**-22, rtol=0)

    def test_gain_invalidates_for_length_edit_and_same_size_replacement(self):
        samples = np.random.default_rng(16).normal(size=(48000, 2)).astype("<f4")
        self.take("changed", samples)
        path = self.root / "changed" / "audio.f32"
        gain = audio.recording_gain(path, audio.committed_pcm(path))
        short = audio.recording_gain(path, audio.committed_pcm(path)[:24000])
        self.assertAlmostEqual(short, audio.track_gain(samples[:24000]))
        mtime = path.stat().st_mtime_ns + 2_000_000_000
        (samples * 0.5).tofile(path)
        os.utime(path, ns=(mtime, mtime))
        self.assertAlmostEqual(audio.recording_gain(path, audio.committed_pcm(path)), gain * 2)
        replacement = path.with_suffix(".new")
        (samples * 0.25).tofile(replacement)
        os.utime(replacement, ns=(mtime, mtime))
        replacement.replace(path)
        self.assertAlmostEqual(audio.recording_gain(path, audio.committed_pcm(path)), gain * 4)

    def test_gain_cache_bounds_entries_and_does_not_pin_pcm(self):
        self.take("cache", np.zeros((129, 2)))
        path = self.root / "cache" / "audio.f32"
        recording = audio.committed_pcm(path)
        ref = weakref.ref(recording)
        for length in range(1, 130):
            audio.recording_gain(path, recording[:length])
        self.assertLessEqual(len(audio._recording_gains), 128)
        del recording
        self.assertIsNone(ref())
