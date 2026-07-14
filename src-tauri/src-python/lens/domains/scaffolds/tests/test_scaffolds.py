"""Phase 3: scaffolds domain — standalone registry listing (no agent)."""
import asyncio

import pytest

from lens.domains.scaffolds.service import ScaffoldsService
from lens.runtime.command import _REGISTRY
from lens.schemas import InvokeScaffoldArgs, UpdateAgentSettingsArgs, UpdateInstructionsArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_registers_namespace():
    ScaffoldsService()
    assert {"scaffolds.list", "scaffolds.providers", "scaffolds.invoke_scaffold"} <= set(_REGISTRY)


def test_list_returns_builtin_scaffolds(monkeypatch):
    svc = ScaffoldsService()
    res = asyncio.new_event_loop().run_until_complete(svc.list(object()))
    assert len(res.scaffolds) >= 1  # the egregore builtins are registered standalone


# --- invoke_scaffold -------------------------------------------------------

def test_invoke_scaffold_no_session_raises():
    svc = ScaffoldsService()
    svc.store.pop("current_session_id", None)  # shared global store — clear any leak
    with pytest.raises(RuntimeError):
        _run(svc.invoke_scaffold(InvokeScaffoldArgs(operation="op", scaffold_type="notes"), object()))


def test_invoke_scaffold_no_live_agent_raises(monkeypatch):
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None
    )
    svc = ScaffoldsService()
    with pytest.raises(RuntimeError):
        _run(svc.invoke_scaffold(
            InvokeScaffoldArgs(operation="op", scaffold_type="notes", session_id="s1"), object()
        ))


def test_invoke_scaffold_delegates_to_live_agent(monkeypatch):
    captured = {}

    class _FakeScaffolds:
        async def invoke(self, scaffold_type, operation, params, *, action_id=None):
            captured.update(
                scaffold_type=scaffold_type,
                operation=operation,
                params=params,
                action_id=action_id,
            )
            return {"done": True}

    class _FakeAgent:
        scaffolds = _FakeScaffolds()

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: _FakeAgent()
    )
    svc = ScaffoldsService()
    res = _run(svc.invoke_scaffold(
        InvokeScaffoldArgs(
            operation="append",
            scaffold_key="notes",
            params={"text": "hi"},
            session_id="s1",
            action_id="action-1",
        ),
        object(),
    ))
    assert res.ok is True
    assert res.result == {"done": True}
    assert res.scaffold_key == "notes"
    assert res.snapshot is None  # consume — no re-derivation
    assert captured == {
        "scaffold_type": "notes",
        "operation": "append",
        "params": {"text": "hi"},
        "action_id": "action-1",
    }


# --- live-settings writes (update_instructions / update_agent_settings) -----

class _FakeSettings:
    def __init__(self, view=None):
        self._view = view or {}
        self.updated = None

    def update(self, u):
        self.updated = dict(u)
        return dict(self._view, **u)  # mimic settings.get() merged view


class _FakeAgent:
    def __init__(self, view=None):
        self.settings = _FakeSettings(view)


def test_update_instructions_no_agent_raises(monkeypatch):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)
    svc = ScaffoldsService()
    svc.store["current_session_id"] = "s1"
    with pytest.raises(RuntimeError):
        _run(svc.update_instructions(UpdateInstructionsArgs(content="hi"), object()))


def test_update_instructions_applies_to_live_agent(monkeypatch):
    agent = _FakeAgent()
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: agent)
    svc = ScaffoldsService()
    svc.store["current_session_id"] = "s1"
    res = _run(svc.update_instructions(UpdateInstructionsArgs(content="be terse"), object()))
    assert agent.settings.updated == {"instructions": "be terse"}
    assert res.content == "be terse"


def test_update_agent_settings_applies_and_filters(monkeypatch):
    agent = _FakeAgent(view={"max_tool_hops": 7, "provider": "x"})
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: agent)
    svc = ScaffoldsService()
    svc.store["current_session_id"] = "s1"
    res = _run(svc.update_agent_settings(UpdateAgentSettingsArgs(updates={"max_tool_hops": 7}), object()))
    assert agent.settings.updated == {"max_tool_hops": 7}
    assert res.settings["max_tool_hops"] == 7          # panel field reflected
    assert "provider" not in res.settings              # filtered to mutable_fields
    assert "max_tool_hops" in res.mutable_fields
