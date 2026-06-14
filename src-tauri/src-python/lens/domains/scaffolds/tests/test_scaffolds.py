"""Phase 3: scaffolds domain — standalone registry listing (no agent)."""
import asyncio

import pytest

from lens.domains.scaffolds.service import ScaffoldsService
from lens.runtime.command import _REGISTRY
from lens.schemas import InvokeScaffoldArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_registers_namespace():
    ScaffoldsService()
    assert {"scaffolds.list", "scaffolds.providers", "scaffolds.invoke_scaffold"} <= set(_REGISTRY)


def test_list_returns_builtin_scaffolds(monkeypatch):
    monkeypatch.setattr("lens.domains.scaffolds.registry.install_frontend_log_handler", lambda *a, **k: None)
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
        async def invoke(self, scaffold_type, operation, params):
            captured.update(scaffold_type=scaffold_type, operation=operation, params=params)
            return {"done": True}

    class _FakeAgent:
        scaffolds = _FakeScaffolds()

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: _FakeAgent()
    )
    svc = ScaffoldsService()
    res = _run(svc.invoke_scaffold(
        InvokeScaffoldArgs(operation="append", scaffold_key="notes", params={"text": "hi"}, session_id="s1"),
        object(),
    ))
    assert res.ok is True
    assert res.result == {"done": True}
    assert res.scaffold_key == "notes"
    assert res.snapshot is None  # consume — no re-derivation
    assert captured == {"scaffold_type": "notes", "operation": "append", "params": {"text": "hi"}}
