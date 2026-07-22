"""ObserveReader → PactRecorder completed-turn emission.

Commit-once contract: deltas NEVER reach the recorder. Finalized message/tool
rows wait for RUN_FINISHED/RUN_ERROR, then one record_batch() mirrors the
canonical PACT turn boundary. Reconnects carry the recorder's durable cursor
as `afterId`; an incomplete turn remains redrawable from Nexus, not durable.
"""

from __future__ import annotations

import json
import threading
from collections import deque

from lens_nexus_plugin.projections import observe
from lens_nexus_plugin.projections.observe import ObserveReader


class FakeRecorder:
    def __init__(self, cursor: str | None = None):
        self.calls: list[tuple[str, dict, str | None]] = []
        self.batches: list[tuple[str, list[dict], str | None]] = []
        self._cursor = cursor

    def record(self, session, row, *, cursor=None):
        self.calls.append((session, row, cursor))

    def record_batch(self, session, rows, *, cursor=None):
        snapshots = [dict(row) for row in rows]
        self.batches.append((session, snapshots, cursor))
        self.calls.extend((session, row, cursor) for row in snapshots)

    def cursor(self, session):
        return self._cursor


def _bare_reader(recorder=None) -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "osprey"
    reader._base_url = "http://localhost:19999"
    reader._headers = {}
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._pending_record_rows = {}
    reader._pending_record_turns = deque()
    reader._recording_stalled = False
    reader._open_messages = {}
    reader._open_message_chunks = {}
    reader._open_message_chars = {}
    reader._open_tool_arg_chunks = {}
    reader._open_tool_arg_chars = {}
    reader._steer_results = {}
    reader._lock = threading.Lock()
    reader._recorder = recorder
    reader.live = True
    return reader


def _feed(reader: ObserveReader, *events: dict) -> None:
    for i, event in enumerate(events):
        reader._consume_message(json.dumps({"streamEventId": f"e{i}", **event}))


def test_text_message_records_once_at_turn_end_with_full_text() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    _feed(
        reader,
        {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "hel"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "lo"},
    )
    assert recorder.calls == []  # deltas never commit

    _feed(reader, {"type": "TEXT_MESSAGE_END", "messageId": "m1"})
    assert recorder.calls == []
    _feed(reader, {"type": "RUN_FINISHED"})
    assert len(recorder.calls) == 1
    session, row, cursor = recorder.calls[0]
    assert session == "osprey"
    assert row["text"] == "hello"
    assert row["id"] == "m1"
    assert cursor  # the stream id consumed at settle time


def test_tool_call_records_once_at_turn_end() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    _feed(
        reader,
        {"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "Write"},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": '{"file_path":'},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "c1", "delta": '"/tmp/a.md"}'},
    )
    assert recorder.calls == []

    _feed(reader, {"type": "TOOL_CALL_RESULT", "toolCallId": "c1", "content": "ok"})
    assert recorder.calls == []
    _feed(reader, {"type": "RUN_FINISHED"})
    assert len(recorder.calls) == 1
    _, row, _ = recorder.calls[0]
    assert row["tool"]["name"] == "Write"
    assert row["tool"]["args"] == '{"file_path":"/tmp/a.md"}'
    assert row["tool"]["result"] == "ok"
    assert row["tool"]["status"] == "done"


def test_run_finished_settles_open_rows() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    _feed(
        reader,
        {"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "shell"},
        {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "partial"},
        {"type": "RUN_FINISHED"},
    )
    rows = {call[1]["id"]: call[1] for call in recorder.calls}
    assert set(rows) == {"tool:c1", "m1"}
    assert rows["tool:c1"]["tool"]["status"] == "done"  # force-settled
    assert rows["m1"]["text"] == "partial"
    assert reader._open_messages == {}


def test_run_error_redraws_and_durably_seals_bounded_partial_rows() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    mutations: list[dict] = []
    reader._on_mutation = mutations.append
    _feed(
        reader,
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "c1",
            "toolCallName": "shell",
        },
        {
            "type": "TOOL_CALL_ARGS",
            "toolCallId": "c1",
            "delta": "echo partial",
        },
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "m1",
            "role": "assistant",
        },
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": "m1",
            "delta": "partial answer",
        },
        {"type": "RUN_ERROR", "message": "transport ended"},
    )

    assert len(recorder.batches) == 1
    rows = {row["id"]: row for row in recorder.batches[0][1]}
    assert rows["tool:c1"]["tool"]["status"] == "error"
    assert rows["tool:c1"]["tool"]["args"] == "echo partial"
    assert rows["m1"]["text"] == "partial answer"
    terminal = mutations[-5:]
    assert [mutation["op"] for mutation in terminal[:4]] == [
        "upsert",
        "settle",
        "upsert",
        "settle",
    ]
    assert reader._open_tools == {}
    assert reader._open_messages == {}


def test_snapshot_is_isolated_from_later_mutation() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    _feed(
        reader,
        {"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "Write"},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "c1", "content": "ok"},
        {"type": "RUN_FINISHED"},
    )
    recorded_tool = recorder.calls[0][1]["tool"]
    live_row = reader._events[-1]
    live_row["tool"]["result"] = "MUTATED"
    assert recorded_tool["result"] == "ok"


def test_no_recorder_means_no_behavior_change() -> None:
    reader = _bare_reader(recorder=None)
    _feed(
        reader,
        {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "x"},
        {"type": "TEXT_MESSAGE_END", "messageId": "m1"},
        {"type": "RUN_FINISHED"},
    )
    assert [e for e in reader._events if e.get("text")]


def test_finished_turn_is_one_ordered_recorder_batch() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    _feed(
        reader,
        {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "user"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "do it"},
        {"type": "TEXT_MESSAGE_END", "messageId": "m1"},
        {"type": "TOOL_CALL_START", "toolCallId": "c1", "toolCallName": "Write"},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "c1", "content": "ok"},
        {"type": "RUN_FINISHED"},
    )

    assert len(recorder.batches) == 1
    session, rows, cursor = recorder.batches[0]
    assert session == "osprey"
    assert [row["id"] for row in rows] == ["m1", "tool:c1"]
    assert cursor


def test_recorder_backpressure_retries_the_same_turn_boundary_on_pong() -> None:
    class BackpressuredRecorder(FakeRecorder):
        def __init__(self):
            super().__init__()
            self.blocked = True

        def record_batch(self, session, rows, *, cursor=None):
            if self.blocked:
                self.blocked = False
                raise RuntimeError("queue full")
            super().record_batch(session, rows, cursor=cursor)

    recorder = BackpressuredRecorder()
    reader = _bare_reader(recorder)
    _feed(
        reader,
        {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "one"},
        {"type": "TEXT_MESSAGE_END", "messageId": "m1"},
        {"type": "RUN_FINISHED"},
    )

    assert recorder.batches == []
    assert len(reader._pending_record_turns) == 1
    reader._consume_message(json.dumps({"t": "pong"}))

    assert len(recorder.batches) == 1
    assert [row["id"] for row in recorder.batches[0][1]] == ["m1"]
    assert reader._pending_record_turns == deque()


def test_ws_url_seeds_after_id_from_recorder_cursor(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    recorder = FakeRecorder(cursor="123456")
    reader = ObserveReader("http://localhost:19999", {}, "osprey", recorder=recorder)
    assert "afterId=123456" in reader._ws_url()
    assert "historyTurns" not in reader._ws_url()


def test_cursorless_ws_url_requests_a_bounded_visible_history(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "osprey")
    assert f"historyTurns={observe._INITIAL_HISTORY_TURNS}" in reader._ws_url()


def test_input_err_is_surfaced_not_swallowed() -> None:
    """The gateway answers a rejected send with `input.err` (nexus WS contract);
    dropping it made denied sends silently vanish from the UI."""
    reader = ObserveReader.__new__(ObserveReader)
    reader.name = "t"
    reader._events = deque(maxlen=8)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._catalog = None
    reader._command_results = {}
    reader._steer_results = {}
    reader._input_errors = deque(maxlen=32)
    reader._lock = threading.Lock()
    reader._recorder = None

    reader._consume_message(
        json.dumps({"t": "input.err", "clientMessageId": "m1", "error": "policy denied"})
    )

    errors = reader.input_errors()
    assert len(errors) == 1
    assert errors[0]["clientMessageId"] == "m1"
    assert "policy denied" in errors[0]["error"]


def test_cursor_survives_bracket_frames_without_stream_id() -> None:
    reader = _bare_reader()
    reader._consume_message(
        json.dumps(
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": "m1",
                "delta": "done",
                "streamEventId": "42",
            }
        )
    )
    reader._consume_message(json.dumps({"type": "TEXT_MESSAGE_END", "messageId": "m1"}))
    reader._consume_message(json.dumps({"type": "RUN_FINISHED"}))

    assert reader._last_stream_id == "42"
    assert "afterId=42" in reader._ws_url()


def test_replayed_text_with_regenerated_message_id_is_collapsed() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)

    for message_id in ("s_osprey:stream:42:msg:1", "s_osprey:stream:42:msg:8"):
        for event in (
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": message_id,
                "role": "assistant",
                "streamEventId": "42",
            },
            {
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": message_id,
                "delta": "same finalized answer",
                "streamEventId": "42",
            },
            {
                "type": "TEXT_MESSAGE_END",
                "messageId": message_id,
                "streamEventId": "42",
            },
        ):
            reader._consume_message(json.dumps(event))

    reader._consume_message(json.dumps({"type": "RUN_FINISHED", "streamEventId": "43"}))

    assert [row["text"] for row in reader.tail()] == ["same finalized answer"]
    assert len(recorder.calls) == 1


def test_steer_reply_is_correlated_for_backend_waiter() -> None:
    reader = _bare_reader()
    reader._consume_message(
        json.dumps(
            {
                "t": "steer.ack",
                "clientMessageId": "st1",
                "accepted": True,
                "delivery": "steered",
                "turnId": "turn-1",
            }
        )
    )
    assert reader.steer_result("st1") == {
        "t": "steer.ack",
        "clientMessageId": "st1",
        "accepted": True,
        "delivery": "steered",
        "turnId": "turn-1",
    }


def test_settled_message_redelivery_never_duplicates_or_mangles(monkeypatch) -> None:
    """A reconnect whose afterId lands MID-MESSAGE redelivers tail deltas and
    the settled text for an already-rendered messageId. Without the settled
    guard this minted a fresh row starting with the tail fragment — Owner's
    live 'erHello peter' bubbles (2026-07-11; the store was clean)."""
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "peter")
    _feed(
        reader,
        {"type": "TEXT_MESSAGE_START", "messageId": "m1", "role": "user"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "Hello pet"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "er"},
        {"type": "TEXT_MESSAGE_END", "messageId": "m1"},
    )
    # Reconnect replay: tail delta first, then the full text, then END again.
    _feed(
        reader,
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "er"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m1", "delta": "Hello peter"},
        {"type": "TEXT_MESSAGE_END", "messageId": "m1"},
    )
    texts = [e["text"] for e in reader._events if e.get("text")]
    assert texts == ["Hello peter"]
