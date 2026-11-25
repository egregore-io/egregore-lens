"""State-bearing responses of the C39 task and decision summary reads."""
from typing import Literal

from pydantic import BaseModel

from lens.schemas import CommentEntryPreview, CommentTaskSummariesResult, CommentTaskSummary


class OnlyCommentThread(BaseModel):
    id: str
    created_at: int


class TaskDiscussionSummary(CommentTaskSummary):
    state: Literal["open", "closed"]
    only_thread: OnlyCommentThread | None


class TaskDiscussionSummaries(CommentTaskSummariesResult):
    summaries: list[TaskDiscussionSummary]


class DecisionDiscussionSummary(BaseModel):
    """A decision's discussions, as a task's (``count`` is every comment on
    every thread, ``state`` the latest entry's thread state, ``only_thread``
    the sole thread), plus ``open_threads``: how many of its threads are open."""

    decision_id: str
    #: The decision's ``D-<n>`` and question, or ``None`` once it is gone.
    ref: str | None = None
    title: str | None = None
    count: int
    open_threads: int
    state: Literal["open", "closed"]
    only_thread: OnlyCommentThread | None
    latest: CommentEntryPreview | None


class DecisionDiscussionSummaries(BaseModel):
    summaries: list[DecisionDiscussionSummary]
    #: By project only: more discussed decisions than the read returns.
    has_more: bool = False
