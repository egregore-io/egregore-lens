"""The open control requests of the live agents, for a window that missed their facts."""
import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from lens.domains.sessions.service import SessionsService
from lens.runtime.egregore_adapter import control, runtime_registry


@pytest.fixture(autouse=True)
def _clean():
    runtime_registry.reset()
    yield
    runtime_registry.reset()


def _agent(*requests):
    from egregore.core.context_scaffolds.builtins.system_control.models import ControlRequest

    state = SimpleNamespace(active_requests={
        request_id: ControlRequest(
            purpose="task_wait", request_id=request_id, target_id="task", allowed_actions=["wait"],
            instructions="Still running", example={}, audience="both", metadata={"command": "npm test"}, **more,
        )
        for request_id, more in requests
    })
    scaffolds = [SimpleNamespace(type="shell"), SimpleNamespace(type="system_control", state=state)]
    return SimpleNamespace(_agent=SimpleNamespace(scaffolds=scaffolds))


def test_reports_what_waits_in_every_live_session_as_its_fact_said_it():
    expired = {"expires_at": datetime.utcnow() - timedelta(seconds=1)}
    runtime_registry.bind_agent("s1", _agent(("r1", {}), ("gone", expired)))
    runtime_registry.bind_agent(None, _agent(("draft", {})))
    runtime_registry.bind_agent("s2", SimpleNamespace(_agent=SimpleNamespace()))

    found = control.open_controls(runtime_registry.live_agents())

    assert [(item["request_id"], item["session_id"]) for item in found] == [("r1", "s1"), ("draft", None)]
    assert found[0]["allowed_actions"] == ["wait"]
    assert found[0]["metadata"] == {"command": "npm test"}
    assert found[0]["audience"] == "both"


def test_the_command_answers_with_nothing_when_no_agent_lives():
    service = SessionsService.__new__(SessionsService)
    assert asyncio.run(service.open_controls()).model_dump() == {"requests": []}
