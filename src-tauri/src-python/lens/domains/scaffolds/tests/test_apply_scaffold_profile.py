"""apply_scaffold_profile — flip the active scaffold-profile pointer (no rebuild).

Scaffolds are registered at build time, so applying a scaffold profile only sets
the persisted active-scaffold-profile pointer (the one get_active_scaffold_profile
reads); the next fresh agent picks up its scaffold set. No live agent is rebuilt.

Uses ProfileStore.for_root(tmp_path, sync_to_egregore=False) and monkeypatches
ScaffoldsService._profile_store to return it, so the registered command path runs
end-to-end without touching the live appspace.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from lens.domains.profiles.constants import DEFAULT_SCAFFOLD_PROFILE_ID
from lens.domains.profiles.store import ProfileStore
from lens.domains.scaffolds import profiles as _profiles
from lens.domains.scaffolds.service import ScaffoldsService
from lens.runtime.command import _REGISTRY
from lens.schemas import (
    ApplyScaffoldProfileArgs,
    SaveScaffoldProfileBundleArgs,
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
    store = ProfileStore.for_root(tmp_path, sync_to_egregore=False)
    svc = ScaffoldsService()
    svc._profile_store = lambda: store  # type: ignore[method-assign]
    return svc


def test_registered():
    ScaffoldsService()
    assert "scaffolds.apply_scaffold_profile" in _REGISTRY


def test_apply_unknown_raises(tmp_path: Path):
    svc = _service_on(tmp_path)
    with pytest.raises(RuntimeError, match="not found"):
        _run(svc.apply_scaffold_profile(ApplyScaffoldProfileArgs(profile_id="ghost"), APP))


def test_apply_flips_active_pointer(tmp_path: Path):
    svc = _service_on(tmp_path)
    store = svc._profile_store()

    saved = _run(
        _profiles.save_scaffold_profile_bundle(
            SaveScaffoldProfileBundleArgs(
                name="Mine", scaffolds=["shell"], scaffold_configs={"shell": {"security": "secure"}}
            ),
            APP,
            store,
        )
    )
    profile_id = saved.id
    # Precondition: active is still the default, not the freshly-saved profile.
    assert _profiles._active_scaffold_profile_id(store) == DEFAULT_SCAFFOLD_PROFILE_ID

    result = _run(svc.apply_scaffold_profile(ApplyScaffoldProfileArgs(profile_id=profile_id), APP))

    # Persisted active pointer now points at the applied profile.
    assert _profiles._active_scaffold_profile_id(store) == profile_id
    # Return shape mirrors get_active_scaffold_profile and reflects the new active.
    assert result.profile_id == profile_id
    assert result.bundle.id == profile_id
    assert result.bundle.name == "Mine"
