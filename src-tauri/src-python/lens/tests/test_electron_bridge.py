from __future__ import annotations

import asyncio
from typing import Any

from lens import electron_bridge


def _run(coro):
    return asyncio.run(coro)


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
        await asyncio.sleep(0)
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
