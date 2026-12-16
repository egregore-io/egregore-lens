"""Persistent local ONNX BGE-small embedding worker (stdin/stdout NDJSON).

Invoked as a subprocess by LocalOnnxBgeSmallProvider when the host Lens Python
venv does not ship onnxruntime directly (for example, Python 3.14) while a
local system Python provides onnxruntime + tokenizers + numpy.
"""

from __future__ import annotations

import json
import os
import sys

# Cap BLAS/OpenMP/tokenizer threads BEFORE importing numpy/onnxruntime/tokenizers
# so background log embedding cannot saturate host CPU cores or hoard arena RAM.
for _thread_env, _thread_val in (
    ("OMP_NUM_THREADS", "1"),
    ("OPENBLAS_NUM_THREADS", "1"),
    ("MKL_NUM_THREADS", "1"),
    ("VECLIB_MAXIMUM_THREADS", "1"),
    ("NUMEXPR_NUM_THREADS", "1"),
    ("TOKENIZERS_PARALLELISM", "false"),
):
    os.environ.setdefault(_thread_env, _thread_val)

_DEFAULT_ONNX_THREADS = 1
_MAX_ONNX_THREADS = 2
_DEFAULT_MAX_LENGTH = 256


def _resolved_onnx_threads() -> int:
    raw = os.getenv("LENS_LOG_EMBEDDING_THREADS", "").strip()
    if not raw:
        return _DEFAULT_ONNX_THREADS
    try:
        parsed = int(raw)
    except ValueError:
        return _DEFAULT_ONNX_THREADS
    return max(1, min(_MAX_ONNX_THREADS, parsed))


def _resolved_max_length() -> int:
    raw = os.getenv("LENS_LOG_EMBEDDING_MAX_TOKENS", "").strip()
    if not raw:
        return _DEFAULT_MAX_LENGTH
    try:
        parsed = int(raw)
    except ValueError:
        return _DEFAULT_MAX_LENGTH
    return max(64, min(512, parsed))


def _load_engine(snapshot_dir: str):
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    tok_path = os.path.join(snapshot_dir, "tokenizer.json")
    model_path = os.path.join(snapshot_dir, "model_optimized.onnx")

    tokenizer = Tokenizer.from_file(tok_path)
    tokenizer.enable_truncation(max_length=_resolved_max_length())
    tokenizer.enable_padding(pad_id=0, pad_token="[PAD]")

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = _resolved_onnx_threads()
    opts.inter_op_num_threads = 1
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    session = ort.InferenceSession(
        model_path,
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )
    input_names = {inp.name for inp in session.get_inputs()}

    def embed_batch(texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        encoded = tokenizer.encode_batch(texts)
        input_ids = np.array([item.ids for item in encoded], dtype=np.int64)
        attention_mask = np.array([item.attention_mask for item in encoded], dtype=np.int64)
        feed = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if "token_type_ids" in input_names:
            feed["token_type_ids"] = np.array(
                [item.type_ids for item in encoded], dtype=np.int64
            )
        outputs = session.run(None, feed)[0]
        cls_vectors = outputs[:, 0, :].astype(np.float32)
        norms = np.linalg.norm(cls_vectors, axis=1, keepdims=True)
        normalized = cls_vectors / np.clip(norms, 1e-12, None)
        return normalized.tolist()

    return embed_batch


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("usage: onnx_embed_worker.py <snapshot_dir>\n")
        return 2
    if hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass
    snapshot_dir = sys.argv[1]
    try:
        embed_batch = _load_engine(snapshot_dir)
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()
        return 1

    sys.stdout.write(json.dumps({"ok": True, "ready": True}) + "\n")
    sys.stdout.flush()

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            texts = req.get("texts")
            if not isinstance(texts, list):
                raise ValueError("texts must be a list of strings")
            vectors = embed_batch([str(item) for item in texts])
            resp = {"ok": True, "embeddings": vectors}
        except Exception as exc:
            resp = {"ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
