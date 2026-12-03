"""Canonical runtime snapshot server frames, not a durable replay cursor."""
from typing import Annotated, Any, Literal

from pydantic import ConfigDict, Field, StrictBool, StrictInt, StrictStr, TypeAdapter, field_validator, model_validator

from .agents import RuntimeIncarnation, SupervisionReport
from .runtime_telemetry import Identity, MAX_SAFE, RuntimeModelReport, Source, TelemetryWire
from .subagents import Subagent, parse_subagents_field

LifecycleTime = Annotated[int, Field(strict=True)] | Annotated[float, Field(strict=True, allow_inf_nan=False)]
Sequence = Annotated[int, Field(strict=True, ge=1, le=MAX_SAFE)]


class RuntimeSnapshotRow(TelemetryWire):
    runtime_id: Identity
    agent_id: Identity
    harness: Identity
    presence: Literal["online", "busy", "offline", "needs_setup", "not_responding"]
    active: StrictBool
    started_at: LifecycleTime
    stopped_at: LifecycleTime | None = None
    last_heartbeat: LifecycleTime | None = None
    cwd: StrictStr | None = None
    transport: StrictStr | None = None
    model_report: RuntimeModelReport | None = None
    supervision_report: SupervisionReport | None = Field(
        default=None, alias="supervisionReport", exclude_if=lambda value: value is None
    )
    incarnation: RuntimeIncarnation | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    incarnation_revision: StrictInt | None = Field(
        default=None,
        alias="incarnationRevision",
        ge=0,
        le=MAX_SAFE,
        exclude_if=lambda value: value is None,
    )
    subagents: list[Subagent] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @field_validator("subagents", mode="before")
    @classmethod
    def _parse_subagents(cls, value: Any) -> list[Subagent] | None:
        return parse_subagents_field(value)


class _Envelope(TelemetryWire):
    model_config = ConfigDict(extra="forbid")
    subscription_id: Source
    agent_id: Identity
    sequence: Sequence


class RuntimeSnapshotFrame(_Envelope):
    t: Literal["runtime.snapshot"]
    runtimes: list[RuntimeSnapshotRow]

    @model_validator(mode="after")
    def check_owners(self):
        ids = [row.runtime_id for row in self.runtimes]
        if len(set(ids)) != len(ids) or any(row.agent_id != self.agent_id for row in self.runtimes):
            raise ValueError("runtime snapshot ownership mismatch")
        return self


class RuntimeUnavailableFrame(_Envelope):
    t: Literal["runtime.unavailable"]
    reason: Literal["unauthorized", "notFound", "unavailable", "invalidSnapshot"]


_FRAME = TypeAdapter(Annotated[RuntimeSnapshotFrame | RuntimeUnavailableFrame, Field(discriminator="t")])


def parse_runtime_snapshot(value: Any) -> dict[str, Any]:
    """Validate an entire frame before handing any row to a subscriber."""
    return _FRAME.validate_python(value).model_dump(by_alias=True, exclude_none=True)
