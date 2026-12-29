"""Shared internal helpers for the projects domain."""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import uuid
from contextlib import closing
from pathlib import Path
from typing import Any

from lens.appspace import LENS_DATA_HOME
from lens.schemas import Project, ProjectTrustPolicy
from lens.stores.scaffold_cache import UI_CACHE_DB_PATH, _connect_ui_cache_db, _ui_cache_file_key

logger = logging.getLogger(__name__)

_ENSURED_WORKSPACES_LOCK = threading.Lock()
_ENSURED_WORKSPACES: set[tuple[str, str, str, tuple[int, int]]] = set()
_ENSURED_WORKSPACES_MAX = 256

_PROJECT_INTERNAL_SUBDIRS = (
    "artifacts",
    "notes",
    "inbox",
    "plans",
    "reports",
    "docs",
    "ui",
    "scripts",
    "logs",
    # the project's own mock-ups, one `<topic>-mockups/` folder per topic.
    "mockups",
)


def _project_ms(value: Any) -> int:
    try:
        return int(float(value or 0) * 1000)
    except (TypeError, ValueError):
        return 0


def _json_object(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    if not value:
        return {}
    try:
        decoded = json.loads(str(value))
    except Exception:
        return {}
    return dict(decoded) if isinstance(decoded, dict) else {}


def _json_object_text(value: dict[str, Any] | None) -> str:
    return json.dumps(value or {}, separators=(",", ":"), sort_keys=True)


def _validate_project_id(project_id: str) -> str:
    cleaned = str(project_id or "").strip()
    if not cleaned or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,96}", cleaned):
        raise RuntimeError("invalid project id")
    return cleaned


def _normalize_project_name(name: str) -> str:
    return " ".join(str(name or "").split()).strip()


def _project_internal_workspace_dir(project_id: str) -> Path:
    return LENS_DATA_HOME / "projects" / _validate_project_id(project_id)


def _project_mockups_dir(project_id: str) -> Path:
    """the project's mock-ups root, ``<project internal workspace>/mockups``."""
    return _project_internal_workspace_dir(project_id) / "mockups"


def _ensure_project_internal_workspace(project_id: str, name: str) -> None:
    """Create the Lens-owned project home and attach it as an internal resource."""
    project_id = _validate_project_id(project_id)
    project_dir = _project_internal_workspace_dir(project_id)
    project_name = _normalize_project_name(name) or "Project"
    db_key = _ui_cache_file_key(UI_CACHE_DB_PATH)
    cache_key = (project_id, str(project_dir), project_name, db_key) if db_key is not None else None
    if cache_key is not None:
        with _ENSURED_WORKSPACES_LOCK:
            already = cache_key in _ENSURED_WORKSPACES
        if already and project_dir.is_dir():
            return
    try:
        project_dir.mkdir(parents=True, exist_ok=True)
        for child in _PROJECT_INTERNAL_SUBDIRS:
            (project_dir / child).mkdir(exist_ok=True)
    except Exception:
        logger.exception(
            "[projects] failed to create internal workspace for %s at %s",
            project_id,
            project_dir,
        )
        raise

    # Every project home has its own ordinary .git repository on by default.
    # A missing or failing git binary must never block project creation or open.
    try:
        from lens.domains.projects.project_git import ensure_project_git_repo

        ensure_project_git_repo(project_dir)
    except Exception:
        logger.warning(
            "[projects] failed to initialize git repository for %s at %s",
            project_id,
            project_dir,
            exc_info=True,
        )

    now = time.time()
    path_text = str(project_dir.resolve(strict=False))
    uri = project_dir.resolve(strict=False).as_uri()
    label = f"{project_name} home"
    metadata = {
        "lens_internal": True,
        "purpose": "project_workspace",
        "project_name": project_name,
        "subdirs": list(_PROJECT_INTERNAL_SUBDIRS),
    }
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            existing = conn.execute(
                """
                SELECT id, label, uri, path, role, trust_level, metadata_json
                FROM project_resources
                WHERE project_id = ?
                  AND (path = ? OR (kind = 'folder' AND role = 'internal'))
                ORDER BY created_at ASC
                LIMIT 1
                """,
                (project_id, path_text),
            ).fetchone()
            if existing is None:
                conn.execute(
                    """
                    INSERT INTO project_resources (
                        id,
                        project_id,
                        kind,
                        label,
                        uri,
                        path,
                        role,
                        trust_level,
                        metadata_json,
                        created_at,
                        updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        uuid.uuid4().hex,
                        project_id,
                        "folder",
                        label,
                        uri,
                        path_text,
                        "internal",
                        "trusted",
                        _json_object_text(metadata),
                        now,
                        now,
                    ),
                )
                conn.execute(
                    "UPDATE projects SET updated_at = ? WHERE id = ?",
                    (now, project_id),
                )
            else:
                (
                    existing_id,
                    existing_label,
                    existing_uri,
                    existing_path,
                    existing_role,
                    existing_trust,
                    existing_metadata_json,
                ) = existing
                if (
                    str(existing_label or "") == label
                    and str(existing_uri or "") == uri
                    and str(existing_path or "") == path_text
                    and str(existing_role or "") == "internal"
                    and str(existing_trust or "") == "trusted"
                    and _json_object(existing_metadata_json) == metadata
                ):
                    if cache_key is not None:
                        with _ENSURED_WORKSPACES_LOCK:
                            if len(_ENSURED_WORKSPACES) >= _ENSURED_WORKSPACES_MAX:
                                _ENSURED_WORKSPACES.clear()
                            _ENSURED_WORKSPACES.add(cache_key)
                    return
                conn.execute(
                    """
                    UPDATE project_resources
                    SET
                        label = ?,
                        uri = ?,
                        path = ?,
                        role = 'internal',
                        trust_level = 'trusted',
                        metadata_json = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        label,
                        uri,
                        path_text,
                        _json_object_text(metadata),
                        now,
                        str(existing_id),
                    ),
                )
        if cache_key is not None:
            with _ENSURED_WORKSPACES_LOCK:
                if len(_ENSURED_WORKSPACES) >= _ENSURED_WORKSPACES_MAX:
                    _ENSURED_WORKSPACES.clear()
                _ENSURED_WORKSPACES.add(cache_key)
    except Exception:
        logger.exception(
            "[projects] failed to attach internal workspace resource for %s",
            project_id,
        )
        raise


_PROJECT_FIELDS = (
    "id, name, created_at, updated_at, description, status, status_revision, color, icon, "
    "purpose, instructions, default_profile_id, default_scaffold_profile_id, trust_policy_json, metadata_json"
)


_CORE_PROJECTION_LOCK = threading.Lock()
_CORE_PROJECTION_CACHE: tuple[tuple[int, int] | None, dict[str, dict[str, Any]]] = (None, {})


def _read_core_projects_projection() -> dict[str, dict[str, Any]]:
    """Read authoritative basic-unit fields published by Electron's core projects host."""
    global _CORE_PROJECTION_CACHE
    path = LENS_DATA_HOME / "core-projects.json"
    try:
        st = path.stat()
    except OSError:
        return {}
    key = (st.st_mtime_ns, st.st_size)
    with _CORE_PROJECTION_LOCK:
        if _CORE_PROJECTION_CACHE[0] == key:
            return _CORE_PROJECTION_CACHE[1]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        expected_token = os.environ.get("LENS_CORE_BOOT_TOKEN", "").strip()
        if expected_token and (not isinstance(raw, dict) or raw.get("bootToken") != expected_token):
            return {}
        items = raw.get("projects") if isinstance(raw, dict) else None
        by_id: dict[str, dict[str, Any]] = {}
        if isinstance(items, list):
            for entry in items:
                if isinstance(entry, dict) and isinstance(entry.get("id"), str):
                    by_id[entry["id"]] = entry
    except Exception:
        return {}
    with _CORE_PROJECTION_LOCK:
        _CORE_PROJECTION_CACHE = (key, by_id)
    return by_id


def _apply_core_overlay(project: Project) -> Project:
    core = _read_core_projects_projection().get(project.id)
    if not core:
        return project
    meta = dict(project.metadata or {})
    if core.get("folder"):
        meta["folder"] = str(core["folder"])
    if isinstance(core.get("enabledPlugins"), list):
        meta["enabledPlugins"] = [str(p) for p in core["enabledPlugins"]]
    if isinstance(core.get("members"), list):
        meta["members"] = list(core["members"])
    return project.model_copy(
        update={
            "name": str(core.get("name") or project.name),
            "icon": str(core["picture"]) if core.get("picture") else project.icon,
            "updated_at": max(project.updated_at, int(core.get("updatedAt") or 0)),
            "metadata": meta,
        }
    )


def _project_from_row(row: Any) -> Project:
    (
        project_id,
        name,
        created_at,
        updated_at,
        description,
        status,
        status_revision,
        color,
        icon,
        purpose,
        instructions,
        default_profile_id,
        default_scaffold_profile_id,
        trust_policy_json,
        metadata_json,
    ) = row
    project = Project(
        id=str(project_id),
        name=str(name),
        description=str(description or ""),
        status=str(status or "active"),
        status_revision=int(status_revision),
        color=str(color) if color else None,
        icon=str(icon) if icon else None,
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        purpose=str(purpose or ""),
        instructions=str(instructions or ""),
        default_profile_id=str(default_profile_id) if default_profile_id else None,
        default_scaffold_profile_id=(
            str(default_scaffold_profile_id)
            if default_scaffold_profile_id
            else None
        ),
        trust_policy=ProjectTrustPolicy(**_json_object(trust_policy_json)),
        metadata=_json_object(metadata_json),
    )
    return _apply_core_overlay(project)


def _read_project(project_id: str) -> Project | None:
    project_id = _validate_project_id(project_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            row = conn.execute(
                f"SELECT {_PROJECT_FIELDS} FROM projects WHERE id = ?",
                (project_id,),
            ).fetchone()
    except Exception:
        logger.exception("[projects] failed to read project %s", project_id)
        raise
    if row is not None:
        return _project_from_row(row)
    core = _read_core_projects_projection().get(project_id)
    if not core:
        return None
    meta: dict[str, Any] = {}
    if core.get("folder"):
        meta["folder"] = str(core["folder"])
    if isinstance(core.get("enabledPlugins"), list):
        meta["enabledPlugins"] = [str(p) for p in core["enabledPlugins"]]
    if isinstance(core.get("members"), list):
        meta["members"] = list(core["members"])
    return Project(
        id=project_id,
        name=str(core.get("name") or "Project"),
        description="",
        status="active",
        status_revision=0,
        color=None,
        icon=str(core["picture"]) if core.get("picture") else None,
        created_at=int(core.get("createdAt") or 0),
        updated_at=int(core.get("updatedAt") or 0),
        purpose="",
        instructions="",
        default_profile_id=None,
        default_scaffold_profile_id=None,
        trust_policy=ProjectTrustPolicy(),
        metadata=meta,
    )
