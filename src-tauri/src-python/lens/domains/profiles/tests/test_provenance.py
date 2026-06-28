"""Profile provenance — typed `extra` metadata (org/origin/owner) is the source
of truth for "who owns this profile", replacing the `lens-`/`:` id naming trick.
Only `origin == "user"` profiles are user-selectable; the picker projection and
the active-pointer guard both read it via `resolve_profile_origin`.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.domains.profiles.normalize import (
    legacy_origin_from_id,
    profile_metadata_to_meta,
    resolve_profile_origin,
)
from lens.schemas import SaveProfileBundleArgs
from lens.schemas.profiles import ProfileProvenance


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


# --- pure resolver -----------------------------------------------------------

def test_provenance_round_trips_through_extra():
    prov = ProfileProvenance(origin="extension", owner="action-board")
    parsed = ProfileProvenance.from_extra(prov.to_extra())
    assert parsed is not None
    assert parsed.origin == "extension"
    assert parsed.owner == "action-board"
    assert parsed.org == "egregore-lens.v1"


def test_from_extra_returns_none_when_origin_absent():
    # No origin recorded → caller must backfill from the id heuristic.
    assert ProfileProvenance.from_extra(None) is None
    assert ProfileProvenance.from_extra({}) is None
    assert ProfileProvenance.from_extra({"org": "egregore-lens.v1"}) is None


def test_legacy_origin_from_id():
    assert legacy_origin_from_id("lens-action-board-assistant") == "extension"
    assert legacy_origin_from_id("project-concierge:abc") == "system"
    assert legacy_origin_from_id("89797106bbe74ab2a1baddcd1a14c86a") == "user"


def test_resolve_prefers_stored_provenance_over_id():
    # A bare id would heuristically be "user", but stored provenance wins.
    data = {"extra": {"org": "egregore-lens.v1", "origin": "extension"}}
    assert resolve_profile_origin("bare-uuid", data) == "extension"


def test_resolve_backfills_legacy_from_id():
    assert resolve_profile_origin("lens-action-board-assistant", {}) == "extension"
    assert resolve_profile_origin("project-concierge:x", None) == "system"
    assert resolve_profile_origin("plain", {"provider": "p"}) == "user"


def test_meta_projection_carries_origin():
    legacy = profile_metadata_to_meta("lens-action-board-assistant", {"name": "ABA"})
    assert legacy.origin == "extension"
    stamped = profile_metadata_to_meta("bare", {"name": "Mine", "extra": {"origin": "user"}})
    assert stamped.origin == "user"


# --- save stamps provenance --------------------------------------------------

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


def test_save_stamps_user_origin_by_default():
    store = _SaveStore()
    svc = ProfileManager(store=store)
    meta = _run(svc.save_profile_bundle(
        SaveProfileBundleArgs(name="Mine", provider="p"), object()
    ))
    pid = next(iter(store.written))
    assert store.written[pid]["extra"]["origin"] == "user"
    assert meta.origin == "user"


def test_save_stamps_extension_origin_from_provenance():
    store = _SaveStore()
    svc = ProfileManager(store=store)
    meta = _run(svc.save_profile_bundle(
        SaveProfileBundleArgs(
            name="Action Board Assistant",
            provider="p",
            profile_id="lens-action-board-assistant",
            provenance=ProfileProvenance(origin="extension", owner="action-board"),
        ),
        object(),
    ))
    written = store.written["lens-action-board-assistant"]
    assert written["extra"]["origin"] == "extension"
    assert written["extra"]["owner"] == "action-board"
    assert meta.origin == "extension"


def test_save_overwrite_preserves_full_stamped_provenance():
    store = _SaveStore()
    store._existing["lens-action-board-assistant"] = {
        "created_at": 1,
        "builtin": False,
        "extra": {"org": "egregore-lens.v1", "origin": "extension", "owner": "action-board"},
    }
    svc = ProfileManager(store=store)
    # Re-save WITHOUT re-declaring provenance — origin AND owner must survive.
    _run(svc.save_profile_bundle(
        SaveProfileBundleArgs(name="ABA", provider="p", profile_id="lens-action-board-assistant"),
        object(),
    ))
    written = store.written["lens-action-board-assistant"]
    assert written["extra"]["origin"] == "extension"
    assert written["extra"]["owner"] == "action-board"
