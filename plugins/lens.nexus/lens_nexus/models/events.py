from __future__ import annotations

from pydantic import Field
from typing import Literal

from .common import WireModel


class ToolCall(WireModel):
    id: str
    name: str
    status: str
    args: str = ""
    result: str = ""


class Event(WireModel):
    id: str | None = None
    channel: Literal["reasoning"] | None = Field(default=None, exclude_if=lambda value: value is None)
    message_id: str | None = Field(default=None, alias="messageId")
    stream_event_id: str | int | None = Field(default=None, alias="streamEventId")
    source_seq: str | int | None = Field(default=None, alias="sourceSeq")
    role: str
    from_: str | None = Field(default=None, alias="from")
    when: int
    text: str
    tool: ToolCall | None = None
