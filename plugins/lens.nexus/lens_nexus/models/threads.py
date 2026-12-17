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
    client_message_id: str | None = Field(default=None, alias="clientMessageId", exclude_if=lambda value: value is None)
    from_self: bool | None = Field(default=None, alias="fromSelf", exclude_if=lambda value: value is None)
    from_: str = Field(alias="from")
    # The sender's provenance kind ("notification" for a peer delivery report).
    from_kind: str | None = Field(default=None, alias="fromKind", exclude_if=lambda value: value is None)
    when: int
    summary: str | None = None
    body: str
    # A queued peer DM's Gateway delivery state (waiting_for_peer, delivered,
    # not_delivered) with its waiting reason or error, when the Gateway sends it.
    delivery_status: str | None = Field(default=None, alias="deliveryStatus", exclude_if=lambda value: value is None)
    waiting_reason: str | None = Field(default=None, alias="waitingReason", exclude_if=lambda value: value is None)
    delivery_error: str | None = Field(default=None, alias="deliveryError", exclude_if=lambda value: value is None)


class HistoryPage(WireModel):
    entries: list[HistoryEntry]
