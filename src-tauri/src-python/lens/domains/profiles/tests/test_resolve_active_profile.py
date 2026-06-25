"""resolve_active_profile_id — durable active-profile pointer, always a real profile.

Uses ProfileStore.for_root (real FS, no egregore sync) so read_state/write_state
work end-to-end and the durability test exercises the full round-trip.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.domains.profiles.store import ProfileStore
from lens.schemas import ApplyProfileArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def _make_store(tmp_path: Path) -> ProfileStore:
    return ProfileStore.for_root(tmp_path, sync_to_egregore=False)


def _write_profile(store: ProfileStore, profile_id: str, updated_at: int) -> None:
    store.write_profile(
        profile_id,
        {
            "name": profile_id,
            "provider": "anthropic:opus",
            "scaffolds": [],
            "created_at": 1,
            "updated_at": updated_at,
        },
    )


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.profiles.manager.install_frontend_log_handler",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.profiles.manager.emit_change",
        lambda *a, **k: None,
    )
    monkeypatch.setattr(
        "lens.domains.profiles.manager.normalise_profile_bundle",
        lambda pid, data, reader: data,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda sid: None,
    )


def test_resolve_returns_existing_valid_id(tmp_path: Path) -> None:
    """active_profile_id present and names a real profile → returned unchanged."""
    store = _make_store(tmp_path)
    _write_profile(store, "alpha", updated_at=100)
    _write_profile(store, "beta", updated_at=200)
    store.write_state({"active_profile_id": "alpha"})

    svc = ProfileManager(store=store)
    result = svc.resolve_active_profile_id()

    assert result == "alpha"
    # State must not have been rewritten (still "alpha").
    assert store.read_state()["active_profile_id"] == "alpha"


def test_resolve_missing_id_falls_back_to_most_recent(tmp_path: Path) -> None:
    """No active_profile_id in state → picks most-recently-updated profile and persists it."""
    store = _make_store(tmp_path)
    _write_profile(store, "older", updated_at=10)
    _write_profile(store, "newer", updated_at=99)
    # No write_state call — state is empty.

    svc = ProfileManager(store=store)
    result = svc.resolve_active_profile_id()

    assert result == "newer"
    assert store.read_state().get("active_profile_id") == "newer"


def test_resolve_stale_id_falls_back_to_most_recent(tmp_path: Path) -> None:
    """active_profile_id points at a deleted/non-existent profile → picks most-recent + persists."""
    store = _make_store(tmp_path)
    _write_profile(store, "real", updated_at=50)
    store.write_state({"active_profile_id": "ghost"})  # "ghost" profile doesn't exist

    svc = ProfileManager(store=store)
    result = svc.resolve_active_profile_id()

    assert result == "real"
    assert store.read_state().get("active_profile_id") == "real"


def test_resolve_no_profiles_raises(tmp_path: Path) -> None:
    """Empty profile store → RuntimeError; nothing to resolve to."""
    store = _make_store(tmp_path)
    svc = ProfileManager(store=store)

    with pytest.raises(RuntimeError, match="no saved profiles"):
        svc.resolve_active_profile_id()


def test_resolve_durable_across_manager_instances(tmp_path: Path) -> None:
    """apply_profile writes durable state; a fresh ProfileManager resolves the same id."""
    store = _make_store(tmp_path)
    _write_profile(store, "p1", updated_at=1)

    svc1 = ProfileManager(store=store)
    _run(svc1.apply_profile(ApplyProfileArgs(profile_id="p1"), object()))

    # Construct a fresh manager over the SAME store (simulates a new boot reading state.json).
    svc2 = ProfileManager(store=store)
    result = svc2.resolve_active_profile_id()

    assert result == "p1"
