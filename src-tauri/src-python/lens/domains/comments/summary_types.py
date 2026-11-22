"""State-bearing response of the C39 task summary read."""
from typing import Literal

from pydantic import BaseModel

from lens.schemas import CommentTaskSummariesResult, CommentTaskSummary


class OnlyCommentThread(BaseModel):
    id: str
    created_at: int


class TaskDiscussionSummary(CommentTaskSummary):
    state: Literal["open", "closed"]
    only_thread: OnlyCommentThread | None


class TaskDiscussionSummaries(CommentTaskSummariesResult):
    summaries: list[TaskDiscussionSummary]
