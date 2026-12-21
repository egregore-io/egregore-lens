from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import sqlite3

from lens.domains.logs.service import LogsService, _append_ndjson
from lens.domains.profiles.projection import _profile_trace as projection_profile_trace
from lens.domains.profiles.trace import profile_trace
from lens.schemas import (
    LogColumnFilters,
    LogFacetArgs,
    LogIngestArgs,
    LogRendererEventDto,
    LogSearchArgs,
)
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


def _create_nexus_db(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE log_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            v INTEGER NOT NULL DEFAULT 1,
            ts_ms INTEGER NOT NULL,
            ts TEXT NOT NULL,
            level TEXT NOT NULL,
            level_rank INTEGER NOT NULL DEFAULT 20,
            component TEXT NOT NULL,
            event TEXT NOT NULL,
            summary TEXT NOT NULL,
            outcome TEXT,
            trace_id TEXT,
            node TEXT NOT NULL,
            agent TEXT,
            session_id TEXT,
            client_message_id TEXT,
            duration_ms INTEGER,
            error_json TEXT,
            data_json TEXT
        );
        """
    )
    conn.execute(
        """
        INSERT INTO log_events (
            v, ts_ms, ts, level, level_rank, component, event, summary,
            outcome, trace_id, node, agent, session_id, client_message_id,
            duration_ms, error_json, data_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            1,
            1_797_400_010_000,
            "2026-12-16T11:00:10.000Z",
            "error",
            40,
            "gateway",
            "delivery.retry",
            "gateway retried delivery",
            "retry",
            "tr_unified_1",
            "node-a",
            "validator",
            None,
            None,
            15,
            None,
            None,
        ),
    )
    conn.commit()
    conn.close()


def test_sources_omits_dead_renderer_and_python_bridge_placeholders(tmp_path: Path):
    service = LogsService(
        logs_root=tmp_path / "logs",
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=LogIndexStore(tmp_path / "cache" / "logs.sqlite3"),
    )

    result = _run(service.sources(_FakeHandle()))
    ids = {source.id for source in result.sources}

    assert "renderer" not in ids
    assert "python_bridge" not in ids
    assert "lens-renderer" in ids
    assert "lens_nexus" in ids
    assert "lens_nexus_chat" in ids
    assert "nexus" in ids


def test_unified_all_search_and_facets_include_nexus_logs_db(tmp_path: Path, monkeypatch):
    nexus_home = tmp_path / "nexus-home"
    _create_nexus_db(nexus_home / "logs" / "logs.db")
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))

    logs_root = tmp_path / "logs"
    logs_root.mkdir(parents=True)
    (logs_root / "lens-renderer.ndjson").write_text(
        json.dumps(
            {
                "timestamp": "2026-12-16T11:00:05.000Z",
                "level": "WARN",
                "component": "lens.renderer",
                "message": "renderer warning event",
            }
        )
        + "\n",
        encoding="utf-8",
    )

    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
        egregore_root=tmp_path / "egregore",
        store=LogIndexStore(tmp_path / "cache" / "logs.sqlite3"),
    )

    _run(service.ingest(LogIngestArgs(source="all"), _FakeHandle()))

    search = _run(
        service.search(
            LogSearchArgs(pattern="", source="all", scope="all", limit=10),
            _FakeHandle(),
        )
    )
    sources_seen = [line.source_id for line in search.lines]
    assert "nexus" in sources_seen
    assert "lens-renderer" in sources_seen
    # Newest-first ordering puts the 11:00:10Z Nexus row before 11:00:05Z renderer row
    assert search.lines[0].source_id == "nexus"
    assert search.lines[0].trace_id == "tr_unified_1"

    # Filtering to a non-nexus source excludes nexus rows
    only_renderer = _run(
        service.search(
            LogSearchArgs(
                pattern="",
                source="all",
                scope="all",
                limit=10,
                filters=LogColumnFilters(sources=["lens-renderer"]),
            ),
            _FakeHandle(),
        )
    )
    assert [line.source_id for line in only_renderer.lines] == ["lens-renderer"]

    facets = _run(service.facets(LogFacetArgs(source="all", scope="all"), _FakeHandle()))
    assert "nexus" in facets.sources
    assert "lens-renderer" in facets.sources
    assert "validator" in facets.agents
    assert "delivery.retry" in facets.events
    assert "retry" in facets.outcomes


def test_append_ndjson_rotates_files_above_threshold(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("LENS_LOG_ROTATE_BYTES", "1024")
    target = tmp_path / "lens-renderer.ndjson"
    big_entry = LogRendererEventDto(
        t=1_797_400_000_000,
        level="INFO",
        component="lens.renderer",
        message="x" * 1200,
    )

    _append_ndjson(target, [big_entry], "RENDERER")
    assert target.is_file()
    assert not target.with_name(f"{target.name}.1").exists()

    _append_ndjson(target, [big_entry], "RENDERER")
    assert target.is_file()
    assert target.with_name(f"{target.name}.1").is_file()


def test_lens_profile_trace_is_silent_by_default_and_debug_when_enabled(
    monkeypatch, caplog
):
    monkeypatch.delenv("LENS_PROFILE_TRACE", raising=False)
    with caplog.at_level(logging.DEBUG):
        profile_trace("load_profile", slug="default")
        projection_profile_trace("project_profile", slug="default")
    assert caplog.records == []

    monkeypatch.setenv("LENS_PROFILE_TRACE", "1")
    with caplog.at_level(logging.DEBUG):
        profile_trace("load_profile", slug="default")
        projection_profile_trace("project_profile", slug="default")
    assert len(caplog.records) == 2
    assert all(record.levelno == logging.DEBUG for record in caplog.records)
    assert all("[profiles:trace]" in record.message for record in caplog.records)
