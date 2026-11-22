from __future__ import annotations

from typing import Any

from pydantic import Field

from .common import WireModel


class Message(WireModel):
    id: str
    from_: str | None = Field(default=None, alias="from")
    scope: str | None = None
    thread: str | None = None
    body: str = ""
    created_at: int | None = Field(default=None, alias="createdAt")


class MessageSent(WireModel):
    """The Gateway's acknowledgement of one bus write: the new message id."""

    message_id: str = Field(alias="messageId")
    fanout: int | None = None


class SearchPage(WireModel):
    hits: list[dict[str, Any]]
