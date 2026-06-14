"""Tests for profile normalize helpers."""

from __future__ import annotations

import pytest

from lens.domains.profiles.normalize import (
    normalise_call_mode,
    normalise_profile_bundle,
    profile_to_meta,
    scaffold_profile_to_meta,
)
from lens.schemas import ProfileMeta, ScaffoldProfileMeta


# ---------------------------------------------------------------------------
# normalise_call_mode
# ---------------------------------------------------------------------------

class TestNormaliseCallMode:
    @pytest.mark.parametrize("value,expected", [
        ("call", "call"),
        ("acall", "call"),
        ("CALL", "call"),
        ("stream", "stream"),
        ("astream", "stream"),
        ("events", "stream"),
        ("STREAM", "stream"),
    ])
    def test_known_modes(self, value: str, expected: str) -> None:
        assert normalise_call_mode(value) == expected

    @pytest.mark.parametrize("value", [
        None, "", "junk", "unknown", 42, [], {},
    ])
    def test_junk_returns_none(self, value: object) -> None:
        assert normalise_call_mode(value) is None


# ---------------------------------------------------------------------------
# normalise_profile_bundle
# ---------------------------------------------------------------------------

def _noop_read_scaffold(profile_id: str) -> dict | None:
    """Scaffold reader that always returns None (no scaffold profiles on disk)."""
    return None


def _stub_read_scaffold(profile_id: str) -> dict | None:
    if profile_id == "default":
        return {
            "id": "default",
            "name": "default",
            "scaffolds": ["shell", "file_manager"],
            "scaffold_configs": {"shell": {"security": "secure"}},
            "instruction_profile_name": "Default scaffold instructions",
            "instructions": "# Scaffold instructions",
            "builtin": True,
            "created_at": 1_700_000_000_000,
            "updated_at": 1_700_000_000_000,
        }
    return None


class TestNormaliseProfileBundle:
    def test_stamps_id(self) -> None:
        bundle = {"name": "Test", "provider": "anthropic"}
        result = normalise_profile_bundle("my-id", bundle, _noop_read_scaffold)
        assert result["id"] == "my-id"
        assert result["source_profile_id"] == "my-id"

    def test_normalises_call_mode(self) -> None:
        bundle = {"call_mode": "acall"}
        result = normalise_profile_bundle("pid", bundle, _noop_read_scaffold)
        assert result["call_mode"] == "call"

    def test_default_call_mode_when_junk(self) -> None:
        bundle = {"call_mode": "garbage"}
        result = normalise_profile_bundle("pid", bundle, _noop_read_scaffold)
        assert result["call_mode"] == "call"

    def test_produces_canonical_agent_settings(self) -> None:
        bundle = {"agent_settings": {"max_tool_hops": 10}}
        result = normalise_profile_bundle("pid", bundle, _noop_read_scaffold)
        assert isinstance(result["agent_settings"], dict)
        assert result["agent_settings"]["max_tool_hops"] == 10
        assert "auxiliaries" in result["agent_settings"]

    def test_auxiliaries_dict_in_agent_settings(self) -> None:
        bundle = {"auxiliaries": {"pager": "pager"}}
        result = normalise_profile_bundle("pid", bundle, _noop_read_scaffold)
        settings = result["agent_settings"]
        assert settings["auxiliaries"] == {"pager": "pager"}

    def test_builtin_defaults_to_false(self) -> None:
        bundle: dict = {}
        result = normalise_profile_bundle("pid", bundle, _noop_read_scaffold)
        assert result["builtin"] is False

    def test_resolves_scaffold_profile_reference(self) -> None:
        bundle = {"scaffold_profile_id": "default"}
        result = normalise_profile_bundle("pid", bundle, _stub_read_scaffold)
        assert result["scaffolds"] == ["shell", "file_manager"]
        assert result["scaffold_configs"] == {"shell": {"security": "secure"}}


# ---------------------------------------------------------------------------
# profile_to_meta
# ---------------------------------------------------------------------------

class TestProfileToMeta:
    def test_returns_profile_meta(self) -> None:
        profile = {
            "id": "test-id",
            "name": "Test",
            "provider": "anthropic",
            "scaffold_profile_id": "default",
            "scaffolds": ["shell"],
            "created_at": 1_700_000_000_000,
            "updated_at": 1_700_000_001_000,
        }
        result = profile_to_meta(profile)
        assert isinstance(result, ProfileMeta)
        assert result.id == "test-id"
        assert result.name == "Test"
        assert result.provider == "anthropic"
        assert result.scaffold_profile_id == "default"
        assert result.scaffolds == ["shell"]
        assert result.created_at == 1_700_000_000_000
        assert result.updated_at == 1_700_000_001_000

    def test_falls_back_for_missing_fields(self) -> None:
        result = profile_to_meta({})
        assert isinstance(result, ProfileMeta)
        assert result.id == ""
        assert result.name == "(unnamed)"
        assert result.provider == "?"


# ---------------------------------------------------------------------------
# scaffold_profile_to_meta
# ---------------------------------------------------------------------------

class TestScaffoldProfileToMeta:
    def test_returns_scaffold_profile_meta(self) -> None:
        profile = {
            "id": "sp-id",
            "name": "My Scaffolds",
            "scaffolds": ["shell", "file_manager"],
            "instruction_profile_name": "My instructions",
            "created_at": 1_700_000_000_000,
            "updated_at": 1_700_000_001_000,
            "builtin": False,
        }
        result = scaffold_profile_to_meta(profile)
        assert isinstance(result, ScaffoldProfileMeta)
        assert result.id == "sp-id"
        assert result.name == "My Scaffolds"
        assert result.scaffolds == ["shell", "file_manager"]
        assert result.instruction_profile_name == "My instructions"
        assert result.builtin is False
