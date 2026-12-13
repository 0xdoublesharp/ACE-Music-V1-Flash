"""Sampling rules of the portable Transformers baseline, checked without model weights."""

import importlib.util
import unittest

HAVE_TORCH = importlib.util.find_spec("torch") is not None


def have_transformers():
    """Transformers at the project's floor (pyproject: >=5.20); older caches lack Qwen3.5's state."""
    if importlib.util.find_spec("transformers") is None:
        return False
    from importlib.metadata import version

    major, minor = (int(part) for part in version("transformers").split(".")[:2])
    return (major, minor) >= (5, 20)


@unittest.skipUnless(HAVE_TORCH, "torch is not installed")
class TransformersSampling(unittest.TestCase):
    """The released top-k / top-p rule and the window repetition penalty."""

    def setUp(self):
        from acemusic.backend.pytorch import lm_transformers

        self.rules = lm_transformers

    def test_top_k_keeps_exactly_k_and_ties_go_to_the_lowest_ids(self):
        import torch

        probs = torch.tensor([0.2, 0.2, 0.2, 0.4])
        out = self.rules.truncate(probs, top_p=1.0, top_k=2)
        # The largest value first; of the three tied 0.2s the lowest id fills the place.
        self.assertEqual([value > 0 for value in out.tolist()], [True, False, False, True])
        self.assertAlmostEqual(float(out.sum()), 1.0, places=6)

    def test_top_p_includes_the_token_that_crosses(self):
        import torch

        probs = torch.tensor([0.5, 0.3, 0.15, 0.05])
        out = self.rules.truncate(probs, top_p=0.7, top_k=0)
        self.assertEqual([value > 0 for value in out.tolist()], [True, True, False, False])
        self.assertAlmostEqual(float(out[0]), 0.625, places=6)

    def test_window_penalty_counts_only_the_window(self):
        import torch

        logits = torch.tensor([1.0, -1.0, 0.5])
        # The window holds one 0 and one 1: the positive logit halves, the negative doubles.
        out = self.rules.penalize(logits, [0, 0, 1], penalty=2.0, window=2)
        self.assertEqual([round(float(value), 6) for value in out.tolist()], [0.5, -2.0, 0.5])

    def test_window_penalty_is_off_at_penalty_one(self):
        import torch

        logits = torch.tensor([1.0, -1.0])
        self.assertIs(self.rules.penalize(logits, [0, 1], penalty=1.0, window=100), logits)


@unittest.skipUnless(HAVE_TORCH, "torch is not installed")
class TransformersCacheKeyword(unittest.TestCase):
    """The decode cache reaches the model under the name the installed Transformers knows."""

    def setUp(self):
        from acemusic.backend.pytorch import lm_transformers

        self.rules = lm_transformers

    def test_the_name_follows_the_signature(self):
        def old(input_ids=None, past_key_values=None, **kwargs):
            pass

        def new(input_ids=None, cache=None, **kwargs):
            pass

        def neither(input_ids=None, **kwargs):
            pass

        self.assertEqual(self.rules.cache_keyword(old), "past_key_values")
        self.assertEqual(self.rules.cache_keyword(new), "cache")
        with self.assertRaises(TypeError):
            self.rules.cache_keyword(neither)

    @unittest.skipUnless(have_transformers(), "transformers 5.20 or later is not installed")
    def test_cached_decoding_matches_a_full_forward(self):
        """Issue #28: under the wrong name every token after the prompt lost its context."""
        import torch
        from transformers import DynamicCache, Qwen3_5ForCausalLM, Qwen3_5TextConfig

        torch.manual_seed(0)
        config = Qwen3_5TextConfig(
            vocab_size=64,
            hidden_size=32,
            intermediate_size=64,
            num_hidden_layers=2,
            layer_types=["linear_attention", "full_attention"],
            num_attention_heads=2,
            num_key_value_heads=1,
            head_dim=16,
            linear_num_key_heads=2,
            linear_num_value_heads=2,
            linear_key_head_dim=8,
            linear_value_head_dim=8,
        )
        model = Qwen3_5ForCausalLM(config).eval()
        ids = torch.randint(0, config.vocab_size, (1, 9))
        name = self.rules.cache_keyword(model.forward)
        with torch.inference_mode():
            full = model(input_ids=ids).logits[0, -4:]
            cache = DynamicCache(config=config)
            cached = {name: cache, "use_cache": True, "logits_to_keep": 1}
            steps = [model(input_ids=ids[:, :6], **cached).logits[0, -1]]
            steps += [model(input_ids=ids[:, index : index + 1], **cached).logits[0, -1] for index in range(6, 9)]
        torch.testing.assert_close(torch.stack(steps), full, rtol=1e-4, atol=1e-4)


if __name__ == "__main__":
    unittest.main()
