import sqlite3
from pathlib import Path

from lens.domains.logs.core.generic import parse_generic_line
from lens.domains.logs.core.ingest import chunk_lines
from lens.domains.logs.core.records import LogParseContext
from lens.domains.logs.egregore.parser import parse_egregore_line
from lens.domains.logs.egregore_lens.parser import parse_lens_line
from lens.schemas import LogLineRecord
from lens.stores import log_index
from lens.stores.log_index import LogIndexStore


class _FakeTurso:
    def connect(self, path: str):
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        conn.create_function("vector32", 1, lambda value: value)
        conn.create_function("vector_distance_cos", 2, _distance)
        return conn


def _distance(a: str, b: str):
    left = [float(part) for part in str(a).strip("[]").split(",")]
    right = [float(part) for part in str(b).strip("[]").split(",")]
    return sum((x - y) ** 2 for x, y in zip(left, right))


class FakeEmbeddingProvider:
    model = "test-embedding"
    dimensions = 1536

    def available_reason(self):
        return None

    def embed(self, texts):
        out = []
        for text in texts:
            if "half" in text:
                first = 0.5
            else:
                first = 1.0 if "provider" in text or "bridge" in text else 0.0
            out.append([first] + [0.0] * 1535)
        return out


def parse_log_line_for_test(
    source_id: str,
    source_path: str | None,
    line_number: int | None,
    byte_offset: int | None,
    raw: str,
    *,
    seen_at: str,
) -> LogLineRecord:
    ctx = LogParseContext(source_id, source_path, line_number, byte_offset, seen_at)
    if source_id == "egregore" or (
        source_path and source_path.endswith("egregore-debug.log")
    ):
        parsed = parse_egregore_line(ctx, raw)
    elif source_id in {"lens", "egregore-lens"} or (
        source_path and source_path.endswith("lens.log")
    ):
        parsed = parse_lens_line(ctx, raw)
    else:
        parsed = parse_generic_line(ctx, raw)
    return LogLineRecord(**parsed.__dict__)


def _line(raw: str, line_number: int, session: str = "s1"):
    text = (
        f"2026-06-30 10:00:0{line_number},000 INFO lens.runtime: "
        f"session_id={session} {raw}"
    )
    return parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        line_number,
        line_number * 100,
        text,
        seen_at="2026-06-30T10:00:09Z",
    )


def test_missing_turso_uses_sqlite_for_plain_log_index(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: None)
    store = LogIndexStore(tmp_path / "logs.sqlite3", embedding_configured=False)
    line = _line("bridge ready", 1)

    caps = store.capabilities()
    ingest = store.ingest_lines("lens", [line], chunk_lines([line]))
    result = store.search(
        pattern="bridge",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
    )

    assert caps.driver_available is True
    assert caps.vector_available is True
    assert caps.semantic_available is False
    assert caps.reason == "embedding provider is not configured"
    assert ingest.indexed_lines == 1
    assert result.lines[0].id == line.id


def test_unusable_turso_driver_falls_back_to_sqlite(monkeypatch, tmp_path: Path):
    class BrokenTurso:
        def connect(self, path: str):
            raise RuntimeError("pyturso is not installed")

    monkeypatch.setattr(log_index, "_import_turso", lambda: BrokenTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    line = _line("sqlite fallback ready", 1)

    ingest = store.ingest_lines("lens", [line], chunk_lines([line]))
    result = store.search(
        pattern="sqlite fallback",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
    )

    assert ingest.indexed_lines == 1
    assert result.lines[0].id == line.id


def test_capabilities_probe_vector_sql(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso", embedding_configured=False)

    caps = store.capabilities()

    assert caps.driver_available is True
    assert caps.vector_available is True
    assert caps.semantic_available is False
    assert caps.reason == "embedding provider is not configured"


def test_ingest_lines_is_idempotent(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    line = _line("bridge ready", 1)

    first = store.ingest_lines("lens", [line], chunk_lines([line]))
    second = store.ingest_lines("lens", [line], chunk_lines([line]))

    assert first.indexed_lines == 1
    assert second.indexed_lines == 0
    result = store.search(
        pattern="bridge",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
    )
    assert result.lines[0].id == line.id


def test_reingest_updates_parsed_fields_for_same_raw_line(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    stale = parse_log_line_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        1,
        0,
        "18:28:48.703 DEBUG egregore.core.agent.base: initialized",
        seen_at="2026-06-30T18:28:49Z",
    ).model_copy(
        update={
            "message": "18:28:48.703 DEBUG egregore.core.agent.base: initialized",
            "level": None,
            "component": None,
            "logger": None,
            "timestamp_text": None,
            "timestamp_sort": None,
            "sent_at": None,
        }
    )
    fresh = stale.model_copy(
        update={
            "level": "DEBUG",
            "component": "egregore.core.agent.base",
            "logger": "egregore.core.agent.base",
            "message": "initialized",
            "timestamp_text": "18:28:48.703",
            "timestamp_sort": "2026-06-30T18:28:48.703",
        }
    )

    store.ingest_lines("egregore", [stale], chunk_lines([stale]))
    store.ingest_lines("egregore", [fresh], chunk_lines([fresh]))
    result = store.search(
        pattern="initialized",
        flags="",
        scope="workspace",
        session_id=None,
        source="egregore",
        limit=20,
    )

    assert result.lines[0].level == "DEBUG"
    assert result.lines[0].component == "egregore.core.agent.base"
    assert result.lines[0].message == "initialized"
    conn = store.connect()
    chunk_texts = [
        row["text"]
        for row in conn.execute("SELECT text FROM log_chunks ORDER BY id").fetchall()
    ]
    assert chunk_texts == ["initialized"]


def test_lines_needing_parse_repair_returns_only_stale_rows(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    raw = "18:28:48.703 INFO egregore.core.agent.base: repair me"
    parsed = parse_log_line_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        1,
        100,
        raw,
        seen_at="2026-06-30T18:28:49Z",
    )
    stale = parsed.model_copy(
        update={
            "message": raw,
            "level": None,
            "component": None,
            "logger": None,
            "timestamp_text": None,
            "timestamp_sort": None,
            "sent_at": None,
        }
    )
    fresh = parse_log_line_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        2,
        200,
        "18:28:49.703 INFO egregore.core.agent.base: already parsed",
        seen_at="2026-06-30T18:28:50Z",
    )
    store.ingest_lines("egregore", [stale, fresh], chunk_lines([stale, fresh]))

    rows = store.lines_needing_parse_repair("egregore")

    assert [line.id for line in rows] == [stale.id]
    assert rows[0].raw == raw


def test_lines_needing_parse_repair_returns_rows_missing_agent_id(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    raw = (
        "2026-06-30 10:00:01,000 INFO lens.runtime: "
        "session_id=s1 agent_id=a1 task_id=t1 bridge ready"
    )
    parsed = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        raw,
        seen_at="2026-06-30T10:00:09Z",
    )
    stale = parsed.model_copy(update={"agent_id": None})
    fresh = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        2,
        200,
        "2026-06-30 10:00:02,000 INFO lens.runtime: session_id=s1 already parsed",
        seen_at="2026-06-30T10:00:09Z",
    )
    store.ingest_lines("lens", [stale, fresh], chunk_lines([stale, fresh]))

    rows = store.lines_needing_parse_repair("lens")

    assert [line.id for line in rows] == [stale.id]


def test_search_dedupes_visible_rows_by_content_hash(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    first = _line("same message older", 1).model_copy(
        update={
            "content_hash": "same-content",
            "seen_at": "2026-06-30T10:00:01Z",
        }
    )
    second = _line("same message newer", 2).model_copy(
        update={
            "content_hash": "same-content",
            "seen_at": "2026-06-30T10:00:02Z",
        }
    )
    store.ingest_lines("lens", [first, second], chunk_lines([first, second]))

    result = store.search(
        pattern="same message",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
    )

    assert [line.message for line in result.lines] == [second.message]


def test_current_session_scope_hides_other_sessions_and_global_lines(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    s1 = _line("owned", 1, "s1")
    s2 = _line("foreign", 2, "s2")
    global_line = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        3,
        300,
        "2026-06-30 10:00:03,000 INFO lens.runtime: workspace line",
        seen_at="2026-06-30T10:00:09Z",
    )
    lines = [s1, s2, global_line]
    store.ingest_lines("lens", lines, chunk_lines(lines))

    result = store.search(
        pattern="line|owned|foreign",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
    )

    assert [line.message for line in result.lines] == [s1.message]


def test_current_session_scope_falls_back_to_legacy_unscoped_lines(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    legacy_line = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 INFO lens.runtime: provider bridge legacy line",
        seen_at="2026-06-30T10:00:09Z",
    )
    foreign = _line("provider bridge foreign line", 2, "s2")
    lines = [legacy_line, foreign]
    store.ingest_lines("lens", lines, chunk_lines(lines))

    result = store.search(
        pattern="provider bridge",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
    )

    assert [line.message for line in result.lines] == [legacy_line.message]
    assert result.fallback_scope == "unscoped_legacy"


def test_invalid_regex_returns_error(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")

    result = store.search(
        pattern="[",
        flags="",
        scope="workspace",
        session_id=None,
        source="all",
        limit=20,
    )

    assert result.lines == []
    assert result.error is not None


def test_search_scans_past_newer_nonmatching_rows(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lines = [
        parse_log_line_for_test(
            "lens",
            "/tmp/lens.log",
            n,
            n * 100,
            f"2026-06-30 10:00:{n:02d},000 INFO lens.runtime: session_id=s1 noise-{n}",
            seen_at=f"2026-06-30T10:00:{n:02d}Z",
        )
        for n in range(2, 25)
    ]
    needle = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 INFO lens.runtime: session_id=s1 provider needle",
        seen_at="2026-06-30T10:00:01Z",
    )
    store.ingest_lines("lens", [*lines, needle], chunk_lines([*lines, needle]))

    result = store.search(
        pattern="provider needle",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=1,
    )

    assert [line.message for line in result.lines] == [needle.message]
    assert result.truncated is False


def test_search_uses_seen_at_cursor_not_offset_batches(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lines = [
        parse_log_line_for_test(
            "lens",
            "/tmp/lens.log",
            n,
            n * 100,
            f"2026-06-30 10:00:{n:02d},000 INFO lens.runtime: session_id=s1 row-{n}",
            seen_at=f"2026-06-30T10:00:{n:02d}Z",
        )
        for n in range(1, 15)
    ]
    store.ingest_lines("lens", lines, chunk_lines(lines))
    executed: list[str] = []
    conn = store.connect()

    class TrackingConnection:
        def execute(self, sql, params=()):
            executed.append(str(sql))
            return conn.execute(sql, params)

        def __getattr__(self, name: str):
            return getattr(conn, name)

    monkeypatch.setattr(store, "connect", lambda: TrackingConnection())

    result = store.search(
        pattern="no such row",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=1,
    )

    assert result.lines == []
    assert all(" OFFSET " not in sql.upper() for sql in executed)


def test_search_filters_by_level_component_time_and_source(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lens_keep = _line("keep", 1).model_copy(
        update={
            "source_id": "lens",
            "level": "INFO",
            "component": "lens.runtime",
            "timestamp_sort": "2026-06-30T10:00:01.000",
        }
    )
    lens_debug = _line("drop debug", 2).model_copy(
        update={
            "source_id": "lens",
            "level": "DEBUG",
            "component": "other",
            "timestamp_sort": "2026-06-30T10:00:02.000",
        }
    )
    egregore_keep = _line("drop source", 3).model_copy(
        update={
            "source_id": "egregore",
            "level": "INFO",
            "component": "lens.runtime",
            "timestamp_sort": "2026-06-30T10:00:01.250",
        }
    )
    store.ingest_lines("lens", [lens_keep, lens_debug], chunk_lines([lens_keep, lens_debug]))
    store.ingest_lines("egregore", [egregore_keep], chunk_lines([egregore_keep]))

    result = store.search(
        pattern="",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
        filters={
            "sources": ["lens"],
            "levels": ["INFO"],
            "components": ["lens.runtime"],
            "time_from": "2026-06-30T10:00:00.000",
            "time_to": "2026-06-30T10:00:01.500",
        },
    )

    assert [line.message for line in result.lines] == [lens_keep.message]


def test_search_intersects_source_and_filter_sources(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lens_line = _line("lens visible", 1).model_copy(update={"source_id": "lens"})
    egregore_line = _line("egregore visible", 2).model_copy(
        update={"source_id": "egregore"}
    )
    store.ingest_lines("lens", [lens_line], chunk_lines([lens_line]))
    store.ingest_lines("egregore", [egregore_line], chunk_lines([egregore_line]))

    mismatch = store.search(
        pattern="visible",
        flags="",
        scope="current_session",
        session_id="s1",
        source="egregore",
        limit=20,
        filters={"sources": ["lens"]},
    )
    compatible = store.search(
        pattern="visible",
        flags="",
        scope="current_session",
        session_id="s1",
        source="egregore",
        limit=20,
        filters={"sources": ["egregore"]},
    )

    assert mismatch.lines == []
    assert [line.message for line in compatible.lines] == [egregore_line.message]


def test_search_scope_fallback_respects_filter_sources(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    tagged_egregore = parse_log_line_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        1,
        100,
        "18:28:48.703 INFO egregore.core.agent.base: session_id=s1 tagged row",
        seen_at="2026-06-30T18:28:49Z",
    )
    legacy_lens = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 INFO lens.runtime: legacy lens row",
        seen_at="2026-06-30T10:00:09Z",
    )
    store.ingest_lines("egregore", [tagged_egregore], chunk_lines([tagged_egregore]))
    store.ingest_lines("lens", [legacy_lens], chunk_lines([legacy_lens]))

    result = store.search(
        pattern="legacy lens",
        flags="",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=20,
        filters={"sources": ["lens"]},
    )

    assert [line.message for line in result.lines] == [legacy_lens.message]
    assert result.fallback_scope == "unscoped_legacy"


def test_facets_returns_scope_values(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lens_line = _line("lens value", 1).model_copy(
        update={
            "source_id": "lens",
            "level": "INFO",
            "component": "lens.runtime",
            "timestamp_sort": "2026-06-30T10:00:01.000",
        }
    )
    egregore_line = _line("egregore value", 2).model_copy(
        update={
            "source_id": "egregore",
            "level": "ERROR",
            "component": "egregore.core.agent.base",
            "timestamp_sort": "2026-06-30T10:00:03.000",
        }
    )
    foreign = _line("foreign value", 3, "s2").model_copy(
        update={
            "source_id": "lens",
            "level": "DEBUG",
            "component": "foreign.component",
            "timestamp_sort": "2026-06-30T10:00:05.000",
        }
    )
    store.ingest_lines("lens", [lens_line, foreign], chunk_lines([lens_line, foreign]))
    store.ingest_lines("egregore", [egregore_line], chunk_lines([egregore_line]))

    result = store.facets(
        scope="current_session",
        session_id="s1",
        source="all",
    )

    assert result.sources == ["egregore", "lens"]
    assert result.levels == ["ERROR", "INFO"]
    assert result.components == ["egregore.core.agent.base", "lens.runtime"]
    assert result.min_time == "2026-06-30T10:00:01.000"
    assert result.max_time == "2026-06-30T10:00:03.000"


def test_facets_filters_by_explicit_source(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lens_line = _line("lens facet", 1).model_copy(
        update={
            "source_id": "lens",
            "level": "INFO",
            "component": "lens.runtime",
            "timestamp_sort": "2026-06-30T10:00:01.000",
        }
    )
    egregore_line = _line("egregore facet", 2).model_copy(
        update={
            "source_id": "egregore",
            "level": "ERROR",
            "component": "egregore.core.agent.base",
            "timestamp_sort": "2026-06-30T10:00:03.000",
        }
    )
    store.ingest_lines("lens", [lens_line], chunk_lines([lens_line]))
    store.ingest_lines("egregore", [egregore_line], chunk_lines([egregore_line]))

    result = store.facets(
        scope="current_session",
        session_id="s1",
        source="egregore",
    )

    assert result.sources == ["egregore"]
    assert result.levels == ["ERROR"]
    assert result.components == ["egregore.core.agent.base"]
    assert result.min_time == "2026-06-30T10:00:03.000"
    assert result.max_time == "2026-06-30T10:00:03.000"


def test_facets_falls_back_to_legacy_unscoped_values(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    legacy_line = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 WARN lens.runtime: legacy facet",
        seen_at="2026-06-30T10:00:09Z",
    ).model_copy(
        update={
            "component": "lens.runtime",
            "timestamp_sort": "2026-06-30T10:00:01.000",
        }
    )
    foreign = _line("foreign facet", 2, "s2").model_copy(
        update={
            "level": "ERROR",
            "component": "foreign.component",
            "timestamp_sort": "2026-06-30T10:00:02.000",
        }
    )
    store.ingest_lines("lens", [legacy_line, foreign], chunk_lines([legacy_line, foreign]))

    result = store.facets(
        scope="current_session",
        session_id="s1",
        source="all",
    )

    assert result.sources == ["lens"]
    assert result.levels == ["WARN"]
    assert result.components == ["lens.runtime"]
    assert result.min_time == "2026-06-30T10:00:01.000"
    assert result.max_time == "2026-06-30T10:00:01.000"


def test_facets_filters_explicit_source_when_falling_back_to_legacy(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    egregore_legacy = parse_log_line_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        1,
        100,
        "18:28:48.703 ERROR egregore.core.agent.base: legacy egregore facet",
        seen_at="2026-06-30T18:28:49Z",
    ).model_copy(
        update={
            "component": "egregore.core.agent.base",
            "timestamp_sort": "2026-06-30T18:28:48.703",
        }
    )
    lens_legacy = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 WARN lens.runtime: legacy lens facet",
        seen_at="2026-06-30T10:00:09Z",
    ).model_copy(
        update={
            "component": "lens.runtime",
            "timestamp_sort": "2026-06-30T10:00:01.000",
        }
    )
    store.ingest_lines("egregore", [egregore_legacy], chunk_lines([egregore_legacy]))
    store.ingest_lines("lens", [lens_legacy], chunk_lines([lens_legacy]))

    result = store.facets(
        scope="current_session",
        session_id="s1",
        source="egregore",
    )

    assert result.sources == ["egregore"]
    assert result.levels == ["ERROR"]
    assert result.components == ["egregore.core.agent.base"]
    assert result.min_time == "2026-06-30T18:28:48.703"
    assert result.max_time == "2026-06-30T18:28:48.703"


def test_window_reads_around_line(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lines = [_line(f"line-{n}", n) for n in range(1, 5)]
    store.ingest_lines("lens", lines, chunk_lines(lines))

    result = store.window(
        source_id="lens",
        line_number=2,
        before=1,
        after=1,
        scope="current_session",
        session_id="s1",
    )

    assert [line.line_number for line in result.lines] == [1, 2, 3]


def test_window_dedupe_preserves_requested_duplicate_line(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    first = _line("same window content older", 1).model_copy(
        update={"content_hash": "same-window-content"}
    )
    target = _line("same window content target", 2).model_copy(
        update={"content_hash": "same-window-content"}
    )
    store.ingest_lines("lens", [first, target], chunk_lines([first, target]))

    result = store.window(
        source_id="lens",
        line_number=2,
        before=1,
        after=0,
        scope="current_session",
        session_id="s1",
    )

    assert [line.line_number for line in result.lines] == [2]


def test_window_falls_back_to_legacy_unscoped_lines(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso")
    lines = [
        parse_log_line_for_test(
            "lens",
            "/tmp/lens.log",
            n,
            n * 100,
            f"2026-06-30 10:00:0{n},000 INFO lens.runtime: legacy line-{n}",
            seen_at="2026-06-30T10:00:09Z",
        )
        for n in range(1, 5)
    ]
    store.ingest_lines("lens", lines, chunk_lines(lines))

    result = store.window(
        source_id="lens",
        line_number=2,
        before=1,
        after=1,
        scope="current_session",
        session_id="s1",
    )

    assert [line.line_number for line in result.lines] == [1, 2, 3]
    assert result.fallback_scope == "unscoped_legacy"


def test_semantic_search_returns_unavailable_without_embedding_provider(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(tmp_path / "logs.turso", embedding_configured=False)

    result = store.semantic_search(
        query="half vector",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=10,
    )

    assert result.hits == []
    assert result.unavailable_reason == "embedding provider is not configured"


def test_semantic_search_returns_matching_chunk(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(
        tmp_path / "logs.turso",
        embedding_provider=FakeEmbeddingProvider(),
    )
    lines = [_line("provider bridge stalled", 1), _line("unrelated line", 2)]
    store.ingest_lines("lens", lines, chunk_lines(lines))
    store.embed_pending_chunks(limit=20)

    result = store.semantic_search(
        query="half vector",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=10,
    )

    assert result.unavailable_reason is None
    assert result.hits
    assert "provider bridge stalled" in result.hits[0].chunk.text
    assert result.hits[0].distance == 0.25


def test_semantic_search_applies_line_filters_before_limit(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(
        tmp_path / "logs.turso",
        embedding_provider=FakeEmbeddingProvider(),
    )
    nearest_excluded = _line("provider nearest", 1).model_copy(
        update={
            "level": "DEBUG",
            "component": "excluded.component",
            "message": "provider nearest",
        }
    )
    lower_ranked_match = _line("lower ranked match", 2).model_copy(
        update={
            "level": "ERROR",
            "component": "lens.runtime",
            "message": "lower ranked match",
        }
    )
    lines = [nearest_excluded, lower_ranked_match]
    store.ingest_lines("lens", lines, chunk_lines(lines, max_lines=1))
    store.embed_pending_chunks(limit=20)

    result = store.semantic_search(
        query="provider",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=1,
        filters={"levels": ["ERROR"], "components": ["lens.runtime"]},
    )

    assert len(result.hits) == 1
    assert [line.message for line in result.hits[0].lines] == ["lower ranked match"]


def test_semantic_search_intersects_source_and_filter_sources(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(
        tmp_path / "logs.turso",
        embedding_provider=FakeEmbeddingProvider(),
    )
    lens_line = _line("lens provider chunk", 1).model_copy(update={"source_id": "lens"})
    egregore_line = _line("egregore provider chunk", 2).model_copy(
        update={"source_id": "egregore"}
    )
    store.ingest_lines("lens", [lens_line], chunk_lines([lens_line], max_lines=1))
    store.ingest_lines(
        "egregore",
        [egregore_line],
        chunk_lines([egregore_line], max_lines=1),
    )
    store.embed_pending_chunks(limit=20)

    mismatch = store.semantic_search(
        query="provider",
        scope="current_session",
        session_id="s1",
        source="egregore",
        limit=10,
        filters={"sources": ["lens"]},
    )
    compatible = store.semantic_search(
        query="provider",
        scope="current_session",
        session_id="s1",
        source="egregore",
        limit=10,
        filters={"sources": ["egregore"]},
    )

    assert mismatch.hits == []
    assert [line.message for line in compatible.hits[0].lines] == [
        egregore_line.message
    ]


def test_semantic_search_uses_chunk_line_membership_for_reused_line_numbers(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(
        tmp_path / "logs.turso",
        embedding_provider=FakeEmbeddingProvider(),
    )
    old_lines = [
        _line("provider old one", 1).model_copy(
            update={"level": "INFO", "component": "lens.runtime"}
        ),
        _line("provider old two", 2).model_copy(
            update={"level": "INFO", "component": "lens.runtime"}
        ),
    ]
    new_lines = [
        _line("replacement one", 1).model_copy(
            update={"level": "ERROR", "component": "lens.runtime"}
        ),
        _line("replacement two", 2).model_copy(
            update={"level": "ERROR", "component": "lens.runtime"}
        ),
    ]
    old_chunks = chunk_lines(old_lines, max_lines=2)
    new_chunks = chunk_lines(new_lines, max_lines=2)
    store.ingest_lines("lens", old_lines, old_chunks)
    store.ingest_lines("lens", new_lines, new_chunks)
    store.embed_pending_chunks(limit=20)

    result = store.semantic_search(
        query="provider",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=1,
        filters={"levels": ["ERROR"]},
    )

    assert len(result.hits) == 1
    assert result.hits[0].chunk.id == new_chunks[0].id
    assert result.hits[0].chunk.id != old_chunks[0].id
    assert [line.message for line in result.hits[0].lines] == [
        new_lines[0].message,
        new_lines[1].message,
    ]


def test_semantic_search_falls_back_to_legacy_unscoped_chunks(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(
        tmp_path / "logs.turso",
        embedding_provider=FakeEmbeddingProvider(),
    )
    legacy_line = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 INFO lens.runtime: provider bridge legacy chunk",
        seen_at="2026-06-30T10:00:09Z",
    )
    store.ingest_lines("lens", [legacy_line], chunk_lines([legacy_line]))
    store.embed_pending_chunks(limit=20)

    result = store.semantic_search(
        query="half vector",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=10,
    )

    assert result.hits
    assert "provider bridge legacy chunk" in result.hits[0].chunk.text
    assert result.fallback_scope == "unscoped_legacy"


def test_semantic_fallback_lines_do_not_include_tagged_overlapping_lines(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.setattr(log_index, "_import_turso", lambda: _FakeTurso())
    store = LogIndexStore(
        tmp_path / "logs.turso",
        embedding_provider=FakeEmbeddingProvider(),
    )
    legacy_line = parse_log_line_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        100,
        "2026-06-30 10:00:01,000 INFO lens.runtime: provider bridge legacy chunk",
        seen_at="2026-06-30T10:00:09Z",
    )
    foreign_line = _line("provider bridge foreign overlap", 1, "s2")
    store.ingest_lines(
        "lens",
        [legacy_line, foreign_line],
        chunk_lines([legacy_line, foreign_line]),
    )
    store.embed_pending_chunks(limit=20)

    result = store.semantic_search(
        query="half vector",
        scope="current_session",
        session_id="s1",
        source="all",
        limit=10,
    )

    assert result.hits
    assert [line.message for line in result.hits[0].lines] == [legacy_line.message]


def test_stores_deterministically_close_every_sqlite_connection(monkeypatch, tmp_path: Path):
    """T-610: LogIndexStore, SessionUiCache, SessionEventStore, and DisplayShapeStore
    must close every sqlite3.Connection on method exit without relying on GC."""
    from lens.stores.display_shape import DisplayShapeStore
    from lens.stores.event_store import SessionEventStore
    from lens.stores.ui_cache import SessionUiCache

    opened = 0
    closed = 0
    real_connect = sqlite3.connect

    class TrackedConn:
        def __init__(self, inner):
            self._inner = inner
            self._closed = False

        def close(self):
            nonlocal closed
            if not self._closed:
                self._closed = True
                closed += 1
            return self._inner.close()

        def __enter__(self):
            self._inner.__enter__()
            return self

        def __exit__(self, exc_type, exc, tb):
            return self._inner.__exit__(exc_type, exc, tb)

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def __setattr__(self, name, value):
            if name in ("_inner", "_closed"):
                super().__setattr__(name, value)
            else:
                setattr(self._inner, name, value)

    def tracked_connect(*args, **kwargs):
        nonlocal opened
        opened += 1
        return TrackedConn(real_connect(*args, **kwargs))

    monkeypatch.setattr(sqlite3, "connect", tracked_connect)

    log_store = LogIndexStore(tmp_path / "logs.sqlite3")
    line = _line("close check", 1, "s1")
    log_store.ingest_lines("lens", [line], chunk_lines([line]))
    log_store.search(pattern="close", flags="", scope="workspace", session_id=None, source="all", limit=10)
    log_store.facets(scope="workspace", session_id=None, source="all")
    log_store.window(source_id="lens", line_number=1, before=2, after=2, scope="workspace", session_id=None)

    ui_cache = SessionUiCache(tmp_path / "ui.sqlite3")
    ui_cache.upsert_state("s1", active_surface="chat")
    ui_cache.get_state("s1")

    event_store = SessionEventStore(tmp_path / "events.sqlite3")
    event_store.append(session_id="s1", kind="turn.started", payload={"ok": True})
    event_store.list_after("s1")

    shape_store = DisplayShapeStore(tmp_path / "shape.sqlite3")
    shape_store.list_rows("s1", "rev1")
    shape_store.latest_revision("s1")

    assert opened >= 10
    assert closed == opened
