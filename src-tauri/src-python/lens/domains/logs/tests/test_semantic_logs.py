from __future__ import annotations

import asyncio
from pathlib import Path

from lens.domains.logs.core.ingest import chunk_lines
from lens.domains.logs.core.records import LogParseContext
from lens.domains.logs.egregore_lens.parser import parse_lens_line
from lens.domains.logs.embeddings import (
    BGE_SMALL_CACHE_SUBDIR,
    DisabledEmbeddingProvider,
    LocalOnnxBgeSmallProvider,
    OpenAICompatibleEmbeddingProvider,
    default_embedding_provider,
    resolve_cached_bge_small_snapshot,
)
from lens.domains.logs.service import LogsService
from lens.schemas import LogIngestArgs, LogLineRecord, LogSemanticSearchArgs
from lens.stores import log_index
from lens.stores.log_index import LogIndexStore


class _FakeHandle:
    def emit(self, event, payload):
        return None


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _FakeVectorProvider:
    model = "fake/bge-small-3d"
    dimensions = 3

    def available_reason(self) -> str | None:
        return None

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for text in texts:
            lower = text.lower()
            if "timeout" in lower or "gateway" in lower:
                vectors.append([1.0, 0.0, 0.0])
            elif "auth" in lower or "token" in lower:
                vectors.append([0.0, 1.0, 0.0])
            else:
                vectors.append([0.0, 0.0, 1.0])
        return vectors


class _FakeAlternateModelProvider:
    model = "fake/alt-4d"
    dimensions = 4

    def available_reason(self) -> str | None:
        return None

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [
            [1.0, 0.0, 0.0, 0.0] if "auth" in text.lower() else [0.0, 0.0, 0.0, 1.0]
            for text in texts
        ]


def _make_line(message: str, line_number: int, *, level: str = "INFO", session: str = "s1") -> LogLineRecord:
    raw = (
        f"2026-12-16 10:00:0{line_number},000 {level} lens.runtime: "
        f"session_id={session} {message}"
    )
    parsed = parse_lens_line(
        LogParseContext("egregore-lens", "/tmp/lens.log", line_number, line_number * 80, "2026-12-16T10:00:10Z"),
        raw,
    )
    return LogLineRecord(**parsed.__dict__)


def test_native_sqlite_vector_cosine_search_without_turso(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    store = LogIndexStore(
        tmp_path / "logs.sqlite3",
        embedding_provider=_FakeVectorProvider(),
    )

    caps = store.capabilities()
    assert caps.driver_available is True
    assert caps.vector_available is True
    assert caps.semantic_available is True
    assert caps.reason is None

    lines = [
        _make_line("gateway request timeout after 30s", 1, level="ERROR"),
        _make_line("bearer token refresh failed with 401", 2, level="WARN"),
        _make_line("routine heartbeat ok", 3, level="INFO"),
    ]
    store.ingest_lines("egregore-lens", lines, chunk_lines(lines, max_lines=1))
    embedded = store.embed_pending_chunks(limit=10)
    assert embedded == 3

    result = store.semantic_search(
        query="gateway timeout",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=2,
    )
    assert result.unavailable_reason is None
    assert len(result.hits) == 2
    assert "gateway request timeout" in result.hits[0].chunk.text
    assert result.hits[0].distance < 0.01

    # Column filters still apply cleanly on native SQLite vector search
    filtered = store.semantic_search(
        query="gateway timeout",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=5,
        filters={"levels": ["WARN"]},
    )
    assert len(filtered.hits) == 1
    assert "bearer token refresh" in filtered.hits[0].chunk.text


def test_switching_embedding_models_reembeds_chunks_safely(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    db_path = tmp_path / "logs.sqlite3"
    lines = [
        _make_line("gateway timeout error", 1, level="ERROR"),
        _make_line("auth failure invalid signature", 2, level="ERROR"),
    ]

    initial_store = LogIndexStore(db_path, embedding_provider=_FakeVectorProvider())
    initial_store.ingest_lines("egregore-lens", lines, chunk_lines(lines, max_lines=1))
    assert initial_store.embed_pending_chunks(limit=10) == 2

    # Switch to a different-dimension model (3d -> 4d); pending re-embed replaces old vectors.
    reopened_store = LogIndexStore(db_path, embedding_provider=_FakeAlternateModelProvider())
    assert reopened_store.embed_pending_chunks(limit=10) == 2

    result = reopened_store.semantic_search(
        query="auth failure",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=1,
    )
    assert result.unavailable_reason is None
    assert len(result.hits) == 1
    assert "auth failure" in result.hits[0].chunk.text


def test_default_embedding_provider_selection_and_exact_reasons(monkeypatch, tmp_path: Path):
    for var in (
        "LENS_LOG_EMBEDDING_PROVIDER",
        "LENS_LOG_EMBEDDING_URL",
        "LENS_LOG_EMBEDDING_API_KEY",
        "OPENAI_API_KEY",
        "LENS_LOG_EMBEDDING_MODEL_DIR",
        "PACT_VECTOR_SEARCH_MODEL_CACHE",
    ):
        monkeypatch.delenv(var, raising=False)

    missing_dir = tmp_path / "missing-models"
    monkeypatch.setenv("LENS_LOG_EMBEDDING_MODEL_DIR", str(missing_dir))
    provider = default_embedding_provider()
    assert isinstance(provider, DisabledEmbeddingProvider)
    assert "bge-small" in provider.available_reason()
    assert str(missing_dir) in provider.available_reason()

    # Optional Ollama / OpenAI-compatible URL override works without an API key
    monkeypatch.setenv("LENS_LOG_EMBEDDING_URL", "http://127.0.0.1:11434/v1/embeddings")
    remote = default_embedding_provider()
    assert isinstance(remote, OpenAICompatibleEmbeddingProvider)
    assert remote.available_reason() is None

    # Explicit disable returns clear reason
    monkeypatch.setenv("LENS_LOG_EMBEDDING_PROVIDER", "disabled")
    disabled = default_embedding_provider()
    assert isinstance(disabled, DisabledEmbeddingProvider)
    assert "disabled" in disabled.available_reason()


def test_resolve_cached_bge_small_snapshot_hf_layout(tmp_path: Path):
    repo_dir = tmp_path / BGE_SMALL_CACHE_SUBDIR
    snap_dir = repo_dir / "snapshots" / "abc123"
    snap_dir.mkdir(parents=True)
    (snap_dir / "model_optimized.onnx").write_bytes(b"fake-onnx")
    (snap_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
    refs_dir = repo_dir / "refs"
    refs_dir.mkdir(parents=True)
    (refs_dir / "main").write_text("abc123\n", encoding="utf-8")

    resolved = resolve_cached_bge_small_snapshot(tmp_path)
    assert resolved == snap_dir

    # Also resolves direct snapshot dir
    assert resolve_cached_bge_small_snapshot(snap_dir) == snap_dir

    # When python lacks onnxruntime, LocalOnnxBgeSmallProvider reports exact runtime reason
    provider = LocalOnnxBgeSmallProvider(model_dir=snap_dir, worker_python="/nonexistent/python")
    reason = provider.available_reason()
    assert reason is not None
    assert "onnxruntime" in reason


def test_logs_service_semantic_search_schedules_background_embedding_off_ipc(
    monkeypatch, tmp_path: Path
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    monkeypatch.setenv("LENS_LOG_EMBEDDING_BG_PAUSE_S", "0")
    logs_root = tmp_path / "logs"
    logs_root.mkdir(parents=True)
    (logs_root / "lens.log").write_text(
        "2026-12-16 10:00:01,000 ERROR lens.runtime: session_id=s1 gateway connection timeout\n"
        "2026-12-16 10:00:02,000 INFO lens.runtime: session_id=s1 routine ok\n",
        encoding="utf-8",
    )

    # First ingest while embeddings are disabled
    disabled_store = LogIndexStore(tmp_path / "cache" / "logs.sqlite3", embedding_configured=False)
    disabled_service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=disabled_store,
    )
    _run(disabled_service.ingest(LogIngestArgs(source="egregore-lens"), _FakeHandle()))

    # Later semantic_search returns immediately without blocking on chunk embedding,
    # while scheduling background embedding so subsequent searches return the hits.
    enabled_store = LogIndexStore(
        tmp_path / "cache" / "logs.sqlite3",
        embedding_provider=_FakeVectorProvider(),
    )
    enabled_service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=enabled_store,
    )

    async def _flow():
        try:
            first = await enabled_service.semantic_search(
                LogSemanticSearchArgs(
                    query="gateway timeout",
                    source="egregore-lens",
                    scope="current_session",
                    session_id="s1",
                    limit=5,
                ),
                _FakeHandle(),
            )
            assert first.unavailable_reason is None
            await enabled_service.wait_for_background_embedding(timeout=2.0)
            second = await enabled_service.semantic_search(
                LogSemanticSearchArgs(
                    query="gateway timeout",
                    source="egregore-lens",
                    scope="current_session",
                    session_id="s1",
                    limit=5,
                ),
                _FakeHandle(),
            )
            return second
        finally:
            await enabled_service.close()

    res = _run(_flow())
    assert res.unavailable_reason is None
    assert len(res.hits) >= 1
    assert "gateway connection timeout" in res.hits[0].chunk.text


def test_embed_pending_chunks_closes_sqlite_before_calling_provider_embed(
    monkeypatch, tmp_path: Path
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    active_conns = 0
    conns_open_during_embed: list[int] = []

    class _CheckingProvider(_FakeVectorProvider):
        def embed(self, texts: list[str]) -> list[list[float]]:
            conns_open_during_embed.append(active_conns)
            return super().embed(texts)

    store = LogIndexStore(
        tmp_path / "logs.sqlite3",
        embedding_provider=_CheckingProvider(),
    )
    orig_connect = store.connect

    class _TrackedConn:
        def __init__(self, inner):
            self._inner = inner
            self._closed = False

        def close(self):
            nonlocal active_conns
            if not self._closed:
                self._closed = True
                active_conns -= 1
            return self._inner.close()

        def __getattr__(self, name):
            return getattr(self._inner, name)

    def _tracked_connect():
        nonlocal active_conns
        active_conns += 1
        return _TrackedConn(orig_connect())

    monkeypatch.setattr(store, "connect", _tracked_connect)
    line = _make_line("gateway timeout check", 1, level="ERROR")
    store.ingest_lines("egregore-lens", [line], chunk_lines([line], max_lines=1))
    assert store.embed_pending_chunks(limit=10) == 1
    assert conns_open_during_embed == [0]
    assert active_conns == 0


def test_persistent_onnx_worker_timeout_terminates_stalled_child(monkeypatch, tmp_path: Path):
    import sys
    from lens.domains.logs import embeddings

    fake_worker = tmp_path / "hang_worker.py"
    fake_worker.write_text("import time; time.sleep(60)\n", encoding="utf-8")
    monkeypatch.setattr(embeddings, "_WORKER_SCRIPT", fake_worker)
    monkeypatch.setenv("LENS_LOG_EMBEDDING_STARTUP_TIMEOUT_S", "0.5")

    worker = embeddings._PersistentOnnxWorker(sys.executable, tmp_path)
    try:
        try:
            worker.embed(["hello"])
            raise AssertionError("expected TimeoutError from stalled worker")
        except TimeoutError as exc:
            assert "timed out" in str(exc)
        assert worker._proc is None
    finally:
        worker.close()


def test_openai_provider_handles_malformed_dimensions_env(monkeypatch):
    monkeypatch.setenv("LENS_LOG_EMBEDDING_URL", "http://127.0.0.1:11434/v1/embeddings")
    monkeypatch.setenv("LENS_LOG_EMBEDDING_DIMENSIONS", "not-an-int")
    provider = OpenAICompatibleEmbeddingProvider()
    assert provider.dimensions == 1536


def test_ingest_returns_immediately_while_slow_embedding_runs_in_background(
    monkeypatch, tmp_path: Path
):
    import threading
    import time

    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    monkeypatch.setenv("LENS_LOG_EMBEDDING_BG_PAUSE_S", "0")
    gate = threading.Event()
    started = threading.Event()

    class _SlowProvider(_FakeVectorProvider):
        def embed(self, texts: list[str]) -> list[list[float]]:
            started.set()
            gate.wait(timeout=3.0)
            return super().embed(texts)

    logs_root = tmp_path / "logs"
    logs_root.mkdir(parents=True)
    (logs_root / "lens.log").write_text(
        "2026-12-16 10:00:01,000 ERROR lens.runtime: session_id=s1 gateway connection timeout\n",
        encoding="utf-8",
    )
    store = LogIndexStore(tmp_path / "cache" / "logs.sqlite3", embedding_provider=_SlowProvider())
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=store,
    )

    async def _run_test():
        try:
            t0 = time.monotonic()
            res = await service.ingest(LogIngestArgs(source="egregore-lens"), _FakeHandle())
            elapsed = time.monotonic() - t0
            assert res.indexed_lines == 1
            assert elapsed < 1.0, f"ingest must not wait on slow embedding (took {elapsed:.2f}s)"
            # Release background embedder and confirm it finishes cleanly off-IPC.
            gate.set()
            await service.wait_for_background_embedding(timeout=3.0)
        finally:
            gate.set()
            await service.close()

    _run(_run_test())
    assert started.is_set()


def test_background_embedding_respects_batch_and_max_chunk_caps_newest_first(
    monkeypatch, tmp_path: Path
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    monkeypatch.setenv("LENS_LOG_EMBEDDING_BG_BATCH_SIZE", "3")
    monkeypatch.setenv("LENS_LOG_EMBEDDING_BG_MAX_CHUNKS", "5")
    monkeypatch.setenv("LENS_LOG_EMBEDDING_BG_PAUSE_S", "0")

    seen_batches: list[list[str]] = []

    class _RecordingProvider(_FakeVectorProvider):
        def embed(self, texts: list[str]) -> list[list[float]]:
            seen_batches.append(list(texts))
            return super().embed(texts)

    store = LogIndexStore(
        tmp_path / "cache" / "logs.sqlite3",
        embedding_provider=_RecordingProvider(),
    )
    lines = [_make_line(f"entry-{idx:02d} gateway timeout", idx) for idx in range(1, 11)]
    chunks = [chunk_lines([line], max_lines=1)[0] for line in lines]
    store.ingest_lines("egregore-lens", lines, chunks)

    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=store,
    )

    async def _run_pass():
        try:
            return await service._run_background_embed_pass()
        finally:
            await service.close()

    total = _run(_run_pass())
    assert total == 5
    # Batch sizes must never exceed LENS_LOG_EMBEDDING_BG_BATCH_SIZE=3 (3 + 2 = 5).
    assert [len(b) for b in seen_batches] == [3, 2]
    # Newest chunks (entry-10 down) must be embedded first.
    flat = [text for batch in seen_batches for text in batch]
    assert any("entry-10" in text for text in flat)
    assert not any("entry-01" in text for text in flat)


def test_onnx_worker_resource_caps_and_idle_shutdown(monkeypatch, tmp_path: Path):
    import sys
    import time
    from lens.domains.logs import embeddings, onnx_embed_worker

    monkeypatch.delenv("LENS_LOG_EMBEDDING_THREADS", raising=False)
    monkeypatch.delenv("LENS_LOG_EMBEDDING_MAX_TOKENS", raising=False)
    monkeypatch.delenv("LENS_LOG_EMBEDDING_BATCH_SIZE", raising=False)
    assert onnx_embed_worker._resolved_onnx_threads() == 1
    assert onnx_embed_worker._resolved_max_length() == 256
    assert embeddings._embed_batch_size() == 8

    monkeypatch.setenv("LENS_LOG_EMBEDDING_THREADS", "16")
    assert onnx_embed_worker._resolved_onnx_threads() == 2

    env = embeddings._worker_subprocess_env()
    assert env["OMP_NUM_THREADS"] == "1"
    assert env["OPENBLAS_NUM_THREADS"] == "1"
    assert env["MKL_NUM_THREADS"] == "1"
    assert env["TOKENIZERS_PARALLELISM"] == "false"

    # Idle shutdown timer closes the persistent worker cleanly after inactivity.
    fake_worker = tmp_path / "echo_worker.py"
    fake_worker.write_text(
        "import json, sys\n"
        "sys.stdout.write(json.dumps({'ok': True, 'ready': True}) + '\\n')\n"
        "sys.stdout.flush()\n"
        "for line in sys.stdin:\n"
        "    req = json.loads(line)\n"
        "    vecs = [[1.0, 0.0] for _ in req['texts']]\n"
        "    sys.stdout.write(json.dumps({'ok': True, 'embeddings': vecs}) + '\\n')\n"
        "    sys.stdout.flush()\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(embeddings, "_WORKER_SCRIPT", fake_worker)
    monkeypatch.setenv("LENS_LOG_EMBEDDING_IDLE_SHUTDOWN_S", "0.2")

    worker = embeddings._PersistentOnnxWorker(sys.executable, tmp_path)
    try:
        vecs = worker.embed(["alpha"])
        assert vecs == [[1.0, 0.0]]
        assert worker._proc is not None
        deadline = time.monotonic() + 2.0
        while worker._proc is not None and time.monotonic() < deadline:
            time.sleep(0.05)
        assert worker._proc is None, "idle timer must shut down persistent worker"
    finally:
        worker.close()


