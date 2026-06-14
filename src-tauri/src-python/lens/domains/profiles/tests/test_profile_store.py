"""Tests for ProfileStore persistence and isolation."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from lens.domains.profiles.store import ProfileStore


def _make_store(tmp_path: Path) -> ProfileStore:
    return ProfileStore.for_root(tmp_path, sync_to_egregore=False)


def _sample_bundle(profile_id: str = "test-profile") -> dict:
    return {
        "id": profile_id,
        "name": "Test Profile",
        "provider": "anthropic:claude-3-5-sonnet",
        "instructions": "You are a test assistant.",
        "scaffolds": ["shell", "file_manager"],
        "scaffold_configs": {"shell": {"security": "secure"}},
        "scaffold_profile_id": "default",
        "call_mode": "call",
        "agent_settings": {"max_tool_hops": 5},
        "builtin": False,
        "created_at": 1_700_000_000_000,
        "updated_at": 1_700_000_000_000,
    }


class TestProfileStoreRoundtrip:
    def test_write_then_read_profile(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        bundle = _sample_bundle("my-profile")
        store.write_profile("my-profile", bundle)

        result = store.read_profile("my-profile")
        assert result is not None
        assert result["id"] == "my-profile"
        assert result["name"] == "Test Profile"
        assert result["instructions"] == "You are a test assistant."
        assert result["scaffolds"] == ["shell", "file_manager"]

    def test_instructions_split_to_md_file(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        bundle = _sample_bundle("split-test")
        store.write_profile("split-test", bundle)

        # instructions.md must exist on disk
        md_path = store.profile_instructions_path("split-test")
        assert md_path.exists()
        assert md_path.read_text() == "You are a test assistant."

        # profile.json must NOT contain instructions key
        json_path = store.profile_json_path("split-test")
        raw = json.loads(json_path.read_text())
        assert "instructions" not in raw

    def test_profile_ids_lists_written_profiles(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        assert store.profile_ids() == []
        store.write_profile("alpha", _sample_bundle("alpha"))
        store.write_profile("beta", _sample_bundle("beta"))
        assert store.profile_ids() == ["alpha", "beta"]

    def test_profile_ids_excludes_current_prefix(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        store.write_profile("real-profile", _sample_bundle("real-profile"))
        # Manually create a "current:" directory (legacy artifact simulation)
        current_dir = store.profiles_root / "current:abc123"
        current_dir.mkdir(parents=True, exist_ok=True)
        (current_dir / "profile.json").write_text("{}")
        ids = store.profile_ids()
        assert "current:abc123" not in ids
        assert "real-profile" in ids

    def test_isolation_between_roots(self, tmp_path: Path) -> None:
        root_a = tmp_path / "root_a"
        root_b = tmp_path / "root_b"
        store_a = ProfileStore.for_root(root_a, sync_to_egregore=False)
        store_b = ProfileStore.for_root(root_b, sync_to_egregore=False)

        store_a.write_profile("profile-x", _sample_bundle("profile-x"))
        # store_b must not see profile-x
        assert store_b.profile_ids() == []
        assert store_b.read_profile("profile-x") is None


class TestScaffoldProfileRoundtrip:
    def test_write_then_read_scaffold_profile(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        data = {
            "id": "my-scaffold",
            "name": "My Scaffolds",
            "scaffolds": ["shell"],
            "scaffold_configs": {},
            "instruction_profile_name": "My instructions",
            "instructions": "# Scaffold instructions",
            "builtin": False,
            "created_at": 1_700_000_000_000,
            "updated_at": 1_700_000_000_000,
        }
        store.write_scaffold_profile("my-scaffold", data)
        result = store.read_scaffold_profile("my-scaffold")
        assert result is not None
        assert result["id"] == "my-scaffold"
        assert result["name"] == "My Scaffolds"

    def test_scaffold_profile_ids(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        assert store.scaffold_profile_ids() == []
        store.write_scaffold_profile("sp-a", {"id": "sp-a", "name": "A", "scaffolds": []})
        store.write_scaffold_profile("sp-b", {"id": "sp-b", "name": "B", "scaffolds": []})
        assert store.scaffold_profile_ids() == ["sp-a", "sp-b"]


class TestVirtualCurrentProfile:
    def test_current_profile_starts_none(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        assert store.read_current_profile() is None

    def test_write_and_read_current_profile(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        bundle = _sample_bundle("default")
        store.write_current_profile(bundle)
        result = store.read_current_profile()
        assert result is not None
        assert result["id"] == "default"

    def test_current_profile_is_a_copy(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        bundle = _sample_bundle("default")
        store.write_current_profile(bundle)
        result = store.read_current_profile()
        assert result is not bundle
        assert result is not store._virtual_current_profile


class TestStateRoundtrip:
    def test_write_and_read_state(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        store.write_state({"active_profile_id": "default"})
        state = store.read_state()
        assert state["active_profile_id"] == "default"

    def test_missing_state_returns_empty_dict(self, tmp_path: Path) -> None:
        store = _make_store(tmp_path)
        assert store.read_state() == {}
