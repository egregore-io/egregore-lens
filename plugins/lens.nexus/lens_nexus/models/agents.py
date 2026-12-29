from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from pydantic import ConfigDict, Field, StrictInt, StrictStr, field_validator, model_serializer, model_validator

from .common import WireModel
from .runtime_telemetry import RuntimeModelReport
from .subagents import Subagent, parse_subagents_field

_MAX_SAFE_INT = 9007199254740991
_INCARNATION_ID_RE = re.compile(r"^ri_[0-9a-f]{64}$")

RuntimeLifecycleMemoryUnavailableReason = Literal[
    "unsupported_platform",
    "process_unavailable",
    "ownership_changed",
    "measurement_failed",
    "idle_not_confirmed",
]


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


class RuntimeIncarnation(WireModel):
    """Stable opaque native process incarnation witness (Nexus 2abcf06c)."""

    model_config = ConfigDict(
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
    )

    id: StrictStr = Field(min_length=67, max_length=67)
    started_at: StrictInt = Field(alias="startedAt", ge=0, le=_MAX_SAFE_INT)

    @field_validator("id")
    @classmethod
    def _valid_incarnation_id(cls, value: str) -> str:
        if not _INCARNATION_ID_RE.fullmatch(value):
            raise ValueError("invalid incarnation id")
        return value


class RuntimeLifecycleMemoryAvailable(WireModel):
    """Measured process-tree RSS change across a checked stop and rebound idle (Nexus a0955b23)."""

    model_config = ConfigDict(
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
    )

    state: Literal["available"]
    method: Literal["process_tree_rss"]
    rss_before_bytes: StrictInt = Field(alias="rssBeforeBytes", ge=0, le=_MAX_SAFE_INT)
    rss_after_bytes: StrictInt = Field(alias="rssAfterBytes", ge=0, le=_MAX_SAFE_INT)
    memory_freed_bytes: StrictInt = Field(alias="memoryFreedBytes", ge=0, le=_MAX_SAFE_INT)


class RuntimeLifecycleMemoryUnavailable(WireModel):
    """Explicitly unavailable RSS measurement (Nexus a0955b23); never fabricates zero bytes."""

    model_config = ConfigDict(
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
    )

    state: Literal["unavailable"]
    reason: RuntimeLifecycleMemoryUnavailableReason
    rss_before_bytes: StrictInt | None = Field(
        default=None,
        alias="rssBeforeBytes",
        ge=0,
        le=_MAX_SAFE_INT,
        exclude_if=lambda value: value is None,
    )


RuntimeLifecycleMemory = Annotated[
    RuntimeLifecycleMemoryAvailable | RuntimeLifecycleMemoryUnavailable,
    Field(discriminator="state"),
]


class RuntimeLifecycleStatus(WireModel):
    """Exact-target operator lifecycle status read (Nexus 54fee9fe / a0955b23 / 2abcf06c)."""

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
    detail: StrictStr | None = Field(
        default=None, max_length=2000, exclude_if=lambda value: value is None
    )
    memory: RuntimeLifecycleMemory | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    rebound_incarnation: RuntimeIncarnation | None = Field(
        default=None,
        alias="reboundIncarnation",
        exclude_if=lambda value: value is None,
    )
    revision: StrictInt = Field(ge=0, le=_MAX_SAFE_INT)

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

    @model_validator(mode="after")
    def _validate_rebound_incarnation_action(self) -> "RuntimeLifecycleStatus":
        if self.action == "stop" and self.rebound_incarnation is not None:
            raise ValueError("stop lifecycle status cannot carry reboundIncarnation")
        return self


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
    stopped_at: int | None = Field(
        default=None, alias="stoppedAt", exclude_if=lambda value: value is None
    )
    last_heartbeat: int | None = Field(default=None, alias="lastHeartbeat")
    incarnation: RuntimeIncarnation | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    incarnation_revision: StrictInt | None = Field(
        default=None,
        alias="incarnationRevision",
        ge=0,
        le=_MAX_SAFE_INT,
        exclude_if=lambda value: value is None,
    )
    capabilities: list[str] | None = None
    model: str | None = None
    account_login_handle: StrictStr | None = Field(
        default=None, alias="accountLoginHandle", exclude_if=lambda value: value is None
    )
    account_login_name: StrictStr | None = Field(
        default=None, alias="accountLoginName", exclude_if=lambda value: value is None
    )
    model_report: RuntimeModelReport | None = Field(default=None, alias="modelReport")
    remote: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    node: str | None = Field(default=None, exclude_if=lambda value: value is None)
    supervision_report: SupervisionReport | None = Field(
        default=None, alias="supervisionReport", exclude_if=lambda value: value is None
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

    @model_serializer(mode="wrap")
    def _preserve_explicit_null_account_login_name(self, handler):
        data = handler(self)
        if (
            isinstance(data, dict)
            and "account_login_name" in self.model_fields_set
            and self.account_login_name is None
        ):
            data["accountLoginName"] = None
        return data


class AgentEnvelope(WireModel):
    agent: Agent
    runtimes: list[Runtime]


class RuntimesPage(WireModel):
    runtimes: list[Runtime]
