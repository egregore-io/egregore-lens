"""T-895 Python projection tests for API/transport error signals in observe.py."""

from __future__ import annotations

from lens_nexus_plugin.projections.observe import _event_is_api_error_message, _normalize


def test_event_is_api_error_message_detects_structured_flags():
    assert _event_is_api_error_message({"isApiErrorMessage": True}) is True
    assert _event_is_api_error_message({"is_api_error_message": True}) is True
    assert _event_is_api_error_message({"isAbortedMidStream": True}) is True
    assert _event_is_api_error_message({"isApiErrorMessage": False}) is False
    assert _event_is_api_error_message({"type": "TEXT_MESSAGE_CONTENT", "delta": "hi"}) is False
    assert _event_is_api_error_message(None) is False


def test_normalize_preserves_is_api_error_message_flag_on_agent_row():
    row = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_1",
            "role": "assistant",
            "content": "API Error: Connection lost mid-response",
            "isApiErrorMessage": True,
            "timestamp": 1700000000000,
        }
    )
    assert row is not None
    assert row["role"] == "agent"
    assert row["isApiErrorMessage"] is True
    assert "Connection lost" in row["text"]

    normal = _normalize(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "streamEventId": "evt_2",
            "role": "assistant",
            "content": "API Error: example shown in docs",
            "timestamp": 1700000000001,
        }
    )
    assert normal is not None
    assert "isApiErrorMessage" not in normal
