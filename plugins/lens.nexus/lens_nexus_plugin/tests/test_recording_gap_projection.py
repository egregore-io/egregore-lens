"""Committed gap facts remain inspectable without fabricated transcript rows."""
import pactree
import pytest
import json
from pathlib import Path

from lens_nexus_plugin.pact.session_projection import _turn_rows
from lens_nexus_plugin.pact.pactbin2_projection import session_transcript_page
from lens_nexus_plugin.tests.test_observe_recorder import _opaque_cursor


def test_ui_gap_fixture_matches_the_native_aux_schema():
    from lens_nexus_plugin.pact.recording_gap import validate_recording_gap
    fixture = Path(__file__).parents[2] / "tests" / "fixtures" / "recording_gap.json"
    value = json.loads(fixture.read_text())
    assert validate_recording_gap(value) == value


@pytest.mark.parametrize("value", [{}, {"schema": "future"}, "not an object"])
def test_invalid_saved_gap_is_not_silently_discarded(value):
    turn = {"role": "assistant", "children": [{"id": "real", "componentType":
        "text_content", "content": "actual reply", "aux": {"recording_gap": value}}]}
    with pytest.raises(ValueError, match="gap"):
        _turn_rows(turn)


@pytest.mark.parametrize("tool", [False, True])
def test_gap_survives_native_append_reopen_and_indexed_page(tmp_path, tool):
    from lens_nexus_plugin.pact.recording_gap import receipt_identity

    path = tmp_path / "fixture" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    old_cursor, new_cursor = _opaque_cursor("boot-A", 10), _opaque_cursor("boot-B", 5)
    writer = pactree.open_append_writer(path, derived_depth=True)
    try:
        old = writer.append_batch({"source": "lens", "batch_id": "old",
            "expected": writer.version(), "previous_checkpoint": None,
            "checkpoint": old_cursor, "messages": [{"row_id": "old-row",
                "role": "user", "aux": {}, "parts": [{"componentType": "text_content",
                "content": "saved before restart", "aux": {"source_row_id": "old-row"}}]}]})["receipt"]
        gap = {"schema": "lens.recording.gap.v1", "reason": "boot_mismatch",
            "previous_boot": "boot-A", "new_boot": "boot-B",
            "previous_receipt": receipt_identity(old),
            "first_observed_cursor": _opaque_cursor("boot-B", 1)}
        aux = {"recording_gap": gap, "source_row_id": "real-row",
               "occurrence_id": "exact-occurrence", "message_id": "native-item"}
        part = ({"componentType": "tool_call", "tool_call_id": "call1",
                 "tool_name": "shell", "parameters": {"command": "pwd"}, "aux": aux}
                if tool else {"componentType": "text_content", "content": "actual reply", "aux": aux})
        writer.append_batch({"source": "lens", "batch_id": "new",
            "expected": writer.version(), "previous_checkpoint": old_cursor,
            "checkpoint": new_cursor, "messages": [{"row_id": "real-row",
                "role": "assistant", "parts": [part], "aux": aux}]})
    finally:
        writer.close()
    page = session_transcript_page(pactree, tmp_path, session_key="fixture", limit=10)
    assert [row["id"] for row in page["events"]] == ["old-row", "real-row"]
    assert "recordingGap" not in page["events"][0]
    assert page["events"][1]["recordingGap"] == gap
    assert page["events"][1]["occurrenceId"] == "exact-occurrence"
    if tool:
        assert page["events"][1]["role"] == "tool"
        assert page["events"][1]["tool"] == {"id": "call1", "name": "shell",
            "status": "unknown", "args": '{"command": "pwd"}', "result": ""}
    else:
        assert page["events"][1]["role"] == "agent"
        assert page["events"][1]["messageId"] == "native-item"
        assert page["events"][1]["text"] == "actual reply"
    # Callers cannot mutate the native fact through the projected dictionary.
    page["events"][1]["recordingGap"]["new_boot"] = "mutated"
    reread = session_transcript_page(pactree, tmp_path, session_key="fixture", limit=10)
    assert reread["events"][1]["recordingGap"] == gap
