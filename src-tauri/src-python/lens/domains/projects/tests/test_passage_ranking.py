"""Phase 4.3/4.5. Hermetic ranking tests do not require embedding packages."""
from array import array
import hashlib

import pytest

from lens.domains.projects import passage_ranking as rank


class _Encoder:
    def __init__(self):
        self.calls = []

    def encode(self, text):
        self.calls.append(text)
        return array("f", {
            "who wrote this after a rename": (1, 0),
            "Decision | Identity | Keep the author's permanent ID": (1, 0),
            "also relevant": (0.8, 0.6),
            "not relevant": (0, 1),
            "almost unrelated": (0.28, 0.96),
            "bad vector": (float("nan"), 0),
            "no meaning": (0, 0),
            "wrong width": (0, 0, 1),
        }[text])


_QUERY = "who wrote this after a rename"
_ROW = "Decision | Identity | Keep the author's permanent ID"


@pytest.fixture
def vectors(tmp_path, monkeypatch):
    provider = rank._Vectors(_Encoder())
    monkeypatch.setenv("LENS_PASSAGE_MODEL_DIR", str(tmp_path))
    monkeypatch.setattr(rank, "_provider", lambda: provider)
    return provider


def test_decision_row_by_paraphrase_keeps_original_ids_and_does_not_serve_cached_matches(vectors):
    # The table row only makes sense with its labels. The lexical search has no hits.
    rows = {"decision": _ROW, "other": "not relevant", "misc": "almost unrelated"}
    assert rank.rank_passages(_QUERY, [], rows, scope="project/user/v1") == (["decision"], "hybrid")
    # A narrower request cannot surface the prior ID, even if the text is identical.
    assert rank.rank_passages(_QUERY, [], {"new": _ROW}, scope="project/user/v1") == (["new"], "hybrid")
    assert rank.rank_passages(_QUERY, [], {"other": "not relevant"}, scope="project/user/v1") == ([], "hybrid")
    assert vectors.encoder.calls.count(_ROW) == 1
    assert vectors.encoder.calls.count(_QUERY) == 3
    rank.rank_passages(_QUERY, [], rows, scope="project/developer/v1")
    rank.rank_passages(_QUERY, [], rows, scope="project/user/v2")
    rank.rank_passages(_QUERY, [], rows, scope="another-project/user/v1")
    assert vectors.encoder.calls.count(_ROW) == 4


def test_repeated_passages_have_independent_ids_and_cache_is_bounded(vectors, monkeypatch):
    monkeypatch.setattr(rank, "_MAX_VECTORS", 2)
    rows = {"b": _ROW, "a": _ROW, "z": "not relevant"}
    assert rank.rank_passages(_QUERY, ["z", "b"], rows, scope="p") == (["b", "z", "a"], "hybrid")
    assert rank.rank_passages(_QUERY, [], rows, scope="p") == (["a", "b"], "hybrid")
    assert vectors.encoder.calls.count(_ROW) == 1
    # Same ID with changed content requires a new vector.
    assert rank.rank_passages(_QUERY, [], {"a": "almost unrelated"}, scope="p") == ([], "hybrid")
    assert len(vectors.cache) == 2
    rank.rank_passages(_QUERY, [], {"a": _ROW}, scope="p")
    assert vectors.encoder.calls.count(_ROW) == 2


@pytest.mark.parametrize("query", ["T-42", "Why was d-1 accepted?", "TH-891", "FC-75"])
def test_reference_queries_preserve_lexical_order_without_model_access(query, vectors):
    assert rank.rank_passages(query, ["t42"], {"t42": _ROW, "t420": _ROW}, scope="p") == (["t42"], "bm25")
    assert not vectors.encoder.calls


def test_no_implicit_fetch_or_inference_for_baseline_missing_scope_or_overflow(vectors, monkeypatch):
    lexical = ["precise"]
    rows = {"precise": _ROW}
    assert rank.rank_passages(_QUERY, lexical, rows, scope="p", enabled=False) == (lexical, "bm25")
    assert rank.rank_passages(_QUERY, lexical, rows, scope="") == (lexical, "bm25_fallback")
    large = {str(i): _ROW for i in range(rank.MAX_CANDIDATES + 1)}
    assert rank.rank_passages(_QUERY, lexical, large, scope="p") == (lexical, "bm25_fallback")
    for path in ("", "org/model", "https://invalid.example/weights"):
        monkeypatch.setenv("LENS_PASSAGE_MODEL_DIR", path)
        assert not rank.semantic_enabled()
        assert rank.rank_passages(_QUERY, lexical, rows, scope="p") == (lexical, "bm25_fallback")
    assert not vectors.encoder.calls


@pytest.mark.parametrize("bad", ["bad vector", "no meaning", "wrong width", "encoder raises"])
def test_incomplete_inference_discards_partial_results(vectors, bad):
    rows = {"semantic": _ROW, "lexical": bad}
    assert rank.rank_passages(_QUERY, ["lexical"], rows, scope="p") == (["lexical"], "bm25_fallback")


def test_removed_model_is_not_reused_and_changed_bytes_fail_verification(tmp_path, monkeypatch):
    name = "tokenizer.json"
    data = b"model-a"
    digest = hashlib.sha256(data).hexdigest()
    path = tmp_path / name
    path.write_bytes(data)
    monkeypatch.setenv("LENS_PASSAGE_MODEL_DIR", str(tmp_path))
    monkeypatch.setattr(rank, "_FILES", ((name, len(data), digest),))

    def load(root):
        rank._pinned(root / name, len(data), digest)
        return _Encoder()

    monkeypatch.setattr(rank, "_MiniLM", load)
    rows = {"found": _ROW, "baseline": "not relevant"}
    try:
        assert rank.rank_passages(_QUERY, ["baseline"], rows, scope="p")[1] == "hybrid"
        original = path.stat()
        path.unlink()
        assert rank.rank_passages(_QUERY, ["baseline"], rows, scope="p") == (["baseline"], "bm25_fallback")
        path.write_bytes(b"model-b")
        # Some temporary filesystems reuse both the inode and timestamp tick.
        # Preserve the real replacement bytes while reproducing that stat result.
        stat = type(path).stat

        def same_tick(candidate, **kwargs):
            return original if candidate == path else stat(candidate, **kwargs)

        monkeypatch.setattr(type(path), "stat", same_tick)
        with pytest.raises(ValueError, match="revision mismatch"):
            rank._pinned(path, len(data), digest)
        assert rank.rank_passages(_QUERY, ["baseline"], rows, scope="p") == (["baseline"], "bm25_fallback")
    finally:
        rank._load.cache_clear()
