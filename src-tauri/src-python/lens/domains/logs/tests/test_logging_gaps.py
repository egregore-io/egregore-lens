"""Focused tests for, and Lens logging gaps."""
from __future__ import annotations

import asyncio
import json
import logging
import queue
import sqlite3
from pathlib import Path
from unittest.mock import patch
from urllib import error as urllib_error

from lens import electron_bridge
from lens.domains.board.attribution import ensure_board_schema, evaluate_branch_naming_conn
from lens.domains.logs.service import LogsService
from lens.schemas.logs import (
    LogAppendInteractionsArgs,
    LogAppendPerfMarksArgs,
    LogInteractionEntryDto,
    LogPerfMarkDto,
)
from lens.stores.log_index import LogIndexStore
from lens.trace_context import (
    _NexusLogsForwarder,
    emit_lens_nexus_event,
    flush_nexus_logs_db_forwarder,
)


def test_emit_lens_nexus_event_posts_to_gateway_without_touching_logs_db(tmp_path: Path) -> None:
    logs_root = tmp_path / "lens-logs"
    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir(parents=True, exist_ok=True)
    received: list[tuple[str, dict[str, str], dict]] = []
    tokens = ["nx_sys_stale_tok", "nx_sys_fresh_tok"]

    class _FakeResp:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    def fake_open(req, timeout=1.5):  # noqa: ARG001
        hdrs = {k.lower(): v for k, v in req.header_items()}
        body = json.loads(req.data.decode("utf-8"))
        received.append((req.full_url, hdrs, body))
        if hdrs.get("x-nexus-program-token") == "nx_sys_stale_tok":
            raise urllib_error.HTTPError(req.full_url, 401, "Unauthorized", {}, None)
        return _FakeResp()

    def fake_token(
        origin: str, *, nexus_home: Path, force_refresh: bool = False, denied_token: str | None = None
    ) -> str:  # noqa: ARG001
        assert origin == "http://127.0.0.1:4100"
        assert denied_token == (tokens[0] if force_refresh else None)
        return tokens[1] if force_refresh else tokens[0]

    with (
        patch("lens.trace_context.gateway_token", side_effect=fake_token),
        patch("lens.trace_context._NO_PROXY_OPENER.open", side_effect=fake_open),
    ):
        emit_lens_nexus_event(
            event="lens.delivery.transition",
            summary="delivery init -> sending Bearer secret_abc123456",
            level="info",
            component="lens.delivery",
            outcome="ok",
            trace_id="tr_lens_unified_01",
            agent="researcher",
            session_id="s_test_1",
            client_message_id="cmsg_42",
            duration_ms=17,
            data={"api_key": "sk-1234567890abcdef", "fromState": "init", "toState": "sending"},
            logs_root=logs_root,
            nexus_home=nexus_home,
            nexus_gateway_url="http://127.0.0.1:4100",
        )
        flush_nexus_logs_db_forwarder()

    # Lens must NEVER directly create or open Nexus's logs.db (owner-only).
    assert not (nexus_home / "logs" / "logs.db").exists()
    # First POST hit 401 with stale token; forwarder refreshed token and succeeded on retry.
    assert len(received) == 2
    assert received[0][1].get("x-nexus-program-token") == "nx_sys_stale_tok"
    url, headers, payload = received[1]
    assert url == "http://127.0.0.1:4100/api/v1/logs"
    assert headers.get("x-nexus-program-token") == "nx_sys_fresh_tok"
    records = payload["records"]
    assert len(records) == 1
    rec = records[0]
    assert rec["component"] == "lens.delivery"
    assert rec["event"] == "lens.delivery.transition"
    assert "secret_abc123456" not in rec["summary"]
    assert rec["outcome"] == "ok"
    assert rec["trace_id"] == "tr_lens_unified_01"
    assert rec["agent"] == "researcher"
    assert rec["session_id"] == "s_test_1"
    assert rec["client_message_id"] == "cmsg_42"
    assert rec["duration_ms"] == 17
    assert rec["data"]["api_key"] == "[REDACTED]"


def test_forwarder_spools_when_gateway_unavailable_or_queue_full(tmp_path: Path) -> None:
    logs_root = tmp_path / "lens-logs"
    nexus_home = tmp_path / "nexus-offline"
    nexus_home.mkdir(parents=True, exist_ok=True)

    # 1. Gateway unavailable -> falls back to spool-lens.jsonl, never creates logs.db.
    emit_lens_nexus_event(
        event="lens.offline.test",
        summary="gateway down",
        level="warn",
        component="lens.ui",
        trace_id="tr_offline_1",
        logs_root=logs_root,
        nexus_home=nexus_home,
        nexus_gateway_url="http://127.0.0.1:1",
    )
    flush_nexus_logs_db_forwarder()
    spool_path = nexus_home / "logs" / "spool-lens.jsonl"
    assert not (nexus_home / "logs" / "logs.db").exists()
    assert spool_path.is_file()
    lines = [json.loads(line) for line in spool_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert any(row["event"] == "lens.offline.test" for row in lines)

    # 2. Full queue + warn/error appends directly to spool without calling HTTP/SQLite synchronously.
    full_home = tmp_path / "nexus-full"
    fwd = _NexusLogsForwarder()
    fwd._queue = queue.Queue(maxsize=1)
    fwd._queue.put_nowait((full_home, None, {"event": "placeholder"}))
    with patch.object(fwd, "_ensure_started"), patch("lens.trace_context._deliver_records_to_nexus") as deliver_mock:
        fwd.enqueue(full_home, {"event": "lens.full.warn", "level": "error", "summary": "ring full"})
    deliver_mock.assert_not_called()
    full_spool = full_home / "logs" / "spool-lens.jsonl"
    assert full_spool.is_file()
    assert "lens.full.warn" in full_spool.read_text(encoding="utf-8")


def test_forwarding_drops_clicked_element_text_and_session_titles(tmp_path: Path) -> None:
    logs_root = tmp_path / "logs"
    logs_root.mkdir(parents=True, exist_ok=True)
    service = LogsService(
        logs_root=logs_root,
        store=LogIndexStore(tmp_path / "cache" / "logs.sqlite3", embedding_configured=False),
    )
    entry = LogInteractionEntryDto(
        t=1700000000000,
        at="12:00:00.000",
        category="click",
        message="button",
        details={
            "tag": "button",
            "text": "Private chat message snippet should be dropped",
            "title": "Secret Session Title",
            "role": "button",
            "nested": {"text": "nested secret", "title": "nested title", "testid": "send-btn"},
        },
    )
    asyncio.run(service.append_interactions(LogAppendInteractionsArgs(entries=[entry]), object()))
    forwarded_lines = [
        json.loads(line)
        for line in (logs_root / "lens-nexus.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    ix_row = next(r for r in forwarded_lines if r["event"] == "lens.ui.interaction")
    serialized = json.dumps(ix_row)
    assert "Private chat message snippet" not in serialized
    assert "Secret Session Title" not in serialized
    assert "nested secret" not in serialized
    assert "nested title" not in serialized
    assert ix_row["data"]["details"]["role"] == "button"
    assert ix_row["data"]["details"]["nested"]["testid"] == "send-btn"

    # log_bridge must also redact any [session-title] generated ... -> '...' payload.
    lens_logger = logging.getLogger("lens")
    prev_propagate = lens_logger.propagate
    from lens.log_bridge import _forward_python_log_to_nexus
    try:
        captured: list[dict] = []
        rec = logging.LogRecord(
            name="lens.domains.sessions.session_admin",
            level=logging.INFO,
            pathname="session_admin.py",
            lineno=358,
            msg="[session-title] generated s_123 -> 'Top Secret Project Plan'",
            args=(),
            exc_info=None,
        )
        with patch("lens.trace_context.emit_lens_nexus_event", side_effect=lambda **kw: captured.append(kw) or kw):
            _forward_python_log_to_nexus(rec, rec.getMessage())
        assert len(captured) == 1
        assert "Top Secret Project Plan" not in captured[0]["summary"]
        assert "[REDACTED_TITLE]" in captured[0]["summary"]
    finally:
        lens_logger.propagate = prev_propagate


def test_electron_bridge_logs_every_command_not_just_slow(tmp_path: Path) -> None:
    captured: list[dict] = []

    async def fake_dispatch(command: str, args: dict, handle: object) -> dict:
        return {"ok": True, "echo": command}

    def fake_emit(**kwargs):
        captured.append(kwargs)
        return kwargs

    with patch("lens.runtime.command.dispatch", side_effect=fake_dispatch), patch.object(
        electron_bridge, "emit_lens_nexus_event", side_effect=fake_emit
    ):
        resp = asyncio.run(
            electron_bridge._invoke_response(
                {"id": 7, "command": "projects.list", "args": {}, "traceId": "tr_fast_cmd_01"},
                electron_bridge.ElectronAppHandle(),
            )
        )

    assert resp["ok"] is True
    invoke_events = [e for e in captured if e.get("event") == "lens.bridge.invoke"]
    assert len(invoke_events) == 1
    assert invoke_events[0]["trace_id"] == "tr_fast_cmd_01"
    assert invoke_events[0]["component"] == "lens.bridge"
    assert invoke_events[0]["data"]["command"] == "projects.list"
    assert isinstance(invoke_events[0]["duration_ms"], int)


def test_append_perf_marks_accepts_responsiveness_kinds_and_forwards(tmp_path: Path) -> None:
    logs_root = tmp_path / "logs"
    logs_root.mkdir(parents=True, exist_ok=True)
    service = LogsService(
        logs_root=logs_root,
        store=LogIndexStore(tmp_path / "cache" / "logs.sqlite3", embedding_configured=False),
    )
    entries = [
        LogPerfMarkDto(
            ts_ms=1700000000000,
            kind="interaction_paint",
            duration_ms=24.5,
            target_ms=100.0,
            within_target=True,
            source="phone",
            renderer="web",
            trace_id="tr_perf_1",
            details={"trigger": "click", "role": "button"},
        ),
        LogPerfMarkDto(
            ts_ms=1700000001000,
            kind="pane_first_paint",
            duration_ms=145.0,
            target_ms=300.0,
            within_target=True,
            source="desktop",
            renderer="electron",
            trace_id="tr_perf_2",
            details={"pane": "nerve-center"},
        ),
        LogPerfMarkDto(
            ts_ms=1700000002000,
            kind="ui_stall",
            duration_ms=88.0,
            target_ms=50.0,
            within_target=False,
            source="desktop",
            renderer="electron",
            trace_id="tr_perf_3",
        ),
    ]
    res = asyncio.run(service.append_perf_marks(LogAppendPerfMarksArgs(entries=entries), object()))
    assert res.appended == 3
    lines = [
        json.loads(line)
        for line in (logs_root / "lens-nexus.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    events = {row["event"]: row for row in lines}
    assert "lens.perf.interaction_paint" in events
    assert "lens.perf.pane_first_paint" in events
    assert "lens.perf.ui_stall" in events
    assert events["lens.perf.interaction_paint"]["trace_id"] == "tr_perf_1"
    assert events["lens.perf.ui_stall"]["level"] == "warn"


def test_branch_naming_routes_to_log_bridge_and_deduplicates_inbox_dms(tmp_path: Path) -> None:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    ensure_board_schema(conn)
    captured: list[dict] = []

    def fake_emit(**kwargs):
        captured.append(kwargs)
        return kwargs

    with patch("lens.trace_context.emit_lens_nexus_event", side_effect=fake_emit):
        first = evaluate_branch_naming_conn(
            conn,
            branch="int/lens-batch-v11-researcher",
            session_id="s_1",
            ticket_id="item_1",
            ticket_ref="T-86",
            agent_id="researcher",
            agent_name="researcher",
            now_ms=1_000_000,
        )
        # Advance past reminder rate-limit window (e.g. +24h) for the same non-conforming branch.
        second = evaluate_branch_naming_conn(
            conn,
            branch="int/lens-batch-v11-researcher",
            session_id="s_1",
            ticket_id="item_1",
            ticket_ref="T-86",
            agent_id="researcher",
            agent_name="researcher",
            now_ms=1_000_000 + 86_400_000,
        )

    assert first is not None and second is not None
    # Both evaluations emitted structured log bridge events into logs.db (no volume cut).
    assert len([e for e in captured if e.get("event") == "lens.board.branch_naming"]) == 2
    # But board_inbox_messages only stores ONE DM per (recipient, branch) instead of repeating forever.
    inbox_rows = conn.execute(
        "SELECT topic, recipient_id, delivery_key FROM board_inbox_messages WHERE topic = 'branch_naming'"
    ).fetchall()
    assert len(inbox_rows) == 1
    assert inbox_rows[0]["delivery_key"] == "r1:researcher:int/lens-batch-v11-researcher"


def test_emit_lens_nexus_event_mints_trace_id_for_background_events(tmp_path: Path) -> None:
    """Background board/memory/backend log events without an invoke trace still get a trace_id."""
    from lens.trace_context import emit_lens_nexus_event

    rec_board = emit_lens_nexus_event(
        event="lens.board.tick",
        summary="board tick",
        component="lens.board",
        logs_root=tmp_path,
    )
    rec_mem = emit_lens_nexus_event(
        event="lens.memory.hygiene_tick",
        summary="memory hygiene",
        component="lens.memory",
        logs_root=tmp_path,
    )
    rec_backend = emit_lens_nexus_event(
        event="lens.backend.log",
        summary="backend startup",
        component="lens.backend",
        logs_root=tmp_path,
    )
    for rec in (rec_board, rec_mem, rec_backend):
        assert isinstance(rec.get("trace_id"), str) and rec["trace_id"].startswith("tr_")


def test_bridge_invoke_error_populates_structured_error_and_component(tmp_path: Path) -> None:
    """lens.bridge.invoke_error carries structured error dict (non-null error_json) and component."""
    from lens import electron_bridge

    captured: list[dict[str, object]] = []

    async def boom(_command: str, _args: dict[str, object], _handle: object) -> object:
        raise RuntimeError("synthetic boom")

    with (
        patch("lens.runtime.command.dispatch", side_effect=boom),
        patch.object(
            electron_bridge,
            "emit_lens_nexus_event",
            side_effect=lambda **kw: captured.append(kw) or kw,
        ),
    ):
        resp = asyncio.run(
            electron_bridge._invoke_response(
                {"id": "req_err_1", "command": "demo.fail", "args": {}, "traceId": "tr_err_01"},
                electron_bridge.ElectronAppHandle(),
            )
        )

    assert resp["ok"] is False
    err_events = [e for e in captured if e.get("event") == "lens.bridge.invoke_error"]
    assert len(err_events) == 1
    ev = err_events[0]
    assert ev["component"] == "lens.bridge"
    assert ev["trace_id"] == "tr_err_01"
    assert isinstance(ev.get("error"), dict)
    assert ev["error"]["kind"] == "RuntimeError"
    assert "synthetic boom" in ev["error"]["message"]

