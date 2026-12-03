from __future__ import annotations

from typing import Any

from pydantic import Field, field_validator

from .common import WireModel
from .runtime_telemetry import RuntimeModelReport
from .subagents import Subagent, parse_subagents_field


class Agent(WireModel):
    agent_id: str = Field(alias="agentId")
    name: str
    tier: str | None = None
    disabled: bool
    remote: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    node: str | None = Field(default=None, exclude_if=lambda value: value is None)
    remote_name: str | None = Field(
        default=None, alias="remoteName", exclude_if=lambda value: value is None
    )


class Runtime(WireModel):
    name: str | None = None
    runtime_id: str | None = Field(default=None, alias="runtimeId")
    agent_id: str | None = Field(default=None, alias="agentId")
    active: bool | None = None
    transport: str | None = None
    presence: str
    harness: str
    cwd: str | None = None
    started_at: int | None = Field(default=None, alias="startedAt")
    last_heartbeat: int | None = Field(default=None, alias="lastHeartbeat")
    capabilities: list[str] | None = None
    model: str | None = None
    model_report: RuntimeModelReport | None = Field(default=None, alias="modelReport")
    remote: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    node: str | None = Field(default=None, exclude_if=lambda value: value is None)
    subagents: list[Subagent] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @field_validator("subagents", mode="before")
    @classmethod
    def _parse_subagents(cls, value: Any) -> list[Subagent] | None:
        return parse_subagents_field(value)


class AgentEnvelope(WireModel):
    agent: Agent
    runtimes: list[Runtime]


class RuntimesPage(WireModel):
    runtimes: list[Runtime]
