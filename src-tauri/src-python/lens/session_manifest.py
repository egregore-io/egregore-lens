"""Durable per-session identity manifest."""

from __future__ import annotations

import json
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


MANIFEST_VERSION = 1
MANIFEST_FILENAME = "session_manifest.json"


@dataclass
class SessionManifest:
    session_id: str
    agent_id: str
    history_id: str
    version: int = MANIFEST_VERSION
    profile_snapshot_id: str | None = None
    profile_id: str | None = None
    current_cycle: int = 0
    total_input_tokens: int = 0
    total_output_tokens: int = 0
    total_tokens: int = 0
    scaffold_storage_root: str | None = None
    created_at_ms: int = field(default_factory=lambda: int(time.time() * 1000))
    updated_at_ms: int = field(default_factory=lambda: int(time.time() * 1000))

    @classmethod
    def create(
        cls,
        session_id: str,
        *,
        profile_id: str | None = None,
        profile_snapshot_id: str | None = None,
        scaffold_storage_root: str | None = None,
    ) -> "SessionManifest":
        return cls(
            session_id=session_id,
            agent_id=f"agent_{uuid.uuid4().hex}",
            # The history id defaults to the Lens session id so legacy
            # Egregore history/checkpoint paths stay addressable. The
            # important rebuild boundary is that callers stop assuming
            # agent_id and history_id are the same thing.
            history_id=session_id,
            profile_id=profile_id,
            profile_snapshot_id=profile_snapshot_id,
            scaffold_storage_root=scaffold_storage_root,
        )

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionManifest":
        return cls(
            version=int(data.get("version") or MANIFEST_VERSION),
            session_id=str(data["session_id"]),
            agent_id=str(data.get("agent_id") or f"agent_{uuid.uuid4().hex}"),
            history_id=str(data.get("history_id") or data["session_id"]),
            profile_snapshot_id=data.get("profile_snapshot_id"),
            profile_id=data.get("profile_id"),
            current_cycle=int(data.get("current_cycle") or 0),
            total_input_tokens=int(data.get("total_input_tokens") or 0),
            total_output_tokens=int(data.get("total_output_tokens") or 0),
            total_tokens=int(data.get("total_tokens") or 0),
            scaffold_storage_root=data.get("scaffold_storage_root"),
            created_at_ms=int(data.get("created_at_ms") or int(time.time() * 1000)),
            updated_at_ms=int(data.get("updated_at_ms") or int(time.time() * 1000)),
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def manifest_path(sessions_root: Path, session_id: str) -> Path:
    return sessions_root / session_id / MANIFEST_FILENAME


def load_manifest(sessions_root: Path, session_id: str) -> SessionManifest | None:
    path = manifest_path(sessions_root, session_id)
    if not path.exists():
        return None
    data = json.loads(path.read_text())
    if not isinstance(data, dict):
        raise ValueError(f"invalid session manifest: {path}")
    return SessionManifest.from_dict(data)


def save_manifest(sessions_root: Path, manifest: SessionManifest) -> SessionManifest:
    manifest.updated_at_ms = int(time.time() * 1000)
    path = manifest_path(sessions_root, manifest.session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(manifest.to_dict(), indent=2, sort_keys=True))
    return manifest


def ensure_manifest(
    sessions_root: Path,
    session_id: str,
    *,
    profile_id: str | None = None,
    profile_snapshot_id: str | None = None,
    scaffold_storage_root: str | None = None,
) -> SessionManifest:
    existing = load_manifest(sessions_root, session_id)
    if existing is not None:
        changed = False
        if profile_id and existing.profile_id != profile_id:
            existing.profile_id = profile_id
            changed = True
        if profile_snapshot_id and existing.profile_snapshot_id != profile_snapshot_id:
            existing.profile_snapshot_id = profile_snapshot_id
            changed = True
        if scaffold_storage_root and existing.scaffold_storage_root != scaffold_storage_root:
            existing.scaffold_storage_root = scaffold_storage_root
            changed = True
        return save_manifest(sessions_root, existing) if changed else existing

    manifest = SessionManifest.create(
        session_id,
        profile_id=profile_id,
        profile_snapshot_id=profile_snapshot_id,
        scaffold_storage_root=scaffold_storage_root,
    )
    return save_manifest(sessions_root, manifest)
