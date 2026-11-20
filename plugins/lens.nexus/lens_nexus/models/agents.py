from __future__ import annotations

from pydantic import Field

from .common import WireModel
from .runtime_telemetry import RuntimeModelReport


class Agent(WireModel):
    agent_id: str = Field(alias="agentId")
    name: str
    tier: str | None = None
    disabled: bool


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


class AgentEnvelope(WireModel):
    agent: Agent
    runtimes: list[Runtime]


class RuntimesPage(WireModel):
    runtimes: list[Runtime]
