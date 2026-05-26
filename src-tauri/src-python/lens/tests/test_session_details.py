from lens.bridge_parts import sessions


def test_session_details_meta_uses_same_current_cycle_as_session_header(monkeypatch):
    monkeypatch.setattr(
        sessions,
        "_pact_current_cycle_for_session",
        lambda session_id: 67 if session_id == "session-a" else None,
    )

    meta = sessions._normalise_session_details_meta(
        {
            "current_cycle": 12,
            "current_cycle_number": 12,
            "cycle": 12,
            "pact_cycle": {"current": 12, "head_count": 12},
        },
        "session-a",
    )

    assert meta["current_cycle"] == 67
    assert meta["current_cycle_number"] == 67
    assert meta["cycle"] == 67
    assert meta["pact_cycle"]["current"] == 67
    assert meta["pact_cycle"]["head_count"] == 12
