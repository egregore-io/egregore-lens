"""Native item identity is provenance, not immutable recording-row identity."""
import json

import pactree
import pytest

from lens_nexus_plugin.pact.pact_recorder import _SessionState, _commit_rows
from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
from lens_nexus_plugin.tests.test_observe_recorder import (
    FakeRecorder, _bound_reader, _opaque_cursor,
)


def frames(start, text, *, native="native-M", terminal=True, boot="boot-A"):
    events = [
        (start, {"type": "TEXT_MESSAGE_START", "messageId": native, "role": "assistant"}),
        (start + 1, {"type": "TEXT_MESSAGE_CONTENT", "messageId": native, "delta": text[:2]}),
        (start + 2, {"type": "TEXT_MESSAGE_CONTENT", "messageId": native, "delta": text[2:]}),
        (start + 3, {"type": "TEXT_MESSAGE_END", "messageId": native}),
    ]
    if terminal:
        events.append((start + 4, {"type": "RUN_FINISHED"}))
    return [{**event, "streamEventId": seq, "cursor": _opaque_cursor(boot, seq),
             "epoch": boot, "timestamp": 123} for seq, event in events]


def feed(reader, events):
    for event in events:
        reader._consume_message(json.dumps(event))


@pytest.mark.parametrize("later", ["a different segment", "first segment"])
def test_native_id_reuse_has_distinct_occurrences_and_exact_replay(later):
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    first_frames, second_frames = frames(41, "first segment"), frames(51, later)
    feed(reader, first_frames + second_frames)
    assert len(recorder.batches) == 2
    first, second = [batch[1][0] for batch in recorder.batches]
    assert first["id"] != second["id"], "distinct source occurrences must not collide"
    assert first.get("occurrenceId") == first["id"]
    assert second.get("occurrenceId") == second["id"]
    assert first["messageId"] == second["messageId"] == "native-M"
    assert [first["text"], second["text"]] == ["first segment", later]
    replay = FakeRecorder()
    feed(_bound_reader(replay), first_frames + second_frames)
    assert replay.batches == recorder.batches
    feed(reader, first_frames + second_frames)
    assert len(recorder.batches) == 2


def test_live_occurrences_match_recording_and_do_not_change_on_chunks():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    mutations = []
    reader._on_mutation = mutations.append
    feed(reader, frames(41, "first segment") + frames(51, "second segment"))
    recorded = [batch[1][0] for batch in recorder.batches]
    visible = list(reader._events)
    assert [row["text"] for row in visible] == ["first segment", "second segment"]
    assert [row.get("occurrenceId") for row in visible] == [
        row.get("occurrenceId") for row in recorded
    ]
    assert all(row.get("occurrenceId") for row in visible)
    for row in visible:
        appends = [m for m in mutations if m.get("op") == "append_text"
                   and m.get("rowId") == row["occurrenceId"]]
        assert "".join(m["delta"] for m in appends) == row["text"]


def test_native_id_can_reopen_after_text_end_before_run_terminal():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    feed(reader, frames(41, "first", terminal=False) + frames(51, "second"))
    assert len(recorder.batches) == 1
    rows = recorder.batches[0][1]
    assert [row["text"] for row in rows] == ["first", "second"]
    assert len({row["id"] for row in rows}) == 2


def test_distinct_native_occurrences_with_same_anchor_and_text_remain_visible():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    feed(reader, frames(41, "same", native="native-A", terminal=False))
    feed(reader, frames(41, "same", native="native-B"))
    assert [row["messageId"] for row in reader._events] == ["native-A", "native-B"]
    assert len({row["occurrenceId"] for row in reader._events}) == 2


def test_regenerated_user_fallback_counter_is_not_occurrence_authority():
    original, replay = FakeRecorder(), FakeRecorder()
    for recorder, counter in ((original, 2), (replay, 8)):
        events = frames(41, "same input", native=f"s:stream:41:user:{counter}")
        for event in events:
            event.update(role="user", nexusMessageOrigin={"kind": "generated",
                "sessionId": "session-exact", "sourceEventId": 41, "channel": "user"})
        feed(_bound_reader(recorder), events)
    assert original.batches == replay.batches
    assert original.batches[0][1][0].get("occurrenceId")


@pytest.mark.parametrize("event_override", [{"epoch": "wrong-epoch"},
                                          {"epoch": "boot-B", "cursor": _opaque_cursor("boot-B", 42)}])
def test_marked_open_row_rejects_unproven_or_different_boot_content(event_override):
    reader = _bound_reader(FakeRecorder())
    initial = frames(41, "first")
    feed(reader, initial[:2])
    before = json.dumps((list(reader._events), reader._open_message_chunks), sort_keys=True)
    reader._consume_text({**initial[2], "delta": "foreign append", **event_override})
    assert json.dumps((list(reader._events), reader._open_message_chunks), sort_keys=True) == before


def test_occurrence_derivation_pins_source_boot_channel_and_first_anchor():
    from lens_nexus_plugin.projections.occurrence import text_occurrence_id
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    original = text_occurrence_id(source, "native-M", ("boot-A", 41), channel="analysis")
    alternatives = [
        text_occurrence_id(("http://localhost:20000", *source[1:]), "native-M", ("boot-A", 41), channel="analysis"),
        text_occurrence_id((source[0], "other-agent", source[2]), "native-M", ("boot-A", 41), channel="analysis"),
        text_occurrence_id((*source[:2], "other-session"), "native-M", ("boot-A", 41), channel="analysis"),
        text_occurrence_id(source, "native-M", ("boot-B", 41), channel="analysis"),
        text_occurrence_id(source, "native-M", ("boot-A", 42), channel="analysis"),
        text_occurrence_id(source, "native-M", ("boot-A", 41), channel="final"),
    ]
    assert original and original not in alternatives and len(set(alternatives)) == len(alternatives)
    assert text_occurrence_id(None, "native-M", ("boot-A", 41)) is None
    assert text_occurrence_id(source, "native-M", None) is None


def test_content_only_opening_freezes_first_content_anchor_across_reconstruction():
    recorder, replay = FakeRecorder(), FakeRecorder()
    content_only = frames(41, "first")[1:]
    feed(_bound_reader(recorder), content_only)
    feed(_bound_reader(replay), content_only)
    assert recorder.batches == replay.batches
    assert recorder.batches[0][1][0]["streamEventId"] == "42"
    assert recorder.batches[0][1][0]["occurrenceId"]


def test_new_occurrence_commits_beside_legacy_row_and_projects_both(tmp_path):
    recorder = FakeRecorder()
    feed(_bound_reader(recorder), frames(51, "later content"))
    rows, cursor = recorder.batches[0][1:]
    state = _SessionState(tmp_path / "Bob")
    try:
        _commit_rows(pactree, state, [({"id": "native-M", "messageId": "native-M",
            "streamEventId": "41", "sourceSeq": "43", "when": 123,
            "role": "agent", "text": "legacy content"}, _opaque_cursor("boot-A", 45))])
        _commit_rows(pactree, state, [(row, cursor) for row in rows])
        receipt = state.tree.latest_receipt()
        _commit_rows(pactree, state, [(row, cursor) for row in rows])
        assert state.tree.latest_receipt() == receipt
    finally:
        state.close()
    page = session_transcript_page(pactree, tmp_path, "Bob")
    assert [event["text"] for event in page["events"]] == ["legacy content", "later content"]
    assert page["events"][0].get("occurrenceId") is None
    assert page["events"][1].get("occurrenceId") == rows[0].get("occurrenceId")
    assert page["events"][1]["messageId"] == "native-M"


def test_canonical_page_keeps_two_marked_occurrences_with_same_native_id(tmp_path):
    state = _SessionState(tmp_path / "Bob")
    try:
        for index, text in enumerate(["first", "second"]):
            occurrence = f"nexus-occurrence:v1:{index}"
            _commit_rows(pactree, state, [({"id": occurrence, "occurrenceId": occurrence,
                "messageId": "native-M", "streamEventId": str(41 + index * 10),
                "role": "agent", "when": 123, "text": text}, f"c{index}")])
    finally:
        state.close()
    page = session_transcript_page(pactree, tmp_path, "Bob")
    assert [row["text"] for row in page["events"]] == ["first", "second"]
    assert len({row.get("occurrenceId") for row in page["events"]}) == 2


def test_observe_bridge_preserves_marker_and_native_provenance():
    from lens_nexus_plugin.bridge_models import NexusObserveEvent
    recorder = FakeRecorder()
    feed(_bound_reader(recorder), frames(41, "bridge content"))
    row = recorder.batches[0][1][0]
    wire = NexusObserveEvent.model_validate(row).model_dump(by_alias=True)
    assert wire["id"] == wire["occurrenceId"] == row["occurrenceId"]
    assert wire["messageId"] == "native-M" and wire["text"] == row["text"]
    legacy = NexusObserveEvent.model_validate({"id": "legacy", "role": "agent", "when": 123, "text": "legacy"})
    assert "occurrenceId" not in legacy.model_dump(by_alias=True)


def tool_frames(start, result, *, native="native-tool", terminal=True):
    events = [
        (start, {"type": "TOOL_CALL_START", "toolCallId": native, "toolCallName": "shell"}),
        (start + 1, {"type": "TOOL_CALL_ARGS", "toolCallId": native, "delta": "{}"}),
        (start + 2, {"type": "TOOL_CALL_RESULT", "toolCallId": native, "content": result}),
        (start + 3, {"type": "TOOL_CALL_START", "toolCallId": native, "toolCallName": "tool"}),
    ]
    if terminal:
        events.append((start + 4, {"type": "RUN_FINISHED"}))
    return [{**event, "streamEventId": seq, "cursor": _opaque_cursor("boot-A", seq),
             "epoch": "boot-A", "timestamp": 123} for seq, event in events]


def test_repeated_native_tool_after_terminal_keeps_two_exact_observations(tmp_path):
    recorder, replay = FakeRecorder(), FakeRecorder()
    reader = _bound_reader(recorder)
    source = tool_frames(41, "first result") + tool_frames(51, "later result")
    mutations = []
    reader._on_mutation = mutations.append
    feed(reader, source)
    feed(_bound_reader(replay), source)
    assert recorder.batches == replay.batches
    rows = [batch[1][0] for batch in recorder.batches]
    assert len(rows) == 2 and rows[0]["id"] != rows[1]["id"]
    assert all(row["occurrenceId"] == row["id"] for row in rows)
    assert [row["tool"]["id"] for row in rows] == ["native-tool"] * 2
    assert [row["tool"]["result"] for row in reader._events] == ["first result", "later result"]
    assert [row["occurrenceId"] for row in reader._events] == [row["id"] for row in rows]
    assert [m["rowId"] for m in mutations if m.get("op") == "append_tool_args"] == [row["id"] for row in rows]
    feed(reader, source)
    assert len(recorder.batches) == 2 and len(reader._events) == 2
    state = _SessionState(tmp_path / "Bob")
    try:
        for _, batch_rows, cursor in recorder.batches:
            _commit_rows(pactree, state, [(row, cursor) for row in batch_rows])
    finally:
        state.close()
    page = session_transcript_page(pactree, tmp_path, "Bob")
    assert [row["tool"]["result"] for row in page["events"]] == ["first result", "later result"]
    assert [row["occurrenceId"] for row in page["events"]] == [row["id"] for row in rows]


def test_open_tool_occurrence_rejects_other_boot_continuation():
    reader = _bound_reader(FakeRecorder())
    feed(reader, tool_frames(41, "result")[:2])
    before = json.dumps((list(reader._events), reader._open_tool_arg_chunks), sort_keys=True)
    reader._consume_tool({"type": "TOOL_CALL_ARGS", "toolCallId": "native-tool", "delta": "wrong",
                          "cursor": _opaque_cursor("boot-B", 42), "epoch": "boot-B"})
    assert json.dumps((list(reader._events), reader._open_tool_arg_chunks), sort_keys=True) == before


def test_tool_end_placeholder_and_later_result_keep_one_occurrence():
    recorder = FakeRecorder()
    reader = _bound_reader(recorder)
    events = [
        {"type": "TOOL_CALL_START", "toolCallName": "shell"},
        {"type": "TOOL_CALL_ARGS", "delta": "{}"},
        {"type": "TOOL_CALL_END"},
        {"type": "TOOL_CALL_START", "toolCallName": "tool"},
        {"type": "TOOL_CALL_RESULT", "content": "final result"},
        {"type": "RUN_FINISHED"},
    ]
    feed(reader, [{**event, "toolCallId": "native-tool", "streamEventId": 41 + index,
                   "cursor": _opaque_cursor("boot-A", 41 + index), "epoch": "boot-A", "timestamp": 123}
                  for index, event in enumerate(events)])
    assert len(recorder.batches) == 1 and len(recorder.batches[0][1]) == 1
    row = recorder.batches[0][1][0]
    assert len(reader._events) == 1 and reader._events[0]["occurrenceId"] == row["occurrenceId"]
    assert row["tool"] == {"id": "native-tool", "name": "shell", "status": "done", "args": "{}", "result": "final result"}


@pytest.mark.parametrize("cursorless_run_finished", [False, True])
def test_unfinished_unknown_tool_updates_in_place_on_late_replay_completion(cursorless_run_finished):
    """T-1071 (exec-1807d5b1): tool settles unknown at RUN_FINISHED, then late
    replay/completion at a later cursor reuses the row in place with the exact
    same occurrenceId and upgrades name="tool" -> "shell", status="done"."""
    reader = _bound_reader(FakeRecorder())
    mutations = []
    reader._on_mutation = mutations.append

    initial = [
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "exec-1807d5b1",
            "toolCallName": "tool",
            "streamEventId": 10,
            "cursor": _opaque_cursor("boot-A", 10),
            "epoch": "boot-A",
            "timestamp": 123,
        },
        {
            "type": "TOOL_CALL_ARGS",
            "toolCallId": "exec-1807d5b1",
            "delta": '{"command":"ls"}',
            "streamEventId": 11,
            "cursor": _opaque_cursor("boot-A", 11),
            "epoch": "boot-A",
            "timestamp": 123,
        },
        (
            {"type": "RUN_FINISHED", "epoch": "boot-A", "timestamp": 124}
            if cursorless_run_finished
            else {
                "type": "RUN_FINISHED",
                "streamEventId": 12,
                "cursor": _opaque_cursor("boot-A", 12),
                "epoch": "boot-A",
                "timestamp": 124,
            }
        ),
    ]
    feed(reader, initial)
    assert len(reader._events) == 1
    first_occ = reader._events[0]["occurrenceId"]
    assert reader._events[0]["tool"]["status"] == "unknown"
    assert reader._events[0]["tool"]["name"] == "tool"
    assert reader._events[0]["tool"]["args"] == '{"command":"ls"}'

    # Stale frames <= closed cursor are suppressed without touching the row.
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "tool",
                "streamEventId": 100,
                "cursor": _opaque_cursor("boot-A", 10),
                "epoch": "boot-A",
                "timestamp": 125,
            }
        ],
    )
    assert len(reader._events) == 1
    assert reader._events[0]["tool"]["status"] == "unknown"

    # Late replay/completion at a later cursor reuses the row in place.
    late = [
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "exec-1807d5b1",
            "toolCallName": "tool",
            "streamEventId": 20,
            "cursor": _opaque_cursor("boot-A", 20),
            "epoch": "boot-A",
            "timestamp": 126,
        },
        {
            "type": "TOOL_CALL_RESULT",
            "toolCallId": "exec-1807d5b1",
            "toolCallName": "shell",
            "status": "done",
            "content": "egregore-nexus",
            "streamEventId": 21,
            "cursor": _opaque_cursor("boot-A", 21),
            "epoch": "boot-A",
            "timestamp": 127,
        },
    ]
    feed(reader, late)

    assert len(reader._events) == 1
    row = reader._events[0]
    assert row["occurrenceId"] == row["id"] == first_occ
    assert row["tool"] == {
        "id": "exec-1807d5b1",
        "name": "shell",
        "status": "done",
        "args": '{"command":"ls"}',
        "result": "egregore-nexus",
    }
    final_upsert = [m for m in mutations if m.get("op") == "upsert"][-1]
    assert final_upsert["row"]["occurrenceId"] == first_occ
    assert final_upsert["row"]["tool"]["status"] == "done"
    assert final_upsert["row"]["tool"]["name"] == "shell"


def test_open_running_tool_updates_in_place_on_late_replay_completion():
    """T-1071 (exec-3d36fef5): still-running tool receives later replay/completion
    at a newer cursor and updates in place to done with the same occurrenceId."""
    reader = _bound_reader(FakeRecorder())
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-3d36fef5",
                "toolCallName": "tool",
                "streamEventId": 10,
                "cursor": _opaque_cursor("boot-A", 10),
                "epoch": "boot-A",
                "timestamp": 123,
            }
        ],
    )
    assert len(reader._events) == 1
    first_occ = reader._events[0]["occurrenceId"]
    assert reader._events[0]["tool"]["status"] == "running"

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-3d36fef5",
                "toolCallName": "tool",
                "streamEventId": 20,
                "cursor": _opaque_cursor("boot-A", 20),
                "epoch": "boot-A",
                "timestamp": 124,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-3d36fef5",
                "toolCallName": "shell",
                "delta": '{"command":"pwd"}',
                "streamEventId": 21,
                "cursor": _opaque_cursor("boot-A", 21),
                "epoch": "boot-A",
                "timestamp": 124,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-3d36fef5",
                "status": "done",
                "content": "/work",
                "streamEventId": 22,
                "cursor": _opaque_cursor("boot-A", 22),
                "epoch": "boot-A",
                "timestamp": 125,
            },
        ],
    )

    assert len(reader._events) == 1
    row = reader._events[0]
    assert row["occurrenceId"] == row["id"] == first_occ
    assert row["tool"] == {
        "id": "exec-3d36fef5",
        "name": "shell",
        "status": "done",
        "args": '{"command":"pwd"}',
        "result": "/work",
    }


def test_cross_turn_tool_result_with_exact_start_cursor_updates_unknown_tool_in_place():
    """Cross-turn Gateway proof: TOOL_CALL_RESULT with matching toolCallStartCursor
    re-opens the settled unknown tool row in place with the same occurrenceId."""
    reader = _bound_reader(FakeRecorder())
    mutations = []
    reader._on_mutation = mutations.append

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "tool",
                "streamEventId": 1,
                "cursor": _opaque_cursor("boot-A", 1),
                "epoch": "boot-A",
                "timestamp": 123,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 2,
                "cursor": _opaque_cursor("boot-A", 2),
                "epoch": "boot-A",
                "timestamp": 124,
            },
        ],
    )
    assert len(reader._events) == 1
    first_occ = reader._events[0]["occurrenceId"]
    assert reader._events[0]["tool"]["status"] == "unknown"
    assert reader._events[0]["tool"]["name"] == "tool"

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 1),
                "status": "completed",
                "content": "ok",
                "streamEventId": 5,
                "cursor": _opaque_cursor("boot-A", 5),
                "epoch": "boot-A",
                "timestamp": 125,
            },
        ],
    )
    assert len(reader._events) == 1
    row = reader._events[0]
    assert row["occurrenceId"] == row["id"] == first_occ
    assert row["tool"] == {
        "id": "exec-1807d5b1",
        "name": "shell",
        "status": "done",
        "args": "",
        "result": "ok",
    }
    final_upsert = [m for m in mutations if m.get("op") == "upsert"][-1]
    assert final_upsert["row"]["occurrenceId"] == first_occ
    assert final_upsert["row"]["tool"]["name"] == "shell"
    assert final_upsert["row"]["tool"]["status"] == "done"


@pytest.mark.parametrize(
    "bad_start_cursor",
    [
        _opaque_cursor("boot-A", 99),
        _opaque_cursor("boot-B", 1),
    ],
)
def test_cross_turn_tool_result_with_mismatched_start_cursor_does_not_upgrade(bad_start_cursor):
    """Negative control: mismatched cursor seq or different boot does not re-open."""
    reader = _bound_reader(FakeRecorder())
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "tool",
                "streamEventId": 1,
                "cursor": _opaque_cursor("boot-A", 1),
                "epoch": "boot-A",
                "timestamp": 123,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 2,
                "cursor": _opaque_cursor("boot-A", 2),
                "epoch": "boot-A",
                "timestamp": 124,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "shell",
                "toolCallStartCursor": bad_start_cursor,
                "status": "completed",
                "content": "ok",
                "streamEventId": 5,
                "cursor": _opaque_cursor("boot-A", 5),
                "epoch": "boot-A",
                "timestamp": 125,
            },
        ],
    )
    assert len(reader._events) == 1
    assert reader._events[0]["tool"]["status"] == "unknown"
    assert reader._events[0]["tool"]["name"] == "tool"
    assert reader._events[0]["tool"]["result"] == ""
