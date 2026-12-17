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
    # 201 for a DM to an approved peer that is away: the Gateway queued it.
    queued: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    delivery_status: str | None = Field(default=None, alias="deliveryStatus", exclude_if=lambda value: value is None)
    waiting_reason: str | None = Field(default=None, alias="waitingReason", exclude_if=lambda value: value is None)


class SearchPage(WireModel):
    hits: list[dict[str, Any]]
