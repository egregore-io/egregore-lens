from __future__ import annotations

from typing import Any

from pydantic import Field, field_validator

from .common import WireModel
from .subagents import Subagent, parse_subagents_field


class Identity(WireModel):
    name: str
    session_id: str | None = Field(default=None, alias="sessionId")
    principal_id: str | None = Field(default=None, alias="principalId")
    kind: str | None = None
    tier: str | None = None
    locality: str | None = None
    project: str | None = None
    scopes: list[str] | None = None


class Member(WireModel):
    agent_id: str | None = Field(default=None, alias="agentId")
    identity: str | None = None
    kind: str | None = None
    tier: str | None = None
    name: str
    session_id: str = Field(alias="sessionId")
    agent: str | None = None
    presence: str
    current_work: str | None = Field(default=None, alias="currentWork")
    remote: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    node: str | None = Field(default=None, exclude_if=lambda value: value is None)
    remote_name: str | None = Field(
        default=None, alias="remoteName", exclude_if=lambda value: value is None
    )
    subagents: list[Subagent] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    turn_active: bool | None = Field(
        default=None, alias="turnActive", exclude_if=lambda value: value is None
    )
    background_tasks: int | None = Field(
        default=None, alias="backgroundTasks", exclude_if=lambda value: value is None
    )

    @field_validator("subagents", mode="before")
    @classmethod
    def _parse_subagents(cls, value: Any) -> list[Subagent] | None:
        return parse_subagents_field(value)


class MembersPage(WireModel):
    members: list[Member]
