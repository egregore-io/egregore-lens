"""File review wire data. Geometry uses fractions of the rendered page."""

from __future__ import annotations

from typing import Annotated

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


class ReviewContent(BaseModel):
    data_url: str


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


class ReviewKeepArgs(ReviewRemoveArgs):
    version: Page


class ReviewVersion(BaseModel):
    number: int
    hash: str
    source_hash: str
    author: str
    created_at: int
    edits: list[ReviewTextEdit]
    texts: dict[str, str]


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
    sidecar_error: str | None = None
    created_thread_id: str | None = None
