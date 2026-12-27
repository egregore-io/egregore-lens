"""Python projection tests for Claude row origin marks in observe.py."""

from __future__ import annotations

from lens_nexus_plugin.projections.observe import _normalize


def test_normalize_preserves_row_origin_marks_on_user_input():
    row = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_10",
            "role": "user",
            "content": "Check the build queue and report back",
            "turnOrigin": "by_itself",
            "isMeta": True,
            "wakeupSource": "scheduled",
            "timestamp": 1700000000000,
        }
    )
    assert row is not None
    assert row["role"] == "operator"
    assert row["turnOrigin"] == "by_itself"
    assert row["isMeta"] is True
    assert row["wakeupSource"] == "scheduled"

    normal = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_11",
            "role": "user",
            "content": "Hello",
            "timestamp": 1700000000001,
        }
    )
    assert normal is not None
    assert "turnOrigin" not in normal
    assert "isMeta" not in normal
    assert "wakeupSource" not in normal
