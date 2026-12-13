"""One offline Whisper transcription. Read mono 16 kHz s16le from stdin only."""
import sys

import numpy as np
import torch
from transformers import WhisperForConditionalGeneration, WhisperProcessor


@torch.inference_mode()
def transcribe(directory, raw):
    torch.set_num_threads(2)
    processor = WhisperProcessor.from_pretrained(directory, local_files_only=True)
    model = WhisperForConditionalGeneration.from_pretrained(
        directory, local_files_only=True, use_safetensors=True, torch_dtype=torch.float32
    ).eval()
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    inputs = processor(audio, sampling_rate=16000, return_tensors="pt", return_attention_mask=True)
    options = {"task": "transcribe"} if model.generation_config.is_multilingual else {}
    ids = model.generate(
        input_features=inputs.input_features, attention_mask=inputs.attention_mask,
        max_new_tokens=224, do_sample=False, **options,
    )
    return processor.batch_decode(ids, skip_special_tokens=True)[0].strip()


if __name__ == "__main__":
    text = transcribe(sys.argv[1], sys.stdin.buffer.read(30 * 16000 * 2))
    sys.stdout.buffer.write(text.encode("utf-8"))
