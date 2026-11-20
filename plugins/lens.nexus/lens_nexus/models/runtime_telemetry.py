"""Canonical observation-only runtime reports; no counters are inferred or summed."""
from __future__ import annotations

import unicodedata
from typing import Annotated, Generic, Literal, TypeVar

from pydantic import AfterValidator, ConfigDict, Field, StrictBool, StrictStr, model_validator
from pydantic.alias_generators import to_camel
from .common import WireModel

MAX_SAFE = 2**53 - 1
# Unicode White_Space, matching Rust trim; Python str.isspace also includes U+001C–1F.
RUST_SPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"

def nonblank(value: str) -> str:
    if not value.strip(RUST_SPACE) or any(unicodedata.category(c) == "Cs" for c in value):
        raise ValueError("expected nonblank Unicode identity")
    return value

def bounded_identity(value: str, limit: int = 1024) -> str:
    nonblank(value)
    if len(value.encode("utf-8")) > limit or any(unicodedata.category(c) == "Cc" for c in value):
        raise ValueError("expected bounded control-free identity")
    return value

Identity = Annotated[StrictStr, AfterValidator(bounded_identity)]
Source = Annotated[StrictStr, AfterValidator(lambda v: bounded_identity(v, 128))]
ModelId = Annotated[StrictStr, AfterValidator(nonblank)]
Counter = Annotated[int, Field(strict=True, ge=0, le=MAX_SAFE)]
Timestamp = Annotated[int, Field(strict=True, ge=-MAX_SAFE, le=MAX_SAFE)]
Quantity = Annotated[float, Field(strict=True, ge=0, le=MAX_SAFE, allow_inf_nan=False)]
Capability = Literal["supported", "unsupported", "unverified"]

class TelemetryWire(WireModel):
    model_config = ConfigDict(alias_generator=to_camel)

class TelemetryMetadata(TelemetryWire):
    native_session_id: Identity
    source: Source
    observed_at: Timestamp
    native_reported_at: Timestamp | None = None

class TelemetryModelIdentity(TelemetryWire):
    model_id: Identity
    provider_id: Identity | None = None

class TokenUsageObservation(TelemetryWire):
    metadata: TelemetryMetadata
    scope: Literal["turn", "sessionCumulative", "lastResponse", "lastPrompt"]
    counter_id: Identity
    reset_id: Identity | None = None
    native_turn_id: Identity | None = None
    model: TelemetryModelIdentity | None = None
    input_tokens: Counter | None = None
    output_tokens: Counter | None = None
    cache_read_tokens: Counter | None = None
    cache_write_tokens: Counter | None = None
    reasoning_tokens: Counter | None = None
    total_tokens: Counter | None = None

    @model_validator(mode="after")
    def check_usage(self):
        if self.scope == "turn" and self.native_turn_id is None:
            raise ValueError("turn usage requires nativeTurnId")
        if all(v is None for v in (self.input_tokens, self.output_tokens, self.cache_read_tokens,
                                  self.cache_write_tokens, self.reasoning_tokens, self.total_tokens)):
            raise ValueError("usage requires a metric")
        return self

class ContextTokenValue(TelemetryWire):
    value: Counter
    provenance: Literal["native", "derived", "estimated"]
    basis: Identity | None = None

    @model_validator(mode="after")
    def check_basis(self):
        if self.provenance != "native" and self.basis is None:
            raise ValueError("non-native context value requires basis")
        return self

class ContextPercentageValue(ContextTokenValue):
    value: Quantity

class ContextObservation(TelemetryWire):
    metadata: TelemetryMetadata
    model: TelemetryModelIdentity | None = None
    effective_capacity_tokens: ContextTokenValue | None = None
    used_tokens: ContextTokenValue | None = None
    remaining_tokens: ContextTokenValue | None = None
    used_percent: ContextPercentageValue | None = None
    remaining_percent: ContextPercentageValue | None = None
    output_reserve_tokens: ContextTokenValue | None = None
    compaction_count: Counter | None = None
    reset_id: Identity | None = None

    @model_validator(mode="after")
    def check_context(self):
        if all(v is None for v in (self.effective_capacity_tokens, self.used_tokens, self.remaining_tokens,
                                  self.used_percent, self.remaining_percent)):
            raise ValueError("context requires a metric")
        if self.effective_capacity_tokens is not None and self.effective_capacity_tokens.value == 0:
            raise ValueError("capacity must be positive")
        if self.remaining_percent is not None and self.remaining_percent.value > 100:
            raise ValueError("remaining percent exceeds 100")
        return self

class QuotaWindow(TelemetryWire):
    window_id: Identity
    units: Identity
    used: Quantity | None = None
    remaining: Quantity | None = None
    limit: Quantity | None = None
    used_percent: Quantity | None = None
    remaining_percent: Quantity | None = None
    resets_at: Timestamp | None = None
    window_seconds: Counter | None = None

    @model_validator(mode="after")
    def check_window(self):
        if all(v is None for v in (self.used, self.remaining, self.limit, self.used_percent, self.remaining_percent)):
            raise ValueError("quota window requires a metric")
        if self.remaining_percent is not None and self.remaining_percent > 100:
            raise ValueError("remaining percent exceeds 100")
        if self.window_seconds == 0:
            raise ValueError("window must be positive")
        return self

class AccountQuotaObservation(TelemetryWire):
    metadata: TelemetryMetadata
    provider_id: Identity
    account_id: Identity | None = None
    windows: list[QuotaWindow] = Field(min_length=1, max_length=16)

    @model_validator(mode="after")
    def unique_windows(self):
        if len({w.window_id for w in self.windows}) != len(self.windows):
            raise ValueError("duplicate quota window")
        return self

Observation = TypeVar("Observation")
class TelemetrySlot(TelemetryWire, Generic[Observation]):
    status: Literal["observed", "unknown", "invalid"]
    capability: Capability
    observation: Observation | None = None

    @model_validator(mode="after")
    def check_slot(self):
        if self.status == "observed":
            if self.capability != "supported" or self.observation is None:
                raise ValueError("observed requires support and observation")
        elif self.observation is not None:
            raise ValueError("unavailable slot cannot carry observation")
        return self

class RuntimeTelemetry(TelemetryWire):
    usage: TelemetrySlot[TokenUsageObservation]
    context: TelemetrySlot[ContextObservation]
    quota: TelemetrySlot[AccountQuotaObservation]

class ModelObservation(TelemetryWire):
    model_id: ModelId
    provider_id: ModelId | None = None
    source: Source
    observed_at: Timestamp
    native_session_id: ModelId | None = None
    native_turn_id: ModelId | None = None
    native_message_id: ModelId | None = None
    native_reported_at: Timestamp | None = None

class ObservedModel(TelemetryWire):
    model_config = ConfigDict(extra="forbid")
    status: Literal["observed"]
    capability: Literal["supported"]
    observation: ModelObservation

class UnknownModel(TelemetryWire):
    model_config = ConfigDict(extra="forbid")
    status: Literal["unknown"]
    capability: Capability
    reason: Literal["awaitingNativeMetadata", "notInCurrentConfiguration", "observerReplaced"] | None = None

class InvalidModel(TelemetryWire):
    model_config = ConfigDict(extra="forbid")
    status: Literal["invalid"]
    capability: Capability
    reason: Literal["corruptStoredMetadata", "malformedNativeMetadata", "ambiguousModelSelection", "conflictingNativeMetadata"]

ModelEvidence = Annotated[ObservedModel | UnknownModel | InvalidModel, Field(discriminator="status")]

class RuntimeModelReport(TelemetryWire):
    backend: Source
    observer_active: StrictBool
    report_revision: Annotated[int, Field(strict=True, ge=1, le=MAX_SAFE)]
    configured: ModelEvidence
    turn_selected: ModelEvidence
    response_reported: ModelEvidence
    telemetry: RuntimeTelemetry | None = None

    @model_validator(mode="after")
    def check_tombstone(self):
        if self.backend == "unknown" and (self.observer_active or self.telemetry is not None or not all(
            isinstance(slot, InvalidModel) and slot.capability == "unverified" and slot.reason == "corruptStoredMetadata"
            for slot in (self.configured, self.turn_selected, self.response_reported)
        )):
            raise ValueError("unknown backend requires inactive corrupt-storage tombstone")
        return self
