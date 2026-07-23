"""Focused live-projection contract tests (separate from durable PACT)."""

from __future__ import annotations

import asyncio
import json
import queue
import threading
from collections import deque
from urllib.parse import parse_qs, urlparse

import pytest

from lens_nexus_plugin.projections import observe
from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry


def _reader(mutations: list[dict]) -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "osprey"
    reader.expected_session_id = None
    reader.expected_agent_id = None
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._open_message_chunks = {}
    reader._open_message_chars = {}
    reader._open_tool_arg_chunks = {}
    reader._open_tool_arg_chars = {}
    reader._pending_record_rows = {}
    reader._pending_record_turns = deque()
    reader._recording_stalled = False
    reader._input_errors = deque(maxlen=32)
    reader._input_results = {}
    reader._queue_snapshot = {
        "target": "osprey",
        "sessionId": None,
        "turnActive": False,
        "steerCapability": "none",
        "seq": 0,
        "revision": 0,
        "commands": [],
    }
    reader._queue_mutation_results = {}
    reader._pending_mutations = {}
    reader._queued_mutation_ids = set()
    reader._lock = threading.Lock()
    reader._recorder = None
    reader._on_mutation = mutations.append
    reader.turn_active = False
    reader._queue_hydrated = False
    reader._queue_authority_ok = True
    reader._queue_err_typed = False
    return reader


def _feed(reader: ObserveReader, event: dict) -> None:
    reader._consume_message(json.dumps(event))


def _terminal_receipt(
    command_kind: str,
    client_id: str,
    *,
    state: str = "completed",
    result: object | None = None,
) -> dict:
    receipt = {
        "t": "command.receipt",
        "commandKind": command_kind,
        "commandId": f"cmd:{client_id}",
        "clientId": client_id,
        "sessionId": "s_osprey",
        "state": state,
        "revision": 1,
        "seq": 1,
        "callerId": "s_human",
        "callerKind": "local.human",
        "callerName": "Operator",
        "callerSessionId": "s_human",
    }
    if state == "failed":
        receipt["error"] = {"code": -32001, "message": "failed"}
    elif command_kind == "harness.prompt":
        receipt["result"] = (
            {"delivered": True} if result is None else result
        )
    elif command_kind == "harness.steer":
        receipt["result"] = (
            {"accepted": True, "delivery": "steered"}
            if result is None
            else result
        )
    elif result is not None:
        receipt["result"] = result
    return receipt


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


def test_many_text_deltas_use_bounded_chunks_and_stop_projection_amplification(
    monkeypatch,
) -> None:
    monkeypatch.setattr(observe, "TEXT_PREVIEW_CHARS", 96)
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "large",
            "role": "assistant",
            "streamEventId": "start",
        },
    )
    for index in range(200):
        _feed(
            reader,
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": "large",
                "delta": "0123456789",
                "streamEventId": f"delta:{index}",
            },
        )

    # The backend retains chunks, not a repeatedly copied accumulated string;
    # once the bounded preview is full it emits no more React mutations.
    assert reader._open_messages["large"]["text"] == ""
    assert len("".join(reader._open_message_chunks["large"])) == 96
    assert sum(mutation["op"] == "append_text" for mutation in mutations) < 12

    _feed(
        reader,
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": "large",
            "streamEventId": "end",
        },
    )
    projected = reader.tail()[0]["text"]
    assert len(projected) == 96
    assert "truncated" in projected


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
            "session": "osprey",
            "op": "input_ack",
            "clientMessageId": "client-1",
        },
        {
            "session": "osprey",
            "op": "input_error",
            "clientMessageId": "client-2",
            "error": "denied",
        },
        {"session": "osprey", "op": "turn_active", "turnActive": True},
        {"session": "osprey", "op": "turn_active", "turnActive": False},
    ]


def test_steer_timeout_waits_for_durable_receipt_without_false_error(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "osprey", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-timeout",
        agent_id="a_osprey",
    )

    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-timeout",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_1",
        },
    )

    assert "steer-timeout" in reader._pending_inputs
    assert mutations == []

    _feed(
        reader,
        _terminal_receipt("harness.steer", "steer-timeout"),
    )

    assert "steer-timeout" not in reader._pending_inputs
    assert mutations == [
            {
                "session": "osprey",
                "gateway": "http://localhost:19999",
                "op": "command_receipt",
            "commandKind": "harness.steer",
            "commandId": "cmd:steer-timeout",
            "clientId": "steer-timeout",
            "sessionId": "s_osprey",
            "state": "completed",
            "revision": 1,
            "seq": 1,
            "callerId": "s_human",
            "callerKind": "local.human",
            "callerName": "Operator",
            "callerSessionId": "s_human",
            "result": {"accepted": True, "delivery": "steered"},
        },
            {
                "session": "osprey",
                "gateway": "http://localhost:19999",
                "op": "input_ack",
            "clientMessageId": "steer-timeout",
        }
    ]


def test_invalid_steer_result_cannot_settle_a_pending_timeout(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "osprey", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-invalid",
        agent_id="a_osprey",
    )
    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-invalid",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_bad",
        },
    )
    receipt = _terminal_receipt(
        "harness.steer",
        "steer-invalid",
        result={"accepted": True, "delivery": "invented"},
    )

    _feed(reader, receipt)

    assert "steer-invalid" in reader._pending_inputs
    assert mutations == [
            {
                "session": "osprey",
                "gateway": "http://localhost:19999",
                "op": "command_receipt",
            **{key: value for key, value in receipt.items() if key != "t"},
        }
    ]


def test_completed_steer_receipt_before_timeout_suppresses_late_false_error(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "osprey", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-race",
        agent_id="a_osprey",
    )

    _feed(
        reader,
        _terminal_receipt("harness.steer", "steer-race"),
    )
    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-race",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_2",
        },
    )

    assert mutations == [
            {
                "session": "osprey",
                "gateway": "http://localhost:19999",
                "op": "command_receipt",
            "commandKind": "harness.steer",
            "commandId": "cmd:steer-race",
            "clientId": "steer-race",
            "sessionId": "s_osprey",
            "state": "completed",
            "revision": 1,
            "seq": 1,
            "callerId": "s_human",
            "callerKind": "local.human",
            "callerName": "Operator",
            "callerSessionId": "s_human",
            "result": {"accepted": True, "delivery": "steered"},
        },
            {
                "session": "osprey",
                "gateway": "http://localhost:19999",
                "op": "input_ack",
            "clientMessageId": "steer-race",
        }
    ]


def test_typed_steer_rejection_still_emits_error_and_clears_pending(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "osprey", on_mutation=mutations.append
    )
    reader.send_steer("redirect now", client_message_id="steer-rejected")

    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-rejected",
            "status": 409,
            "error": "no active turn",
        },
    )

    assert "steer-rejected" not in reader._pending_inputs
    assert mutations == [
            {
                "session": "osprey",
                "gateway": "http://localhost:19999",
                "op": "input_error",
            "clientMessageId": "steer-rejected",
            "error": "no active turn",
        }
    ]


def test_queue_snapshot_and_transition_project_daemon_truth_without_losing_text():
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "osprey",
            "sessionId": "s_osprey",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 4,
            "revision": 4,
            "commands": [
                {
                    "commandId": "cmd-1",
                    "clientMessageId": "client-1",
                    "sessionId": "s_osprey",
                    "text": "keep this body",
                    "state": "queued",
                    "mode": "queue",
                    "revision": 1,
                    "seq": 4,
                    "createdAt": 100,
                },
                {
                    "commandId": "cmd-2",
                    "clientMessageId": "client-2",
                    "sessionId": "s_osprey",
                    "text": "stay second",
                    "state": "queued",
                    "mode": "queue",
                    "revision": 1,
                    "seq": 4,
                    "createdAt": 101,
                },
            ],
        },
    )
    _feed(
        reader,
        {
            "t": "command.transition",
            "commandId": "cmd-1",
            "clientMessageId": "client-1",
            "sessionId": "s_osprey",
            "state": "claimed",
            "mode": "queue",
            "revision": 2,
            "seq": 5,
        },
    )

    snapshot = reader.queue_snapshot()
    assert snapshot["turnActive"] is True
    assert snapshot["steerCapability"] == "interrupt_and_send"
    assert snapshot["seq"] == 5
    assert snapshot["commands"] == [
        {
            "commandId": "cmd-1",
            "clientMessageId": "client-1",
            "sessionId": "s_osprey",
            "text": "keep this body",
            "state": "claimed",
            "mode": "queue",
            "revision": 2,
            "sequence": 5,
            "createdAt": 100,
        },
        {
            "commandId": "cmd-2",
            "clientMessageId": "client-2",
            "sessionId": "s_osprey",
            "text": "stay second",
            "state": "queued",
            "mode": "queue",
            "revision": 1,
            "sequence": 4,
            "createdAt": 101,
        },
    ]
    assert [mutation["op"] for mutation in mutations] == [
        "queue_snapshot",
        "queue_transition",
    ]

    # Older replay cannot rewind the queue after the transition, and updating
    # cmd-1 did not move it behind cmd-2.
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "osprey",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 4,
            "revision": 4,
            "commands": [],
        },
    )
    assert reader.queue_snapshot()["seq"] == 5
    assert [
        command["commandId"] for command in reader.queue_snapshot()["commands"]
    ] == ["cmd-1", "cmd-2"]


def test_queue_snapshot_rejects_a_different_runtime_session() -> None:
    reader = _reader([])
    reader.expected_session_id = "s_current"

    with pytest.raises(RuntimeError, match="runtime session changed"):
        _feed(
            reader,
            {
                "t": "queue.snapshot",
                "target": "osprey",
                "sessionId": "s_previous",
                "turnActive": False,
                "steerCapability": "native_steer",
                "seq": 9,
                "revision": 9,
                "commands": [],
            },
        )

    assert reader.queue_snapshot()["sessionId"] is None


def test_session_socket_url_binds_the_exact_agent_identity() -> None:
    reader = _reader([])
    reader._base_url = "http://127.0.0.1:4100"
    reader.expected_session_id = "s_current"
    reader.expected_agent_id = "a_current"
    reader._last_stream_id = None

    parsed = urlparse(reader._ws_url())

    assert parsed.path == "/api/agui/ws"
    assert parse_qs(parsed.query) == {
        "session": ["osprey"],
        "agentId": ["a_current"],
        "historyTurns": [str(observe._INITIAL_HISTORY_TURNS)],
    }


def test_queue_err_subscribe_rejection_fails_the_reader_loudly() -> None:
    # Regression (Bravo's finding): the gateway's subscription onError emits
    # {t: "queue.err", error} (ws.mjs). Before the fix this frame fell
    # through _consume_message silently, leaving the reader marked live
    # with no queue projection. Pre-hydration it must raise so the socket
    # loop tears down, flips live=False, and reconnects with backoff.
    reader = _reader([])

    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        _feed(reader, {"t": "queue.err", "error": "session socket required"})


def _queue_snapshot_frame(seq: int) -> dict:
    return {
        "t": "queue.snapshot",
        "target": "osprey",
        "sessionId": "s_osprey",
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": seq,
        "revision": seq,
        "commands": [],
    }


def test_post_hydration_queue_err_degrades_authority_without_raising() -> None:
    # Bravo's review: the gateway reuses queue.err for recoverable
    # snapshot-refresh/poll failures AFTER a successful hydration. Those
    # must not tear down the multiplexed session socket — they surface
    # queue-authority-unavailable and the next snapshot restores it.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(reader, {"t": "queue.err", "error": "event page poll failed"})

    degraded = [m for m in mutations if m.get("op") == "queue_authority"]
    assert degraded and degraded[-1]["available"] is False
    assert "event page poll failed" in degraded[-1]["error"]

    _feed(reader, _queue_snapshot_frame(2))
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert authority[-1]["available"] is True
    assert reader.queue_snapshot()["seq"] == 2


def _fake_ws_session(monkeypatch, socket) -> None:
    class Connect:
        async def __aenter__(self):
            return socket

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


class _ScriptedSocket:
    def __init__(self, frames: list[dict]):
        self._frames = [json.dumps(frame) for frame in frames]
        self.on_serve = None  # called with frames-remaining before serving

    async def send_json(self, _payload):
        return None

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._frames:
            if self.on_serve is not None:
                self.on_serve(len(self._frames))
            data = self._frames.pop(0)
            return type(
                "Message",
                (),
                {"type": observe.aiohttp.WSMsgType.TEXT, "data": data},
            )()
        raise StopAsyncIteration


def test_initial_queue_err_tears_down_socket_and_requeues_via_full_receiver(
    monkeypatch,
) -> None:
    # External lifecycle proof (not a direct _consume_message call): an
    # initial subscribe rejection fails the receiver task inside
    # _run_ws_once, tearing down the socket, flipping live=False, and
    # requeueing pending input for the backoff reconnect.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_input("hello", client_message_id="client-queue-err")

    socket = _ScriptedSocket(
        [{"t": "queue.err", "error": "session socket required"}]
    )
    _fake_ws_session(monkeypatch, socket)

    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    assert reader.live is False
    retry = reader._input_queue.get_nowait()
    assert retry["clientMessageId"] == "client-queue-err"


def test_post_hydration_queue_err_keeps_session_socket_live(
    monkeypatch,
) -> None:
    # External lifecycle proof: after queue.snapshot hydrates the socket,
    # a queue.err degrades queue authority but the receiver keeps
    # consuming later frames on a still-live socket (no RuntimeError, no
    # teardown mid-stream), and the next snapshot restores authority.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    mutations: list[dict] = []
    reader.set_on_mutation(mutations.append)

    socket = _ScriptedSocket(
        [
            _queue_snapshot_frame(1),
            {"t": "queue.err", "error": "snapshot refresh failed"},
            _queue_snapshot_frame(2),
            # Final frame only triggers the clean _stop shutdown below —
            # by the time it is served, snapshot seq=2 (post-err) has
            # already been consumed on the same socket.
            {"t": "pong"},
        ]
    )
    live_when_serving_post_err_frame: list[bool] = []

    def on_serve(frames_remaining: int) -> None:
        if frames_remaining == 2:  # serving the frame AFTER queue.err
            live_when_serving_post_err_frame.append(reader.live)
        if frames_remaining == 1:  # all post-err frames consumed: clean stop
            reader._stop.set()

    socket.on_serve = on_serve
    _fake_ws_session(monkeypatch, socket)

    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    assert live_when_serving_post_err_frame == [True]
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]
    assert "snapshot refresh failed" in authority[0]["error"]
    snapshots = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert snapshots and snapshots[-1]["queueSequence"] == 2
    assert reader.live is False  # normal end-of-iterator teardown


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
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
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
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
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


def test_queue_mutation_write_failure_retries_same_id_until_correlated_ack(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_queue_mutation(
        "edit",
        client_mutation_id="mutation-stable",
        command_id="cmd-1",
        expected_revision=3,
        text="edited once",
    )

    class BrokenSocket:
        async def send_json(self, payload):
            assert payload["clientMutationId"] == "mutation-stable"
            raise OSError("socket dropped after durable mutation")

    with pytest.raises(OSError, match="durable mutation"):
        asyncio.run(reader._send_inputs(BrokenSocket()))

    retry = reader._input_queue.get_nowait()
    assert retry is reader._pending_mutations["mutation-stable"]
    assert retry == {
        "t": "queue.edit",
        "clientMutationId": "mutation-stable",
        "commandId": "cmd-1",
        "expectedRevision": 3,
        "text": "edited once",
    }

    reader._consume_message(
        json.dumps(
            {
                "t": "queue.mutation.ack",
                "action": "edit",
                "clientMutationId": "mutation-stable",
                "commandId": "cmd-1",
                "state": "queued",
                "steerCapability": "native_steer",
                "revision": 4,
                "seq": 8,
            }
        )
    )
    assert "mutation-stable" not in reader._pending_mutations
    assert reader.queue_mutation_result("mutation-stable")["revision"] == 4


def test_server_close_is_a_failure_so_reconnect_backoff_does_not_reset() -> None:
    reader = _reader([])
    reader._stop = threading.Event()

    class ClosedSocket:
        close_code = 1011

        def __aiter__(self):
            return self

        async def __anext__(self):
            if getattr(self, "yielded", False):
                raise StopAsyncIteration
            self.yielded = True
            return type("Message", (), {"type": observe.aiohttp.WSMsgType.CLOSE})()

    with pytest.raises(RuntimeError, match="1011"):
        asyncio.run(reader._receive_messages(ClosedSocket()))


def test_pending_input_capacity_fails_loud_without_dropping_unacked_inputs(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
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


def test_registry_rekeys_existing_reader_after_identity_rename() -> None:
    registry = ObserveRegistry()
    reader = _reader([])
    reader.name = "dexter"
    reader._base_url = "http://gateway"
    reader._headers = {}
    reader._protocols = ()
    reader._queue_snapshot["target"] = "dexter"
    reader._pending_inputs = {}
    reader._input_queue = observe._InputDeque()
    pending = {
        "t": "steer",
        "target": {"name": "dexter", "agentId": "a_dexter"},
        "text": "keep going",
        "clientMessageId": "client-1",
    }
    reader._pending_inputs["client-1"] = pending
    reader._input_queue.put(pending)
    registry._readers = {registry._key_for_reader(reader): reader}

    registry.rename("dexter", "apollo")

    assert list(registry._readers.values()) == [reader]
    assert reader.name == "apollo"
    assert reader.queue_snapshot()["target"] == "apollo"
    assert reader._pending_inputs["client-1"]["target"] == {
        "name": "apollo",
        "agentId": "a_dexter",
    }
    assert reader._input_queue.get_nowait()["target"] == {
        "name": "apollo",
        "agentId": "a_dexter",
    }


def test_registry_keeps_distinct_exact_lanes_and_replaces_changed_auth(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()

    first = registry.ensure(
        "http://gateway-one",
        {"Cookie": "one"},
        "osprey",
        "s_first",
        expected_agent_id="a_first",
    )
    same = registry.ensure(
        "http://gateway-one",
        {"Cookie": "one"},
        "osprey",
        "s_first",
        expected_agent_id="a_first",
    )
    second = registry.ensure(
        "http://gateway-one",
        {"Cookie": "one"},
        "osprey",
        "s_second",
        expected_agent_id="a_first",
    )
    with pytest.raises(RuntimeError, match="ambiguous"):
        registry.ensure("http://gateway-one", {"Cookie": "one"}, "osprey")
    third = registry.ensure(
        "http://gateway-two",
        {"Cookie": "two"},
        "osprey",
        "s_second",
        expected_agent_id="a_first",
    )
    fourth = registry.ensure(
        "http://gateway-two",
        {"Cookie": "two"},
        "osprey",
        "s_second",
        expected_agent_id="a_second",
    )
    replacement = registry.ensure(
        "http://gateway-one",
        {"Cookie": "renewed"},
        "osprey",
        "s_first",
        expected_agent_id="a_first",
    )

    assert same is first
    assert second is not first
    assert third is not second
    assert fourth is not third
    assert replacement is not first
    assert first.stopped is True
    assert second.stopped is False
    assert third.stopped is False
    assert fourth.stopped is False
    assert replacement.stopped is False
    assert len(created) == 5


def test_registry_keeps_exact_same_name_lanes_and_stops_only_one(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()

    old = registry.ensure(
        "http://gateway",
        {"Cookie": "one"},
        "worker",
        "s_old",
        expected_agent_id="a_shared",
    )
    new = registry.ensure(
        "http://gateway",
        {"Cookie": "one"},
        "worker",
        "s_new",
        expected_agent_id="a_shared",
    )

    assert old is not new
    assert old.stopped is False
    assert new.stopped is False
    assert (
        registry.ensure(
            "http://gateway",
            {"Cookie": "one"},
            "worker",
            "s_old",
            expected_agent_id="a_shared",
        )
        is old
    )
    with pytest.raises(RuntimeError, match="ambiguous"):
        registry.ensure("http://gateway", {"Cookie": "one"}, "worker")

    registry.stop("worker", "s_old", expected_agent_id="a_shared")

    assert old.stopped is True
    assert new.stopped is False
    assert registry.ensure("http://gateway", {"Cookie": "one"}, "worker") is new
    assert len(created) == 2


def test_registry_old_gateway_cleanup_stops_only_its_exact_reader(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()

    old = registry.ensure(
        "http://gateway-old",
        {"Cookie": "old"},
        "worker",
        "s_shared",
        expected_agent_id="a_shared",
    )
    new = registry.ensure(
        "http://gateway-new",
        {"Cookie": "new"},
        "worker",
        "s_shared",
        expected_agent_id="a_shared",
    )

    registry.stop(
        "worker",
        "s_shared",
        expected_agent_id="a_shared",
        base_url="http://gateway-old",
    )

    assert old.stopped is True
    assert new.stopped is False
    assert list(registry._readers.values()) == [new]
    assert len(created) == 2


def test_registry_rename_retargets_only_the_stable_agent_reader(
    monkeypatch,
) -> None:
    created = []

    class FakeReader:
        def __init__(
            self,
            base_url,
            headers,
            name,
            recorder=None,
            on_mutation=None,
            expected_session_id=None,
            expected_agent_id=None,
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
            self.expected_agent_id = expected_agent_id
            self._protocols = tuple(protocols)
            self.stopped = False
            created.append(self)

        def stop(self):
            self.stopped = True

        def set_on_mutation(self, _callback):
            return None

        def retarget(self, previous, current):
            assert self.name == previous
            self.name = current

    monkeypatch.setattr(observe, "ObserveReader", FakeReader)
    registry = ObserveRegistry()
    renamed = registry.ensure(
        "http://gateway",
        {},
        "worker",
        "s_left",
        expected_agent_id="a_left",
    )
    untouched = registry.ensure(
        "http://gateway",
        {},
        "worker",
        "s_right",
        expected_agent_id="a_right",
    )

    registry.rename("worker", "renamed", expected_agent_id="a_left")

    assert renamed.name == "renamed"
    assert untouched.name == "worker"
    assert renamed.stopped is False
    assert untouched.stopped is False
    assert (
        registry.ensure(
            "http://gateway",
            {},
            "worker",
            "s_left",
            expected_agent_id="a_left",
        )
        is renamed
    )
    assert renamed.name == "renamed"
    registry.stop("worker", "s_left", expected_agent_id="a_left")
    assert renamed.stopped is True
    assert untouched.stopped is False
    assert len(created) == 2


def test_mutation_envelope_carries_exact_gateway_agent_and_session() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._base_url = "http://gateway"
    reader.expected_agent_id = "a_osprey"
    reader.expected_session_id = "s_osprey"

    reader._emit_mutation({"op": "turn_active", "turnActive": True})

    assert mutations == [
        {
            "session": "osprey",
            "gateway": "http://gateway",
            "agentId": "a_osprey",
            "runtimeSessionId": "s_osprey",
            "op": "turn_active",
            "turnActive": True,
        }
    ]


def test_registry_session_scoped_stop_cannot_kill_replacement_reader() -> None:
    registry = ObserveRegistry()
    current = _reader([])
    current._base_url = "http://gateway"
    current._headers = {}
    current._protocols = ()
    current.expected_session_id = "s_current"
    stopped = []
    current.stop = lambda: stopped.append("current")
    registry._readers = {registry._key_for_reader(current): current}

    registry.stop("osprey", "s_previous")
    assert list(registry._readers.values()) == [current]
    assert stopped == []

    registry.stop("osprey", "s_current")
    assert registry._readers == {}
    assert stopped == ["current"]


# ---------------------------------------------------------------------------
# Contract tests — typed queue.err wire contract (Prism, CONFIRMED
# m_01234567bd3ee040256dde799db925e2; Gateway external suite 61/61):
#   queue.err      -> {"t": "queue.err", "error": str,
#                      "phase": "subscribe"|"hydrate"|"refresh"|"events",
#                      "fatal": bool}
#     * fatal=true  (initial subscribe / retained-gap hydrate): socket-fatal
#       even after hydration — no snapshot will ever restore authority on
#       this socket. Reconnect.
#     * fatal=false (refresh/events): degrade queue authority only; healthy
#       AG-UI streaming on the multiplexed socket must continue.
#   queue.restored -> {"t": "queue.restored", "seq": int}: explicit recovery
#       frame emitted by the gateway once all recoverable degraded phases
#       converge.
# The rest pin current-behavior corners Bravo asked to cover (second-socket
# reset, mismatch, stale snapshot, backoff).
# ---------------------------------------------------------------------------


def test_contract_fatal_err_after_prior_snapshot_is_socket_fatal() -> None:
    # RED: a gap-rehydrate failure is terminal for this socket's queue
    # authority even though a snapshot hydrated earlier. Lens must raise so
    # _run_ws_once tears down and reconnects instead of wedging degraded.
    reader = _reader([])
    _feed(reader, _queue_snapshot_frame(1))

    with pytest.raises(RuntimeError):
        _feed(
            reader,
            {
                "t": "queue.err",
                "error": "gap rehydrate failed",
                "phase": "hydrate",
                "fatal": True,
            },
        )


def test_contract_explicit_recovery_frame_restores_queue_authority() -> None:
    # RED: after a retryable degradation, the gateway's explicit recovery
    # frame must flip queue authority back to available without requiring
    # a fresh queue.snapshot.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "event page poll failed",
            "phase": "event",
            "fatal": False,
        },
    )
    _feed(reader, {"t": "queue.restored", "seq": 1})

    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]


def test_contract_snapshot_does_not_clear_typed_degradation() -> None:
    # Bravo's correction (via Prism, m_012345671ed1b38cd01f4b1196cc5231): in
    # typed mode a queue.snapshot hydrates queue contents but must NOT clear
    # queue-authority degradation. Only explicit queue.restored does.
    # Overlap: events+refresh degraded, snapshot arrives, still unavailable
    # until queue.restored.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "event page poll failed",
            "phase": "events",
            "fatal": False,
        },
    )
    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "snapshot refresh failed",
            "phase": "refresh",
            "fatal": False,
        },
    )

    # Snapshot arrives mid-outage: contents hydrate, authority stays down.
    _feed(reader, _queue_snapshot_frame(2))
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, False]
    snapshots = [m for m in mutations if m.get("op") == "queue_snapshot"]
    assert snapshots and snapshots[-1]["queueSequence"] == 2

    _feed(reader, {"t": "queue.restored", "seq": 3})
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, False, True]


def test_contract_snapshot_may_restore_legacy_untyped_degradation() -> None:
    # Snapshot-restore is reserved for legacy/untyped peers that never
    # advertised typed queue.err phase/fatal: post-hydration untyped err
    # degrades via the hydration heuristic, and the next session-matching
    # snapshot restores authority.
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(reader, _queue_snapshot_frame(1))
    _feed(reader, {"t": "queue.err", "error": "transient queue hiccup"})

    _feed(reader, _queue_snapshot_frame(2))
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]


def test_contract_retryable_err_keeps_agui_frames_flowing(monkeypatch) -> None:
    # A typed retryable queue.err must not interrupt AG-UI frames on the
    # same socket: RUN_STARTED served mid-degradation still projects.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    mutations: list[dict] = []
    reader.set_on_mutation(mutations.append)

    socket = _ScriptedSocket(
        [
            _queue_snapshot_frame(1),
            {
                "t": "queue.err",
                "error": "event page poll failed",
                "phase": "events",
                "fatal": False,
            },
            {"type": "RUN_STARTED", "streamEventId": "20"},
            _queue_snapshot_frame(2),
            {"t": "queue.restored", "seq": 3},
            {"t": "pong"},
        ]
    )

    def on_serve(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket.on_serve = on_serve
    _fake_ws_session(monkeypatch, socket)

    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]
    turn = [m for m in mutations if m.get("op") == "turn_active"]
    assert turn and turn[0]["turnActive"] is True


def test_contract_second_socket_resets_hydration_state(monkeypatch) -> None:
    # A fresh socket means a fresh subscribe: hydration proven on socket 1
    # must not make an early queue.err on socket 2 recoverable.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")

    socket1 = _ScriptedSocket([_queue_snapshot_frame(1), {"t": "pong"}])

    def on_serve(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket1.on_serve = on_serve
    _fake_ws_session(monkeypatch, socket1)
    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader._queue_hydrated is True

    reader._stop.clear()
    socket2 = _ScriptedSocket(
        [{"t": "queue.err", "error": "session socket required"}]
    )
    _fake_ws_session(monkeypatch, socket2)
    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader.live is False


def test_contract_reconnect_resets_typed_flag_so_snapshot_restores(
    monkeypatch,
) -> None:
    # Bravo's review finding (m_012345674fd541af15ecbee76090df37): the typed
    # flag is per-socket. Socket 1 sees a typed recoverable queue.err and
    # drops; socket 2 is a fresh subscribe whose peer may be a healthy
    # Gateway that never emits queue.restored. The fresh session-matching
    # snapshot on socket 2 must restore authority; stale typed=true from
    # socket 1 must not suppress it, or the banner degrades forever.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    mutations: list[dict] = []
    reader.set_on_mutation(mutations.append)

    socket1 = _ScriptedSocket(
        [
            _queue_snapshot_frame(1),
            {
                "t": "queue.err",
                "error": "event page poll failed",
                "phase": "events",
                "fatal": False,
            },
            {"t": "pong"},
        ]
    )

    def on_serve1(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket1.on_serve = on_serve1
    _fake_ws_session(monkeypatch, socket1)
    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader._queue_err_typed is True
    assert reader._queue_authority_ok is False

    # Socket 2: fresh connect, matching snapshot, no queue.restored.
    reader._stop.clear()
    socket2 = _ScriptedSocket([_queue_snapshot_frame(2), {"t": "pong"}])

    def on_serve2(frames_remaining: int) -> None:
        if frames_remaining == 1:
            reader._stop.set()

    socket2.on_serve = on_serve2
    _fake_ws_session(monkeypatch, socket2)
    asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))

    assert reader._queue_err_typed is False
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert [m["available"] for m in authority] == [False, True]


def test_contract_mismatched_snapshot_never_hydrates_then_err_is_fatal() -> None:
    # A session-mismatched snapshot must not count as hydration: it raises,
    # and any queue.err on the still-unhydrated socket stays socket-fatal.
    reader = _reader([])
    reader.expected_session_id = "s_real"

    with pytest.raises(RuntimeError, match="runtime session changed"):
        _feed(reader, _queue_snapshot_frame(1))  # carries sessionId "s_osprey"
    assert reader._queue_hydrated is False

    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        _feed(reader, {"t": "queue.err", "error": "session socket required"})


def test_contract_stale_matching_snapshot_still_proves_hydration() -> None:
    # A session-matching snapshot whose seq is stale is discarded as
    # payload but still proves the subscribe settled: a later retryable
    # queue.err degrades instead of tearing down the socket.
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._queue_snapshot = {**reader._queue_snapshot, "seq": 5}

    _feed(reader, _queue_snapshot_frame(3))  # stale (3 < 5), same session
    assert reader.queue_snapshot()["seq"] == 5  # stale payload ignored

    _feed(
        reader,
        {
            "t": "queue.err",
            "error": "event page poll failed",
            "phase": "event",
            "fatal": False,
        },
    )
    authority = [m for m in mutations if m.get("op") == "queue_authority"]
    assert authority and authority[-1]["available"] is False


def test_contract_run_loop_applies_growing_backoff(monkeypatch) -> None:
    # Actual _run loop proof: repeated socket failures retry with growing
    # backoff (base, then doubled) and leave live=False between attempts.
    import time

    reader = _reader([])
    reader._stop = threading.Event()
    reader.live = True
    attempts: list[float] = []

    async def failing_ws_once() -> None:
        attempts.append(time.monotonic())
        raise RuntimeError("scripted socket failure")

    reader._run_ws_once = failing_ws_once
    monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.05)
    monkeypatch.setattr(observe, "_BACKOFF_MAX_S", 0.5)

    thread = threading.Thread(target=reader._run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5
    while len(attempts) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    reader._stop.set()
    thread.join(timeout=2)

    assert len(attempts) >= 3
    assert reader.live is False
    gap1 = attempts[1] - attempts[0]
    gap2 = attempts[2] - attempts[1]
    assert gap1 >= 0.045
    assert gap2 >= 0.09  # backoff doubled after the second failure


def test_contract_pre_hydration_typed_fatal_false_is_still_socket_fatal(
    monkeypatch,
) -> None:
    # Before the first matching queue.snapshot this socket has proven nothing:
    # a queue.err claiming fatal:false cannot be trusted to leave a usable
    # queue lane behind. Effective fatality is (not hydrated) or fatal=True —
    # a contradictory pre-hydration fatal:false frame tears the socket down.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    socket = _ScriptedSocket(
        [{"t": "queue.err", "error": "refresh blew up", "phase": "refresh", "fatal": False}]
    )
    _fake_ws_session(monkeypatch, socket)
    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader.live is False
    assert reader._queue_hydrated is False


# ---------------------------------------------------------------------------
# Evidence-only observe provenance (Prism m_37224dd4, option B): lab-gated
# bounded JSONL, correlation fields, and absolute behavioral neutrality.
# ---------------------------------------------------------------------------


def test_provenance_records_only_inside_lab(tmp_path, monkeypatch):
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-x")
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "a" * 64)
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    reader._consume_message(
        json.dumps({"t": "queue.restored", "seq": 7, "messageId": "m_1"})
    )
    lines = (tmp_path / "lab" / "observe-provenance.jsonl").read_text().splitlines()
    record = json.loads(lines[0])
    assert record["runId"] == "burn-x"
    assert record["readinessSha256"] == "a" * 64
    assert record["seq"] == 7
    assert record["messageId"] == "m_1"
    assert record["t"] == "queue.restored"
    assert record["ts"] > 0


def test_provenance_requires_valid_readiness_before_count_or_write(
    tmp_path, monkeypatch
):
    # Prism m_4f5f9c89: runId present but readiness env missing/invalid is
    # exactly the preserved-lab process shape. The recorder must refuse to
    # write AND consume zero budget — otherwise LP8-LP12 can claim unbound
    # evidence out of the provenance file.
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-x")
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    for bad in ("", "xyz", "a" * 63, "g" * 64, ("a" * 63) + "Z"):
        if bad:
            monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", bad)
        else:
            monkeypatch.delenv(
                "NEXUS_V015_READINESS_LEDGER_SHA256", raising=False
            )
        reader._consume_message(
            json.dumps({"t": "queue.restored", "seq": 3})
        )
        assert not (tmp_path / "lab" / "observe-provenance.jsonl").exists()
        assert getattr(reader, "_provenance_count", 0) == 0
    # Zero budget consumed: with a valid binding the SAME reader still has
    # its full record budget and writes immediately.
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "a" * 64)
    reader._consume_message(json.dumps({"t": "queue.restored", "seq": 4}))
    lines = (
        (tmp_path / "lab" / "observe-provenance.jsonl")
        .read_text()
        .splitlines()
    )
    assert len(lines) == 1
    assert json.loads(lines[0])["seq"] == 4
    assert reader._provenance_count == 1


def test_provenance_absent_outside_lab(tmp_path, monkeypatch):
    monkeypatch.delenv("NEXUS_V015_RUN_ID", raising=False)
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    reader._consume_message(json.dumps({"t": "queue.restored", "seq": 1}))
    assert not (tmp_path / "lab").exists()


def test_provenance_failure_never_breaks_consumption(tmp_path, monkeypatch):
    # lab dir path occupied by a FILE: mkdir fails, consumption must not.
    (tmp_path / "lab").write_text("not a dir")
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-x")
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))
    reader = _reader([])
    reader._consume_message(json.dumps({"t": "queue.restored", "seq": 2}))
    assert reader._queue_authority_ok is True  # frame still consumed


# --- LP11: visible session Stop -> interrupt frame + receipt (Prism m_50144b46,
# frame contract confirmed by Bravo m_f4fe3621) --------------------------------


def test_send_interrupt_emits_exactly_one_frame_and_refuses_duplicates(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")

    reader.send_interrupt(client_message_id="int-1", agent_id="a_osprey")

    frame = reader._input_queue.get_nowait()
    assert frame == {
        "t": "interrupt",
        "target": {"name": "osprey", "agentId": "a_osprey"},
        "clientMessageId": "int-1",
    }
    # A socket drop must requeue the SAME unacknowledged frame — pending
    # discipline identical to input/steer.
    assert reader._pending_inputs["int-1"] is frame
    with pytest.raises(RuntimeError, match="already awaiting"):
        reader.send_interrupt(client_message_id="int-1", agent_id="a_osprey")


def test_send_interrupt_without_agent_id_targets_by_name(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_interrupt(client_message_id="int-2")
    frame = reader._input_queue.get_nowait()
    assert frame["target"] == "osprey"


def test_interrupt_ack_and_completed_receipt_route_in_either_order(
    monkeypatch,
) -> None:
    # The durable command.receipt and the interrupt.ack race independently
    # after the daemon commits (Bravo m_f4fe3621): the receipt correlates by
    # clientId (NOT clientMessageId) and success vocabulary is exactly
    # state == "completed".
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_interrupt(client_message_id="int-3", agent_id="a_osprey")

    _feed(
        reader,
        _terminal_receipt("harness.interrupt", "int-3"),
    )
    _feed(
        reader,
        {"t": "interrupt.ack", "clientMessageId": "int-3", "interrupted": True},
    )

    receipt = reader.command_receipt("int-3")
    assert receipt["commandId"] == "cmd:int-3"
    assert receipt["state"] == "completed"
    ack = reader.interrupt_result("int-3")
    assert ack["t"] == "interrupt.ack"
    assert ack["interrupted"] is True
    # The ack settles the pending frame so a reconnect does not replay it.
    assert "int-3" not in reader._pending_inputs


def test_interrupt_err_is_the_failure_terminal_and_clears_pending(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_interrupt(client_message_id="int-4", agent_id="a_osprey")

    _feed(
        reader,
        {
            "t": "interrupt.err",
            "clientMessageId": "int-4",
            "status": 409,
            "error": "no active turn",
        },
    )

    err = reader.interrupt_result("int-4")
    assert err["t"] == "interrupt.err"
    assert err["status"] == 409
    assert "int-4" not in reader._pending_inputs


def test_sent_interrupt_dropped_before_ack_requeues_exactly_once(
    monkeypatch,
) -> None:
    # Bravo m_164db1e8: _send_inputs applied successful-send clientMessageId
    # discipline only to input/steer, so a SENT interrupt stayed in
    # _queued_input_ids and the reconnect requeue skipped it — a dropped
    # socket silently lost the Stop. The accepted-then-dropped envelope must
    # re-send with the SAME clientMessageId exactly once.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_interrupt(client_message_id="int-drop", agent_id="a_osprey")
    expected = {
        "t": "interrupt",
        "target": {"name": "osprey", "agentId": "a_osprey"},
        "clientMessageId": "int-drop",
    }
    # Stop the sender loop after the one accepted frame.
    reader._input_queue.put(None)

    accepted = []

    class AcceptThenDrop:
        async def send_json(self, payload):
            assert payload == expected
            accepted.append(payload)

    asyncio.run(reader._send_inputs(AcceptThenDrop()))
    assert accepted == [expected]
    # Accepted but UNACKED: the socket drops here, before any interrupt.ack.
    assert reader._pending_inputs["int-drop"] == expected

    # Reconnect path (what _run_ws_once does after the drop).
    reader._requeue_pending_inputs()
    retry = reader._input_queue.get_nowait()
    assert retry == expected
    assert retry["clientMessageId"] == "int-drop"
    # Exactly once — no duplicate copy behind it.
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()
    # And a second requeue pass must not double it either.
    reader._requeue_pending_inputs()
    with pytest.raises(queue.Empty):
        reader._input_queue.get_nowait()

    reader._consume_message(
        json.dumps(
            {"t": "interrupt.ack", "clientMessageId": "int-drop", "interrupted": True}
        )
    )
    assert "int-drop" not in reader._pending_inputs


# --- Evidence-only provenance extension (Prism m_bacf848f / m_647f2264):
# outbound envelopes recorded at the send boundary; inbound command.receipt
# recorded with the complete caller-bound fields; never read by behavior. ---


def _lab_env(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_V015_RUN_ID", "burn-ev")
    monkeypatch.setenv("NEXUS_V015_READINESS_LEDGER_SHA256", "e" * 64)
    monkeypatch.setenv("NEXUS_LAB_ROOT", str(tmp_path))


def _provenance_rows(tmp_path):
    fh = open(tmp_path / "lab" / "observe-provenance.jsonl", encoding="utf-8")
    return [json.loads(line) for line in fh if line.strip()]


def test_send_boundary_records_sent_envelopes_with_exact_client_message_id(
    monkeypatch, tmp_path
) -> None:
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_interrupt(client_message_id="int-ev", agent_id="a_osprey")
    reader._input_queue.put(None)

    class Accept:
        async def send_json(self, _payload):
            pass

    asyncio.run(reader._send_inputs(Accept()))

    rows = _provenance_rows(tmp_path)
    sent = [r for r in rows if r.get("direction") == "sent"]
    assert len(sent) == 1
    assert sent[0]["t"] == "interrupt"
    assert sent[0]["clientMessageId"] == "int-ev"
    assert sent[0]["runId"] == "burn-ev"


def test_inbound_command_receipt_records_complete_caller_bound_fields(
    monkeypatch, tmp_path
) -> None:
    _lab_env(monkeypatch, tmp_path)
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}
    receipt = _terminal_receipt("harness.interrupt", "int-ev")
    receipt.update(
        {
            "commandId": "cmd_9",
            "callerId": "s_hum",
            "callerKind": "human",
            "callerName": "v015-human",
            "callerSessionId": "s_hum",
            "revision": 4,
            "seq": 11,
        }
    )
    _feed(reader, receipt)

    rows = _provenance_rows(tmp_path)
    row = next(r for r in rows if r.get("t") == "command.receipt")
    assert row["direction"] == "recv"
    for key in (
        "commandKind", "clientId", "sessionId", "state", "callerId",
        "callerKind", "callerName", "callerSessionId", "revision", "seq",
    ):
        assert row[key] == receipt[key], key
    assert row.get("callerAgentId") is None
    assert row["runId"] == "burn-ev"
    assert mutations == [
        {
            "session": "osprey",
            "op": "command_receipt",
            "commandKind": "harness.interrupt",
            "commandId": "cmd_9",
            "clientId": "int-ev",
            "sessionId": "s_osprey",
            "state": "completed",
            "callerId": "s_hum",
            "callerKind": "human",
            "callerName": "v015-human",
            "callerSessionId": "s_hum",
            "revision": 4,
            "seq": 11,
        }
    ]


def test_prompt_command_receipt_emits_exact_terminal_result_or_error() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.expected_session_id = "s_osprey"
    reader._command_receipts = {}
    completed = _terminal_receipt(
        "harness.prompt",
        "client-1",
        result={
            "delivered": True,
            "appliedModel": {
                "catalogRevision": "catalog-1",
                "modelId": "model-1",
                "runtimeId": "runtime-1",
                "adapterGeneration": "adapter-1",
                "nativeAckId": "native-1",
            },
        },
    )
    completed.update(
        {
            "commandId": "cmd_prompt_1",
            "callerId": "h_owner",
            "callerName": "owner",
            "callerAgentId": "h_owner",
            "revision": 4,
            "seq": 11,
        }
    )
    failed = _terminal_receipt(
        "harness.prompt", "client-2", state="failed"
    )
    failed.update(
        {
            "commandId": "cmd_prompt_2",
            "callerId": "h_owner",
            "callerName": "owner",
            "callerAgentId": "h_owner",
            "revision": 5,
            "seq": 12,
            "error": {
                "code": -32001,
                "message": "model apply failed",
            },
        }
    )

    _feed(reader, completed)
    _feed(reader, failed)

    assert mutations == [
        {
            "session": "osprey",
            "runtimeSessionId": "s_osprey",
            "op": "command_receipt",
            **{key: value for key, value in completed.items() if key != "t"},
        },
        {
            "session": "osprey",
            "runtimeSessionId": "s_osprey",
            "op": "command_receipt",
            **{key: value for key, value in failed.items() if key != "t"},
        },
    ]
    assert reader.command_receipt("client-1") == completed
    assert reader.command_receipt("client-2") == failed


def test_command_receipt_without_client_id_does_not_emit_a_mutation() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}
    receipt = _terminal_receipt(
        "harness.prompt", "missing-client", state="failed"
    )
    receipt.pop("clientId")

    _feed(reader, receipt)

    assert mutations == []


def test_observer_passes_state_appropriate_raw_terminal_payload() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}
    receipt = _terminal_receipt(
        "harness.prompt",
        "raw-prompt",
        result={"delivered": True, "producerExtension": {"opaque": 1}},
    )

    _feed(reader, receipt)

    assert reader.command_receipt("raw-prompt") == receipt
    assert mutations == [
        {
            "session": "osprey",
            "op": "command_receipt",
            **{key: value for key, value in receipt.items() if key != "t"},
        }
    ]


def test_malformed_receipt_has_zero_storage_waiter_or_steer_settlement(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations: list[dict] = []
    reader = ObserveReader(
        "http://localhost:19999", {}, "osprey", on_mutation=mutations.append
    )
    reader.send_steer(
        "redirect now",
        client_message_id="steer-malformed",
        agent_id="a_osprey",
    )
    _feed(
        reader,
        {
            "t": "steer.err",
            "clientMessageId": "steer-malformed",
            "status": 503,
            "error": "daemon IPC request timed out after 10000ms: rpc_bad",
        },
    )

    missing_authority = _terminal_receipt(
        "harness.steer", "steer-malformed"
    )
    missing_authority.pop("callerSessionId")
    foreign_human = _terminal_receipt("harness.steer", "steer-malformed")
    foreign_human["callerId"] = "s_foreign"
    foreign_agent = _terminal_receipt("harness.steer", "steer-malformed")
    foreign_agent["callerId"] = "a_foreign"
    foreign_agent["callerAgentId"] = "a_operator"
    kind_alias = _terminal_receipt("harness.steer", "steer-malformed")
    kind_alias["kind"] = kind_alias.pop("commandKind")
    for malformed in (
        missing_authority,
        foreign_human,
        foreign_agent,
        kind_alias,
    ):
        _feed(reader, malformed)

    assert reader.command_receipt("steer-malformed") is None
    assert "steer-malformed" in reader._pending_inputs
    assert mutations == []


def test_command_receipt_carrier_accepts_prompt_steer_interrupt_and_compact() -> None:
    mutations: list[dict] = []
    reader = _reader(mutations)
    reader._command_receipts = {}

    for command_kind, client_id in (
        ("harness.prompt", "prompt-1"),
        ("harness.steer", "steer-1"),
        ("harness.interrupt", "interrupt-1"),
        ("harness.compact", "compact-1"),
    ):
        _feed(reader, _terminal_receipt(command_kind, client_id))

    assert [
        mutation["commandKind"]
        for mutation in mutations
        if mutation["op"] == "command_receipt"
    ] == [
        "harness.prompt",
        "harness.steer",
        "harness.interrupt",
        "harness.compact",
    ]
    assert set(reader._command_receipts) == {
        "prompt-1",
        "steer-1",
        "interrupt-1",
        "compact-1",
    }


def test_provenance_is_write_only_evidence_never_read_by_behavior() -> None:
    import inspect

    src = inspect.getsource(observe)
    # The JSONL is opened exactly once, append-only — no behavior reads it.
    opens = [
        seg for seg in src.split("open(")[1:]
        if "observe-provenance.jsonl" in seg[:200]
    ]
    assert len(opens) == 1
    assert '"a"' in opens[0][:260]


def test_send_boundary_records_sent_command_envelope_with_exact_client_command_id(
    monkeypatch, tmp_path
) -> None:
    # Bravo (via Prism m_8d4c1813): LP12 binding needs the SENT compact command
    # recorded — t=command with the exact clientCommandId and name.
    _lab_env(monkeypatch, tmp_path)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    reader.send_command("compact", client_command_id="cmd-ev-1")
    reader._input_queue.put(None)

    class Accept:
        async def send_json(self, _payload):
            pass

    asyncio.run(reader._send_inputs(Accept()))

    rows = _provenance_rows(tmp_path)
    sent = [r for r in rows if r.get("direction") == "sent"]
    assert len(sent) == 1
    assert sent[0]["t"] == "command"
    assert sent[0]["name"] == "compact"
    assert sent[0]["clientCommandId"] == "cmd-ev-1"
    assert sent[0]["runId"] == "burn-ev"
