"""Offline local speech recognition for lens.video captions (D-79)."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

DEFAULT_MODEL = "openai/whisper-base"
KNOWN_MODELS = (
    ("openai/whisper-base", "Whisper Base (fast, default)"),
    ("openai/whisper-large-v3-turbo", "Whisper Large v3 Turbo (higher accuracy)"),
)
MODEL_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
# Up to 120 seconds of mono 16 kHz signed 16-bit PCM per single-pass request.
MAX_PCM_BYTES = 120 * 16000 * 2


def _hf_hub_dir() -> Path:
    hf_home = os.environ.get("HF_HOME")
    if hf_home:
        return Path(hf_home) / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def list_models() -> dict:
    """Discover locally cached Whisper models in HuggingFace cache without network access."""
    hub = _hf_hub_dir()
    cached: set[str] = set()
    if hub.is_dir():
        for entry in hub.iterdir():
            name = entry.name
            if not name.startswith("models--") or "whisper" not in name.lower():
                continue
            repo_id = name[len("models--"):].replace("--", "/", 1)
            if MODEL_RE.fullmatch(repo_id):
                cached.add(repo_id)
    models = []
    seen: set[str] = set()
    for repo_id, label in KNOWN_MODELS:
        seen.add(repo_id)
        models.append({"id": repo_id, "label": label, "cached": repo_id in cached})
    for repo_id in sorted(cached - seen):
        models.append({"id": repo_id, "label": repo_id, "cached": True})
    return {"default": DEFAULT_MODEL, "models": models}


def _resolve_interpreter() -> str | None:
    explicit = os.environ.get("LENS_VIDEO_SPEECH_PYTHON")
    if explicit:
        p = Path(explicit)
        if not p.is_absolute():
            raise ValueError("Expected an absolute interpreter path")
        return str(p)
    try:
        import torch  # noqa: F401
        import transformers  # noqa: F401
        return None
    except Exception:
        pass
    candidate = Path.home() / "Projects" / "tts" / ".venv" / "bin" / "python"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def _recognize_windows(samples, processor, model):
    import numpy as np
    import torch

    window_samples = 25 * 16000
    lines = []
    total_samples = len(samples)
    for start_sample in range(0, total_samples, window_samples):
        chunk = samples[start_sample:start_sample + window_samples]
        if len(chunk) < 320 or float(np.max(np.abs(chunk))) < 0.01:
            continue
        frame_offset = round(start_sample * 30 / 16000)
        chunk_frames = round(len(chunk) * 30 / 16000)
        inputs = processor(chunk, sampling_rate=16000, return_tensors="pt", return_attention_mask=True)
        with torch.no_grad():
            ids = model.generate(
                **inputs,
                task="transcribe",
                return_timestamps=True,
                max_new_tokens=220,
                temperature=(0.0, 0.2),
                condition_on_prev_tokens=False,
                no_speech_threshold=0.6,
                compression_ratio_threshold=2.4,
                logprob_threshold=-1.0,
            )
        decoded_raw = processor.batch_decode(ids, skip_special_tokens=True, output_offsets=True)
        if isinstance(decoded_raw, list):
            item = decoded_raw[0] if decoded_raw else {}
            offsets = item.get("offsets") if isinstance(item, dict) else None
            fallback_text = item.get("text", "") if isinstance(item, dict) else str(item or "")
        elif isinstance(decoded_raw, dict):
            raw_offsets = decoded_raw.get("offsets") or []
            if raw_offsets and isinstance(raw_offsets[0], list):
                offsets = raw_offsets[0]
            else:
                offsets = raw_offsets
            raw_text = decoded_raw.get("text")
            fallback_text = raw_text[0] if isinstance(raw_text, list) and raw_text else (raw_text or "")
        else:
            offsets = None
            fallback_text = ""
        offsets = offsets or ([{"text": fallback_text, "timestamp": (0, chunk_frames / 30)}] if str(fallback_text).strip() else [])
        for token in offsets:
            a, b = token["timestamp"]
            start = max(0, round((a or 0) * 30))
            end = min(chunk_frames, round((b or chunk_frames / 30) * 30))
            words = str(token.get("text", "")).split()
            chunks = []
            for word in words:
                if not chunks or len(chunks[-1]) + len(word) + 1 > 70:
                    chunks.append(word)
                else:
                    chunks[-1] += " " + word
            for i, line in enumerate(chunks):
                cleaned = line.strip()[:120]
                if len(cleaned) >= 16 and len(set(cleaned)) <= 4:
                    continue
                left = frame_offset + start + (end - start) * i // len(chunks)
                right = frame_offset + start + (end - start) * (i + 1) // len(chunks)
                if right > left and cleaned:
                    lines.append({"start": left, "end": right, "text": cleaned})
    return lines


def recognize(pcm: bytes, model_id: str = DEFAULT_MODEL) -> list[dict]:
    import numpy as np
    import torch
    from transformers import WhisperForConditionalGeneration, WhisperProcessor

    chosen = model_id or os.environ.get("LENS_VIDEO_SPEECH_MODEL", DEFAULT_MODEL)
    if not MODEL_RE.fullmatch(chosen):
        raise ValueError("Invalid speech model identifier")
    torch.set_num_threads(4)
    processor = WhisperProcessor.from_pretrained(chosen, local_files_only=True)
    model = WhisperForConditionalGeneration.from_pretrained(chosen, local_files_only=True).to(dtype=torch.float32)
    samples = np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768.0
    if len(samples) == 0 or float(np.max(np.abs(samples))) < 0.01:
        return []
    return _recognize_windows(samples, processor, model)


def transcribe(pcm: bytes, model_id: str = DEFAULT_MODEL) -> list[dict]:
    if not 2 <= len(pcm) <= MAX_PCM_BYTES or len(pcm) % 2:
        raise ValueError("Invalid PCM window")
    chosen = (model_id or DEFAULT_MODEL).strip()
    if not MODEL_RE.fullmatch(chosen):
        raise ValueError("Invalid speech model identifier")
    interpreter = _resolve_interpreter()
    if not interpreter:
        return recognize(pcm, chosen)
    env = {
        k: v for k, v in os.environ.items()
        if k in {"PATH", "HOME", "HF_HOME", "LENS_VIDEO_SPEECH_MODEL"}
    } | {
        "HF_HUB_OFFLINE": "1",
        "CUDA_VISIBLE_DEVICES": "",
        "LENS_VIDEO_SPEECH_MODEL": chosen,
    }
    result = subprocess.run(
        [interpreter, "-I", "-B", __file__, chosen],
        input=pcm,
        capture_output=True,
        timeout=180,
        check=True,
        env=env,
    )
    return json.loads(result.stdout)


if __name__ == "__main__":
    arg_model = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("LENS_VIDEO_SPEECH_MODEL", DEFAULT_MODEL)
    print(json.dumps(recognize(sys.stdin.buffer.read(MAX_PCM_BYTES), arg_model)))
