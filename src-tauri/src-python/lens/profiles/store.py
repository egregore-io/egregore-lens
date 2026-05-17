"""Filesystem-backed profile store primitives.

Profiles are stored as a small JSON settings file plus an editable markdown
instructions file. The bridge command layer composes these helpers into the
larger runtime/profile semantics.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

LENS_DATA_HOME = Path(
    os.environ.get("LENS_DATA_HOME")
    or os.environ.get("EGREGORE_LENS_DATA_HOME")
    or Path.home() / ".local" / "share" / "egregore-lens"
)

PROFILES_ROOT = LENS_DATA_HOME / "profiles"
PROFILES_ROOT.mkdir(parents=True, exist_ok=True)

SCAFFOLD_PROFILES_ROOT = LENS_DATA_HOME / "scaffold_profiles"
SCAFFOLD_PROFILES_ROOT.mkdir(parents=True, exist_ok=True)

CURRENT_PROFILE_ROOT = LENS_DATA_HOME / "current"
LENS_STATE_PATH = LENS_DATA_HOME / "state.json"

DEFAULT_PROFILE_ID = "default"
DEFAULT_SCAFFOLD_PROFILE_ID = "default"
DEFAULT_OVERSEER_PROFILE_ID = "overseer-default"


def _profile_dir(profile_id: str) -> Path:
    return PROFILES_ROOT / profile_id


def _profile_json_path(profile_id: str) -> Path:
    return _profile_dir(profile_id) / "profile.json"


def _profile_instructions_path(profile_id: str) -> Path:
    return _profile_dir(profile_id) / "instructions.md"


def _current_profile_json_path() -> Path:
    return CURRENT_PROFILE_ROOT / "profile.json"


def _current_profile_instructions_path() -> Path:
    return CURRENT_PROFILE_ROOT / "instructions.md"


def _scaffold_profile_path(profile_id: str) -> Path:
    return SCAFFOLD_PROFILES_ROOT / f"{profile_id}.json"


def _read_profile(profile_id: str) -> dict[str, Any] | None:
    """Load a saved profile, recombining profile.json and instructions.md."""
    return _read_profile_from_paths(
        _profile_json_path(profile_id),
        _profile_instructions_path(profile_id),
    )


def _write_profile(profile_id: str, data: dict[str, Any]) -> None:
    """Persist a saved profile, splitting instructions into markdown."""
    profile_dir = _profile_dir(profile_id)
    profile_dir.mkdir(parents=True, exist_ok=True)
    payload = dict(data)
    payload["id"] = profile_id
    _write_profile_to_paths(
        _profile_json_path(profile_id),
        _profile_instructions_path(profile_id),
        payload,
    )


def _read_profile_from_paths(json_path: Path, md_path: Path) -> dict[str, Any] | None:
    if not json_path.exists():
        return None
    try:
        data = json.loads(json_path.read_text())
    except Exception:
        logger.exception("Failed to read profile json %s", json_path)
        return None
    if md_path.exists():
        try:
            data["instructions"] = md_path.read_text()
        except Exception:
            logger.exception("Failed to read profile instructions %s", md_path)
            data.setdefault("instructions", "")
    else:
        data.setdefault("instructions", "")
    return data


def _write_profile_to_paths(json_path: Path, md_path: Path, data: dict[str, Any]) -> None:
    json_path.parent.mkdir(parents=True, exist_ok=True)
    payload = dict(data)
    instructions = payload.pop("instructions", "")
    json_path.write_text(json.dumps(payload, indent=2))
    md_path.write_text(instructions or "")


def _delete_profile_dir(profile_id: str) -> bool:
    pdir = _profile_dir(profile_id)
    if not pdir.exists():
        return False
    shutil.rmtree(pdir)
    return True


def _read_state() -> dict[str, Any]:
    if not LENS_STATE_PATH.exists():
        return {}
    try:
        return json.loads(LENS_STATE_PATH.read_text())
    except Exception:
        logger.exception("Failed to read lens state %s", LENS_STATE_PATH)
        return {}


def _write_state(state: dict[str, Any]) -> None:
    LENS_STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    LENS_STATE_PATH.write_text(json.dumps(state, indent=2))
