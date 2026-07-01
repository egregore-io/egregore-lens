"""Phase 6a: bus_relay.project_fact — consume egregore bus facts → AG-UI events.

Pure projection (no live bus): a fake EphemeralEvent + a fake state reader. Asserts
lens CONSUMES the authoritative state (does not re-derive) and reshapes to AG-UI.
"""
from types import SimpleNamespace
from typing import Any

from lens.runtime.egregore_adapter.bus_relay import project_fact


def _collector():
    out: list[Any] = []
    return out, out.append


def test_scaffold_state_changed_is_not_relayed_to_agui():
    """scaffold.state.changed rides the bus endpoint now, NOT the AG-UI adapter."""
    emitted = []

    class Fact:
        kind = "scaffold.state.changed"
        payload = {"session_id": "s1", "scaffold_key": "shell"}

    def get_state(_sid, _key):  # must never be consulted
        raise AssertionError("bus_relay must not fetch scaffold state anymore")

    project_fact(Fact(), get_state, emitted.append)
    assert emitted == []


def test_task_fact_emits_custom_event():
    out, emit = _collector()
    event = SimpleNamespace(kind="tool.task.started", payload={"task_id": "t1", "tool": "shell"})
    project_fact(event, lambda sid, key: None, emit)
    assert len(out) == 1
    assert type(out[0]).__name__ == "CustomEvent"
    assert out[0].name == "tool.task.started"
    assert out[0].value == {"task_id": "t1", "tool": "shell"}


def test_agent_lane_fact_emits_custom_event_with_envelope_metadata():
    out, emit = _collector()
    event = SimpleNamespace(
        kind="session.agent.lane.upserted",
        source="runtime:session",
        meta={"boundary": "agent_lane_upserted", "session_id": "s1"},
        payload={
            "session_id": "s1",
            "agent_id": "a1",
            "task_id": "s1:a1",
            "role": "main",
            "status": "ready",
            "is_main": True,
        },
    )
    project_fact(event, lambda sid, key: None, emit)
    assert len(out) == 1
    assert type(out[0]).__name__ == "CustomEvent"
    assert out[0].name == "session.agent.lane.upserted"
    assert out[0].value == {
        "session_id": "s1",
        "agent_id": "a1",
        "task_id": "s1:a1",
        "role": "main",
        "status": "ready",
        "is_main": True,
        "source": "runtime:session",
        "meta": {"boundary": "agent_lane_upserted", "session_id": "s1"},
    }


def test_internal_kind_ignored():
    out, emit = _collector()
    project_fact(SimpleNamespace(kind="agent.internal.thing", payload={}), lambda sid, key: None, emit)
    assert out == []
