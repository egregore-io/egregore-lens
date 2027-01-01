from __future__ import annotations

import asyncio
import subprocess
import sys
from types import SimpleNamespace
from typing import Any

import pytest

from lens import electron_bridge


def _run(coro):
    return asyncio.run(coro)


def test_launch_deadline_outlasts_http_without_extending_other_commands():
    scheduler = electron_bridge.InvokeScheduler(electron_bridge.ElectronAppHandle(), timeout_seconds=30)
    assert scheduler._deadline_seconds({"command": "nexus.agent_launch"}) == 105
    assert scheduler._deadline_seconds({"command": "nexus.members"}) == 30


def test_cancel_read_reclaims_queued_and_running_slots_without_cancelling_writes(monkeypatch) -> None:
    responses = []
    entered = asyncio.Event()
    cancelled = asyncio.Event()
    committed = asyncio.Event()
    commands = []

    async def handler(message, _handle):
        commands.append(message["id"])
        if message["id"] == 1:
            entered.set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancelled.set()
                raise
        if message["id"] == 3:
            await asyncio.sleep(0)
            committed.set()
        return {"type": "response", "id": message["id"], "ok": True, "result": None}

    async def exercise():
        scheduler = electron_bridge.InvokeScheduler(
            electron_bridge.ElectronAppHandle(), max_concurrency=1, max_queue=2, handler=handler,
        )
        read = {"command": "nexus.members", "cancellableRead": True}
        try:
            assert scheduler.submit({**read, "id": 1})
            await asyncio.wait_for(entered.wait(), 1)
            assert scheduler.submit({**read, "id": 2})
            assert scheduler.submit({"id": 3, "command": "nexus.dm", "args": {"cancellableRead": True}})
            scheduler.cancel_read(2)
            scheduler.cancel_read(3)
            assert scheduler.submit({**read, "id": 4})
            scheduler.cancel_read(1)
            scheduler.cancel_read(1)
            await asyncio.wait_for(scheduler._queue.join(), 1)
            assert cancelled.is_set() and committed.is_set()
            assert commands == [1, 3, 4]
        finally:
            await scheduler.close()

    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    _run(exercise())
    assert sorted((r["id"], r["ok"]) for r in responses) == [
        (1, False), (2, False), (3, True), (4, True),
    ]


def test_invoke_scheduler_rejects_queue_overflow(monkeypatch) -> None:
    responses: list[dict[str, Any]] = []
    entered = asyncio.Event()
    release = asyncio.Event()

    async def handler(message, _app_handle):
        entered.set()
        await release.wait()
        return {"type": "response", "id": message["id"], "ok": True, "result": None}

    async def exercise() -> None:
        scheduler = electron_bridge.InvokeScheduler(
            electron_bridge.ElectronAppHandle(),
            max_concurrency=1,
            max_queue=1,
            timeout_seconds=1,
            handler=handler,
        )
        scheduler.start()
        assert scheduler.submit({"id": 1, "command": "test.one"})
        await entered.wait()
        assert scheduler.submit({"id": 2, "command": "test.two"})
        assert not scheduler.submit({"id": 3, "command": "test.three"})
        release.set()
        await asyncio.sleep(0)
        await scheduler.close()

    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    _run(exercise())

    overflow = [response for response in responses if response.get("id") == 3]
    assert len(overflow) == 1
    assert overflow[0]["ok"] is False
    assert "queue capacity exceeded" in overflow[0]["error"]


def test_invoke_scheduler_reserves_headroom_and_prioritizes_writes_over_reads_and_telemetry(monkeypatch) -> None:
    responses: list[dict[str, Any]] = []
    executed: list[tuple[int, str]] = []
    entered = asyncio.Event()
    release = asyncio.Event()

    async def handler(message, _app_handle):
        executed.append((message["id"], message["command"]))
        if message["id"] == 1:
            entered.set()
            await release.wait()
        return {"type": "response", "id": message["id"], "ok": True, "result": None}

    async def exercise() -> None:
        # max_queue=8 -> telemetry cap = 4, write reserve = 4 (read cap = 4), total cap = 8.
        scheduler = electron_bridge.InvokeScheduler(
            electron_bridge.ElectronAppHandle(),
            max_concurrency=1,
            max_queue=8,
            timeout_seconds=5,
            handler=handler,
        )
        scheduler.start()
        try:
            assert scheduler.submit({"id": 1, "command": "projects.list_projects"})
            await asyncio.wait_for(entered.wait(), timeout=1)

            # Queue 2 telemetry entries and 2 reads (total queued = 4 == telemetry & read cap).
            assert scheduler.submit({"id": 2, "command": "logs.append_nexus_events"})
            assert scheduler.submit({"id": 3, "command": "logs.append_renderer_events"})
            assert scheduler.submit({"id": 4, "command": "projects.project_docs_list"})
            assert scheduler.submit({"id": 5, "command": "comments.threads_list"})

            # Further telemetry and reads are shed once non-write headroom is full,
            # leaving the reserved write slots open for interactive mutations.
            assert not scheduler.submit({"id": 6, "command": "logs.append_nexus_events"})
            assert not scheduler.submit({"id": 7, "command": "projects.project_doc_read"})

            # Interactive inline-comment and page writes are admitted into reserved slots.
            assert scheduler.submit({"id": 8, "command": "comments.thread_open"})
            assert scheduler.submit({"id": 9, "command": "comments.entry_append"})
            assert scheduler.submit({"id": 10, "command": "projects.plan_comments_add"})
            assert scheduler.submit({"id": 11, "command": "projects.project_doc_write"})

            # Total capacity (8) is still strictly bounded.
            assert not scheduler.submit({"id": 12, "command": "board.item_create"})

            release.set()
            await asyncio.wait_for(scheduler._queue.join(), timeout=2)
        finally:
            await scheduler.close()

    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    _run(exercise())

    # Writes execute FIFO ahead of queued reads, which execute FIFO ahead of telemetry.
    assert executed == [
        (1, "projects.list_projects"),
        (8, "comments.thread_open"),
        (9, "comments.entry_append"),
        (10, "projects.plan_comments_add"),
        (11, "projects.project_doc_write"),
        (4, "projects.project_docs_list"),
        (5, "comments.threads_list"),
        (2, "logs.append_nexus_events"),
        (3, "logs.append_renderer_events"),
    ]
    rejected_ids = sorted(r["id"] for r in responses if not r["ok"])
    assert rejected_ids == [6, 7, 12]


def test_priority_queue_admits_all_comment_and_page_mutations_at_192_queued_reads() -> None:
    queue = electron_bridge._PriorityInvokeQueue(maxsize=256)
    for i in range(192):
        queue.put_nowait(({"id": i, "command": "projects.project_doc_read"}, 0.0))

    with pytest.raises(asyncio.QueueFull):
        queue.put_nowait(({"id": 192, "command": "projects.project_doc_read"}, 0.0))

    mutations = [
        "comments.thread_open",
        "comments.review_note",
        "comments.review_open",
        "comments.review_suggestion_set_status",
        "projects.project_page_mark_read",
        "board.inbox_read",
    ]
    for offset, command in enumerate(mutations):
        assert electron_bridge._invoke_lane({"command": command}) == "write"
        queue.put_nowait(({"id": 200 + offset, "command": command}, 0.0))

    assert queue.qsize() == 192 + len(mutations)
    assert electron_bridge._invoke_lane({"command": "comments.review_content"}) == "read"
    assert electron_bridge._invoke_lane({"command": "projects.project_page_reads"}) == "read"
    assert electron_bridge._invoke_lane({"command": "logs.append_events"}) == "telemetry"


def test_construct_services_fast_warms_plugins_aggregate_last() -> None:
    from lens.runtime.app import construct_services_fast

    warmup_domains, _lazy_plugins = construct_services_fast()
    assert warmup_domains[-1] == "plugins"
    assert warmup_domains.index("projects") < warmup_domains.index("plugins")
    assert warmup_domains.index("comments") < warmup_domains.index("plugins")


def test_invoke_scheduler_times_out_with_terminal_response(monkeypatch) -> None:
    responses: list[dict[str, Any]] = []

    async def handler(_message, _app_handle):
        await asyncio.sleep(60)
        raise AssertionError("cancelled invoke must not finish")

    async def exercise() -> None:
        scheduler = electron_bridge.InvokeScheduler(
            electron_bridge.ElectronAppHandle(),
            max_concurrency=1,
            max_queue=1,
            timeout_seconds=0.01,
            handler=handler,
        )
        scheduler.start()
        assert scheduler.submit({"id": 7, "command": "nexus.observe_tail"})
        await asyncio.sleep(0.03)
        await scheduler.close()

    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    _run(exercise())

    terminal = [response for response in responses if response.get("id") == 7]
    assert len(terminal) == 1
    assert terminal[0]["ok"] is False
    assert "timed out after 0.01s" in terminal[0]["error"]


def test_handler_self_cancel_returns_error_and_worker_stays_alive(monkeypatch) -> None:
    responses: list[dict[str, Any]] = []
    finished = asyncio.Event()

    async def handler(message, _app_handle):
        if message["id"] == 1:
            asyncio.current_task().cancel()
            await asyncio.sleep(0)
        finished.set()
        return {
            "type": "response",
            "id": message["id"],
            "ok": True,
            "result": "second completed",
        }

    async def exercise() -> None:
        scheduler = electron_bridge.InvokeScheduler(
            electron_bridge.ElectronAppHandle(),
            max_concurrency=1,
            max_queue=2,
            timeout_seconds=1,
            handler=handler,
        )
        scheduler.start()
        assert scheduler.submit({"id": 1, "command": "test.cancel"})
        assert scheduler.submit({"id": 2, "command": "test.after_cancel"})
        await asyncio.wait_for(finished.wait(), timeout=1)
        # The handler finishing does not mean the worker wrote the response.
        await asyncio.wait_for(scheduler._queue.join(), timeout=1)
        await scheduler.close()

    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    _run(exercise())

    first = [response for response in responses if response.get("id") == 1]
    second = [response for response in responses if response.get("id") == 2]
    assert len(first) == 1
    assert first[0]["ok"] is False
    assert "invoke was cancelled" in first[0]["error"]
    assert len(second) == 1
    assert second[0]["ok"] is True


def test_timeout_holds_worker_slot_and_close_is_exactly_once(monkeypatch) -> None:
    responses: list[dict[str, Any]] = []
    entered = asyncio.Event()
    cancellation_suppressed = asyncio.Event()
    release = asyncio.Event()
    second_entered = asyncio.Event()

    async def handler(message, _app_handle):
        if message["id"] == 1:
            entered.set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancellation_suppressed.set()
                await release.wait()
            return {
                "type": "response",
                "id": 1,
                "ok": True,
                "result": "late result must be ignored",
            }
        second_entered.set()
        return {"type": "response", "id": 2, "ok": True, "result": None}

    async def exercise() -> None:
        scheduler = electron_bridge.InvokeScheduler(
            electron_bridge.ElectronAppHandle(),
            max_concurrency=1,
            max_queue=2,
            timeout_seconds=0.02,
            handler=handler,
        )
        scheduler.start()
        assert scheduler.submit({"id": 1, "command": "test.stubborn"})
        await entered.wait()
        await asyncio.wait_for(cancellation_suppressed.wait(), timeout=1)
        assert scheduler.submit({"id": 2, "command": "test.queued"})
        await asyncio.sleep(0.01)
        assert not second_entered.is_set()
        await scheduler.close()
        release.set()
        await asyncio.sleep(0)

    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    _run(exercise())

    first = [response for response in responses if response.get("id") == 1]
    second = [response for response in responses if response.get("id") == 2]
    assert len(first) == 1
    assert first[0]["ok"] is False
    assert "timed out" in first[0]["error"]
    assert len(second) == 1
    assert second[0]["ok"] is False
    assert "shutting down" in second[0]["error"]


def test_allocator_trim_throttles_and_runs_after_large_payload(monkeypatch) -> None:
    calls: list[int] = []
    now = [5.0]
    monkeypatch.setattr(electron_bridge, "_TRIM_PENDING", False)
    monkeypatch.setattr(electron_bridge, "_LAST_TRIM_AT", None)
    monkeypatch.setattr(electron_bridge, "_load_malloc_trim", lambda: lambda pad: (calls.append(pad), 1)[1])
    monkeypatch.setattr(electron_bridge.time, "monotonic", lambda: now[0])

    # Small payload does not trigger trim.
    electron_bridge._note_large_payload(1024)
    assert electron_bridge._maybe_trim_allocator() is False
    assert calls == []

    # First large payload triggers trim even when monotonic() < interval.
    electron_bridge._note_large_payload(electron_bridge._TRIM_RESPONSE_MIN_CHARS)
    assert electron_bridge._maybe_trim_allocator() is True
    assert calls == [0]

    # Second large payload within cooldown is deferred until interval elapses.
    now[0] = 10.0
    electron_bridge._note_large_payload(electron_bridge._TRIM_RESPONSE_MIN_CHARS)
    assert electron_bridge._maybe_trim_allocator() is False
    assert calls == [0]

    now[0] = 5.0 + electron_bridge._ALLOCATOR_TRIM_INTERVAL_S
    assert electron_bridge._maybe_trim_allocator() is True
    assert calls == [0, 0]


def test_log_bridge_silences_noisy_http_transport_loggers(monkeypatch) -> None:
    import logging
    from lens import log_bridge

    for name in ("httpcore", "httpx"):
        logging.getLogger(name).setLevel(logging.NOTSET)
    monkeypatch.delenv("LENS_DEBUG_HTTP", raising=False)
    monkeypatch.delenv("LENS_DEBUG_LOGS", raising=False)
    log_bridge._install()
    assert logging.getLogger("httpcore").level == logging.WARNING
    assert logging.getLogger("httpx").level == logging.WARNING
    assert logging.getLogger("lens").level == logging.INFO

    # Explicit opt-in restores DEBUG on lens.* and leaves httpcore/httpx NOTSET.
    for name in ("httpcore", "httpx"):
        logging.getLogger(name).setLevel(logging.NOTSET)
    monkeypatch.setenv("LENS_DEBUG_HTTP", "1")
    monkeypatch.setenv("LENS_DEBUG_LOGS", "1")
    log_bridge._install()
    assert logging.getLogger("httpcore").level == logging.NOTSET
    assert logging.getLogger("httpx").level == logging.NOTSET
    assert logging.getLogger("lens").level == logging.DEBUG

    # Restore quiet defaults for the rest of the test process.
    monkeypatch.delenv("LENS_DEBUG_HTTP", raising=False)
    monkeypatch.delenv("LENS_DEBUG_LOGS", raising=False)
    log_bridge._install()


def test_default_invoke_concurrency_and_primitive_serialization_fast_paths() -> None:
    import json
    from pydantic import BaseModel

    class Sample(BaseModel):
        flag: bool
        count: int
        ratio: float
        label: str
        empty: None = None

    assert electron_bridge.MAX_INVOKE_CONCURRENCY >= 16
    assert electron_bridge.MAX_INVOKE_QUEUE >= 256

    payload = {
        "none": None,
        "bool": True,
        "int": 42,
        "float": 3.5,
        "str": "hello",
        "list": [None, False, 1, 2.5, "ok", Sample(flag=True, count=7, ratio=1.25, label="x")],
    }
    serialized = electron_bridge.serialize(payload)
    assert serialized == {
        "none": None,
        "bool": True,
        "int": 42,
        "float": 3.5,
        "str": "hello",
        "list": [None, False, 1, 2.5, "ok", {"flag": True, "count": 7, "ratio": 1.25, "label": "x", "empty": None}],
    }
    compacted = electron_bridge.compact_for_bridge(serialized)
    assert compacted == serialized
    assert json.loads(json.dumps(compacted)) == serialized


def test_allocator_trim_runs_after_cumulative_medium_payloads(monkeypatch) -> None:
    calls: list[int] = []
    gc_calls: list[int] = []
    now = [100.0]
    monkeypatch.setattr(electron_bridge, "_TRIM_PENDING", False)
    monkeypatch.setattr(electron_bridge, "_CHARS_SINCE_TRIM", 0)
    monkeypatch.setattr(electron_bridge, "_LAST_TRIM_AT", None)
    monkeypatch.setattr(electron_bridge, "_load_malloc_trim", lambda: lambda pad: (calls.append(pad), 1)[1])
    monkeypatch.setattr(electron_bridge.gc, "collect", lambda: (gc_calls.append(1), 0)[1])
    monkeypatch.setattr(electron_bridge.time, "monotonic", lambda: now[0])

    # Repeated 256 KiB payloads (each below the 512 KiB single-response trigger)
    # accumulate until _TRIM_CUMULATIVE_MIN_CHARS and then trigger gc + malloc_trim.
    chunk = 256 * 1024
    steps = electron_bridge._TRIM_CUMULATIVE_MIN_CHARS // chunk
    for _ in range(steps - 1):
        electron_bridge._note_large_payload(chunk)
        assert electron_bridge._maybe_trim_allocator() is False
    assert calls == []
    assert gc_calls == []

    electron_bridge._note_large_payload(chunk)
    assert electron_bridge._maybe_trim_allocator() is True
    assert calls == [0]
    assert gc_calls == [1]
    assert electron_bridge._CHARS_SINCE_TRIM == 0


def test_deferred_bus_subscribe_does_not_import_egregore_until_boot(monkeypatch) -> None:
    import sys
    import types
    import lens.appspace as appspace
    from lens.runtime.egregore_adapter import bus_endpoint as be

    # Simulate an unloaded egregore runtime.
    monkeypatch.setattr(appspace, "_EGREGORE_APPSPACE", None)
    monkeypatch.setattr(appspace, "_ON_EGREGORE_CONFIGURED", [])
    monkeypatch.setattr(be, "_subs", {})
    monkeypatch.setattr(be, "_pending_subs", {})
    saved_bus = sys.modules.pop("egregore.core.appspace.bus", None)
    try:
        svc = be.BusService()

        class Handle:
            def __init__(self) -> None:
                self.emitted: list[tuple[str, object]] = []

            def emit(self, event: str, payload: object) -> None:
                self.emitted.append((event, payload))

        res = svc.subscribe(be.SubscribeBusArgs(channel_id="lazy-c1"), Handle())
        assert res == {"ok": True, "channel": "bus:lazy-c1"}
        assert "egregore.core.appspace.bus" not in sys.modules
        assert "lazy-c1" in be._pending_subs

        attached: list[str] = []

        class FakeBus:
            def subscribe(self, handler):
                attached.append("subscribed")
                return lambda: attached.append("unsubscribed")

        fake_bus_mod = types.ModuleType("egregore.core.appspace.bus")
        fake_bus_mod.resolve_bus = lambda name: FakeBus()
        monkeypatch.setitem(sys.modules, "egregore.core.appspace.bus", fake_bus_mod)

        be._attach_pending_subs()
        assert attached == ["subscribed"]
        assert "lazy-c1" not in be._pending_subs

        svc.unsubscribe(be.SubscribeBusArgs(channel_id="lazy-c1"))
        assert attached == ["subscribed", "unsubscribed"]
    finally:
        if saved_bus is not None:
            sys.modules["egregore.core.appspace.bus"] = saved_bus


@pytest.mark.parametrize("renderer_boot", [False, True])
def test_lens_runtime_app_import_does_not_eagerly_import_egregore(tmp_path, renderer_boot) -> None:
    import os
    import subprocess
    import sys
    from pathlib import Path

    lens_src = Path(__file__).resolve().parents[2]
    env = {
        **os.environ,
        "HOME": str(tmp_path / "home"),
        "LENS_DATA_HOME": str(tmp_path / "lens-data"),
        "PYTHONPATH": str(lens_src),
    }
    (tmp_path / "home").mkdir(parents=True, exist_ok=True)
    script = "\n".join(
        [
            "import sys",
            "import lens.runtime.app",
            "from lens.domains.scaffolds import registry",
            "assert 'egregore' not in sys.modules, 'egregore eagerly imported'",
            "assert 'any_llm' not in sys.modules, 'any_llm eagerly imported'",
            "assert 'openai' not in sys.modules, 'openai eagerly imported'",
            "assert 'anthropic' not in sys.modules, 'anthropic eagerly imported'",
            *(
                [
                    "import asyncio",
                    "lens.runtime.app.construct_services()",
                    "assert 'egregore' not in sys.modules, 'services eagerly imported egregore'",
                    "from lens.runtime.command import dispatch",
                    "result = asyncio.run(dispatch('profile.get_active_profile', {}, None))",
                    "assert result is not None",
                    "assert 'egregore' not in sys.modules, 'renderer boot profile read loaded egregore'",
                    "if result.matched_profile_id:",
                    "    applied = asyncio.run(dispatch('profile.apply_profile', {'profile_id': result.matched_profile_id}, None))",
                    "    assert applied is not None",
                    "assert 'egregore' not in sys.modules, 'renderer boot profile apply loaded egregore'",
                ]
                if renderer_boot
                else []
            ),
        ]
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"


def test_invoke_error_carries_a_code_only_from_the_exception_type(monkeypatch) -> None:
    """the not_admitted code rides the exact request's response, and
    only for a SendNotAdmittedError. Ordinary errors (even ones whose text
    reads like a refusal) carry no code."""
    from lens.domains.sessions.service import SendNotAdmittedError

    raised: dict[str, BaseException] = {}

    async def fake_dispatch(_command, _args, _app_handle):
        raise raised["exc"]

    monkeypatch.setattr("lens.runtime.command.dispatch", fake_dispatch)
    handle = electron_bridge.ElectronAppHandle()

    raised["exc"] = SendNotAdmittedError("a turn is already in flight for this session")
    refused = _run(electron_bridge._invoke_response(
        {"id": 7, "command": "sessions.send_message", "args": {}}, handle,
    ))
    assert refused == {
        "type": "response",
        "id": 7,
        "ok": False,
        "error": "a turn is already in flight for this session",
        "command": "sessions.send_message",
        "code": "not_admitted",
    }

    raised["exc"] = RuntimeError("not_admitted lens.not_admitted: not_admitted")
    ordinary = _run(electron_bridge._invoke_response(
        {"id": 8, "command": "sessions.send_message", "args": {}}, handle,
    ))
    assert ordinary["id"] == 8
    assert ordinary["ok"] is False
    assert "code" not in ordinary


def test_a_line_that_is_not_json_is_logged_by_length_only(monkeypatch) -> None:
    lines = iter(['{"apiKey": "sk-not-a-real-key"', ""])
    logged: list[str] = []
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(readline=lambda *_: next(lines)))
    monkeypatch.setattr(electron_bridge.logger, "error", lambda text, *args, **_: logged.append(text % args))
    monkeypatch.setattr(electron_bridge.logger, "exception", lambda text, *args, **_: logged.append(text % args))
    _run(electron_bridge.read_stdin(electron_bridge.ElectronAppHandle()))
    assert logged == ["Bad bridge message (30 characters)"]


def test_closing_saves_before_it_waits_for_the_board() -> None:
    """The real process, asked by the end of its input. The board may take longer than Electron waits."""
    code = """
import runpy, sys, time
from types import SimpleNamespace
from lens.domains.board import scheduler
from lens.plugin import host

def slow():
    print("board began", file=sys.stderr, flush=True); time.sleep(2); print("board ended", file=sys.stderr, flush=True)
async def save():
    import asyncio
    await asyncio.sleep(0.2); print("saved", file=sys.stderr, flush=True)
scheduler.stop_board_scheduler = slow
host._SHUTDOWNS.append((SimpleNamespace(plugin_id="one"), save))
runpy.run_module("lens.electron_bridge", run_name="__main__")
"""
    ended = subprocess.run([sys.executable, "-c", code], input="", capture_output=True, text=True, timeout=60)
    assert ended.returncode == 0, ended.stderr[-2000:]
    steps = [line for line in ended.stderr.splitlines() if line in ("board began", "board ended", "saved")]
    assert steps == ["board began", "saved", "board ended"]


def test_desktop_mode_filters_bridge_before_json_and_spool(monkeypatch, tmp_path):
    import logging
    from unittest.mock import Mock
    from lens import trace_context as trace

    def receive(mode):
        lines = iter(['{"type":"logMode","mode":"' + mode + '"}', ""])
        monkeypatch.setattr(sys, "stdin", SimpleNamespace(readline=lambda *_: next(lines)))
        _run(electron_bridge.read_stdin(electron_bridge.ElectronAppHandle()))

    enqueue = Mock()
    monkeypatch.setattr(trace._NEXUS_LOGS_FORWARDER, "enqueue", enqueue)
    target = tmp_path / trace.LENS_NEXUS_LOG_FILE
    previous = logging.root.manager.disable
    try:
        receive("errors")
        receive("invalid")
        for event in ("lens.bridge.invoke", "lens.memory.hygiene_tick"):
            trace.emit_lens_nexus_event(event=event, summary="probe", logs_root=tmp_path, nexus_home=tmp_path)
        assert not target.exists()
        enqueue.assert_not_called()
        assert not electron_bridge.logger.isEnabledFor(logging.INFO)
        trace.emit_lens_nexus_event(event="error.probe", summary="probe", level="error",
                                    logs_root=tmp_path, nexus_home=tmp_path)
        assert enqueue.call_count == 1
        receive("everything")
        trace.emit_lens_nexus_event(event="info.probe", summary="probe", logs_root=tmp_path, nexus_home=tmp_path)
        assert enqueue.call_count == 2
        assert len(target.read_text().splitlines()) == 2
    finally:
        trace.set_bridge_log_mode("everything")
        logging.disable(previous)
