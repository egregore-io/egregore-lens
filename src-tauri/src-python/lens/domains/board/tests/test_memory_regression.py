"""Focused regression tests for T-1874 Lens memory budget fixes."""
from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from lens.domains.logs import embeddings
from lens.domains.projects import ticket_search_index as tsi
from lens.runtime import memory_trim
from lens.stores import scaffold_cache as sc


def test_ticket_search_idle_cache_eviction_and_clean_scheduler_tick(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setenv("LENS_TICKET_SEARCH_DISABLE_VECTOR", "1")
    tsi._CACHE_BY_DB.clear()
    tsi._DIRTY_BY_DB.clear()

    # Create a minimal board DB with 1 item.
    conn = sc._connect_ui_cache_db()
    try:
        item_json = json.dumps({"id": "item_1", "title": "Memory budget regression", "status": "todo", "priority": "high"})
        conn.execute(
            "INSERT INTO action_items (id, title, status, priority, created_at, updated_at, status_changed_at, item_json) "
            "VALUES ('item_1', 'Memory budget regression', 'todo', 'high', 1000, 1000, 1000, ?)",
            (item_json,),
        )
        conn.commit()
    finally:
        conn.close()

    # 1. Background scheduler_tick builds the derived index WITHOUT pinning _CACHE_BY_DB in RAM.
    res1 = tsi.scheduler_tick()
    assert res1["indexed"] == 1
    assert len(tsi._CACHE_BY_DB) == 0

    # 2. Second scheduler_tick hits the SQLite-only fast path without hydrating _get_or_sync_index.
    with patch.object(tsi, "_get_or_sync_index", side_effect=AssertionError("should not hydrate on clean tick")):
        res2 = tsi.scheduler_tick()
    assert res2["indexed"] == 1
    assert len(tsi._CACHE_BY_DB) == 0

    # 3. Interactive search DOES populate _CACHE_BY_DB for fast repeated queries,
    #    and evict_idle_ticket_search_caches() releases it once idle TTL elapses.
    conn = sc._connect_ui_cache_db()
    try:
        search_res = tsi.search_tickets_in_conn(conn, query="memory budget")
    finally:
        conn.close()
    assert search_res.total == 1
    assert len(tsi._CACHE_BY_DB) == 1

    now = time.monotonic()
    emitted: list[dict] = []
    with patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: emitted.append(kw) or kw):
        assert tsi.evict_idle_ticket_search_caches(max_idle_s=180.0, now_monotonic=now + 60.0) == 0
        assert len(tsi._CACHE_BY_DB) == 1
        assert tsi.evict_idle_ticket_search_caches(max_idle_s=180.0, now_monotonic=now + 200.0) == 1
        assert len(tsi._CACHE_BY_DB) == 0
    assert any(e["event"] == "lens.memory.ticket_search_cache_evicted" and e["data"]["evicted_count"] == 1 for e in emitted)


def test_onnx_worker_idle_timeout_and_rss_trim_threshold() -> None:
    assert embeddings._DEFAULT_WORKER_IDLE_SHUTDOWN_S <= 20.0
    assert memory_trim.DEFAULT_RSS_TRIM_THRESHOLD_MB <= 140.0


def test_codex_speech_disables_user_mcp_servers_without_replacing_codex_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys

    plugins_root = Path(__file__).resolve().parents[6] / "plugins" / "lens.nexus"
    if str(plugins_root) not in sys.path:
        sys.path.insert(0, str(plugins_root))
    from lens_nexus_plugin import codex_speech

    fake_home = tmp_path / "user-codex"
    fake_home.mkdir()
    (fake_home / "config.toml").write_text(
        '[mcp_servers.lens]\ncommand = "lens-mcp"\n'
        '[mcp_servers.agents-ui]\ncommand = "agents-ui"\n'
        '[mcp_servers.node_repl.env]\nFOO = "1"\n'
        '[mcp_servers."quoted.dot"]\ncommand = "qd"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("CODEX_HOME", str(fake_home))

    override, disabled_servers = codex_speech._disable_mcp_servers_override()
    assert override == (
        'mcp_servers={"agents-ui"={enabled=false},"lens"={enabled=false},'
        '"node_repl"={enabled=false},"quoted.dot"={enabled=false}}'
    )
    assert disabled_servers == ["agents-ui", "lens", "node_repl", "quoted.dot"]
    # Real CODEX_HOME stays intact so Codex owns auth.json refreshes directly.
    env = codex_speech._env()
    assert env["CODEX_HOME"] == str(fake_home)

    # Structured log emitted for the MCP disable override without leaking auth/secrets.
    emitted: list[dict] = []
    with patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: emitted.append(kw) or kw):
        codex_speech._emit_mcp_override_log(disabled_servers)
    assert any(
        e["event"] == "lens.speech.codex_mcp_override"
        and e["data"]["disabled_mcp_server_count"] == 4
        for e in emitted
    )


def test_mcp_server_lazy_logs_and_single_plugin_load_avoid_full_boot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lens.mcp import server as mcp_server
    from lens.plugin import loader as plugin_loader

    monkeypatch.setattr(mcp_server, "_SERVICES_READY", False)
    monkeypatch.setattr(mcp_server, "_PLUGINS_READY", False)
    monkeypatch.setattr(mcp_server, "_CONSTRUCTED_DOMAINS", set())
    monkeypatch.setattr(mcp_server, "_LOADED_PLUGIN_IDS", set())

    # 1. Reachable logs.* MCP command constructs only LogsService without full boot.
    with patch.object(mcp_server, "_ensure_services", side_effect=AssertionError("must not boot all services")):
        mcp_server._ensure_command_service("logs.sources", {})
        assert mcp_server._CONSTRUCTED_DOMAINS == {"logs"}

    # 2. Plugin MCP tool lookup loads only the owning plugin via _load_one, not load_bundled_plugins().
    loaded_dirs: list[str] = []

    def fake_load_one(plugin_dir: Path, *_args, **_kwargs):
        loaded_dirs.append(plugin_dir.name)

    with (
        patch.object(mcp_server, "_ensure_services", side_effect=AssertionError("must not boot all services")),
        patch.object(plugin_loader, "load_bundled_plugins", side_effect=AssertionError("must not load all plugins")),
        patch.object(plugin_loader, "_load_one", side_effect=fake_load_one),
    ):
        mcp_server._ensure_plugin_tools("action_board__list_items")
    assert loaded_dirs == ["lens.action-board"]
    assert "lens.action-board" in mcp_server._LOADED_PLUGIN_IDS
    assert mcp_server._PLUGINS_READY is False


def test_onnx_worker_close_and_periodic_hygiene_emit_structured_logs() -> None:
    import asyncio
    from unittest.mock import MagicMock
    from lens import electron_bridge

    # 1. ONNX worker close emits structured event with pid and reason.
    worker = embeddings._PersistentOnnxWorker("/bin/false", Path("/tmp"))
    fake_proc = MagicMock()
    fake_proc.pid = 424242
    fake_proc.stdin = MagicMock()
    worker._proc = fake_proc
    emitted: list[dict] = []
    with (
        patch.dict(embeddings._WORKERS, {("/bin/false", "/tmp"): worker}, clear=True),
        patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: emitted.append(kw) or kw),
    ):
        assert embeddings.close_onnx_workers(reason="scheduler_catchup_complete") == 1
    assert any(
        e["event"] == "lens.memory.onnx_worker_closed"
        and e["data"] == {"pid": 424242, "reason": "scheduler_catchup_complete"}
        for e in emitted
    )

    # 2. Periodic memory hygiene logs both success ticks and errors instead of swallowing them.
    hygiene_events: list[dict] = []
    with (
        patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: hygiene_events.append(kw) or kw),
        patch("lens.runtime.memory_trim.maybe_trim_allocator_if_rss_high", return_value=True),
    ):
        res_ok = asyncio.run(electron_bridge._run_memory_hygiene_tick())
    assert res_ok["allocator_trimmed"] is True
    assert any(
        e["event"] == "lens.memory.hygiene_tick" and e["outcome"] == "ok" and e["data"]["allocator_trimmed"] is True
        for e in hygiene_events
    )

    hygiene_events.clear()
    with (
        patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: hygiene_events.append(kw) or kw),
        patch("lens.runtime.memory_trim.maybe_trim_allocator_if_rss_high", side_effect=RuntimeError("boom")),
    ):
        res_err = asyncio.run(electron_bridge._run_memory_hygiene_tick())
    assert "RuntimeError: boom" in res_err["error"]
    assert any(
        e["event"] == "lens.memory.hygiene_tick" and e["outcome"] == "fail" and "boom" in (e.get("error") or "")
        for e in hygiene_events
    )
