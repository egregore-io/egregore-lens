"""Local-only MiniLM retrieval over a caller-admitted, revision-pinned corpus."""
from __future__ import annotations

from array import array
from collections import OrderedDict
from functools import lru_cache
import hashlib
import json
import math
import operator
import os
from pathlib import Path
import re
import stat
from threading import Lock
from typing import Literal, Mapping

Mode = Literal["bm25", "bm25_fallback", "hybrid"]
MAX_CANDIDATES = 512
_MAX_VECTORS = 2048
_LOCK = Lock()
_REFERENCE = re.compile(r"(?<![\w-])(?:T|D|TH|FC)-[0-9]+(?![\w-])", re.IGNORECASE)

# Exactly one reviewed snapshot, with dimensions and vocabulary fixed by
# digest. No hub loader, remote config, Python model plugin or pickle.
_FILES = (
    ("tokenizer.json", 466247, "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037"),
    ("model.safetensors", 90868376, "53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db"),
)


def semantic_enabled() -> bool:
    """Only the operator's process environment can opt in."""
    return os.path.isabs(os.environ.get("LENS_PASSAGE_MODEL_DIR", ""))


def _pinned(path: Path, size: int, digest: str) -> bytes:
    with path.open("rb") as stream:
        raw = stream.read(size + 1)
    if len(raw) != size or hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Local passage model revision mismatch.")
    return raw


class _MiniLM:
    """One fixed, unpadded sentence encoder. All weights are read-only views."""

    def __init__(self, root: Path):
        import numpy as np
        from tokenizers import Tokenizer

        self.np = np
        tokens, weights = (_pinned(root / name, size, digest) for name, size, digest in _FILES)
        self.tokenizer = Tokenizer.from_str(tokens.decode("utf-8"))
        self.tokenizer.no_padding()
        self.tokenizer.enable_truncation(max_length=256)
        # Only interpret the two verified files above. For this safetensors
        # revision every learned tensor is little-endian F32.
        offset = 8 + int.from_bytes(weights[:8], "little")
        tensors = json.loads(weights[8:offset])
        data = memoryview(weights)[offset:]
        self.params = {}
        for name, item in tensors.items():
            if item.get("dtype") == "F32":
                lo, hi = item["data_offsets"]
                self.params[name] = np.frombuffer(data[lo:hi], dtype="<f4").reshape(item["shape"])

    def encode(self, text: str) -> array:
        np, weights = self.np, self.params
        ids = self.tokenizer.encode(text[:4096]).ids

        def norm(x, name):
            diff = x - x.mean(axis=-1, keepdims=True)
            scale = np.sqrt((diff * diff).mean(axis=-1, keepdims=True) + 1e-12)
            return (diff / scale) * weights[name + ".weight"] + weights[name + ".bias"]

        def dense(x, name):
            return x @ weights[name + ".weight"].T + weights[name + ".bias"]

        def heads(x, name):
            return dense(x, name).reshape(len(ids), 12, 32).transpose(1, 0, 2)

        x = (weights["embeddings.word_embeddings.weight"][ids]
             + weights["embeddings.position_embeddings.weight"][:len(ids)]
             + weights["embeddings.token_type_embeddings.weight"][0])
        x = norm(x, "embeddings.LayerNorm")
        for layer in range(6):
            root = f"encoder.layer.{layer}."
            q, k, v = (heads(x, root + "attention.self." + name) for name in ("query", "key", "value"))
            logits = (q @ k.transpose(0, 2, 1)) / math.sqrt(32)
            attention = np.exp(logits - logits.max(axis=-1, keepdims=True))
            attention /= attention.sum(axis=-1, keepdims=True)
            context = (attention @ v).transpose(1, 0, 2).reshape(len(ids), 384)
            x = norm(x + dense(context, root + "attention.output.dense"), root + "attention.output.LayerNorm")
            y = dense(x, root + "intermediate.dense")
            y = 0.5 * y * (1 + np.tanh(math.sqrt(2 / math.pi) * (y + 0.044715 * y * y * y)))
            x = norm(x + dense(y, root + "output.dense"), root + "output.LayerNorm")
        mean = x.mean(axis=0)
        return array("f", mean / np.linalg.norm(mean))


class _Vectors:
    """Cache data only. IDs and authorization always come from this request."""

    def __init__(self, encoder):
        self.encoder = encoder
        self.cache: OrderedDict[tuple[bytes, bytes], array] = OrderedDict()

    def _encode(self, text: str) -> array:
        vector = self.encoder.encode(text)
        if not vector or not math.isclose(sum(v * v for v in vector), 1.0, abs_tol=1e-4):
            raise ValueError("Invalid embedding.")
        return vector

    def similarities(self, scope: str, query: str, candidates: Mapping[str, str]) -> dict[str, float]:
        keyspace = hashlib.sha256(scope.encode()).digest()
        needle = self._encode(query)
        scores = {}
        for block_id, text in candidates.items():
            key = keyspace, hashlib.sha256(text.encode()).digest()
            vector = self.cache.get(key)
            if vector is None:
                vector = self._encode(text)
                if len(vector) != len(needle):
                    raise ValueError("Embedding dimensions changed.")
                self.cache[key] = vector
                if len(self.cache) > _MAX_VECTORS:
                    self.cache.popitem(last=False)
            else:
                self.cache.move_to_end(key)
            scores[block_id] = sum(map(operator.mul, needle, vector))
        return scores


@lru_cache(maxsize=1)
def _load(root: Path, stamp: tuple) -> _Vectors:
    return _Vectors(_MiniLM(root))


def _provider() -> _Vectors:
    root = Path(os.environ["LENS_PASSAGE_MODEL_DIR"])
    stamp = []
    for name, size, _ in _FILES:
        info = (root / name).stat()
        if not stat.S_ISREG(info.st_mode) or info.st_size != size:
            raise ValueError("Local model unavailable.")
        stamp.append((info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns))
    return _load(root, tuple(stamp))


def rank_passages(
    query: str, lexical: list[str], candidates: Mapping[str, str], *, scope: str, enabled: bool = True,
) -> tuple[list[str], Mode]:
    """Fuse scoped ranks without ever resolving a path or a reference."""
    if not enabled or _REFERENCE.search(query):
        return lexical, "bm25"
    if not scope or not semantic_enabled() or len(candidates) > MAX_CANDIDATES:
        return lexical, "bm25_fallback"
    if not candidates:
        return lexical, "bm25"
    try:
        # Serialize initialization and limit peak CPU/weight memory on
        # simultaneous desktop and phone requests.
        with _LOCK:
            try:
                provider = _provider()
            except Exception:
                # A missing or invalid snapshot ends the previous model's
                # lifetime even if a later file has an identical stat stamp.
                _load.cache_clear()
                raise
            scores = provider.similarities(scope, query, candidates)
    except Exception:
        # Optional inference is all-or-nothing. Never leak model paths,
        # document text or error payloads in the search response.
        return lexical, "bm25_fallback"

    floor = max(0.32, max(scores.values()) - 0.19)
    semantic = sorted((key for key in scores if scores[key] >= floor), key=lambda key: (-scores[key], key))
    # RRF avoids comparing incomparable SQLite BM25 and cosine scales.
    # A lexical tie wins, then the stable block ID orders semantic-only ties.
    # A question matching every passage via a shared heading has no
    # discriminating lexical signal. Let the semantic ordering lead and
    # keep all keyword hits in their original order as a fallback.
    ubiquitous = len(lexical) == len(candidates) and len(query.split()) > 2
    weight = 0.1 if ubiquitous else 1.0
    fused = {key: weight / (10 + i) for i, key in enumerate(lexical, 1)}
    for i, key in enumerate(semantic, 1):
        fused[key] = fused.get(key, 0.0) + 1 / (10 + i)
    return sorted(fused, key=fused.get, reverse=True), "hybrid"
