from __future__ import annotations

from pydantic import Field

from .common import WireModel


class Thread(WireModel):
    name: str
    thread_id: str | None = Field(default=None, alias="threadId")
    members: list[str]
    last_at: int | None = Field(default=None, alias="lastAt")


class ThreadsPage(WireModel):
    threads: list[Thread]


class HistoryEntry(WireModel):
    message_id: str | None = Field(default=None, alias="messageId")
    from_: str = Field(alias="from")
    when: int
    summary: str | None = None
    body: str


class HistoryPage(WireModel):
    entries: list[HistoryEntry]
