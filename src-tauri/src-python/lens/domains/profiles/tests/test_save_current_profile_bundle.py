"""save_current_profile_bundle — persist the working draft (not a saved preset).

Applies to the live agent (faked absent here) + writes the virtual current draft.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.schemas import SaveProfileBundleArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


class _Store:
    def __init__(self):
        self.current = None

    def read_profile(self, pid):
        return None

    def read_scaffold_profile(self, pid):
        return None

    def profile_ids(self):
        return []

    def write_current_profile(self, data):
        self.current = dict(data)


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.profiles.manager.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)


def test_save_current_writes_virtual_draft():
    store = _Store()
    svc = ProfileManager(store=store)
    svc.store.pop("current_session_id", None)
    res = _run(svc.save_current_profile_bundle(
        SaveProfileBundleArgs(name="Draft", provider="anthropic:haiku"), object()
    ))
    assert store.current is not None              # wrote the virtual current draft
    assert store.current["provider"] == "anthropic:haiku"
    assert res.bundle.provider == "anthropic:haiku"
    assert res.is_saved_match is False            # no saved profiles → current: identity


def test_save_current_applies_to_live_agent(monkeypatch):
    captured = {}

    class _Settings:
        def update(self, u):
            captured.update(u)

    class _Agent:
        settings = _Settings()

    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: _Agent())
    store = _Store()
    svc = ProfileManager(store=store)
    svc.store["current_session_id"] = "s1"
    _run(svc.save_current_profile_bundle(
        SaveProfileBundleArgs(name="D", provider="anthropic:opus", instructions="be terse",
                              agent_settings={"max_tool_hops": 2}), object()
    ))
    assert captured["provider"] == "anthropic:opus"   # pushed to the live agent
    assert captured["instructions"] == "be terse"
    assert captured["max_tool_hops"] == 2
