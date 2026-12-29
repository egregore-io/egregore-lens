"""verify ObserveReader rotates immediately onto a refreshed bearer without sleeping."""

from __future__ import annotations

import asyncio
import threading
import pytest

from lens_nexus_plugin.projections.observe import ObserveReader, _FatalAuthError


def _watch_reader_sleep(monkeypatch):
    # Other observer threads share asyncio. Keep their clocks running and
    # record only backoff from the task driving this reader.
    task = asyncio.current_task()
    sleep = asyncio.sleep
    calls = []

    async def watch(delay, result=None):
        if asyncio.current_task() is task:
            calls.append(delay)
        return await sleep(delay, result)

    monkeypatch.setattr(asyncio, "sleep", watch)
    return calls


@pytest.mark.asyncio
async def test_fatal_auth_error_rotates_immediately_when_headers_already_refreshed(monkeypatch):
    reader = ObserveReader.__new__(ObserveReader)
    reader.name = "Stylist"
    reader._stop = threading.Event()
    reader._headers = {"Authorization": "Bearer fresh-token-2"}
    reader._last_connect_bearer = "stale-token-1"
    reader.live = True

    auth_errors: list[str | None] = []
    reader.set_on_auth_error(lambda bearer: auth_errors.append(bearer))

    calls = 0

    async def fake_run_ws_once():
        nonlocal calls
        calls += 1
        if calls == 1:
            reader._last_connect_bearer = "stale-token-1"
            raise _FatalAuthError("observe queue lane failed for Stylist (events): invalid bearer token")
        reader._stop.set()

    monkeypatch.setattr(reader, "_run_ws_once", fake_run_ws_once)
    sleep_calls = _watch_reader_sleep(monkeypatch)

    await reader._run_live_connections()

    assert calls == 2
    assert auth_errors == []
    assert sleep_calls == []


@pytest.mark.asyncio
async def test_fatal_auth_error_wakes_backoff_when_new_bearer_arrives(monkeypatch):
    reader = ObserveReader.__new__(ObserveReader)
    reader.name = "Stylist"
    reader._stop = threading.Event()
    reader._headers = {"Authorization": "Bearer stale-token-1"}
    reader._last_connect_bearer = "stale-token-1"
    reader.live = True

    auth_errors: list[str | None] = []

    def on_auth_error(bearer: str | None) -> None:
        auth_errors.append(bearer)
        # Simulate proactive/auth-error callback updating headers immediately.
        reader._headers = {"Authorization": "Bearer fresh-token-2"}

    reader.set_on_auth_error(on_auth_error)

    calls = 0

    async def fake_run_ws_once():
        nonlocal calls
        calls += 1
        if calls == 1:
            reader._last_connect_bearer = "stale-token-1"
            raise _FatalAuthError("observe queue lane failed for Stylist (events): invalid bearer token")
        reader._stop.set()

    monkeypatch.setattr(reader, "_run_ws_once", fake_run_ws_once)
    sleep_calls = _watch_reader_sleep(monkeypatch)

    await reader._run_live_connections()

    assert calls == 2
    assert auth_errors == ["stale-token-1"]
    assert sleep_calls == []


def test_lens_nexus_chat_source_registered_and_receives_chat_events(tmp_path):
    from lens.domains.logs.service import LogsService
    from lens.trace_context import (
        LENS_NEXUS_CHAT_COMPONENT,
        LENS_NEXUS_CHAT_LOG_FILE,
        emit_lens_nexus_event,
    )

    logs_root = tmp_path / "logs"
    cache_root = tmp_path / "cache"
    emit_lens_nexus_event(
        event="chat.observe.reattach",
        summary="observe websocket for Stylist reattaching without cursor",
        level="warn",
        component=LENS_NEXUS_CHAT_COMPONENT,
        outcome="held",
        agent="Stylist",
        session_id="s_stylist",
        data={"reason": "cursor_rejected"},
        logs_root=logs_root,
    )
    chat_file = logs_root / LENS_NEXUS_CHAT_LOG_FILE
    assert chat_file.is_file()
    service = LogsService(logs_root=logs_root, cache_root=cache_root)
    source_ids = [s.id for s in service._sources()]
    assert "lens_nexus_chat" in source_ids
    lines = service._read_source_lines(
        next(s for s in service._sources() if s.id == "lens_nexus_chat"),
        65536,
    )
    assert len(lines) == 1
    assert lines[0].component == "lens.nexus.chat"
    assert lines[0].agent_id == "Stylist"
    assert lines[0].session_id == "s_stylist"


@pytest.mark.asyncio
async def test_bearer_refresh_logs_both_auth_error_and_proactive_and_cross_thread_arms(monkeypatch):
    import threading
    from lens_nexus_plugin.backend import NexusBackend, RecordingAuthScope
    from lens import trace_context

    emitted: list[dict] = []

    def fake_emit(**kwargs):
        emitted.append(kwargs)

    monkeypatch.setattr(trace_context, "emit_lens_nexus_event", fake_emit)

    backend = NexusBackend.__new__(NexusBackend)
    scope = RecordingAuthScope(gateway="http://127.0.0.1:4100", source="local", generation="gen-1")
    backend._session_source_generation = "gen-1"
    backend._control_auth_stopped = False
    backend._control_scope = scope
    backend._control_auth_refresh_lock = threading.Lock()
    backend._control_auth_refresh_inflight = False
    backend._control_auth_proactive_timer = None
    backend._control_auth_loop = asyncio.get_running_loop()
    import types
    backend._control_auth = types.SimpleNamespace(
        bearer=lambda _s: "stale-bearer",
        expires_at=lambda _s: 1_000_000_300_000,
        _now_ms=lambda: 1_000_000_000_000,
    )
    backend._last_control_bearer = (scope, "stale-bearer")
    backend._has_explicit_credentials = lambda *_args: False

    async def fake_scope():
        return scope

    async def fake_ensure(_pair, *, force_refresh=False):
        assert force_refresh is True

    backend._recording_auth_scope = fake_scope
    backend._ensure_local_operator_auth = fake_ensure

    await backend._refresh_local_operator_auth_after_reject("http://127.0.0.1:4100", "stale-bearer", "gen-1")
    await backend._proactive_refresh_local_operator_auth(scope, "gen-1")

    triggers = [(e["event"], e["outcome"], e["data"]["trigger"]) for e in emitted]
    assert triggers == [
        ("chat.auth.bearer_refresh", "ok", "auth_error"),
        ("chat.auth.bearer_refresh", "ok", "proactive"),
    ]

    # Verify cross-thread _schedule_proactive_control_auth_refresh arms timer on the stored loop.
    armed_from_worker: list[bool] = []
    done = threading.Event()

    def worker():
        backend._schedule_proactive_control_auth_refresh(scope)
        armed_from_worker.append(True)
        done.set()

    t = threading.Thread(target=worker)
    t.start()
    done.wait(timeout=2)
    t.join(timeout=2)
    await asyncio.sleep(0.05)
    assert armed_from_worker == [True]
    assert backend._control_auth_proactive_timer is not None
    backend._cancel_proactive_control_auth_refresh()


