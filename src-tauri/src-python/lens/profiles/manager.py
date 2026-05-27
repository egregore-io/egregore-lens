"""Appspaced profile access for Lens.

ProfileManager is the Lens bridge between product profile files and the
Egregore appspace profile projection. It owns paths and low-level persistence;
command shards keep higher-level runtime/session policy.
"""

from __future__ import annotations

import json
import logging
import shutil
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

import lens.appspace as appspace
from lens.profile_projection import (
    project_agent_profile_to_egregore,
    project_scaffold_profile_to_egregore,
)

logger = logging.getLogger(__name__)


def _timestamp(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


@dataclass(frozen=True, slots=True)
class ProfileManagerPaths:
    lens_data_home: Path
    profiles_root: Path
    scaffold_profiles_root: Path
    current_profile_root: Path
    state_path: Path
    egregore_root: Path
    sessions_root: Path


class ProfileManager:
    """Read/write Lens profiles through one appspaced access point."""

    def __init__(
        self,
        paths: ProfileManagerPaths | None = None,
        *,
        sync_to_egregore: bool = True,
    ) -> None:
        self.paths = paths or ProfileManagerPaths(
            lens_data_home=appspace.LENS_DATA_HOME,
            profiles_root=appspace.PROFILES_ROOT,
            scaffold_profiles_root=appspace.SCAFFOLD_PROFILES_ROOT,
            current_profile_root=appspace.CURRENT_PROFILE_ROOT,
            state_path=appspace.LENS_STATE_PATH,
            egregore_root=appspace.LENS_EGREGORE_ROOT,
            sessions_root=appspace.SESSIONS_ROOT,
        )
        self.sync_to_egregore = sync_to_egregore
        self._virtual_current_profile: dict[str, Any] | None = None

    @classmethod
    def for_root(
        cls,
        root: str | Path,
        *,
        sync_to_egregore: bool = False,
    ) -> "ProfileManager":
        lens_root = Path(root).expanduser()
        return cls(
            ProfileManagerPaths(
                lens_data_home=lens_root,
                profiles_root=lens_root / "profiles",
                scaffold_profiles_root=lens_root / "scaffold_profiles",
                current_profile_root=lens_root / "current",
                state_path=lens_root / "state.json",
                egregore_root=lens_root / "egregore",
                sessions_root=lens_root / "sessions",
            ),
            sync_to_egregore=sync_to_egregore,
        )

    @property
    def lens_data_home(self) -> Path:
        return self.paths.lens_data_home

    @property
    def profiles_root(self) -> Path:
        return self.paths.profiles_root

    @property
    def scaffold_profiles_root(self) -> Path:
        return self.paths.scaffold_profiles_root

    @property
    def current_profile_root(self) -> Path:
        return self.paths.current_profile_root

    @property
    def state_path(self) -> Path:
        return self.paths.state_path

    def ensure_roots(self) -> None:
        self.profiles_root.mkdir(parents=True, exist_ok=True)
        self.scaffold_profiles_root.mkdir(parents=True, exist_ok=True)
        self.cleanup_legacy_current_artifacts()

    def cleanup_legacy_current_artifacts(self) -> None:
        """Remove old on-disk current-profile artifacts.

        Current is virtual now. Keeping the old files around is dangerous
        because they look like a saved profile source but can contain stale
        scaffold settings.
        """

        for path in (
            self.current_profile_json_path(),
            self.current_profile_instructions_path(),
        ):
            if not path.exists():
                continue
            try:
                path.unlink()
                logger.info("[profiles] removed legacy current artifact %s", path)
            except Exception:
                logger.exception("Failed to remove legacy current artifact %s", path)
        try:
            if self.current_profile_root.exists() and not any(self.current_profile_root.iterdir()):
                self.current_profile_root.rmdir()
        except Exception:
            logger.exception("Failed to remove empty legacy current profile dir %s", self.current_profile_root)

        if not self.profiles_root.exists():
            return
        for child in self.profiles_root.iterdir():
            if not child.name.startswith("current:"):
                continue
            try:
                if child.is_dir():
                    shutil.rmtree(child)
                else:
                    child.unlink()
                logger.info("[profiles] removed leaked current profile artifact %s", child)
            except Exception:
                logger.exception("Failed to remove leaked current profile artifact %s", child)

    def profile_dir(self, profile_id: str) -> Path:
        return self.profiles_root / profile_id

    def profile_json_path(self, profile_id: str) -> Path:
        return self.profile_dir(profile_id) / "profile.json"

    def profile_instructions_path(self, profile_id: str) -> Path:
        return self.profile_dir(profile_id) / "instructions.md"

    def current_profile_json_path(self) -> Path:
        return self.current_profile_root / "profile.json"

    def current_profile_instructions_path(self) -> Path:
        return self.current_profile_root / "instructions.md"

    def scaffold_profile_path(self, profile_id: str) -> Path:
        return self.scaffold_profiles_root / f"{profile_id}.json"

    def profile_ids(self) -> list[str]:
        if not self.profiles_root.exists():
            return []
        ids: list[str] = []
        for child in self.profiles_root.iterdir():
            if child.name.startswith("current:"):
                continue
            if child.is_dir() and (child / "profile.json").exists():
                ids.append(child.name)
        return sorted(ids)

    def scaffold_profile_ids(self) -> list[str]:
        if not self.scaffold_profiles_root.exists():
            return []
        return sorted(
            child.stem
            for child in self.scaffold_profiles_root.iterdir()
            if child.is_file() and child.suffix == ".json"
        )

    def read_profile(self, profile_id: str) -> dict[str, Any] | None:
        if profile_id.startswith("current:"):
            return self.read_current_profile()
        return self.read_profile_from_paths(
            self.profile_json_path(profile_id),
            self.profile_instructions_path(profile_id),
        )

    def read_profile_metadata(self, profile_id: str) -> dict[str, Any] | None:
        if profile_id.startswith("current:"):
            return None
        path = self.profile_json_path(profile_id)
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text())
        except Exception:
            logger.exception("Failed to read profile metadata %s", path)
            return None
        if not isinstance(data, dict):
            logger.warning("Profile metadata %s was not an object", path)
            return None
        data["id"] = profile_id
        data.setdefault("instructions", "")
        return data

    def write_profile(
        self,
        profile_id: str,
        data: dict[str, Any],
        *,
        sync_to_egregore: bool | None = None,
    ) -> None:
        if profile_id.startswith("current:"):
            raise ValueError("current profiles are virtual and cannot be saved as profiles/current:*")
        logger.info(
            "[profiles] write agent profile requested id=%s sync=%s root=%s",
            profile_id,
            self._should_sync(sync_to_egregore),
            self.profiles_root,
        )
        payload = dict(data)
        payload["id"] = profile_id
        self.write_profile_to_paths(
            self.profile_json_path(profile_id),
            self.profile_instructions_path(profile_id),
            payload,
        )
        if self._should_sync(sync_to_egregore):
            self.sync_agent_profile(profile_id, payload)
        logger.info("[profiles] write agent profile complete id=%s", profile_id)

    def read_current_profile(self) -> dict[str, Any] | None:
        if self._virtual_current_profile is None:
            return None
        return deepcopy(self._virtual_current_profile)

    def write_current_profile(
        self,
        data: dict[str, Any],
    ) -> None:
        """Store Lens's current draft without creating a profile file.

        Current profiles are a virtual overlay on top of a saved source profile
        or a custom in-memory draft. Only explicit saved profiles are written to
        disk or mirrored into Egregore's appspaced profile namespaces.
        """

        logger.info(
            "[profiles] write virtual current profile requested id=%s source=%s",
            data.get("id"),
            data.get("source_profile_id"),
        )
        self._virtual_current_profile = deepcopy(dict(data))
        logger.info("[profiles] write virtual current profile complete id=%s", data.get("id"))

    def current_profile_stale_for_source(
        self,
        source_profile_id: str,
        current: dict[str, Any],
    ) -> bool:
        """Return true when the saved source preset changed after current loaded."""

        saved = self.read_profile(source_profile_id)
        if not isinstance(saved, dict):
            return False
        saved_updated_at = _timestamp(saved.get("updated_at"))
        if saved_updated_at <= 0:
            return False
        current_loaded_at = _timestamp(current.get("loaded_at"))
        current_updated_at = _timestamp(current.get("updated_at"))
        return saved_updated_at > max(current_loaded_at, current_updated_at)

    def delete_profile_dir(self, profile_id: str) -> bool:
        if profile_id.startswith("current:"):
            return False
        profile_dir = self.profile_dir(profile_id)
        if not profile_dir.exists():
            return False
        shutil.rmtree(profile_dir)
        return True

    def read_profile_from_paths(
        self,
        json_path: Path,
        md_path: Path,
    ) -> dict[str, Any] | None:
        if not json_path.exists():
            return None
        try:
            data = json.loads(json_path.read_text())
        except Exception:
            logger.exception("Failed to read profile json %s", json_path)
            return None
        if not isinstance(data, dict):
            logger.warning("Profile json %s was not an object", json_path)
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

    def write_profile_to_paths(
        self,
        json_path: Path,
        md_path: Path,
        data: dict[str, Any],
    ) -> None:
        json_path.parent.mkdir(parents=True, exist_ok=True)
        payload = dict(data)
        instructions = payload.pop("instructions", "")
        logger.info(
            "[profiles] writing split profile json=%s instructions=%s keys=%s instruction_chars=%d",
            json_path,
            md_path,
            sorted(payload.keys()),
            len(instructions or ""),
        )
        json_path.write_text(json.dumps(payload, indent=2))
        md_path.write_text(instructions or "")
        logger.info(
            "[profiles] wrote split profile json=%s exists=%s instructions_exists=%s",
            json_path,
            json_path.exists(),
            md_path.exists(),
        )

    def read_scaffold_profile(self, profile_id: str) -> dict[str, Any] | None:
        path = self.scaffold_profile_path(profile_id)
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text())
        except Exception:
            logger.exception("Failed to read scaffold profile %s", path)
            return None
        if not isinstance(data, dict):
            logger.warning("Scaffold profile %s was not an object", path)
            return None
        data["id"] = profile_id
        return data

    def write_scaffold_profile(
        self,
        profile_id: str,
        data: dict[str, Any],
        *,
        sync_to_egregore: bool | None = None,
    ) -> None:
        logger.info(
            "[profiles] write scaffold profile requested id=%s sync=%s root=%s",
            profile_id,
            self._should_sync(sync_to_egregore),
            self.scaffold_profiles_root,
        )
        payload = dict(data)
        payload["id"] = profile_id
        self.scaffold_profiles_root.mkdir(parents=True, exist_ok=True)
        self.scaffold_profile_path(profile_id).write_text(json.dumps(payload, indent=2))
        if self._should_sync(sync_to_egregore):
            self.sync_scaffold_profile(profile_id, payload)
        logger.info(
            "[profiles] write scaffold profile complete id=%s path=%s",
            profile_id,
            self.scaffold_profile_path(profile_id),
        )

    def delete_scaffold_profile(self, profile_id: str) -> bool:
        path = self.scaffold_profile_path(profile_id)
        if not path.exists():
            return False
        path.unlink()
        return True

    def read_state(self) -> dict[str, Any]:
        if not self.state_path.exists():
            return {}
        try:
            loaded = json.loads(self.state_path.read_text())
        except Exception:
            logger.exception("Failed to read lens state %s", self.state_path)
            return {}
        return loaded if isinstance(loaded, dict) else {}

    def write_state(self, state: dict[str, Any]) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(json.dumps(state, indent=2))

    def sync_agent_profile(self, profile_id: str, data: dict[str, Any]) -> None:
        logger.info(
            "[profiles] sync agent profile to egregore requested id=%s root=%s",
            profile_id,
            self.paths.egregore_root,
        )
        eg_profiles = self._egregore_profiles()
        projected = project_agent_profile_to_egregore(profile_id, data)
        provider_profile_id = projected.get("provider_profile")
        if isinstance(provider_profile_id, str) and provider_profile_id:
            try:
                eg_profiles.provider_profile.get(provider_profile_id)
            except FileNotFoundError:
                provider_payload: dict[str, Any] = {
                    "id": provider_profile_id,
                    "kind": "provider_profile",
                    "provider": provider_profile_id,
                }
                if projected.get("model"):
                    provider_payload["default_model"] = projected["model"]
                eg_profiles.provider_profile.save(provider_payload)

        scaffold_profile_id = projected.get("scaffold_profile")
        if isinstance(scaffold_profile_id, str) and scaffold_profile_id:
            scaffold_profile = self.read_scaffold_profile(scaffold_profile_id)
            if scaffold_profile is not None:
                eg_profiles.scaffold_profile.save(
                    project_scaffold_profile_to_egregore(
                        scaffold_profile_id,
                        scaffold_profile,
                    )
                )

        eg_profiles.agent_profile.save(projected)
        logger.info("[profiles] sync agent profile to egregore complete id=%s", profile_id)

    def sync_scaffold_profile(self, profile_id: str, data: dict[str, Any]) -> None:
        logger.info(
            "[profiles] sync scaffold profile to egregore requested id=%s root=%s",
            profile_id,
            self.paths.egregore_root,
        )
        eg_profiles = self._egregore_profiles()
        eg_profiles.scaffold_profile.save(
            project_scaffold_profile_to_egregore(profile_id, data)
        )
        logger.info("[profiles] sync scaffold profile to egregore complete id=%s", profile_id)

    def _should_sync(self, override: bool | None) -> bool:
        return self.sync_to_egregore if override is None else bool(override)

    def _egregore_profiles(self):
        from egregore import appspace as egregore_appspace
        from egregore import profiles as eg_profiles

        egregore_appspace.init(
            appspace.APPSPACE_NAME,
            root=self.paths.egregore_root,
            sessions_root=self.paths.sessions_root,
        )
        return eg_profiles


DEFAULT_PROFILE_MANAGER = ProfileManager()


def sorted_profiles_by_updated_at(profiles: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        profiles,
        key=lambda profile: int(profile.get("updated_at") or 0),
        reverse=True,
    )
