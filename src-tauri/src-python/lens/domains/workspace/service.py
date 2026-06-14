"""Workspace domain — file/tree/editor commands (no session coupling).

Reshaped from ``commands/workspace.py``: the four commands become
``@register_command`` methods (namespace ``workspace``), the heavy helpers
move to ``files.py`` / ``tree.py``, the schemas come from ``lens.schemas``.
"""

from __future__ import annotations

import logging
import os
import time
from pathlib import Path
from typing import TYPE_CHECKING

from lens.bridge_defaults import DEFAULT_STARTING_CWD
from lens.appspace import LENS_DATA_HOME
from lens.domains.workspace.files import (
    external_editor_command,
    launch_external_editor,
    read_workspace_file,
    resolve_workspace_file_target,
)
from lens.domains.workspace.tree import workspace_tree_payload
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    ExportConversationArgs,
    ExportConversationResult,
    OpenExternalEditorArgs,
    OpenExternalEditorResult,
    ReadWorkspaceFileArgs,
    ReadWorkspaceTreeArgs,
    WorkspaceFileReadResult,
    WorkspaceTreeResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class WorkspaceService(CommandService):
    name = "workspace"

    @register_command
    async def export_conversation(
        self,
        body: ExportConversationArgs,
        app_handle: "AppHandle",
    ) -> ExportConversationResult:
        """Write a plain-text conversation dump to ~/Downloads.  wire: workspace.export_conversation"""
        install_frontend_log_handler(app_handle)
        downloads = Path.home() / "Downloads"
        target_dir = downloads if downloads.is_dir() else (LENS_DATA_HOME / "exports")
        target_dir.mkdir(parents=True, exist_ok=True)
        safe_name = body.filename or f"egregore-lens-{int(time.time())}.txt"
        safe_name = safe_name.replace("/", "_").replace("\\", "_")
        target = target_dir / safe_name
        target.write_text(body.content, encoding="utf-8")
        logger.info("[export] wrote conversation to %s (%d bytes)", target, len(body.content))
        return ExportConversationResult(path=str(target))

    @register_command
    async def read_workspace_file(
        self,
        body: ReadWorkspaceFileArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceFileReadResult:
        """Read a file for the UI preview only.  wire: workspace.read_workspace_file"""
        return read_workspace_file(
            body.path,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            max_bytes=body.max_bytes,
        )

    @register_command
    async def read_workspace_tree(
        self,
        body: ReadWorkspaceTreeArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceTreeResult:
        """Read a bounded workspace tree for UI navigation only.  wire: workspace.read_workspace_tree"""
        return workspace_tree_payload(
            body.path,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            max_depth=body.max_depth,
            max_items=body.max_items,
        )

    @register_command
    async def open_external_editor(
        self,
        body: OpenExternalEditorArgs,
        app_handle: "AppHandle",
    ) -> OpenExternalEditorResult:
        """Open a file in the user's configured external editor/opener.  wire: workspace.open_external_editor"""
        install_frontend_log_handler(app_handle)
        target = resolve_workspace_file_target(body.path, body.cwd, DEFAULT_STARTING_CWD)
        command = external_editor_command(target, body.command)
        launch_external_editor(target, command)
        logger.info("[external-editor] launched %s", " ".join(command))
        return OpenExternalEditorResult(ok=True, target=str(target), command=command)
