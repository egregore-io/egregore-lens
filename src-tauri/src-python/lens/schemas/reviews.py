"""File review wire data. Geometry uses fractions of the rendered page."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from lens.schemas.comments import CommentEntry, CommentLocalAuthor, CommentThread

Coordinate = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
Positive = Annotated[float, Field(gt=0, le=1, allow_inf_nan=False)]
Page = Annotated[int, Field(strict=True, gt=0, le=100_000)]
Key = Annotated[str, Field(min_length=1, max_length=2048)]


class ReviewOpenArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str


class ReviewContentArgs(ReviewOpenArgs):
    version: Page
    source_only: bool = False


class ReviewContent(BaseModel):
    data_url: str
    source_hash: str | None = None


class ReviewAnchor(BaseModel):
    model_config = ConfigDict(extra="forbid")
    page: Page
    x: Coordinate
    y: Coordinate
    width: Positive
    height: Positive
    key: Key | None = None
    quote: str | None = Field(None, max_length=8000)

    @model_validator(mode="after")
    def fits_page(self):
        if self.x + self.width > 1.0000001 or self.y + self.height > 1.0000001:
            raise ValueError("Review region falls outside the page")
        return self


class ReviewTextEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: Key
    page: Page
    before: str = Field(max_length=16000)
    after: str = Field(max_length=16000)
    anchor: ReviewAnchor

    @model_validator(mode="after")
    def same_location(self):
        if self.page != self.anchor.page or self.anchor.key not in (None, self.key):
            raise ValueError("Text edit location does not match its anchor")
        return self


class ReviewNoteArgs(ReviewContentArgs):
    page: Page
    rect: tuple[Coordinate, Coordinate, Positive, Positive]
    key: Key | None = None
    quote: str | None = Field(None, max_length=8000)
    body: str
    author: CommentLocalAuthor = CommentLocalAuthor()
    project_id: str | None = None

    @model_validator(mode="after")
    def fits_page(self):
        x, y, w, h = self.rect
        if x + w > 1.0000001 or y + h > 1.0000001:
            raise ValueError("Review region falls outside the page")
        return self


class ReviewEditArgs(ReviewContentArgs):
    author: CommentLocalAuthor = CommentLocalAuthor()
    edits: list[ReviewTextEdit] = Field(min_length=1, max_length=512)


class ReviewRemoveArgs(ReviewOpenArgs):
    thread_id: str


class ReviewSendEntryArgs(ReviewRemoveArgs):
    author: CommentLocalAuthor = CommentLocalAuthor()
    version: Page | None = None
    entry_id: str | None = None


class ReviewKeepArgs(ReviewRemoveArgs):
    version: Page


ReviewVersionKind = Literal[
    "initial", "manual", "ai_accepted", "auto_before_send", "restore", "return"
]
ReviewSuggestionKind = Literal[
    "text_replace", "text_insert", "highlight", "whiteout", "form_value", "note", "pdf_patch"
]
ReviewSuggestionStatus = Literal["pending", "accepted", "rejected"]


class ReviewSuggestionRect(BaseModel):
    model_config = ConfigDict(extra="forbid")
    x: Coordinate
    y: Coordinate
    width: Positive
    height: Positive

    @model_validator(mode="after")
    def fits_page(self):
        if self.x + self.width > 1.0000001 or self.y + self.height > 1.0000001:
            raise ValueError("Suggestion region falls outside the page")
        return self


class ReviewMarkPageRebind(BaseModel):
    model_config = ConfigDict(extra="forbid")
    thread_id: str = Field(min_length=1, max_length=128)
    page: Page
    key: str | None = Field(default=None, max_length=256)


class ReviewRecordSaveArgs(ReviewOpenArgs):
    model_config = ConfigDict(extra="forbid")
    author: str = "You"
    summary: str = "Manual edit"
    kind: ReviewVersionKind = "manual"
    merge_window_sec: Annotated[float, Field(ge=0, allow_inf_nan=False)] = 120.0
    expected_sha256: str | None = Field(default=None, min_length=1, max_length=128)
    accepted_suggestion_ids: list[str] = Field(default_factory=list, max_length=512)
    mark_rebinds: list[ReviewMarkPageRebind] = Field(default_factory=list, max_length=2048)


class ReviewSuggestionCreateArgs(ReviewOpenArgs):
    model_config = ConfigDict(extra="forbid")
    thread_id: str | None = None
    author: str
    summary: str = ""
    kind: ReviewSuggestionKind
    page: Page
    rect: ReviewSuggestionRect | None = None
    before_text: str = Field("", max_length=16000)
    after_text: str = Field("", max_length=16000)
    anchor_key: str = Field("", max_length=2048)
    payload: dict[str, Any] = Field(default_factory=dict)
    base_hash: str | None = None


class ReviewSuggestionSetStatusArgs(ReviewOpenArgs):
    model_config = ConfigDict(extra="forbid")
    suggestion_id: str
    status: ReviewSuggestionStatus


class ReviewRestoreVersion(BaseModel):
    path: str
    version: int
    hash: str
    data_url: str = ""
    size_bytes: int = 0
    blob_path: str | None = None


class ReviewSuggestion(BaseModel):
    id: str
    path: str
    thread_id: str | None = None
    author: str
    summary: str = ""
    base_hash: str
    kind: ReviewSuggestionKind
    page: int
    rect: ReviewSuggestionRect | None = None
    before_text: str = ""
    after_text: str = ""
    anchor_key: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)
    status: ReviewSuggestionStatus = "pending"
    created_at: int
    updated_at: int


class ReviewVersion(BaseModel):
    number: int
    hash: str
    source_hash: str
    author: str
    created_at: int
    edits: list[ReviewTextEdit]
    texts: dict[str, str]
    kind: ReviewVersionKind = "manual"
    summary: str = ""
    merged_count: int = 1
    updated_at: int | None = None


class ReviewMark(BaseModel):
    number: int
    thread: CommentThread
    entries: list[CommentEntry]
    version: int
    page: int
    rect: tuple[float, float, float, float]
    key: str | None
    quote: str | None
    kept_version: int | None
    addressed_version: int | None
    sent: bool
    working: bool
    agent: str | None


class ReviewFile(BaseModel):
    path: str
    project_id: str | None
    versions: list[ReviewVersion]
    marks: list[ReviewMark]
    suggestions: list[ReviewSuggestion] = Field(default_factory=list)
    conflict_suggestion_ids: list[str] = Field(default_factory=list)
    sidecar_error: str | None = None
    created_thread_id: str | None = None


class DesignRunReadArgs(BaseModel):
    """C47 R: open the design run that a manifest, run folder or file inside it belongs to."""
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=4096)


class DesignRunBoardRef(BaseModel):
    revision: str
    screen: str
    state: str
    viewport: str


class DesignRunRead(BaseModel):
    root: str
    manifest: dict[str, Any]
    warning: str | None = None
    board: DesignRunBoardRef | None = None
    missing: str | None = None
    #: Board entries that cannot be shown, with the reason (C47 R2, plan 7.2).
    broken: dict[str, str] = Field(default_factory=dict)
    #: The revision a branch created (``comments.design_run_branch``).
    created: str | None = None
    #: read from a plain mock-up folder (no manifest); nothing is written for it.
    derived: bool = False


class DesignRunScopeArgs(BaseModel):
    """C47 R6: the immutable approval scope of one revision (written only when approving)."""
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=4096)
    revision: str = Field(min_length=1, max_length=64)
    write: bool = False


class DesignRunScope(BaseModel):
    path: str
    sourceHash: str
    label: str
    revision: str
    boards: int
    written: bool


class DesignRunBranchArgs(BaseModel):
    """C47 R4: branch a new direction from one exact revision."""
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=4096)
    from_revision: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=28)
    expected_generation: int = Field(ge=1)
