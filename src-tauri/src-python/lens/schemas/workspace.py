"""Workspace file/tree reading + external-editor wire shapes."""

from __future__ import annotations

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
