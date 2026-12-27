"""Workspace file/tree reading + external-editor wire shapes."""

from __future__ import annotations

from typing import ClassVar, Literal

from pydantic import BaseModel

# How the Electron bridge may carry a result whose text must not be silently
# shortened (``lens.electron_bridge``). Not part of the wire shape.
#   "whole_or_marked": sent whole up to the bridge's whole-text ceiling; if it
#       cannot be, the text is shortened, ``truncated`` becomes true and
#       ``content_hash`` is dropped, so nothing treats it as the file.
#   "whole_or_refused": sent whole, or replaced by an error response.
LensTransport = Literal["whole_or_marked", "whole_or_refused"]


class ReadWorkspaceFileArgs(BaseModel):
    path: str
    cwd: str | None = None
    # Zero requests metadata without opening the file or admitting an edit.
    max_bytes: int | None = None
    # Set only by the Files pane: the host records that this visit read this
    # selected path, which a later workspace edit must show (C30 admission).
    visit_id: str | None = None
    # A hover read must still reach the canonical target from its metadata probe.
    expected_path: str | None = None
    preview_project_id: str | None = None


class WorkspaceFileReadResult(BaseModel):
    lens_transport: ClassVar[LensTransport] = "whole_or_marked"

    path: str
    contents: str
    lines: int
    tokens: int
    size_bytes: int
    truncated: bool = False
    binary: bool = False
    automatic_preview: bool = False
    content_hash: str | None = None
    # Opaque disk metadata for presentation refresh only; not edit authority.
    file_stamp: str | None = None


class WorkspaceImageThumbnailArgs(BaseModel):
    path: str
    expected_path: str | None = None
    preview_project_id: str | None = None
    max_bytes: int = 25_000_000


class WorkspaceImageThumbnailResult(BaseModel):
    data_url: str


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
    "not_admitted",
    "policy_unavailable",
    "read_only",
    "other_host",
    "target_changed",
    "target_missing",
    "replaced",
    "linked",
    "stale",
    "text_policy",
    "too_large",
    "metadata",
    "unencodable",
    "action_reused",
    "incomplete",
    "stage_invalid",
]


class BeginWorkspaceFileEditArgs(BaseModel):
    # The path as the user selected it in Files (not the resolved preview).
    path: str
    cwd: str | None = None
    visit_id: str | None = None


class WorkspaceFileEditBeginResult(BaseModel):
    """The exact opened version of one existing regular file, or why it can't be edited.

    ``text`` is the strict UTF-8 decode of the full bytes with any BOM removed;
    it is the edit's baseline, unlike the lossy ``read_workspace_file`` preview.
    It crosses the Electron bridge whole or not at all: a shortened baseline
    would be saved over the file's tail.
    """

    lens_transport: ClassVar[LensTransport] = "whole_or_refused"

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
    visit_id: str | None = None


class BeginBinaryWorkspaceFileEditArgs(BaseModel):
    # The path as the user selected it in Files (not the resolved preview).
    path: str
    cwd: str | None = None
    visit_id: str | None = None


class WorkspaceStagedBinaryFileEditBeginResult(BaseModel):
    """Host-owned private staging copy of one existing regular binary file (<= 50 MiB)."""

    path: str
    editable: bool
    reason: str | None = None
    grant_id: str | None = None
    staged_path: str | None = None
    size_bytes: int | None = None
    sha256: str | None = None


class SaveBinaryWorkspaceFileEditArgs(BaseModel):
    grant_id: str
    path: str
    staged_path: str
    action_id: str
    confirmed: bool = False
    visit_id: str | None = None


class DiscardBinaryWorkspaceFileEditArgs(BaseModel):
    grant_id: str
    visit_id: str | None = None


class WorkspaceBinaryFileEditDiscardResult(BaseModel):
    discarded: bool
    grant_id: str
    reason: str | None = None


class WorkspaceFileEditSaveResult(BaseModel):
    """``refused`` and ``failed`` happen before publication: the file on disk is
    unchanged. ``uncertain`` happens after it: the new bytes were published but
    the folder sync failed, so durability is unknown; never retried."""

    path: str
    status: Literal["saved", "refused", "failed", "uncertain"]
    refusal: WorkspaceFileEditRefusal | None = None
    message: str | None = None
    written: bool = False
    replayed: bool = False
    size_bytes: int | None = None
    sha256: str | None = None


# --- New files and new names (the Files list) ---


class CreateWorkspaceFileArgs(BaseModel):
    folder: str
    name: str


class RenameWorkspaceFileArgs(BaseModel):
    path: str
    name: str


class WorkspaceFileNameResult(BaseModel):
    """``path`` is the file's name now; unless created or renamed, nothing on disk changed."""

    status: Literal["created", "renamed", "exists", "refused", "failed"]
    path: str
    message: str | None = None


class ReadWorkspaceFileRecordsArgs(BaseModel):
    path: str


class WorkspaceFileRecordsResult(BaseModel):
    """Kept by the file's path, so a rename leaves it with the old name."""

    comments: int
    earlier_versions: bool


# --- Binary workspace file edit (C30 binary-safe seam, 50 MiB cap) ---


class BeginWorkspaceBinaryFileEditArgs(BaseModel):
    path: str
    cwd: str | None = None
    visit_id: str | None = None


class WorkspaceBinaryFileEditBeginResult(BaseModel):
    path: str
    editable: bool
    reason: str | None = None
    grant_id: str | None = None
    size_bytes: int | None = None
    sha256: str | None = None
    max_bytes: int | None = None


class ReadWorkspaceBinaryChunkArgs(BaseModel):
    path: str
    offset: int = 0
    length: int = 1024 * 1024
    cwd: str | None = None


class WorkspaceBinaryChunkResult(BaseModel):
    lens_transport: ClassVar[LensTransport] = "whole_or_refused"

    path: str
    offset: int
    size_bytes: int
    total_bytes: int
    eof: bool
    data_base64: str


class StageWorkspaceBinaryChunkArgs(BaseModel):
    grant_id: str
    upload_id: str | None = None
    offset: int = 0
    data_base64: str
    total_bytes: int
    visit_id: str | None = None


class WorkspaceBinaryStageResult(BaseModel):
    upload_id: str
    received_bytes: int


class SaveWorkspaceBinaryFileEditArgs(BaseModel):
    grant_id: str
    path: str
    action_id: str
    confirmed: bool = False
    visit_id: str | None = None
    content_base64: str | None = None
    upload_id: str | None = None
    expected_sha256: str | None = None


class SaveWorkspaceBinaryFileCopyArgs(BaseModel):
    source_path: str
    copy_path: str | None = None
    action_id: str
    confirmed: bool = False
    visit_id: str | None = None
    cwd: str | None = None
    content_base64: str | None = None
    upload_id: str | None = None
    expected_sha256: str | None = None


class WorkspaceBinaryFileCopyResult(BaseModel):
    path: str
    status: Literal["saved", "refused", "failed", "uncertain"]
    refusal: WorkspaceFileEditRefusal | None = None
    message: str | None = None
    replayed: bool = False
    size_bytes: int | None = None
