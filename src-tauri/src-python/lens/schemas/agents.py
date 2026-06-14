"""Agent wire shapes — agent definitions/meta, resolution, and the
agent-level mutable settings surface."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel


class AgentDirective(BaseModel):
    id: str
    label: str
    text: str = ""
    enabled: bool = True


class AgentDefinition(BaseModel):
    id: str
    name: str
    short_code: str = ""
    description: str = ""
    profile_id: str
    status: str = "enabled"
    instructions: str = ""
    directives: list[AgentDirective] = []
    tool_overrides: dict[str, Any] = {}
    auxiliary_overrides: dict[str, Any] = {}
    io: dict[str, Any] = {}
    created_at: int
    updated_at: int


class AgentMeta(BaseModel):
    id: str
    name: str
    short_code: str = ""
    description: str = ""
    profile_id: str
    status: str = "enabled"
    created_at: int
    updated_at: int
    source: str = "saved"
    session_id: str | None = None
    session_title: str | None = None
    provider: str | None = None
    is_running: bool = False
    active_task_id: str | None = None
    hydration_state: str | None = None
    runtime_source: str | None = None


class AgentListResult(BaseModel):
    agents: list[AgentMeta]


class SaveAgentArgs(BaseModel):
    id: str | None = None
    name: str
    short_code: str = ""
    description: str = ""
    profile_id: str
    status: str = "enabled"
    instructions: str = ""
    directives: list[AgentDirective] = []
    tool_overrides: dict[str, Any] = {}
    auxiliary_overrides: dict[str, Any] = {}
    io: dict[str, Any] = {}


class GetAgentArgs(BaseModel):
    agent_id: str


class DeleteAgentArgs(BaseModel):
    agent_id: str


class ResolveAgentArgs(BaseModel):
    agent_id: str | None = None
    draft: dict[str, Any] | None = None


class AgentResolvedRuntime(BaseModel):
    agent: dict[str, Any]
    profile: dict[str, Any]
    tools: list[dict[str, Any]] = []
    auxiliaries: list[dict[str, Any]] = []
    directives: list[dict[str, Any]] = []
    composed_instructions: str = ""
    composed_profile: dict[str, Any]


class AgentSettingsResult(BaseModel):
    # Flat dict of field → value. Includes immutable read-only fields
    # (provider, scaffolds) so the UI can display them; only the
    # mutable subset is honored by update_agent_settings.
    settings: dict[str, Any]
    mutable_fields: list[str]


class UpdateAgentSettingsArgs(BaseModel):
    updates: dict[str, Any]
