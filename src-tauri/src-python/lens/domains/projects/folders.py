"""Link a local directory to a project (C44 project workspace links).

One attach path for every place that links a folder or repo to a project
(the project page's Browse and typed path, the rail's "Add folder"). The
host, not the renderer, validates the path and decides the kind:

- the path must be absolute (no ``~`` expansion, no relative paths), with
  no control characters; surrounding whitespace is trimmed and the path is
  normalised (``os.path.normpath``: duplicate and trailing slashes, ``.`` and
  ``..`` segments) before it is checked or stored;
- it must exist and be a directory;
- a directory with a ``.git`` entry (a directory, or the file a git worktree
  has) is recorded as ``repo``, any other as ``folder``. Nothing else is read
  and no process is started;
- the same directory linked to the same project again (compared by
  ``os.path.realpath``, so a symlink or another spelling matches) returns the
  existing row as ``already_linked``: no write and no event. The same
  directory in another project is a separate link, and a folder inside or
  around a linked one is allowed (no nesting rule existed before);
- the trust level is the project's stored default resource trust.

The duplicate check and the insert run in one ``BEGIN IMMEDIATE``
transaction, and
``projects_changed`` is emitted only after a committed insert.
"""
from __future__ import annotations

import os
import time
import unicodedata
import uuid
from typing import TYPE_CHECKING

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import _json_object, _json_object_text, _read_project, _validate_project_id
from lens.schemas.projects import LinkProjectFolderArgs, LinkProjectFolderResult
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

WORKSPACE_KINDS = ("repo", "folder")
_INTERNAL_ROLES = ("internal", "session_internal")


def normalise_folder_path(raw: str) -> str:
    """The absolute, normalised path to check and store, or a ValueError."""
    text = raw.strip()
    if not text:
        raise ValueError("path cannot be empty")
    if any(unicodedata.category(char) == "Cc" for char in text):
        raise ValueError("path contains control characters")
    if not os.path.isabs(text):
        raise ValueError(f"path must be absolute: {text}")
    path = os.path.normpath(text)
    if not os.path.exists(path):
        raise ValueError(f"path does not exist: {path}")
    if not os.path.isdir(path):
        raise ValueError(f"path is not a directory: {path}")
    return path


def folder_kind(path: str) -> str:
    """``repo`` when the directory has a ``.git`` entry (directory or worktree file)."""
    return "repo" if os.path.lexists(os.path.join(path, ".git")) else "folder"


def _is_workspace_row(kind: str, role: str, metadata_json: str | None) -> bool:
    if kind not in WORKSPACE_KINDS or role in _INTERNAL_ROLES:
        return False
    return _json_object(metadata_json).get("lens_internal") is not True


async def link_project_folder_impl(
    body: LinkProjectFolderArgs,
    app_handle: "AppHandle",
) -> LinkProjectFolderResult:
    # Imported here: crud imports the schemas and helpers this module needs too.
    from lens.domains.projects.crud import _read_project_detail

    path = normalise_folder_path(body.path)
    project_id = _validate_project_id(body.project_id)
    real = os.path.realpath(path)
    kind = folder_kind(path)
    resource_id: str | None = None
    existing_id: str | None = None
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    with _connect_ui_cache_db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
            raise RuntimeError(f"project not found: {project_id}")
        rows = conn.execute(
            """
            SELECT id, kind, role, path, metadata_json
            FROM project_resources
            WHERE project_id = ? AND path IS NOT NULL
            ORDER BY created_at ASC, id ASC
            """,
            (project_id,),
        ).fetchall()
        for row_id, row_kind, row_role, row_path, row_metadata in rows:
            if not _is_workspace_row(str(row_kind), str(row_role or ""), row_metadata):
                continue
            if os.path.realpath(str(row_path)) == real:
                existing_id = str(row_id)
                break
        if existing_id is None:
            now = time.time()
            resource_id = uuid.uuid4().hex
            conn.execute(
                """
                INSERT INTO project_resources (
                    id, project_id, kind, label, uri, path,
                    external_source, external_id, role, trust_level,
                    metadata_json, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
                """,
                (
                    resource_id,
                    project_id,
                    kind,
                    os.path.basename(path) or path,
                    f"file://{path}",
                    path,
                    "supporting",
                    str(project.trust_policy.default_resource_trust or "ask"),
                    _json_object_text({}),
                    now,
                    now,
                ),
            )
            conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
    if resource_id is not None:
        emit_change(app_handle, "projects_changed", {"id": project_id, "resource_added": resource_id})
    detail = _read_project_detail(project_id)
    wanted = resource_id or existing_id
    resource = next(item for item in detail.resources if item.id == wanted)
    return LinkProjectFolderResult(
        status="linked" if resource_id is not None else "already_linked",
        resource=resource,
        detail=detail,
    )
