"""Workspace file/tree reading + external-editor wire shapes."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class ReadWorkspaceFileArgs(BaseModel):
    path: str
    cwd: str | None = None
    max_bytes: int | None = None


class WorkspaceFileReadResult(BaseModel):
    path: str
    contents: str
    lines: int
    tokens: int
    size_bytes: int
    truncated: bool = False
    binary: bool = False


class ReadWorkspaceTreeArgs(BaseModel):
    path: str
    cwd: str | None = None
    max_depth: int | None = None
    max_items: int | None = None


class WorkspaceTreeNode(BaseModel):
    name: str
    path: str
    is_dir: bool
    node_type: str | None = None
    size: int | None = None
    children: list["WorkspaceTreeNode"] | None = None
    truncated: bool = False
    overflow: bool = False
    overflow_count: int | None = None
    synthetic: bool = False
    hidden_child_count: int | None = None
    hidden_child_names: list[str] | None = None
    skipped_child_count: int | None = None
    skipped_child_names: list[str] | None = None
    skipped_child_reason: str | None = None
    error: str | None = None
    vcs_status: str | None = None


class WorkspaceTreeResult(BaseModel):
    path: str
    root: WorkspaceTreeNode
    updated_at: int


class OpenExternalEditorArgs(BaseModel):
    path: str
    cwd: str | None = None
    command: str | None = None
    use_default_application: bool = False


class OpenExternalEditorResult(BaseModel):
    ok: bool
    target: str
    command: list[str]


# --- Session-independent workspace file edit (C30 file editor, workspace route) ---

WorkspaceFileLineEnding = Literal["lf", "crlf", "cr", "none"]
WorkspaceFileEditRefusal = Literal[
    "retired",
    "other_host",
    "target_changed",
    "target_missing",
    "replaced",
    "stale",
    "unencodable",
    "action_reused",
]


class BeginWorkspaceFileEditArgs(BaseModel):
    path: str
    cwd: str | None = None


class WorkspaceFileEditBeginResult(BaseModel):
    """The exact opened version of one existing regular file, or why it can't be edited.

    ``text`` is the strict UTF-8 decode of the full bytes with any BOM removed;
    it is the edit's baseline, unlike the lossy ``read_workspace_file`` preview.
    """

    path: str
    editable: bool
    reason: str | None = None
    grant_id: str | None = None
    text: str | None = None
    size_bytes: int | None = None
    sha256: str | None = None
    line_ending: WorkspaceFileLineEnding | None = None
    bom: bool = False


class SaveWorkspaceFileEditArgs(BaseModel):
    grant_id: str
    path: str
    content: str
    action_id: str
    confirmed: bool = False


class WorkspaceFileEditSaveResult(BaseModel):
    path: str
    status: Literal["saved", "refused"]
    refusal: WorkspaceFileEditRefusal | None = None
    message: str | None = None
    written: bool = False
    replayed: bool = False
    size_bytes: int | None = None
