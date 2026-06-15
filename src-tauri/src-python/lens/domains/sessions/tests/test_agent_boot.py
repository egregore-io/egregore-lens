"""agent_boot dispatch (reuse / resume / build) + init_agent.

ensure_session_agent must resume an EXISTING session from its own saved config,
build a NEW/draft session from the active profile, and reuse a live agent. The
real build/resume need egregore, so they're stubbed.
"""
import asyncio

import pytest

from lens.domains.sessions import agent_boot
from lens.domains.sessions.service import SessionsService
from lens.schemas import InitArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


# --- ensure_session_agent dispatch -----------------------------------------

def test_ensure_reuses_live_agent(monkeypatch):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: "LIVE")
    assert agent_boot.ensure_session_agent("s1", {}) == "LIVE"


def test_ensure_resumes_existing_session(monkeypatch, tmp_path):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", tmp_path)
    sdir = tmp_path / "s1"
    sdir.mkdir()
    (sdir / "meta.json").write_text("{}")
    monkeypatch.setattr(agent_boot, "resume_session_agent", lambda sid: f"RESUMED:{sid}")
    monkeypatch.setattr(agent_boot, "build_session_agent", lambda sid, store: "BUILT")
    assert agent_boot.ensure_session_agent("s1", {}) == "RESUMED:s1"


def test_ensure_builds_new_session(monkeypatch, tmp_path):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", tmp_path)  # no meta dir → new
    monkeypatch.setattr(agent_boot, "resume_session_agent", lambda sid: "RESUMED")
    monkeypatch.setattr(agent_boot, "build_session_agent", lambda sid, store: "BUILT")
    assert agent_boot.ensure_session_agent("new1", {}) == "BUILT"


# --- init_agent ------------------------------------------------------------

class _FakeAgent:
    agent_id = "agent-1"
    provider = "anthropic:claude-opus-4-8"
    scaffold_types = ["notes"]


# --- _apply_agent_settings (build path applies a profile's agent_settings) --

class _CapSettings:
    def __init__(self):
        self.applied = {}

    def update(self, u):
        self.applied.update(u)


class _CapAgent:
    def __init__(self):
        self.settings = _CapSettings()


def test_apply_agent_settings_pushes_tunables():
    agent = _CapAgent()
    agent_boot._apply_agent_settings(agent, {"agent_settings": {"max_tool_hops": 0, "max_tool_executions": 4}})
    assert agent.settings.applied == {"max_tool_hops": 0, "max_tool_executions": 4}


def test_apply_agent_settings_noop_when_absent_or_empty():
    agent = _CapAgent()
    agent_boot._apply_agent_settings(agent, {})
    agent_boot._apply_agent_settings(agent, {"agent_settings": {}})
    agent_boot._apply_agent_settings(agent, {"agent_settings": None})
    assert agent.settings.applied == {}


def test_init_agent_returns_init_result(monkeypatch):
    monkeypatch.setattr("lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.sessions.agent_boot.ensure_session_agent", lambda sid, store: _FakeAgent())
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)
    svc = SessionsService()
    res = _run(svc.init_agent(InitArgs(provider="anthropic:claude-opus-4-8", session_id="s1"), object()))
    assert res.agent_id == "agent-1"
    assert res.provider == "anthropic:claude-opus-4-8"
    assert res.scaffolds == ["notes"]
    assert res.session_id == "s1"
    assert res.running is False
