"""Project CRUD and resource management implementations.

Portable helpers — no runtime/session_manager coupling.
session_id access via self.store.get("current_session_id") at the command layer.
"""
from __future__ import annotations

import json
import logging
import math
import re
import time
import unicodedata
import uuid
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.stores.comments_moved import discussions_moved, remember_relink
from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _PROJECT_FIELDS,
    _ensure_project_internal_workspace,
    _json_object,
    _json_object_text,
    _normalize_project_name,
    _project_from_row,
    _project_ms,
    _read_project,
    _validate_project_id,
)
from lens.schemas import (
    AddProjectResourceArgs,
    AddProjectRuntimeLinkArgs,
    AddScopedProjectRuntimeLinkArgs,
    CreateProjectArgs,
    GetProjectArgs,
    Project,
    ProjectDetail,
    ProjectListResult,
    ProjectManagerPromotion,
    ProjectMeta,
    ProjectResource,
    ProjectResourceRelation,
    ProjectRuntimeLink,
    ProjectRuntimeLinkOwner,
    ProjectRuntimeLinkReceipt,
    ProjectWorkLink,
    RelinkProjectRuntimeLinkArgs,
    RelinkProjectRuntimeLinkResult,
    RemoveProjectResourceArgs,
    RemoveProjectRuntimeLinkArgs,
    RemoveScopedProjectRuntimeLinkArgs,
    SetSessionProjectArgs,
    UpdateProjectArgs,
    UpdateProjectResourceArgs,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db, _validate_cache_session_id

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Row deserializers
# ---------------------------------------------------------------------------

def _project_resource_from_row(row: Any) -> ProjectResource:
    (
        resource_id,
        project_id,
        kind,
        label,
        uri,
        path,
        external_source,
        external_id,
        role,
        trust_level,
        metadata_json,
        created_at,
        updated_at,
    ) = row
    return ProjectResource(
        id=str(resource_id),
        project_id=str(project_id),
        kind=str(kind),
        label=str(label),
        uri=str(uri),
        path=str(path) if path else None,
        external_source=str(external_source) if external_source else None,
        external_id=str(external_id) if external_id else None,
        role=str(role or "supporting"),
        trust_level=str(trust_level or "ask"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
    )


def _project_resource_relation_from_row(row: Any) -> ProjectResourceRelation:
    (relation_id, project_id, from_resource_id, to_resource_id, relation, metadata_json, created_at) = row
    return ProjectResourceRelation(
        id=str(relation_id),
        project_id=str(project_id),
        from_resource_id=str(from_resource_id),
        to_resource_id=str(to_resource_id),
        relation=str(relation),
        created_at=_project_ms(created_at),
        metadata=_json_object(metadata_json),
    )


_RUNTIME_LINK_COLUMNS = (
    "id, project_id, kind, source, target_id, role, metadata_json, "
    "created_at, updated_at, provider_id, integration_id"
)


def _project_runtime_link_from_row(row: Any) -> ProjectRuntimeLink:
    (
        link_id,
        project_id,
        kind,
        source,
        target_id,
        role,
        metadata_json,
        created_at,
        updated_at,
        provider_id,
        integration_id,
    ) = row
    return ProjectRuntimeLink(
        id=str(link_id),
        project_id=str(project_id),
        kind=str(kind),
        source=None if source is None else str(source),
        target_id=str(target_id),
        role=str(role or "related"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
        provider_id=None if provider_id is None else str(provider_id),
        integration_id=None if integration_id is None else str(integration_id),
    )


def _project_work_link_from_row(row: Any) -> ProjectWorkLink:
    (link_id, project_id, source, target_id, role, metadata_json, created_at, updated_at) = row
    return ProjectWorkLink(
        id=str(link_id),
        project_id=str(project_id),
        source=str(source),
        target_id=str(target_id),
        role=str(role or "task"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
    )


# ---------------------------------------------------------------------------
# Internal readers
# ---------------------------------------------------------------------------

def _extract_project_appearance(metadata_json: Any) -> dict[str, Any] | None:
    if not metadata_json or not isinstance(metadata_json, str):
        return None
    try:
        meta = json.loads(metadata_json)
    except ValueError:
        return None
    if not isinstance(meta, dict):
        return None
    appearance = meta.get("appearance")
    return appearance if isinstance(appearance, dict) else None


def _read_projects_list() -> list[ProjectMeta]:
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            rows = conn.execute(
                """
                SELECT
                    p.id,
                    p.name,
                    p.created_at,
                    p.updated_at,
                    p.description,
                    p.status,
                    p.status_revision,
                    p.color,
                    p.icon,
                    p.metadata_json,
                    COUNT(s.session_id) AS session_count
                FROM projects p
                LEFT JOIN session_ui s
                    ON s.project_id = p.id
                    AND s.archived_at IS NULL
                GROUP BY
                    p.id, p.name, p.created_at, p.updated_at,
                    p.description, p.status, p.status_revision, p.color, p.icon, p.metadata_json
                ORDER BY p.updated_at DESC, p.name COLLATE NOCASE ASC
                """
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to list projects")
        return []
    return [
        ProjectMeta(
            id=str(project_id),
            name=str(name),
            created_at=int(float(created_at) * 1000),
            updated_at=int(float(updated_at) * 1000),
            session_count=int(session_count or 0),
            description=str(description or ""),
            status=str(status or "active"),
            status_revision=int(status_revision),
            color=str(color) if color else None,
            icon=str(icon) if icon else None,
            appearance=_extract_project_appearance(metadata_json),
        )
        for (
            project_id,
            name,
            created_at,
            updated_at,
            description,
            status,
            status_revision,
            color,
            icon,
            metadata_json,
            session_count,
        ) in rows
    ]


def _read_project_resources(project_id: str) -> list[ProjectResource]:
    project_id = _validate_project_id(project_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            rows = conn.execute(
                """
                SELECT id, project_id, kind, label, uri, path,
                       external_source, external_id, role, trust_level,
                       metadata_json, created_at, updated_at
                FROM project_resources
                WHERE project_id = ?
                ORDER BY role ASC, kind ASC, label COLLATE NOCASE ASC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read resources for %s", project_id)
        raise
    return [_project_resource_from_row(row) for row in rows]


def _read_project_resource_relations(project_id: str) -> list[ProjectResourceRelation]:
    project_id = _validate_project_id(project_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            rows = conn.execute(
                """
                SELECT id, project_id, from_resource_id, to_resource_id,
                       relation, metadata_json, created_at
                FROM project_resource_relations
                WHERE project_id = ?
                ORDER BY created_at DESC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read resource relations for %s", project_id)
        raise
    return [_project_resource_relation_from_row(row) for row in rows]


def _read_project_runtime_links(project_id: str) -> list[ProjectRuntimeLink]:
    project_id = _validate_project_id(project_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            rows = conn.execute(
                f"""
                SELECT {_RUNTIME_LINK_COLUMNS}
                FROM project_runtime_links
                WHERE project_id = ?
                ORDER BY updated_at DESC, id ASC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read runtime links for %s", project_id)
        raise
    return [_project_runtime_link_from_row(row) for row in rows]


def _read_project_work_links(project_id: str) -> list[ProjectWorkLink]:
    project_id = _validate_project_id(project_id)
    try:
        with closing(_connect_ui_cache_db()) as conn, conn:
            rows = conn.execute(
                """
                SELECT id, project_id, source, target_id, role,
                       metadata_json, created_at, updated_at
                FROM project_work_links
                WHERE project_id = ?
                ORDER BY updated_at DESC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read work links for %s", project_id)
        raise
    return [_project_work_link_from_row(row) for row in rows]


def _read_project_detail(project_id: str) -> ProjectDetail:
    project_id = _validate_project_id(project_id)
    with closing(_connect_ui_cache_db()) as conn, conn:
        row = conn.execute(
            f"SELECT {_PROJECT_FIELDS} FROM projects WHERE id = ?",
            (project_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"project not found: {project_id}")
        project = _project_from_row(row)

    _ensure_project_internal_workspace(project.id, project.name)

    with closing(_connect_ui_cache_db()) as conn, conn:
        res_rows = conn.execute(
            """
            SELECT id, project_id, kind, label, uri, path,
                   external_source, external_id, role, trust_level,
                   metadata_json, created_at, updated_at
            FROM project_resources
            WHERE project_id = ?
            ORDER BY role ASC, kind ASC, label COLLATE NOCASE ASC
            """,
            (project.id,),
        ).fetchall()
        rel_rows = conn.execute(
            """
            SELECT id, project_id, from_resource_id, to_resource_id,
                   relation, metadata_json, created_at
            FROM project_resource_relations
            WHERE project_id = ?
            ORDER BY created_at DESC
            """,
            (project.id,),
        ).fetchall()
        rt_rows = conn.execute(
            f"""
            SELECT {_RUNTIME_LINK_COLUMNS}
            FROM project_runtime_links
            WHERE project_id = ?
            ORDER BY updated_at DESC, id ASC
            """,
            (project.id,),
        ).fetchall()
        wl_rows = conn.execute(
            """
            SELECT id, project_id, source, target_id, role,
                   metadata_json, created_at, updated_at
            FROM project_work_links
            WHERE project_id = ?
            ORDER BY updated_at DESC
            """,
            (project.id,),
        ).fetchall()
    return ProjectDetail(
        project=project,
        resources=[_project_resource_from_row(r) for r in res_rows],
        resource_relations=[_project_resource_relation_from_row(r) for r in rel_rows],
        runtime_links=[_project_runtime_link_from_row(r) for r in rt_rows],
        work_links=[_project_work_link_from_row(r) for r in wl_rows],
        sessions=[],  # session list deferred (needs session_manager / appspace)
    )


# ---------------------------------------------------------------------------
# CRUD implementations
# ---------------------------------------------------------------------------

async def list_projects_impl(
    app_handle: "AppHandle",
) -> ProjectListResult:
    from lens.stores.blocking import run_blocking

    return ProjectListResult(projects=await run_blocking(_read_projects_list))


async def create_project_impl(
    body: CreateProjectArgs,
    app_handle: "AppHandle",
) -> Project:
    name = _normalize_project_name(body.name)
    if not name:
        raise RuntimeError("project name cannot be empty")
    project_id = uuid.uuid4().hex
    now = time.time()
    with closing(_connect_ui_cache_db()) as conn, conn:
        # SQLite's unique NOCASE index only folds ASCII. Serialize the
        # Unicode check with insertion, including legacy and archived names.
        conn.execute("BEGIN IMMEDIATE")
        if any(_normalize_project_name(row[0]).casefold() == name.casefold()
               for row in conn.execute("SELECT name FROM projects")):
            raise RuntimeError(f'Project "{name}" already exists.')
        conn.execute(
            """
            INSERT INTO projects (
                id, name, created_at, updated_at,
                description, status,
                purpose, instructions, color, icon,
                trust_policy_json, metadata_json
            )
            VALUES (?, ?, ?, ?, '', 'active', ?, '', ?, ?, '{}', ?)
            """,
            (project_id, name, now, now, body.purpose.strip(), body.color, body.icon,
             _json_object_text({"cover": body.cover} if body.cover else {})),
        )
    _ensure_project_internal_workspace(project_id, name)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError("project creation failed")
    emit_change(app_handle, "projects_changed", {"id": project_id, "created": True})
    return project


async def get_project_impl(
    body: GetProjectArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    from lens.stores.blocking import run_blocking

    return await run_blocking(lambda: _read_project_detail(body.project_id))


async def update_project_impl(
    body: UpdateProjectArgs,
    app_handle: "AppHandle",
) -> Project:
    project_id = _validate_project_id(body.project_id)
    now = time.time()
    fields: list[str] = ["updated_at = ?"]
    values: list[Any] = [now]

    if body.name is not None:
        name = _normalize_project_name(body.name)
        if not name:
            raise RuntimeError("project name cannot be empty")
        fields.append("name = ?")
        values.append(name)
    if body.description is not None:
        fields.append("description = ?")
        values.append(str(body.description))
    if body.status is not None:
        fields.extend(("status = ?", "status_revision = status_revision + 1"))
        values.append(str(body.status))
    if body.color is not None:
        fields.append("color = ?")
        values.append(str(body.color) if body.color else None)
    if body.icon is not None:
        fields.append("icon = ?")
        values.append(str(body.icon) if body.icon else None)
    if body.purpose is not None:
        fields.append("purpose = ?")
        values.append(str(body.purpose))
    if body.instructions is not None:
        fields.append("instructions = ?")
        values.append(str(body.instructions))
    if body.default_profile_id is not None:
        fields.append("default_profile_id = ?")
        values.append(str(body.default_profile_id) if body.default_profile_id else None)
    if body.default_scaffold_profile_id is not None:
        fields.append("default_scaffold_profile_id = ?")
        values.append(str(body.default_scaffold_profile_id) if body.default_scaffold_profile_id else None)
    if body.trust_policy is not None:
        fields.append("trust_policy_json = ?")
        values.append(_json_object_text(body.trust_policy.model_dump()))
    if body.metadata is not None:
        fields.append("metadata_json = ?")
        values.append(_json_object_text(body.metadata))

    where = "id = ?"
    values.append(project_id)
    if body.expected_status_revision is not None:
        where += " AND status_revision = ?"
        values.append(body.expected_status_revision)
    with closing(_connect_ui_cache_db()) as conn, conn:
        if body.expected_metadata is not None:
            # Compare the logical snapshot, then tie the UPDATE to the exact stored
            # value. Existing databases can have different JSON key ordering.
            current = conn.execute("SELECT metadata_json FROM projects WHERE id = ?", (project_id,)).fetchone()
            if current is None or _json_object_text(_json_object(current[0])) != _json_object_text(body.expected_metadata):
                raise RuntimeError("The project settings changed. Reopen them before saving.")
            where += " AND metadata_json IS ?"
            values.append(current[0])
        # The predicate, transition and returned revision all belong to this write.
        row = conn.execute(
            f"UPDATE projects SET {', '.join(fields)} WHERE {where} RETURNING {_PROJECT_FIELDS}",
            values,
        ).fetchone()
        if row is None:
            if body.expected_metadata is not None:
                raise RuntimeError("The project settings changed. Reopen them before saving.")
            if body.expected_status_revision is not None:
                raise RuntimeError("The project status changed. Review its current status and try again.")
            raise RuntimeError(f"project not found: {project_id}")
        updated = _project_from_row(row)
    emit_change(app_handle, "projects_changed", {"id": project_id, "updated": True})
    return updated


# ---------------------------------------------------------------------------
# Resource management
# ---------------------------------------------------------------------------

async def add_project_resource_impl(
    body: AddProjectResourceArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    project_id = _validate_project_id(body.project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    now = time.time()
    resource_id = uuid.uuid4().hex
    path_text = str(body.path) if body.path else None
    with closing(_connect_ui_cache_db()) as conn, conn:
        conn.execute(
            """
            INSERT INTO project_resources (
                id, project_id, kind, label, uri, path,
                external_source, external_id, role, trust_level,
                metadata_json, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                resource_id,
                project_id,
                str(body.kind),
                str(body.label),
                str(body.uri),
                path_text,
                str(body.external_source) if body.external_source else None,
                str(body.external_id) if body.external_id else None,
                str(body.role or "supporting"),
                str(body.trust_level or "ask"),
                _json_object_text(body.metadata or {}),
                now,
                now,
            ),
        )
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
    emit_change(app_handle, "projects_changed", {"id": project_id, "resource_added": resource_id})
    return _read_project_detail(project_id)


async def update_project_resource_impl(
    body: UpdateProjectResourceArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    resource_id = str(body.resource_id or "").strip()
    if not resource_id:
        raise RuntimeError("resource_id cannot be empty")
    now = time.time()
    fields: list[str] = ["updated_at = ?"]
    values: list[Any] = [now]

    if body.kind is not None:
        fields.append("kind = ?")
        values.append(str(body.kind))
    if body.label is not None:
        fields.append("label = ?")
        values.append(str(body.label))
    if body.uri is not None:
        fields.append("uri = ?")
        values.append(str(body.uri))
    if body.path is not None:
        fields.append("path = ?")
        values.append(str(body.path) if body.path else None)
    if body.external_source is not None:
        fields.append("external_source = ?")
        values.append(str(body.external_source) if body.external_source else None)
    if body.external_id is not None:
        fields.append("external_id = ?")
        values.append(str(body.external_id) if body.external_id else None)
    if body.role is not None:
        fields.append("role = ?")
        values.append(str(body.role))
    if body.trust_level is not None:
        fields.append("trust_level = ?")
        values.append(str(body.trust_level))
    if body.metadata is not None:
        fields.append("metadata_json = ?")
        values.append(_json_object_text(body.metadata))

    values.append(resource_id)
    with closing(_connect_ui_cache_db()) as conn, conn:
        row = conn.execute(
            "SELECT project_id FROM project_resources WHERE id = ?",
            (resource_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"project resource not found: {resource_id}")
        project_id: str = str(row[0])
        conn.execute(
            f"UPDATE project_resources SET {', '.join(fields)} WHERE id = ?",
            values,
        )
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
    emit_change(app_handle, "projects_changed", {"id": project_id, "resource_updated": resource_id})
    return _read_project_detail(project_id)


async def remove_project_resource_impl(
    body: RemoveProjectResourceArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    resource_id = str(body.resource_id or "").strip()
    if not resource_id:
        raise RuntimeError("resource_id cannot be empty")
    now = time.time()
    with closing(_connect_ui_cache_db()) as conn, conn:
        row = conn.execute(
            "SELECT project_id FROM project_resources WHERE id = ?",
            (resource_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"project resource not found: {resource_id}")
        project_id: str = str(row[0])
        conn.execute("DELETE FROM project_resources WHERE id = ?", (resource_id,))
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
    emit_change(app_handle, "projects_changed", {"id": project_id, "resource_removed": resource_id})
    return _read_project_detail(project_id)


# ---------------------------------------------------------------------------
# Runtime links
#
# Core storage is generic: it never interprets kind, source or target_id.
# The provider that owns a kind validates its own targets.
#
# Identity of a scoped link: (project_id, kind, source, target_id), enforced
# by the partial unique index idx_project_runtime_links_identity. Legacy rows
# (source NULL) are outside that identity and are never rewritten here.
#
# Two write paths share one write core and one delete core:
#   trusted (Projects host): rows it creates are unstamped (owner NULL); it may
#     remove any row of the project, stamped or legacy, by (project_id, id).
#   scoped (one provider integration): new rows are stamped with the owner;
#     it may only update or remove rows carrying the same owner.
# ---------------------------------------------------------------------------

_RUNTIME_LINK_TOKEN_RULE = "[a-z0-9][a-z0-9._-]{0,63}"
_RUNTIME_LINK_TOKEN = re.compile(_RUNTIME_LINK_TOKEN_RULE)
_RUNTIME_LINK_LOCATOR_MAX = 512
_RUNTIME_LINK_ID_MAX = 128
_RUNTIME_LINK_METADATA_MAX_KEYS = 32
_RUNTIME_LINK_METADATA_KEY_MAX = 64
_RUNTIME_LINK_METADATA_MAX_BYTES = 4096
_RUNTIME_LINK_METADATA_TYPES = (str, int, float, bool, type(None))
# Ownership is host-stamped in its own columns; metadata may not mimic it.
_RUNTIME_LINK_OWNER_KEYS = frozenset(
    {"provider_id", "integration_id", "providerId", "integrationId"}
)


class ProjectRuntimeLinkConflictError(RuntimeError):
    """A scoped add hit an identity this integration does not own.

    Raised when the existing row belongs to another owner or is unstamped.
    Nothing is written. The message does not name the existing owner.
    """

    code = "runtime_link_owner_conflict"

    def __init__(self) -> None:
        super().__init__(
            "project runtime link conflict: this identity is already linked "
            "and is not owned by this integration"
        )


def _has_control_character(value: str) -> bool:
    # Unicode category Cc: U+0000-U+001F and U+007F-U+009F.
    return any(unicodedata.category(ch) == "Cc" for ch in value)


def _runtime_link_token(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _RUNTIME_LINK_TOKEN.fullmatch(value):
        raise RuntimeError(f"invalid {label}: must match {_RUNTIME_LINK_TOKEN_RULE}")
    return value


def _runtime_link_locator(value: Any, field: str) -> str:
    """Validate an opaque locator (``source`` or ``target_id``) and return it verbatim.

    Structural rule only: at least one non-whitespace character, at most 512
    Unicode code points, and no Cc control characters. It is never trimmed,
    case-folded, normalised or truncated (``localhost`` and ``127.0.0.1``
    stay distinct, ports are kept as given). There is no secret detection:
    a locator is not a credential and not proof of authorization, and
    callers must never put tokens, cookies or other secrets in it.
    """
    text = value if isinstance(value, str) else ""
    if not text.strip():
        raise RuntimeError(f"runtime link {field} cannot be empty")
    if len(text) > _RUNTIME_LINK_LOCATOR_MAX:
        raise RuntimeError(
            f"runtime link {field} exceeds {_RUNTIME_LINK_LOCATOR_MAX} characters"
        )
    if _has_control_character(text):
        raise RuntimeError(f"runtime link {field} contains control characters")
    return text


def _runtime_link_metadata_json(value: dict[str, Any]) -> str:
    """Flat primitive map (the action-item rule) with explicit bounds."""
    if len(value) > _RUNTIME_LINK_METADATA_MAX_KEYS:
        raise RuntimeError(
            f"runtime link metadata exceeds {_RUNTIME_LINK_METADATA_MAX_KEYS} keys"
        )
    for key, item in value.items():
        if (
            not isinstance(key, str)
            or not key
            or len(key) > _RUNTIME_LINK_METADATA_KEY_MAX
            or _has_control_character(key)
        ):
            raise RuntimeError(
                "runtime link metadata keys must be "
                f"1-{_RUNTIME_LINK_METADATA_KEY_MAX} characters without control characters"
            )
        if key in _RUNTIME_LINK_OWNER_KEYS:
            raise RuntimeError("runtime link metadata cannot carry owner fields")
        if type(item) not in _RUNTIME_LINK_METADATA_TYPES:
            raise RuntimeError("runtime link metadata values must be primitive")
        if type(item) is float and not math.isfinite(item):
            raise RuntimeError("runtime link metadata numbers must be finite")
    text = _json_object_text(value)
    if len(text.encode("utf-8")) > _RUNTIME_LINK_METADATA_MAX_BYTES:
        raise RuntimeError(
            f"runtime link metadata exceeds {_RUNTIME_LINK_METADATA_MAX_BYTES} bytes"
        )
    return text


def _runtime_link_owner(owner: ProjectRuntimeLinkOwner) -> tuple[str, str]:
    return (
        _runtime_link_token(owner.provider_id, "runtime link owner provider_id"),
        _runtime_link_token(owner.integration_id, "runtime link owner integration_id"),
    )


def _runtime_link_id(value: Any) -> str:
    link_id = str(value or "").strip()
    if not link_id:
        raise RuntimeError("link_id cannot be empty")
    if len(link_id) > _RUNTIME_LINK_ID_MAX or _has_control_character(link_id):
        raise RuntimeError("invalid link_id")
    return link_id


def _runtime_link_receipt(link: ProjectRuntimeLink) -> ProjectRuntimeLinkReceipt:
    return ProjectRuntimeLinkReceipt(
        id=link.id,
        kind=link.kind,
        source=link.source or "",
        targetId=link.target_id,
        role=link.role,
        createdAt=link.created_at,
        updatedAt=link.updated_at,
    )


def _write_runtime_link(
    body: AddProjectRuntimeLinkArgs,
    owner: tuple[str, str] | None,
) -> ProjectRuntimeLink:
    """Insert or refresh one link inside a single committed write transaction.

    Duplicate rule, on an identical (project_id, kind, source, target_id):
    the existing row keeps its id and created_at; updated_at is refreshed;
    role and metadata are replaced only when the request supplies them
    (not None) and are left unchanged when omitted. Owner columns are never
    changed by a duplicate add.

    ``owner is None`` is the trusted path: a new row is unstamped. With an
    owner, a new row is stamped, and a collision with a row that has another
    owner or no owner raises ProjectRuntimeLinkConflictError with no write.
    """
    project_id = _validate_project_id(body.project_id)
    kind = _runtime_link_token(body.kind, "runtime link kind")
    source = _runtime_link_locator(body.source, "source")
    target_id = _runtime_link_locator(body.target_id, "target_id")
    role = None if body.role is None else _runtime_link_token(body.role, "runtime link role")
    metadata_json = (
        None if body.metadata is None else _runtime_link_metadata_json(body.metadata)
    )
    now = time.time()
    with closing(_connect_ui_cache_db()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
            raise RuntimeError(f"project not found: {project_id}")
        existing = conn.execute(
            """
            SELECT id, provider_id, integration_id
            FROM project_runtime_links
            WHERE project_id = ? AND kind = ? AND source = ? AND target_id = ?
            """,
            (project_id, kind, source, target_id),
        ).fetchone()
        if existing is None:
            link_id = uuid.uuid4().hex
            conn.execute(
                f"""
                INSERT INTO project_runtime_links ({_RUNTIME_LINK_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    link_id,
                    project_id,
                    kind,
                    source,
                    target_id,
                    role if role is not None else "related",
                    metadata_json if metadata_json is not None else "{}",
                    now,
                    now,
                    owner[0] if owner else None,
                    owner[1] if owner else None,
                ),
            )
        else:
            link_id = str(existing[0])
            if owner is not None and (existing[1], existing[2]) != owner:
                raise ProjectRuntimeLinkConflictError()
            conn.execute(
                """
                UPDATE project_runtime_links
                SET updated_at = ?,
                    role = COALESCE(?, role),
                    metadata_json = COALESCE(?, metadata_json)
                WHERE id = ?
                """,
                (now, role, metadata_json, link_id),
            )
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
        row = conn.execute(
            f"SELECT {_RUNTIME_LINK_COLUMNS} FROM project_runtime_links WHERE id = ?",
            (link_id,),
        ).fetchone()
    return _project_runtime_link_from_row(row)


def _delete_runtime_link(
    body: RemoveProjectRuntimeLinkArgs | RemoveScopedProjectRuntimeLinkArgs,
    owner: tuple[str, str] | None,
    promotion: ProjectManagerPromotion | None = None,
) -> tuple[ProjectRuntimeLink, dict[str, Any] | None]:
    """Delete one link scoped by project and, for the scoped path, by owner.

    Any miss (other project, other owner, unstamped or legacy row on the
    scoped path, unknown id) reads as the same not-found error. The trusted
    path additionally reports an unknown project as "project not found".

    The project manager designation (C41) is integrated here, once, for both
    paths: in the same transaction, after the row is found and before it is
    deleted, ``apply_runtime_link_removal`` promotes or unsets the project
    manager when this link is it. ``promotion`` is trusted-host evidence and
    only the trusted path may pass it; the scoped path always unsets. Returns
    the removed link and the designation change for the caller's one
    after-commit event (``None`` when the designation did not change).

    Reply capabilities (C39) are revoked here too, once, for both paths. The
    order inside the one transaction: find and authorise the row (the scoped
    not-found stays indistinguishable), prove the capabilities table (absent
    or exact; anything else refuses before any write), the project manager
    step, revoke the link's issued capabilities (``target_deleted``), delete,
    timestamp, commit. After commit the revoked credential files are tidied,
    best effort: a failure there is logged and never changes the committed
    remove or suppresses its one event.
    """
    from lens.domains.comments import capabilities as reply_capabilities
    from lens.domains.projects.project_manager import (
        apply_runtime_link_removal,
        validated_promotion,
    )

    if owner is not None and promotion is not None:
        raise RuntimeError(
            "the scoped runtime link path cannot carry project manager promotion evidence"
        )
    project_id = _validate_project_id(body.project_id)
    link_id = _runtime_link_id(body.link_id)
    checked_promotion = validated_promotion(promotion)
    now = time.time()
    with closing(_connect_ui_cache_db()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        if owner is None:
            if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
                raise RuntimeError(f"project not found: {project_id}")
            row = conn.execute(
                f"""
                SELECT {_RUNTIME_LINK_COLUMNS} FROM project_runtime_links
                WHERE id = ? AND project_id = ?
                """,
                (link_id, project_id),
            ).fetchone()
        else:
            row = conn.execute(
                f"""
                SELECT {_RUNTIME_LINK_COLUMNS} FROM project_runtime_links
                WHERE id = ? AND project_id = ? AND provider_id = ? AND integration_id = ?
                """,
                (link_id, project_id, owner[0], owner[1]),
            ).fetchone()
        if row is None:
            raise RuntimeError(f"project runtime link not found: {link_id}")
        link = _project_runtime_link_from_row(row)
        capabilities_present = reply_capabilities.runtime_link_revocation_proof(conn)
        project_manager = apply_runtime_link_removal(
            conn, project_id, link_id, checked_promotion, now
        )
        revoked: list[str] = []
        if capabilities_present:
            revoked = reply_capabilities.revoke_capabilities_for_runtime_link(
                conn,
                link_id=link.id,
                project_id=link.project_id,
                kind=link.kind,
                source=link.source,
                target_id=link.target_id,
            )
        conn.execute("DELETE FROM project_runtime_links WHERE id = ?", (link_id,))
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
    _tidy_revoked_credentials(reply_capabilities, revoked)
    return link, project_manager


def _tidy_revoked_credentials(reply_capabilities: Any, request_ids: list[str]) -> None:
    """After commit: unlink revoked credential files, best effort. Tidying
    only (reconciliation removes what is left); logged with a count and the
    error class, never a request id, path or credential."""
    if not request_ids:
        return
    try:
        reply_capabilities.tidy_credentials(request_ids)
    except Exception as exc:  # noqa: BLE001 - a committed remove stays committed
        logger.warning(
            "[projects] could not tidy %d revoked reply credential file(s) after removing a"
            " runtime link (%s)",
            len(request_ids),
            type(exc).__name__,
        )


def _runtime_link_removed_payload(
    link: ProjectRuntimeLink, project_manager: dict[str, Any] | None
) -> dict[str, Any]:
    payload: dict[str, Any] = {"id": link.project_id, "runtime_link_removed": link.id}
    if project_manager is not None:
        payload["project_manager"] = project_manager
    return payload


async def add_project_runtime_link_impl(
    body: AddProjectRuntimeLinkArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    """Trusted Projects path: add an unstamped link (see _write_runtime_link
    for the duplicate rule). Emits projects_changed after commit."""
    link = _write_runtime_link(body, owner=None)
    emit_change(app_handle, "projects_changed", {"id": link.project_id, "runtime_link_added": link.id})
    return _read_project_detail(link.project_id)


async def remove_project_runtime_link_impl(
    body: RemoveProjectRuntimeLinkArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    """Trusted Projects path: remove any link of the project by (project_id, id).

    ``body.promotion`` (optional) is the host's evidence for promoting R[0],
    the first remaining eligible link on the stored source, when this link is
    the project manager (C41). One
    ``projects_changed`` after commit, carrying ``project_manager`` when the
    designation changed.
    """
    link, project_manager = _delete_runtime_link(body, owner=None, promotion=body.promotion)
    emit_change(app_handle, "projects_changed", _runtime_link_removed_payload(link, project_manager))
    return _read_project_detail(link.project_id)


async def add_scoped_project_runtime_link_impl(
    body: AddScopedProjectRuntimeLinkArgs,
    app_handle: "AppHandle",
) -> ProjectRuntimeLinkReceipt:
    """Scoped provider path: add a link stamped with ``body.owner``.

    Same-owner duplicates follow the duplicate rule; a collision with another
    owner's row or an unstamped row raises ProjectRuntimeLinkConflictError
    and writes nothing. Returns a bounded receipt, not the project detail.
    """
    owner = _runtime_link_owner(body.owner)
    link = _write_runtime_link(body, owner=owner)
    emit_change(app_handle, "projects_changed", {"id": link.project_id, "runtime_link_added": link.id})
    return _runtime_link_receipt(link)


async def remove_scoped_project_runtime_link_impl(
    body: RemoveScopedProjectRuntimeLinkArgs,
    app_handle: "AppHandle",
) -> ProjectRuntimeLinkReceipt:
    """Scoped provider path: remove only when project_id, id and owner all match.

    No promotion evidence on this path: removing the project manager's link
    here leaves it unset (C41).
    """
    owner = _runtime_link_owner(body.owner)
    link, project_manager = _delete_runtime_link(body, owner=owner)
    emit_change(app_handle, "projects_changed", _runtime_link_removed_payload(link, project_manager))
    return _runtime_link_receipt(link)


async def relink_project_runtime_link_impl(
    body: RelinkProjectRuntimeLinkArgs,
    app_handle: "AppHandle",
) -> RelinkProjectRuntimeLinkResult:
    """Heal a runtime link's ``target_id`` in place when an agent relaunched under a new id.

    Preserves ``link_id``, ``role``, ``metadata_json``, and ``project_manager.link_row_id``.
    Also updates matching ``file_owners`` rows and migrates active ``comment_thread_recipients``
    on open threads via tombstone+insert when no active row for ``new_target_id`` exists yet.
    No-ops cleanly if the link changed concurrently or ``new_target_id`` is already linked.
    """
    project_id = _validate_project_id(body.project_id)
    link_id = _runtime_link_id(body.link_id)
    expected_target_id = _runtime_link_locator(body.expected_target_id, "expected_target_id")
    new_target_id = _runtime_link_locator(body.new_target_id, "new_target_id")
    if expected_target_id == new_target_id:
        return RelinkProjectRuntimeLinkResult(updated=False, link=None)
    now = time.time()
    updated_link: ProjectRuntimeLink | None = None
    manager_event: dict[str, Any] | None = None
    with closing(_connect_ui_cache_db()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            f"SELECT {_RUNTIME_LINK_COLUMNS} FROM project_runtime_links WHERE id = ? AND project_id = ?",
            (link_id, project_id),
        ).fetchone()
        if row is None or str(row[4]) != expected_target_id or row[3] is None:
            return RelinkProjectRuntimeLinkResult(updated=False, link=None)
        kind = str(row[2])
        source = str(row[3])
        collision = conn.execute(
            """
            SELECT 1 FROM project_runtime_links
            WHERE project_id = ? AND kind = ? AND source = ? AND target_id = ? AND id <> ?
            LIMIT 1
            """,
            (project_id, kind, source, new_target_id, link_id),
        ).fetchone()
        if collision is not None:
            return RelinkProjectRuntimeLinkResult(updated=False, link=None)
        tables = {
            str(r[0])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
        }
        pm_update: tuple[int, int] | None = None
        if "project_manager" in tables:
            pm_row = conn.execute(
                """
                SELECT link_row_id, link_kind, link_source, link_target_id, revision
                FROM project_manager
                WHERE project_id = ?
                """,
                (project_id,),
            ).fetchone()
            current_rev = int(pm_row[4]) if pm_row is not None else 0
            if (
                body.expected_manager_revision is not None
                and current_rev != int(body.expected_manager_revision)
            ):
                return RelinkProjectRuntimeLinkResult(updated=False, link=None)
            if pm_row is not None and pm_row[0] is not None and str(pm_row[0]) == link_id:
                pm_identity = (
                    None if pm_row[1] is None else str(pm_row[1]),
                    None if pm_row[2] is None else str(pm_row[2]),
                    None if pm_row[3] is None else str(pm_row[3]),
                )
                if pm_identity != (kind, source, expected_target_id):
                    # Designated manager row does not match this exact link identity; refuse
                    # rather than leaving a dangling or overwritten manager reference (L7).
                    return RelinkProjectRuntimeLinkResult(updated=False, link=None)
                pm_update = (current_rev, current_rev + 1)
        conn.execute(
            "UPDATE project_runtime_links SET target_id = ?, updated_at = ? WHERE id = ?",
            (new_target_id, now, link_id),
        )
        if pm_update is not None:
            prev_rev, next_rev = pm_update
            cur = conn.execute(
                """
                UPDATE project_manager
                SET link_target_id = ?, revision = ?, updated_at = ?
                WHERE project_id = ? AND link_row_id = ? AND link_kind = ?
                  AND link_source = ? AND link_target_id = ? AND revision = ?
                """,
                (new_target_id, next_rev, now, project_id, link_id, kind, source, expected_target_id, prev_rev),
            )
            if cur.rowcount != 1:
                raise RuntimeError("project manager changed concurrently during relink")
            manager_event = {"change": "relinked", "revision": next_rev}
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now, project_id))
        # In Nexus the host changes the owners of files and the recipients.
        moved = discussions_moved(conn)
        if moved:
            remember_relink(conn, project_id=project_id, kind=kind, source=source,
                            former=expected_target_id, next_target=new_target_id)
        if "file_owners" in tables and not moved:
            conn.execute(
                """
                UPDATE file_owners
                SET recipient_target_id = ?, updated_at = ?
                WHERE project_id = ? AND recipient_kind = ? AND recipient_source = ?
                  AND recipient_target_id = ?
                """,
                (new_target_id, now, project_id, kind, source, expected_target_id),
            )
        if "comment_thread_recipients" in tables and "comment_threads" in tables and not moved:
            active_rows = conn.execute(
                """
                SELECT r.id, r.thread_id
                FROM comment_thread_recipients r
                JOIN comment_threads t ON t.id = r.thread_id
                WHERE t.state = 'open'
                  AND r.project_id = ? AND r.kind = ? AND r.source = ? AND r.target_id = ?
                  AND r.removed_at IS NULL
                """,
                (project_id, kind, source, expected_target_id),
            ).fetchall()
            for old_row_id, thread_id in active_rows:
                conn.execute(
                    "UPDATE comment_thread_recipients SET removed_at = ? WHERE id = ?",
                    (now, str(old_row_id)),
                )
                already = conn.execute(
                    """
                    SELECT 1 FROM comment_thread_recipients
                    WHERE thread_id = ? AND project_id = ? AND kind = ? AND source = ?
                      AND target_id = ? AND removed_at IS NULL
                    LIMIT 1
                    """,
                    (str(thread_id), project_id, kind, source, new_target_id),
                ).fetchone()
                if already is None:
                    conn.execute(
                        """
                        INSERT INTO comment_thread_recipients (
                            id, thread_id, project_id, kind, source, target_id, added_at, removed_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
                        """,
                        (uuid.uuid4().hex, str(thread_id), project_id, kind, source, new_target_id, now),
                    )
        refreshed = conn.execute(
            f"SELECT {_RUNTIME_LINK_COLUMNS} FROM project_runtime_links WHERE id = ?",
            (link_id,),
        ).fetchone()
        updated_link = _project_runtime_link_from_row(refreshed) if refreshed is not None else None
    if updated_link is not None:
        payload: dict[str, Any] = {
            "id": updated_link.project_id,
            "runtime_link_relinked": updated_link.id,
        }
        if manager_event is not None:
            payload["project_manager"] = manager_event
        emit_change(app_handle, "projects_changed", payload)
    return RelinkProjectRuntimeLinkResult(updated=updated_link is not None, link=updated_link)


# ---------------------------------------------------------------------------
# Session-project association
# ---------------------------------------------------------------------------

async def set_session_project_impl(
    body: SetSessionProjectArgs,
    app_handle: "AppHandle",
) -> bool:
    session_id = _validate_cache_session_id(body.session_id)
    project_id = _validate_project_id(body.project_id) if body.project_id else None
    now = time.time()
    title = str(body.project_name or "New session").strip() or "New session"
    with closing(_connect_ui_cache_db()) as conn, conn:
        if project_id is not None:
            exists = conn.execute(
                "SELECT 1 FROM projects WHERE id = ?", (project_id,)
            ).fetchone()
            if exists is None:
                raise RuntimeError(f"project not found: {project_id}")
        conn.execute(
            """
            INSERT INTO session_ui (
                session_id, title, title_source, project_id, created_at, updated_at
            )
            VALUES (?, ?, 'placeholder', ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
                project_id = excluded.project_id,
                updated_at = excluded.updated_at
            """,
            (session_id, title, project_id, now, now),
        )
        if project_id is not None:
            conn.execute(
                "UPDATE projects SET updated_at = ? WHERE id = ?",
                (now, project_id),
            )
    emit_change(app_handle, "projects_changed", {
        "session_id": session_id,
        "project_id": project_id,
        "session_project_set": True,
    })
    return True
