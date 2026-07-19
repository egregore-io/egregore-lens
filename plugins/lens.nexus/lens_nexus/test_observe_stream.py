"""Focused live-projection contract tests (separate from durable PACT)."""

from __future__ import annotations

import asyncio
import json
import threading
from collections import deque

import pytest

from lens_nexus import observe
from lens_nexus.observe import ObserveReader, ObserveRegistry


def _reader(mutations: list[dict]) -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "otto"
    reader.expected_session_id = None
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
        "target": "otto",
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


def test_queue_snapshot_and_transition_project_daemon_truth_without_losing_text():
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "t": "queue.snapshot",
            "target": "otto",
            "sessionId": "s_otto",
            "turnActive": True,
            "steerCapability": "interrupt_and_send",
            "seq": 4,
            "revision": 4,
            "commands": [
                {
                    "commandId": "cmd-1",
                    "clientMessageId": "client-1",
                    "sessionId": "s_otto",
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
                    "sessionId": "s_otto",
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
            "sessionId": "s_otto",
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
            "sessionId": "s_otto",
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
            "sessionId": "s_otto",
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
            "target": "otto",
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
                "target": "otto",
                "sessionId": "s_previous",
                "turnActive": False,
                "steerCapability": "native_steer",
                "seq": 9,
                "revision": 9,
                "commands": [],
            },
        )

    assert reader.queue_snapshot()["sessionId"] is None


def test_queue_err_subscribe_rejection_fails_the_reader_loudly() -> None:
    # Regression (Bob's finding): the gateway's subscription onError emits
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
        "target": "otto",
        "sessionId": "s_otto",
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": seq,
        "revision": seq,
        "commands": [],
    }


def test_post_hydration_queue_err_degrades_authority_without_raising() -> None:
    # Bob's review: the gateway reuses queue.err for recoverable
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
    reader = ObserveReader("http://localhost:19999", {}, "otto")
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
    reader = ObserveReader("http://localhost:19999", {}, "otto")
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


def test_queue_mutation_write_failure_retries_same_id_until_correlated_ack(
    monkeypatch,
) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "otto")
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


def test_registry_rekeys_existing_reader_after_identity_rename() -> None:
    registry = ObserveRegistry()
    reader = _reader([])
    reader.name = "dexter"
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
    registry._readers = {"dexter": reader}

    registry.rename("dexter", "apollo")

    assert registry._readers == {"apollo": reader}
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


def test_registry_replaces_reader_when_runtime_session_or_gateway_changes(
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
            protocols=(),
        ):
            self._base_url = base_url
            self._headers = headers
            self.name = name
            self.expected_session_id = expected_session_id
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
        "http://gateway-one", {"Cookie": "one"}, "otto", "s_first"
    )
    same = registry.ensure(
        "http://gateway-one", {"Cookie": "one"}, "otto", "s_first"
    )
    second = registry.ensure(
        "http://gateway-one", {"Cookie": "one"}, "otto", "s_second"
    )
    recorder_attach = registry.ensure(
        "http://gateway-one", {"Cookie": "one"}, "otto"
    )
    third = registry.ensure(
        "http://gateway-two", {"Cookie": "two"}, "otto", "s_second"
    )

    assert same is first
    assert second is not first
    assert recorder_attach is second
    assert third is not second
    assert first.stopped is True
    assert second.stopped is True
    assert third.stopped is False
    assert len(created) == 3


def test_registry_session_scoped_stop_cannot_kill_replacement_reader() -> None:
    registry = ObserveRegistry()
    current = _reader([])
    current.expected_session_id = "s_current"
    stopped = []
    current.stop = lambda: stopped.append("current")
    registry._readers = {"otto": current}

    registry.stop("otto", "s_previous")
    assert registry._readers == {"otto": current}
    assert stopped == []

    registry.stop("otto", "s_current")
    assert registry._readers == {}
    assert stopped == ["current"]


# ---------------------------------------------------------------------------
# Contract tests — typed queue.err wire contract (Paul, CONFIRMED
# m_1ed8cb80757844acaaabf774f63b919c; Gateway external suite 61/61):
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
# The rest pin current-behavior corners Bob asked to cover (second-socket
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
    # Bob's correction (via Paul, m_5bc220c9feb2442dafb99048d8dc1602): in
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
    reader = ObserveReader("http://localhost:19999", {}, "otto")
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
    reader = ObserveReader("http://localhost:19999", {}, "otto")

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
    # Bob's review finding (m_efc2d45610c54895933f64b544bf03be): the typed
    # flag is per-socket. Socket 1 sees a typed recoverable queue.err and
    # drops; socket 2 is a fresh subscribe whose peer may be a healthy
    # Gateway that never emits queue.restored. The fresh session-matching
    # snapshot on socket 2 must restore authority; stale typed=true from
    # socket 1 must not suppress it, or the banner degrades forever.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "otto")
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
        _feed(reader, _queue_snapshot_frame(1))  # carries sessionId "s_otto"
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
    reader = ObserveReader("http://localhost:19999", {}, "otto")
    socket = _ScriptedSocket(
        [{"t": "queue.err", "error": "refresh blew up", "phase": "refresh", "fatal": False}]
    )
    _fake_ws_session(monkeypatch, socket)
    with pytest.raises(RuntimeError, match="observe subscribe rejected"):
        asyncio.run(asyncio.wait_for(reader._run_ws_once(), timeout=1))
    assert reader.live is False
    assert reader._queue_hydrated is False
