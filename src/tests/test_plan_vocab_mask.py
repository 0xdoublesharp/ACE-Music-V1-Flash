"""The plan stage may not write music tokens on any backend, as on MLX and C++.

MLX blocks ids ``first..last`` (``<|00000|>``..``<|32767|>``) in the plan stage and C++ does
the same; the PyTorch backends (Transformers, nano-vLLM, vLLM) must mask the same range and
leave the plan's text and control tokens, among them ``</think>``, alone. Checked without
model weights.
"""

import importlib.util
import sys
import types
import unittest
from unittest import mock

HAVE_TORCH = importlib.util.find_spec("torch") is not None

# A small vocabulary laid out like the real one: text, then control tokens from the text
# limit (``<|endoftext|>``) up, then the music tokens, then a few rows past them.
VOCAB, LIMIT, THINK, FIRST, LAST = 64, 20, 22, 30, 57
STOPS = [24, 25]


def stage_lm(cls, device="cpu"):
    """An instance of a PyTorch LM class with the vocabulary fields its masks read."""
    lm = object.__new__(cls)
    lm.config = types.SimpleNamespace(vocab_size=VOCAB)
    lm.text_limit, lm.first, lm.last, lm.stops = LIMIT, FIRST, LAST, STOPS
    lm.masks, lm.ids = {}, {}
    lm.device = device
    lm.runner = types.SimpleNamespace(device=device)
    return lm


@unittest.skipUnless(HAVE_TORCH, "torch is not installed")
class PyTorchMasks(unittest.TestCase):
    def classes(self):
        """The Transformers worker, and the nano-vLLM worker where triton imports."""
        from acemusic.backend.pytorch.lm_transformers import AceMusicFlashTransformersLM

        classes = [AceMusicFlashTransformersLM]
        try:
            from acemusic.backend.pytorch.lm_nanovllm import AceMusicFlashNanoVLLMLM
        except ImportError:
            return classes
        return classes + [AceMusicFlashNanoVLLMLM]

    def test_the_plan_blocks_exactly_the_music_tokens(self):
        for cls in self.classes():
            with self.subTest(cls.__name__):
                forbidden = stage_lm(cls).mask("plan")
                self.assertEqual(forbidden.nonzero().flatten().tolist(), list(range(FIRST, LAST + 1)))

    def test_the_score_stays_text_only(self):
        for cls in self.classes():
            with self.subTest(cls.__name__):
                forbidden = stage_lm(cls).mask("abc")
                self.assertEqual(forbidden.nonzero().flatten().tolist(), list(range(LIMIT, VOCAB)))

    def test_a_plan_that_prefers_music_writes_text_or_think(self):
        import torch

        from acemusic.backend.pytorch.lm_transformers import AceMusicFlashTransformersLM

        lm = stage_lm(AceMusicFlashTransformersLM)
        recipe = {"temperature": 1.0, "top_k": 0, "top_p": 1.0, "penalty": 1.0, "window": 0}
        logits = torch.zeros(VOCAB)
        logits[FIRST : LAST + 1] = 50.0
        logits[THINK] = 1.0
        generator = torch.Generator().manual_seed(0)
        for _ in range(200):
            token = lm.pick(logits.clone(), "plan", recipe, [], generator)
            self.assertFalse(FIRST <= token <= LAST, token)


class VLLMVocabLimit(unittest.TestCase):
    """The V2 logits processor, with a stand-in for vLLM's base class."""

    def setUp(self):
        interface = types.ModuleType("interface")
        interface.LogitsProcessor = object
        names = [
            "vllm",
            "vllm.v1",
            "vllm.v1.worker",
            "vllm.v1.worker.gpu",
            "vllm.v1.worker.gpu.sample",
            "vllm.v1.worker.gpu.sample.logits_processor",
        ]
        modules = {name: types.ModuleType(name) for name in names}
        modules["vllm.v1.worker.gpu.sample.logits_processor.interface"] = interface
        patcher = mock.patch.dict(sys.modules, modules)
        patcher.start()
        self.addCleanup(patcher.stop)
        sys.modules.pop("acemusic.backend.pytorch.lm_vocab_limit", None)
        self.addCleanup(sys.modules.pop, "acemusic.backend.pytorch.lm_vocab_limit", None)
        from acemusic.backend.pytorch import lm_vocab_limit

        self.module = lm_vocab_limit

    @staticmethod
    def params(**extra):
        return types.SimpleNamespace(extra_args=extra or None)

    def test_requests_name_the_range_they_mask(self):
        block = self.module.requested_block
        self.assertEqual(block(self.params(ace_vocab_block=[FIRST, LAST])), (FIRST, LAST))
        self.assertEqual(block(self.params(ace_vocab_limit=LIMIT)), (LIMIT, self.module.END))
        self.assertEqual(block(self.params()), (0, -1))

    def test_a_bad_block_is_refused(self):
        for value in ([5], [9, 3], [-1, 3]):
            with self.subTest(value):
                with self.assertRaises(ValueError):
                    self.module.TextVocabLimit.validate_params(self.params(ace_vocab_block=value))

    @unittest.skipUnless(HAVE_TORCH, "torch is not installed")
    def test_each_request_masks_its_own_range(self):
        import numpy as np
        import torch

        states = types.SimpleNamespace(device="cpu", max_num_reqs=4)
        processor = self.module.TextVocabLimit(None, states)
        self.assertTrue(processor.add_request(0, self.params(ace_vocab_block=[FIRST, LAST])))
        self.assertTrue(processor.add_request(1, self.params(ace_vocab_limit=LIMIT)))
        self.assertFalse(processor.add_request(2, self.params(ace_penalty=1.2)))
        processor.apply_staged_writes()
        # Request 0 has two rows, as under speculative decoding.
        ctx = types.SimpleNamespace(idx_mapping_np=np.array([0, 1, 2]), expanded_idx_mapping=torch.tensor([0, 0, 1, 2]))
        logits = processor.apply(torch.zeros(4, VOCAB), ctx)
        masked = [row.isinf().nonzero().flatten().tolist() for row in logits]
        self.assertEqual(masked[0], list(range(FIRST, LAST + 1)))
        self.assertEqual(masked[1], list(range(FIRST, LAST + 1)))
        self.assertEqual(masked[2], list(range(LIMIT, VOCAB)))
        self.assertEqual(masked[3], [])

    @unittest.skipUnless(HAVE_TORCH, "torch is not installed")
    def test_requests_without_a_range_are_left_alone(self):
        import numpy as np
        import torch

        processor = self.module.TextVocabLimit(None, types.SimpleNamespace(device="cpu", max_num_reqs=2))
        processor.add_request(0, self.params())
        processor.apply_staged_writes()
        ctx = types.SimpleNamespace(idx_mapping_np=np.array([0]), expanded_idx_mapping=torch.tensor([0]))
        logits = torch.zeros(1, VOCAB)
        self.assertIs(processor.apply(logits, ctx), logits)
        self.assertFalse(logits.isinf().any())


class VLLMSamplingParams(unittest.TestCase):
    """The vLLM worker asks for the music block in the plan stage only."""

    def worker(self):
        try:
            from acemusic.backend.pytorch.lm import AceMusicFlashLoopLM
        except ImportError as error:
            self.skipTest(f"the vLLM worker does not import here: {error}")
        lm = object.__new__(AceMusicFlashLoopLM)
        recipe = {"temperature": 1.0, "top_k": 30, "top_p": 0.9, "penalty": 1.0, "window": 0}
        lm.sampling = {"plan": recipe, "abc": recipe, "music": recipe}
        lm.first, lm.last, lm.text_limit = FIRST, LAST, LIMIT
        lm.split_vocab = False
        lm.tokenizer = mock.Mock()
        lm.Sampling = dict
        return lm

    def test_only_the_plan_blocks_music(self):
        lm = self.worker()
        with (
            mock.patch("acemusic.lm.contract.cot_stop_token_ids", return_value={THINK}),
            mock.patch("acemusic.lm.contract.stop_token_ids", return_value=set(STOPS)),
        ):
            plan = lm.sampling_params("plan", 1, 10)
            score = lm.sampling_params("abc", 1, 10)
            music = lm.sampling_params("music", 1, 10)
        self.assertEqual(plan["extra_args"]["ace_vocab_block"], [FIRST, LAST])
        self.assertEqual(score["extra_args"], {"ace_vocab_limit": LIMIT})
        self.assertNotIn("extra_args", music)


if __name__ == "__main__":
    unittest.main()
