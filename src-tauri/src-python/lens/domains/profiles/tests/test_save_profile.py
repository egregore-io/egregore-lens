"""save_profile — capture the session's *effective* profile as a saved preset.

The effective bundle = the active saved profile (store["active_profile_id"], default
DEFAULT_PROFILE_ID) read + normalised, then overlaid with the live agent's divergent
config via _overlay_live_config (exactly what get_active_profile returns). profile_id
present → overwrite (preserve created_at + builtin); empty → mint a uuid. current:
refs are refused (Phase 6 seam).

normalise_profile_bundle + _overlay_live_config are stubbed so the test is about the
command's capture/overwrite contract, not normalize/overlay internals.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.schemas import SaveProfileArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


class _SaveStore:
    def __init__(self, profiles=None):
        self.written = {}
        self._existing = dict(profiles or {})
        self._state = {}

    def read_profile(self, pid):
        return dict(self._existing[pid]) if pid in self._existing else None

    def read_scaffold_profile(self, pid):
        return None

    def write_profile(self, pid, data, **k):
        self.written[pid] = dict(data)
        self._existing[pid] = dict(data)

    def profile_ids(self):
        return list(self._existing.keys())

    def read_state(self):
        return dict(self._state)

    def write_state(self, state):
        self._state = dict(state)


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.profiles.manager.emit_change", lambda *a, **k: None)
    # Identity normalize + no live overlay → assert the capture/overwrite contract only.
    monkeypatch.setattr("lens.domains.profiles.manager.normalise_profile_bundle", lambda pid, data, reader: data)
    monkeypatch.setattr(ProfileManager, "_overlay_live_config", lambda self, bundle: bundle)


def test_save_profile_current_ref_raises():
    svc = ProfileManager(store=_SaveStore())
    with pytest.raises(NotImplementedError):
        _run(svc.save_profile(SaveProfileArgs(name="x", profile_id="current:abc"), object()))


def test_save_profile_new_mints_id_from_active():
    # Active profile carries the effective config that save_profile captures.
    store = _SaveStore({"default": {"provider": "anthropic:claude-opus-4-8", "name": "old"}})
    svc = ProfileManager(store=store)
    svc._write_active_profile_id("default")

    meta = _run(svc.save_profile(SaveProfileArgs(name="Snapshot"), object()))

    assert meta.name == "Snapshot"
    assert len(store.written) == 1
    pid = next(iter(store.written))
    written = store.written[pid]
    # Captured the active profile's effective config under the new name.
    assert written["provider"] == "anthropic:claude-opus-4-8"
    assert written["name"] == "Snapshot"
    assert written["builtin"] is False


def test_save_profile_overwrite_preserves_created_at_and_builtin():
    store = _SaveStore({
        "default": {"provider": "p", "name": "active"},
        "p1": {"created_at": 111, "builtin": True, "name": "old"},
    })
    svc = ProfileManager(store=store)
    svc._write_active_profile_id("default")

    meta = _run(svc.save_profile(SaveProfileArgs(name="new name", profile_id="p1"), object()))

    assert store.written["p1"]["created_at"] == 111  # preserved from existing
    assert store.written["p1"]["builtin"] is True  # preserved from existing
    assert store.written["p1"]["updated_at"] >= 111
    assert meta.name == "new name"
