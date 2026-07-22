from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from .common import WireModel


CommandState = Literal[
    "queued", "claimed", "started", "completed", "failed", "cancelled"
]


class QueueReceipt(WireModel):
    command_id: str = Field(alias="commandId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    state: CommandState
    revision: int
    seq: int


class QueueCommand(WireModel):
    command_id: str = Field(alias="commandId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    text: str = ""
    state: CommandState
    mode: Literal["queue", "redirect"] | None = None
    revision: int = 0
    seq: int = 0
    created_at: int = Field(default=0, alias="createdAt")
    error: str | None = None


class QueueSnapshot(WireModel):
    target: str
    session_id: str | None = Field(default=None, alias="sessionId")
    turn_active: bool = Field(default=False, alias="turnActive")
    steer_capability: Literal[
        "native_steer", "interrupt_and_send", "none"
    ] = Field(default="none", alias="steerCapability")
    seq: int = 0
    revision: int = 0
    commands: list[QueueCommand] = Field(default_factory=list)


class SteerResult(WireModel):
    accepted: bool
    delivery: str
    turn_id: str | None = Field(default=None, alias="turnId")


class InterruptResult(WireModel):
    interrupted: bool
    command_id: str | None = Field(default=None, alias="commandId")
    state: Literal["completed"] = "completed"


class CommandParam(WireModel):
    name: str
    type: str
    required: bool = False
    enum: list[str] | None = None


class CommandDescriptor(WireModel):
    name: str
    command_class: str = Field(alias="class")
    title: str | None = None
    description: str | None = None
    invocation: str
    needs_turn: bool = Field(default=False, alias="needsTurn")
    args: list[CommandParam] = Field(default_factory=list)


class CommandCatalog(WireModel):
    harness: str | None = None
    catalog_version: str = Field(alias="catalogVersion")
    commands: list[CommandDescriptor] = Field(default_factory=list)


class QueueMutationResult(WireModel):
    client_mutation_id: str = Field(alias="clientMutationId")
    command_id: str | None = Field(default=None, alias="commandId")
    session_id: str | None = Field(default=None, alias="sessionId")
    state: CommandState
    steer_capability: Literal[
        "native_steer", "interrupt_and_send", "none"
    ] = Field(alias="steerCapability")
    revision: int | None = None
    seq: int


class CommandResult(WireModel):
    ok: bool
    error: str | None = None
    code: str | None = None
    payload: dict[str, Any] = Field(default_factory=dict)
