"""ObserveReader → PactRecorder completed-turn emission.

Commit-once contract: deltas NEVER reach the recorder. Finalized message/tool
rows wait for RUN_FINISHED/RUN_ERROR, then one record_batch() mirrors the
canonical PACT turn boundary. Reconnects carry the recorder's durable cursor
as opaque `after`; an incomplete turn remains redrawable from Nexus, not durable.
"""

from __future__ import annotations

import base64
import asyncio
import fcntl
import json
import threading
import time
from collections import deque
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

from lens_nexus_plugin.projections import observe
from lens_nexus_plugin.projections.observe import ObserveReader


class FakeRecorder:
    def __init__(self, cursor: str | None = None):
        self.calls: list[tuple[str, dict, str | None]] = []
        self.batches: list[tuple[str, list[dict], str | None]] = []
        self._cursor = cursor
        self.sources = {}

    def bind_source(self, session, gateway, agent_id, session_id):
        source = (gateway, agent_id, session_id)
        if session in self.sources and self.sources[session] != source:
            raise RuntimeError("conflicting recorder source binding")
        self.sources[session] = source

    def record(self, session, row, *, cursor=None):
        self.calls.append((session, row, cursor))

    def record_batch(self, session, rows, *, cursor=None):
        snapshots = [dict(row) for row in rows]
        self.batches.append((session, snapshots, cursor))
        self.calls.extend((session, row, cursor) for row in snapshots)
        return True

    def cursor(self, session):
        return self._cursor


def _source_ready(**overrides):
    return {"type": "CUSTOM", "name": "nexus.recording.source", "value": {
        "version": 1, "mode": "retained-agent", "sessionId": "session-exact",
        "daemonBootId": "boot-A", **overrides,
    }}


def test_recording_url_selects_retained_source_without_changing_saved_checkpoint():
    checkpoint = _opaque_cursor("boot-A", 40)
    recorder = FakeRecorder(cursor=checkpoint)
    reader = _bound_reader(recorder)
    reader._separate_recording = True
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert query["replay"] == ["retained"]
    assert query["after"] == [checkpoint]
    assert "replay" not in parse_qs(urlsplit(reader._display_ws_url()).query)
    assert recorder.cursor("organizer") == checkpoint


@pytest.mark.parametrize("source", [None, _source_ready(version=True),
    _source_ready(mode="fanout"), _source_ready(sessionId="foreign"),
    _source_ready(daemonBootId="boot-B"), _source_ready(daemonBootId="")])
def test_recording_rejects_unverified_retained_source_without_committing(source):
    checkpoint = _opaque_cursor("boot-A", 40)
    recorder = FakeRecorder(cursor=checkpoint)
    reader = _bound_reader(recorder)
    reader._separate_recording = True
    reader._ws_url()
    frames = list(_recording_burst_frames(1))
    reader._consume_recording_message(json.dumps(frames[0]))
    if source is not None:
        reader._consume_recording_message(json.dumps(source))
    for event in frames[1:]:
        reader._consume_recording_message(json.dumps(event))
    assert reader._recording_stalled
    assert recorder.batches == []
    assert recorder.cursor("organizer") == checkpoint
    assert not reader._events


def test_retained_source_handshake_requires_binding_and_is_not_a_checkpoint():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    reader._separate_recording = True
    reader._ws_url()
    reader._consume_recording_message(json.dumps(_source_ready()))
    assert reader._recording_stalled
    assert recorder.batches == []
    assert recorder.cursor("organizer") is None


def test_retained_source_records_after_empty_ready_and_revalidates_on_reconnect():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    reader._separate_recording = True
    reader._ws_url()
    frames = list(_recording_burst_frames(1))
    reader._consume_recording_message(json.dumps(frames[0]))
    reader._consume_recording_message(json.dumps(_source_ready()))
    assert not reader._recording_stalled and recorder.batches == []
    assert recorder.cursor("organizer") is None
    for event in frames[1:]:
        reader._consume_recording_message(json.dumps(event))
    assert len(recorder.batches) == 1
    assert recorder.batches[0][2] == _opaque_cursor("boot-A", 2)
    assert not reader._events
    reader._ws_url()
    reader._consume_recording_message(json.dumps(frames[0]))
    reader._consume_recording_message(json.dumps(frames[1]))
    assert reader._recording_stalled, "each socket must confirm its retained source"
    assert len(recorder.batches) == 1


def _bare_reader(recorder=None) -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "organizer"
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
    # Historical synthetic fixtures explicitly opt out of canonical source proof.
    reader._recording_legacy_fixture = True
    reader.live = True
    return reader


def _feed(reader: ObserveReader, *events: dict) -> None:
    for i, event in enumerate(events):
        reader._consume_message(json.dumps({"streamEventId": f"e{i}", **event}))


@pytest.mark.parametrize("partial", [{}, {"expected_agent_id": "agent-exact"}, {"expected_session_id": "session-exact"}])
def test_registry_legacy_observer_cannot_poison_exact_recording(monkeypatch, partial):
    # Exercise real constructor and URL admission without opening a socket.
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    recorder = FakeRecorder()
    failures = []
    recorder.report_failure = lambda name, detail: failures.append((name, detail))
    registry = observe.ObserveRegistry(recorder=recorder)
    legacy = registry.ensure("http://localhost:19999", {}, "organizer", **partial)
    legacy._ws_url()
    assert failures == []
    assert legacy._recorder is None
    exact = registry.ensure("http://localhost:19999", {}, "organizer",
                            expected_agent_id="agent-exact", expected_session_id="session-exact")
    exact._ws_url()
    assert exact._recorder is recorder
    assert recorder.sources["organizer"] == ("http://localhost:19999", "agent-exact", "session-exact")
    assert failures == []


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
    assert session == "organizer"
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
    assert rows["tool:c1"]["tool"]["status"] == "unknown"  # observation settled, result absent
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
    assert rows["tool:c1"]["tool"]["status"] == "unknown"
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
    assert session == "organizer"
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
                return False
            return super().record_batch(session, rows, cursor=cursor)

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


def _completed_text_turn(reader: ObserveReader, turn: str) -> None:
    for index, event in enumerate((
        {"type": "TEXT_MESSAGE_START", "messageId": turn, "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": turn, "delta": turn},
        {"type": "TEXT_MESSAGE_END", "messageId": turn},
        {"type": "RUN_FINISHED"},
    )):
        reader._consume_message(json.dumps({
            "streamEventId": f"{turn}:{index}", **event,
        }))


def test_declined_admission_keeps_a_ahead_of_b_through_real_receive_path() -> None:
    class AdmissionRecorder(FakeRecorder):
        blocked = True

        def __init__(self):
            super().__init__(cursor="confirmed:0")
            self.attempts = []

        def record_batch(self, session, rows, *, cursor=None):
            self.attempts.append(([row["id"] for row in rows], cursor))
            if self.blocked:
                return False
            super().record_batch(session, rows, cursor=cursor)
            self._cursor = cursor
            return True

    recorder = AdmissionRecorder()
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    _completed_text_turn(reader, "B")

    assert recorder.batches == []
    assert [ids for ids, _ in recorder.attempts] == [["A"], ["A"]]
    assert [rows[0]["id"] for rows, _ in reader._pending_record_turns] == ["A", "B"]
    assert recorder.cursor("organizer") == "confirmed:0"
    visible_before = json.dumps(list(reader._events), sort_keys=True)

    recorder.blocked = False
    reader._consume_message(json.dumps({"t": "pong"}))

    assert [(rows[0]["id"], cursor) for _, rows, cursor in recorder.batches] == [
        ("A", "A:3"), ("B", "B:3"),
    ]
    assert recorder.cursor("organizer") == "B:3"
    assert not reader._pending_record_turns
    assert json.dumps(list(reader._events), sort_keys=True) == visible_before


@pytest.mark.parametrize("admitted", [None, False, {}, 1], ids=["none", "false", "dict", "int"])
def test_only_explicit_batch_admission_releases_the_oldest_turn(admitted) -> None:
    class UnconfirmedRecorder:
        calls = 0

        def record_batch(self, session, rows, *, cursor=None):
            self.calls += 1
            return admitted

    recorder = UnconfirmedRecorder()
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    assert [rows[0]["id"] for rows, _ in reader._pending_record_turns] == ["A"]
    reader._consume_message(json.dumps({"t": "pong"}))
    assert recorder.calls == (2 if admitted is False else 1)
    assert reader._recording_stalled is (admitted is not False)
    if admitted is not False:
        _completed_text_turn(reader, "B")
        assert recorder.calls == 1
        assert [rows[0]["id"] for rows, _ in reader._pending_record_turns] == ["A"]


def test_missing_batch_admission_never_falls_back_to_per_row_writes() -> None:
    class LegacyRecorder:
        def __init__(self):
            self.row_writes = []

        def record(self, session, row, *, cursor=None):
            self.row_writes.append(row)

    recorder = LegacyRecorder()
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    assert recorder.row_writes == []
    assert [rows[0]["id"] for rows, _ in reader._pending_record_turns] == ["A"]
    reader._consume_message(json.dumps({"t": "pong"}))
    _completed_text_turn(reader, "B")
    assert recorder.row_writes == []
    assert reader._recording_stalled is True


def test_batch_admission_does_not_advance_durable_checkpoint() -> None:
    recorder = FakeRecorder(cursor="unchanged-durable-checkpoint")
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    assert not reader._pending_record_turns
    assert len(recorder.batches) == 1
    assert recorder.cursor("organizer") == "unchanged-durable-checkpoint"


def test_exception_after_handoff_is_not_assumed_safe_to_retry() -> None:
    class AmbiguousRecorder:
        def __init__(self):
            self.handoffs = []

        def record_batch(self, session, rows, *, cursor=None):
            self.handoffs.append(([row["id"] for row in rows], cursor))
            raise RuntimeError("response lost after handoff")

    recorder = AmbiguousRecorder()
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    reader._consume_message(json.dumps({"t": "pong"}))

    assert recorder.handoffs == [(["A"], "A:3")]
    assert reader._recording_stalled is True
    assert [rows[0]["id"] for rows, _ in reader._pending_record_turns] == ["A"]


def test_recording_reconnect_uses_confirmed_cursor_not_visible_high_water() -> None:
    # Exact Gateway revision 1 cursor envelope; consumers must preserve this opaque value.
    cursor = base64.urlsafe_b64encode(json.dumps({
        "v": 1, "daemonBootId": "captured-boot", "id": 40,
    }, separators=(",", ":")).encode()).decode().rstrip("=")
    recorder = FakeRecorder(cursor=cursor)
    reader = _bare_reader(recorder)
    reader._base_url = "https://captured.example:4443"
    reader.expected_agent_id = "agent-exact"
    reader.expected_session_id = "session-exact"
    _completed_text_turn(reader, "B")
    assert reader._last_stream_id == "B:3"

    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert urlsplit(reader._ws_url()).netloc == "captured.example:4443"
    assert urlsplit(reader._ws_url()).scheme == "wss"
    assert query.get("after") == [cursor]
    assert "afterId" not in query
    assert "historyTurns" not in query
    assert query["agentId"] == ["agent-exact"]
    assert query["expectedSessionId"] == ["session-exact"]
    assert query["session"] == ["organizer"]
    assert reader._last_stream_id == "B:3"


def _opaque_cursor(boot: str, sequence: int) -> str:
    return base64.urlsafe_b64encode(json.dumps({
        "v": 1, "daemonBootId": boot, "id": sequence,
    }, separators=(",", ":")).encode()).decode().rstrip("=")


def _canonical_turn(reader: ObserveReader, *, boot: str = "boot-A") -> None:
    content_cursor = _opaque_cursor(boot, 41)
    terminal_cursor = _opaque_cursor(boot, 42)
    for event in (
        {"type": "RUN_STARTED", "runId": "run-A", "cursor": content_cursor},
        {"type": "TEXT_MESSAGE_START", "messageId": "canonical-A", "role": "assistant", "streamEventId": 41, "cursor": content_cursor},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "canonical-A", "delta": "answer", "streamEventId": 41, "cursor": content_cursor},
        {"type": "TEXT_MESSAGE_END", "messageId": "canonical-A", "streamEventId": 41, "cursor": content_cursor},
        {"type": "RUN_FINISHED", "runId": "run-A", "cursor": terminal_cursor},
    ):
        reader._consume_message(json.dumps({**event, "epoch": boot}))


def test_recorded_checkpoint_is_the_opaque_terminal_group_not_last_message_id() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    _canonical_turn(reader)
    assert len(recorder.batches) == 1
    assert recorder.batches[0][2] == _opaque_cursor("boot-A", 42)
    assert reader._last_stream_id == "41"  # display legacy high-water is separate


def test_changed_recording_epoch_cannot_commit_an_open_predecessor() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "open-A", "role": "assistant",
        "streamEventId": 41, "cursor": _opaque_cursor("boot-A", 41), "epoch": "boot-A",
    }))
    reader._consume_message(json.dumps({
        "type": "RUN_FINISHED", "runId": "foreign-terminal",
        "cursor": _opaque_cursor("boot-B", 42), "epoch": "boot-B",
    }))
    assert recorder.batches == []
    assert reader._recording_stalled is True


@pytest.mark.parametrize("cursor,epoch", [
    ("41", "boot-A"),
    ("not-an-opaque-cursor", "boot-A"),
    (_opaque_cursor("boot-B", 41), "boot-A"),
    (_opaque_cursor("boot-A", -1), "boot-A"),
    (_opaque_cursor("boot-A", 2**53), "boot-A"),
], ids=["numeric", "malformed", "contradictory-epoch", "negative", "unsafe-integer"])
def test_recording_rejects_unverified_cursor_metadata(cursor, epoch) -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    reader._consume_message(json.dumps({
        "type": "RUN_STARTED", "runId": "bad", "cursor": cursor, "epoch": epoch,
    }))
    _canonical_turn(reader)
    assert recorder.batches == []
    assert reader._recording_stalled is True


def test_saved_checkpoint_epoch_constrains_first_incoming_recording_frame() -> None:
    recorder = FakeRecorder(cursor=_opaque_cursor("boot-A", 40))
    reader = _bare_reader(recorder)
    assert parse_qs(urlsplit(reader._ws_url()).query)["after"] == [_opaque_cursor("boot-A", 40)]
    _canonical_turn(reader, boot="boot-B")
    assert recorder.batches == []
    assert reader._recording_stalled is True

def test_without_recording_reconnect_keeps_observed_cursor() -> None:
    reader = _bare_reader()
    _completed_text_turn(reader, "B")
    assert parse_qs(urlsplit(reader._ws_url()).query)["afterId"] == ["B:3"]


def test_recording_gap_cannot_adopt_server_resync_cursor_or_record_successor() -> None:
    recorder = FakeRecorder(cursor="confirmed:0")
    reader = _bare_reader(recorder)
    reader.turn_active = True
    reader._consume_message(json.dumps({
        "type": "CUSTOM",
        "name": "nexus.session.resync",
        "value": {
            "reason": "stale_cursor", "cursor": "server:90", "daemonBootId": "boot-B",
        },
        "cursor": "server:90", "epoch": "boot-B",
    }))
    assert reader.turn_active is True
    _completed_text_turn(reader, "successor")

    assert recorder.batches == []
    assert recorder.cursor("organizer") == "confirmed:0"
    assert reader._recording_stalled is True


def test_recording_gap_surfaces_through_recorder_error_without_opening_worker(tmp_path, monkeypatch) -> None:
    from lens_nexus_plugin.pact import pact_recorder

    def forbidden_worker(*args, **kwargs):
        pytest.fail("a gap must not open a native worker")

    monkeypatch.setattr(pact_recorder, "_RecorderWorker", forbidden_worker)
    recorder = pact_recorder.PactRecorder(tmp_path)
    errors = []
    recorder.set_on_error(lambda session, detail: errors.append((session, detail)))
    reader = _bare_reader(recorder)
    gap = json.dumps({
        "type": "CUSTOM", "name": "nexus.session.resync",
        "value": {"reason": "boot_mismatch", "cursor": "new-boot-cursor", "daemonBootId": "new-boot"},
    })

    reader._consume_message(gap)
    failure = recorder.error("organizer")
    assert failure is not None and "boot_mismatch" in failure
    reader._consume_message(gap)
    _completed_text_turn(reader, "B")
    assert errors == [("organizer", failure)]
    assert recorder.error("other") is None
    with pytest.raises(RuntimeError, match="boot_mismatch"):
        recorder.record_batch("organizer", [{"id": "B", "text": "B"}], cursor="new-boot-cursor")


def test_gap_retains_unadmitted_predecessor_and_partial_rows_without_live_reset() -> None:
    class BlockedRecorder(FakeRecorder):
        def record_batch(self, session, rows, *, cursor=None):
            return False

    recorder = BlockedRecorder(cursor="confirmed:0")
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    _feed(reader,
        {"type": "TEXT_MESSAGE_START", "messageId": "partial", "role": "assistant"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "partial", "delta": "unfinished"},
        {"type": "TEXT_MESSAGE_END", "messageId": "partial"},
    )
    pending_before = json.dumps(reader._pending_record_rows, sort_keys=True)
    live_before = json.dumps(list(reader._events), sort_keys=True)
    reader.turn_active = True
    reader._consume_message(json.dumps({
        "type": "CUSTOM", "name": "nexus.session.resync",
        "value": {"reason": "stale_cursor", "cursor": "latest", "daemonBootId": "boot"},
    }))
    reader._consume_message(json.dumps({"t": "pong"}))
    reader._flush_record_batch()

    assert reader._recording_stalled is True
    assert [rows[0]["id"] for rows, _ in reader._pending_record_turns] == ["A"]
    assert json.dumps(reader._pending_record_rows, sort_keys=True) == pending_before
    assert json.dumps(list(reader._events), sort_keys=True) == live_before
    assert reader.turn_active is True
    assert recorder.batches == []


def test_receive_replay_rebuilds_lost_unadmitted_batches_despite_visible_dedupe() -> None:
    class AdmissionRecorder(FakeRecorder):
        blocked = True

        def record_batch(self, session, rows, *, cursor=None):
            if self.blocked:
                return False
            super().record_batch(session, rows, cursor=cursor)
            self._cursor = cursor
            return True

    recorder = AdmissionRecorder(cursor="confirmed:0")
    reader = _bare_reader(recorder)
    mutations = []
    reader._on_mutation = mutations.append
    _completed_text_turn(reader, "A")
    _completed_text_turn(reader, "B")
    assert recorder.batches == []
    visible_before = json.dumps(list(reader._events), sort_keys=True)
    mutation_count = len(mutations)
    reader.turn_active = True  # independent current live activity
    reader._pending_inputs = {"original": {"t": "steer", "text": "never replay"}}
    reader._steer_results = {"original": {"state": "pending"}}

    # Model loss of volatile, unadmitted staging while keeping the live view.
    # Draining the old queue on a duplicate frame must not satisfy this test:
    # replay must actually rebuild the rows from the incoming event sequence.
    # This is NOT evidence for the transport reconnect or overflow mechanism.
    reader._pending_record_turns.clear()
    reader._pending_record_rows.clear()

    recorder.blocked = False
    _completed_text_turn(reader, "A")
    _completed_text_turn(reader, "B")

    assert [(rows[0]["id"], cursor) for _, rows, cursor in recorder.batches] == [
        ("A", "A:3"), ("B", "B:3"),
    ]
    assert json.dumps(list(reader._events), sort_keys=True) == visible_before
    assert len(mutations) == mutation_count
    assert reader.turn_active is True
    assert reader._pending_inputs == {"original": {"t": "steer", "text": "never replay"}}
    assert reader._steer_results == {"original": {"state": "pending"}}


def test_legacy_numeric_recorder_cursor_cannot_claim_cross_boot_continuity(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    recorder = FakeRecorder(cursor="123456")
    reader = ObserveReader("http://localhost:19999", {}, "organizer", recorder=recorder)
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert reader._recording_stalled is True
    assert "afterId" not in query and "after" not in query
    assert recorder.cursor("organizer") == "123456"


def test_cursorless_ws_url_requests_a_bounded_visible_history(monkeypatch) -> None:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://localhost:19999", {}, "organizer")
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
    reader._pending_inputs = {"m1": {"t": "input", "clientMessageId": "m1"}}
    reader._pending_mutations = {}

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


def test_unmarked_lookalike_ids_are_not_collapsed_by_equal_text() -> None:
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)

    for message_id in ("s_organizer:stream:42:msg:1", "s_organizer:stream:42:msg:8"):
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

    assert [row["text"] for row in reader.tail()] == ["same finalized answer"] * 2
    assert len(recorder.calls) == 2


def test_steer_reply_is_correlated_for_backend_waiter() -> None:
    reader = _bare_reader()
    reader.expected_agent_id = "a_organizer"
    reader.expected_session_id = "s_organizer"
    reader._pending_inputs = {"st1": {"t": "steer", "clientMessageId": "st1"}}
    reader._pending_mutations = {}
    reader._consume_message(
        json.dumps(
            {
                "t": "steer.ack",
                "sessionId": "s_organizer",
                "clientMessageId": "st1",
                "accepted": True,
                "delivery": "steered",
                "turnId": "turn-1",
            }
        )
    )
    assert reader.steer_result("st1") == {
        "t": "steer.ack",
        "sessionId": "s_organizer",
        "clientMessageId": "st1",
        "accepted": True,
        "delivery": "steered",
        "turnId": "turn-1",
    }


def test_settled_message_redelivery_never_duplicates_or_mangles(monkeypatch) -> None:
    """A reconnect whose afterId lands MID-MESSAGE redelivers tail deltas and
    the settled text for an already-rendered messageId. Without the settled
    guard this minted a fresh row starting with the tail fragment — Operator's
    live 'erHello peter' bubbles (the store was clean)."""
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


def _bound_reader(recorder):
    reader = _bare_reader(recorder)
    reader._recording_legacy_fixture = False
    reader.expected_agent_id = "agent-exact"
    reader.expected_session_id = "session-exact"
    reader._consume_message(json.dumps({
        "t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact",
    }))
    return reader


@pytest.mark.parametrize("missing", ["agent", "session", "bound", "metadata"])
def test_canonical_recording_requires_exact_captured_and_socket_binding(missing):
    recorder = FakeRecorder()
    reader = _bare_reader(recorder)
    reader._recording_legacy_fixture = False
    reader.expected_agent_id = None if missing == "agent" else "agent-exact"
    reader.expected_session_id = None if missing == "session" else "session-exact"
    if missing != "bound":
        reader._consume_message(json.dumps({
            "t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact",
        }))
    if missing == "metadata":
        _completed_text_turn(reader, "A")
    else:
        _canonical_turn(reader)
    assert recorder.batches == []
    assert reader._recording_stalled is True


def test_recording_reconnect_without_receipt_never_uses_visible_high_water():
    reader = _bare_reader(FakeRecorder())
    _completed_text_turn(reader, "A")
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert "afterId" not in query
    assert query["historyTurns"] == [str(observe._INITIAL_HISTORY_TURNS)]


def test_backlog_pressure_retains_a_and_every_predecessor(monkeypatch):
    class BlockedRecorder(FakeRecorder):
        errors = []

        def record_batch(self, session, rows, *, cursor=None):
            return False

        def report_failure(self, session, detail):
            self.errors.append(detail)

    monkeypatch.setattr(observe, "_PENDING_RECORD_TURN_LIMIT", 2)
    recorder = BlockedRecorder()
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    _completed_text_turn(reader, "B")
    frozen = json.dumps(list(reader._pending_record_turns), sort_keys=True)
    _completed_text_turn(reader, "C")
    assert json.dumps(list(reader._pending_record_turns), sort_keys=True) == frozen
    assert set(reader._pending_record_rows) == {"C"}
    assert reader._recording_stalled is True
    assert recorder.errors


def test_actual_receive_reconstruction_is_byte_stable_without_source_timestamp(monkeypatch):
    class BlockedRecorder(FakeRecorder):
        blocked = True
        attempts = []

        def record_batch(self, session, rows, *, cursor=None):
            self.attempts.append(json.dumps((rows, cursor), sort_keys=True))
            return False if self.blocked else super().record_batch(session, rows, cursor=cursor)

    recorder = BlockedRecorder()
    reader = _bound_reader(recorder)
    monkeypatch.setattr(observe.time, "time", lambda: 1)
    _canonical_turn(reader)
    before = recorder.attempts[0]
    reader._pending_record_turns.clear()
    reader._pending_record_rows.clear()
    recorder.blocked = False
    monkeypatch.setattr(observe.time, "time", lambda: 999)
    _canonical_turn(reader)
    assert len(recorder.batches) == 1
    assert recorder.attempts[-1] == before


def test_canonical_replay_does_not_reexecute_live_turn_boundaries():
    class BlockedRecorder(FakeRecorder):
        blocked = True

        def record_batch(self, session, rows, *, cursor=None):
            return False if self.blocked else super().record_batch(session, rows, cursor=cursor)

    recorder = BlockedRecorder(cursor=_opaque_cursor("boot-A", 40))
    reader = _bound_reader(recorder)
    mutations = []
    reader._on_mutation = mutations.append
    _canonical_turn(reader)
    reader.turn_active = True
    reader._pending_inputs = {"original": {"t": "steer", "text": "unchanged"}}
    reader._steer_results = {"original": {"state": "pending"}}
    before = json.dumps((list(reader._events), mutations), sort_keys=True)
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert query["after"] == [_opaque_cursor("boot-A", 40)]
    reader._consume_message(json.dumps({
        "t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact",
    }))
    reader._pending_record_turns.clear()
    recorder.blocked = False
    _canonical_turn(reader)
    assert len(recorder.batches) == 1
    assert json.dumps((list(reader._events), mutations), sort_keys=True) == before
    assert reader.turn_active is True
    assert reader._pending_inputs == {"original": {"t": "steer", "text": "unchanged"}}
    assert reader._steer_results == {"original": {"state": "pending"}}
    assert reader._last_stream_id == "41"


def test_replayed_retained_batches_are_not_readmitted_after_fifo_drain():
    class BlockedRecorder(FakeRecorder):
        blocked = True

        def record_batch(self, session, rows, *, cursor=None):
            return False if self.blocked else super().record_batch(session, rows, cursor=cursor)

    recorder = BlockedRecorder()
    reader = _bare_reader(recorder)
    _completed_text_turn(reader, "A")
    _completed_text_turn(reader, "B")
    recorder.blocked = False
    _completed_text_turn(reader, "A")
    _completed_text_turn(reader, "B")
    assert [rows[0]["id"] for _, rows, _ in recorder.batches] == ["A", "B"]


@pytest.mark.parametrize("text", ["same finalized answer", "different finalized answer"])
def test_regenerated_source_message_ids_have_stable_recording_identity(text):
    def receive(reader, message_id, content):
        for event in (
            {"type": "TEXT_MESSAGE_START", "messageId": message_id, "role": "assistant"},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": message_id, "delta": content},
            {"type": "TEXT_MESSAGE_END", "messageId": message_id},
            {"type": "RUN_FINISHED"},
        ):
            reader._consume_message(json.dumps({
                **event, "streamEventId": 41, "cursor": _opaque_cursor("boot-A", 41),
                "epoch": "boot-A", "timestamp": 123,
                "nexusMessageOrigin": {"kind": "generated", "sessionId": "session-exact",
                    "sourceEventId": 41, "channel": "text"},
            }))

    original = FakeRecorder()
    replay = FakeRecorder()
    receive(_bound_reader(original), "s_organizer:stream:41:msg:1", "same finalized answer")
    receive(_bound_reader(replay), "s_organizer:stream:41:msg:8", text)
    first = original.batches[0][1][0]
    second = replay.batches[0][1][0]
    if text == "same finalized answer":
        # Raw producer messageId/mid are preserved (4ea46631b), while recording
        # identity (id, occurrenceId) and all other fields stay identical.
        assert first["id"] == second["id"]
        assert first["occurrenceId"] == second["occurrenceId"]
        assert {k: v for k, v in first.items() if k not in ("messageId", "mid")} == {
            k: v for k, v in second.items() if k not in ("messageId", "mid")
        }
        assert first["messageId"] == first["mid"] == "s_organizer:stream:41:msg:1"
        assert second["messageId"] == second["mid"] == "s_organizer:stream:41:msg:8"
    else:
        # Identity is source-owned; changed payload is not a fresh occurrence.
        # Native immutable-batch validation, not text hashing, rejects drift.
        assert first["id"] == second["id"]
        assert first["text"] != second["text"]


@pytest.mark.parametrize("field", ["agentId", "sessionId"])
def test_foreign_canonical_frame_stalls_before_recording(field):
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    reader._consume_message(json.dumps({
        "type": "RUN_STARTED", "cursor": _opaque_cursor("boot-A", 41),
        "epoch": "boot-A", field: "foreign",
    }))
    _canonical_turn(reader)
    assert reader._recording_stalled
    assert recorder.batches == []


def test_socket_binding_must_be_reproved_after_reconnect():
    recorder = FakeRecorder(cursor=_opaque_cursor("boot-A", 40))
    reader = _bound_reader(recorder)
    reader._ws_url()
    _canonical_turn(reader)
    assert recorder.batches == []
    assert reader._recording_stalled


def test_open_turn_pressure_keeps_partial_predecessor_bounded(monkeypatch):
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    monkeypatch.setattr(observe, "MAX_TURN_ROWS", 2)
    for row_id in ("A", "B", "C", "D"):
        reader._consume_message(json.dumps({
            "type": "TEXT_MESSAGE_START", "messageId": row_id,
            "streamEventId": 41, "cursor": _opaque_cursor("boot-A", 41), "epoch": "boot-A",
        }))
    assert reader._recording_stalled
    assert [row["messageId"] for row in reader._recording_turn.rows.values()] == ["A", "B"]
    assert recorder.batches == []


def test_distinct_stable_message_ids_with_identical_text_are_not_semantically_dropped():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    for message_id in ("stable-A", "stable-B"):
        for event in (
            {"type": "TEXT_MESSAGE_START", "messageId": message_id},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": message_id, "delta": "same"},
            {"type": "TEXT_MESSAGE_END", "messageId": message_id},
        ):
            reader._consume_message(json.dumps({
                **event, "streamEventId": 41, "cursor": _opaque_cursor("boot-A", 41), "epoch": "boot-A",
            }))
    reader._consume_message(json.dumps({
        "type": "RUN_FINISHED", "cursor": _opaque_cursor("boot-A", 42), "epoch": "boot-A",
    }))
    assert [row["messageId"] for row in recorder.batches[0][1]] == ["stable-A", "stable-B"]
    assert len({row["id"] for row in recorder.batches[0][1]}) == 2


@pytest.mark.asyncio
async def test_socket_receive_replay_reconstructs_partial_recording_without_sending_controls():
    recorder = FakeRecorder(cursor=_opaque_cursor("boot-A", 40))
    reader = _bound_reader(recorder)
    reader._stop = threading.Event()
    reader._pending_inputs = {"original": {"t": "steer", "text": "never resend"}}
    reader._input_queue = observe._InputDeque()

    class ReadOnlySocket:
        close_code = 1006

        def __init__(self, frames):
            self.frames = frames

        async def __aiter__(self):
            for frame in self.frames:
                yield SimpleNamespace(type=observe.aiohttp.WSMsgType.TEXT, data=json.dumps(frame))

        async def send_json(self, frame):
            pytest.fail("recording replay must not send controls")

    bound = {"t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact"}
    frames = [{**event, "streamEventId": 41, "cursor": _opaque_cursor("boot-A", 41), "epoch": "boot-A"} for event in (
        {"type": "TEXT_MESSAGE_START", "messageId": "A"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "A", "delta": "first"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "A", "delta": " second"},
        {"type": "TEXT_MESSAGE_END", "messageId": "A"},
    )]
    with pytest.raises(RuntimeError, match="websocket ended"):
        await reader._receive_messages(ReadOnlySocket(frames[:2]))
    assert recorder.batches == []
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert query["after"] == [_opaque_cursor("boot-A", 40)]
    with pytest.raises(RuntimeError, match="websocket ended"):
        await reader._receive_messages(ReadOnlySocket([
            bound, *frames,
            {"type": "RUN_FINISHED", "cursor": _opaque_cursor("boot-A", 42), "epoch": "boot-A"},
        ]))
    assert len(recorder.batches) == 1
    assert recorder.batches[0][1][0]["text"] == "first second"
    assert recorder.batches[0][2] == _opaque_cursor("boot-A", 42)
    assert reader._pending_inputs == {"original": {"t": "steer", "text": "never resend"}}
    assert reader._input_queue._items == deque()


def test_canonical_source_is_bound_before_any_cursor_lookup():
    class BoundRecorder(FakeRecorder):
        def cursor(self, session):
            assert self.sources[session] == ("http://localhost:19999", "agent-exact", "session-exact")
            return super().cursor(session)

    recorder = BoundRecorder(cursor=_opaque_cursor("boot-A", 40))
    reader = _bare_reader(recorder)
    reader._recording_legacy_fixture = False
    reader.expected_agent_id = "agent-exact"
    reader.expected_session_id = "session-exact"
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert query["after"] == [_opaque_cursor("boot-A", 40)]
    assert not reader._recording_stalled


@pytest.mark.parametrize("field,value", [
    ("_base_url", "http://foreign:19999"),
    ("expected_agent_id", "foreign-agent"),
    ("expected_session_id", "foreign-session"),
])
def test_equal_name_cannot_rebind_recording_to_another_canonical_source(field, value):
    recorder = FakeRecorder()
    first = _bound_reader(recorder)
    second = _bare_reader(recorder)
    second._recording_legacy_fixture = False
    second.expected_agent_id = "agent-exact"
    second.expected_session_id = "session-exact"
    setattr(second, field, value)
    second._ws_url()
    _canonical_turn(second)
    assert second._recording_stalled
    assert recorder.batches == []
    _canonical_turn(first)
    assert len(recorder.batches) == 1
    assert recorder.sources["organizer"] == ("http://localhost:19999", "agent-exact", "session-exact")


def test_canonical_recorder_without_source_binding_support_fails_closed():
    recorder = FakeRecorder()
    recorder.bind_source = None
    reader = _bound_reader(recorder)
    _canonical_turn(reader)
    assert reader._recording_stalled
    assert recorder.batches == []


def test_recording_row_order_follows_source_open_not_completion_order():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    for event in (
        {"type": "TEXT_MESSAGE_START", "messageId": "A"},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "A", "delta": "answer"},
        {"type": "TOOL_CALL_START", "toolCallId": "C", "toolCallName": "shell"},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "C", "content": "done"},
        {"type": "TEXT_MESSAGE_END", "messageId": "A"},
        {"type": "RUN_FINISHED"},
    ):
        reader._consume_message(json.dumps({
            **event, "streamEventId": 41, "cursor": _opaque_cursor("boot-A", 41), "epoch": "boot-A",
        }))
    assert [row.get("messageId") or f"tool:{row['tool']['id']}" for row in recorder.batches[0][1]] == ["A", "tool:C"]


@pytest.mark.parametrize("lose_unadmitted_staging", [False, True], ids=["retained", "reconstructed"])
def test_actual_native_observer_replay_keeps_unadmitted_a_before_b(tmp_path, lose_unadmitted_staging):
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder, _WORKER_IDLE_S

    recorder = PactRecorder(tmp_path)
    condition = threading.Condition()
    receipts = []
    errors = []

    def committed(session):
        checkpoint = recorder.cursor(session)
        with condition:
            receipts.append((session, checkpoint))
            condition.notify_all()

    def failed(session, detail):
        with condition:
            errors.append((session, detail))
            condition.notify_all()

    def await_receipts(count):
        with condition:
            assert condition.wait_for(lambda: len(receipts) >= count or errors, timeout=20)
            assert errors == []

    def receive_turn(reader, name, sequence):
        for event in (
            {"type": "RUN_STARTED", "runId": name},
            {"type": "TEXT_MESSAGE_START", "messageId": name, "role": "assistant"},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": name, "delta": name},
            {"type": "TEXT_MESSAGE_END", "messageId": name},
            {"type": "RUN_FINISHED", "runId": name},
        ):
            terminal = event["type"] == "RUN_FINISHED"
            reader._consume_message(json.dumps({
                **event, "epoch": "boot-A", "timestamp": 123 + sequence,
                "cursor": _opaque_cursor("boot-A", sequence + int(terminal)),
                **({"streamEventId": sequence} if event["type"].startswith("TEXT") else {}),
            }))

    recorder.set_on_commit(committed)
    recorder.set_on_error(failed)
    locks = []
    try:
        # Occupy both real worker slots with synthetic, advisory-locked lanes.
        # No mocked recorder/admission result can satisfy this causal gate.
        for session in ("occupied-1", "occupied-2"):
            directory = tmp_path / session
            directory.mkdir()
            lock = (directory / ".writer.lock").open("a+")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locks.append(lock)
            recorder.bind_source(session, "http://localhost:19999", session, session)
            assert recorder.record_batch(session, [{
                "id": session, "role": "agent", "text": "synthetic slot occupant", "when": 123,
            }], cursor=_opaque_cursor("boot-A", 1)) is True

        reader = _bound_reader(recorder)
        mutations = []
        reader._on_mutation = mutations.append
        receive_turn(reader, "A", 41)
        receive_turn(reader, "B", 43)
        assert [rows[0]["messageId"] for rows, _ in reader._pending_record_turns] == ["A", "B"]
        expected_ids = [[rows[0]["occurrenceId"]] for rows, _ in reader._pending_record_turns]
        assert recorder.cursor("organizer") is None
        assert not (tmp_path / "organizer" / "pact" / "session.pact").exists()
        visible = json.dumps((list(reader._events), mutations), sort_keys=True)
        reader.turn_active = True
        reader._pending_inputs = {"original": {"t": "steer", "text": "never resend"}}

        query = parse_qs(urlsplit(reader._ws_url()).query)
        assert "afterId" not in query and "after" not in query
        assert query["historyTurns"] == [str(observe._INITIAL_HISTORY_TURNS)]
        reader._consume_message(json.dumps({
            "t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact",
        }))
        if lose_unadmitted_staging:
            # Target A/B have never crossed admission: only source replay,
            # not draining old rows, can satisfy this reconstruction variant.
            reader._pending_record_turns.clear()
            reader._pending_record_rows.clear()
        for lock in locks:
            fcntl.flock(lock, fcntl.LOCK_UN)
        await_receipts(2)
        recorder._retire_idle(now=time.monotonic() + _WORKER_IDLE_S + 1)

        receive_turn(reader, "A", 41)
        await_receipts(3)
        assert [entry for entry in receipts if entry[0] == "organizer"] == [("organizer", _opaque_cursor("boot-A", 42))]
        assert recorder.cursor("organizer") == _opaque_cursor("boot-A", 42)
        receive_turn(reader, "B", 43)
        reader._consume_message(json.dumps({"t": "pong"}))
        await_receipts(4)
        recorder.flush(timeout=10)
        assert [entry for entry in receipts if entry[0] == "organizer"] == [
            ("organizer", _opaque_cursor("boot-A", 42)), ("organizer", _opaque_cursor("boot-A", 44)),
        ]
        assert not reader._pending_record_turns
        assert reader.turn_active is True
        assert reader._pending_inputs == {"original": {"t": "steer", "text": "never resend"}}
        assert json.dumps((list(reader._events), mutations), sort_keys=True) == visible

        handle = pactree.open_handle(tmp_path / "organizer" / "pact" / "session.pact", branch_id="main")
        try:
            assert handle.info()["revision"] == 2
            facts = handle.extensions(kind="pactree.append.receipt.v1", direction="before", limit=10)["rows"]
            assert [row["record"]["payload"]["row_ids"] for row in facts] == expected_ids
        finally:
            handle.close()
    finally:
        for lock in locks:
            lock.close()
        recorder.stop()


def _recording_burst_frames(count):
    yield {"t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact"}
    for number in range(count):
        for event in (
            {"type": "TEXT_MESSAGE_START", "messageId": f"burst-{number}", "role": "assistant"},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": f"burst-{number}", "delta": str(number)},
            {"type": "TEXT_MESSAGE_END", "messageId": f"burst-{number}"},
            {"type": "RUN_FINISHED", "runId": f"turn-{number}"},
        ):
            sequence = number * 2 + 1 + int(event["type"] == "RUN_FINISHED")
            yield {**event, "cursor": _opaque_cursor("boot-A", sequence), "epoch": "boot-A", "timestamp": 123,
                   **({"streamEventId": number * 2 + 1} if event["type"].startswith("TEXT") else {})}


class _RecordingBurstSocket:
    close_code = 1006

    def __init__(self, frames):
        self.frames = list(frames)
        self.consumed = 0
        self.exhausted = asyncio.Event()

    async def __aiter__(self):
        for frame in self.frames:
            self.consumed += 1
            yield SimpleNamespace(type=observe.aiohttp.WSMsgType.TEXT, data=json.dumps(frame))
        self.exhausted.set()
        await asyncio.Event().wait()

    async def send_json(self, frame):
        pytest.fail("recording socket must never send input, steer or application controls")


class _CapacityRecorder(FakeRecorder):
    def __init__(self, count):
        super().__init__()
        self.blocked = True
        self.failure = None
        self.total = count
        self.complete = asyncio.Event()
        self.blocked_once = asyncio.Event()
        self.failures = []

    def record_batch(self, session, rows, *, cursor=None):
        if self.blocked:
            self.blocked_once.set()
            return False
        result = super().record_batch(session, rows, cursor=cursor)
        self._cursor = cursor
        if len(self.batches) == self.total:
            self.complete.set()
        return result

    def error(self, session):
        return self.failure

    def report_failure(self, session, detail):
        self.failures.append(detail)


def _recording_receive(reader, socket):
    method = getattr(reader, "_receive_recording_messages", None)
    assert callable(method), "missing recording-only capacity-controlled receive path"
    return method(socket)


@pytest.mark.asyncio
async def test_recording_only_burst_backpressure_progresses_without_new_inbound_frames():
    count = 25
    recorder = _CapacityRecorder(count)
    reader = _bound_reader(recorder)
    reader._stop = threading.Event()
    socket = _RecordingBurstSocket(_recording_burst_frames(count))
    task = asyncio.create_task(_recording_receive(reader, socket))
    try:
        await asyncio.wait_for(recorder.blocked_once.wait(), 1)
        await asyncio.sleep(0.1)
        assert not reader._recording_stalled
        assert len(reader._pending_record_turns) <= observe._PENDING_RECORD_TURN_LIMIT
        assert socket.consumed < len(socket.frames)
        assert recorder.batches == []
        assert not reader._events
        recorder.blocked = False
        await asyncio.wait_for(recorder.complete.wait(), 3)
        await asyncio.wait_for(socket.exhausted.wait(), 1)
        assert [rows[0]["messageId"] for _, rows, _ in recorder.batches] == [f"burst-{i}" for i in range(count)]
        assert recorder.cursor("organizer") == _opaque_cursor("boot-A", count * 2)
        assert not reader._pending_record_turns
        assert recorder.failures == []
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("finish", ["cancel", "stop", "failure"])
async def test_recording_capacity_wait_has_bounded_disposal_and_surfaces_failure(finish):
    recorder = _CapacityRecorder(25)
    reader = _bound_reader(recorder)
    reader._stop = threading.Event()
    socket = _RecordingBurstSocket(_recording_burst_frames(25))
    task = asyncio.create_task(_recording_receive(reader, socket))
    try:
        await asyncio.wait_for(recorder.blocked_once.wait(), 1)
        await asyncio.sleep(0.1)
        if finish == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 0.3)
        else:
            if finish == "stop":
                reader._stop.set()
            else:
                recorder.failure = "native predecessor rejected"
            await asyncio.wait_for(task, 0.3)
        assert recorder.batches == []
        assert reader._pending_record_turns[0][0][0]["messageId"] == "burst-0"
        assert reader._recording_stalled is (finish == "failure")
        assert bool(recorder.failures) is (finish == "failure")
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def test_live_control_socket_does_not_stage_recording_or_steal_recording_checkpoint(monkeypatch):
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    recorder = FakeRecorder(cursor=_opaque_cursor("boot-A", 99))
    reader = ObserveReader("http://localhost:19999", {}, "organizer", recorder=recorder,
                           expected_agent_id="agent-exact", expected_session_id="session-exact")
    for frame in _recording_burst_frames(2):
        reader._consume_message(json.dumps(frame))
    assert recorder.batches == []
    assert not reader._pending_record_turns
    assert [row["text"] for row in reader.tail()] == ["0", "1"]
    display_url = getattr(reader, "_display_ws_url", None)
    assert callable(display_url), "display and recording URL state must be separate"
    query = parse_qs(urlsplit(display_url()).query)
    # Opaque display frames resume via their own opaque cursor (7351cf060),
    # never falling back to bare afterId and never stealing the recorder's checkpoint (99).
    assert query["after"] == [_opaque_cursor("boot-A", 4)]
    assert "afterId" not in query


@pytest.mark.asyncio
async def test_paused_recording_does_not_block_live_steer_ack(monkeypatch):
    monkeypatch.setattr(threading.Thread, "start", lambda self: None)
    recorder = _CapacityRecorder(25)
    reader = ObserveReader("http://localhost:19999", {}, "organizer", recorder=recorder,
                           expected_agent_id="agent-exact", expected_session_id="session-exact")
    recording = asyncio.create_task(reader._receive_recording_messages(_RecordingBurstSocket(_recording_burst_frames(25))))
    control = None
    try:
        await asyncio.wait_for(recorder.blocked_once.wait(), 1)
        await asyncio.sleep(0.1)
        reader._pending_inputs["original"] = {"t": "steer", "clientMessageId": "original"}
        ack = {"t": "steer.ack", "sessionId": "session-exact", "clientMessageId": "original",
               "accepted": True, "delivery": "steered", "turnId": "active-turn"}
        control_socket = _RecordingBurstSocket([ack])
        control = asyncio.create_task(reader._receive_messages(control_socket))
        await asyncio.wait_for(control_socket.exhausted.wait(), 0.3)
        assert reader.steer_result("original") == ack
        assert recorder.blocked and recorder.batches == []
        assert not recording.done() and not reader._recording_stalled
    finally:
        tasks = [task for task in (recording, control) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_recording_subscription_survives_live_reconnect_and_owner_cancels_every_task(monkeypatch):
    reader = _bound_reader(FakeRecorder())
    reader._stop = threading.Event()
    reader._separate_recording = True
    monkeypatch.setattr(observe, "_BACKOFF_BASE_S", 0.01)
    second_live = asyncio.Event()
    actors = []
    starts = []
    partial = object()
    binding = object()
    reader._recording_turn = partial
    reader._recording_bound = binding

    async def recording():
        starts.append("recording")
        actors.append(asyncio.current_task())
        await asyncio.Event().wait()

    async def live():
        starts.append("live")
        if starts.count("live") == 1:
            await asyncio.sleep(0)
            raise RuntimeError("display transport reconnect")
        actors.append(asyncio.current_task())
        second_live.set()
        await asyncio.Event().wait()

    reader._run_recording_subscription = recording
    reader._run_ws_once = live
    owner = asyncio.create_task(reader._run_socket_pair())
    ready = asyncio.create_task(second_live.wait())
    try:
        done, _ = await asyncio.wait({owner, ready}, timeout=1, return_when=asyncio.FIRST_COMPLETED)
        assert ready in done and not owner.done(), "live reconnect must not dispose the recording subscription"
        assert starts.count("recording") == 1
        assert reader._recording_turn is partial
        assert reader._recording_bound is binding
        reader._stop.set()
        await asyncio.wait_for(owner, 0.3)
        assert all(task.done() for task in actors)
    finally:
        owner.cancel()
        ready.cancel()
        await asyncio.gather(owner, ready, return_exceptions=True)


def test_display_url_does_not_reset_recording_and_cursorless_recording_ignores_display():
    recorder = _CapacityRecorder(1)
    reader = _bound_reader(recorder)
    reader._separate_recording = True
    for frame in _recording_burst_frames(1):
        reader._consume_recording_message(json.dumps(frame))
    pending = json.dumps(list(reader._pending_record_turns), sort_keys=True)
    partial = reader._recording_turn
    bound = reader._recording_bound
    reader._last_stream_id = "900"
    assert parse_qs(urlsplit(reader._display_ws_url()).query)["afterId"] == ["900"]
    assert reader._recording_turn is partial and reader._recording_bound is bound
    assert json.dumps(list(reader._pending_record_turns), sort_keys=True) == pending
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert "afterId" not in query and "after" not in query
    assert query["historyTurns"] == [str(observe._INITIAL_HISTORY_TURNS)]
    assert json.dumps(list(reader._pending_record_turns), sort_keys=True) == pending


@pytest.mark.parametrize("frame", [
    {"t": "session.bound", "agentId": "foreign", "sessionId": "session-exact"},
    {"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "stale_cursor", "cursor": "never adopt"}},
])
def test_recording_only_binding_and_gap_failures_leave_live_controls_untouched(frame):
    recorder = _CapacityRecorder(1)
    reader = _bound_reader(recorder)
    reader.turn_active = True
    reader._pending_inputs = {"original": {"t": "steer", "text": "unchanged"}}
    for event in _recording_burst_frames(1):
        reader._consume_recording_message(json.dumps(event))
    reader._consume_recording_message(json.dumps(frame))
    assert reader._recording_stalled and recorder.failures
    assert reader._pending_record_turns[0][0][0]["messageId"] == "burst-0"
    assert recorder.batches == []
    assert reader.turn_active and reader.live
    assert reader._pending_inputs == {"original": {"t": "steer", "text": "unchanged"}}


@pytest.mark.asyncio
async def test_idle_recording_receive_retries_pending_turn_without_pong():
    recorder = _CapacityRecorder(1)
    reader = _bound_reader(recorder)
    reader._stop = threading.Event()
    socket = _RecordingBurstSocket(_recording_burst_frames(1))
    task = asyncio.create_task(reader._receive_recording_messages(socket))
    try:
        await asyncio.wait_for(socket.exhausted.wait(), 1)
        assert recorder.batches == []
        recorder.blocked = False
        await asyncio.wait_for(recorder.complete.wait(), 0.3)
        assert not reader._pending_record_turns and recorder.failures == []
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


class _AsyncContext:
    def __init__(self, value):
        self.value = value

    async def __aenter__(self):
        return self.value

    async def __aexit__(self, *args):
        return False


@pytest.mark.asyncio
async def test_recording_connector_preserves_auth_and_omits_receive_dependent_heartbeat(monkeypatch):
    headers = {"Authorization": "synthetic-test-only"}
    recorder = _CapacityRecorder(25)
    with monkeypatch.context() as construction:
        construction.setattr(threading.Thread, "start", lambda self: None)
        reader = ObserveReader("https://captured.example:4443", headers, "organizer", recorder=recorder,
                               expected_agent_id="agent-exact", expected_session_id="session-exact",
                               protocols=("nexus-csrf.synthetic-test",))
    headers["Authorization"] = "later-mutation"
    frames = list(_recording_burst_frames(25))
    frames.insert(1, _source_ready())
    socket = _RecordingBurstSocket(frames)
    connections = []

    class Session:
        def ws_connect(self, url, **kwargs):
            connections.append((url, kwargs))
            return _AsyncContext(socket)

    def client_session(*, headers):
        assert headers == {"Authorization": "synthetic-test-only"}
        return _AsyncContext(Session())

    monkeypatch.setattr(observe.aiohttp, "ClientSession", client_session)
    task = asyncio.create_task(reader._run_recording_subscription())
    try:
        await asyncio.wait_for(recorder.blocked_once.wait(), 1)
        await asyncio.sleep(0.1)
        assert len(connections) == 1
        url, kwargs = connections[0]
        assert urlsplit(url).netloc == "captured.example:4443"
        assert parse_qs(urlsplit(url).query)["expectedSessionId"] == ["session-exact"]
        assert kwargs["protocols"] == ("nexus-csrf.synthetic-test",)
        assert kwargs.get("heartbeat") is None, "a paused recording reader cannot service client PONG deadlines"
        assert not reader._recording_stalled and not task.done()
    finally:
        reader._stop.set()
        await asyncio.wait_for(task, 0.3)


@pytest.mark.asyncio
@pytest.mark.parametrize("rejection", [4401, 4403, 401, 403])
async def test_recording_auth_rejection_stalls_without_reconnect(rejection, monkeypatch):
    recorder = _CapacityRecorder(1)
    reader = _bound_reader(recorder)
    reader._stop = threading.Event()
    reader._recording_headers = {}
    reader._recording_protocols = ()
    attempts = []

    class Socket:
        close_code = rejection

        async def __aiter__(self):
            if False:
                yield None

    class Session:
        def ws_connect(self, url, **kwargs):
            attempts.append(url)
            if rejection < 1000:
                raise observe.aiohttp.WSServerHandshakeError(
                    SimpleNamespace(real_url=url), (), status=rejection, message="synthetic rejection",
                )
            return _AsyncContext(Socket())

    monkeypatch.setattr(observe.aiohttp, "ClientSession", lambda **kwargs: _AsyncContext(Session()))
    await asyncio.wait_for(reader._run_recording_subscription(), 0.2)
    assert len(attempts) == 1
    assert reader._recording_stalled and str(rejection) in recorder.failures[0]
    assert reader.live and recorder.batches == []


@pytest.mark.asyncio
async def test_actual_native_recording_only_receiver_handles_25_turn_burst(tmp_path):
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder

    recorder = PactRecorder(tmp_path)
    reader = _bound_reader(recorder)
    reader._stop = threading.Event()
    complete = asyncio.Event()
    failures = []
    commits = []
    loop = asyncio.get_running_loop()

    def on_commit(session):
        commits.append(session)
        if len(commits) == 25:
            loop.call_soon_threadsafe(complete.set)

    def on_error(session, detail):
        failures.append((session, detail))
        loop.call_soon_threadsafe(complete.set)

    recorder.set_on_commit(on_commit)
    recorder.set_on_error(on_error)
    task = asyncio.create_task(reader._receive_recording_messages(_RecordingBurstSocket(_recording_burst_frames(25))))
    try:
        await asyncio.wait_for(complete.wait(), 20)
        assert failures == []
        assert not reader._recording_stalled and not reader._pending_record_turns
        assert recorder.cursor("organizer") == _opaque_cursor("boot-A", 50)
        assert reader._events == deque(maxlen=500)
        handle = pactree.open_handle(tmp_path / "organizer" / "pact" / "session.pact", branch_id="main")
        try:
            assert handle.info()["revision"] == 25
            rows = handle.extensions(kind="pactree.append.receipt.v1", direction="before", limit=50)["rows"]
            from lens_nexus_plugin.projections.occurrence import text_occurrence_id
            source = ("http://localhost:19999", "agent-exact", "session-exact")
            assert [row["record"]["payload"]["row_ids"] for row in rows] == [
                [text_occurrence_id(source, f"burst-{i}", ("boot-A", i * 2 + 1))]
                for i in range(25)
            ]
        finally:
            handle.close()
    finally:
        reader._stop.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        recorder.stop()


def _new_retained_reader(recorder, monkeypatch, *, session="organizer") -> ObserveReader:
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        session,
        recorder=recorder,
        expected_agent_id="agent-exact",
        expected_session_id="session-exact",
    )
    reader._separate_recording = True
    return reader


def _bind_retained_socket(reader: ObserveReader, *, boot="boot-A") -> dict[str, list[str]]:
    query = parse_qs(urlsplit(reader._ws_url()).query)
    reader._consume_recording_message(json.dumps({
        "t": "session.bound",
        "agentId": "agent-exact",
        "sessionId": "session-exact",
    }))
    reader._consume_recording_message(json.dumps(_source_ready(daemonBootId=boot)))
    return query


def test_retained_recorder_same_reader_carries_tool_and_flushes_late_result_without_second_start_or_run_finished(
    tmp_path, monkeypatch
):
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    recorder = PactRecorder(tmp_path)
    reader = _new_retained_reader(recorder, monkeypatch)
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    c9 = _opaque_cursor("boot-A", 9)
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    c15 = _opaque_cursor("boot-A", 15)
    c16 = _opaque_cursor("boot-A", 16)
    c17 = _opaque_cursor("boot-A", 17)
    c18 = _opaque_cursor("boot-A", 18)
    occ_a = tool_occurrence_id(source, "call-shared", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "call-shared", ("boot-A", 16))
    try:
        _bind_retained_socket(reader, boot="boot-A")
        for frame in (
            {"type": "RUN_STARTED", "streamEventId": 9, "cursor": c9, "epoch": "boot-A", "timestamp": 100},
            {"type": "TOOL_CALL_START", "toolCallId": "call-shared", "toolCallName": "Edit", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 101},
            {"type": "TOOL_CALL_ARGS", "toolCallId": "call-shared", "delta": '{"file_path":"/work/a.py"}', "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 102},
            {"type": "RUN_FINISHED", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 103},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        assert not reader._recording_stalled
        assert recorder.error("organizer") is None
        assert recorder.cursor("organizer") == c12

        # Turn 2: synthetic RUN_STARTED + stamped RESULT for carried A (NO second START, NO RUN_FINISHED).
        for frame in (
            {"type": "RUN_STARTED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 200},
            {"type": "TOOL_CALL_RESULT", "toolCallId": "call-shared", "toolCallStartCursor": c10, "status": "completed", "content": "applied", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 201},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        assert not reader._recording_stalled
        assert recorder.error("organizer") is None
        assert recorder.cursor("organizer") == c14

        # A trailing empty RUN_FINISHED (if the harness later finishes a turn) must not stall or duplicate.
        reader._consume_recording_message(json.dumps({"type": "RUN_FINISHED", "streamEventId": 15, "cursor": c15, "epoch": "boot-A", "timestamp": 202}))
        recorder.flush()
        assert not reader._recording_stalled
        assert recorder.cursor("organizer") == c14

        # Turn 3: concurrent fresh tool B reusing the same native toolCallId "call-shared".
        for frame in (
            {"type": "TOOL_CALL_START", "toolCallId": "call-shared", "toolCallName": "Read", "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 300},
            {"type": "TOOL_CALL_RESULT", "toolCallId": "call-shared", "status": "completed", "content": "read-ok", "streamEventId": 17, "cursor": c17, "epoch": "boot-A", "timestamp": 301},
            {"type": "RUN_FINISHED", "streamEventId": 18, "cursor": c18, "epoch": "boot-A", "timestamp": 302},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        assert not reader._recording_stalled
        assert recorder.cursor("organizer") == c18
    finally:
        recorder.stop()

    # Turn 1's raw immutable record stays intact; Turn 2 added a distinct continuation record.
    handle = pactree.open_handle(tmp_path / "organizer" / "pact" / "session.pact", branch_id="main")
    try:
        surface = handle.stream(mode="message_surface", direction="before", limit=10)["rows"]
        assert len(surface) == 3
        turn1_child = surface[0]["payload"]["children"][0]
        assert turn1_child["aux"]["occurrence_id"] == occ_a
        assert turn1_child["aux"]["source_row_id"] == occ_a
        assert turn1_child["aux"]["tool_status"] == "unknown"
        assert turn1_child["parameters"] == {"file_path": "/work/a.py"}
        turn2_children = surface[1]["payload"]["children"]
        assert turn2_children[0]["aux"]["occurrence_id"] == occ_a
        assert turn2_children[0]["aux"]["source_row_id"].startswith(f"{occ_a}:cont:")
        assert turn2_children[1]["componentType"] == "tool_result"
        assert turn2_children[1]["content"] == "applied"
    finally:
        handle.close()

    page = session_transcript_page(pactree, tmp_path, "organizer", limit=10)
    assert [row["occurrenceId"] for row in page["events"]] == [occ_a, occ_b]
    assert page["events"][0]["tool"] == {
        "id": "call-shared",
        "name": "Edit",
        "status": "done",
        "args": '{"file_path": "/work/a.py"}',
        "result": "applied",
    }
    assert page["events"][1]["tool"]["result"] == "read-ok"


def test_retained_recorder_fresh_reader_authorizes_late_result_from_native_receipt_and_rejects_unproven(
    tmp_path, monkeypatch
):
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    c9 = _opaque_cursor("boot-A", 9)
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    occ_a = tool_occurrence_id(source, "call-fresh", ("boot-A", 10))

    # Session 1 writes Turn 1 and stops (zero in-memory carry survives).
    rec1 = PactRecorder(tmp_path)
    try:
        first_reader = _new_retained_reader(rec1, monkeypatch)
        _bind_retained_socket(first_reader, boot="boot-A")
        for frame in (
            {"type": "RUN_STARTED", "streamEventId": 9, "cursor": c9, "epoch": "boot-A", "timestamp": 100},
            {"type": "TOOL_CALL_START", "toolCallId": "call-fresh", "toolCallName": "Edit", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 101},
            {"type": "TOOL_CALL_ARGS", "toolCallId": "call-fresh", "delta": '{"file_path":"/work/b.py"}', "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 102},
            {"type": "RUN_FINISHED", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 103},
        ):
            first_reader._consume_recording_message(json.dumps(frame))
        rec1.flush()
        assert rec1.cursor("organizer") == c12
    finally:
        rec1.stop()

    # Session 2: brand-new reader seeded ONLY from the native receipt at c12.
    rec2 = PactRecorder(tmp_path)
    try:
        restarted_reader = _new_retained_reader(rec2, monkeypatch)
        query = _bind_retained_socket(restarted_reader, boot="boot-A")
        assert query["after"] == [c12]
        assert not getattr(restarted_reader, "_recording_carried_tools", {})
        for frame in (
            {"type": "RUN_STARTED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 200},
            {"type": "TOOL_CALL_RESULT", "toolCallId": "call-fresh", "toolCallStartCursor": c10, "status": "completed", "content": "fresh-ok", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 201},
        ):
            restarted_reader._consume_recording_message(json.dumps(frame))
        rec2.flush()
        assert not restarted_reader._recording_stalled
        assert rec2.error("organizer") is None
        assert rec2.cursor("organizer") == c14
    finally:
        rec2.stop()

    page = session_transcript_page(pactree, tmp_path, "organizer", limit=10)
    assert len(page["events"]) == 1
    assert page["events"][0]["occurrenceId"] == occ_a
    assert page["events"][0]["tool"]["args"] == '{"file_path": "/work/b.py"}'
    assert page["events"][0]["tool"]["status"] == "done"
    assert page["events"][0]["tool"]["result"] == "fresh-ok"

    # Negative controls on a fresh reader: unstamped, foreign-boot, and start_seq > receipt_seq must stall.
    c_foreign = _opaque_cursor("boot-B", 10)
    c15 = _opaque_cursor("boot-A", 15)
    c16 = _opaque_cursor("boot-A", 16)
    for bad_frame in (
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-bad", "status": "completed", "content": "no-stamp", "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 300},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-bad", "toolCallStartCursor": c_foreign, "status": "completed", "content": "foreign-boot", "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 300},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-bad", "toolCallStartCursor": c15, "status": "completed", "content": "after-receipt", "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 300},
    ):
        neg_rec = PactRecorder(tmp_path)
        try:
            neg_reader = _new_retained_reader(neg_rec, monkeypatch)
            _bind_retained_socket(neg_reader, boot="boot-A")
            neg_reader._consume_recording_message(json.dumps({"type": "RUN_STARTED", "streamEventId": 15, "cursor": c15, "epoch": "boot-A", "timestamp": 299}))
            neg_reader._consume_recording_message(json.dumps(bad_frame))
            assert neg_reader._recording_stalled is True
            assert neg_rec.cursor("organizer") == c14
        finally:
            neg_rec.stop()


def test_retained_recorder_cross_page_readback_preserves_native_cursors_and_records(
    tmp_path, monkeypatch
):
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    occ_a = tool_occurrence_id(source, "call-paged", ("boot-A", 10))

    recorder = PactRecorder(tmp_path)
    try:
        reader = _new_retained_reader(recorder, monkeypatch)
        _bind_retained_socket(reader, boot="boot-A")
        for frame in (
            {"type": "TOOL_CALL_START", "toolCallId": "call-paged", "toolCallName": "Edit", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 1000},
            {"type": "TOOL_CALL_ARGS", "toolCallId": "call-paged", "delta": '{"file_path":"/work/paged.py"}', "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 1001},
            {"type": "RUN_FINISHED", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 1002},
            {"type": "RUN_STARTED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 2000},
            {"type": "TOOL_CALL_RESULT", "toolCallId": "call-paged", "toolCallStartCursor": c10, "status": "completed", "content": "paged-done", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 2001},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        reader._drain_record_turns()
        recorder.flush()
        assert recorder.cursor("organizer") == c14
    finally:
        recorder.stop()

    page1 = session_transcript_page(pactree, tmp_path, "organizer", limit=1)
    assert page1["has_before"] is True
    before = page1["cursors"]["before"]
    assert before is not None and isinstance(before.get("row_id"), str)
    assert len(page1["events"]) == 1
    assert page1["events"][0]["occurrenceId"] == occ_a
    assert page1["events"][0]["tool"]["status"] == "done"
    assert page1["events"][0]["tool"]["result"] == "paged-done"

    page2 = session_transcript_page(
        pactree,
        tmp_path,
        "organizer",
        anchor_row_id=before["row_id"],
        anchor_seq=before.get("seq"),
        direction="before",
        limit=1,
    )
    assert page2["has_before"] is False
    assert len(page2["events"]) == 1
    assert page2["events"][0]["id"] == occ_a
    assert page2["events"][0]["occurrenceId"] == occ_a
    assert page2["events"][0]["when"] == 1000
    assert page2["events"][0]["tool"]["name"] == "Edit"
    assert json.loads(page2["events"][0]["tool"]["args"]) == {"file_path": "/work/paged.py"}
    assert page2["events"][0]["tool"]["status"] == "unknown"


@pytest.mark.parametrize("reader_mode", ["hot", "cold"])
def test_retained_recorder_continuation_payload_ops_and_cross_page_merge(
    tmp_path, monkeypatch, reader_mode
):
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.pactbin2_projection import (
        _merge_projected_tool_rows,
        session_transcript_page,
    )
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    c9 = _opaque_cursor("boot-A", 9)
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    c15 = _opaque_cursor("boot-A", 15)
    c16 = _opaque_cursor("boot-A", 16)
    c17 = _opaque_cursor("boot-A", 17)
    c18 = _opaque_cursor("boot-A", 18)
    c19 = _opaque_cursor("boot-A", 19)
    c20 = _opaque_cursor("boot-A", 20)
    c21 = _opaque_cursor("boot-A", 21)
    c22 = _opaque_cursor("boot-A", 22)
    c23 = _opaque_cursor("boot-A", 23)
    c24 = _opaque_cursor("boot-A", 24)
    occ_append = tool_occurrence_id(source, "call-append", ("boot-A", 10))
    occ_clear = tool_occurrence_id(source, "call-clear", ("boot-A", 13))
    occ_args = tool_occurrence_id(source, "call-args", ("boot-A", 15))

    # Case A: prefix before RUN_FINISHED + carried in_progress append:"suffix" + status-only append:"" -> "prefixsuffix".
    # Case B: prefix before RUN_FINISHED + carried empty replace (append:false, content:"") -> "".
    # Case C: non-empty args {"old":1} before RUN_FINISHED + full replacement ARGS (append:false, '{"replaced":true}') -> '{"replaced": true}'.
    turn1_frames = [
        {"type": "RUN_STARTED", "streamEventId": 9, "cursor": c9, "epoch": "boot-A", "timestamp": 100},
        {"type": "TOOL_CALL_START", "toolCallId": "call-append", "toolCallName": "Bash", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 101},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "call-append", "delta": '{"cmd":"echo"}', "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 102},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-append", "status": "in_progress", "content": "prefix", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 103},
        {"type": "TOOL_CALL_START", "toolCallId": "call-clear", "toolCallName": "Bash", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 104},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-clear", "status": "in_progress", "content": "prefix", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 105},
        {"type": "TOOL_CALL_START", "toolCallId": "call-args", "toolCallName": "Edit", "streamEventId": 15, "cursor": c15, "epoch": "boot-A", "timestamp": 106},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "call-args", "delta": '{"old":1}', "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 107},
        {"type": "RUN_FINISHED", "streamEventId": 17, "cursor": c17, "epoch": "boot-A", "timestamp": 108},
    ]
    turn2_frames = [
        {"type": "RUN_STARTED", "streamEventId": 18, "cursor": c18, "epoch": "boot-A", "timestamp": 200},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-append", "toolCallStartCursor": c10, "status": "in_progress", "append": True, "content": "suffix", "streamEventId": 19, "cursor": c19, "epoch": "boot-A", "timestamp": 201},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-clear", "toolCallStartCursor": c13, "status": "in_progress", "append": False, "content": "", "streamEventId": 20, "cursor": c20, "epoch": "boot-A", "timestamp": 202},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "call-args", "toolCallStartCursor": c15, "append": False, "delta": '{"replaced":true}', "streamEventId": 21, "cursor": c21, "epoch": "boot-A", "timestamp": 203},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-append", "toolCallStartCursor": c10, "status": "completed", "append": True, "content": "", "streamEventId": 22, "cursor": c22, "epoch": "boot-A", "timestamp": 204},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-clear", "toolCallStartCursor": c13, "status": "completed", "append": False, "content": "", "streamEventId": 22, "cursor": c22, "epoch": "boot-A", "timestamp": 204},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call-args", "toolCallStartCursor": c15, "status": "completed", "content": "done-args", "streamEventId": 23, "cursor": c23, "epoch": "boot-A", "timestamp": 205},
        {"type": "RUN_FINISHED", "streamEventId": 24, "cursor": c24, "epoch": "boot-A", "timestamp": 206},
    ]

    if reader_mode == "hot":
        rec = PactRecorder(tmp_path)
        try:
            reader = _new_retained_reader(rec, monkeypatch)
            _bind_retained_socket(reader, boot="boot-A")
            for frame in turn1_frames + turn2_frames:
                reader._consume_recording_message(json.dumps(frame))
            rec.flush()
            reader._drain_record_turns()
            rec.flush()
            assert not reader._recording_stalled
            assert rec.cursor("organizer") == c23
        finally:
            rec.stop()
    else:
        rec1 = PactRecorder(tmp_path)
        try:
            first_reader = _new_retained_reader(rec1, monkeypatch)
            _bind_retained_socket(first_reader, boot="boot-A")
            for frame in turn1_frames:
                first_reader._consume_recording_message(json.dumps(frame))
            rec1.flush()
            assert rec1.cursor("organizer") == c17
        finally:
            rec1.stop()
        rec2 = PactRecorder(tmp_path)
        try:
            restarted_reader = _new_retained_reader(rec2, monkeypatch)
            _bind_retained_socket(restarted_reader, boot="boot-A")
            assert not getattr(restarted_reader, "_recording_carried_tools", {})
            for frame in turn2_frames:
                restarted_reader._consume_recording_message(json.dumps(frame))
            rec2.flush()
            restarted_reader._drain_record_turns()
            rec2.flush()
            assert not restarted_reader._recording_stalled
            assert rec2.cursor("organizer") == c23
        finally:
            rec2.stop()

    # Same-page read-back
    same_page = session_transcript_page(pactree, tmp_path, "organizer", limit=10)
    by_occ = {row["occurrenceId"]: row for row in same_page["events"]}
    assert by_occ[occ_append]["tool"]["result"] == "prefixsuffix"
    assert by_occ[occ_append]["tool"]["status"] == "done"
    assert json.loads(by_occ[occ_append]["tool"]["args"]) == {"cmd": "echo"}
    assert by_occ[occ_clear]["tool"]["result"] == ""
    assert by_occ[occ_clear]["tool"]["status"] == "done"
    assert json.loads(by_occ[occ_args]["tool"]["args"]) == {"replaced": True}
    assert by_occ[occ_args]["tool"]["result"] == "done-args"

    # Cross-page read-back (Page 1 = Turn 2 only (3 rows); Page 2 = Turn 1 only (3 rows); merged via _merge_projected_tool_rows)
    page1 = session_transcript_page(pactree, tmp_path, "organizer", limit=3)
    assert page1["has_before"] is True
    before = page1["cursors"]["before"]
    page2 = session_transcript_page(
        pactree, tmp_path, "organizer",
        anchor_row_id=before["row_id"], anchor_seq=before.get("seq"),
        direction="before", limit=3,
    )
    p1_by_occ = {row["occurrenceId"]: row for row in page1["events"]}
    p2_by_occ = {row["occurrenceId"]: row for row in page2["events"]}
    assert p2_by_occ[occ_append]["tool"]["result"] == "prefix"
    assert p2_by_occ[occ_clear]["tool"]["result"] == "prefix"
    assert json.loads(p2_by_occ[occ_args]["tool"]["args"]) == {"old": 1}

    merged_append = _merge_projected_tool_rows(p2_by_occ[occ_append], p1_by_occ[occ_append])
    merged_clear = _merge_projected_tool_rows(p2_by_occ[occ_clear], p1_by_occ[occ_clear])
    merged_args = _merge_projected_tool_rows(p2_by_occ[occ_args], p1_by_occ[occ_args])
    assert merged_append["tool"]["result"] == "prefixsuffix"
    assert merged_clear["tool"]["result"] == ""
    assert json.loads(merged_args["tool"]["args"]) == {"replaced": True}
    assert "toolArgsMode" not in merged_append
    assert "toolResultMode" not in merged_append

    # Empty args replace (append: false, delta: "") also clears old non-empty args faithfully on cold/cross-page.
    empty_dir = tmp_path / "empty-args"
    rec_e1 = PactRecorder(empty_dir)
    try:
        re1 = _new_retained_reader(rec_e1, monkeypatch)
        _bind_retained_socket(re1, boot="boot-A")
        for frame in (
            {"type": "TOOL_CALL_START", "toolCallId": "call-empty", "toolCallName": "Edit", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 100},
            {"type": "TOOL_CALL_ARGS", "toolCallId": "call-empty", "delta": '{"old":1}', "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 101},
            {"type": "RUN_FINISHED", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 102},
        ):
            re1._consume_recording_message(json.dumps(frame))
        rec_e1.flush()
    finally:
        rec_e1.stop()
    rec_e2 = PactRecorder(empty_dir)
    try:
        re2 = _new_retained_reader(rec_e2, monkeypatch)
        _bind_retained_socket(re2, boot="boot-A")
        for frame in (
            {"type": "TOOL_CALL_ARGS", "toolCallId": "call-empty", "toolCallStartCursor": c10, "append": False, "delta": "", "streamEventId": 15, "cursor": c15, "epoch": "boot-A", "timestamp": 200},
            {"type": "TOOL_CALL_RESULT", "toolCallId": "call-empty", "toolCallStartCursor": c10, "status": "completed", "content": "ok", "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 201},
        ):
            re2._consume_recording_message(json.dumps(frame))
        rec_e2.flush()
        re2._drain_record_turns()
        rec_e2.flush()
    finally:
        rec_e2.stop()
    ep1 = session_transcript_page(pactree, empty_dir, "organizer", limit=1)
    eb = ep1["cursors"]["before"]
    ep2 = session_transcript_page(
        pactree, empty_dir, "organizer",
        anchor_row_id=eb["row_id"], anchor_seq=eb.get("seq"),
        direction="before", limit=1,
    )
    assert ep1["events"][0]["tool"]["args"] == ""
    assert ep1["events"][0]["toolArgsMode"] == "replace"
    merged_empty = _merge_projected_tool_rows(ep2["events"][0], ep1["events"][0])
    assert merged_empty["tool"]["args"] == ""
    assert session_transcript_page(pactree, empty_dir, "organizer", limit=10)["events"][0]["tool"]["args"] == ""


def test_retained_recorder_late_carried_result_in_real_run_waits_for_actual_run_finished(
    tmp_path, monkeypatch
):
    """Real RUN_STARTED + settled ordinary text + late carried A result must NOT flush/reset
    prematurely; both ordinary text and late A commit together on actual newer RUN_FINISHED."""
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    c9 = _opaque_cursor("boot-A", 9)
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    c15 = _opaque_cursor("boot-A", 15)
    c16 = _opaque_cursor("boot-A", 16)
    c17 = _opaque_cursor("boot-A", 17)
    c18 = _opaque_cursor("boot-A", 18)
    occ_a = tool_occurrence_id(source, "call-a", ("boot-A", 10))

    recorder = PactRecorder(tmp_path)
    try:
        reader = _new_retained_reader(recorder, monkeypatch)
        _bind_retained_socket(reader, boot="boot-A")
        for frame in (
            {"type": "RUN_STARTED", "streamEventId": 9, "cursor": c9, "epoch": "boot-A", "timestamp": 100},
            {"type": "TOOL_CALL_START", "toolCallId": "call-a", "toolCallName": "Bash", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 101},
            {"type": "RUN_FINISHED", "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 102},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        assert recorder.cursor("organizer") == c11

        # Turn 2: real RUN_STARTED + ordinary text END + late carried A result (NO RUN_FINISHED yet).
        for frame in (
            {"type": "RUN_STARTED", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 200},
            {"type": "TEXT_MESSAGE_START", "messageId": "m-turn2", "role": "assistant", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 201},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-turn2", "delta": "still running", "streamEventId": 14, "cursor": c14, "epoch": "boot-A", "timestamp": 202},
            {"type": "TEXT_MESSAGE_END", "messageId": "m-turn2", "streamEventId": 15, "cursor": c15, "epoch": "boot-A", "timestamp": 203},
            {"type": "TOOL_CALL_RESULT", "toolCallId": "call-a", "toolCallStartCursor": c10, "status": "completed", "content": "late-a-ok", "streamEventId": 16, "cursor": c16, "epoch": "boot-A", "timestamp": 204},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        assert not reader._recording_stalled
        # Must NOT have prematurely flushed Turn 2 or advanced cursor to c16!
        assert recorder.cursor("organizer") == c11
        assert len(reader._pending_record_rows) == 2
        assert len(reader._recording_turn.rows) == 2

        # Further text + actual newer RUN_FINISHED commits Turn 2 cleanly as ONE turn.
        for frame in (
            {"type": "TEXT_MESSAGE_START", "messageId": "m-turn2-tail", "role": "assistant", "streamEventId": 17, "cursor": c17, "epoch": "boot-A", "timestamp": 205},
            {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-turn2-tail", "delta": "finished", "streamEventId": 17, "cursor": c17, "epoch": "boot-A", "timestamp": 206},
            {"type": "TEXT_MESSAGE_END", "messageId": "m-turn2-tail", "streamEventId": 17, "cursor": c17, "epoch": "boot-A", "timestamp": 207},
            {"type": "RUN_FINISHED", "streamEventId": 18, "cursor": c18, "epoch": "boot-A", "timestamp": 208},
        ):
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        assert not reader._recording_stalled
        assert recorder.cursor("organizer") == c18
    finally:
        recorder.stop()

    page = session_transcript_page(pactree, tmp_path, "organizer", limit=10)
    assert [row["occurrenceId"] for row in page["events"] if row.get("role") == "tool"] == [occ_a]
    tool_row = next(row for row in page["events"] if row.get("role") == "tool")
    assert tool_row["tool"]["result"] == "late-a-ok"
    assert [row["text"] for row in page["events"] if row.get("role") == "agent"] == ["still running", "finished"]


def test_same_turn_carried_a_and_fresh_b_with_reused_tool_call_id_pair_strictly_by_evidence(
    tmp_path, monkeypatch
):
    """Turn 2 holding both carried A (toolCallStartCursor=C10, result-A) and fresh B
    (START@C20, result-B) with identical raw toolCallId='call_1' must pair result-A with
    occ_A and result-B with occ_B on same-page and cross-page PACT read-back."""
    import pactree
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.pactbin2_projection import (
        _merge_projected_tool_rows,
        session_transcript_page,
    )
    from lens_nexus_plugin.pact.session_projection import _turn_rows
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    c9 = _opaque_cursor("boot-A", 9)
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c18 = _opaque_cursor("boot-A", 18)
    c19 = _opaque_cursor("boot-A", 19)
    c20 = _opaque_cursor("boot-A", 20)
    c21 = _opaque_cursor("boot-A", 21)
    c22 = _opaque_cursor("boot-A", 22)
    c23 = _opaque_cursor("boot-A", 23)
    occ_a = tool_occurrence_id(source, "call_1", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "call_1", ("boot-A", 19))
    assert occ_a != occ_b

    turn1_frames = [
        {"type": "RUN_STARTED", "streamEventId": 9, "cursor": c9, "epoch": "boot-A", "timestamp": 100},
        {"type": "TOOL_CALL_START", "toolCallId": "call_1", "toolCallName": "Edit", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 101},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "call_1", "delta": '{"file_path":"/work/a.py"}', "streamEventId": 11, "cursor": c11, "epoch": "boot-A", "timestamp": 102},
        {"type": "RUN_FINISHED", "streamEventId": 12, "cursor": c12, "epoch": "boot-A", "timestamp": 103},
    ]
    turn2_frames = [
        {"type": "RUN_STARTED", "streamEventId": 18, "cursor": c18, "epoch": "boot-A", "timestamp": 200},
        {"type": "TOOL_CALL_START", "toolCallId": "call_1", "toolCallName": "Read", "streamEventId": 19, "cursor": c19, "epoch": "boot-A", "timestamp": 201},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "call_1", "delta": '{"file_path":"/work/b.py"}', "streamEventId": 20, "cursor": c20, "epoch": "boot-A", "timestamp": 202},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call_1", "toolCallStartCursor": c10, "status": "completed", "content": "result-A", "streamEventId": 21, "cursor": c21, "epoch": "boot-A", "timestamp": 203},
        {"type": "TOOL_CALL_RESULT", "toolCallId": "call_1", "status": "completed", "content": "result-B", "streamEventId": 22, "cursor": c22, "epoch": "boot-A", "timestamp": 204},
        {"type": "RUN_FINISHED", "streamEventId": 23, "cursor": c23, "epoch": "boot-A", "timestamp": 205},
    ]

    recorder = PactRecorder(tmp_path)
    try:
        reader = _new_retained_reader(recorder, monkeypatch)
        _bind_retained_socket(reader, boot="boot-A")
        for frame in turn1_frames + turn2_frames:
            reader._consume_recording_message(json.dumps(frame))
        recorder.flush()
        reader._drain_record_turns()
        recorder.flush()
        assert not reader._recording_stalled
        assert recorder.cursor("organizer") == c23
    finally:
        recorder.stop()

    handle = pactree.open_handle(tmp_path / "organizer" / "pact" / "session.pact", branch_id="main")
    try:
        surface = handle.stream(mode="message_surface", direction="before", limit=10)["rows"]
        assert len(surface) == 3
        turn2_a_children = surface[2]["payload"]["children"]
        turn2_b_children = surface[1]["payload"]["children"]
        same_turn_payload = {
            "id": "turn-combined-2",
            "role": "assistant",
            "created_at_ns": 205_000_000,
            "children": [*turn2_a_children, *turn2_b_children],
        }
        turn2_rows = _turn_rows(same_turn_payload)
        turn2_by_occ = {row["occurrenceId"]: row for row in turn2_rows}
        assert turn2_by_occ[occ_a]["tool"]["result"] == "result-A"
        assert turn2_by_occ[occ_b]["tool"]["result"] == "result-B"
    finally:
        handle.close()

    # Cross-page read-back: Page 1 = Turn 2 (both carried A and fresh B, limit=2), Page 2 = Turn 1 (origin A).
    page1 = session_transcript_page(pactree, tmp_path, "organizer", limit=2)
    assert page1["has_before"] is True
    p1_by_occ = {row["occurrenceId"]: row for row in page1["events"]}
    assert p1_by_occ[occ_a]["tool"]["result"] == "result-A"
    assert p1_by_occ[occ_b]["tool"]["result"] == "result-B"

    before = page1["cursors"]["before"]
    page2 = session_transcript_page(
        pactree, tmp_path, "organizer",
        anchor_row_id=before["row_id"], anchor_seq=before.get("seq"),
        direction="before", limit=1,
    )
    p2_by_occ = {row["occurrenceId"]: row for row in page2["events"]}
    assert p2_by_occ[occ_a]["tool"]["status"] == "unknown"
    merged_a = _merge_projected_tool_rows(p2_by_occ[occ_a], p1_by_occ[occ_a])
    assert merged_a["tool"] == {
        "id": "call_1",
        "name": "Edit",
        "status": "done",
        "args": '{"file_path": "/work/a.py"}',
        "result": "result-A",
    }
    assert p1_by_occ[occ_b]["tool"] == {
        "id": "call_1",
        "name": "Read",
        "status": "done",
        "args": '{"file_path": "/work/b.py"}',
        "result": "result-B",
    }

    # Same-page read-back merges Turn 1 + Turn 2 cleanly with distinct A and B results.
    full = session_transcript_page(pactree, tmp_path, "organizer", limit=10)
    assert [row["occurrenceId"] for row in full["events"]] == [occ_a, occ_b]
    assert full["events"][0]["tool"]["result"] == "result-A"
    assert full["events"][1]["tool"]["result"] == "result-B"

    # Ambiguous/mismatched-evidence negative: a result keyed to occ_B must NEVER attach to occ_A.
    mismatched_turn = {
        "id": "turn-mismatch",
        "role": "assistant",
        "created_at_ns": 1_000_000,
        "children": [
            {
                "id": "c-a",
                "componentType": "tool_call",
                "tool_call_id": "call_1",
                "tool_name": "Edit",
                "parameters": {},
                "aux": {"source_row_id": occ_a, "occurrence_id": occ_a},
            },
            {
                "id": "r-b",
                "componentType": "tool_result",
                "tool_call_id": "call_1",
                "success": True,
                "content": "wrong-B-result",
                "aux": {"source_row_id": occ_b, "occurrence_id": occ_b},
            },
        ],
    }
    mismatch_rows = _turn_rows(mismatched_turn)
    assert len(mismatch_rows) == 1
    assert mismatch_rows[0]["tool"]["status"] == "unknown"
    assert mismatch_rows[0]["tool"]["result"] == ""

    # _merge_projected_tool_rows: same-record and out-of-order continuation+continuation idempotence.
    c14_row = {
        "id": f"{occ_a}:cont:boot-A:14",
        "occurrenceId": occ_a,
        "streamEventId": "14",
        "sourceSeq": "14",
        "role": "tool",
        "when": 2000,
        "text": "",
        "toolArgsMode": "none",
        "toolResultMode": "append",
        "tool": {"id": "call_1", "name": "Edit", "status": "unknown", "args": "{}", "result": "-mid"},
    }
    c15_row = {
        "id": f"{occ_a}:cont:boot-A:15",
        "occurrenceId": occ_a,
        "streamEventId": "15",
        "sourceSeq": "15",
        "role": "tool",
        "when": 3000,
        "text": "",
        "toolArgsMode": "none",
        "toolResultMode": "append",
        "tool": {"id": "call_1", "name": "Edit", "status": "done", "args": "{}", "result": "-end"},
    }
    assert _merge_projected_tool_rows(c14_row, c14_row)["tool"]["result"] == "-mid"
    combined_cont = _merge_projected_tool_rows(c15_row, c14_row)
    assert combined_cont["id"] == f"{occ_a}:cont:boot-A:15"
    assert combined_cont["tool"]["result"] == "-mid-end"
    assert _merge_projected_tool_rows(combined_cont, c14_row)["tool"]["result"] == "-mid-end"
    assert _merge_projected_tool_rows(combined_cont, c15_row)["tool"]["result"] == "-mid-end"

    # Per-record continuation set-union fold:
    # Direction 1: singleton C15 merged with {C14, C15} (rep ID C15) does NOT drop C14.
    dir1 = _merge_projected_tool_rows(c15_row, combined_cont)
    assert dir1["id"] == f"{occ_a}:cont:boot-A:15"
    assert dir1["tool"]["result"] == "-mid-end"
    # Direction 2: {C14, C15} merged with singleton C15 does NOT double-append C15.
    dir2 = _merge_projected_tool_rows(combined_cont, c15_row)
    assert dir2["id"] == f"{occ_a}:cont:boot-A:15"
    assert dir2["tool"]["result"] == "-mid-end"

    # Partial overlap in BOTH directions with mixed append/replace ops + origin re-fold.
    c14_ops = {
        **c14_row,
        "toolArgsMode": "append",
        "tool": {**c14_row["tool"], "args": ',"mid":1'},
    }
    c15_ops = {
        **c15_row,
        "toolArgsMode": "append",
        "tool": {**c15_row["tool"], "args": ',"end":2'},
    }
    c16_ops = {
        "id": f"{occ_a}:cont:boot-A:16",
        "occurrenceId": occ_a,
        "streamEventId": "16",
        "sourceSeq": "16",
        "role": "tool",
        "when": 4000,
        "text": "",
        "toolArgsMode": "replace",
        "toolResultMode": "append",
        "tool": {"id": "call_1", "name": "Edit", "status": "done", "args": '{"replaced":true}', "result": "-tail"},
    }
    origin_ops = {
        "id": occ_a,
        "occurrenceId": occ_a,
        "streamEventId": "10",
        "sourceSeq": "12",
        "role": "tool",
        "when": 1000,
        "text": "",
        "tool": {"id": "call_1", "name": "Edit", "status": "unknown", "args": '{"start":0', "result": "prefix"},
    }
    agg_14_15 = _merge_projected_tool_rows(c14_ops, c15_ops)
    agg_15_16 = _merge_projected_tool_rows(c15_ops, c16_ops)
    for union in (
        _merge_projected_tool_rows(agg_14_15, agg_15_16),
        _merge_projected_tool_rows(agg_15_16, agg_14_15),
    ):
        assert union["id"] == f"{occ_a}:cont:boot-A:16"
        assert union["tool"]["result"] == "-mid-end-tail"
        assert union["tool"]["args"] == '{"replaced":true}'
        assert union["toolArgsMode"] == "replace"
        assert union["toolResultMode"] == "append"
        assert union["mergedContinuationIds"] == [
            f"{occ_a}:cont:boot-A:14",
            f"{occ_a}:cont:boot-A:15",
            f"{occ_a}:cont:boot-A:16",
        ]
        with_origin = _merge_projected_tool_rows(origin_ops, union)
        assert with_origin["id"] == occ_a
        assert with_origin["tool"]["result"] == "prefix-mid-end-tail"
        assert with_origin["tool"]["args"] == '{"replaced":true}'
        assert "toolArgsMode" not in with_origin
        assert "toolResultMode" not in with_origin

    # Origin + {C15}, then later merged with {C14, C15} -> re-folds origin + C14 + C15 cleanly.
    origin_plus_15 = _merge_projected_tool_rows(origin_ops, c15_ops)
    assert origin_plus_15["tool"]["result"] == "prefix-end"
    refolded = _merge_projected_tool_rows(origin_plus_15, agg_14_15)
    assert refolded["id"] == occ_a
    assert refolded["tool"]["result"] == "prefix-mid-end"
    assert refolded["tool"]["args"] == '{"start":0,"mid":1,"end":2'
    assert refolded["mergedContinuationIds"] == [
        f"{occ_a}:cont:boot-A:14",
        f"{occ_a}:cont:boot-A:15",
    ]

    # Two origin-bearing aggregates with nonempty args in BOTH directions.
    origin_c15_c16 = _merge_projected_tool_rows(
        _merge_projected_tool_rows(origin_ops, c15_ops),
        c16_ops,
    )
    origin_c14_c15 = _merge_projected_tool_rows(origin_ops, agg_14_15)
    assert origin_c15_c16["id"] == occ_a
    assert origin_c14_c15["id"] == occ_a
    for origin_union in (
        _merge_projected_tool_rows(origin_c15_c16, origin_c14_c15),
        _merge_projected_tool_rows(origin_c14_c15, origin_c15_c16),
    ):
        assert origin_union["id"] == occ_a
        assert origin_union["tool"]["result"] == "prefix-mid-end-tail"
        assert origin_union["tool"]["args"] == '{"replaced":true}'
        assert origin_union["mergedContinuationIds"] == [
            f"{occ_a}:cont:boot-A:14",
            f"{occ_a}:cont:boot-A:15",
            f"{occ_a}:cont:boot-A:16",
        ]

    # Cap preservation across both small 64-record cap and production 512-record cap:
    def _make_cap_cont(
        seq: int,
        *,
        total: int = 70,
        args_mode: str = "append",
        args: str | None = None,
        result_mode: str = "append",
        result: str | None = None,
    ) -> dict:
        tag = f"c{seq:02d}"
        return {
            "id": f"{occ_a}:cont:boot-A:{seq}",
            "occurrenceId": occ_a,
            "streamEventId": str(seq),
            "sourceSeq": str(seq),
            "role": "tool",
            "when": 1000 + seq,
            "text": "",
            "toolArgsMode": args_mode,
            "toolResultMode": result_mode,
            "tool": {
                "id": "call_1",
                "name": "Edit",
                "status": "done" if seq == total else "running",
                "args": args if args is not None else f',"{tag}":{seq}',
                "result": result if result is not None else f"|{tag}",
            },
        }

    cap_origin = {
        "id": occ_a,
        "occurrenceId": occ_a,
        "streamEventId": "0",
        "sourceSeq": "0",
        "role": "tool",
        "when": 1000,
        "text": "",
        "tool": {
            "id": "call_1",
            "name": "Edit",
            "status": "unknown",
            "args": '{"head":0',
            "result": "origin",
        },
    }
    expected_args_suffix = "".join(f',"c{seq:02d}":{seq}' for seq in range(1, 71))
    expected_result_suffix = "".join(f"|c{seq:02d}" for seq in range(1, 71))

    cont_only = _make_cap_cont(1)
    for seq in range(2, 71):
        cont_only = _merge_projected_tool_rows(
            cont_only, _make_cap_cont(seq), max_records=64
        )
    assert len(cont_only["continuationRecords"]) == 64
    assert len(cont_only["mergedContinuationIds"]) == 64
    assert cont_only["tool"]["args"] == expected_args_suffix
    assert cont_only["tool"]["result"] == expected_result_suffix

    cont_with_origin = _merge_projected_tool_rows(
        cap_origin, cont_only, max_records=64
    )
    assert cont_with_origin["id"] == occ_a
    assert len(cont_with_origin["continuationRecords"]) == 64
    assert len(cont_with_origin["mergedContinuationIds"]) == 64
    assert cont_with_origin["tool"]["args"] == f'{{"head":0{expected_args_suffix}'
    assert cont_with_origin["tool"]["result"] == f"origin{expected_result_suffix}"
    for seq in range(1, 7):
        cont_with_origin = _merge_projected_tool_rows(
            cont_with_origin, _make_cap_cont(seq), max_records=64
        )
    assert cont_with_origin["tool"]["args"] == f'{{"head":0{expected_args_suffix}'
    assert cont_with_origin["tool"]["result"] == f"origin{expected_result_suffix}"

    origin_70 = cap_origin
    for seq in range(1, 71):
        origin_70 = _merge_projected_tool_rows(
            origin_70, _make_cap_cont(seq), max_records=64
        )
    assert origin_70["id"] == occ_a
    assert len(origin_70["continuationRecords"]) == 64
    assert len(origin_70["mergedContinuationIds"]) == 64
    assert origin_70["tool"]["args"] == f'{{"head":0{expected_args_suffix}'
    assert origin_70["tool"]["result"] == f"origin{expected_result_suffix}"
    for seq in range(1, 7):
        origin_70 = _merge_projected_tool_rows(
            origin_70, _make_cap_cont(seq), max_records=64
        )
    assert len(origin_70["continuationRecords"]) == 64
    assert len(origin_70["mergedContinuationIds"]) == 64
    assert origin_70["tool"]["args"] == f'{{"head":0{expected_args_suffix}'
    assert origin_70["tool"]["result"] == f"origin{expected_result_suffix}"

    # Control 1 (production cap 512): C1..C70 vs C5..C74 in BOTH directions -> exact C1..C74 once.
    cont_1_70 = _make_cap_cont(1, total=74)
    for seq in range(2, 71):
        cont_1_70 = _merge_projected_tool_rows(cont_1_70, _make_cap_cont(seq, total=74))
    cont_5_74 = _make_cap_cont(5, total=74)
    for seq in range(6, 75):
        cont_5_74 = _merge_projected_tool_rows(cont_5_74, _make_cap_cont(seq, total=74))
    expected_74_args = "".join(f',"c{seq:02d}":{seq}' for seq in range(1, 75))
    expected_74_result = "".join(f"|c{seq:02d}" for seq in range(1, 75))
    for merged_c1 in (
        _merge_projected_tool_rows(cont_1_70, cont_5_74),
        _merge_projected_tool_rows(cont_5_74, cont_1_70),
    ):
        assert "previewIncomplete" not in merged_c1
        assert len(merged_c1["mergedContinuationIds"]) == 74
        assert merged_c1["tool"]["args"] == expected_74_args
        assert merged_c1["tool"]["result"] == expected_74_result

    # Control 2 (production cap 512): origin+C1..C70 vs no-origin+C1..C74 in BOTH directions.
    origin_1_70 = cap_origin
    for seq in range(1, 71):
        origin_1_70 = _merge_projected_tool_rows(origin_1_70, _make_cap_cont(seq, total=74))
    cont_1_74 = _make_cap_cont(1, total=74)
    for seq in range(2, 75):
        cont_1_74 = _merge_projected_tool_rows(cont_1_74, _make_cap_cont(seq, total=74))
    for merged_c2 in (
        _merge_projected_tool_rows(origin_1_70, cont_1_74),
        _merge_projected_tool_rows(cont_1_74, origin_1_70),
    ):
        assert merged_c2["id"] == occ_a
        assert "previewIncomplete" not in merged_c2
        assert len(merged_c2["mergedContinuationIds"]) == 74
        assert merged_c2["tool"]["args"] == f'{{"head":0{expected_74_args}'
        assert merged_c2["tool"]["result"] == f"origin{expected_74_result}"

    # Control 3: Compact explicit empty replace past cap (both >512 into originBase and via compacted cont),
    # then re-seed older origin with non-empty args/result -> empty stays "".
    cleared_origin = _merge_projected_tool_rows(
        cap_origin,
        _make_cap_cont(
            1,
            total=520,
            args_mode="replace",
            args="",
            result_mode="replace",
            result="",
        ),
    )
    for seq in range(2, 521):
        cleared_origin = _merge_projected_tool_rows(
            cleared_origin,
            _make_cap_cont(
                seq,
                total=520,
                args_mode="none",
                args="{}",
                result_mode="none",
                result="",
            ),
        )
    assert cleared_origin["originBase"]["argsReplaced"] is True
    assert cleared_origin["originBase"]["resultReplaced"] is True
    assert cleared_origin["tool"]["args"] == ""
    assert cleared_origin["tool"]["result"] == ""
    for reseeded in (
        _merge_projected_tool_rows(cleared_origin, cap_origin),
        _merge_projected_tool_rows(cap_origin, cleared_origin),
    ):
        assert reseeded["tool"]["args"] == ""
        assert reseeded["tool"]["result"] == ""
        assert reseeded["originBase"]["argsReplaced"] is True
        assert reseeded["originBase"]["resultReplaced"] is True

    cleared_cont = _make_cap_cont(
        1,
        total=520,
        args_mode="replace",
        args="",
        result_mode="replace",
        result="",
    )
    for seq in range(2, 521):
        cleared_cont = _merge_projected_tool_rows(
            cleared_cont,
            _make_cap_cont(
                seq,
                total=520,
                args_mode="none",
                args="{}",
                result_mode="none",
                result="",
            ),
        )
    for folded in (
        _merge_projected_tool_rows(cap_origin, cleared_cont),
        _merge_projected_tool_rows(cleared_cont, cap_origin),
    ):
        assert folded["tool"]["args"] == ""
        assert folded["tool"]["result"] == ""
        reseeded_again = _merge_projected_tool_rows(folded, cap_origin)
        assert reseeded_again["tool"]["args"] == ""
        assert reseeded_again["tool"]["result"] == ""

    # Control 4: Independently compacted partial overlaps fail closed with previewIncomplete=True
    # and omission marker ahead of exact uncompacted suffix records.
    chunk_1 = _make_cap_cont(1, total=14)
    for seq in range(2, 11):
        chunk_1 = _merge_projected_tool_rows(
            chunk_1, _make_cap_cont(seq, total=14), max_records=4
        )
    chunk_2 = _make_cap_cont(5, total=14)
    for seq in range(6, 15):
        chunk_2 = _merge_projected_tool_rows(
            chunk_2, _make_cap_cont(seq, total=14), max_records=4
        )
    for overlap in (
        _merge_projected_tool_rows(chunk_1, chunk_2, max_records=4),
        _merge_projected_tool_rows(chunk_2, chunk_1, max_records=4),
    ):
        assert overlap.get("previewIncomplete") is True
        assert (
            overlap["tool"]["result"]
            == "[earlier output incomplete — reload full history]\n|c12|c13|c14"
        )
        assert (
            overlap["tool"]["args"]
            == '[earlier output incomplete — reload full history]\n,"c12":12,"c13":13,"c14":14'
        )
        from lens_nexus_plugin.bridge_models import NexusObserveEvent

        validated = NexusObserveEvent.model_validate(overlap).model_dump(by_alias=True)
        assert validated["previewIncomplete"] is True

    # Origin compacted through C6 vs compacted C1..C11:
    origin_through_6 = cap_origin
    for seq in range(1, 11):
        origin_through_6 = _merge_projected_tool_rows(
            origin_through_6, _make_cap_cont(seq, total=14), max_records=4
        )
    assert origin_through_6["originBase"]["compactedThrough"]["id"] == f"{occ_a}:cont:boot-A:6"
    compacted_1_11 = _make_cap_cont(1, total=14)
    for seq in range(2, 15):
        compacted_1_11 = _merge_projected_tool_rows(
            compacted_1_11, _make_cap_cont(seq, total=14), max_records=4
        )
    for origin_overlap in (
        _merge_projected_tool_rows(origin_through_6, compacted_1_11, max_records=4),
        _merge_projected_tool_rows(compacted_1_11, origin_through_6, max_records=4),
    ):
        assert origin_overlap.get("previewIncomplete") is True
        assert (
            origin_overlap["tool"]["result"]
            == "[earlier output incomplete — reload full history]\n|c12|c13|c14"
        )

    # Exact uncompacted C1..C11 merged onto origin compacted through C6 stays 100% exact (no double-append).
    exact_through_11 = origin_through_6
    for seq in range(1, 12):
        exact_through_11 = _merge_projected_tool_rows(
            exact_through_11, _make_cap_cont(seq, total=14), max_records=4
        )
    assert "previewIncomplete" not in exact_through_11
    expected_11_result = "".join(f"|c{seq:02d}" for seq in range(1, 12))
    assert exact_through_11["tool"]["result"] == f"origin{expected_11_result}"

    # Case C: Uncompacted replace strictly after both compacted ranges cleanly resolves the field.
    resolved_overlap = _merge_projected_tool_rows(
        _merge_projected_tool_rows(chunk_1, chunk_2, max_records=4),
        _make_cap_cont(
            15,
            total=15,
            args_mode="replace",
            args='{"resolved":true}',
            result_mode="replace",
            result="resolved-clean",
        ),
        max_records=4,
    )
    assert "previewIncomplete" not in resolved_overlap
    assert resolved_overlap["tool"]["args"] == '{"resolved":true}'
    assert resolved_overlap["tool"]["result"] == "resolved-clean"

    # R10 Control (m_6936faec): Marked-incomplete origin O..C11 merged with independently
    # advanced origin + C5..C16 (compacted through C12, complete on its own) must hold the
    # incomplete marker in BOTH operand orders until exact per-field replacement after C12.
    incomplete_o_through_11 = _merge_projected_tool_rows(
        origin_through_6, compacted_1_11, max_records=4
    )
    assert incomplete_o_through_11.get("previewIncomplete") is True
    assert incomplete_o_through_11["originBase"].get("resultIncomplete") is True

    origin_c5_16 = cap_origin
    for seq in range(5, 17):
        origin_c5_16 = _merge_projected_tool_rows(
            origin_c5_16, _make_cap_cont(seq, total=18), max_records=4
        )
    assert "previewIncomplete" not in origin_c5_16
    assert (
        origin_c5_16["originBase"]["compactedThrough"]["id"]
        == f"{occ_a}:cont:boot-A:12"
    )

    expected_merged_result = (
        "[earlier output incomplete — reload full history]\n|c13|c14|c15|c16"
    )
    expected_merged_args = (
        '[earlier output incomplete — reload full history]\n,"c13":13,"c14":14,"c15":15,"c16":16'
    )
    for merged in (
        _merge_projected_tool_rows(incomplete_o_through_11, origin_c5_16, max_records=4),
        _merge_projected_tool_rows(origin_c5_16, incomplete_o_through_11, max_records=4),
    ):
        assert merged.get("previewIncomplete") is True
        assert merged["originBase"].get("argsIncomplete") is True
        assert merged["originBase"].get("resultIncomplete") is True
        assert merged["tool"]["result"] == expected_merged_result
        assert merged["tool"]["args"] == expected_merged_args

        after_args_replace = _merge_projected_tool_rows(
            merged,
            _make_cap_cont(
                17,
                total=18,
                args_mode="replace",
                args='{"recoveredArgs":17}',
                result_mode="none",
                result="",
            ),
            max_records=4,
        )
        assert after_args_replace.get("previewIncomplete") is True
        assert after_args_replace["tool"]["args"] == '{"recoveredArgs":17}'
        assert (
            after_args_replace["tool"]["result"]
            == "[earlier output incomplete — reload full history]\n|c13|c14|c15|c16"
        )

        after_result_replace = _merge_projected_tool_rows(
            after_args_replace,
            _make_cap_cont(
                18,
                total=18,
                args_mode="none",
                args="",
                result_mode="replace",
                result="exact-c18-result",
            ),
            max_records=4,
        )
        assert "previewIncomplete" not in after_result_replace
        assert after_result_replace["tool"]["args"] == '{"recoveredArgs":17}'
        assert after_result_replace["tool"]["result"] == "exact-c18-result"

    for merged_complete_disjoint in (
        _merge_projected_tool_rows(origin_through_6, origin_c5_16, max_records=4),
        _merge_projected_tool_rows(origin_c5_16, origin_through_6, max_records=4),
    ):
        assert merged_complete_disjoint.get("previewIncomplete") is True
        assert merged_complete_disjoint["tool"]["result"] == expected_merged_result
        assert merged_complete_disjoint["tool"]["args"] == expected_merged_args

    # R10 Addendum (m_4b5372f5): Compact C1, C3, C4, C5, C6 at cap 4 (missing C2) so [C1, C3]
    # holds only C1+C3. Known members C1/C3 stay suppressed; late exact C2 inside [C1, C3]
    # triggers previewIncomplete=True and preserves the omission marker.
    gapped_comp = _make_cap_cont(1, total=7)
    for seq in (3, 4, 5, 6):
        gapped_comp = _merge_projected_tool_rows(
            gapped_comp, _make_cap_cont(seq, total=7), max_records=4
        )
    assert "previewIncomplete" not in gapped_comp
    assert gapped_comp["continuationRecords"][0]["compactedIds"] == [
        f"{occ_a}:cont:boot-A:1",
        f"{occ_a}:cont:boot-A:3",
    ]
    for known_seq in (1, 3):
        reseeded_known = _merge_projected_tool_rows(
            gapped_comp, _make_cap_cont(known_seq, total=7), max_records=4
        )
        assert "previewIncomplete" not in reseeded_known
        assert reseeded_known["tool"]["result"] == "|c01|c03|c04|c05|c06"

    with_late_c2 = _merge_projected_tool_rows(
        gapped_comp,
        _make_cap_cont(
            2,
            total=7,
            args_mode="none",
            args="{}",
            result_mode="append",
            result="|c02",
        ),
        max_records=4,
    )
    assert with_late_c2.get("previewIncomplete") is True
    assert (
        with_late_c2["tool"]["result"]
        == "[earlier output incomplete — reload full history]\n|c04|c05|c06"
    )
    assert (
        with_late_c2["tool"]["args"]
        == ',"c01":1,"c03":3,"c04":4,"c05":5,"c06":6'
    )

    gapped_origin = cap_origin
    for seq in (1, 3, 4, 5, 6, 7):
        gapped_origin = _merge_projected_tool_rows(
            gapped_origin, _make_cap_cont(seq, total=7), max_records=4
        )
    assert "previewIncomplete" not in gapped_origin
    assert gapped_origin["originBase"]["compactedThrough"]["id"] == f"{occ_a}:cont:boot-A:3"
    assert gapped_origin["originBase"]["compactedIds"] == [
        f"{occ_a}:cont:boot-A:1",
        f"{occ_a}:cont:boot-A:3",
    ]
    assert (
        "previewIncomplete"
        not in _merge_projected_tool_rows(
            gapped_origin, _make_cap_cont(1, total=7), max_records=4
        )
    )
    origin_with_late_c2 = _merge_projected_tool_rows(
        gapped_origin, _make_cap_cont(2, total=7), max_records=4
    )
    assert origin_with_late_c2.get("previewIncomplete") is True
    assert (
        origin_with_late_c2["tool"]["result"]
        == "[earlier output incomplete — reload full history]\n|c04|c05|c06|c07"
    )

    # R11 Control 1 (upd_11c0bc91): Equal bytes with different compacted IDs must NOT be
    # treated as equal provenance. Independently compact O + append C1='x' and O + append C2='x'
    # at small cap (both result and args), test both orders, and preserve exact later-replace recovery.
    eq_origin = {
        **cap_origin,
        "tool": {**cap_origin["tool"], "args": "O", "result": "R"},
    }
    eq_res_a = _merge_projected_tool_rows(
        _merge_projected_tool_rows(
            eq_origin,
            _make_cap_cont(1, total=5, args_mode="none", args="", result_mode="append", result="x"),
            max_records=1,
        ),
        _make_cap_cont(3, total=5, args_mode="none", args="", result_mode="none", result=""),
        max_records=1,
    )
    eq_res_b = _merge_projected_tool_rows(
        _merge_projected_tool_rows(
            eq_origin,
            _make_cap_cont(2, total=5, args_mode="none", args="", result_mode="append", result="x"),
            max_records=1,
        ),
        _make_cap_cont(4, total=5, args_mode="none", args="", result_mode="none", result=""),
        max_records=1,
    )
    assert eq_res_a["originBase"]["result"] == "Rx"
    assert eq_res_b["originBase"]["result"] == "Rx"
    assert eq_res_a["originBase"]["compactedIds"] == [f"{occ_a}:cont:boot-A:1"]
    assert eq_res_b["originBase"]["compactedIds"] == [f"{occ_a}:cont:boot-A:2"]
    for merged_eq_res in (
        _merge_projected_tool_rows(eq_res_a, eq_res_b, max_records=1),
        _merge_projected_tool_rows(eq_res_b, eq_res_a, max_records=1),
    ):
        assert merged_eq_res.get("previewIncomplete") is True
        assert merged_eq_res["originBase"].get("resultIncomplete") is True
        assert not merged_eq_res["originBase"].get("argsIncomplete")
        assert (
            merged_eq_res["tool"]["result"]
            == "[earlier output incomplete — reload full history]"
        )
        assert merged_eq_res["tool"]["args"] == "O"
        recovered = _merge_projected_tool_rows(
            merged_eq_res,
            _make_cap_cont(5, total=5, args_mode="none", args="", result_mode="replace", result="Rxx"),
            max_records=1,
        )
        assert "previewIncomplete" not in recovered
        assert recovered["tool"]["result"] == "Rxx"
        assert recovered["tool"]["args"] == "O"

    eq_args_a = _merge_projected_tool_rows(
        _merge_projected_tool_rows(
            eq_origin,
            _make_cap_cont(1, total=5, args_mode="append", args="x", result_mode="none", result=""),
            max_records=1,
        ),
        _make_cap_cont(3, total=5, args_mode="none", args="", result_mode="none", result=""),
        max_records=1,
    )
    eq_args_b = _merge_projected_tool_rows(
        _merge_projected_tool_rows(
            eq_origin,
            _make_cap_cont(2, total=5, args_mode="append", args="x", result_mode="none", result=""),
            max_records=1,
        ),
        _make_cap_cont(4, total=5, args_mode="none", args="", result_mode="none", result=""),
        max_records=1,
    )
    assert eq_args_a["originBase"]["args"] == "Ox"
    assert eq_args_b["originBase"]["args"] == "Ox"
    for merged_eq_args in (
        _merge_projected_tool_rows(eq_args_a, eq_args_b, max_records=1),
        _merge_projected_tool_rows(eq_args_b, eq_args_a, max_records=1),
    ):
        assert merged_eq_args.get("previewIncomplete") is True
        assert merged_eq_args["originBase"].get("argsIncomplete") is True
        assert not merged_eq_args["originBase"].get("resultIncomplete")
        assert (
            merged_eq_args["tool"]["args"]
            == "[earlier output incomplete — reload full history]"
        )
        assert merged_eq_args["tool"]["result"] == "R"
        recovered = _merge_projected_tool_rows(
            merged_eq_args,
            _make_cap_cont(5, total=5, args_mode="replace", args="Oxx", result_mode="none", result=""),
            max_records=1,
        )
        assert "previewIncomplete" not in recovered
        assert recovered["tool"]["args"] == "Oxx"
        assert recovered["tool"]["result"] == "R"

    # R11 Control 2 (upd_1154f0f8): Incomplete [C1, C3] (resultIncomplete from late C2,
    # args clean) merged with clean [C1, C4] ({C1, C3, C4}, never saw C2) must preserve
    # resultIncomplete in BOTH operand orders and keep clean args intact until exact replace.
    clean_c1_c4 = _make_cap_cont(1, total=9)
    for seq in (3, 4, 5, 6, 7):
        clean_c1_c4 = _merge_projected_tool_rows(
            clean_c1_c4, _make_cap_cont(seq, total=9), max_records=4
        )
    assert "previewIncomplete" not in clean_c1_c4
    assert clean_c1_c4["continuationRecords"][0]["compactedIds"] == [
        f"{occ_a}:cont:boot-A:1",
        f"{occ_a}:cont:boot-A:3",
        f"{occ_a}:cont:boot-A:4",
    ]
    for merged_cont_subset in (
        _merge_projected_tool_rows(with_late_c2, clean_c1_c4, max_records=4),
        _merge_projected_tool_rows(clean_c1_c4, with_late_c2, max_records=4),
    ):
        assert merged_cont_subset.get("previewIncomplete") is True
        assert merged_cont_subset["continuationRecords"][0].get("resultIncomplete") is True
        assert not merged_cont_subset["continuationRecords"][0].get("argsIncomplete")
        assert (
            merged_cont_subset["tool"]["result"]
            == "[earlier output incomplete — reload full history]\n|c05|c06|c07"
        )
        assert (
            merged_cont_subset["tool"]["args"]
            == ',"c01":1,"c03":3,"c04":4,"c05":5,"c06":6,"c07":7'
        )
        cleared = _merge_projected_tool_rows(
            merged_cont_subset,
            _make_cap_cont(
                8,
                total=9,
                args_mode="none",
                args="",
                result_mode="replace",
                result="exact-c08-result",
            ),
            max_records=4,
        )
        assert "previewIncomplete" not in cleared
        assert cleared["tool"]["result"] == "exact-c08-result"
        assert (
            cleared["tool"]["args"]
            == ',"c01":1,"c03":3,"c04":4,"c05":5,"c06":6,"c07":7'
        )

    # Compacted origin [C1, C3, C4] (clean, never saw C2) merging with incomplete [C1, C3]
    # must NOT swallow resultIncomplete in either order, and keeps clean args intact.
    clean_origin_c1_c4 = cap_origin
    for seq in (1, 3, 4, 5, 6, 7, 8):
        clean_origin_c1_c4 = _merge_projected_tool_rows(
            clean_origin_c1_c4, _make_cap_cont(seq, total=9), max_records=4
        )
    assert "previewIncomplete" not in clean_origin_c1_c4
    assert clean_origin_c1_c4["originBase"]["compactedIds"] == [
        f"{occ_a}:cont:boot-A:1",
        f"{occ_a}:cont:boot-A:3",
        f"{occ_a}:cont:boot-A:4",
    ]
    for merged_origin_subset in (
        _merge_projected_tool_rows(clean_origin_c1_c4, with_late_c2, max_records=4),
        _merge_projected_tool_rows(with_late_c2, clean_origin_c1_c4, max_records=4),
    ):
        assert merged_origin_subset.get("previewIncomplete") is True
        assert merged_origin_subset["originBase"].get("resultIncomplete") is True
        assert not merged_origin_subset["originBase"].get("argsIncomplete")
        assert (
            merged_origin_subset["tool"]["result"]
            == "[earlier output incomplete — reload full history]\n|c05|c06|c07|c08"
        )
        assert (
            merged_origin_subset["tool"]["args"]
            == '{"head":0,"c01":1,"c03":3,"c04":4,"c05":5,"c06":6,"c07":7,"c08":8'
        )
        cleared = _merge_projected_tool_rows(
            merged_origin_subset,
            _make_cap_cont(
                9,
                total=9,
                args_mode="none",
                args="",
                result_mode="replace",
                result="exact-c09-result",
            ),
            max_records=4,
        )
        assert "previewIncomplete" not in cleared
        assert cleared["tool"]["result"] == "exact-c09-result"
        assert (
            cleared["tool"]["args"]
            == '{"head":0,"c01":1,"c03":3,"c04":4,"c05":5,"c06":6,"c07":7,"c08":8'
        )
