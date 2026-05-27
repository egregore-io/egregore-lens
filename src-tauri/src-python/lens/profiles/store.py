"""Filesystem-backed profile store primitives.

Profiles are stored as a small JSON settings file plus an editable markdown
instructions file. The bridge command layer composes these helpers into the
larger runtime/profile semantics.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from lens.profile_manager import (
    DEFAULT_PROFILE_MANAGER,
    ProfileManager,
)

PROFILE_MANAGER: ProfileManager = DEFAULT_PROFILE_MANAGER

LENS_DATA_HOME = PROFILE_MANAGER.lens_data_home
PROFILES_ROOT = PROFILE_MANAGER.profiles_root
SCAFFOLD_PROFILES_ROOT = PROFILE_MANAGER.scaffold_profiles_root
CURRENT_PROFILE_ROOT = PROFILE_MANAGER.current_profile_root
LENS_STATE_PATH = PROFILE_MANAGER.state_path

PROFILE_MANAGER.ensure_roots()

DEFAULT_PROFILE_ID = "default"
DEFAULT_SCAFFOLD_PROFILE_ID = "default"
DEFAULT_OVERSEER_PROFILE_ID = "overseer-default"


def _profile_dir(profile_id: str) -> Path:
    return PROFILE_MANAGER.profile_dir(profile_id)


def _profile_json_path(profile_id: str) -> Path:
    return PROFILE_MANAGER.profile_json_path(profile_id)


def _profile_instructions_path(profile_id: str) -> Path:
    return PROFILE_MANAGER.profile_instructions_path(profile_id)


def _current_profile_json_path() -> Path:
    return PROFILE_MANAGER.current_profile_json_path()


def _current_profile_instructions_path() -> Path:
    return PROFILE_MANAGER.current_profile_instructions_path()


def _scaffold_profile_path(profile_id: str) -> Path:
    return PROFILE_MANAGER.scaffold_profile_path(profile_id)


def _read_profile(profile_id: str) -> dict[str, Any] | None:
    """Load a saved profile, recombining profile.json and instructions.md."""
    return PROFILE_MANAGER.read_profile(profile_id)


def _read_profile_metadata(profile_id: str) -> dict[str, Any] | None:
    """Load profile.json only for list/index views."""
    return PROFILE_MANAGER.read_profile_metadata(profile_id)


def _write_profile(profile_id: str, data: dict[str, Any]) -> None:
    """Persist a saved profile, splitting instructions into markdown."""
    PROFILE_MANAGER.write_profile(profile_id, data)


def _read_profile_from_paths(json_path: Path, md_path: Path) -> dict[str, Any] | None:
    return PROFILE_MANAGER.read_profile_from_paths(json_path, md_path)


def _write_profile_to_paths(json_path: Path, md_path: Path, data: dict[str, Any]) -> None:
    PROFILE_MANAGER.write_profile_to_paths(json_path, md_path, data)


def _delete_profile_dir(profile_id: str) -> bool:
    return PROFILE_MANAGER.delete_profile_dir(profile_id)


def _read_state() -> dict[str, Any]:
    return PROFILE_MANAGER.read_state()


def _write_state(state: dict[str, Any]) -> None:
    PROFILE_MANAGER.write_state(state)
