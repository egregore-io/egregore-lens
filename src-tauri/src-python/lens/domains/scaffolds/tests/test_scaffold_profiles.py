"""Tests for portable scaffold-profile persistence + read commands.

Phase 4: list/get/save/delete scaffold profiles and the read-only views
(get_scaffold_configs, get_instructions, get_agent_settings, get_scaffold_schemas).

All persistence tests use ProfileStore.for_root(tmp_path, sync_to_egregore=False)
so they never touch the live appspace. Async via asyncio.new_event_loop().run_until_complete.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from lens.domains.profiles.store import ProfileStore
from lens.domains.scaffolds.service import ScaffoldsService
from lens.runtime.command import _REGISTRY


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_LOOP = None


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


APP = object()  # fake app_handle


def _store(tmp_path: Path) -> ProfileStore:
    return ProfileStore.for_root(tmp_path, sync_to_egregore=False)


def _sample_bundle_args(name: str = "My Scaffolds") -> dict:
    return {
        "name": name,
        "scaffolds": ["shell", "file_manager"],
        "scaffold_configs": {"shell": {"security": "secure"}},
        "instruction_profile_name": "Test instructions",
        "instructions": "# Test\nBe helpful.",
        "profile_id": None,
    }


# ---------------------------------------------------------------------------
# Registration tests
# ---------------------------------------------------------------------------

class TestRegistration:
    def test_new_wire_names_registered(self):
        ScaffoldsService()
        expected = {
            "scaffolds.list",
            "scaffolds.providers",
            "scaffolds.list_scaffold_profiles",
            "scaffolds.get_scaffold_profile",
            "scaffolds.get_active_scaffold_profile",
            "scaffolds.save_scaffold_profile_bundle",
            "scaffolds.delete_scaffold_profile",
            "scaffolds.get_scaffold_configs",
            "scaffolds.get_instructions",
            "scaffolds.get_agent_settings",
            "scaffolds.get_scaffold_schemas",
        }
        assert expected <= set(_REGISTRY)


# ---------------------------------------------------------------------------
# Scaffold-profile roundtrip (save → get → list → delete)
# ---------------------------------------------------------------------------

class TestScaffoldProfileRoundtrip:
    def test_save_then_get(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.schemas import SaveScaffoldProfileBundleArgs

        args = SaveScaffoldProfileBundleArgs(**_sample_bundle_args("Alpha"))
        from lens.domains.scaffolds import profiles as _profiles

        result = _run(_profiles.save_scaffold_profile_bundle(args, APP, store))
        profile_id = result.id
        assert result.name == "Alpha"
        assert "shell" in result.scaffolds

        from lens.schemas import GetScaffoldProfileArgs

        fetched = _run(_profiles.get_scaffold_profile(GetScaffoldProfileArgs(profile_id=profile_id), APP, store))
        assert fetched.id == profile_id
        assert fetched.name == "Alpha"
        assert fetched.scaffold_configs == {"shell": {"security": "secure"}}
        assert fetched.instructions == "# Test\nBe helpful."

    def test_save_then_list(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.schemas import SaveScaffoldProfileBundleArgs
        from lens.domains.scaffolds import profiles as _profiles

        _run(_profiles.save_scaffold_profile_bundle(SaveScaffoldProfileBundleArgs(**_sample_bundle_args("Beta")), APP, store))
        _run(_profiles.save_scaffold_profile_bundle(SaveScaffoldProfileBundleArgs(**_sample_bundle_args("Gamma")), APP, store))

        listing = _run(_profiles.list_scaffold_profiles(APP, store))
        names = {p.name for p in listing.profiles}
        assert "Beta" in names
        assert "Gamma" in names

    def test_delete_removes_profile(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.schemas import DeleteProfileArgs, GetScaffoldProfileArgs, SaveScaffoldProfileBundleArgs
        from lens.domains.scaffolds import profiles as _profiles

        saved = _run(_profiles.save_scaffold_profile_bundle(
            SaveScaffoldProfileBundleArgs(**_sample_bundle_args("ToDelete")), APP, store
        ))
        profile_id = saved.id

        deleted = _run(_profiles.delete_scaffold_profile(DeleteProfileArgs(profile_id=profile_id), APP, store))
        assert deleted is True

        with pytest.raises(RuntimeError, match="not found"):
            _run(_profiles.get_scaffold_profile(GetScaffoldProfileArgs(profile_id=profile_id), APP, store))

    def test_delete_builtin_raises(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.schemas import DeleteProfileArgs, SaveScaffoldProfileBundleArgs
        from lens.domains.scaffolds import profiles as _profiles

        # Write a profile with builtin=True by writing directly to the store
        # (save_scaffold_profile_bundle never sets builtin=True for new ones).
        import time

        store.write_scaffold_profile(
            "default",
            {
                "id": "default",
                "name": "Default",
                "scaffolds": [],
                "scaffold_configs": {},
                "instructions": "",
                "builtin": True,
                "created_at": int(time.time() * 1000),
                "updated_at": int(time.time() * 1000),
            },
        )
        with pytest.raises(RuntimeError, match="builtin"):
            _run(_profiles.delete_scaffold_profile(DeleteProfileArgs(profile_id="default"), APP, store))

    def test_overwrite_existing_profile(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.schemas import GetScaffoldProfileArgs, SaveScaffoldProfileBundleArgs
        from lens.domains.scaffolds import profiles as _profiles

        first = _run(_profiles.save_scaffold_profile_bundle(
            SaveScaffoldProfileBundleArgs(**_sample_bundle_args("Original")), APP, store
        ))
        profile_id = first.id

        # Save again with the same profile_id but a different name.
        updated_args = _sample_bundle_args("Updated")
        updated_args["profile_id"] = profile_id
        _run(_profiles.save_scaffold_profile_bundle(SaveScaffoldProfileBundleArgs(**updated_args), APP, store))

        fetched = _run(_profiles.get_scaffold_profile(GetScaffoldProfileArgs(profile_id=profile_id), APP, store))
        assert fetched.name == "Updated"


# ---------------------------------------------------------------------------
# Read-only views
# ---------------------------------------------------------------------------

class TestReadOnlyViews:
    def test_get_scaffold_configs_no_session(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.domains.scaffolds import profiles as _profiles

        result = _run(_profiles.get_scaffold_configs(APP, store, None))
        assert isinstance(result.configs, dict)

    def test_get_instructions_no_session(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.domains.scaffolds import profiles as _profiles

        result = _run(_profiles.get_instructions(APP, store, None))
        assert isinstance(result.content, str)
        assert isinstance(result.path, str)

    def test_get_agent_settings_no_session(self, tmp_path: Path, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        store = _store(tmp_path)
        from lens.domains.scaffolds import profiles as _profiles

        result = _run(_profiles.get_agent_settings(APP, store, None))
        assert isinstance(result.settings, dict)
        assert isinstance(result.mutable_fields, list)


# ---------------------------------------------------------------------------
# get_scaffold_schemas (static — from registry)
# ---------------------------------------------------------------------------

class TestGetScaffoldSchemas:
    def test_returns_registered_scaffolds(self, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        from lens.domains.scaffolds import profiles as _profiles
        from lens.domains.scaffolds.registry import _SCAFFOLD_REGISTRY

        result = _run(_profiles.get_scaffold_schemas(APP))
        returned_ids = {s.scaffold_id for s in result.scaffolds}
        # Every public scaffold must appear in the result.
        public_ids = {sid for sid, entry in _SCAFFOLD_REGISTRY.items() if not entry.get("internal")}
        assert public_ids <= returned_ids

    def test_schema_fields_are_scaffold_field_instances(self, monkeypatch):
        monkeypatch.setattr(
            "lens.domains.scaffolds.profiles.install_frontend_log_handler",
            lambda *a, **k: None,
        )
        from lens.domains.scaffolds import profiles as _profiles
        from lens.schemas import ScaffoldField

        result = _run(_profiles.get_scaffold_schemas(APP))
        for schema in result.scaffolds:
            for field in schema.fields:
                assert isinstance(field, ScaffoldField)
