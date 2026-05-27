from lens.agent_wrapper import (
    _event_interrupted,
    _event_updates_visible_state,
    _tool_payload_from_event,
)


def _tool_event(event_name: str, **attrs):
    event_type = type(
        event_name,
        (),
        {
            "__module__": "egregore.core.agent.events.tool",
            "__init__": lambda self: self.__dict__.update(attrs),
        },
    )
    return event_type()


def _scaffold_event(event_name: str, **attrs):
    event_type = type(
        event_name,
        (),
        {
            "__module__": "egregore.core.agent.events.scaffold",
            "__init__": lambda self: self.__dict__.update(attrs),
        },
    )
    return event_type()


def test_task_lifecycle_events_do_not_emit_duplicate_tool_rows():
    for event_name in ("TaskStarted", "TaskCompleted", "TaskFailed"):
        event = _tool_event(event_name, tool_name="file_manager_read", task_id="task-1")

        assert _tool_payload_from_event(event) is None
        assert _event_updates_visible_state(event) is False


def test_concrete_tool_lifecycle_events_still_emit_rows():
    start = _tool_event(
        "Start",
        tool_name="file_manager_read",
        params={"path": "pyproject.toml"},
        metadata={"tool_call_id": "call-1"},
    )
    done = _tool_event(
        "Done",
        tool_name="file_manager_read",
        params={"path": "pyproject.toml"},
        result={"ok": True},
        metadata={"tool_call_id": "call-1"},
    )

    assert _tool_payload_from_event(start)["phase"] == "start"
    assert _tool_payload_from_event(done)["phase"] == "end"
    assert _event_updates_visible_state(done) is True


def test_scaffold_operation_events_emit_tool_rows():
    started = _scaffold_event(
        "OpStarted",
        scaffold_type="shell",
        scaffold_id="shell",
        operation="execute",
        params={"command": "pwd"},
        metadata={"tool_call_id": "call-shell-1"},
    )
    failed = _scaffold_event(
        "OpFailed",
        scaffold_type="shell",
        scaffold_id="shell",
        operation="execute",
        error=ValueError("bad shell args"),
        metadata={"tool_call_id": "call-shell-1"},
    )

    assert _tool_payload_from_event(started)["phase"] == "start"
    error_payload = _tool_payload_from_event(failed)
    assert error_payload["phase"] == "error"
    assert error_payload["name"] == "execute"
    assert error_payload["ok"] is False
    assert "bad shell args" in error_payload["error"]
    assert _event_updates_visible_state(started) is True
    assert _event_updates_visible_state(failed) is True


def test_typed_task_and_scaffold_failures_emit_tool_errors():
    tool_failed = _tool_event(
        "ToolTaskFailedEvent",
        tool_name="file_manager_read",
        task_id="task-1",
        error="read failed",
    )
    scaffold_failed = _tool_event(
        "ScaffoldOpFailedEvent",
        scaffold_type="file_manager",
        operation_name="read",
        error="missing path",
    )

    assert _tool_payload_from_event(tool_failed)["phase"] == "error"
    scaffold_payload = _tool_payload_from_event(scaffold_failed)
    assert scaffold_payload["phase"] == "error"
    assert scaffold_payload["name"] == "read"
    assert "missing path" in scaffold_payload["error"]


def test_agent_done_interrupted_is_detected_without_visible_state():
    event_type = type(
        "Done",
        (),
        {
            "__module__": "egregore.core.agent.events.agent",
            "__init__": lambda self: setattr(self, "interrupted", True),
        },
    )
    event = event_type()

    assert _event_interrupted(event) is True
    assert _event_updates_visible_state(event) is False
