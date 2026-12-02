from __future__ import annotations

from typing import Any, Literal

from pydantic import ConfigDict, Field, StrictInt, StrictStr, field_validator

from .common import WireModel
from .runtime_telemetry import RuntimeModelReport
from .subagents import Subagent, parse_subagents_field


RuntimeLifecycleAction = Literal["restart", "stop", "resume"]
RuntimeLifecycleJournalStatus = Literal["pending", "claimed", "done", "error"]
RuntimeLifecyclePhase = Literal[
    "queued",
    "waiting_for_idle",
    "stopping",
    "resuming",
    "stopped",
    "resumed",
    "failed",
    "unknown",
    "cancelled",
]
RuntimeLifecycleReason = Literal[
    "busy",
    "pending_input",
    "draft_present",
    "unobservable",
    "subagents",
    "approval_pending",
    "operator_stopped",
    "not_running",
    "invalid_native_identity",
    "ownership_changed",
    "exit_unconfirmed",
    "outcome_unconfirmed",
    "wait_timed_out",
    "shutdown",
    "superseded",
    "resume_failed",
]


def _validate_lifecycle_id(value: str, field: str) -> str:
    if (
        not value
        or len(value) > 256
        or value != value.strip()
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise ValueError(f"invalid {field}")
    return value


class SupervisionReport(WireModel):
    state: str | None = None
    reason: str | None = None
    detail: str | None = None


class RuntimeLifecycleReceipt(WireModel):
    """Generic durable command 202 acceptance receipt (not lifecycle phase/readiness)."""

    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)
    status: RuntimeLifecycleJournalStatus
    created_at: StrictInt = Field(alias="createdAt")
    revision: StrictInt = Field(ge=0)
    seq: StrictInt = Field(ge=0)
    session_id: StrictStr | None = Field(
        default=None, alias="sessionId", exclude_if=lambda value: value is None
    )

    @field_validator("command_id")
    @classmethod
    def _valid_command_id(cls, value: str) -> str:
        return _validate_lifecycle_id(value, "commandId")

    @field_validator("session_id")
    @classmethod
    def _valid_session_id(cls, value: str | None) -> str | None:
        return _validate_lifecycle_id(value, "sessionId") if value is not None else None


class RuntimeLifecycleStatus(WireModel):
    """Exact-target operator lifecycle status read; no nested result or RSS fields."""

    model_config = ConfigDict(
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
    )

    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)
    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    action: RuntimeLifecycleAction
    phase: RuntimeLifecyclePhase
    reason: RuntimeLifecycleReason | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    revision: StrictInt = Field(ge=0)

    @field_validator("command_id")
    @classmethod
    def _valid_command_id(cls, value: str) -> str:
        return _validate_lifecycle_id(value, "commandId")

    @field_validator("agent_id")
    @classmethod
    def _valid_agent_id(cls, value: str) -> str:
        return _validate_lifecycle_id(value, "agentId")

    @field_validator("session_id")
    @classmethod
    def _valid_session_id(cls, value: str) -> str:
        return _validate_lifecycle_id(value, "sessionId")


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
    stopped_at: int | None = Field(
        default=None, alias="stoppedAt", exclude_if=lambda value: value is None
    )
    last_heartbeat: int | None = Field(default=None, alias="lastHeartbeat")
    capabilities: list[str] | None = None
    model: str | None = None
    model_report: RuntimeModelReport | None = Field(default=None, alias="modelReport")
    supervision_report: SupervisionReport | None = Field(
        default=None, alias="supervisionReport", exclude_if=lambda value: value is None
    )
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
