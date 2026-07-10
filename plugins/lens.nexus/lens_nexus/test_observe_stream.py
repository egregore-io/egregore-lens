"""Focused live-projection contract tests (separate from durable PACT)."""

from __future__ import annotations

import asyncio
import json
import threading
from collections import deque

import pytest

from lens_nexus import observe
from lens_nexus.observe import ObserveReader


def _reader(mutations: list[dict]) -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "otto"
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._input_errors = deque(maxlen=32)
    reader._input_results = {}
    reader._lock = threading.Lock()
    reader._recorder = None
    reader._on_mutation = mutations.append
    reader.turn_active = False
    return reader


def _feed(reader: ObserveReader, event: dict) -> None:
    reader._consume_message(json.dumps(event))


def test_emits_bounded_authoritative_redraw_after_text_deltas() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "m1",
            "role": "assistant",
            "streamEventId": "10",
        },
    )
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": "m1",
            "delta": "partial",
            "streamEventId": "11",
        },
    )
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": "m1",
            "streamEventId": "12",
        },
    )

    assert [mutation["op"] for mutation in mutations] == [
        "upsert",
        "append_text",
        "upsert",
        "settle",
    ]
    redraw = mutations[-2]
    assert redraw["row"]["id"] == "m1"
    assert redraw["row"]["text"] == "partial"
    assert redraw["sourceEventId"]
    assert "events" not in redraw


def test_emits_correlated_input_ack_error_and_turn_state() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(reader, {"t": "input.ack", "clientMessageId": "client-1"})
    _feed(
        reader,
        {
            "t": "input.err",
            "clientMessageId": "client-2",
            "error": "denied",
        },
    )
    _feed(reader, {"type": "RUN_STARTED", "streamEventId": "20"})
    _feed(reader, {"type": "RUN_FINISHED", "streamEventId": "21"})

    assert mutations == [
        {
            "session": "otto",
            "op": "input_ack",
            "clientMessageId": "client-1",
        },
        {
            "session": "otto",
            "op": "input_error",
            "clientMessageId": "client-2",
            "error": "denied",
        },
        {"session": "otto", "op": "turn_active", "turnActive": True},
        {"session": "otto", "op": "turn_active", "turnActive": False},
    ]


def test_long_lived_reader_dedupe_sets_stay_bounded(monkeypatch) -> None:
    monkeypatch.setattr(observe, "_SEEN_EVENT_LIMIT", 3)
    monkeypatch.setattr(observe, "_SETTLED_ID_LIMIT", 3)
    mutations: list[dict] = []
    reader = _reader(mutations)

    for index in range(7):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": f"m{index}",
                "role": "assistant",
                "streamEventId": f"{index}:start",
                "timestamp": index,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": f"m{index}",
                "delta": str(index),
                "streamEventId": f"{index}:content",
                "timestamp": index,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": f"m{index}",
                "streamEventId": f"{index}:end",
                "timestamp": index,
            },
        )

    assert len(reader._seen_event_keys) <= 3
    assert len(reader._settled_messages) <= 3


def test_semantic_replay_key_preserves_identical_messages_on_distinct_anchors() -> None:
    reader = _reader([])
    for message_id, timestamp, anchor in (
        ("fallback:1", 100, "anchor-1"),
        ("fallback:2", 101, "anchor-2"),
    ):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": message_id,
                "role": "assistant",
                "streamEventId": anchor,
                "timestamp": timestamp,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": message_id,
                "delta": "same answer",
                "streamEventId": anchor,
                "timestamp": timestamp,
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": message_id,
                "streamEventId": anchor,
                "timestamp": timestamp,
            },
        )

    assert [row["text"] for row in reader.tail()] == [
        "same answer",
        "same answer",
    ]


def test_semantic_replay_with_regenerated_id_converges_live_to_one_row() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    for message_id in ("session:stream:42:msg:1", "session:stream:42:msg:9"):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": message_id,
                "role": "assistant",
                "streamEventId": "42",
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": message_id,
                "delta": "same finalized answer",
                "streamEventId": "42",
            },
        )
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": message_id,
                "streamEventId": "42",
            },
        )

    projected: dict[str, dict] = {}
    for mutation in mutations:
        if mutation["op"] == "upsert":
            row = mutation["row"]
            projected[row["messageId"]] = row
        elif mutation["op"] == "append_text":
            projected[mutation["rowId"]]["text"] += mutation["delta"]
        elif mutation["op"] == "remove":
            projected.pop(mutation["rowId"], None)

    assert [row["text"] for row in reader.tail()] == ["same finalized answer"]
    assert list(projected) == ["session:stream:42:msg:1"]
    assert [mutation["op"] for mutation in mutations[-2:]] == [
        "remove",
        "settle",
    ]


def test_generic_projected_row_has_stable_source_identity() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    frame = {
        "type": "CUSTOM_OUTPUT",
        "text": "stable",
        "streamEventId": "event-44",
        "timestamp": 44,
    }
    _feed(reader, frame)
    first = mutations[-1]

    # Exact at-least-once replay is dropped by the reader, and the row itself
    # is addressable for an authoritative redraw.
    _feed(reader, frame)
    assert len(mutations) == 1
    assert first["row"]["id"].startswith("event:")
    assert first["row"]["streamEventId"] == "event-44"


def test_input_write_failure_requeues_same_correlated_envelope_at_head(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "otto")
    reader.send_input("hello", client_message_id="client-stable")

    class BrokenSocket:
        async def send_json(self, payload):
            assert payload["clientMessageId"] == "client-stable"
            raise OSError("socket dropped during write")

    with pytest.raises(OSError, match="socket dropped"):
        asyncio.run(reader._send_inputs(BrokenSocket()))

    retry = reader._input_queue.get_nowait()
    assert retry == {
        "t": "input",
        "text": "hello",
        "clientMessageId": "client-stable",
    }
    assert reader._pending_inputs["client-stable"] is retry

    reader._consume_message(
        json.dumps({"t": "input.ack", "clientMessageId": "client-stable"})
    )
    assert "client-stable" not in reader._pending_inputs


def test_input_write_failure_ends_socket_cycle_for_immediate_reconnect(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "otto")
    reader.send_input("hello", client_message_id="client-reconnect")

    class BrokenSocket:
        async def send_json(self, _payload):
            raise OSError("socket write failed")

        def __aiter__(self):
            return self

        async def __anext__(self):
            await asyncio.sleep(60)
            raise StopAsyncIteration

    class Connect:
        async def __aenter__(self):
            return BrokenSocket()

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

    class Session:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, _exc_type, _exc, _tb):
            return False

        def ws_connect(self, _url, **_kwargs):
            return Connect()

    monkeypatch.setattr(observe.aiohttp, "ClientSession", Session)

    with pytest.raises(OSError, match="socket write failed"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    retry = reader._input_queue.get_nowait()
    assert retry["clientMessageId"] == "client-reconnect"
    assert reader.live is False


def test_pending_input_capacity_fails_loud_without_dropping_unacked_inputs(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "otto")
    for index in range(observe._PENDING_INPUT_LIMIT):
        reader.send_input(f"message-{index}", client_message_id=f"client-{index}")

    with pytest.raises(RuntimeError, match="no unacknowledged input was dropped"):
        reader.send_input("overflow", client_message_id="client-overflow")

    assert len(reader._pending_inputs) == observe._PENDING_INPUT_LIMIT
    assert "client-0" in reader._pending_inputs
    assert f"client-{observe._PENDING_INPUT_LIMIT - 1}" in reader._pending_inputs
    assert "client-overflow" not in reader._pending_inputs
    queued_ids = [
        reader._input_queue.get_nowait()["clientMessageId"]
        for _ in range(observe._PENDING_INPUT_LIMIT)
    ]
    assert queued_ids[0] == "client-0"
    assert queued_ids[-1] == f"client-{observe._PENDING_INPUT_LIMIT - 1}"
