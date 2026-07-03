"""Tests for ProfileBootstrap pointer-based default profile (Task 2 + Task 4).

Uses a real ProfileStore over a tmp_path (no egregore sync) so
read_state/write_state round-trips are fully exercised on disk.
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest

from lens.domains.profiles.bootstrap import ProfileBootstrap
from lens.domains.profiles.constants import (
    DEFAULT_PROFILE_ID,
    DEFAULT_SCAFFOLD_PROFILE_ID,
)
from lens.domains.profiles.store import ProfileStore


def _make_store(tmp_path: Path) -> ProfileStore:
    return ProfileStore.for_root(tmp_path, sync_to_egregore=False)


def _write_profile(
    store: ProfileStore,
    profile_id: str,
    *,
    name: str = "Some Profile",
    provider: str = "opencode-go:deepseek-v4-flash",
    created_at: int = 1_000_000,
    updated_at: int = 1_000_000,
) -> None:
    store.write_profile(
        profile_id,
        {
            "id": profile_id,
            "name": name,
            "provider": provider,
            "instructions": "hi",
            "scaffolds": [],
            "scaffold_configs": {},
            "scaffold_profile_id": "default",
            "call_mode": "call",
            "agent_settings": {},
            "builtin": False,
            "created_at": created_at,
            "updated_at": updated_at,
        },
    )


# ---------------------------------------------------------------------------
# ensure_starter_profile
# ---------------------------------------------------------------------------


class TestEnsureStarterProfile:
    def test_empty_store_creates_one_flash_profile(self, tmp_path: Path) -> None:
        """Empty store → exactly 1 profile with flash provider, id != 'default'."""
        store = _make_store(tmp_path)
        bs = ProfileBootstrap(store)

        bs.ensure_starter_profile()

        ids = store.profile_ids()
        assert len(ids) == 1
        new_id = ids[0]
        assert new_id != DEFAULT_PROFILE_ID

        data = store.read_profile(new_id)
        assert data is not None
        assert data["provider"] == "opencode-go:deepseek-v4-flash"
        assert data["name"] == "Default"
        assert data["builtin"] is True

    def test_empty_store_sets_active_profile_id(self, tmp_path: Path) -> None:
        """After seeding, durable state points at the new profile."""
        store = _make_store(tmp_path)
        bs = ProfileBootstrap(store)

        bs.ensure_starter_profile()

        new_id = store.profile_ids()[0]
        assert store.read_state().get("active_profile_id") == new_id

    def test_empty_store_seeds_shell_as_managed(self, tmp_path: Path) -> None:
        """Starter profile feeds agent_boot; shell must not fall back to referred."""
        store = _make_store(tmp_path)
        bs = ProfileBootstrap(store)

        bs.ensure_starter_profile()

        data = store.read_profile(store.profile_ids()[0])
        assert data is not None
        assert data["scaffold_configs"]["shell"]["tool_management"] == "managed"

    def test_non_empty_store_is_noop(self, tmp_path: Path) -> None:
        """At least one existing profile → ensure_starter_profile does nothing."""
        store = _make_store(tmp_path)
        _write_profile(store, "existing-abc", name="Existing")
        bs = ProfileBootstrap(store)

        bs.ensure_starter_profile()

        ids = store.profile_ids()
        assert len(ids) == 1
        assert ids[0] == "existing-abc"

    def test_noop_does_not_overwrite_active_pointer(self, tmp_path: Path) -> None:
        """Non-empty store → active_profile_id left untouched."""
        store = _make_store(tmp_path)
        _write_profile(store, "myprofile")
        store.write_state({"active_profile_id": "myprofile"})
        bs = ProfileBootstrap(store)

        bs.ensure_starter_profile()

        assert store.read_state().get("active_profile_id") == "myprofile"


# ---------------------------------------------------------------------------
# multimodal test profile
# ---------------------------------------------------------------------------


class TestEnsureMultimodalVisionProfile:
    def test_run_adds_qwen_vision_profile_to_existing_store(self, tmp_path: Path) -> None:
        """Bootstrap keeps existing stores but adds the selectable vision test profile."""
        store = _make_store(tmp_path)
        _write_profile(store, "existing-abc", name="Existing")
        bs = ProfileBootstrap(store)

        bs.run()

        data = store.read_profile("qwen36-plus-vision")
        assert data is not None
        assert data["name"] == "Qwen 3.6 Plus Vision"
        assert data["provider"] == "opencode-go:qwen3.6-plus"
        assert data["builtin"] is True
        assert data["extra"]["origin"] == "user"
        assert data["extra"]["capabilities"] == {
            "multimodal": True,
            "vision": True,
        }
        assert data["scaffold_configs"]["shell"]["tool_management"] == "managed"


# ---------------------------------------------------------------------------
# migrate_legacy_default
# ---------------------------------------------------------------------------


class TestMigrateLegacyDefault:
    def test_no_default_dir_is_noop(self, tmp_path: Path) -> None:
        """No profiles/default/ → migrate_legacy_default leaves store unchanged."""
        store = _make_store(tmp_path)
        _write_profile(store, "real-abc", name="Real")
        store.write_state({"active_profile_id": "real-abc"})
        bs = ProfileBootstrap(store)

        bs.migrate_legacy_default()

        assert store.profile_ids() == ["real-abc"]
        assert store.read_state().get("active_profile_id") == "real-abc"

    def test_prefers_ds_flash_profile(self, tmp_path: Path) -> None:
        """Prefers a profile named 'DS Flash' with deepseek-v4-flash provider."""
        store = _make_store(tmp_path)
        # Legacy default dir.
        _write_profile(store, DEFAULT_PROFILE_ID, name="DS Flash", provider="anthropic:claude-3")
        # Real flash profile.
        _write_profile(
            store,
            "flash-uuid",
            name="DS Flash",
            provider="opencode-go:deepseek-v4-flash",
            updated_at=500,
        )
        # Another real profile (higher updated_at, but not the preferred one).
        _write_profile(store, "other-uuid", name="Other", provider="anthropic:opus", updated_at=9999)
        store.write_state({"active_profile_id": DEFAULT_PROFILE_ID})
        bs = ProfileBootstrap(store)

        bs.migrate_legacy_default()

        assert DEFAULT_PROFILE_ID not in store.profile_ids()
        assert store.read_state().get("active_profile_id") == "flash-uuid"

    def test_falls_back_to_most_recent_real_profile(self, tmp_path: Path) -> None:
        """No DS Flash match → picks the most-recently-updated real profile."""
        store = _make_store(tmp_path)
        _write_profile(store, DEFAULT_PROFILE_ID, name="Old Default", provider="")
        _write_profile(store, "older-uuid", name="Older", updated_at=100)
        _write_profile(store, "newer-uuid", name="Newer", updated_at=999)
        store.write_state({"active_profile_id": DEFAULT_PROFILE_ID})
        bs = ProfileBootstrap(store)

        bs.migrate_legacy_default()

        assert DEFAULT_PROFILE_ID not in store.profile_ids()
        assert store.read_state().get("active_profile_id") == "newer-uuid"

    def test_only_default_creates_starter(self, tmp_path: Path) -> None:
        """profiles/default/ is the ONLY profile → creates a fresh starter."""
        store = _make_store(tmp_path)
        _write_profile(store, DEFAULT_PROFILE_ID, name="DS Flash", provider="anthropic:pro")
        store.write_state({"active_profile_id": DEFAULT_PROFILE_ID})
        bs = ProfileBootstrap(store)

        bs.migrate_legacy_default()

        ids = store.profile_ids()
        assert DEFAULT_PROFILE_ID not in ids
        assert len(ids) == 1
        new_id = ids[0]
        data = store.read_profile(new_id)
        assert data is not None
        assert data["provider"] == "opencode-go:deepseek-v4-flash"
        assert store.read_state().get("active_profile_id") == new_id

    def test_idempotent_no_default_dir(self, tmp_path: Path) -> None:
        """Running twice (second time: no default dir) is safe and a no-op."""
        store = _make_store(tmp_path)
        _write_profile(store, DEFAULT_PROFILE_ID, name="DS Flash", provider="anthropic:claude")
        _write_profile(store, "flash-uuid", name="DS Flash", provider="opencode-go:deepseek-v4-flash")
        store.write_state({"active_profile_id": DEFAULT_PROFILE_ID})
        bs = ProfileBootstrap(store)

        bs.migrate_legacy_default()
        ids_after_first = store.profile_ids()
        active_after_first = store.read_state().get("active_profile_id")

        bs.migrate_legacy_default()  # second call — should be a no-op

        assert store.profile_ids() == ids_after_first
        assert store.read_state().get("active_profile_id") == active_after_first


# ---------------------------------------------------------------------------
# Combined scenario: corrupt default + DS Flash duplicate
# ---------------------------------------------------------------------------


class TestMigrateLegacyDefaultIntegration:
    def test_corrupt_default_plus_real_flash_profile(self, tmp_path: Path) -> None:
        """Store has default (name='DS Flash', pro provider) + real flash 'DS Flash'.

        After migrate: no default dir, active_profile_id == the real flash one.
        Running again is a no-op.
        """
        store = _make_store(tmp_path)
        # The corrupted default (got renamed + pro model baked in).
        _write_profile(
            store,
            DEFAULT_PROFILE_ID,
            name="DS Flash",
            provider="opencode-go:deepseek-v4-pro",
        )
        # The real flash profile the user created.
        _write_profile(
            store,
            "real-flash-uuid",
            name="DS Flash",
            provider="opencode-go:deepseek-v4-flash",
            updated_at=9999,
        )
        store.write_state({"active_profile_id": DEFAULT_PROFILE_ID})
        bs = ProfileBootstrap(store)

        bs.migrate_legacy_default()

        assert DEFAULT_PROFILE_ID not in store.profile_ids()
        assert store.read_state().get("active_profile_id") == "real-flash-uuid"

        # Idempotency check.
        ids_snap = store.profile_ids()
        state_snap = store.read_state()
        bs.migrate_legacy_default()
        assert store.profile_ids() == ids_snap
        assert store.read_state() == state_snap


# ---------------------------------------------------------------------------
# dedupe_profiles
# ---------------------------------------------------------------------------


class TestDedupeProfiles:
    def test_same_name_provider_keeps_oldest(self, tmp_path: Path) -> None:
        """Two profiles with identical (name, provider) → keep the oldest created_at."""
        store = _make_store(tmp_path)
        _write_profile(store, "older-id", name="Flash", provider="p:flash", created_at=100)
        _write_profile(store, "newer-id", name="Flash", provider="p:flash", created_at=999)
        bs = ProfileBootstrap(store)

        bs.dedupe_profiles()

        ids = store.profile_ids()
        assert "older-id" in ids
        assert "newer-id" not in ids

    def test_distinct_profiles_untouched(self, tmp_path: Path) -> None:
        """Two profiles with different providers are both kept."""
        store = _make_store(tmp_path)
        _write_profile(store, "a", name="Flash", provider="p:flash")
        _write_profile(store, "b", name="Flash", provider="p:pro")
        bs = ProfileBootstrap(store)

        bs.dedupe_profiles()

        ids = store.profile_ids()
        assert "a" in ids
        assert "b" in ids

    def test_active_repointed_when_dup_deleted(self, tmp_path: Path) -> None:
        """active_profile_id pointed at the removed dup → repointed to the kept one."""
        store = _make_store(tmp_path)
        _write_profile(store, "older-id", name="Flash", provider="p:flash", created_at=100)
        _write_profile(store, "newer-id", name="Flash", provider="p:flash", created_at=999)
        # Active points at the duplicate that will be deleted.
        store.write_state({"active_profile_id": "newer-id"})
        bs = ProfileBootstrap(store)

        bs.dedupe_profiles()

        assert store.read_state().get("active_profile_id") == "older-id"

    def test_active_unchanged_when_pointing_at_kept(self, tmp_path: Path) -> None:
        """active_profile_id pointing at the kept profile is left alone."""
        store = _make_store(tmp_path)
        _write_profile(store, "older-id", name="Flash", provider="p:flash", created_at=100)
        _write_profile(store, "newer-id", name="Flash", provider="p:flash", created_at=999)
        store.write_state({"active_profile_id": "older-id"})
        bs = ProfileBootstrap(store)

        bs.dedupe_profiles()

        assert store.read_state().get("active_profile_id") == "older-id"


# ---------------------------------------------------------------------------
# shell tool-management defaults
# ---------------------------------------------------------------------------


class TestShellToolManagementDefaults:
    def test_default_scaffold_profile_seeds_shell_as_managed(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        bs = ProfileBootstrap(store)

        bs.ensure_default_scaffold_profile()

        data = store.read_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID)
        assert data is not None
        assert data["scaffold_configs"]["shell"]["tool_management"] == "managed"

    def test_run_backfills_missing_shell_tool_management_without_overwriting_user_value(
        self,
        tmp_path: Path,
    ) -> None:
        store = _make_store(tmp_path)
        store.write_profile(
            "missing-tool-management",
            {
                "id": "missing-tool-management",
                "name": "Missing",
                "provider": "opencode-go:deepseek-v4-flash",
                "instructions": "hi",
                "scaffolds": ["shell"],
                "scaffold_configs": {"shell": {"security": "permissive"}},
                "scaffold_profile_id": DEFAULT_SCAFFOLD_PROFILE_ID,
                "call_mode": "call",
                "agent_settings": {},
                "builtin": False,
                "created_at": 1,
                "updated_at": 1,
            },
        )
        store.write_profile(
            "explicit-referred",
            {
                "id": "explicit-referred",
                "name": "Explicit",
                "provider": "opencode-go:deepseek-v4-flash",
                "instructions": "hi",
                "scaffolds": ["shell"],
                "scaffold_configs": {"shell": {"tool_management": "referred"}},
                "scaffold_profile_id": DEFAULT_SCAFFOLD_PROFILE_ID,
                "call_mode": "call",
                "agent_settings": {},
                "builtin": False,
                "created_at": 2,
                "updated_at": 2,
            },
        )
        store.write_scaffold_profile(
            DEFAULT_SCAFFOLD_PROFILE_ID,
            {
                "id": DEFAULT_SCAFFOLD_PROFILE_ID,
                "name": "default",
                "scaffolds": ["shell"],
                "scaffold_configs": {"shell": {"security": "secure"}},
                "instruction_profile_name": "Default scaffold instructions",
                "instructions": "# Scaffolds",
                "builtin": True,
                "created_at": 3,
                "updated_at": 3,
            },
        )
        bs = ProfileBootstrap(store)

        bs.run()

        missing = store.read_profile("missing-tool-management")
        explicit = store.read_profile("explicit-referred")
        scaffold = store.read_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID)
        assert missing is not None
        assert explicit is not None
        assert scaffold is not None
        assert missing["scaffold_configs"]["shell"] == {
            "security": "permissive",
            "tool_management": "managed",
        }
        assert explicit["scaffold_configs"]["shell"]["tool_management"] == "referred"
        assert scaffold["scaffold_configs"]["shell"] == {
            "security": "secure",
            "tool_management": "managed",
        }
