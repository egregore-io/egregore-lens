"""Observe 1011 loop: keep the close reason, stop after N identical closes, Retry once.

Live incident (r11 + Nexus .72): the Gateway's observe handler threw on one
frame and closed with 1011; Lens reconnected on the same cursor forever and the
reason text never reached the logs.
"""

from __future__ import annotations

import asyncio
import threading

import pytest

from lens_nexus_plugin.projections import observe
from lens_nexus_plugin.projections.observe import ObserveReader, _ObserveSocketClosedError

WSMsgType = observe.aiohttp.WSMsgType


class _Msg:
    def __init__(self, type_, data=None, extra=None):
        self.type = type_
        self.data = data
        self.extra = extra


class _ReceivingSocket:
    """aiohttp-shaped socket: receive() yields frames, then the server CLOSE."""

    def __init__(self, frames, close_code, close_reason):
        self._messages = [_Msg(WSMsgType.TEXT, f) for f in frames]
        self._messages.append(_Msg(WSMsgType.CLOSE, close_code, close_reason))
        self._messages.append(_Msg(WSMsgType.CLOSED))
        self.close_code = None

    async def receive(self):
        message = self._messages.pop(0)
        if message.type == WSMsgType.CLOSE:
            self.close_code = message.data
        return message


def _reader(logs=None, mutations=None):
    reader = ObserveReader.__new__(ObserveReader)
    reader.name = "translator"
    reader._stop = threading.Event()
    reader._headers = {}
    reader._last_connect_bearer = None
    reader.live = False
    reader._on_mutation = (mutations.append if mutations is not None else None)
    if logs is not None:
        reader._emit_chat_stream_log = lambda **kw: logs.append(kw)
    return reader


def test_receive_keeps_server_close_code_and_reason_truncated_to_200():
    reader = _reader()
    consumed = []
    reader._consume_message = consumed.append
    reason = "TypeError: Cannot read properties of undefined (reading 'kind') " + "x" * 400
    ws = _ReceivingSocket(['{"type":"RUN_STARTED"}'], 1011, reason)

    with pytest.raises(_ObserveSocketClosedError) as caught:
        asyncio.run(reader._receive_messages(ws))

    assert consumed == ['{"type":"RUN_STARTED"}']
    assert caught.value.close_code == 1011
    assert caught.value.close_reason == reason[:200]
    assert "1011" in str(caught.value) and "reading 'kind'" in str(caught.value)
    assert "observe websocket ended" in str(caught.value)


def _drive(monkeypatch, closes, *, cursors=None, until_calls, retry_at=None):
    """Run the live loop against scripted failures; returns (calls, logs, mutations, reader)."""
    monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.001)
    monkeypatch.setattr(observe, "_BACKOFF_MAX_S", 0.002)
    monkeypatch.setattr(observe, "_RECORDING_RETRY_S", 0.001)
    logs: list[dict] = []
    mutations: list[dict] = []
    reader = _reader(logs, mutations)
    calls = {"n": 0}

    async def fake_run_ws_once():
        index = calls["n"]
        calls["n"] += 1
        reader._ws_connect_cursor = (cursors[index] if cursors else "cur-7")
        reader._ws_connect_committed = reader.last_stream_id
        if calls["n"] >= until_calls:
            reader._stop.set()
            return
        raise closes[index % len(closes)]

    monkeypatch.setattr(reader, "_run_ws_once", fake_run_ws_once)

    async def scenario():
        task = asyncio.create_task(reader._run_live_connections())
        if retry_at is not None:
            for _ in range(2000):
                if reader.stream_error is not None:
                    break
                await asyncio.sleep(0.001)
            parked_calls = calls["n"]
            await asyncio.sleep(0.05)
            # Parked: no reconnect attempts without a Retry (no polling).
            assert calls["n"] == parked_calls
            retry_at(reader)
        done, _ = await asyncio.wait({task}, timeout=1)
        if not done:
            reader.stop() if hasattr(reader, "_input_queue") else reader._stop.set()
            if getattr(reader, "_stream_retry_event", None) is not None:
                reader._stream_retry_event.set()
        await task

    asyncio.run(scenario())
    return calls["n"], logs, mutations, reader


def _err(code, reason="boom"):
    return _ObserveSocketClosedError(code, reason)


def test_same_cursor_same_1011_stops_after_n_and_reports_reason(monkeypatch):
    def retry(reader):
        assert reader.retry_stream() is True

    calls, logs, mutations, reader = _drive(
        monkeypatch, [_err(1011)], until_calls=observe._STREAM_ERROR_STREAK_LIMIT + 1,
        retry_at=retry,
    )
    n = observe._STREAM_ERROR_STREAK_LIMIT
    # N failed connects, park, then exactly one more connect after Retry.
    assert calls == n + 1
    stops = [m for m in mutations if m.get("op") == "stream_error"]
    assert stops[0] == {"session": "translator", "op": "stream_error", "active": True,
                        "closeCode": 1011, "closeReason": "boom", "count": n}
    assert stops[-1]["active"] is False
    fails = [l for l in logs if l.get("outcome") == "fail"]
    assert fails and all(l["data"]["closeCode"] == 1011 and l["data"]["closeReason"] == "boom" for l in fails)
    held = [l for l in logs if l["data"].get("reason") == "stream_error"]
    assert len(held) == 1 and held[0]["data"]["closeReason"] == "boom"
    assert reader.stream_error is None


def test_advancing_cursor_resets_the_streak(monkeypatch):
    cursors = [f"cur-{i}" for i in range(12)]
    calls, _logs, mutations, _reader_ = _drive(
        monkeypatch, [_err(1011)], cursors=cursors, until_calls=10,
    )
    assert calls == 10
    assert not [m for m in mutations if m.get("op") == "stream_error"]


def test_a_different_reason_starts_a_new_streak(monkeypatch):
    calls, _logs, mutations, _r = _drive(
        monkeypatch, [_err(1011, "a"), _err(1011, "a"), _err(1011, "b")], until_calls=9,
    )
    assert calls == 9
    assert not [m for m in mutations if m.get("op") == "stream_error"]


@pytest.mark.parametrize(
    "error",
    [
        _ObserveSocketClosedError(1001, "going away"),
        _ObserveSocketClosedError(1006, None),
        OSError("Connect call failed ('127.0.0.1', 4100)"),
    ],
    ids=["1001", "1006", "connect-refused"],
)
def test_restart_closes_and_connect_errors_keep_backoff(monkeypatch, error):
    calls, _logs, mutations, _r = _drive(monkeypatch, [error], until_calls=10)
    assert calls == 10
    assert not [m for m in mutations if m.get("op") == "stream_error"]


def test_restart_close_between_1011s_breaks_the_streak(monkeypatch):
    calls, _logs, mutations, _r = _drive(
        monkeypatch, [_err(1011), _err(1011), _err(1006, None)], until_calls=9,
    )
    assert calls == 9
    assert not [m for m in mutations if m.get("op") == "stream_error"]


def test_retry_resets_the_counter_so_it_takes_n_more_closes(monkeypatch):
    def retry(reader):
        reader.retry_stream()

    n = observe._STREAM_ERROR_STREAK_LIMIT
    calls, _logs, mutations, reader = _drive(
        monkeypatch, [_err(1011)], until_calls=2 * n + 5, retry_at=retry,
    )
    # Parks again after another N identical closes (then the harness stops it).
    starts = [m for m in mutations if m.get("op") == "stream_error" and m["active"]]
    assert len(starts) == 2
    assert calls == 2 * n


def test_retry_without_a_parked_error_is_a_no_op():
    reader = _reader(mutations=[])
    assert reader.retry_stream() is False
