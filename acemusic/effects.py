"""Stateful stereo processing for a single DS mix bus, shared by preview and export."""

from functools import lru_cache
from math import cos, exp, pi, sin

import numpy as np
from scipy.signal import lfilter, oaconvolve, sosfilt

from .audio_output import RATE


def _band(hz, gain):
    """A constant-Q peaking biquad with a broad one-octave shoulder."""
    a = 10 ** (gain / 40)
    angle = 2 * pi * hz / RATE
    alpha = sin(angle) / (2 * 0.8)
    b1 = -2 * cos(angle)
    return np.array([1 + alpha * a, b1, 1 - alpha * a, 1 + alpha / a, b1, 1 - alpha / a]) / (1 + alpha / a)


@lru_cache(maxsize=1)
def _room():
    # Fixed, decorrelated reflections. Keep the impulse identical across renders.
    rng = np.random.default_rng(491)
    time = np.arange(round(0.42 * RATE)) / RATE
    impulse = rng.normal(size=(len(time), 2)) * np.exp(-16 * time[:, None])
    impulse[time < 0.012] = 0
    impulse = lfilter([0.5, 0.5], [1], impulse, axis=0)
    impulse /= np.linalg.norm(impulse, axis=0)
    return impulse


class BusEffects:
    def __init__(self, settings):
        self.bands = [
            _band(hz, settings[band])
            for band, hz in (("low", 110), ("mid", 1500), ("high", 8500))
            if settings.get(band)
        ]
        self.eq_state = np.zeros((len(self.bands), 2, 2))
        self.compression = settings.get("compression", 0) / 100
        self.detector = np.zeros(1)
        self.smoothing = np.zeros(1)
        self.room = settings.get("room", 0) / 100
        self.tail = np.zeros((len(_room()) - 1, 2)) if self.room else None

    def process(self, samples):
        if self.bands:
            samples, self.eq_state = sosfilt(self.bands, samples, axis=0, zi=self.eq_state)
        if self.compression:
            # A single power detector and gain ramp preserve stereo balance.
            decay = exp(-1 / (RATE * 0.035))
            energy = np.square(samples).mean(axis=1)
            power, self.detector = lfilter([1 - decay], [1, -decay], energy, zi=self.detector)
            over = np.maximum(0, 10 * np.log10(np.maximum(power, 1e-12)) + 18)
            attack = exp(-1 / (RATE * 0.006))
            reduction, self.smoothing = lfilter([1 - attack], [1, -attack], over, zi=self.smoothing)
            samples *= np.power(10, -0.75 * self.compression * reduction / 20)[:, None]
        if self.room:
            wet = oaconvolve(samples.astype(np.float64, copy=False), _room(), axes=0)
            wet[: len(self.tail)] += self.tail
            self.tail = wet[len(samples) :].copy()
            samples += wet[: len(samples)] * self.room
        return samples
