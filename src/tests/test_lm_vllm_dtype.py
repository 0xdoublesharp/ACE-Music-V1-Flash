"""The dtype the vLLM runtime computes in, chosen from the GPU without loading vLLM (#32)."""

import os
import unittest
from unittest.mock import patch

from acemusic.backend.pytorch.lm import compute_dtype


class Platform:
    def __init__(self, capability, cuda=True):
        self.capability, self.cuda = capability, cuda

    def is_cuda(self):
        return self.cuda

    def get_device_capability(self):
        return self.capability


class ComputeDtype(unittest.TestCase):
    def setUp(self):
        patcher = patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("ACEMUSIC_VLLM_DTYPE", None)

    def test_ampere_and_later_keep_bfloat16(self):
        for capability in ((8, 0), (8, 9), (9, 0), (12, 0)):
            with self.subTest(capability=capability):
                self.assertEqual(compute_dtype(Platform(capability)), "bfloat16")

    def test_turing_and_volta_use_float16(self):
        # A T4 is 7.5 and a V100 7.0: vLLM refuses BF16 on both.
        for capability in ((7, 5), (7, 0), (6, 0)):
            with self.subTest(capability=capability):
                self.assertEqual(compute_dtype(Platform(capability)), "float16")

    def test_other_platforms_keep_bfloat16(self):
        # ROCm reports its own architecture numbers; MUSA reports neither CUDA nor ROCm.
        self.assertEqual(compute_dtype(Platform((9, 4), cuda=False)), "bfloat16")
        self.assertEqual(compute_dtype(Platform(None)), "bfloat16")

    def test_the_environment_overrides(self):
        os.environ["ACEMUSIC_VLLM_DTYPE"] = "float16"
        self.assertEqual(compute_dtype(Platform((9, 0))), "float16")
        os.environ["ACEMUSIC_VLLM_DTYPE"] = "bfloat16"
        self.assertEqual(compute_dtype(Platform((7, 5))), "bfloat16")


if __name__ == "__main__":
    unittest.main()
