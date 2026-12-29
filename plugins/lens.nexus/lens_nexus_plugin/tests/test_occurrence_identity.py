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
    # Producer messageId/mid are preserved verbatim (4ea46631b), while occurrence
    # authority (id, occurrenceId), cursor, and all remaining fields stay identical.
    orig_session, orig_rows, orig_cursor = original.batches[0]
    rep_session, rep_rows, rep_cursor = replay.batches[0]
    assert len(original.batches) == len(replay.batches) == 1
    assert (orig_session, orig_cursor) == (rep_session, rep_cursor)
    assert len(orig_rows) == len(rep_rows) == 1
    assert orig_rows[0].get("occurrenceId")
    assert orig_rows[0]["id"] == rep_rows[0]["id"] == orig_rows[0]["occurrenceId"] == rep_rows[0]["occurrenceId"]
    assert {k: v for k, v in orig_rows[0].items() if k not in ("messageId", "mid")} == {
        k: v for k, v in rep_rows[0].items() if k not in ("messageId", "mid")
    }
    assert orig_rows[0]["messageId"] == orig_rows[0]["mid"] == "s:stream:41:user:2"
    assert rep_rows[0]["messageId"] == rep_rows[0]["mid"] == "s:stream:41:user:8"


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
    state = _SessionState(tmp_path / "Clerk")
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
    page = session_transcript_page(pactree, tmp_path, "Clerk")
    assert [event["text"] for event in page["events"]] == ["legacy content", "later content"]
    assert page["events"][0].get("occurrenceId") is None
    assert page["events"][1].get("occurrenceId") == rows[0].get("occurrenceId")
    assert page["events"][1]["messageId"] == "native-M"


def test_canonical_page_keeps_two_marked_occurrences_with_same_native_id(tmp_path):
    state = _SessionState(tmp_path / "Clerk")
    try:
        for index, text in enumerate(["first", "second"]):
            occurrence = f"nexus-occurrence:v1:{index}"
            _commit_rows(pactree, state, [({"id": occurrence, "occurrenceId": occurrence,
                "messageId": "native-M", "streamEventId": str(41 + index * 10),
                "role": "agent", "when": 123, "text": text}, f"c{index}")])
    finally:
        state.close()
    page = session_transcript_page(pactree, tmp_path, "Clerk")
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
    state = _SessionState(tmp_path / "Clerk")
    try:
        for _, batch_rows, cursor in recorder.batches:
            _commit_rows(pactree, state, [(row, cursor) for row in batch_rows])
    finally:
        state.close()
    page = session_transcript_page(pactree, tmp_path, "Clerk")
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
def test_unfinished_unknown_tool_updates_in_place_on_stamped_replay_completion(cursorless_run_finished):
    """(exec-1807d5b1): tool settles unknown at RUN_FINISHED, then exact
    stamped replay at the SAME opening cursor C1 + RESULT reuses the row in place
    with the exact same occurrenceId and upgrades name="tool" -> "shell", status="done"."""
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

    # Stale frame at a different earlier cursor <= closed cursor is suppressed.
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "tool",
                "streamEventId": 99,
                "cursor": _opaque_cursor("boot-A", 9),
                "epoch": "boot-A",
                "timestamp": 125,
            }
        ],
    )
    assert len(reader._events) == 1
    assert reader._events[0]["tool"]["status"] == "unknown"

    # Exact stamped replay at the SAME opening cursor C10 + completion C21 reuses the row in place.
    replayed = [
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "exec-1807d5b1",
            "toolCallName": "tool",
            "streamEventId": 100,
            "cursor": _opaque_cursor("boot-A", 10),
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
    feed(reader, replayed)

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


def test_fresh_tool_start_after_unfinished_without_witness_opens_distinct_occurrence():
    """Gateway 26f23746 (exec-0): a fresh TOOL_CALL_START at a different cursor C99
    with NO toolCallStartCursor witness must NEVER reopen or merge into an older
    unfinished row at C1."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    reader = _bound_reader(FakeRecorder())
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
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
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 99,
                "cursor": _opaque_cursor("boot-A", 99),
                "epoch": "boot-A",
                "timestamp": 125,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "status": "done",
                "content": "fresh result",
                "streamEventId": 100,
                "cursor": _opaque_cursor("boot-A", 100),
                "epoch": "boot-A",
                "timestamp": 126,
            },
        ],
    )
    assert len(reader._events) == 2
    first, second = reader._events[0], reader._events[1]
    assert first["occurrenceId"] == tool_occurrence_id(source, "exec-0", ("boot-A", 1))
    assert first["tool"]["status"] == "unknown"
    assert first["tool"]["name"] == "tool"
    assert second["occurrenceId"] == tool_occurrence_id(source, "exec-0", ("boot-A", 99))
    assert second["occurrenceId"] != first["occurrenceId"]
    assert second["tool"]["status"] == "done"
    assert second["tool"]["name"] == "shell"
    assert second["tool"]["result"] == "fresh result"


def test_open_running_tool_updates_in_place_on_stamped_replay_completion():
    """(exec-3d36fef5): still-running tool receives exact stamped replay
    at C1 + ARGS + RESULT C3 and updates in place to done with the same occurrenceId."""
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
                "streamEventId": 100,
                "cursor": _opaque_cursor("boot-A", 10),
                "epoch": "boot-A",
                "timestamp": 124,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-3d36fef5",
                "toolCallName": "shell",
                "delta": '{"command":"pwd"}',
                "streamEventId": 11,
                "cursor": _opaque_cursor("boot-A", 11),
                "epoch": "boot-A",
                "timestamp": 124,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-3d36fef5",
                "status": "done",
                "content": "/work",
                "streamEventId": 12,
                "cursor": _opaque_cursor("boot-A", 12),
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


def _cold_seeded_reader(monkeypatch, *, seed_cursor, initial_unfinished_tools=None):
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations = []
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        on_mutation=mutations.append,
        expected_agent_id="agent-exact",
        expected_session_id="session-exact",
        initial_last_stream_id=seed_cursor,
        initial_unfinished_tools=initial_unfinished_tools,
    )
    reader._consume_message(
        json.dumps(
            {
                "t": "session.bound",
                "agentId": "agent-exact",
                "sessionId": "session-exact",
            }
        )
    )
    return reader, mutations


def test_cold_seeded_reader_with_persisted_unfinished_tool_upgrades_on_cross_turn_result(monkeypatch):
    """P1 #2 layer 1: fresh reader seeded at C11 with persisted unfinished C10 row
    upgrades that exact row in place on TOOL_CALL_RESULT C12 and commits C12."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_c10 = tool_occurrence_id(source, "exec-1807d5b1", ("boot-A", 10))
    persisted_row = {
        "id": occ_c10,
        "occurrenceId": occ_c10,
        "messageId": None,
        "streamEventId": "10",
        "role": "tool",
        "from": None,
        "when": 100,
        "text": "",
        "tool": {
            "id": "exec-1807d5b1",
            "name": "tool",
            "status": "unknown",
            "args": '{"command":"ls"}',
            "result": "",
        },
        "sourceSeq": "10",
    }
    reader, mutations = _cold_seeded_reader(
        monkeypatch,
        seed_cursor=_opaque_cursor("boot-A", 11),
        initial_unfinished_tools=[persisted_row],
    )
    assert list(reader._events) == []

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 10),
                "status": "completed",
                "content": "ok",
                "streamEventId": 12,
                "cursor": _opaque_cursor("boot-A", 12),
                "epoch": "boot-A",
                "timestamp": 125,
            }
        ],
    )

    assert len(reader._events) == 1
    row = reader._events[0]
    assert row["occurrenceId"] == row["id"] == occ_c10
    assert row["when"] == 100
    assert row["tool"] == {
        "id": "exec-1807d5b1",
        "name": "shell",
        "status": "done",
        "args": '{"command":"ls"}',
        "result": "ok",
    }
    upserts = [m for m in mutations if m.get("op") == "upsert"]
    assert len(upserts) == 1
    assert upserts[0]["row"]["occurrenceId"] == occ_c10
    assert upserts[0]["row"]["tool"]["status"] == "done"
    assert upserts[0]["row"]["tool"]["args"] == '{"command":"ls"}'
    assert reader.last_stream_id == _opaque_cursor("boot-A", 12)


def test_cold_seeded_reader_without_persisted_row_materializes_cross_turn_result(monkeypatch):
    """P1 #2 layer 2: fresh reader seeded ONLY at C11 (no persisted row in memory)
    materializes occ(C10) when TOOL_CALL_RESULT C12 carries toolCallStartCursor=C10."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_c10 = tool_occurrence_id(source, "exec-1807d5b1", ("boot-A", 10))
    reader, mutations = _cold_seeded_reader(
        monkeypatch,
        seed_cursor=_opaque_cursor("boot-A", 11),
    )

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 10),
                "status": "completed",
                "content": "ok",
                "streamEventId": 12,
                "cursor": _opaque_cursor("boot-A", 12),
                "epoch": "boot-A",
                "timestamp": 125,
            }
        ],
    )

    assert len(reader._events) == 1
    row = reader._events[0]
    assert row["occurrenceId"] == row["id"] == occ_c10
    assert row["tool"] == {
        "id": "exec-1807d5b1",
        "name": "shell",
        "status": "done",
        "args": "",
        "result": "ok",
    }
    upserts = [m for m in mutations if m.get("op") == "upsert"]
    assert len(upserts) == 1
    assert upserts[0]["row"]["occurrenceId"] == occ_c10
    assert upserts[0]["row"]["tool"]["status"] == "done"
    assert reader.last_stream_id == _opaque_cursor("boot-A", 12)


@pytest.mark.parametrize(
    "start_cursor,result_seq",
    [
        (None, 12),
        (_opaque_cursor("boot-A", 15), 12),
        (_opaque_cursor("boot-A", 15), 20),
        (_opaque_cursor("boot-B", 10), 12),
    ],
    ids=["bare", "start-after-result", "start-after-seed", "wrong-boot"],
)
def test_cold_seeded_reader_negative_controls_drop_unanchored_or_post_seed_results(
    monkeypatch, start_cursor, result_seq
):
    """Negative controls on fresh reader seeded at C11: bare, post-seed, or
    wrong-boot toolCallStartCursor results stay dropped."""
    reader, mutations = _cold_seeded_reader(
        monkeypatch,
        seed_cursor=_opaque_cursor("boot-A", 11),
    )
    event = {
        "type": "TOOL_CALL_RESULT",
        "toolCallId": "exec-1807d5b1",
        "toolCallName": "shell",
        "status": "completed",
        "content": "ok",
        "streamEventId": result_seq,
        "cursor": _opaque_cursor("boot-A", result_seq),
        "epoch": "boot-A",
        "timestamp": 125,
    }
    if start_cursor is not None:
        event["toolCallStartCursor"] = start_cursor

    feed(reader, [event])

    assert len(reader._events) == 0
    assert [m for m in mutations if m.get("op") == "upsert"] == []


@pytest.mark.asyncio
async def test_backend_observe_tail_seeds_unfinished_tools_from_lane_history(tmp_path, monkeypatch):
    """End-to-end cold resume: LaneHistoryStore live_copy seeds unfinished tool
    rows into a fresh ObserveReader on observe_tail so C12 upgrades and persists."""
    from types import SimpleNamespace
    from lens_nexus_plugin import backend as backend_mod
    from lens_nexus_plugin import lane_history
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    url = "http://127.0.0.1:4242"
    agent_id = "agent-exact"
    session_id = "session-exact"
    viewer = channel_viewer(url, "director", "default")
    source = (url, agent_id, session_id)
    occ_c10 = tool_occurrence_id(source, "exec-1807d5b1", ("boot-A", 10))

    store = lane_history.LaneHistoryStore(tmp_path, url)
    c11 = _opaque_cursor("boot-A", 11)
    lane_history.keep_live(
        store,
        (viewer, agent_id, session_id),
        [
            {
                "id": occ_c10,
                "occurrenceId": occ_c10,
                "role": "tool",
                "when": 100,
                "text": "",
                "sourceSeq": "10",
                "tool": {
                    "id": "exec-1807d5b1",
                    "name": "tool",
                    "status": "unknown",
                    "args": '{"command":"ls"}',
                    "result": "",
                },
            }
        ],
        None,
        lambda: True,
        last_stream_id=c11,
        writer_id="w1",
        write_epoch=1,
    )

    registry = ObserveRegistry(max_readers=8)
    be = object.__new__(backend_mod.NexusBackend)
    be._observers = registry
    be._session_source_generation = registry.source_generation
    be._live_write_epoch = 1
    be._live_writer_id = "w2"
    be._host = SimpleNamespace(storage_dir=tmp_path, storage={})
    be._scoped_bearer = lambda _url: "tok"
    be._scoped_pair = lambda _url: (None, None)
    be._bind_session_stream_emitter = lambda _app: None
    be._channel_history_viewer = lambda _url: viewer
    be._control_scope = None

    async def noop(*_args, **_kwargs):
        return None

    async def fake_nexus():
        return SimpleNamespace(
            configured_gateway=url,
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    be._check_captured_source = noop
    be._nexus = fake_nexus

    args = backend_mod.NexusObserveArgs(
        name="organizer",
        agentId=agent_id,
        sessionId=session_id,
        expectedGatewayUrl=url,
        observerEpoch=1,
    )
    first_tail = await be.observe_tail(args, object())
    assert first_tail.events == []

    reader = registry.lookup(url, agent_id, session_id)
    assert reader is not None
    assert reader._handshake_resume_cursor_locked() == c11
    assert occ_c10 in reader._unfinished_tool_rows
    reader._consume_message(
        json.dumps({"t": "session.bound", "agentId": agent_id, "sessionId": session_id})
    )
    reader._consume_message(
        json.dumps(
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-1807d5b1",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 10),
                "status": "completed",
                "content": "ok",
                "streamEventId": 12,
                "cursor": _opaque_cursor("boot-A", 12),
                "epoch": "boot-A",
                "timestamp": 125,
            }
        )
    )

    second_tail = await be.observe_tail(args, object())
    assert len(second_tail.events) == 1
    upgraded = second_tail.events[0]
    assert upgraded.occurrence_id == occ_c10
    assert upgraded.tool.name == "shell"
    assert upgraded.tool.status == "done"
    assert upgraded.tool.args == '{"command":"ls"}'
    assert upgraded.tool.result == "ok"

    persisted = store.live_copy((viewer, agent_id, session_id))
    assert persisted is not None
    assert persisted[1][0]["tool"]["status"] == "done"
    assert persisted[1][0]["tool"]["result"] == "ok"
    assert persisted[1][0]["tool"]["args"] == '{"command":"ls"}'
    registry.stop_all()


@pytest.mark.parametrize(
    "bad_start_cursor",
    [
        _opaque_cursor("boot-A", 99),
        _opaque_cursor("boot-B", 10),
        "malformed-cursor",
    ],
    ids=["future-c99", "wrong-boot", "malformed"],
)
def test_mismatched_start_cursor_tool_result_is_rejected_without_touching_open_row(
    bad_start_cursor,
):
    """Control (1): A@C10 -> RUN_FINISHED@C11 (unknown) -> fresh B@C20 opens ->
    RESULT@C21 stamped with mismatched toolCallStartCursor is rejected and leaves
    B@C20 running with empty result and A@C10 unknown."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    reader = _bound_reader(FakeRecorder())
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-0", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "exec-0", ("boot-A", 20))

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "tool",
                "streamEventId": 10,
                "cursor": _opaque_cursor("boot-A", 10),
                "epoch": "boot-A",
                "timestamp": 100,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 11,
                "cursor": _opaque_cursor("boot-A", 11),
                "epoch": "boot-A",
                "timestamp": 101,
            },
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 20,
                "cursor": _opaque_cursor("boot-A", 20),
                "epoch": "boot-A",
                "timestamp": 200,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": bad_start_cursor,
                "status": "completed",
                "content": "forged-bytes",
                "streamEventId": 21,
                "cursor": _opaque_cursor("boot-A", 21),
                "epoch": "boot-A",
                "timestamp": 201,
            },
        ],
    )

    assert len(reader._events) == 2
    row_a, row_b = reader._events[0], reader._events[1]
    assert row_a["occurrenceId"] == occ_a
    assert row_a["tool"]["status"] == "unknown"
    assert row_a["tool"]["result"] == ""
    assert row_b["occurrenceId"] == occ_b
    assert row_b["tool"]["status"] == "running"
    assert row_b["tool"]["result"] == ""
    assert reader._open_tools["exec-0"] is row_b


def test_stamped_start_cursor_tool_result_settles_prior_unknown_without_touching_open_row():
    """Control (1): A@C10 -> RUN_FINISHED@C11 (unknown) -> fresh B@C20 opens ->
    RESULT@C21 stamped with toolCallStartCursor=C10 settles ONLY A@C10 and leaves
    B@C20 open running with empty result."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    reader = _bound_reader(FakeRecorder())
    mutations = []
    reader._on_mutation = mutations.append
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-0", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "exec-0", ("boot-A", 20))

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "tool",
                "streamEventId": 10,
                "cursor": _opaque_cursor("boot-A", 10),
                "epoch": "boot-A",
                "timestamp": 100,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 11,
                "cursor": _opaque_cursor("boot-A", 11),
                "epoch": "boot-A",
                "timestamp": 101,
            },
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 20,
                "cursor": _opaque_cursor("boot-A", 20),
                "epoch": "boot-A",
                "timestamp": 200,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 10),
                "status": "completed",
                "content": "A-bytes",
                "streamEventId": 21,
                "cursor": _opaque_cursor("boot-A", 21),
                "epoch": "boot-A",
                "timestamp": 201,
            },
        ],
    )

    assert len(reader._events) == 2
    row_a, row_b = reader._events[0], reader._events[1]
    assert row_a["occurrenceId"] == occ_a
    assert row_a["tool"]["status"] == "done"
    assert row_a["tool"]["name"] == "shell"
    assert row_a["tool"]["result"] == "A-bytes"
    assert row_b["occurrenceId"] == occ_b
    assert row_b["tool"]["status"] == "running"
    assert row_b["tool"]["result"] == ""
    assert reader._open_tools["exec-0"] is row_b
    assert occ_a not in reader._unfinished_tool_rows
    assert mutations[-1]["op"] == "upsert"
    assert mutations[-1]["row"]["occurrenceId"] == occ_a
    assert mutations[-1]["row"]["tool"]["result"] == "A-bytes"

    # B@C20 can still finish independently with its own bytes.
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 20),
                "status": "completed",
                "content": "B-bytes",
                "streamEventId": 22,
                "cursor": _opaque_cursor("boot-A", 22),
                "epoch": "boot-A",
                "timestamp": 202,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 23,
                "cursor": _opaque_cursor("boot-A", 23),
                "epoch": "boot-A",
                "timestamp": 203,
            },
        ],
    )
    assert row_a["tool"]["result"] == "A-bytes"
    assert row_b["tool"]["status"] == "done"
    assert row_b["tool"]["result"] == "B-bytes"


def test_cold_seeded_open_tool_row_allows_stamped_prior_result_without_touching_open_row(
    monkeypatch,
):
    """Control (1) cold-seed path: reader seeded at C11 opens B@C20 -> RESULT@C21
    stamped with toolCallStartCursor=C10 materializes and settles A@C10 without
    disturbing B@C20."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-0", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "exec-0", ("boot-A", 20))
    reader, _mutations = _cold_seeded_reader(
        monkeypatch,
        seed_cursor=_opaque_cursor("boot-A", 11),
    )

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 20,
                "cursor": _opaque_cursor("boot-A", 20),
                "epoch": "boot-A",
                "timestamp": 200,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", 10),
                "status": "completed",
                "content": "A-bytes",
                "streamEventId": 21,
                "cursor": _opaque_cursor("boot-A", 21),
                "epoch": "boot-A",
                "timestamp": 201,
            },
        ],
    )

    by_occ = {row["occurrenceId"]: row for row in reader._events}
    assert by_occ[occ_a]["tool"]["status"] == "done"
    assert by_occ[occ_a]["tool"]["result"] == "A-bytes"
    assert by_occ[occ_b]["tool"]["status"] == "running"
    assert by_occ[occ_b]["tool"]["result"] == ""
    assert reader._open_tools["exec-0"] is by_occ[occ_b]


def test_open_tool_arg_chunks_scoped_by_occurrence_in_tail_and_lane_history(
    tmp_path,
):
    """Control (2): A@C10 (args='{"cmd":"old-A"}') settled unknown -> fresh B@C20
    receives streaming TOOL_CALL_ARGS ('{"cmd":"new-B"}'). Both reader.tail_with_stream_id()
    and LaneHistoryStore.keep_live + live_copy preserve A's args intact."""
    from lens_nexus_plugin import lane_history
    from lens_nexus_plugin.bridge_models import NexusObserveEvent
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    reader = _bound_reader(FakeRecorder())
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-0", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "exec-0", ("boot-A", 21))

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 10,
                "cursor": _opaque_cursor("boot-A", 10),
                "epoch": "boot-A",
                "timestamp": 100,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-0",
                "delta": '{"cmd":"old-A"}',
                "streamEventId": 11,
                "cursor": _opaque_cursor("boot-A", 11),
                "epoch": "boot-A",
                "timestamp": 101,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 12,
                "cursor": _opaque_cursor("boot-A", 12),
                "epoch": "boot-A",
                "timestamp": 102,
            },
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 21,
                "cursor": _opaque_cursor("boot-A", 21),
                "epoch": "boot-A",
                "timestamp": 200,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-0",
                "delta": '{"cmd":"new-B"}',
                "streamEventId": 22,
                "cursor": _opaque_cursor("boot-A", 22),
                "epoch": "boot-A",
                "timestamp": 201,
            },
        ],
    )

    raw_events, snapshot_stream_id, stream_id_cleared = reader.tail_with_stream_id()
    tail_by_occ = {row["occurrenceId"]: row for row in raw_events}
    assert tail_by_occ[occ_a]["tool"]["args"] == '{"cmd":"old-A"}'
    assert tail_by_occ[occ_b]["tool"]["args"] == '{"cmd":"new-B"}'

    url = "http://localhost:19999"
    viewer = channel_viewer(url, "director", "default")
    store = lane_history.LaneHistoryStore(tmp_path, url)
    events = [NexusObserveEvent.model_validate(e) for e in raw_events]
    lane_history.keep_live(
        store,
        (viewer, "agent-exact", "session-exact"),
        [event.model_dump(by_alias=True) for event in events],
        None,
        lambda: True,
        last_stream_id=snapshot_stream_id,
        clear_stream_id=(snapshot_stream_id is None and stream_id_cleared),
        writer_id="w1",
        write_epoch=1,
    )
    persisted = store.live_copy((viewer, "agent-exact", "session-exact"))
    assert persisted is not None
    persisted_by_occ = {row["occurrenceId"]: row for row in persisted[1]}
    assert persisted_by_occ[occ_a]["tool"]["args"] == '{"cmd":"old-A"}'
    assert persisted_by_occ[occ_b]["tool"]["args"] == '{"cmd":"new-B"}'


@pytest.mark.parametrize(
    "event_type,extra",
    [
        ("TOOL_CALL_RESULT", {"status": "completed", "content": "ok"}),
        ("TOOL_CALL_ARGS", {"delta": '{"cmd":"x"}'}),
        ("TOOL_CALL_END", {}),
    ],
    ids=["result", "args", "end"],
)
def test_cold_seeded_reader_orphan_tool_continuation_holds_resume_cursor(
    monkeypatch, event_type, extra
):
    """Control (3): cold reader seeded at C11 receiving unanchored bare
    TOOL_CALL_*@C12 drops the row AND holds resume cursor at C11 (not C12)."""
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    reader, mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    feed(
        reader,
        [
            {
                "type": event_type,
                "toolCallId": "exec-orphan",
                "toolCallName": "shell",
                "streamEventId": 12,
                "cursor": c12,
                "epoch": "boot-A",
                "timestamp": 125,
                **extra,
            }
        ],
    )

    assert len(reader._events) == 0
    assert [m for m in mutations if m.get("op") == "upsert"] == []
    assert reader._committed_resume_cursor_locked() is None
    assert reader._handshake_resume_cursor_locked() == c11
    assert reader.last_stream_id != c12


@pytest.mark.parametrize(
    "bad_start_cursor",
    [
        _opaque_cursor("boot-B", 10),
        _opaque_cursor("boot-A", 15),
        "malformed-start-cursor",
    ],
    ids=["wrong-boot", "start-after-result", "malformed"],
)
def test_cold_seeded_reader_foreign_or_invalid_tool_start_cursor_advances_cursor(
    monkeypatch, bad_start_cursor
):
    """Control (3): cold reader seeded at C11 receiving definitively foreign/invalid
    TOOL_CALL_RESULT@C12 drops the row AND advances resume cursor cleanly to C12."""
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    reader, mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-foreign",
                "toolCallName": "shell",
                "toolCallStartCursor": bad_start_cursor,
                "status": "completed",
                "content": "ok",
                "streamEventId": 12,
                "cursor": c12,
                "epoch": "boot-A",
                "timestamp": 125,
            }
        ],
    )

    assert len(reader._events) == 0
    assert [m for m in mutations if m.get("op") == "upsert"] == []
    assert reader._committed_resume_cursor_locked() == c12
    assert reader._handshake_resume_cursor_locked() == c12
    assert reader.last_stream_id == c12


def test_unprojectable_orphan_fences_later_commits_contiguously(monkeypatch):
    """R1 Path A: cold reader seeded at C11 -> unprojectable bare TOOL_CALL_RESULT@C12
    -> RUN_FINISHED@C13 -> valid START@C14 + RESULT@C15 + RUN_FINISHED@C16.
    _committed_resume_cursor and _handshake_resume_cursor_locked MUST stay fenced
    at C11 (never advancing past C12)."""
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    c15 = _opaque_cursor("boot-A", 15)
    c16 = _opaque_cursor("boot-A", 16)
    reader, _mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-orphan",
                "toolCallName": "shell",
                "status": "completed",
                "content": "orphan-ok",
                "streamEventId": 12,
                "cursor": c12,
                "epoch": "boot-A",
                "timestamp": 120,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 13,
                "cursor": c13,
                "epoch": "boot-A",
                "timestamp": 130,
            },
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-later",
                "toolCallName": "shell",
                "streamEventId": 14,
                "cursor": c14,
                "epoch": "boot-A",
                "timestamp": 140,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-later",
                "toolCallName": "shell",
                "status": "completed",
                "content": "later-ok",
                "streamEventId": 15,
                "cursor": c15,
                "epoch": "boot-A",
                "timestamp": 150,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 16,
                "cursor": c16,
                "epoch": "boot-A",
                "timestamp": 160,
            },
        ],
    )

    assert len(reader._events) == 1
    assert reader._events[0]["tool"]["id"] == "exec-later"
    assert reader._events[0]["tool"]["status"] == "done"
    assert reader._committed_resume_cursor_locked() is None
    assert reader._handshake_resume_cursor_locked() == c11
    assert reader._last_cursor is None
    assert reader.last_stream_id is None


def test_unprojectable_orphan_retryable_dedupe_on_same_reader(monkeypatch):
    """R1 Path B: cold reader seeded at C11 -> unprojectable TOOL_CALL_RESULT@C12
    -> replay TOOL_CALL_START@C10 -> replay exact same TOOL_CALL_RESULT@C12.
    C12 is NOT dropped as duplicate, projects onto A@C10 (done), clears the hold
    fence, and subsequent RUN_FINISHED@C13 advances cursor cleanly."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-a", ("boot-A", 10))
    reader, _mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    orphan_result = {
        "type": "TOOL_CALL_RESULT",
        "toolCallId": "exec-a",
        "toolCallName": "shell",
        "status": "completed",
        "content": "A-bytes",
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    feed(reader, [orphan_result])
    assert len(reader._events) == 0
    assert reader._committed_resume_cursor_locked() is None
    assert reader._handshake_resume_cursor_locked() == c11

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 10,
                "cursor": c10,
                "epoch": "boot-A",
                "timestamp": 100,
            },
            dict(orphan_result),
        ],
    )

    assert len(reader._events) == 1
    assert reader._events[0]["occurrenceId"] == occ_a
    assert reader._events[0]["tool"]["status"] == "done"
    assert reader._events[0]["tool"]["result"] == "A-bytes"
    assert reader._unprojectable_blocked == set()
    assert reader._unprojectable_hold_cursor is None
    assert reader._committed_resume_cursor_locked() == c12
    assert reader._handshake_resume_cursor_locked() == c12

    feed(
        reader,
        [
            {
                "type": "RUN_FINISHED",
                "streamEventId": 13,
                "cursor": c13,
                "epoch": "boot-A",
                "timestamp": 130,
            }
        ],
    )
    assert reader._committed_resume_cursor_locked() == c13
    assert reader._handshake_resume_cursor_locked() == c13


def test_side_channel_open_tool_settles_with_open_tool_at_run_finished(monkeypatch):
    """R2: cold reader seeded at C11 -> open B@C20 (running) -> side-channel A
    stamped toolCallStartCursor=C10 receives TOOL_CALL_ARGS and in-progress
    TOOL_CALL_RESULT while B owns _open_tools -> RUN_FINISHED@C24 settles BOTH
    A@C10 and B@C20 to unknown with distinct occurrences and args preserved."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c20 = _opaque_cursor("boot-A", 20)
    c21 = _opaque_cursor("boot-A", 21)
    c22 = _opaque_cursor("boot-A", 22)
    c23 = _opaque_cursor("boot-A", 23)
    c24 = _opaque_cursor("boot-A", 24)
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-0", ("boot-A", 10))
    occ_b = tool_occurrence_id(source, "exec-0", ("boot-A", 20))
    reader, mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 20,
                "cursor": c20,
                "epoch": "boot-A",
                "timestamp": 200,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-0",
                "delta": '{"cmd":"B"}',
                "streamEventId": 21,
                "cursor": c21,
                "epoch": "boot-A",
                "timestamp": 201,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": c10,
                "delta": '{"cmd":"A"}',
                "streamEventId": 22,
                "cursor": c22,
                "epoch": "boot-A",
                "timestamp": 202,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": c10,
                "status": "in_progress",
                "content": "partial-A",
                "streamEventId": 23,
                "cursor": c23,
                "epoch": "boot-A",
                "timestamp": 203,
            },
        ],
    )

    assert reader._has_open_items_locked() is True
    assert occ_a in reader._open_side_channel_tools
    assert reader._open_tools["exec-0"]["occurrenceId"] == occ_b

    feed(
        reader,
        [
            {
                "type": "RUN_FINISHED",
                "streamEventId": 24,
                "cursor": c24,
                "epoch": "boot-A",
                "timestamp": 204,
            }
        ],
    )

    by_occ = {row["occurrenceId"]: row for row in reader._events}
    assert set(by_occ) == {occ_a, occ_b}
    assert by_occ[occ_a]["tool"]["status"] == "unknown"
    assert by_occ[occ_a]["tool"]["args"] == '{"cmd":"A"}'
    assert by_occ[occ_a]["tool"]["result"] == "partial-A"
    assert by_occ[occ_b]["tool"]["status"] == "unknown"
    assert by_occ[occ_b]["tool"]["args"] == '{"cmd":"B"}'
    assert reader._open_side_channel_tools == {}
    assert reader._open_tools == {}
    assert reader._has_open_items_locked() is False
    assert occ_a in reader._unfinished_tool_rows
    assert occ_b in reader._unfinished_tool_rows
    assert occ_a in reader._settled_tools
    assert occ_b in reader._settled_tools
    assert reader._committed_resume_cursor_locked() == c24
    settled_upserts = [
        m["row"]
        for m in mutations
        if m.get("op") == "upsert"
        and (m.get("row") or {}).get("tool", {}).get("status") == "unknown"
    ]
    assert {row["occurrenceId"] for row in settled_upserts} == {occ_a, occ_b}


def test_unprojectable_same_cursor_siblings_keep_orphan_fenced_and_recover_frontier(monkeypatch):
    """R1 remainder: unrelated projected sibling AND rejected mismatched sibling at C12
    do NOT clear orphan A@C12; later C13/C14 do NOT commit over gap; once A resolves
    (even when duplicate C14 replays hitting _seen_event_keys), cursor recovers C14."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    c99_ahead = _opaque_cursor("boot-A", 99)
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-a", ("boot-A", 10))
    reader, _mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    orphan_result = {
        "type": "TOOL_CALL_RESULT",
        "toolCallId": "exec-a",
        "toolCallName": "shell",
        "status": "completed",
        "content": "A-ok",
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    projected_sibling = {
        "type": "TEXT_MESSAGE_START",
        "messageId": "msg-sibling",
        "role": "assistant",
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    projected_sibling_end = {
        "type": "TEXT_MESSAGE_END",
        "messageId": "msg-sibling",
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    rejected_sibling = {
        "type": "TOOL_CALL_ARGS",
        "toolCallId": "exec-b",
        "toolCallStartCursor": c99_ahead,
        "delta": '{"bad":1}',
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    note_c14 = {
        "type": "CUSTOM_NOTE",
        "text": "frontier note",
        "streamEventId": 14,
        "cursor": c14,
        "epoch": "boot-A",
        "timestamp": 140,
    }

    feed(
        reader,
        [
            orphan_result,
            projected_sibling,
            projected_sibling_end,
            rejected_sibling,
            {"type": "RUN_FINISHED", "streamEventId": 13, "cursor": c13, "epoch": "boot-A", "timestamp": 130},
            note_c14,
        ],
    )

    assert len(reader._unprojectable_blocked) == 1
    assert reader._is_unprojectable_fenced_locked() is True
    assert reader._committed_resume_cursor_locked() is None
    assert reader._handshake_resume_cursor_locked() == c11
    assert reader._unprojectable_deferred_frontier == ("boot-A", 14, c14)

    # Resolve A via START@C10 + exact replay of orphan_result@C12.
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 10,
                "cursor": c10,
                "epoch": "boot-A",
                "timestamp": 100,
            },
            dict(orphan_result),
        ],
    )
    assert reader._is_unprojectable_fenced_locked() is False
    assert reader._committed_resume_cursor_locked() == c14
    assert reader._handshake_resume_cursor_locked() == c14
    assert reader._unprojectable_deferred_frontier is None
    assert any(row.get("occurrenceId") == occ_a and row["tool"]["status"] == "done" for row in reader._events)

    # Now verify line 3543 duplicate frontier recovery when fence clears while an item is open:
    reader2, _ = _cold_seeded_reader(monkeypatch, seed_cursor=c11)
    orphan_args = {
        "type": "TOOL_CALL_ARGS",
        "toolCallId": "exec-a",
        "delta": '{"cmd":"pwd"}',
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    feed(reader2, [orphan_args, note_c14])
    assert reader2._unprojectable_deferred_frontier == ("boot-A", 14, c14)
    # Recover START@C10 + ARGS@C12: fence clears, but exec-a is open so C14 cannot commit yet!
    feed(
        reader2,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 10,
                "cursor": c10,
                "epoch": "boot-A",
                "timestamp": 100,
            },
            dict(orphan_args),
        ],
    )
    assert reader2._is_unprojectable_fenced_locked() is False
    assert reader2._has_open_items_locked() is True
    assert reader2._committed_resume_cursor_locked() is None
    # Close exec-a at an older/same cursor or via side-end, then replay duplicate C14 hitting _seen_event_keys.
    feed(
        reader2,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-a",
                "status": "completed",
                "content": "ok",
                "streamEventId": 12,
                "cursor": c12,
                "epoch": "boot-A",
                "timestamp": 121,
            },
        ],
    )
    assert reader2._committed_resume_cursor_locked() == c14
    # Replaying an older duplicate (c10) or c14 never rewinds _committed_resume_cursor.
    feed(reader2, [dict(note_c14), {"type": "TOOL_CALL_START", "toolCallId": "exec-a", "streamEventId": 10, "cursor": c10, "epoch": "boot-A", "timestamp": 100}])
    assert reader2._committed_resume_cursor_locked() == c14


@pytest.mark.parametrize("terminal_type", ["RUN_FINISHED", "RUN_ERROR"])
def test_unprojectable_orphan_args_recovers_with_terminal_lifecycle_closure_and_monotonic_cursor(
    monkeypatch, terminal_type
):
    """Finding 3: held orphan ARGS@C12 -> terminal@C13 -> NOTE@C14 ->
    recover START@C11 + ARGS@C12 -> open post-terminal B@C15 -> replay terminal@C13 -> replay NOTE@C14.
    - Recovered A settles to unknown; post-terminal B stays running!
    - RUN_ERROR emits its text row EXACTLY ONCE (no duplicate).
    - Monotonic same-boot commits never rewind C14 back to C13."""
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    c12 = _opaque_cursor("boot-A", 12)
    c13 = _opaque_cursor("boot-A", 13)
    c14 = _opaque_cursor("boot-A", 14)
    c15 = _opaque_cursor("boot-A", 15)
    c16 = _opaque_cursor("boot-A", 16)
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-a", ("boot-A", 11))
    occ_b = tool_occurrence_id(source, "exec-b", ("boot-A", 15))
    reader, mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c10)

    orphan_args = {
        "type": "TOOL_CALL_ARGS",
        "toolCallId": "exec-a",
        "toolCallName": "shell",
        "delta": '{"cmd":"echo hi"}',
        "streamEventId": 12,
        "cursor": c12,
        "epoch": "boot-A",
        "timestamp": 120,
    }
    terminal_c13 = {
        "type": terminal_type,
        "streamEventId": 13,
        "cursor": c13,
        "epoch": "boot-A",
        "timestamp": 130,
        **({"message": "turn failed"} if terminal_type == "RUN_ERROR" else {}),
    }
    note_c14 = {
        "type": "CUSTOM_NOTE",
        "text": "after-terminal-note",
        "streamEventId": 14,
        "cursor": c14,
        "epoch": "boot-A",
        "timestamp": 140,
    }

    feed(reader, [orphan_args, terminal_c13, note_c14])
    assert reader._is_unprojectable_fenced_locked() is True
    assert reader._committed_resume_cursor_locked() is None
    assert reader._handshake_resume_cursor_locked() == c10

    # Recover START@C11 + ARGS@C12 (fence clears while A is open), then open post-terminal B@C15.
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 11,
                "cursor": c11,
                "epoch": "boot-A",
                "timestamp": 110,
            },
            dict(orphan_args),
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-b",
                "toolCallName": "shell",
                "streamEventId": 15,
                "cursor": c15,
                "epoch": "boot-A",
                "timestamp": 150,
            },
        ],
    )
    assert reader._is_unprojectable_fenced_locked() is False
    assert reader._has_open_items_locked() is True

    # Replay exact terminal@C13: A settles to unknown, post-terminal B@C15 stays running,
    # and RUN_ERROR does NOT repeat its error text row.
    feed(reader, [dict(terminal_c13)])
    by_occ = {row.get("occurrenceId"): row for row in reader._events if row.get("occurrenceId")}
    assert by_occ[occ_a]["tool"]["status"] == "unknown"
    assert by_occ[occ_a]["tool"]["args"] == '{"cmd":"echo hi"}'
    assert occ_a in reader._settled_tools
    assert by_occ[occ_b]["tool"]["status"] == "running"
    assert reader._has_open_items_locked() is True
    if terminal_type == "RUN_ERROR":
        error_rows = [row for row in reader._events if row.get("text") == "turn failed"]
        assert len(error_rows) == 1

    # Finish B@C16 -> cursor advances cleanly to C16, and replaying C13 + C14 never rewinds C16.
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-b",
                "status": "completed",
                "content": "b-ok",
                "streamEventId": 16,
                "cursor": c16,
                "epoch": "boot-A",
                "timestamp": 160,
            }
        ],
    )
    assert reader._committed_resume_cursor_locked() == c16
    feed(reader, [dict(terminal_c13), dict(note_c14)])
    assert reader._committed_resume_cursor_locked() == c16

    # Second pass (without post-terminal B): C14 commits via frontier recovery, then replayed
    # C13 + C14 keeps _committed_resume_cursor monotonic at C14 and RUN_ERROR row remains unique.
    reader2, _ = _cold_seeded_reader(monkeypatch, seed_cursor=c10)
    feed(reader2, [dict(orphan_args), dict(terminal_c13), dict(note_c14)])
    feed(
        reader2,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 11,
                "cursor": c11,
                "epoch": "boot-A",
                "timestamp": 110,
            },
            dict(orphan_args),
        ],
    )
    # Restore C12 clears fence; replay terminal@C13 settles A and promotes deferred frontier C14.
    feed(reader2, [dict(terminal_c13)])
    assert reader2._committed_resume_cursor_locked() == c14
    by_occ2 = {row.get("occurrenceId"): row for row in reader2._events if row.get("occurrenceId")}
    assert by_occ2[occ_a]["tool"]["status"] == "unknown"
    # Replaying C13 and C14 never rewinds C14 and never duplicates RUN_ERROR row.
    feed(reader2, [dict(terminal_c13), dict(note_c14)])
    assert reader2._committed_resume_cursor_locked() == c14
    if terminal_type == "RUN_ERROR":
        assert len([row for row in reader2._events if row.get("text") == "turn failed"]) == 1
    assert any(
        m.get("op") == "upsert"
        and (m.get("row") or {}).get("occurrenceId") == occ_a
        and (m.get("row") or {}).get("tool", {}).get("status") == "unknown"
        for m in mutations
    )
    assert any(m.get("op") == "settle" and m.get("rowId") == occ_a for m in mutations)

    # Variant A (Remainder 3): post-terminal stamped continuation observed at C15 with
    # toolCallStartCursor=C5 (both main _open_tools and side-channel) stays "running" on owed C13 replay!
    c5 = _opaque_cursor("boot-A", 5)
    occ_cont = tool_occurrence_id(source, "exec-cont", ("boot-A", 5))
    occ_side_cont = tool_occurrence_id(source, "exec-a", ("boot-A", 5))
    reader3, mut3 = _cold_seeded_reader(monkeypatch, seed_cursor=c10)
    feed(reader3, [dict(orphan_args), dict(terminal_c13), dict(note_c14)])
    feed(
        reader3,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 11,
                "cursor": c11,
                "epoch": "boot-A",
                "timestamp": 110,
            },
            dict(orphan_args),
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "toolCallStartCursor": c5,
                "status": "in_progress",
                "content": "side-running",
                "streamEventId": 15,
                "cursor": c15,
                "epoch": "boot-A",
                "timestamp": 150,
            },
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "exec-cont",
                "toolCallName": "shell",
                "toolCallStartCursor": c5,
                "status": "in_progress",
                "content": "still-running",
                "streamEventId": 15,
                "cursor": c15,
                "epoch": "boot-A",
                "timestamp": 150,
            },
        ],
    )
    mut3.clear()
    feed(reader3, [dict(terminal_c13)])
    by_occ3 = {row.get("occurrenceId"): row for row in reader3._events if row.get("occurrenceId")}
    assert by_occ3[occ_a]["tool"]["status"] == "unknown"
    assert by_occ3[occ_side_cont]["tool"]["status"] == "running"
    assert by_occ3[occ_cont]["tool"]["status"] == "running"
    assert reader3._has_open_items_locked() is True
    assert not any(
        (m.get("row") or {}).get("occurrenceId") in (occ_cont, occ_side_cont)
        and (m.get("row") or {}).get("tool", {}).get("status") == "unknown"
        for m in mut3
    )

    # Variant B (Remainder 3): newer RUN_STARTED at C15 with NO rows yet (turn_active=True)
    # settles recovered A@C11..C12 to "unknown" while keeping turn_active=True and emitting ZERO turn_active:False!
    reader4, mut4 = _cold_seeded_reader(monkeypatch, seed_cursor=c10)
    feed(reader4, [dict(orphan_args), dict(terminal_c13), dict(note_c14)])
    # A local start bracket is live only after a verified socket activity frame.
    reader4.live = True
    feed(reader4, [{"type": "CUSTOM", "name": "nexus.activity", "value": {"active": False}}])
    assert reader4.activity_live and not reader4.turn_active
    feed(
        reader4,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-a",
                "toolCallName": "shell",
                "streamEventId": 11,
                "cursor": c11,
                "epoch": "boot-A",
                "timestamp": 110,
            },
            dict(orphan_args),
            {
                "type": "RUN_STARTED",
                "streamEventId": 15,
                "cursor": c15,
                "epoch": "boot-A",
                "timestamp": reader4._local_observe_start_ms + 1,
            },
        ],
    )
    assert reader4.turn_active is True
    mut4.clear()
    feed(reader4, [dict(terminal_c13)])
    by_occ4 = {row.get("occurrenceId"): row for row in reader4._events if row.get("occurrenceId")}
    assert by_occ4[occ_a]["tool"]["status"] == "unknown"
    assert reader4.turn_active is True
    assert not any(
        m.get("op") == "turn_active" and m.get("turnActive") is False
        for m in mut4
    )


def test_unprojectable_blocked_set_is_bounded_and_overflow_latches_fence(monkeypatch):
    """R1 bounding: filling _unprojectable_blocked past _UNPROJECTABLE_BLOCKED_LIMIT
    bounds memory, latches _unprojectable_overflowed, refuses to advance on boot-A
    even if all tracked entries resolve, and clears cleanly on boot-B."""
    from lens_nexus_plugin.projections.observe import _UNPROJECTABLE_BLOCKED_LIMIT

    c11 = _opaque_cursor("boot-A", 11)
    reader, _ = _cold_seeded_reader(monkeypatch, seed_cursor=c11)

    orphans = []
    for idx in range(_UNPROJECTABLE_BLOCKED_LIMIT + 10):
        seq = 12 + idx
        orphans.append(
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": f"orphan-{idx}",
                "toolCallName": "shell",
                "status": "completed",
                "content": "ok",
                "streamEventId": seq,
                "cursor": _opaque_cursor("boot-A", seq),
                "epoch": "boot-A",
                "timestamp": 100 + seq,
            }
        )
    feed(reader, orphans)

    assert len(reader._unprojectable_blocked) == _UNPROJECTABLE_BLOCKED_LIMIT
    assert reader._unprojectable_overflowed is True
    assert reader._is_unprojectable_fenced_locked() is True

    # Resolve all tracked entries; overflowed latch must keep boot-A fenced!
    for idx in range(_UNPROJECTABLE_BLOCKED_LIMIT):
        seq = 12 + idx
        feed(
            reader,
            [
                {
                    "type": "TOOL_CALL_START",
                    "toolCallId": f"orphan-{idx}",
                    "toolCallName": "shell",
                    "streamEventId": seq,
                    "cursor": _opaque_cursor("boot-A", seq),
                    "epoch": "boot-A",
                    "timestamp": 100 + seq,
                },
                dict(orphans[idx]),
            ],
        )
    assert reader._unprojectable_blocked == set()
    assert reader._unprojectable_overflowed is True
    assert reader._is_unprojectable_fenced_locked() is True

    c_after = _opaque_cursor("boot-A", 999)
    feed(reader, [{"type": "RUN_FINISHED", "streamEventId": 999, "cursor": c_after, "epoch": "boot-A", "timestamp": 999}])
    assert reader._committed_resume_cursor_locked() is None
    assert reader._handshake_resume_cursor_locked() == c11

    # A new boot clears the overflow latch cleanly and commits on boot-B.
    cb1 = _opaque_cursor("boot-B", 1)
    feed(reader, [{"type": "RUN_FINISHED", "streamEventId": 1, "cursor": cb1, "epoch": "boot-B", "timestamp": 1000}])
    assert reader._is_unprojectable_fenced_locked() is False
    assert reader._unprojectable_overflowed is False
    assert reader._committed_resume_cursor_locked() == cb1


def test_side_channel_open_tools_stay_bounded_and_prune_evicted_rows(monkeypatch):
    """Finding 4: _open_side_channel_tools tracks ALL visible retained rows up to _BUFFER_SIZE (300),
    prunes rows evicted from _events, settles EVERY visible row on RUN_FINISHED, and updates
    any retained early row uniquely on a delayed TOOL_CALL_RESULT without creating a duplicate."""
    from lens_nexus_plugin.projections.observe import _BUFFER_SIZE
    from lens_nexus_plugin.projections.occurrence import tool_occurrence_id

    c5 = _opaque_cursor("boot-A", 5)
    c6 = _opaque_cursor("boot-A", 6)
    c10 = _opaque_cursor("boot-A", 10)
    c11 = _opaque_cursor("boot-A", 11)
    source = ("http://localhost:19999", "agent-exact", "session-exact")
    occ_a = tool_occurrence_id(source, "exec-0", ("boot-A", 5))
    reader, mutations = _cold_seeded_reader(monkeypatch, seed_cursor=c6)

    # Open B@C10, then open side-channel A (cold-materialized via toolCallStartCursor=c5 <= seed=c6).
    feed(
        reader,
        [
            {
                "type": "TOOL_CALL_START",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "streamEventId": 10,
                "cursor": c10,
                "epoch": "boot-A",
                "timestamp": 100,
            },
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "exec-0",
                "toolCallName": "shell",
                "toolCallStartCursor": c5,
                "delta": '{"cmd":"evict-me"}',
                "streamEventId": 11,
                "cursor": c11,
                "epoch": "boot-A",
                "timestamp": 110,
            },
        ],
    )
    assert occ_a in reader._open_side_channel_tools

    # Push _BUFFER_SIZE distinct messages to evict A from _events.
    filler = []
    for idx in range(_BUFFER_SIZE):
        seq = 20 + idx
        filler.append(
            {
                "type": "CUSTOM_NOTE",
                "text": f"filler-{idx}",
                "streamEventId": seq,
                "cursor": _opaque_cursor("boot-A", seq),
                "epoch": "boot-A",
                "timestamp": 200 + idx,
            }
        )
    feed(reader, filler)
    assert occ_a not in reader._open_side_channel_tools
    assert occ_a not in reader._unfinished_tool_rows

    mutations.clear()
    feed(
        reader,
        [
            {
                "type": "RUN_FINISHED",
                "streamEventId": 500,
                "cursor": _opaque_cursor("boot-A", 500),
                "epoch": "boot-A",
                "timestamp": 900,
            }
        ],
    )
    assert not any(
        (m.get("row") or {}).get("occurrenceId") == occ_a or m.get("rowId") == occ_a
        for m in mutations
    )

    # Pass A: 280 visible side-channel rows (between 256 and 300) — ALL 280 remain tracked and settle.
    c_seed = _opaque_cursor("boot-A", 1000)
    reader280, _ = _cold_seeded_reader(monkeypatch, seed_cursor=c_seed)
    events280 = [
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "shared-id",
            "toolCallName": "shell",
            "streamEventId": 1001,
            "cursor": _opaque_cursor("boot-A", 1001),
            "epoch": "boot-A",
            "timestamp": 1001,
        }
    ]
    for idx in range(280):
        start_seq = 600 + idx
        args_seq = 1100 + idx
        events280.append(
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "shared-id",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", start_seq),
                "delta": f"{idx}",
                "streamEventId": args_seq,
                "cursor": _opaque_cursor("boot-A", args_seq),
                "epoch": "boot-A",
                "timestamp": args_seq,
            }
        )
    feed(reader280, events280)
    assert len(reader280._open_side_channel_tools) == 280
    feed(reader280, [{"type": "RUN_FINISHED", "streamEventId": 2000, "cursor": _opaque_cursor("boot-A", 2000), "epoch": "boot-A", "timestamp": 2000}])
    assert not any((ev.get("tool") or {}).get("status") == "running" for ev in reader280._events)
    occ_0 = tool_occurrence_id(source, "shared-id", ("boot-A", 600))
    feed(
        reader280,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "shared-id",
                "toolCallStartCursor": _opaque_cursor("boot-A", 600),
                "status": "completed",
                "content": "late-0",
                "streamEventId": 2001,
                "cursor": _opaque_cursor("boot-A", 2001),
                "epoch": "boot-A",
                "timestamp": 2001,
            }
        ],
    )
    matches_0 = [ev for ev in reader280._events if ev.get("occurrenceId") == occ_0]
    assert len(matches_0) == 1
    assert matches_0[0]["tool"]["status"] == "done"
    assert matches_0[0]["tool"]["result"] == "late-0"

    # Pass B: 310 side-channel rows (> _BUFFER_SIZE=300) — oldest evicted, ALL 300 visible rows tracked and settled,
    # and a delayed RESULT for retained early row index 15 updates uniquely without creating a duplicate!
    reader310, mut310 = _cold_seeded_reader(monkeypatch, seed_cursor=c_seed)
    events310 = [
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "shared-id",
            "toolCallName": "shell",
            "streamEventId": 1001,
            "cursor": _opaque_cursor("boot-A", 1001),
            "epoch": "boot-A",
            "timestamp": 1001,
        }
    ]
    for idx in range(310):
        start_seq = 600 + idx
        args_seq = 1100 + idx
        events310.append(
            {
                "type": "TOOL_CALL_ARGS",
                "toolCallId": "shared-id",
                "toolCallName": "shell",
                "toolCallStartCursor": _opaque_cursor("boot-A", start_seq),
                "delta": f"{idx}",
                "streamEventId": args_seq,
                "cursor": _opaque_cursor("boot-A", args_seq),
                "epoch": "boot-A",
                "timestamp": args_seq,
            }
        )
    feed(reader310, events310)
    assert len(reader310._events) == _BUFFER_SIZE
    assert len(reader310._open_side_channel_tools) == _BUFFER_SIZE
    occ_evicted = tool_occurrence_id(source, "shared-id", ("boot-A", 600))
    assert occ_evicted not in reader310._open_side_channel_tools

    mut310.clear()
    feed(reader310, [{"type": "RUN_FINISHED", "streamEventId": 2000, "cursor": _opaque_cursor("boot-A", 2000), "epoch": "boot-A", "timestamp": 2000}])
    assert not any((ev.get("tool") or {}).get("status") == "running" for ev in reader310._events)
    assert all((ev.get("tool") or {}).get("status") == "unknown" for ev in reader310._events if ev.get("role") == "tool")
    assert not any(
        (m.get("row") or {}).get("occurrenceId") == occ_evicted or m.get("rowId") == occ_evicted
        for m in mut310
    )

    occ_15 = tool_occurrence_id(source, "shared-id", ("boot-A", 615))
    feed(
        reader310,
        [
            {
                "type": "TOOL_CALL_RESULT",
                "toolCallId": "shared-id",
                "toolCallStartCursor": _opaque_cursor("boot-A", 615),
                "status": "completed",
                "content": "late-15",
                "streamEventId": 2001,
                "cursor": _opaque_cursor("boot-A", 2001),
                "epoch": "boot-A",
                "timestamp": 2001,
            }
        ],
    )
    matches_15 = [ev for ev in reader310._events if ev.get("occurrenceId") == occ_15]
    assert len(matches_15) == 1
    assert matches_15[0]["tool"]["status"] == "done"
    assert matches_15[0]["tool"]["result"] == "late-15"


def test_a_late_copy_names_the_other_id_of_its_item():
    from lens_nexus_plugin.bridge_models import NexusObserveEvent

    reader = _bound_reader(FakeRecorder())
    late = [{**event, "aliases": ["shown-1", "", 7]} if event["type"] == "TEXT_MESSAGE_START" else event
            for event in frames(51, "the answer")]
    feed(reader, frames(41, "the answer") + late)
    first, second = reader._events
    assert first["messageId"] == second["messageId"] == "native-M"
    assert "aliases" not in first
    assert second["aliases"] == ["shown-1"]
    wire = [NexusObserveEvent.model_validate({key: row[key] for key in row if key not in ("mid", "sid")}).model_dump(by_alias=True)
            for row in (first, second)]
    assert "aliases" not in wire[0]
    assert wire[1]["aliases"] == ["shown-1"]


def test_a_step_names_the_other_id_of_its_item():
    reader = _bound_reader(FakeRecorder())
    events = [(41, {"type": "TOOL_CALL_START", "toolCallId": "toolu_1", "toolCallName": "Bash", "aliases": ["call-1"]}),
              (42, {"type": "TOOL_CALL_START", "toolCallId": "toolu_2", "toolCallName": "Bash"})]
    feed(reader, [{**event, "streamEventId": seq, "cursor": _opaque_cursor("boot-A", seq), "epoch": "boot-A", "timestamp": 123} for seq, event in events])
    assert [(row["tool"]["id"], row.get("aliases")) for row in reader._events] == [("toolu_1", ["call-1"]), ("toolu_2", None)]
