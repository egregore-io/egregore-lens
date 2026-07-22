from __future__ import annotations

from pydantic import Field

from .common import WireModel


class Identity(WireModel):
    name: str
    session_id: str | None = Field(default=None, alias="sessionId")
    principal_id: str | None = Field(default=None, alias="principalId")
    kind: str | None = None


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


class MembersPage(WireModel):
    members: list[Member]
