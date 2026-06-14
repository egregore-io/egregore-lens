"""Project CRUD and resource management implementations.

Portable helpers — no runtime/session_manager coupling.
session_id access via self.store.get("current_session_id") at the command layer.
"""
from __future__ import annotations

import logging
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _json_object,
    _json_object_text,
    _normalize_project_name,
    _project_from_row,
    _project_ms,
    _read_project,
    _validate_project_id,
)
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import (
    AddProjectResourceArgs,
    CreateProjectArgs,
    GetProjectArgs,
    Project,
    ProjectDetail,
    ProjectListResult,
    ProjectMeta,
    ProjectResource,
    ProjectResourceRelation,
    ProjectRuntimeLink,
    ProjectWorkLink,
    RemoveProjectResourceArgs,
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


def _project_runtime_link_from_row(row: Any) -> ProjectRuntimeLink:
    (link_id, project_id, kind, target_id, role, metadata_json, created_at, updated_at) = row
    return ProjectRuntimeLink(
        id=str(link_id),
        project_id=str(project_id),
        kind=str(kind),
        target_id=str(target_id),
        role=str(role or "related"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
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

def _read_projects_list() -> list[ProjectMeta]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    p.id,
                    p.name,
                    p.created_at,
                    p.updated_at,
                    p.description,
                    p.status,
                    p.color,
                    p.icon,
                    COUNT(s.session_id) AS session_count
                FROM projects p
                LEFT JOIN session_ui s
                    ON s.project_id = p.id
                    AND s.archived_at IS NULL
                GROUP BY
                    p.id, p.name, p.created_at, p.updated_at,
                    p.description, p.status, p.color, p.icon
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
            color=str(color) if color else None,
            icon=str(icon) if icon else None,
        )
        for (project_id, name, created_at, updated_at, description, status, color, icon, session_count) in rows
    ]


def _read_project_resources(project_id: str) -> list[ProjectResource]:
    project_id = _validate_project_id(project_id)
    try:
        with _connect_ui_cache_db() as conn:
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
        with _connect_ui_cache_db() as conn:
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
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT id, project_id, kind, target_id, role,
                       metadata_json, created_at, updated_at
                FROM project_runtime_links
                WHERE project_id = ?
                ORDER BY updated_at DESC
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
        with _connect_ui_cache_db() as conn:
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
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    return ProjectDetail(
        project=project,
        resources=_read_project_resources(project.id),
        resource_relations=_read_project_resource_relations(project.id),
        runtime_links=_read_project_runtime_links(project.id),
        work_links=_read_project_work_links(project.id),
        sessions=[],  # session list deferred (needs session_manager / appspace)
    )


# ---------------------------------------------------------------------------
# CRUD implementations
# ---------------------------------------------------------------------------

async def list_projects_impl(
    app_handle: "AppHandle",
) -> ProjectListResult:
    install_frontend_log_handler(app_handle)
    return ProjectListResult(projects=_read_projects_list())


async def create_project_impl(
    body: CreateProjectArgs,
    app_handle: "AppHandle",
) -> Project:
    install_frontend_log_handler(app_handle)
    name = _normalize_project_name(body.name)
    if not name:
        raise RuntimeError("project name cannot be empty")
    project_id = uuid.uuid4().hex
    now = time.time()
    with _connect_ui_cache_db() as conn:
        conn.execute(
            """
            INSERT INTO projects (
                id, name, created_at, updated_at,
                description, status,
                purpose, instructions,
                trust_policy_json, metadata_json
            )
            VALUES (?, ?, ?, ?, '', 'active', '', '', '{}', '{}')
            """,
            (project_id, name, now, now),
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
    install_frontend_log_handler(app_handle)
    return _read_project_detail(body.project_id)


async def update_project_impl(
    body: UpdateProjectArgs,
    app_handle: "AppHandle",
) -> Project:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")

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
        fields.append("status = ?")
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

    values.append(project_id)
    with _connect_ui_cache_db() as conn:
        conn.execute(
            f"UPDATE projects SET {', '.join(fields)} WHERE id = ?",
            values,
        )

    updated = _read_project(project_id)
    if updated is None:
        raise RuntimeError("project update failed")
    emit_change(app_handle, "projects_changed", {"id": project_id, "updated": True})
    return updated


# ---------------------------------------------------------------------------
# Resource management
# ---------------------------------------------------------------------------

async def add_project_resource_impl(
    body: AddProjectResourceArgs,
    app_handle: "AppHandle",
) -> ProjectDetail:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    now = time.time()
    resource_id = uuid.uuid4().hex
    path_text = str(body.path) if body.path else None
    with _connect_ui_cache_db() as conn:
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
    install_frontend_log_handler(app_handle)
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
    with _connect_ui_cache_db() as conn:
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
    install_frontend_log_handler(app_handle)
    resource_id = str(body.resource_id or "").strip()
    if not resource_id:
        raise RuntimeError("resource_id cannot be empty")
    now = time.time()
    with _connect_ui_cache_db() as conn:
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
# Session-project association
# ---------------------------------------------------------------------------

async def set_session_project_impl(
    body: SetSessionProjectArgs,
    app_handle: "AppHandle",
) -> bool:
    install_frontend_log_handler(app_handle)
    session_id = _validate_cache_session_id(body.session_id)
    project_id = _validate_project_id(body.project_id) if body.project_id else None
    now = time.time()
    title = str(body.project_name or "New session").strip() or "New session"
    with _connect_ui_cache_db() as conn:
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
