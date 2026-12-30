"""Workspace domain — file/tree/editor commands (no session coupling).

Reshaped from ``commands/workspace.py``: the four commands become
``@register_command`` methods (namespace ``workspace``), the heavy helpers
move to ``files.py`` / ``tree.py``, the schemas come from ``lens.schemas``.
"""

from __future__ import annotations

import asyncio
from contextlib import nullcontext
import logging
import os
import time
from pathlib import Path
from typing import TYPE_CHECKING

from lens.bridge_defaults import DEFAULT_STARTING_CWD
from lens.appspace import LENS_DATA_HOME
from lens.domains.workspace.files import (
    default_application_command,
    external_editor_command,
    launch_external_editor,
    read_workspace_file,
    workspace_image_thumbnail,
    resolve_workspace_file_target,
)
from lens.domains.workspace import file_edit, file_names
from lens.domains.workspace.tree import workspace_tree_payload
from lens.runtime.command import CommandService, register_command
from lens.stores.blocking import run_blocking
from lens.schemas import (
    BeginBinaryWorkspaceFileEditArgs,
    BeginWorkspaceBinaryFileEditArgs,
    BeginWorkspaceFileEditArgs,
    CreateWorkspaceFileArgs,
    DiscardBinaryWorkspaceFileEditArgs,
    ExportConversationArgs,
    ExportConversationResult,
    OpenExternalEditorArgs,
    OpenExternalEditorResult,
    ReadWorkspaceBinaryChunkArgs,
    ReadWorkspaceFileArgs,
    ReadWorkspaceFileRecordsArgs,
    ReadWorkspaceTreeArgs,
    RenameWorkspaceFileArgs,
    SaveBinaryWorkspaceFileEditArgs,
    SaveWorkspaceBinaryFileCopyArgs,
    SaveWorkspaceBinaryFileEditArgs,
    SaveWorkspaceFileEditArgs,
    StageWorkspaceBinaryChunkArgs,
    WorkspaceBinaryChunkResult,
    WorkspaceBinaryFileCopyResult,
    WorkspaceBinaryFileEditBeginResult,
    WorkspaceStagedBinaryFileEditBeginResult,
    WorkspaceBinaryFileEditDiscardResult,
    WorkspaceBinaryStageResult,
    WorkspaceFileEditBeginResult,
    WorkspaceFileEditSaveResult,
    WorkspaceFileNameResult,
    WorkspaceFileRecordsResult,
    WorkspaceFileReadResult,
    WorkspaceImageThumbnailArgs,
    WorkspaceImageThumbnailResult,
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
        """Read a file for the UI preview only.  wire: workspace.read_workspace_file

        With ``visit_id`` (the Files pane only) the host also records that this
        visit read this selected path: the admission a workspace edit needs.
        """
        def _read_sync() -> WorkspaceFileReadResult:
            result = read_workspace_file(
                body.path,
                cwd=body.cwd,
                default_cwd=DEFAULT_STARTING_CWD,
                max_bytes=body.max_bytes,
                expected_path=body.expected_path,
                preview_project_id=body.preview_project_id,
            )
            if body.visit_id and body.max_bytes != 0 and body.expected_path is None and body.preview_project_id is None:
                file_edit.record_visit_read(
                    body.visit_id, body.path, body.cwd, DEFAULT_STARTING_CWD, shown=result.path
                )
            return result

        return await run_blocking(_read_sync)

    @register_command
    async def read_image_thumbnail(
        self, body: WorkspaceImageThumbnailArgs, app_handle: "AppHandle",
    ) -> WorkspaceImageThumbnailResult:
        """Return bounded display pixels. wire: workspace.read_image_thumbnail"""
        try:
            data = await asyncio.to_thread(
                workspace_image_thumbnail, body.path, expected_path=body.expected_path, max_bytes=body.max_bytes,
                preview_project_id=body.preview_project_id,
            )
        except FileNotFoundError:
            try:
                from lens.trace_context import emit_lens_nexus_event

                is_ephemeral_tmp = "/tmp/" in body.path or "\\tmp\\" in body.path
                emit_lens_nexus_event(
                    event="lens.workspace.image_thumbnail_missing",
                    summary=(
                        "Chat/workspace image thumbnail missing "
                        f"({'ephemeral_tmp' if is_ephemeral_tmp else 'missing_file'})"
                    ),
                    level="warn",
                    component="lens.workspace",
                    outcome="fail",
                    data={
                        "path_kind": "ephemeral_tmp" if is_ephemeral_tmp else "missing_file",
                        "suffix": Path(body.path).suffix.lower(),
                    },
                )
            except Exception:  # noqa: BLE001
                pass
            raise
        return WorkspaceImageThumbnailResult(data_url=data)

    @register_command
    async def begin_file_edit(
        self,
        body: BeginWorkspaceFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceFileEditBeginResult:
        """Open an existing regular file's exact bytes for a session-independent edit.

        Admits any path the Files pane read in this visit unless restricted by
        Lens's internal project-home rules or a read-only covering project link,
        then mints the grant ``save_file_edit`` requires. No session, agent or
        scaffold.
        wire: workspace.begin_file_edit
        """
        declined = file_edit.admit_file_edit(
            body.path,
            body.visit_id,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
        )
        if declined:
            return WorkspaceFileEditBeginResult(path=body.path, editable=False, reason=declined)
        return file_edit.begin_file_edit(
            body.path,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            visit_id=body.visit_id,
            admitted=True,
        )

    @register_command
    async def save_file_edit(
        self,
        body: SaveWorkspaceFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceFileEditSaveResult:
        """Write a confirmed edit to the file its grant names: the only workspace writer.

        Stages the complete bytes beside the file, keeps its metadata, re-checks
        the target and version, and publishes with one rename. Refused or failed
        means the file is unchanged; uncertain means published but not confirmed
        durable. One action id keeps one receipt. Not a PACT edit, version,
        restore point or context sync.  wire: workspace.save_file_edit
        """
        from lens.domains.projects.docs import _PAGE_WRITE_LOCK
        from lens.domains.projects.page_history import begin_files_save, finish_files_save
        from lens.domains.projects.project_git import reserve_project_git_paths
        from lens.domains.workspace.project_documents import project_document_target

        def _is_project_doc_path(raw: str) -> bool:
            if not isinstance(raw, str) or not raw.strip():
                return False
            try:
                resolved = os.path.realpath(file_edit._absolute(raw, None, DEFAULT_STARTING_CWD))
                return project_document_target(resolved) is not None
            except Exception:
                return False

        def _run_save(*, locked: bool) -> tuple[WorkspaceFileEditSaveResult, str | None, tuple[str, str, str] | None]:
            lock_ctx = _PAGE_WRITE_LOCK if locked else nullcontext()
            with lock_ctx:
                history_pending = begin_files_save(body.path)
                reserve_ctx = (
                    reserve_project_git_paths(history_pending[0], (history_pending[1],))
                    if history_pending is not None
                    else nullcontext()
                )
                with reserve_ctx:
                    res = file_edit.save_file_edit(
                        grant_id=body.grant_id,
                        raw_path=body.path,
                        content=body.content,
                        action_id=body.action_id,
                        confirmed=body.confirmed,
                        visit_id=body.visit_id,
                        default_cwd=DEFAULT_STARTING_CWD,
                    )
                    commit: str | None = None
                    target: tuple[str, str, str] | None = None
                    if res.status == "saved" and res.written and res.path:
                        target = project_document_target(res.path)
                        if target is not None:
                            commit = finish_files_save(
                                history_pending,
                                res.path,
                                body.content.encode("utf-8"),
                                body.action_id,
                                replayed=bool(res.replayed),
                            )
                    return res, commit, target

        if _is_project_doc_path(body.path):
            result, commit, target = await run_blocking(_run_save, locked=True)
        else:
            result, commit, target = _run_save(locked=False)

        if result.status == "saved" and result.written and result.path and target is not None:
            from lens.bridge_events import emit_change

            project_id, kind, slug = target
            emit_change(app_handle, "projects_changed", {
                "id": project_id,
                "doc_kind": kind,
                "slug": slug,
                "page_saved": True,
                **({"commit": commit} if commit else {}),
                **({"sha256": result.sha256} if result.sha256 else {}),
            })
        return result

    @register_command
    async def create_workspace_file(
        self, body: CreateWorkspaceFileArgs, app_handle: "AppHandle",
    ) -> WorkspaceFileNameResult:
        """Create one empty file, never over an existing one.  wire: workspace.create_workspace_file"""
        return await run_blocking(file_names.create_workspace_file, body.folder, body.name)

    @register_command
    async def rename_workspace_file(
        self, body: RenameWorkspaceFileArgs, app_handle: "AppHandle",
    ) -> WorkspaceFileNameResult:
        """Rename one regular file inside its folder.  wire: workspace.rename_workspace_file"""
        return await run_blocking(file_names.rename_workspace_file, body.path, body.name)

    @register_command
    async def read_file_records(
        self, body: ReadWorkspaceFileRecordsArgs, app_handle: "AppHandle",
    ) -> WorkspaceFileRecordsResult:
        """What a rename would leave with the old name.  wire: workspace.read_file_records"""
        return await run_blocking(file_names.read_file_records, body.path)

    @register_command
    async def begin_binary_file_edit(
        self,
        body: BeginWorkspaceBinaryFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceBinaryFileEditBeginResult:
        """Open an existing regular binary file (<= 50 MiB) under C30 admission.
        wire: workspace.begin_binary_file_edit
        """
        declined = file_edit.admit_file_edit(
            body.path,
            body.visit_id,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
        )
        if declined:
            return WorkspaceBinaryFileEditBeginResult(
                path=body.path, editable=False, reason=declined, max_bytes=file_edit.MAX_BINARY_EDIT_BYTES
            )
        return await asyncio.to_thread(
            file_edit.begin_uploaded_binary_file_edit,
            body.path,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            visit_id=body.visit_id,
            admitted=True,
        )

    @register_command
    async def read_binary_file_chunk(
        self,
        body: ReadWorkspaceBinaryChunkArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceBinaryChunkResult:
        """Read one bounded chunk (<= 1 MiB) of a workspace binary file.
        wire: workspace.read_binary_file_chunk
        """
        return await asyncio.to_thread(
            file_edit.read_binary_file_chunk,
            body.path,
            offset=body.offset,
            length=body.length,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
        )

    @register_command
    async def stage_binary_edit_chunk(
        self,
        body: StageWorkspaceBinaryChunkArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceBinaryStageResult:
        """Upload one bounded chunk of edited binary bytes for a grant.
        wire: workspace.stage_binary_edit_chunk
        """
        return await asyncio.to_thread(
            file_edit.stage_binary_edit_chunk,
            grant_id=body.grant_id,
            upload_id=body.upload_id,
            offset=body.offset,
            data_base64=body.data_base64,
            total_bytes=body.total_bytes,
            visit_id=body.visit_id,
        )

    @register_command
    async def save_binary_file_edit(
        self,
        body: SaveWorkspaceBinaryFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceFileEditSaveResult:
        """Atomically save a confirmed binary file edit under its C30 grant.
        wire: workspace.save_binary_file_edit
        """
        result = await asyncio.to_thread(
            file_edit.save_uploaded_binary_file_edit,
            grant_id=body.grant_id,
            raw_path=body.path,
            action_id=body.action_id,
            confirmed=body.confirmed,
            visit_id=body.visit_id,
            content_base64=body.content_base64,
            upload_id=body.upload_id,
            expected_sha256=body.expected_sha256,
            default_cwd=DEFAULT_STARTING_CWD,
        )
        if result.status == "saved" and result.written and result.path:
            from lens.bridge_events import emit_change
            from lens.domains.workspace.project_documents import project_document_target

            target = project_document_target(result.path)
            if target is not None:
                project_id, kind, slug = target
                emit_change(app_handle, "projects_changed", {
                    "id": project_id,
                    "doc_kind": kind,
                    "slug": slug,
                    "page_saved": True,
                    **({"sha256": result.sha256} if result.sha256 else {}),
                })
            emit_change(app_handle, "comment_threads_changed", {
                "subjectKind": "file",
                "subjectKey": result.path,
                "action": "review_saved",
                **({"sha256": result.sha256} if result.sha256 else {}),
            })
        return result

    @register_command
    async def save_binary_file_copy(
        self,
        body: SaveWorkspaceBinaryFileCopyArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceBinaryFileCopyResult:
        """Create a new sibling copy without modifying the original (e.g. signed PDFs).
        wire: workspace.save_binary_file_copy
        """
        declined = file_edit.admit_file_edit(
            body.source_path,
            body.visit_id,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            copy_path=body.copy_path,
        )
        if declined:
            return WorkspaceBinaryFileCopyResult(
                path=body.source_path, status="refused", refusal="not_admitted", message=declined
            )
        result = await asyncio.to_thread(
            file_edit.save_binary_file_copy,
            source_path=body.source_path,
            copy_path=body.copy_path,
            action_id=body.action_id,
            confirmed=body.confirmed,
            visit_id=body.visit_id,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            content_base64=body.content_base64,
            upload_id=body.upload_id,
            expected_sha256=body.expected_sha256,
        )
        if result.status == "saved" and result.path:
            # A copy result carries no sha256 (found this raising after every saved copy).
            sha256 = getattr(result, "sha256", None)
            from lens.bridge_events import emit_change
            from lens.domains.workspace.project_documents import project_document_target

            target = project_document_target(result.path)
            if target is not None:
                project_id, kind, slug = target
                emit_change(app_handle, "projects_changed", {
                    "id": project_id,
                    "doc_kind": kind,
                    "slug": slug,
                    "page_saved": True,
                    **({"sha256": sha256} if sha256 else {}),
                })
            emit_change(app_handle, "comment_threads_changed", {
                "subjectKind": "file",
                "subjectKey": result.path,
                "action": "review_copy_saved",
                **({"sha256": sha256} if sha256 else {}),
            })
        return result

    @register_command
    async def begin_staged_binary_file_edit(
        self,
        body: BeginBinaryWorkspaceFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceStagedBinaryFileEditBeginResult:
        """Open a binary regular file (<= 50 MiB) into a private host-owned staging copy.

        Enforces all C30 visit admission, C44 read-only link, regular-file, and
        metadata invariants without UTF-8 decoding.  wire: workspace.begin_staged_binary_file_edit
        """
        declined = file_edit.admit_file_edit(
            body.path,
            body.visit_id,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
        )
        if declined:
            return WorkspaceStagedBinaryFileEditBeginResult(
                path=body.path, editable=False, reason=declined
            )
        return await asyncio.to_thread(
            file_edit.begin_binary_file_edit,
            body.path,
            cwd=body.cwd,
            default_cwd=DEFAULT_STARTING_CWD,
            visit_id=body.visit_id,
            admitted=True,
        )

    @register_command
    async def save_staged_binary_file_edit(
        self,
        body: SaveBinaryWorkspaceFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceFileEditSaveResult:
        """Atomically publish a verified private binary staging copy back to its granted target.

        Re-verifies every C30 invariant under lock before atomic rename and
        cleans up the private staging directory on terminal save.
        wire: workspace.save_staged_binary_file_edit
        """
        return await asyncio.to_thread(
            file_edit.save_binary_file_edit,
            grant_id=body.grant_id,
            raw_path=body.path,
            staged_path=body.staged_path,
            action_id=body.action_id,
            confirmed=body.confirmed,
            visit_id=body.visit_id,
            default_cwd=DEFAULT_STARTING_CWD,
        )

    @register_command
    async def discard_binary_file_edit(
        self,
        body: DiscardBinaryWorkspaceFileEditArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceBinaryFileEditDiscardResult:
        """Delete a binary edit grant's private staging copy and revoke the grant.

        wire: workspace.discard_binary_file_edit
        """
        return await asyncio.to_thread(
            file_edit.discard_binary_file_edit,
            grant_id=body.grant_id,
            visit_id=body.visit_id,
        )

    @register_command
    async def read_workspace_tree(
        self,
        body: ReadWorkspaceTreeArgs,
        app_handle: "AppHandle",
    ) -> WorkspaceTreeResult:
        """Read a bounded workspace tree for UI navigation only.  wire: workspace.read_workspace_tree"""
        return await run_blocking(
            workspace_tree_payload,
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
        target = resolve_workspace_file_target(body.path, body.cwd, DEFAULT_STARTING_CWD)
        command = (
            default_application_command(target)
            if body.use_default_application
            else external_editor_command(target, body.command)
        )
        launch_external_editor(target, command)
        logger.info("[external-editor] launched %s", " ".join(command))
        return OpenExternalEditorResult(ok=True, target=str(target), command=command)
