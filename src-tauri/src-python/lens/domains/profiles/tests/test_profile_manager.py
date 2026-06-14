"""Phase 4: ProfileManager — the pure CRUD command surface (list / get / rename).

Persistence runs against ``ProfileStore.for_root(tmp)`` (sync_to_egregore=False),
so these are headless and need no live agent. The runtime-coupled commands land
in Phase 6 and are not exercised here.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.domains.profiles.store import ProfileStore
from lens.runtime.command import _REGISTRY
from lens.schemas import GetProfileArgs, RenameProfileArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def _seed(store: ProfileStore, profile_id: str, name: str, *, updated_at: int = 1000) -> None:
    store.write_profile(
        profile_id,
        {
            "id": profile_id,
            "name": name,
            "provider": "openai",
            "scaffold_profile_id": "default",
            "instructions": "you are a helper",
            "scaffolds": [],
            "scaffold_configs": {},
            "call_mode": "call",
            "agent_settings": {},
            "builtin": False,
            "created_at": 1000,
            "updated_at": updated_at,
        },
    )


def test_registers_commands():
    ProfileManager()
    assert {"profile.list", "profile.get", "profile.rename"} <= set(_REGISTRY)


def test_list_sorted_newest_first(tmp_path, monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None)
    store = ProfileStore.for_root(tmp_path)
    svc = ProfileManager(store=store)
    _seed(store, "alpha", "Alpha", updated_at=100)
    _seed(store, "bravo", "Bravo", updated_at=200)
    res = _run(svc.list(object()))
    assert [meta.id for meta in res.profiles] == ["bravo", "alpha"]


def test_get_saved_profile(tmp_path):
    store = ProfileStore.for_root(tmp_path)
    svc = ProfileManager(store=store)
    _seed(store, "p1", "Prof One")
    bundle = _run(svc.get(GetProfileArgs(profile_id="p1"), object()))
    assert bundle.id == "p1"
    assert bundle.name == "Prof One"


def test_get_missing_profile_raises(tmp_path):
    svc = ProfileManager(store=ProfileStore.for_root(tmp_path))
    with pytest.raises(RuntimeError):
        _run(svc.get(GetProfileArgs(profile_id="nope"), object()))


def test_get_current_ref_deferred_to_p6(tmp_path):
    svc = ProfileManager(store=ProfileStore.for_root(tmp_path))
    with pytest.raises(NotImplementedError):
        _run(svc.get(GetProfileArgs(profile_id="current:abc123"), object()))


def test_rename_persists(tmp_path, monkeypatch):
    monkeypatch.setattr("lens.domains.profiles.manager.emit_change", lambda *a, **k: None)
    store = ProfileStore.for_root(tmp_path)
    svc = ProfileManager(store=store)
    _seed(store, "p1", "Old Name")
    meta = _run(svc.rename(RenameProfileArgs(profile_id="p1", name="New Name"), object()))
    assert meta.name == "New Name"
    assert (store.read_profile("p1") or {}).get("name") == "New Name"
