"""Assign an agent to a linked repo or folder, or clear it (C44).

``projects.set_workspace_owner {project_id, resource_id, link_id, name?}``
stores a USER STATEMENT on the project resource's metadata
(``metadata.assigned_agent``): "this agent works in this directory". It is
how the project page says who owns a worktree when no agent working
directory is known automatically.

- The resource must be a workspace resource (kind ``repo`` or ``folder``,
  not a host bookkeeping folder) of the project.
- ``link_id`` must be one of the project's runtime links with a source.
  Core storage never interprets link kinds (C35); the project page offers
  only the links its Fleet declares as members (the linked agents). The
  link's ``(kind, source, target_id)`` is copied as the stable identity, so
  the assignment survives the link being removed and added again, and reads
  as stale while no link of the project has that identity.
- ``name`` is the display name stored with it (trimmed, 1 to 80 code
  points, no control characters); absent, the link's ``metadata.label``,
  else its target id, bounded the same way.
- ``link_id: null`` clears it. The same assignment again, or clearing an
  absent one, is ``unchanged``: nothing is written and nothing is emitted.
- Other metadata keys are kept. One ``BEGIN IMMEDIATE`` transaction; one
  ``projects_changed {id, resource_updated}`` after a committed change.
"""
from __future__ import annotations

import time
import unicodedata
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _json_object,
    _json_object_text,
    _read_project,
    _validate_project_id,
)
from lens.domains.projects.folders import WORKSPACE_KINDS, _is_workspace_row
from lens.domains.projects.repo_branches import ASSIGNED_KEY, current_link_ids, owner_from_metadata
from lens.schemas.projects import ProjectWorkspaceOwnerResult, ProjectWorkspaceOwnerSetArgs
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

NAME_MAX = 80


def _display_name(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if any(unicodedata.category(char) == "Cc" for char in text):
        raise RuntimeError("agent name contains control characters")
    return text[:NAME_MAX]


def _fallback_name(label: Any, target_id: Any) -> str:
    """The link's label, else its target id, without control characters and bounded."""
    for candidate in (label, target_id):
        if isinstance(candidate, str):
            cleaned = "".join(char for char in candidate if unicodedata.category(char) != "Cc").strip()
            if cleaned:
                return cleaned[:NAME_MAX]
    return "agent"


async def set_workspace_owner_impl(
    body: ProjectWorkspaceOwnerSetArgs,
    app_handle: "AppHandle",
) -> ProjectWorkspaceOwnerResult:
    from lens.domains.projects.crud import _project_resource_from_row

    project_id = _validate_project_id(body.project_id)
    resource_id = body.resource_id.strip()
    link_id = None if body.link_id is None else body.link_id.strip()
    if link_id == "":
        raise RuntimeError("runtime link id cannot be empty")
    name = _display_name(body.name)
    if _read_project(project_id) is None:
        raise RuntimeError(f"project not found: {project_id}")
    status = "unchanged"
    with _connect_ui_cache_db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT kind, role, metadata_json FROM project_resources WHERE id = ? AND project_id = ?",
            (resource_id, project_id),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"project resource not found: {resource_id}")
        kind, role, metadata_json = str(row[0]), str(row[1] or ""), row[2]
        if kind not in WORKSPACE_KINDS:
            raise RuntimeError(f"resource is not a repo or folder: {resource_id}")
        if not _is_workspace_row(kind, role, metadata_json):
            raise RuntimeError(f"project resource not found: {resource_id}")
        metadata = _json_object(metadata_json)
        current = metadata.get(ASSIGNED_KEY)
        if link_id is None:
            if ASSIGNED_KEY in metadata:
                del metadata[ASSIGNED_KEY]
                status = "cleared"
        else:
            link = conn.execute(
                """
                SELECT kind, source, target_id, metadata_json
                FROM project_runtime_links
                WHERE id = ? AND project_id = ?
                """,
                (link_id, project_id),
            ).fetchone()
            if link is None:
                raise RuntimeError(f"runtime link not found: {link_id}")
            link_kind, source, target_id, link_metadata = link
            if source is None:
                raise RuntimeError(f"runtime link has no source: {link_id}")
            display = name or _fallback_name(_json_object(link_metadata).get("label"), target_id)
            value = {
                "link_kind": str(link_kind),
                "source": str(source),
                "target_id": str(target_id),
                "name": display,
            }
            same = isinstance(current, dict) and all(current.get(key) == item for key, item in value.items())
            if not same:
                metadata[ASSIGNED_KEY] = {**value, "assigned_at": int(time.time() * 1000)}
                status = "assigned"
        if status != "unchanged":
            now = time.time()
            conn.execute(
                "UPDATE project_resources SET metadata_json = ?, updated_at = ? WHERE id = ?",
                (_json_object_text(metadata), now, resource_id),
            )
            conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
        resource_row = conn.execute(
            """
            SELECT id, project_id, kind, label, uri, path,
                   external_source, external_id, role, trust_level,
                   metadata_json, created_at, updated_at
            FROM project_resources
            WHERE id = ?
            """,
            (resource_id,),
        ).fetchone()
        link_ids = current_link_ids(conn, project_id)
    if status != "unchanged":
        emit_change(app_handle, "projects_changed", {"id": project_id, "resource_updated": resource_id})
    resource = _project_resource_from_row(resource_row)
    return ProjectWorkspaceOwnerResult(
        status=status,
        resource=resource,
        assigned=owner_from_metadata(resource.metadata, link_ids),
    )
