from __future__ import annotations

import errno
import logging
from pathlib import Path
import socket
import subprocess
import sys

from lens.bus import nudge as bus_nudge
from lens.domains.board import attribution as board_attribution
from lens.domains.board import store as board_store
from lens.domains.projects import repo_commits, repo_symbols
from lens.schemas.projects import ProjectResolveCommitsArgs, ProjectSymbolQuery


def test_attribution_spool_logs_malformed_json_lines(tmp_path: Path, caplog):
    spool_dir = tmp_path / "spool"
    spool_dir.mkdir(parents=True)
    (spool_dir / "events.jsonl").write_text("{not-valid-json\n", encoding="utf-8")

    with caplog.at_level(logging.WARNING):
        result = board_attribution.drain_attribution_spool(spool_dir=spool_dir)

    assert result["errors"] == 1
    assert any(
        "[board.attribution.spool_ingest_failed]" in rec.message
        for rec in caplog.records
    )


def test_batch_project_active_reviews_logs_sqlite_error(caplog):
    class _BrokenConn:
        def execute(self, *args, **kwargs):
            raise RuntimeError("database disk image is malformed")

    with caplog.at_level(logging.ERROR):
        result = board_store.batch_project_active_reviews_conn(_BrokenConn())

    assert result == {}
    assert any(
        "[board.reviews.batch_project_failed]" in rec.message
        for rec in caplog.records
    )


def test_repo_commits_logs_resolution_error(monkeypatch, caplog):
    def _boom(*args, **kwargs):
        raise OSError("git executable missing")

    monkeypatch.setattr(repo_commits, "_repos", _boom)

    with caplog.at_level(logging.WARNING):
        res = repo_commits.resolve_commits(
            ProjectResolveCommitsArgs(project_id="proj-1", prefixes=["deadbeef"])
        )

    assert res.commits == []
    assert any(
        "[projects.repo_commits.resolve_failed]" in rec.message
        for rec in caplog.records
    )


def test_bus_nudge_stays_quiet_on_enoent_and_warns_on_other_oserror(
    tmp_path: Path, monkeypatch, caplog
):
    # Normal CLI-only ENOENT must not warn
    with caplog.at_level(logging.WARNING):
        ok = bus_nudge(tmp_path)
    assert ok is False
    assert not any("[bus.nudge.send_failed]" in rec.message for rec in caplog.records)

    class _PermDeniedSocket:
        def sendto(self, data, addr):
            raise OSError(errno.EACCES, "permission denied")

        def close(self):
            pass

    monkeypatch.setattr(socket, "socket", lambda *a, **kw: _PermDeniedSocket())
    with caplog.at_level(logging.WARNING):
        ok2 = bus_nudge(tmp_path)
    assert ok2 is False
    assert any("[bus.nudge.send_failed]" in rec.message for rec in caplog.records)


def test_loops_run_quietly_logs_basename_only_without_leaking_args(monkeypatch, caplog):
    plugin_root = Path(__file__).resolve().parents[6] / "plugins" / "lens.nexus"
    if str(plugin_root) not in sys.path:
        sys.path.insert(0, str(plugin_root))
    from lens_nexus_plugin import nexus_loops_systemd

    def _timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(cmd=args[0], timeout=15)

    monkeypatch.setattr(subprocess, "run", _timeout)
    with caplog.at_level(logging.WARNING):
        proc = nexus_loops_systemd.run_quietly(["/usr/bin/nexus", "--token", "SECRET_VALUE_999"])

    assert proc.returncode == 127
    joined = "\n".join(rec.message for rec in caplog.records)
    assert "[loops.subprocess.failed]" in joined
    assert "prog=nexus" in joined
    assert "SECRET_VALUE_999" not in joined


def test_repo_symbols_timeout_with_empty_candidates_not_negatively_cached(
    tmp_path: Path, monkeypatch, caplog
):
    ws = repo_symbols.LinkedWorkspace(
        id="ws-1",
        kind="repo",
        label="repo",
        path=str(tmp_path),
        real=str(tmp_path),
        metadata={},
    )
    now = [100.0]

    def _fake_monotonic() -> float:
        return now[0]

    def _rg_none(*args, **kwargs):
        return None

    def _walk_timeout(*args, **kwargs):
        now[0] = 105.0
        return []

    monkeypatch.setattr(repo_symbols.time, "monotonic", _fake_monotonic)
    monkeypatch.setattr(repo_symbols, "_candidate_files_rg", _rg_none)
    monkeypatch.setattr(repo_symbols, "_walk_code_files", _walk_timeout)

    cache_key = ("proj-t1549-timeout", "MissingSymbol", "", "")
    with repo_symbols._CACHE_LOCK:
        repo_symbols._CACHE.pop(cache_key, None)

    with caplog.at_level(logging.WARNING):
        res = repo_symbols._resolve_one(
            "proj-t1549-timeout",
            [ws],
            ProjectSymbolQuery(name="MissingSymbol"),
            deadline=101.0,
        )

    assert res is None
    assert any(
        "[projects.repo_symbols.search_timeout]" in rec.message
        for rec in caplog.records
    )
    with repo_symbols._CACHE_LOCK:
        assert cache_key not in repo_symbols._CACHE


def test_portable_transport_stream_events_route_through_observability():
    plugin_root = Path(__file__).resolve().parents[6] / "plugins" / "lens.nexus"
    if str(plugin_root) not in sys.path:
        sys.path.insert(0, str(plugin_root))
    from lens_nexus.transport import hook_requests, observability, runtime_snapshots

    captured: list[dict] = []
    prev_injector = observability._trace_header_injector
    prev_emitter = observability._event_emitter
    try:
        observability.configure_transport_observability(
            inject_trace_header=prev_injector,
            emit_event=lambda **kw: captured.append(kw),
        )
        hook_requests._emit_stream_event(
            "stream.hook.dropped",
            "dropped hook frame",
            agent="engineer",
            session_id="s_1",
        )
        runtime_snapshots._emit_runtime_stream_event(
            "stream.runtime.reconnect",
            "reconnecting runtime stream",
            agent="engineer",
        )
    finally:
        observability.configure_transport_observability(
            inject_trace_header=prev_injector,
            emit_event=prev_emitter,
        )

    assert [e["event"] for e in captured] == [
        "stream.hook.dropped",
        "stream.runtime.reconnect",
    ]
    assert all(e["component"] == "lens.nexus.stream" for e in captured)
