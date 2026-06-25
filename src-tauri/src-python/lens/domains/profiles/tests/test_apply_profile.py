"""apply_profile — dynamic, in-place profile application (no rebuild/eviction).

A live agent gets the profile's provider/instructions/settings pushed into its
config via settings.update; scaffolds are NOT touched (registered at build time).
The agent is faked so no egregore/provider is needed.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.schemas import ApplyProfileArgs, DeleteProfileArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


BUNDLE = {
    "provider": "anthropic:claude-opus-4-8",
    "instructions": "be terse",
    "scaffolds": ["notes"],
    "agent_settings": {"max_tool_hops": 5},
}


class _FakeStore:
    def __init__(self) -> None:
        self._state: dict = {}

    def read_profile(self, pid):
        return dict(BUNDLE) if pid == "p1" else None

    def read_scaffold_profile(self, *a, **k):
        return None

    def profile_ids(self) -> list[str]:
        return ["p1"]

    def read_state(self) -> dict:
        return dict(self._state)

    def write_state(self, state: dict) -> None:
        self._state = dict(state)


class _FakeSettings:
    def __init__(self):
        self.updated = None

    def update(self, u):
        self.updated = dict(u)
        return u


class _FakeAgent:
    agent_id = "agent-xyz"

    def __init__(self):
        self.settings = _FakeSettings()


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.profiles.manager.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.profiles.manager.normalise_profile_bundle", lambda pid, data, reader: data)


def test_apply_profile_missing_id_raises():
    svc = ProfileManager(store=_FakeStore())
    with pytest.raises(RuntimeError):
        _run(svc.apply_profile(ApplyProfileArgs(profile_id=""), object()))


def test_apply_profile_current_ref_not_implemented():
    svc = ProfileManager(store=_FakeStore())
    with pytest.raises(NotImplementedError):
        _run(svc.apply_profile(ApplyProfileArgs(profile_id="current:abc"), object()))


def test_apply_profile_unknown_raises():
    svc = ProfileManager(store=_FakeStore())
    with pytest.raises(RuntimeError):
        _run(svc.apply_profile(ApplyProfileArgs(profile_id="nope"), object()))


def test_apply_profile_no_live_session_sets_default(monkeypatch):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: None)
    svc = ProfileManager(store=_FakeStore())
    res = _run(svc.apply_profile(ApplyProfileArgs(profile_id="p1"), object()))
    assert svc._store._state.get("active_profile_id") == "p1"
    assert res.profile_id == "p1"
    assert res.provider == "anthropic:claude-opus-4-8"
    assert res.agent_id == ""        # no live agent
    assert res.snapshot == {}        # state via bus_relay, not a snapshot
    assert res.scaffolds == ["notes"]


def test_apply_profile_live_agent_updates_in_place(monkeypatch):
    agent = _FakeAgent()
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.agent_for", lambda sid: agent)
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda sid: None)
    svc = ProfileManager(store=_FakeStore())

    res = _run(svc.apply_profile(ApplyProfileArgs(profile_id="p1", session_id="s1"), object()))

    # The running agent got the dynamic fields pushed in — provider/model switch live.
    assert agent.settings.updated["provider"] == "anthropic:claude-opus-4-8"
    assert agent.settings.updated["instructions"] == "be terse"
    assert agent.settings.updated["max_tool_hops"] == 5
    assert res.agent_id == "agent-xyz"
    assert svc._store._state.get("active_profile_id") == "p1"


# --- delete_profile --------------------------------------------------------

class _DelStore:
    def __init__(self, profiles):
        self._p = dict(profiles)
        self.deleted = []
        self._state: dict = {}

    def read_profile_metadata(self, pid):
        return dict(self._p[pid]) if pid in self._p else None

    def read_profile(self, pid):
        return dict(self._p[pid]) if pid in self._p else None

    def profile_ids(self) -> list[str]:
        return list(self._p)

    def delete_profile_dir(self, pid):
        if pid in self._p:
            del self._p[pid]
            self.deleted.append(pid)
            return True
        return False

    def read_state(self) -> dict:
        return dict(self._state)

    def write_state(self, state: dict) -> None:
        self._state = dict(state)


def test_delete_profile_missing_returns_false():
    svc = ProfileManager(store=_DelStore({}))
    assert _run(svc.delete_profile(DeleteProfileArgs(profile_id="ghost"), object())) is False


def test_delete_profile_default_id_raises():
    svc = ProfileManager(store=_DelStore({"default": {"builtin": True}}))
    with pytest.raises(RuntimeError):
        _run(svc.delete_profile(DeleteProfileArgs(profile_id="default"), object()))


def test_delete_profile_builtin_flag_raises():
    svc = ProfileManager(store=_DelStore({"locked": {"builtin": True}}))
    with pytest.raises(RuntimeError):
        _run(svc.delete_profile(DeleteProfileArgs(profile_id="locked"), object()))


def test_delete_profile_removes_and_resets_active():
    store = _DelStore({"mine": {"builtin": False}})
    svc = ProfileManager(store=store)
    # Set the durable active pointer so delete_profile sees it.
    store._state["active_profile_id"] = "mine"
    ok = _run(svc.delete_profile(DeleteProfileArgs(profile_id="mine"), object()))
    assert ok is True
    assert store.deleted == ["mine"]
    # After deletion the store is empty so most-recent is None → active set to "".
    assert store._state.get("active_profile_id") == ""
