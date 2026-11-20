"""Exact-source OpenCode projection parity, without operator/provider I/O."""
import base64
import json
import os
from pathlib import Path

import pytest

from lens_nexus_plugin.tests.test_observe_recorder import _bare_reader, _feed
from lens_nexus_plugin.projections.observe import _RecordingTurn
from lens_nexus_plugin.pact.pact_recorder import _native_message, _default_engine, PactRecorder
from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
from lens_nexus_plugin.bridge_models import NexusObserveEvent

SOURCE = ("http://gateway", "agent", "session")


def frame(kind, seq, **fields):
    cursor = base64.urlsafe_b64encode(json.dumps({"v": 1, "daemonBootId": "boot", "id": seq}).encode()).decode().rstrip("=")
    return {"type": kind, "streamEventId": seq, "cursor": cursor, "epoch": "boot", **fields}


def project(events):
    reader = _bare_reader()
    reader._live_source_bound = SOURCE
    turn = _RecordingTurn()
    for event in events:
        _feed(reader, event)
        turn.consume(event, source=SOURCE)
    return list(reader._events), list(turn.rows.values())


@pytest.mark.parametrize("snapshot", ['{"x":2}', ""])
def test_snapshot_args_replace_in_both_projections(snapshot):
    live, saved = project([
        frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
        frame("TOOL_CALL_ARGS", 2, toolCallId="call", delta='{"x":1}', append=False),
        frame("TOOL_CALL_ARGS", 3, toolCallId="call", delta=snapshot, append=False),
        frame("TOOL_CALL_RESULT", 4, toolCallId="call", status="completed", content=""),
    ])
    assert live[0]["tool"]["args"] == saved[0]["tool"]["args"] == snapshot


@pytest.mark.parametrize("snapshot", ['{"x":2}', ""])
@pytest.mark.parametrize("completed", [True, False])
def test_args_snapshot_after_partial_result_refreshes_recording(snapshot, completed):
    events = [
        frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
        frame("TOOL_CALL_ARGS", 2, toolCallId="call", delta='{"x":1}', append=False),
        frame("TOOL_CALL_RESULT", 3, toolCallId="call", status="in_progress", content="partial"),
        frame("TOOL_CALL_ARGS", 4, toolCallId="call", delta=snapshot, append=False),
    ]
    if completed:
        events.append(frame("TOOL_CALL_RESULT", 5, toolCallId="call", status="completed", content="done"))
    events.append(frame("RUN_FINISHED", 6))
    live, saved = project(events)
    assert live[0]["tool"]["args"] == saved[0]["tool"]["args"] == snapshot
    assert live[0]["tool"]["status"] == saved[0]["tool"]["status"] == ("done" if completed else "unknown")


@pytest.mark.parametrize("terminal", ["RUN_ERROR", "RUN_FINISHED"])
def test_partial_result_is_not_success_and_retains_appended_bytes(terminal):
    live, saved = project([
        frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
        frame("TOOL_CALL_RESULT", 2, toolCallId="call", status="in_progress", content="part", append=True),
        frame("TOOL_CALL_RESULT", 3, toolCallId="call", status="in_progress", content="ial", append=True),
        frame(terminal, 4),
    ])
    for row in (live[0], saved[0]):
        assert row["tool"]["status"] == "unknown"
        assert row["tool"]["result"] == "partial"
        native = _native_message(None, row, turn_key="turn")
        assert not any(part["componentType"] == "tool_result" for part in native["parts"])


def test_empty_explicit_success_remains_done():
    live, saved = project([
        frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
        frame("TOOL_CALL_RESULT", 2, toolCallId="call", status="completed", content=""),
        frame("RUN_FINISHED", 3),
    ])
    assert live[0]["tool"]["status"] == saved[0]["tool"]["status"] == "done"


def test_late_exact_result_upgrades_end_without_result():
    live, saved = project([
        frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
        frame("TOOL_CALL_END", 2, toolCallId="call"),
        frame("TOOL_CALL_RESULT", 3, toolCallId="call", status="failed", content="failed exactly"),
        frame("RUN_FINISHED", 4),
    ])
    assert len(live) == len(saved) == 1
    for row in (live[0], saved[0]):
        assert row["tool"]["status"] == "error"
        assert row["tool"]["result"] == "failed exactly"


def test_observation_end_does_not_downgrade_explicit_result():
    live, saved = project([
        frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
        frame("TOOL_CALL_RESULT", 2, toolCallId="call", status="completed", content=""),
        frame("TOOL_CALL_END", 3, toolCallId="call"),
        frame("RUN_FINISHED", 4),
    ])
    assert live[0]["tool"]["status"] == saved[0]["tool"]["status"] == "done"


def test_post_run_same_native_id_is_not_proof_of_closed_occurrence():
    reader = _bare_reader()
    reader._live_source_bound = SOURCE
    _feed(reader, frame("TOOL_CALL_START", 1, toolCallId="reused", toolCallName="bash"),
          frame("RUN_FINISHED", 2),
          frame("TOOL_CALL_RESULT", 3, toolCallId="reused", status="completed", content="unattributed"))
    assert len(reader._events) == 1
    assert reader._events[0]["tool"]["status"] == "unknown"


def test_legacy_args_delta_and_snapshot_mutations():
    reader = _bare_reader()
    mutations = []
    reader._emit_mutation = mutations.append
    _feed(reader, frame("TOOL_CALL_START", 1, toolCallId="call", toolCallName="bash"),
          frame("TOOL_CALL_ARGS", 2, toolCallId="call", delta="a"),
          frame("TOOL_CALL_ARGS", 3, toolCallId="call", delta="b", append=True),
          frame("TOOL_CALL_ARGS", 4, toolCallId="call", delta="", append=False))
    assert [m["delta"] for m in mutations if m["op"] == "append_tool_args"] == ["a", "b"]
    assert mutations[-1]["op"] == "upsert"
    assert mutations[-1]["row"]["tool"]["args"] == ""


@pytest.mark.parametrize("mutation", [{"sessionId": "foreign"}, {"channel": "reasoning"}, {"sourceEventId": True}, {"sourceEventId": 99}])
def test_invalid_generated_origin_does_not_alias_native_ids(mutation):
    origin = {"kind": "generated", "sessionId": "session", "sourceEventId": 10, "channel": "text", **mutation}
    first, _ = project(text_frames("native-A", origin=origin))
    second, _ = project(text_frames("native-B", origin=origin))
    assert first[0]["id"] != second[0]["id"]


def test_malformed_channel_metadata_cannot_crash_display_projection():
    events = [{**event, "channel": {}, "nexusMessageOrigin": {"kind": "generated", "sessionId": "session",
        "sourceEventId": 10, "channel": {}}} for event in text_frames("native")]
    live, saved = project(events)
    assert live[0]["messageId"] == saved[0]["messageId"] == "native"
    assert "channel" not in live[0]


def test_materialized_blocks_and_identical_distinct_source_occurrences_do_not_merge():
    origin = {"kind": "generated", "sessionId": "session", "sourceEventId": 10, "channel": "text"}
    first, _ = project(text_frames("fallback-A", origin={**origin, "materializedBlock": "row:block1"}))
    second, _ = project(text_frames("fallback-B", origin={**origin, "materializedBlock": "row:block2"}))
    assert first[0]["id"] != second[0]["id"]
    live, saved = project(text_frames("native", seq=10) + text_frames("native", seq=20))
    assert len(live) == len(saved) == 2
    assert live[0]["id"] != live[1]["id"]


def text_frames(mid, seq=10, *, channel="text", origin=None, content="same"):
    prefix = "REASONING_MESSAGE" if channel == "reasoning" else "TEXT_MESSAGE"
    extra = {} if origin is None else {"nexusMessageOrigin": origin}
    return [frame(prefix + "_START", seq, messageId=mid, **extra),
            frame(prefix + "_CONTENT", seq + 1, messageId=mid, delta=content, **extra),
            frame(prefix + "_END", seq + 2, messageId=mid, **extra)]


def test_generated_identity_parity_not_content_hash_or_replay_counter():
    origin = {"kind": "generated", "sessionId": "session", "sourceEventId": 10, "channel": "text"}
    a, a_saved = project(text_frames("session:stream:10:msg:1", origin=origin))
    b, b_saved = project(text_frames("session:stream:10:msg:8", origin=origin))
    assert a[0]["id"] == a_saved[0]["id"] == b[0]["id"] == b_saved[0]["id"]
    assert a[0]["occurrenceId"]


def test_native_lookalike_is_not_rewritten_by_spelling():
    live, saved = project(text_frames("native:stream:10:msg:3"))
    assert live[0]["messageId"] == saved[0]["messageId"] == "native:stream:10:msg:3"
    assert live[0]["id"] == saved[0]["id"]
    assert live[0]["occurrenceId"]


def test_reasoning_and_final_same_native_id_remain_distinct_channels():
    live, saved = project(text_frames("native", channel="reasoning") + text_frames("native", seq=20))
    assert len(live) == len(saved) == 2
    assert live[0]["channel"] == saved[0]["channel"] == "reasoning"
    assert live[0]["role"] == "agent"
    assert live[0]["id"] != live[1]["id"]


def test_overlapping_reasoning_and_final_same_id_same_anchor_do_not_cross():
    thought = text_frames("native", channel="reasoning")
    reply = text_frames("native", channel="text")
    live, saved = project([thought[0], reply[0], thought[1], reply[1], thought[2], reply[2]])
    assert len(live) == len(saved) == 2
    assert [(r.get("channel"), r["text"]) for r in live] == [("reasoning", "same"), (None, "same")]
    assert [r["id"] for r in live] == [r["id"] for r in saved]


def test_native_append_reopen_preserves_reasoning_unknown_and_empty(tmp_path):
    rows = [
        {"id": "thought", "messageId": "thought", "role": "agent", "channel": "reasoning", "text": "same", "when": 1},
        {"id": "reply", "messageId": "reply", "role": "agent", "text": "same", "when": 2},
        {"id": "empty", "messageId": "empty", "role": "agent", "text": "", "when": 3},
        {"id": "tool", "role": "tool", "text": "", "when": 4, "tool": {"id": "call", "name": "bash", "status": "unknown", "args": "{}", "result": "partial"}},
    ]
    recorder = PactRecorder(sessions_root=tmp_path)
    try:
        assert recorder.record_batch("fresh", rows, cursor="turn")
        recorder.flush()
        assert recorder.cursor("fresh") == "turn"
    finally:
        recorder.stop()
    events = session_transcript_page(_default_engine(), tmp_path, "fresh")["events"]
    assert [row["id"] for row in events] == [row["id"] for row in rows]
    assert events[0]["channel"] == "reasoning"
    assert NexusObserveEvent.model_validate(events[0]).model_dump()["channel"] == "reasoning"
    assert events[2]["text"] == ""
    assert events[3]["tool"]["status"] == "unknown"
    assert events[3]["tool"]["result"] == "partial"


@pytest.mark.skipif(not os.environ.get("NEXUS_MAPPER_FIXTURE"), reason="requires actual paired Gateway mapper artifact")
def test_actual_gateway_mapper_to_observer_native_indexed_page(tmp_path):
    emitted = json.loads(Path(os.environ["NEXUS_MAPPER_FIXTURE"]).read_text())
    reader = _bare_reader()
    source = ("http://gateway", "agent", "s_test")
    reader._live_source_bound = source
    turn = _RecordingTurn()
    for event in emitted:
        # Only the outer transport cursor is a fixture seam. Actual mapped
        # bodies (including provenance, channel, args and result status) stay intact.
        event = {**event, "cursor": frame("", event["streamEventId"])["cursor"]}
        _feed(reader, event)
        turn.consume(event, source=source)
    rows = list(turn.rows.values())
    assert len(rows) == 4
    assert [row["role"] for row in rows] == ["operator", "agent", "agent", "tool"]
    assert rows[1]["channel"] == "reasoning"
    assert rows[1]["text"] == rows[2]["text"] == "same content"
    assert rows[1]["id"] != rows[2]["id"]
    assert rows[3]["tool"] == {"id": "native-call", "name": "bash", "status": "unknown",
                              "args": '{"command":"ls"}', "result": "partial bytes"}
    live_by_id = {row["id"]: row for row in reader._events}
    for row in rows:
        assert live_by_id[row["id"]]["text"] == row["text"]
        assert live_by_id[row["id"]].get("channel") == row.get("channel")
        assert live_by_id[row["id"]].get("tool") == row.get("tool")
    recorder = PactRecorder(sessions_root=tmp_path)
    try:
        assert recorder.record_batch("paired", rows, cursor="complete")
        recorder.flush()
        assert recorder.cursor("paired") == "complete"
    finally:
        recorder.stop()
    page = session_transcript_page(_default_engine(), tmp_path, "paired")
    assert [row["id"] for row in page["events"]] == [row["id"] for row in rows]
    assert page["events"][1]["channel"] == "reasoning"
    assert page["events"][3]["tool"]["status"] == "unknown"
    assert json.loads(page["events"][3]["tool"]["args"]) == {"command": "ls"}
    assert page["events"][3]["tool"]["result"] == "partial bytes"
    if os.environ.get("NEXUS_MAPPER_PAGE_OUT"):
        Path(os.environ["NEXUS_MAPPER_PAGE_OUT"]).write_text(json.dumps(page, indent=2))
