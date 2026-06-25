"""get_active_profile — effective profile = active saved profile + live divergence.

Real normalise + current_profile_identity run; the live agent is faked.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


P1 = {"name": "P1", "provider": "anthropic:opus", "scaffolds": [], "created_at": 1, "updated_at": 1}


class _ActiveStore:
    def __init__(self, profiles):
        self._p = profiles
        self._state: dict = {}

    def read_profile(self, pid):
        return dict(self._p[pid]) if pid in self._p else None

    def read_scaffold_profile(self, pid):
        return None

    def profile_ids(self):
        return list(self._p)

    def read_state(self) -> dict:
        return dict(self._state)

    def write_state(self, state: dict) -> None:
        self._state = dict(state)


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None)


def test_get_active_profile_cold_matches_saved(monkeypatch):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)
    store = _ActiveStore({"p1": dict(P1)})
    store._state["active_profile_id"] = "p1"
    svc = ProfileManager(store=store)
    svc.store.pop("current_session_id", None)
    res = _run(svc.get_active_profile(object()))
    assert res.source_profile_id == "p1"
    assert res.is_saved_match is True
    assert res.matched_profile_id == "p1"
    assert res.bundle.provider == "anthropic:opus"


def test_get_active_profile_live_overlay_diverges(monkeypatch):
    class _Settings:
        def get(self):
            return {"provider": "anthropic:haiku", "instructions": "be terse", "max_tool_hops": 3}

    class _Agent:
        settings = _Settings()
        scaffold_types = ["notes"]

    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: _Agent())
    store = _ActiveStore({"p1": dict(P1)})
    store._state["active_profile_id"] = "p1"
    svc = ProfileManager(store=store)
    svc.store["current_session_id"] = "s1"
    res = _run(svc.get_active_profile(object()))
    assert res.bundle.provider == "anthropic:haiku"   # live overlay won
    assert res.is_saved_match is False                # diverged from saved p1
