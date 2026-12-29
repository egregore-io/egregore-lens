from lens_nexus_plugin.projections.observe import (
    ObserveReader,
    _RecordingTurn,
    _tool_outcome,
)

STOPPED_WHILE_RUNNING_TEXT = (
    "The user doesn't want to proceed with this tool use. The tool use was rejected "
    "(eg. if it was a file edit, the new_string was NOT written to the file). STOP what "
    "you are doing and wait for the user to tell you how to proceed. Correction to the "
    "text above: this call was stopped while running, not refused before it ran."
)


def test_tool_outcome_marks_stopped_while_running_as_stopped():
    assert (
        _tool_outcome(
            {
                "type": "TOOL_CALL_RESULT",
                "status": "failed",
                "content": STOPPED_WHILE_RUNNING_TEXT,
            }
        )
        == "stopped"
    )
    assert _tool_outcome({"type": "TOOL_CALL_RESULT", "status": "stopped"}) == "stopped"
    assert (
        _tool_outcome(
            {
                "type": "TOOL_CALL_RESULT",
                "status": "failed",
                "content": "exit status 1",
            }
        )
        == "error"
    )


def test_recording_turn_clears_stopped_tool_boilerplate():
    turn = _RecordingTurn()
    turn.consume(
        {
            "type": "TOOL_CALL_START",
            "toolCallId": "toolu_1",
            "toolCallName": "Bash",
            "streamEventId": 1,
        }
    )
    settled, _ = turn.consume(
        {
            "type": "TOOL_CALL_RESULT",
            "toolCallId": "toolu_1",
            "status": "failed",
            "content": STOPPED_WHILE_RUNNING_TEXT,
            "streamEventId": 2,
        }
    )
    assert len(settled) == 1
    assert settled[0]["tool"]["name"] == "Bash"
    assert settled[0]["tool"]["status"] == "stopped"
    assert settled[0]["tool"]["result"] == ""


def test_side_channel_stopped_tool_clears_boilerplate_and_settles():
    reader = ObserveReader.__new__(ObserveReader)
    reader._events = []
    reader._event_cursors = {}
    reader._settled_tools = set()
    reader._open_side_channel_tools = {}
    reader._open_side_channel_open_cursors = {}
    reader._last_stream_id = 10
    reader._append_event_locked = lambda row, cursor_identity=None: reader._events.append(row)

    target_row = {
        "id": "occ_side_1",
        "occurrenceId": "occ_side_1",
        "role": "tool",
        "tool": {
            "id": "toolu_side_1",
            "name": "Bash",
            "status": "running",
            "args": "",
            "result": "",
        },
    }
    unfinished = {"occ_side_1": target_row}
    reader._open_side_channel_tools["occ_side_1"] = target_row
    mutations = []

    outcome = reader._apply_side_channel_tool_locked(
        kind="TOOL_CALL_RESULT",
        tool_id="toolu_side_1",
        target_row=target_row,
        expected_occ="occ_side_1",
        event={
            "type": "TOOL_CALL_RESULT",
            "toolCallId": "toolu_side_1",
            "status": "failed",
            "content": STOPPED_WHILE_RUNNING_TEXT,
        },
        unfinished=unfinished,
        mutations=mutations,
        source_event_id="ev_1",
    )
    assert outcome == "projected"
    assert target_row["tool"]["status"] == "stopped"
    assert target_row["tool"]["result"] == ""
    assert "occ_side_1" not in unfinished
    assert "occ_side_1" not in reader._open_side_channel_tools
    assert "occ_side_1" in reader._settled_tools


def test_update_recording_carried_tools_evicts_stopped_tools():
    reader = ObserveReader.__new__(ObserveReader)
    reader._recording_bound = ("src_1", "main")
    reader._recording_carried_tools = {
        "occ_carry_1": {
            "occurrence_id": "occ_carry_1",
            "tool_id": "toolu_1",
            "name": "Bash",
            "args": "",
            "result": "",
            "when": 1000,
            "start_identity": "start_1",
            "source": ("src_1", "main"),
        }
    }
    turn = _RecordingTurn()
    turn.rows["row_1"] = {
        "id": "row_1",
        "occurrenceId": "occ_carry_1",
        "role": "tool",
        "tool": {"id": "toolu_1", "name": "Bash", "status": "stopped", "args": "", "result": ""},
    }
    reader._update_recording_carried_tools(turn)
    assert "occ_carry_1" not in reader._recording_carried_tools
