"""Python projection tests for verbatim Nexus step/helper field pass-through in observe.py."""

from __future__ import annotations

from lens_nexus_plugin.bridge_models import NexusObserveEvent
from lens_nexus_plugin.projections.observe import _copy_step_marks, _normalize


def test_normalize_maps_live_piece_step_to_step_number_and_passes_helper_fields():
    row = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_20",
            "role": "assistant",
            "content": "First word",
            "step": 1_000_000_005,
            "stepId": "st_5",
            "turnId": "t_10",
            "helperId": "helper_a",
            "parentTurnId": "t_parent",
            "timestamp": 1700000000000,
        }
    )
    assert row is not None
    assert row["stepNumber"] == 1_000_000_005
    assert row["stepId"] == "st_5"
    assert row["turnId"] == "t_10"
    assert row["helperId"] == "helper_a"
    assert row["parentTurnId"] == "t_parent"


def test_normalize_preserves_history_step_number_and_omits_absent_fields():
    row = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_21",
            "role": "assistant",
            "content": "Saved step",
            "stepNumber": 12,
            "step_id": "st_12",
            "helper_id": "helper_b",
            "timestamp": 1700000000001,
        }
    )
    assert row is not None
    assert row["stepNumber"] == 12
    assert row["stepId"] == "st_12"
    assert row["helperId"] == "helper_b"
    assert "turnId" not in row
    assert "parentTurnId" not in row

    legacy = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_22",
            "role": "user",
            "content": "Legacy message",
            "timestamp": 1700000000002,
        }
    )
    assert legacy is not None
    for field in ("stepNumber", "stepId", "turnId", "helperId", "parentTurnId"):
        assert field not in legacy


def test_copy_step_marks_ignores_invalid_values_and_does_not_overwrite_existing():
    row: dict[str, object] = {}
    _copy_step_marks(
        row,
        {
            "step": True,
            "stepNumber": 12.5,
            "stepId": "   ",
            "helperId": "",
        },
    )
    assert row == {}

    row = {"stepNumber": 1_000_000_001, "stepId": "st_1"}
    _copy_step_marks(
        row,
        {
            "step": 1_000_000_099,
            "stepId": "st_99",
            "turnId": "t_1",
        },
    )
    assert row == {"stepNumber": 1_000_000_001, "stepId": "st_1", "turnId": "t_1"}


def test_observe_event_serializes_step_fields_by_camel_alias_and_omits_none():
    event = NexusObserveEvent(
        role="agent",
        when=100,
        text="ok",
        stepNumber=1_000_000_000,
        stepId="st_0",
        turnId="t_0",
        helperId="h_1",
        parentTurnId="t_p",
    )
    dumped = event.model_dump()
    assert dumped["stepNumber"] == 1_000_000_000
    assert dumped["stepId"] == "st_0"
    assert dumped["turnId"] == "t_0"
    assert dumped["helperId"] == "h_1"
    assert dumped["parentTurnId"] == "t_p"

    legacy = NexusObserveEvent(role="operator", when=100, text="hi").model_dump()
    for field in ("stepNumber", "stepId", "turnId", "helperId", "parentTurnId"):
        assert field not in legacy
