"""Project dashboard layout helpers and command implementations."""
from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _project_internal_workspace_dir,
    _read_project,
    _validate_project_id,
)
from lens.domains.projects.docs import _emit_project_doc_bus_fact
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import (
    ProjectDashboardLayoutArgs,
    ProjectDashboardLayoutResult,
    ProjectDashboardLayoutWriteArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_PROJECT_DASHBOARD_LAYOUT_SCHEMA = "lens.projects.dashboard-layout.v1"


def _project_dashboard_layout_path(project_id: str) -> Path:
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    ui_dir = _project_internal_workspace_dir(project.id) / "ui"
    ui_dir.mkdir(parents=True, exist_ok=True)
    return ui_dir / "dashboard.json"


def _project_dashboard_layout_payload(project_id: str) -> ProjectDashboardLayoutResult:
    path = _project_dashboard_layout_path(project_id)
    content: dict[str, Any] = {}
    updated_at: int | None = None
    if path.exists():
        try:
            decoded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(decoded, dict):
                content = decoded
            updated_at = int(path.stat().st_mtime * 1000)
        except Exception:
            logger.exception("[projects] failed to read dashboard layout %s", path)
            content = {}
            updated_at = int(path.stat().st_mtime * 1000)
    return ProjectDashboardLayoutResult(
        project_id=_validate_project_id(project_id),
        path=str(path.resolve(strict=False)),
        content=content,
        updated_at=updated_at,
    )


def _normalize_dashboard_layout_content(value: Any) -> dict[str, Any]:
    content = dict(value or {}) if isinstance(value, dict) else {}
    content.setdefault("schema", _PROJECT_DASHBOARD_LAYOUT_SCHEMA)
    if "layout" not in content or not isinstance(content.get("layout"), list):
        content["layout"] = []
    return content


async def dashboard_layout_read_impl(
    body: ProjectDashboardLayoutArgs,
    app_handle: "AppHandle",
) -> ProjectDashboardLayoutResult:
    install_frontend_log_handler(app_handle)
    return _project_dashboard_layout_payload(body.project_id)


async def dashboard_layout_write_impl(
    body: ProjectDashboardLayoutWriteArgs,
    app_handle: "AppHandle",
) -> ProjectDashboardLayoutResult:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    path = _project_dashboard_layout_path(project_id)
    content = _normalize_dashboard_layout_content(body.content)
    content["project_id"] = project_id
    content["updated_at"] = int(time.time() * 1000)
    path.write_text(json.dumps(content, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    _emit_project_doc_bus_fact(
        kind="dashboard.updated",
        project_id=project_id,
        doc_kind="ui",
        slug="dashboard",
    )
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "dashboard_layout": True,
    })
    return _project_dashboard_layout_payload(project_id)
