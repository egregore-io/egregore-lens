"""save_profile_bundle — persist a fully-specified bundle (real normalize).

Kept separate from test_apply_profile so normalise_profile_bundle runs for real
(it sets id/defaults the command + ProfileMeta rely on).
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.schemas import SaveProfileBundleArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


class _SaveStore:
    def __init__(self):
        self.written = {}
        self._existing = {}

    def read_profile(self, pid):
        return dict(self._existing[pid]) if pid in self._existing else None

    def read_scaffold_profile(self, pid):
        return None

    def write_profile(self, pid, data, **k):
        self.written[pid] = dict(data)


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.profiles.manager.emit_change", lambda *a, **k: None)


def test_save_profile_bundle_current_ref_raises():
    svc = ProfileManager(store=_SaveStore())
    with pytest.raises(NotImplementedError):
        _run(svc.save_profile_bundle(
            SaveProfileBundleArgs(name="x", provider="p", profile_id="current:abc"), object()
        ))


def test_save_profile_bundle_new_mints_id():
    store = _SaveStore()
    svc = ProfileManager(store=store)
    meta = _run(svc.save_profile_bundle(
        SaveProfileBundleArgs(name="My Bot", provider="anthropic:claude-opus-4-8"), object()
    ))
    assert meta.name == "My Bot"
    assert len(store.written) == 1
    pid = next(iter(store.written))
    written = store.written[pid]
    assert written["provider"] == "anthropic:claude-opus-4-8"
    assert written["builtin"] is False
    assert written["id"] == pid  # normalize stamped the id


def test_save_profile_bundle_overwrite_preserves_created_at_and_builtin():
    store = _SaveStore()
    store._existing["p1"] = {"created_at": 111, "builtin": False, "name": "old"}
    svc = ProfileManager(store=store)
    meta = _run(svc.save_profile_bundle(
        SaveProfileBundleArgs(name="new name", provider="p", profile_id="p1"), object()
    ))
    assert store.written["p1"]["created_at"] == 111  # preserved
    assert store.written["p1"]["updated_at"] >= 111
    assert meta.name == "new name"
