"""Phase 6a: egregore_adapter composition wiring (decision B).

Verifies the LensAgent composition root + lazy sub-objects WITHOUT a live egregore
agent (a SimpleNamespace stub stands in for `_agent`). The egregore-coupled bodies
(turns/scaffolds/agent_factory) are TODO(6a) and not exercised here.
"""
from types import SimpleNamespace
import sys

from lens.runtime.egregore_adapter.agent import LensAgent


def _runtime(**over):
    rt = {
        "provider": "openai",
        "scaffolds": [],
        "instructions": "you are a helper",
        "auxiliaries": {},
        "restored_session_id": None,
        "provider_request_count": 0,
        "outbound_ai_request_count": 0,
    }
    rt.update(over)
    return rt


def _stub_agent():
    cfg = SimpleNamespace(
        provider="openai", max_tool_executions=10, max_tool_hops=4, tool_retention="all",
        token_budget=None, reasoning=False, reasoning_effort="auto", api_call_delay=0.0,
        tool_wait_escalation=False,
    )
    return SimpleNamespace(agent_id="a1", config=cfg)


def test_composition_wiring():
    lens = LensAgent(_stub_agent(), _runtime())
    # sub-objects are lazy and compose on the root (composition, not mixins)
    assert lens.settings._lens is lens
    assert lens.turns._lens is lens
    assert lens.scaffolds._lens is lens
    # repeated access returns the same instance (cached)
    assert lens.settings is lens.settings
    # cheap passthrough state
    assert lens.provider == "openai"
    assert lens.agent_id == "a1"
    assert lens.scaffold_types == []


def test_settings_get():
    lens = LensAgent(_stub_agent(), _runtime())
    settings = lens.settings.get()
    assert settings["provider"] == "openai"
    assert settings["instructions"] == "you are a helper"
    assert settings["max_tool_hops"] == 4
    assert settings["auxiliaries"] == {}
    assert "overseer_concurrency" not in settings  # do-not-port


def test_scaffolds_get_empty():
    lens = LensAgent(_stub_agent(), _runtime())
    assert lens.scaffolds.get("shell") is None


def test_model_catalog_importable():
    from lens.runtime.egregore_adapter import model_catalog

    assert callable(model_catalog.build_catalog)


def test_build_agent_does_not_load_plan_comment_reply(monkeypatch):
    captured: dict = {}

    class AgentStub:
        def __init__(self, **kwargs):
            captured.update(kwargs)
            self.agent_id = "a1"
            self.config = _stub_agent().config

    appspace_stub = SimpleNamespace(init=lambda *_a, **_kw: SimpleNamespace())
    monkeypatch.setitem(
        sys.modules,
        "egregore",
        SimpleNamespace(Agent=AgentStub, appspace=appspace_stub),
    )

    from lens.runtime.egregore_adapter.agent_factory import build_agent

    build_agent("openai")

    tool_names = {tool.__name__ for tool in captured.get("tools", [])}
    assert "project_status_digest" in tool_names
    assert "plan_comment_reply" not in tool_names


def test_settings_update_applies_to_config():
    from types import SimpleNamespace

    sets: dict = {}
    cfg = SimpleNamespace(
        provider="openai", max_tool_executions=10, max_tool_hops=4, tool_retention="all",
        token_budget=None, reasoning=False, reasoning_effort="auto", api_call_delay=0.0,
        tool_wait_escalation=False, set=lambda k, v: sets.__setitem__(k, v),
    )
    lens = LensAgent(SimpleNamespace(agent_id="a1", config=cfg), _runtime())
    lens.settings.update({"max_tool_executions": 99, "auxiliaries": {"pager": "pager"}, "ignored": 1})
    assert sets["max_tool_executions"] == 99       # config field → agent.config.set
    assert lens.runtime["auxiliaries"] == {"pager": "pager"}  # runtime-dict field
    assert "ignored" not in sets                   # non-SETTINGS_FIELDS key skipped
