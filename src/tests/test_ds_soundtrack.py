"""Exercise DS renders and playback through the media executor without loading models."""

from collections import OrderedDict
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import weakref
from zipfile import ZIP_STORED, ZipFile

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

    def export(self, cues, mix, stem=""):
        request = {"file": self.destination.name, "cues": cues, "mix": mix, "stem": stem}
        report = self.executor.handle("soundtrack", request)
        json.dumps(report, allow_nan=False)
        self.assertEqual(report.pop("file"), self.destination.name)
        data, rate = soundfile.read(self.destination, dtype="float32")
        self.assertEqual(report["seconds"], len(data) / rate)
        return data, report

    def test_trim_pan_bus_and_master_levels_are_applied_before_export(self):
        samples = np.random.default_rng(17).normal(size=(16000, 2)).astype("<f4")
        cue = dict(self.take("trim", samples), offset=2761, length=9001, start=191, track="sfx", level=-3)
        reference = master(samples)[2761:11762]
        settings = {"master": -6, "music": -24, "sfx": -3}
        for pan, balance in ((0.5, [0.5, 1]), (-1, [1, 0])):
            with self.subTest(pan=pan), patch.object(soundtrack, "BLOCK", 2909):
                data, report = self.export([dict(cue, pan=pan)], settings)
                np.testing.assert_array_equal(data[:191], 0)
                np.testing.assert_allclose(data[191:], reference * balance * 10 ** (-12 / 20), atol=2**-22, rtol=0)
                self.assertEqual(report["reduction_db"], 0)
                self.assertEqual(report["clipped"], 0)
        with self.assertRaisesRegex(ValueError, "shorter cue"):
            self.export([dict(cue, offset=7000)], settings)

    def test_music_follows_speech_through_pauses_and_across_arbitrary_blocks(self):
        time = np.arange(60137) / audio.RATE
        wave = np.sin(2 * np.pi * 600 * time).astype("<f4")
        music = np.column_stack((wave, -wave))
        speaking = ((time >= 0.2) & (time < 0.35)) | (time >= 1)
        voice = music * speaking[:, None]
        cues = [self.take("music", music), dict(self.take("voice", voice), track="voice")]
        reference = master(music)
        ducked, _ = self.export(cues, {"duck": 12}, "music")
        # This block size is smaller than the attack and divides neither the
        # detector frame size nor the length. No seam or lost tail is permitted.
        with patch.object(soundtrack, "BLOCK", 1673):
            fragmented, _ = self.export(cues, {"duck": 12}, "music")
        np.testing.assert_allclose(fragmented, ducked, atol=2**-22, rtol=0)

        def db_at(seconds):
            middle = round(seconds * audio.RATE)
            window = slice(middle - 48, middle + 48)
            return 20 * np.log10(np.linalg.norm(ducked[window]) / np.linalg.norm(reference[window]))

        self.assertAlmostEqual(db_at(0.1), 0, places=3)
        self.assertTrue(-11 < db_at(0.18) < -1)
        self.assertAlmostEqual(db_at(0.25), -12, places=3)
        self.assertAlmostEqual(db_at(0.43), -12, places=3)
        self.assertTrue(-11 < db_at(0.61) < -1)
        self.assertAlmostEqual(db_at(0.90), 0, places=3)
        self.assertAlmostEqual(db_at(1.18), -12, places=3)
        quiet, _ = self.export(cues, {"duck": 12, "voice": -60}, "music")
        np.testing.assert_allclose(quiet, reference, atol=2**-22, rtol=0)
        narration, _ = self.export(cues, {"duck": 12}, "voice")
        np.testing.assert_allclose(narration, master(voice), atol=2**-22, rtol=0)

    def test_global_peak_protection_uses_one_gain_and_one_source_pass(self):
        samples = np.random.default_rng(18).normal(size=(21003, 2)).astype("<f4")
        cue = self.take("loud", samples)
        raw = master(samples) * 4
        peak = np.abs(raw).max()
        clipped = int(np.count_nonzero(np.any(np.abs(raw) > 1, axis=1)))
        self.assertGreater(clipped, 0)
        # Force the temporary file path without allocating a long song.
        spool = tempfile.SpooledTemporaryFile(max_size=64)
        with (
            patch.object(soundtrack, "BLOCK", 3001),
            patch.object(soundtrack, "SpooledTemporaryFile", return_value=spool),
            patch.object(audio, "track_gain", wraps=audio.track_gain) as gain,
        ):
            protected, report = self.export([cue] * 4, {})
            self.assertTrue(spool.closed)
            gain.assert_called_once()
        self.assertEqual(report["clipped"], clipped)
        self.assertAlmostEqual(report["reduction_db"], 20 * np.log10(peak) + 1, places=5)
        self.assertAlmostEqual(report["peak_db"], -1, places=5)
        np.testing.assert_allclose(protected, raw * (10 ** (-1 / 20) / peak), atol=2**-22, rtol=0)
        unprotected, report = self.export([cue] * 4, {"protect": False})
        self.assertEqual((report["peak_db"], report["reduction_db"], report["clipped"]), (0, 0, clipped))
        np.testing.assert_allclose(unprotected, raw.clip(-1, 1), atol=2**-22, rtol=0)

    def test_stems_recombine_with_shared_protection_even_when_buses_cancel(self):
        samples = np.random.default_rng(19).normal(size=(12001, 2)).astype("<f4")
        music = self.take("bed", samples)
        voice = dict(self.take("opposite", -samples), track="voice")
        effects = dict(self.take("ending", samples[:4000]), track="sfx", start=14777, level=-12)
        cues = [music, voice] * 4 + [effects]
        full, report = self.export(cues, {})
        self.assertGreater(report["reduction_db"], 0)
        self.assertEqual(report["clipped"], 0)
        np.testing.assert_array_equal(full[:14777], 0)
        combined = np.zeros_like(full)
        for bus in ("music", "voice", "sfx"):
            stem, stats = self.export(cues, {}, bus)
            self.assertEqual(stats["reduction_db"], report["reduction_db"])
            self.assertEqual(stem.shape, full.shape)
            self.assertLessEqual(np.abs(stem).max(), 10 ** (-1 / 20) + 2**-22)
            combined += stem
        np.testing.assert_allclose(combined, full, atol=2**-21, rtol=0)
        silent, stats = self.export([music, voice], {})
        np.testing.assert_array_equal(silent, 0)
        self.assertIsNone(stats["peak_db"])

    def test_bundle_exports_all_buses_with_one_mix_pass(self):
        rng = np.random.default_rng(20)
        bed = rng.normal(size=(30001, 2)).astype("<f4")
        speech = rng.normal(size=(14113, 2)).astype("<f4")
        cues = [
            self.take("bed", bed),
            dict(self.take("narrator", speech), track="voice", start=7303, pan=-0.25),
            dict(self.take("ending", bed[:4800]), track="sfx", start=28512, fade=500),
        ]
        settings = {"duck": 8, "master": 12, "music": 6, "sfx": -2}
        request = dict(file="stems.zip", cues=cues, mix=settings, stem="bundle")
        with (
            patch.object(audio, "track_gain", wraps=audio.track_gain) as gain,
            patch.object(soundtrack, "processed_range", wraps=audio.processed_range) as process,
        ):
            report = self.executor.handle("soundtrack", request)
            self.assertEqual(gain.call_count, len(cues))
            self.assertEqual(process.call_count, len(cues))
        self.assertGreater(report["reduction_db"], 0)
        with ZipFile(self.root / report.pop("file")) as archive:
            self.assertEqual(archive.namelist(), ["mix.wav", "music.wav", "voice.wav", "sfx.wav"])
            self.assertTrue(all(item.compress_type == ZIP_STORED for item in archive.infolist()))
            tracks = {}
            for name in archive.namelist():
                with soundfile.SoundFile(BytesIO(archive.read(name))) as wav:
                    self.assertEqual((wav.format, wav.subtype, wav.samplerate), ("WAV", "PCM_24", 48000))
                    self.assertEqual((wav.frames, wav.channels), (33312, 2))
                    tracks[name] = wav.read(dtype="float32")
        mix, standalone = self.export(cues, settings)
        self.assertEqual(standalone, report)
        np.testing.assert_array_equal(mix, tracks.pop("mix.wav"))
        np.testing.assert_array_equal(tracks["sfx.wav"][:28512], 0)
        np.testing.assert_array_equal(tracks["voice.wav"][21416:], 0)
        np.testing.assert_allclose(sum(tracks.values()), mix, atol=2**-21, rtol=0)

    def test_bundle_without_protection_omits_unused_buses(self):
        cue = self.take("quiet", np.zeros((4849, 2)))
        soundtrack.render(self.root, [cue], self.root / "quiet.zip", {"protect": False}, "bundle")
        with ZipFile(self.root / "quiet.zip") as archive:
            self.assertEqual(archive.namelist(), ["mix.wav", "music.wav"])
            self.assertEqual(archive.read("mix.wav"), archive.read("music.wav"))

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
            self.assertEqual(sum(c.args[2] - c.args[1] for c in process.call_args_list), len(samples))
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

    def test_reused_short_edits_never_process_the_intervening_audio(self):
        cue = self.take("short", np.random.default_rng(32).normal(size=(96000, 2)))
        cuts = [dict(cue, offset=i, length=4000, start=6000 * j) for j, i in enumerate([170, 54001, 170])]
        with patch.object(soundtrack, "processed_range", wraps=audio.processed_range) as process:
            audio_out = self.mix(*cuts)
        self.assertEqual(sum(c.args[2] - c.args[1] for c in process.call_args_list), 8000)
        np.testing.assert_array_equal(audio_out[:4000], audio_out[12000:16000])

    def test_reused_silent_ranges_and_patch_of_silence(self):
        cue = self.take("silence", np.zeros((13000, 2)))
        music = self.take("new", np.random.default_rng(37).normal(size=(9800, 2)))
        with patch.object(soundtrack, "processed_range", wraps=audio.processed_range) as process:
            silent = self.mix(cue, cue)
            process.assert_not_called()
        np.testing.assert_array_equal(silent, 0)
        edited = self.mix(dict(cue, patch=dict(music, start=2000, end=11000)))
        self.assertGreater(np.abs(edited[4000:9000]).max(), 0.1)
        np.testing.assert_array_equal(edited[11000:], 0)

    def test_a_punch_changes_only_the_selected_samples_even_across_blocks(self):
        rng = np.random.default_rng(33)
        audio_a, audio_b = (rng.normal(size=(26000, 2)).astype("<f4") for _ in range(2))
        cue = dict(self.take("before", audio_a), start=81, offset=312, length=22400)
        patch_cue = dict(self.take("after", audio_b), start=3500, end=17400)
        before = self.mix(cue)
        with patch.object(soundtrack, "BLOCK", 2093):
            result = self.mix(dict(cue, patch=patch_cue))
        np.testing.assert_array_equal(result[:3582], before[:3582])
        np.testing.assert_array_equal(result[17480:], before[17480:])
        np.testing.assert_allclose(result[4781:16281], master(audio_b)[1200:12700], atol=2**-22, rtol=0)

    def test_separated_cues_sum_to_original_and_produce_different_stems(self):
        rng = np.random.default_rng(34)
        data = rng.normal(size=(16001, 2)).astype("<f4")
        cue = self.take("parts", data)
        (data * 0.25).tofile(self.root / "parts/ds-vocals.f32")
        cues = [dict(cue, part="instrumental"), dict(cue, track="voice", part="vocals")]
        with patch.object(soundtrack, "BLOCK", 1734):
            result = self.mix(*cues)
            self.assertFalse(np.array_equal(self.mix(cues[0]), self.mix(cues[1])))
        np.testing.assert_allclose(result, self.mix(cue), atol=2**-22, rtol=0)
        (self.root / "parts/ds-vocals.f32").write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "Separate vocals"):
            self.mix(cues[1])

    def test_individual_effects_are_independent_and_handle_short_final_blocks(self):
        data = np.random.default_rng(39).normal(size=(6401, 2))
        cue = self.take("fx", data)
        reference, _ = self.export([cue], {})
        for name, value in (("low", 2), ("compression", 60), ("room", 10)):
            with self.subTest(name=name), patch.object(soundtrack, "BLOCK", 3200):
                actual, _ = self.export([cue], {"effects": {"music": {name: value}}})
                self.assertTrue(np.isfinite(actual).all())
                self.assertFalse(np.array_equal(actual, reference))

    def test_automation_is_relative_to_the_trimmed_clip_not_the_render_block(self):
        cue = dict(
            self.take("automation", np.random.default_rng(36).normal(size=(12458, 2))),
            offset=501,
            length=11100,
            start=756,
        )
        normal = self.mix(cue)
        with patch.object(soundtrack, "BLOCK", 1025):
            result = self.mix(dict(cue, automation=[[0, -12], [5400, 0], [8500, -6]]))
        curve = np.interp(np.arange(11100), [0, 5400, 8500], [-12, 0, -6])
        np.testing.assert_allclose(result[756:], normal[756:] * (10 ** (curve[:, None] / 20)), atol=2**-22)

    def test_effects_keep_filter_state_and_stems_at_arbitrary_boundaries(self):
        cue = self.take("rack", np.random.default_rng(35).normal(size=(50101, 2)))
        other = dict(cue, track="sfx", level=-12)
        mix = dict(master=9, ceiling=-4, effects={"music": dict(low=3, mid=-4, high=2, compression=75, room=23)})
        dry = self.mix(cue)
        bypass = self.mix(dict(cue, automation=[[0, 0]]))
        np.testing.assert_array_equal(dry, bypass)
        reference, info = self.export([cue, other], mix)
        self.assertAlmostEqual(info["peak_db"], -4, places=4)
        with patch.object(soundtrack, "BLOCK", 3007):
            actual, _ = self.export([cue, other], mix)
            music, _ = self.export([cue, other], mix, "music")
            effects, _ = self.export([cue, other], mix, "sfx")
        np.testing.assert_allclose(actual, reference, atol=2**-22, rtol=0)
        np.testing.assert_allclose(actual, music + effects, atol=2**-22, rtol=0)
        self.assertFalse(np.array_equal(music, dry))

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
