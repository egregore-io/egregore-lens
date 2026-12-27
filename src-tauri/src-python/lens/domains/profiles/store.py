"""Appspaced profile access for Lens.

ProfileStore is the Lens bridge between product profile files and the
Egregore appspace profile projection. It owns paths and low-level persistence;
command services keep higher-level runtime policy.
"""

from __future__ import annotations

import logging
import shutil
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

import lens.appspace as appspace
from lens.domains.profiles.projection import (
    project_agent_profile_to_egregore,
    project_scaffold_profile_to_egregore,
)
from lens.domains.profiles.trace import profile_trace as _profile_trace
from lens.json_document_store import read_object, write_object

logger = logging.getLogger(__name__)


def _bundle_summary(data: dict | None) -> dict:
    if not isinstance(data, dict):
        return {}
    instructions = data.get("instructions")
    scaffolds = data.get("scaffolds")
    configs = data.get("scaffold_configs")
    return {
        "id": data.get("id"),
        "source_profile_id": data.get("source_profile_id"),
        "name": data.get("name"),
        "provider": data.get("provider"),
        "scaffold_profile_id": data.get("scaffold_profile_id"),
        "scaffold_count": len(scaffolds or []) if isinstance(scaffolds, list) else 0,
        "config_keys": sorted(configs.keys()) if isinstance(configs, dict) else [],
        "call_mode": data.get("call_mode"),
        "builtin": data.get("builtin"),
        "created_at": data.get("created_at"),
        "updated_at": data.get("updated_at"),
        "loaded_at": data.get("loaded_at"),
        "instruction_chars": len(instructions or "") if isinstance(instructions, str) else 0,
    }


def _timestamp(value: object) -> int:
    try:
        return int(value or 0)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0


@dataclass(frozen=True, slots=True)
class ProfileStorePaths:
    lens_data_home: Path
    profiles_root: Path
    scaffold_profiles_root: Path
    current_profile_root: Path
    state_path: Path
    egregore_root: Path
    sessions_root: Path


class ProfileStore:
    """Read/write Lens profiles through one appspaced access point."""

    def __init__(
        self,
        paths: ProfileStorePaths | None = None,
        *,
        sync_to_egregore: bool = True,
    ) -> None:
        self.paths = paths or ProfileStorePaths(
            lens_data_home=appspace.LENS_DATA_HOME,
            profiles_root=appspace.PROFILES_ROOT,
            scaffold_profiles_root=appspace.SCAFFOLD_PROFILES_ROOT,
            current_profile_root=appspace.CURRENT_PROFILE_ROOT,
            state_path=appspace.LENS_STATE_PATH,
            egregore_root=appspace.LENS_EGREGORE_ROOT,
            sessions_root=appspace.SESSIONS_ROOT,
        )
        self.sync_to_egregore = sync_to_egregore
        self._virtual_current_profile: dict | None = None
        # Decided once per start (not per call): when core settings projection is present at boot,
        # core owns state and legacy state.json stays strictly read-only as the rollback way back.
        self._core_active = self.read_core_settings_projection() is not None

    @classmethod
    def for_root(
        cls,
        root: str | Path,
        *,
        sync_to_egregore: bool = False,
    ) -> "ProfileStore":
        lens_root = Path(root).expanduser()
        return cls(
            ProfileStorePaths(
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
        _profile_trace(
            "store.ensure_roots",
            profiles_root=str(self.profiles_root),
            scaffold_profiles_root=str(self.scaffold_profiles_root),
            current_profile_root=str(self.current_profile_root),
            state_path=str(self.state_path),
            sync_to_egregore=self.sync_to_egregore,
        )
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
            _profile_trace("store.profile_ids", profiles_root=str(self.profiles_root), count=0)
            return []
        ids: list[str] = []
        for child in self.profiles_root.iterdir():
            if child.name.startswith("current:"):
                continue
            if child.is_dir() and (child / "profile.json").exists():
                ids.append(child.name)
        sorted_ids = sorted(ids)
        _profile_trace("store.profile_ids", profiles_root=str(self.profiles_root), count=len(sorted_ids), ids=sorted_ids)
        return sorted_ids

    def scaffold_profile_ids(self) -> list[str]:
        if not self.scaffold_profiles_root.exists():
            _profile_trace("store.scaffold_profile_ids", root=str(self.scaffold_profiles_root), count=0)
            return []
        ids = sorted(
            child.stem
            for child in self.scaffold_profiles_root.iterdir()
            if child.is_file() and child.suffix == ".json"
        )
        _profile_trace("store.scaffold_profile_ids", root=str(self.scaffold_profiles_root), count=len(ids), ids=ids)
        return ids

    def read_profile(self, profile_id: str) -> dict | None:
        if profile_id.startswith("current:"):
            data = self.read_current_profile()
            _profile_trace("store.read_profile.current_ref", requested_id=profile_id, found=data is not None, **_bundle_summary(data))
            return data
        data = self.read_profile_from_paths(
            self.profile_json_path(profile_id),
            self.profile_instructions_path(profile_id),
        )
        _profile_trace("store.read_profile", profile_id=profile_id, found=data is not None, **_bundle_summary(data))
        return data

    def read_profile_metadata(self, profile_id: str) -> dict | None:
        if profile_id.startswith("current:"):
            _profile_trace("store.read_profile_metadata.current_ref_ignored", profile_id=profile_id)
            return None
        path = self.profile_json_path(profile_id)
        if not path.exists():
            _profile_trace("store.read_profile_metadata.missing", profile_id=profile_id, path=str(path))
            return None
        data = read_object(path, malformed_policy="none", log_context="profiles.metadata")
        if data is None:
            return None
        data["id"] = profile_id
        data.setdefault("instructions", "")
        _profile_trace("store.read_profile_metadata", profile_id=profile_id, path=str(path), **_bundle_summary(data))
        return data

    def write_profile(
        self,
        profile_id: str,
        data: dict,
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
        _profile_trace(
            "store.write_profile.begin",
            profile_id=profile_id,
            sync=self._should_sync(sync_to_egregore),
            json_path=str(self.profile_json_path(profile_id)),
            instructions_path=str(self.profile_instructions_path(profile_id)),
            **_bundle_summary(payload),
        )
        self.write_profile_to_paths(
            self.profile_json_path(profile_id),
            self.profile_instructions_path(profile_id),
            payload,
        )
        if self._should_sync(sync_to_egregore):
            self.sync_agent_profile(profile_id, payload)
        _profile_trace("store.write_profile.done", profile_id=profile_id, sync=self._should_sync(sync_to_egregore))
        logger.info("[profiles] write agent profile complete id=%s", profile_id)

    def read_current_profile(self) -> dict | None:
        if self._virtual_current_profile is None:
            _profile_trace("store.read_current_profile", found=False)
            return None
        data = deepcopy(self._virtual_current_profile)
        _profile_trace("store.read_current_profile", found=True, **_bundle_summary(data))
        return data

    def write_current_profile(
        self,
        data: dict,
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
        _profile_trace("store.write_current_profile.begin", **_bundle_summary(data))
        self._virtual_current_profile = deepcopy(dict(data))
        _profile_trace("store.write_current_profile.done", **_bundle_summary(self._virtual_current_profile))
        logger.info("[profiles] write virtual current profile complete id=%s", data.get("id"))

    def current_profile_stale_for_source(
        self,
        source_profile_id: str,
        current: dict,
    ) -> bool:
        """Return true when the saved source preset changed after current loaded."""

        saved = self.read_profile(source_profile_id)
        if not isinstance(saved, dict):
            _profile_trace(
                "store.current_profile_stale_for_source",
                source_profile_id=source_profile_id,
                stale=False,
                reason="missing_saved",
            )
            return False
        saved_updated_at = _timestamp(saved.get("updated_at"))
        if saved_updated_at <= 0:
            return False
        current_loaded_at = _timestamp(current.get("loaded_at"))
        current_updated_at = _timestamp(current.get("updated_at"))
        stale = saved_updated_at > max(current_loaded_at, current_updated_at)
        _profile_trace(
            "store.current_profile_stale_for_source",
            source_profile_id=source_profile_id,
            stale=stale,
            saved_updated_at=saved_updated_at,
            current_loaded_at=current_loaded_at,
            current_updated_at=current_updated_at,
        )
        return stale

    def delete_profile_dir(self, profile_id: str) -> bool:
        if profile_id.startswith("current:"):
            _profile_trace("store.delete_profile_dir.current_ref_ignored", profile_id=profile_id)
            return False
        profile_dir = self.profile_dir(profile_id)
        if not profile_dir.exists():
            _profile_trace("store.delete_profile_dir.missing", profile_id=profile_id, path=str(profile_dir))
            return False
        _profile_trace("store.delete_profile_dir.begin", profile_id=profile_id, path=str(profile_dir))
        shutil.rmtree(profile_dir)
        _profile_trace("store.delete_profile_dir.done", profile_id=profile_id, path=str(profile_dir))
        return True

    def read_profile_from_paths(
        self,
        json_path: Path,
        md_path: Path,
    ) -> dict | None:
        if not json_path.exists():
            _profile_trace("store.read_profile_from_paths.missing", json_path=str(json_path), instructions_path=str(md_path))
            return None
        data = read_object(json_path, malformed_policy="none", log_context="profiles.profile")
        if data is None:
            return None
        if md_path.exists():
            try:
                data["instructions"] = md_path.read_text()
            except Exception:
                logger.exception("Failed to read profile instructions %s", md_path)
                data.setdefault("instructions", "")
        else:
            data.setdefault("instructions", "")
        _profile_trace("store.read_profile_from_paths", json_path=str(json_path), instructions_path=str(md_path), **_bundle_summary(data))
        return data

    def write_profile_to_paths(
        self,
        json_path: Path,
        md_path: Path,
        data: dict,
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
        _profile_trace(
            "store.write_profile_to_paths.begin",
            json_path=str(json_path),
            instructions_path=str(md_path),
            keys=sorted(payload.keys()),
            split_instruction_chars=len(instructions or ""),
            **_bundle_summary(data),
        )
        write_object(json_path, payload, sort_keys=False, newline=False)
        md_path.write_text(instructions or "")
        _profile_trace(
            "store.write_profile_to_paths.done",
            json_path=str(json_path),
            instructions_path=str(md_path),
            json_exists=json_path.exists(),
            instructions_exists=md_path.exists(),
        )
        logger.info(
            "[profiles] wrote split profile json=%s exists=%s instructions_exists=%s",
            json_path,
            json_path.exists(),
            md_path.exists(),
        )

    def read_scaffold_profile(self, profile_id: str) -> dict | None:
        path = self.scaffold_profile_path(profile_id)
        if not path.exists():
            _profile_trace("store.read_scaffold_profile.missing", profile_id=profile_id, path=str(path))
            return None
        data = read_object(path, malformed_policy="none", log_context="profiles.scaffold")
        if data is None:
            return None
        data["id"] = profile_id
        configs = data.get("scaffold_configs")
        _profile_trace(
            "store.read_scaffold_profile",
            profile_id=profile_id,
            path=str(path),
            name=data.get("name"),
            scaffold_count=len(data.get("scaffolds") or []),
            config_keys=sorted(configs.keys()) if isinstance(configs, dict) else [],
        )
        return data

    def write_scaffold_profile(
        self,
        profile_id: str,
        data: dict,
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
        configs = payload.get("scaffold_configs")
        _profile_trace(
            "store.write_scaffold_profile.begin",
            profile_id=profile_id,
            sync=self._should_sync(sync_to_egregore),
            path=str(self.scaffold_profile_path(profile_id)),
            name=payload.get("name"),
            scaffold_count=len(payload.get("scaffolds") or []),
            config_keys=sorted(configs.keys()) if isinstance(configs, dict) else [],
        )
        self.scaffold_profiles_root.mkdir(parents=True, exist_ok=True)
        write_object(self.scaffold_profile_path(profile_id), payload, sort_keys=False, newline=False)
        if self._should_sync(sync_to_egregore):
            self.sync_scaffold_profile(profile_id, payload)
        _profile_trace("store.write_scaffold_profile.done", profile_id=profile_id, sync=self._should_sync(sync_to_egregore))
        logger.info(
            "[profiles] write scaffold profile complete id=%s path=%s",
            profile_id,
            self.scaffold_profile_path(profile_id),
        )

    def delete_scaffold_profile(self, profile_id: str) -> bool:
        path = self.scaffold_profile_path(profile_id)
        if not path.exists():
            _profile_trace("store.delete_scaffold_profile.missing", profile_id=profile_id, path=str(path))
            return False
        _profile_trace("store.delete_scaffold_profile.begin", profile_id=profile_id, path=str(path))
        path.unlink()
        _profile_trace("store.delete_scaffold_profile.done", profile_id=profile_id, path=str(path))
        return True

    def read_core_settings_projection(self) -> dict | None:
        """Read authoritative non-secret settings/profile projection published by Electron core."""
        proj_path = self.lens_data_home / "core-settings.json"
        if not proj_path.exists():
            return None
        data = read_object(proj_path, default={}, malformed_policy="default", log_context="profiles.core_settings")
        if not isinstance(data, dict) or not data:
            return None
        expected_token = os.environ.get("LENS_CORE_BOOT_TOKEN", "").strip()
        if expected_token and data.get("bootToken") != expected_token:
            return None
        return data

    def read_state(self) -> dict:
        state = (
            read_object(self.state_path, default={}, malformed_policy="default", log_context="profiles.state")
            if self.state_path.exists()
            else {}
        )
        proj = self.read_core_settings_projection()
        if proj and isinstance(proj.get("activeProfileId"), str) and proj["activeProfileId"].strip():
            state = dict(state)
            state["active_profile_id"] = proj["activeProfileId"].strip()
        if not state:
            _profile_trace("store.read_state.missing", path=str(self.state_path))
            return {}
        _profile_trace(
            "store.read_state",
            path=str(self.state_path),
            keys=sorted(state.keys()),
            active_profile_id=state.get("active_profile_id"),
            active_scaffold_profile_id=state.get("active_scaffold_profile_id"),
        )
        return state

    def write_state(self, state: dict) -> None:
        if self._core_active:
            _profile_trace(
                "store.write_state.skipped_core_active",
                path=str(self.state_path),
                active_profile_id=state.get("active_profile_id"),
            )
            return
        _profile_trace(
            "store.write_state.begin",
            path=str(self.state_path),
            keys=sorted(state.keys()),
            active_profile_id=state.get("active_profile_id"),
            active_scaffold_profile_id=state.get("active_scaffold_profile_id"),
        )
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        write_object(self.state_path, state, sort_keys=False, newline=False)
        _profile_trace("store.write_state.done", path=str(self.state_path))

    def sync_agent_profile(self, profile_id: str, data: dict) -> None:
        logger.info(
            "[profiles] sync agent profile to egregore requested id=%s root=%s",
            profile_id,
            self.paths.egregore_root,
        )
        eg_profiles = self._egregore_profiles()
        projected = project_agent_profile_to_egregore(profile_id, data)
        provider_profile_id = projected.get("provider_profile")
        _profile_trace(
            "store.sync_agent_profile.projected",
            profile_id=profile_id,
            provider_profile=provider_profile_id,
            model=projected.get("model"),
            scaffold_profile=projected.get("scaffold_profile"),
            auxiliary_keys=sorted((projected.get("auxiliaries") or {}).keys()),
        )
        if isinstance(provider_profile_id, str) and provider_profile_id:
            try:
                eg_profiles.provider_profile.get(provider_profile_id)
                _profile_trace("store.sync_agent_profile.provider_exists", profile_id=profile_id, provider_profile=provider_profile_id)
            except FileNotFoundError:
                provider_payload: dict = {
                    "id": provider_profile_id,
                    "kind": "provider_profile",
                    "provider": provider_profile_id,
                }
                if projected.get("model"):
                    provider_payload["default_model"] = projected["model"]
                _profile_trace("store.sync_agent_profile.provider_create", profile_id=profile_id, provider_profile=provider_profile_id, model=projected.get("model"))
                eg_profiles.provider_profile.save(provider_payload)

        scaffold_profile_id = projected.get("scaffold_profile")
        if isinstance(scaffold_profile_id, str) and scaffold_profile_id:
            scaffold_profile = self.read_scaffold_profile(scaffold_profile_id)
            if scaffold_profile is not None:
                _profile_trace("store.sync_agent_profile.scaffold_sync", profile_id=profile_id, scaffold_profile=scaffold_profile_id)
                eg_profiles.scaffold_profile.save(
                    project_scaffold_profile_to_egregore(
                        scaffold_profile_id,
                        scaffold_profile,
                    )
                )

        eg_profiles.agent_profile.save(projected)
        _profile_trace("store.sync_agent_profile.done", profile_id=profile_id, provider_profile=provider_profile_id, scaffold_profile=scaffold_profile_id)
        logger.info("[profiles] sync agent profile to egregore complete id=%s", profile_id)

    def sync_scaffold_profile(self, profile_id: str, data: dict) -> None:
        logger.info(
            "[profiles] sync scaffold profile to egregore requested id=%s root=%s",
            profile_id,
            self.paths.egregore_root,
        )
        eg_profiles = self._egregore_profiles()
        _profile_trace(
            "store.sync_scaffold_profile.projected",
            profile_id=profile_id,
            root=str(self.paths.egregore_root),
            scaffold_count=len(data.get("scaffolds") or []),
        )
        eg_profiles.scaffold_profile.save(
            project_scaffold_profile_to_egregore(profile_id, data)
        )
        _profile_trace("store.sync_scaffold_profile.done", profile_id=profile_id)
        logger.info("[profiles] sync scaffold profile to egregore complete id=%s", profile_id)

    def _should_sync(self, override: bool | None) -> bool:
        return self.sync_to_egregore if override is None else bool(override)

    def _egregore_profiles(self) -> object:
        from egregore import appspace as egregore_appspace
        from egregore import profiles as eg_profiles

        egregore_appspace.init(
            appspace.APPSPACE_NAME,
            root=self.paths.egregore_root,
            sessions_root=self.paths.sessions_root,
        )
        _profile_trace(
            "store.egregore_profiles.bound",
            appspace=appspace.APPSPACE_NAME,
            egregore_root=str(self.paths.egregore_root),
            sessions_root=str(self.paths.sessions_root),
        )
        return eg_profiles


def sorted_profiles_by_updated_at(profiles: Iterable[dict]) -> list[dict]:
    return sorted(
        profiles,
        key=lambda profile: int(profile.get("updated_at") or 0),
        reverse=True,
    )
