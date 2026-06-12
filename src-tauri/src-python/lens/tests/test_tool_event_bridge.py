from lens.agent_wrapper_parts.helpers import (
    _event_interrupted,
    _event_updates_visible_state,
    _tool_payload_from_event,
)


def _fact(module_tail: str, event_name: str, **attrs):
    """A typed fact stand-in: the class IS the fact (flat identity fields)."""
    event_type = type(
        event_name,
        (),
        {
            "__module__": f"egregore.core.agent.events.{module_tail}",
            "__init__": lambda self: self.__dict__.update(attrs),
        },
    )
    return event_type()


def test_task_lifecycle_facts_do_not_emit_chip_rows():
    for event_name in ("TaskStarted", "TaskCompleted", "TaskOutput", "TaskDeferred", "CallRetried"):
        fact = _fact("tool", event_name, tool_name="file_manager_read", task_id="task-1")
        assert _tool_payload_from_event(fact) is None


def test_call_attempt_facts_emit_chip_phases():
    started = _fact(
        "tool",
        "CallStarted",
        tool_name="file_manager_read",
        parameters={"path": "pyproject.toml"},
        tool_call_id="call-1",
        task_id="task-1",
    )
    completed = _fact(
        "tool",
        "CallCompleted",
        tool_name="file_manager_read",
        parameters={"path": "pyproject.toml"},
        tool_call_id="call-1",
        task_id="task-1",
        success=True,
        result_id="result-9",
    )

    start_payload = _tool_payload_from_event(started)
    end_payload = _tool_payload_from_event(completed)
    assert start_payload["phase"] == "start"
    assert start_payload["tool_call_id"] == "call-1"
    assert start_payload["params"] == {"path": "pyproject.toml"}
    assert end_payload["phase"] == "end"
    assert end_payload["ok"] is True
    # Facts carry references, not results — the chip body hydrates from pact.
    assert end_payload["result_id"] == "result-9"
    assert _event_updates_visible_state(started) is True
    assert _event_updates_visible_state(completed) is True


def test_call_failure_facts_emit_tool_errors():
    failed = _fact(
        "tool",
        "CallFailed",
        tool_name="shell_execute",
        tool_call_id="call-2",
        task_id="task-2",
        error_message="command not found",
    )
    task_failed = _fact(
        "tool",
        "TaskFailed",
        tool_name="shell_execute",
        tool_call_id="call-2",
        task_id="task-2",
        error_message="terminally failed",
    )

    payload = _tool_payload_from_event(failed)
    assert payload["phase"] == "error"
    assert payload["ok"] is False
    assert "command not found" in payload["error"]
    assert _tool_payload_from_event(task_failed)["phase"] == "error"
    assert _event_updates_visible_state(failed) is True


def test_scaffold_op_complete_maps_success_and_failure():
    ok = _fact(
        "scaffold",
        "OpComplete",
        scaffold_type="shell",
        scaffold_id="shell-1",
        operation="execute",
        success=True,
        result_id="result-1",
        tool_call_id="call-shell-1",
        task_id="task-3",
    )
    bad = _fact(
        "scaffold",
        "OpComplete",
        scaffold_type="shell",
        scaffold_id="shell-1",
        operation="execute",
        success=False,
        error_message="bad shell args",
        tool_call_id="call-shell-1",
        task_id="task-3",
    )

    ok_payload = _tool_payload_from_event(ok)
    assert ok_payload["phase"] == "end"
    assert ok_payload["name"] == "execute"
    assert ok_payload["result_id"] == "result-1"
    bad_payload = _tool_payload_from_event(bad)
    assert bad_payload["phase"] == "error"
    assert "bad shell args" in bad_payload["error"]
    assert _event_updates_visible_state(ok) is True


def test_stream_tool_detected_emits_early_start():
    detected = _fact(
        "stream",
        "ToolDetected",
        tool_name="file_manager_read",
        call_id="call-4",
    )
    payload = _tool_payload_from_event(detected)
    assert payload["phase"] == "start"
    assert payload["tool_call_id"] == "call-4"
    assert _event_updates_visible_state(detected) is True


class _Node:
    def __init__(self, node_id, content):
        self.id = node_id
        self.content = content


class _Context:
    def __init__(self):
        self.nodes = []

    def select(self, selector):
        if selector == "*":
            return list(self.nodes)
        wanted = str(selector).lstrip("#")
        return [n for n in self.nodes if n.id == wanted]


class _Agent:
    def __init__(self):
        self.context = _Context()


def test_result_committed_backfills_a_reference_only_end():
    # Mid-hop: CallCompleted fires before the result integrates into the
    # tree, so the dereference misses and the end ships reference-only.
    agent = _Agent()
    completed = _fact(
        "tool",
        "CallCompleted",
        tool_name="shell_execute",
        parameters={"command": "ls"},
        tool_call_id="call-7",
        task_id="task-7",
        success=True,
        result_id="res-9",
    )
    end_payload = _tool_payload_from_event(completed, agent=agent)
    assert end_payload["phase"] == "end"
    assert "result" not in end_payload

    # Hop commit lands the node under its CANONICAL tree-prefixed id, then
    # tool.result.committed fires — the supplemental end carries the render.
    agent.context.nodes.append(_Node("tree1:res-9", "file_a\nfile_b"))
    committed = _fact(
        "tool",
        "ResultCommitted",
        tool_name="shell_execute",
        tool_call_id="call-7",
        task_id="task-7",
        success=True,
        result_id="tree1:res-9",
    )
    supplemental = _tool_payload_from_event(committed, agent=agent)
    assert supplemental["phase"] == "end"
    assert supplemental["ok"] is True
    assert supplemental["tool_call_id"] == "call-7"
    assert supplemental["result"] == "file_a\nfile_b"
    assert supplemental["params"] == {"command": "ls"}

    # The parked miss popped — a replayed fact does not double-emit.
    assert _tool_payload_from_event(committed, agent=agent) is None


def test_result_committed_is_silent_when_the_end_carried_its_result():
    agent = _Agent()
    agent.context.nodes.append(_Node("tree1:res-1", "ok"))
    completed = _fact(
        "tool",
        "CallCompleted",
        tool_name="shell_execute",
        parameters={},
        tool_call_id="call-8",
        success=True,
        result_id="res-1",
    )
    end_payload = _tool_payload_from_event(completed, agent=agent)
    assert end_payload["result"] == "ok"

    committed = _fact(
        "tool",
        "ResultCommitted",
        tool_name="shell_execute",
        tool_call_id="call-8",
        success=True,
        result_id="tree1:res-1",
    )
    assert _tool_payload_from_event(committed, agent=agent) is None


def test_scaffold_op_miss_is_backfilled_via_result_committed():
    agent = _Agent()
    op = _fact(
        "scaffold",
        "OpComplete",
        scaffold_type="shell",
        scaffold_id="s1",
        operation="execute",
        success=True,
        result_id="res-5",
        tool_call_id="call-9",
    )
    payload = _tool_payload_from_event(op, agent=agent)
    assert payload["phase"] == "end"
    assert "result" not in payload

    agent.context.nodes.append(_Node("tree1:res-5", "shell out"))
    committed = _fact(
        "tool",
        "ResultCommitted",
        tool_name="shell_execute",
        tool_call_id="call-9",
        success=True,
        result_id="tree1:res-5",
    )
    supplemental = _tool_payload_from_event(committed, agent=agent)
    assert supplemental["result"] == "shell out"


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
