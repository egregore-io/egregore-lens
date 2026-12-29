"""Tests for preserving aliases and row origin marks through local PACTBIN2 aux and projection."""

from __future__ import annotations

from lens_nexus_plugin.pact.pact_recorder import _native_message, _row_pact_aux
from lens_nexus_plugin.pact.session_projection import _turn_rows


def test_row_pact_aux_preserves_aliases_and_origin_marks() -> None:
    aux = _row_pact_aux(
        {
            "id": "row-1",
            "messageId": "msg-1",
            "role": "operator",
            "text": "Scheduled check",
            "aliases": ["shown-1", " shown-1 ", "", "   ", 7, "shown-2"],
            "turnOrigin": " by_itself ",
            "isMeta": True,
            "wakeupSource": " scheduled ",
        },
        when_ms=1_700_000_000_000,
        turn_key="turn-1",
    )

    assert aux["aliases"] == ["shown-1", "shown-2"]
    assert aux["turn_origin"] == "by_itself"
    assert aux["is_meta"] is True
    assert aux["wakeup_source"] == "scheduled"


def test_row_pact_aux_omits_empty_or_invalid_aliases_and_origin_marks() -> None:
    aux = _row_pact_aux(
        {
            "id": "row-2",
            "messageId": "msg-2",
            "role": "operator",
            "text": "Hello",
            "aliases": ["", "   ", 42, "x" * 513],
            "turnOrigin": "   ",
            "isMeta": "true",
            "wakeupSource": 123,
        },
        when_ms=1_700_000_000_001,
        turn_key="turn-2",
    )

    assert "aliases" not in aux
    assert "turn_origin" not in aux
    assert "is_meta" not in aux
    assert "wakeup_source" not in aux


def test_row_pact_aux_rejects_boolean_for_scalar_wire_fields() -> None:
    aux = _row_pact_aux(
        {
            "id": "row-3",
            "messageId": True,
            "sourceSeq": False,
        },
        when_ms=None,
        turn_key="turn-3",
    )

    assert "message_id" not in aux
    assert "source_seq" not in aux


def test_turn_rows_projects_aliases_and_origin_marks_for_text_and_tool_rows() -> None:
    text_msg = _native_message(
        None,
        {
            "id": "row-u1",
            "messageId": "msg-u1",
            "role": "operator",
            "text": "Run the check",
            "when": 1_700_000_000_000,
            "aliases": ["claude_user:p:10", "claude_user:p:10", ""],
            "turnOrigin": "by_itself",
            "isMeta": True,
            "wakeupSource": "scheduled",
        },
        turn_key="turn-1",
    )
    tool_msg = _native_message(
        None,
        {
            "id": "row-t1",
            "role": "tool",
            "text": "",
            "when": 1_700_000_000_100,
            "aliases": ["call-1", ""],
            "tool": {
                "id": "toolu_1",
                "name": "Bash",
                "status": "done",
                "args": "{}",
                "result": "ok",
            },
        },
        turn_key="turn-2",
    )
    plain_msg = _native_message(
        None,
        {
            "id": "row-u2",
            "messageId": "msg-u2",
            "role": "operator",
            "text": "Normal prompt",
            "when": 1_700_000_000_200,
        },
        turn_key="turn-3",
    )

    user_rows = _turn_rows({"role": text_msg["role"], "children": text_msg["parts"]})
    assert len(user_rows) == 1
    assert user_rows[0]["aliases"] == ["claude_user:p:10"]
    assert user_rows[0]["turnOrigin"] == "by_itself"
    assert user_rows[0]["isMeta"] is True
    assert user_rows[0]["wakeupSource"] == "scheduled"

    tool_rows = _turn_rows({"role": tool_msg["role"], "children": tool_msg["parts"]})
    assert len(tool_rows) == 1
    assert tool_rows[0]["aliases"] == ["call-1"]
    assert "turnOrigin" not in tool_rows[0]
    assert "isMeta" not in tool_rows[0]
    assert "wakeupSource" not in tool_rows[0]

    plain_rows = _turn_rows({"role": plain_msg["role"], "children": plain_msg["parts"]})
    assert len(plain_rows) == 1
    assert "aliases" not in plain_rows[0]
    assert "turnOrigin" not in plain_rows[0]
    assert "isMeta" not in plain_rows[0]
    assert "wakeupSource" not in plain_rows[0]
