"""Regression tests for PACT trace fallback cap, allocator trim, and ONNX idle worker."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest

from lens.context_artifact_reader import pact_projection as pp
from lens.domains.board import pact_git_reader as pgr
from lens.domains.logs import embeddings
from lens.runtime import memory_trim
from lens.stores import scaffold_cache as sc


class _CorruptExtHandle:
    """Simulates a live agent.pact whose extension index fails with PactCorruptFile."""

    def __init__(self, traces: list[dict[str, Any]] | None = None) -> None:
        self._traces = traces or []
        self.extensions_calls = 0
        self.traces_calls = 0
        self.closed = False

    def extensions(self, **_kwargs: Any) -> dict[str, Any]:
        self.extensions_calls += 1
        raise RuntimeError("invalid Pact extension index value: expected value at line 1 column 1")

    def traces(self) -> list[dict[str, Any]]:
        self.traces_calls += 1
        return list(self._traces)

    def close(self) -> None:
        self.closed = True


def test_pact_git_reader_skips_unbounded_traces_fallback_on_oversized_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)

    hooks_root = tmp_path / "hooks"
    rec_dir = hooks_root / "nexus_agent_oversized" / "pact"
    rec_dir.mkdir(parents=True)
    pact_file = rec_dir / "agent.pact"
    pact_file.write_bytes(b"PACTBIN2" + (b"x" * 2048))

    handle = _CorruptExtHandle(traces=[{"commit": {"pact_ref": {"revision": 1}}, "aux": {}}])
    monkeypatch.setattr(pp, "_open_read_handle", lambda _p: handle)

    # The background scan budget includes cold schema creation. Exercise the
    # fallback size limit independently of that scheduling deadline.
    # Cap below pact_file size: must refuse handle.traces() and persist cursor size/mtime.
    res1 = pgr.scan_pact_git_incremental(
        roots=[hooks_root],
        max_wall_ms=10_000,
        max_trace_fallback_bytes=512,
        now_ms=1_700_000_000_000,
    )
    assert res1["filesChecked"] == 1
    assert not res1["budgetExceeded"]
    assert res1["filesOpened"] == 1
    assert res1["skippedOversizedTraceFallback"] == 1
    assert handle.extensions_calls == 1
    assert handle.traces_calls == 0
    assert handle.closed is True

    # Second tick on unchanged file must not re-open it at all.
    res2 = pgr.scan_pact_git_incremental(
        roots=[hooks_root],
        max_wall_ms=10_000,
        max_trace_fallback_bytes=512,
        now_ms=1_700_000_005_000,
    )
    assert res2["filesChecked"] == 1
    assert not res2["budgetExceeded"]
    assert res2["filesOpened"] == 0
    assert res2["skippedOversizedTraceFallback"] == 0
    assert handle.traces_calls == 0

    # Explicit backfill also respects the fallback cap.
    envs, budget_hit = pgr._collect_all_git_envelopes_for_backfill(
        {
            "pactPath": pact_file,
            "fileSize": pact_file.stat().st_size,
            "mtimeMs": 1_700_000_000_000,
            "recordingId": "nexus_agent_oversized",
            "meta": {},
        },
        runtime_prov={},
        since_ms=None,
        deadline=1e18,
        max_trace_fallback_bytes=512,
    )
    assert envs == []
    assert budget_hit is False
    assert handle.traces_calls == 0


def test_pact_git_reader_still_falls_back_to_traces_on_small_legacy_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)

    hooks_root = tmp_path / "hooks"
    rec_dir = hooks_root / "nexus_agent_small" / "pact"
    rec_dir.mkdir(parents=True)
    pact_file = rec_dir / "agent.pact"
    pact_file.write_bytes(b"PACTBIN2small")

    handle = _CorruptExtHandle(traces=[])
    monkeypatch.setattr(pp, "_open_read_handle", lambda _p: handle)

    res = pgr.scan_pact_git_incremental(
        roots=[hooks_root],
        max_wall_ms=10_000,
        max_trace_fallback_bytes=4096,
        now_ms=1_700_000_000_000,
    )
    assert res["filesChecked"] == 1
    assert not res["budgetExceeded"]
    assert res["filesOpened"] == 1
    assert res["skippedOversizedTraceFallback"] == 0
    assert handle.traces_calls == 1


def test_memory_trim_respects_rss_threshold_and_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    trim_calls: list[int] = []
    monkeypatch.setattr(memory_trim, "_LAST_RSS_TRIM_AT", None)
    monkeypatch.setattr(memory_trim, "trim_allocator_now", lambda: (trim_calls.append(1), True)[1])

    # Under threshold -> no trim.
    monkeypatch.setattr(memory_trim, "current_rss_bytes", lambda: 100 * 1024 * 1024)
    assert memory_trim.maybe_trim_allocator_if_rss_high(threshold_mb=180.0, min_interval_s=30.0, now_monotonic=10.0) is False
    assert trim_calls == []

    # Over threshold -> trims once, throttles subsequent calls within interval.
    monkeypatch.setattr(memory_trim, "current_rss_bytes", lambda: 250 * 1024 * 1024)
    assert memory_trim.maybe_trim_allocator_if_rss_high(threshold_mb=180.0, min_interval_s=30.0, now_monotonic=10.0) is True
    assert memory_trim.maybe_trim_allocator_if_rss_high(threshold_mb=180.0, min_interval_s=30.0, now_monotonic=25.0) is False
    assert memory_trim.maybe_trim_allocator_if_rss_high(threshold_mb=180.0, min_interval_s=30.0, now_monotonic=41.0) is True
    assert len(trim_calls) == 2


def test_local_onnx_provider_prefers_idle_worker_over_in_process_by_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    snap_dir = tmp_path / "bge-small"
    snap_dir.mkdir()
    (snap_dir / "model_optimized.onnx").write_bytes(b"fake")
    (snap_dir / "tokenizer.json").write_text("{}", encoding="utf-8")

    monkeypatch.setattr(embeddings, "_in_process_onnx_available", lambda: True)
    monkeypatch.delenv("LENS_LOG_EMBEDDING_IN_PROCESS", raising=False)

    provider = embeddings.LocalOnnxBgeSmallProvider(model_dir=snap_dir)
    resolved_snap, runtime, reason = provider._resolve_runtime()
    assert reason is None
    assert resolved_snap == snap_dir
    assert runtime == os.path.abspath(sys.executable)

    # Explicit opt-in still selects in-process mode.
    monkeypatch.setenv("LENS_LOG_EMBEDDING_IN_PROCESS", "1")
    _, runtime_in_proc, reason2 = provider._resolve_runtime()
    assert reason2 is None
    assert runtime_in_proc == "__in_process__"

    # Worker env bounds glibc arenas so ephemeral ONNX workers stay compact.
    wenv = embeddings._worker_subprocess_env()
    assert wenv["MALLOC_ARENA_MAX"] == "2"
    assert wenv["MALLOC_MMAP_THRESHOLD_"] == "131072"

def test_git_reader_uses_only_the_selected_nexus_archive(tmp_path, monkeypatch):
    archive = tmp_path / "existing archive"
    (archive / "hooks").mkdir(parents=True)
    if os.name != "nt":
        os.chmod(archive, 0o700)
        os.chmod(archive / "hooks", 0o700)
    (tmp_path / "nexus.toml").write_text(f"[recording]\nroot = {json.dumps(str(archive))}\n")
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.setenv("LENS_PACT_RECORDINGS_DIRS", str(tmp_path / "obsolete"))
    roots = pgr.default_pact_recording_roots()
    assert roots[0] == archive / "hooks"
    assert tmp_path / "obsolete" not in roots
