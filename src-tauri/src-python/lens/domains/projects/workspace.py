"""Project workspace open command implementation."""
from __future__ import annotations

import logging
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _project_internal_workspace_dir,
    _read_project,
    _validate_project_id,
)
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import ProjectWorkspaceArgs, ProjectWorkspaceResult

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


async def open_project_workspace_impl(
    body: ProjectWorkspaceArgs,
    app_handle: "AppHandle",
) -> ProjectWorkspaceResult:
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    root = _project_internal_workspace_dir(project.id)
    if sys.platform == "darwin":
        opener = ["open", str(root)]
    elif sys.platform.startswith("win"):
        opener = ["explorer", str(root)]
    else:
        opener = ["xdg-open", str(root)]
    try:
        subprocess.Popen(opener)
    except Exception:
        logger.exception("[projects] failed to open nerve center folder %s", root)
    return ProjectWorkspaceResult(
        project_id=project_id,
        path=str(root.resolve(strict=False)),
    )
