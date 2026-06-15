"""update_scaffold_configs — persist per-scaffold configs into the active profile.

Scaffolds are registered at build time, so configs can't be hot-applied to a live
agent: the command writes them into the active scaffold profile's scaffold_configs
(the persisted profile get_scaffold_configs falls back to), and the next build reads
them. No live agent is mutated.

Uses ProfileStore.for_root(tmp_path, sync_to_egregore=False) and monkeypatches
ScaffoldsService._profile_store + .store so the registered command path runs
end-to-end without touching the live appspace.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from lens.domains.profiles.store import ProfileStore
from lens.domains.scaffolds import profiles as _profiles
from lens.domains.scaffolds.service import ScaffoldsService
from lens.runtime.command import _REGISTRY
from lens.schemas import (
    SaveScaffoldProfileBundleArgs,
    UpdateScaffoldConfigsArgs,
)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


APP = object()


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.scaffolds.profiles.install_frontend_log_handler", lambda *a, **k: None
    )
    monkeypatch.setattr("lens.domains.scaffolds.service.emit_change", lambda *a, **k: None)


def _service_on(tmp_path: Path) -> ScaffoldsService:
    # update_scaffold_configs writes through _profile_store() and never touches
    # self.store, so binding the tmp store is enough.
    store = ProfileStore.for_root(tmp_path, sync_to_egregore=False)
    svc = ScaffoldsService()
    svc._profile_store = lambda: store  # type: ignore[method-assign]
    return svc


def test_registered():
    ScaffoldsService()
    assert "scaffolds.update_scaffold_configs" in _REGISTRY


def test_update_persists_to_active_profile(tmp_path: Path):
    svc = _service_on(tmp_path)
    store = svc._profile_store()

    # Save a scaffold profile and make it the active one.
    saved = _run(
        _profiles.save_scaffold_profile_bundle(
            SaveScaffoldProfileBundleArgs(name="Mine", scaffolds=["shell"]), APP, store
        )
    )
    _profiles._set_active_scaffold_profile_id(store, saved.id)

    new_configs = {"shell": {"security": "yolo"}, "file_manager": {"root": "/tmp"}}
    result = _run(
        svc.update_scaffold_configs(UpdateScaffoldConfigsArgs(configs=new_configs), APP)
    )

    # Returns exactly what was written.
    assert result.configs == new_configs

    # Persisted onto the active profile on disk.
    persisted = store.read_scaffold_profile(saved.id)
    assert persisted["scaffold_configs"] == new_configs

    # And the read command (no session) now reflects them — same source.
    read_back = _run(_profiles.get_scaffold_configs(APP, store, None))
    assert read_back.configs == new_configs
