from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, StrictInt, StrictStr, field_validator, model_validator

from .common import WireModel


MAX_MODEL_ID_BYTES = 256
MAX_MODEL_TEXT_BYTES = 1024
MAX_CATALOG_MODELS = 1024
MAX_MODEL_OPTIONS = 64
MAX_OPTION_VALUES = 64
MAX_SELECTION_OPTIONS = 64

CommandState = Literal[
    "queued", "claimed", "started", "completed", "failed", "cancelled"
]
SessionModelCatalogAvailability = Literal[
    "selectable", "unsupported", "unavailable"
]


def _byte_length(value: str) -> int:
    return len(value.encode("utf-8"))


def _validate_id(value: str, field: str) -> str:
    if not value:
        raise ValueError(f"{field} must not be empty")
    if _byte_length(value) > MAX_MODEL_ID_BYTES:
        raise ValueError(f"{field} exceeds {MAX_MODEL_ID_BYTES} bytes")
    return value


def _validate_text(
    value: str,
    field: str,
    *,
    allow_empty: bool = False,
) -> str:
    if not value and not allow_empty:
        raise ValueError(f"{field} must not be empty")
    if _byte_length(value) > MAX_MODEL_TEXT_BYTES:
        raise ValueError(f"{field} exceeds {MAX_MODEL_TEXT_BYTES} bytes")
    return value


def _validate_option_entries(
    options: dict[str, str],
    field: str,
) -> dict[str, str]:
    if len(options) > MAX_SELECTION_OPTIONS:
        raise ValueError(f"{field} has too many entries")
    for key, value in options.items():
        _validate_id(key, f"{field} key")
        _validate_id(value, f"{field}.{key}")
    return options


class SessionModelOptionDescriptor(WireModel):
    id: StrictStr
    display_name: StrictStr = Field(alias="displayName")
    values: list[StrictStr] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _valid_id(cls, value: str) -> str:
        return _validate_id(value, "model option id")

    @field_validator("display_name")
    @classmethod
    def _valid_display_name(cls, value: str) -> str:
        return _validate_text(value, "model option displayName")

    @field_validator("values")
    @classmethod
    def _valid_values(cls, values: list[str]) -> list[str]:
        if len(values) > MAX_OPTION_VALUES:
            raise ValueError("model option has too many values")
        seen: set[str] = set()
        for value in values:
            _validate_id(value, "model option value")
            if value in seen:
                raise ValueError("duplicate model option value")
            seen.add(value)
        return values


class SessionModelDescriptor(WireModel):
    id: StrictStr
    display_name: StrictStr = Field(alias="displayName")
    provider_id: StrictStr | None = Field(default=None, alias="providerId")
    description: StrictStr | None = None
    options: list[SessionModelOptionDescriptor] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _valid_id(cls, value: str) -> str:
        return _validate_id(value, "model id")

    @field_validator("display_name")
    @classmethod
    def _valid_display_name(cls, value: str) -> str:
        return _validate_text(value, "model displayName")

    @field_validator("provider_id")
    @classmethod
    def _valid_provider_id(cls, value: str | None) -> str | None:
        return (
            _validate_id(value, "model providerId")
            if value is not None
            else None
        )

    @field_validator("description")
    @classmethod
    def _valid_description(cls, value: str | None) -> str | None:
        return (
            _validate_text(
                value,
                "model description",
                allow_empty=True,
            )
            if value is not None
            else None
        )

    @field_validator("options")
    @classmethod
    def _valid_options(
        cls,
        options: list[SessionModelOptionDescriptor],
    ) -> list[SessionModelOptionDescriptor]:
        if len(options) > MAX_MODEL_OPTIONS:
            raise ValueError("model has too many options")
        ids = [option.id for option in options]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate model option id")
        return options


class SessionModelCatalogReason(WireModel):
    code: StrictInt
    message: StrictStr

    @field_validator("code")
    @classmethod
    def _valid_code(cls, value: int) -> int:
        if value < -(2**31) or value > 2**31 - 1:
            raise ValueError("catalog reason code exceeds i32")
        return value

    @field_validator("message")
    @classmethod
    def _valid_message(cls, value: str) -> str:
        return _validate_text(value, "catalog reason message")


class AppliedSessionModel(WireModel):
    catalog_revision: StrictStr = Field(alias="catalogRevision")
    model_id: StrictStr = Field(alias="modelId")
    options: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    runtime_id: StrictStr = Field(alias="runtimeId")
    adapter_generation: StrictStr = Field(alias="adapterGeneration")
    native_ack_id: StrictStr = Field(alias="nativeAckId")

    @field_validator(
        "catalog_revision",
        "model_id",
        "runtime_id",
        "adapter_generation",
        "native_ack_id",
    )
    @classmethod
    def _valid_id(cls, value: str, info) -> str:
        return _validate_id(value, f"appliedModel {info.field_name}")

    @field_validator("options")
    @classmethod
    def _valid_options(cls, options: dict[str, str]) -> dict[str, str]:
        return _validate_option_entries(options, "appliedModel options")


class SessionModelCatalog(WireModel):
    agent_id: StrictStr = Field(alias="agentId")
    session_id: StrictStr = Field(alias="sessionId")
    runtime_id: StrictStr = Field(alias="runtimeId")
    adapter_generation: StrictStr = Field(alias="adapterGeneration")
    catalog_revision: StrictStr = Field(alias="catalogRevision")
    availability: SessionModelCatalogAvailability
    models: list[SessionModelDescriptor] = Field(default_factory=list)
    active: AppliedSessionModel | None = None
    reason: SessionModelCatalogReason | None = None

    @field_validator(
        "agent_id",
        "session_id",
        "runtime_id",
        "adapter_generation",
        "catalog_revision",
    )
    @classmethod
    def _valid_id(cls, value: str, info) -> str:
        return _validate_id(value, f"catalog {info.field_name}")

    @model_validator(mode="after")
    def _valid_catalog(self) -> "SessionModelCatalog":
        if self.availability == "selectable" and not self.models:
            raise ValueError(
                "a selectable catalog must offer at least one model"
            )
        if self.availability != "selectable" and self.models:
            raise ValueError("a non-selectable catalog must not carry models")
        if len(self.models) > MAX_CATALOG_MODELS:
            raise ValueError("catalog has too many models")
        model_ids = [model.id for model in self.models]
        if len(model_ids) != len(set(model_ids)):
            raise ValueError("duplicate model id")
        if self.active is not None and (
            self.active.runtime_id != self.runtime_id
            or self.active.adapter_generation != self.adapter_generation
            or self.active.catalog_revision != self.catalog_revision
        ):
            raise ValueError(
                "active model proof must match the catalog runtime, "
                "adapter generation, and revision"
            )
        return self


class FrozenSessionModelSelection(WireModel):
    catalog_revision: StrictStr = Field(alias="catalogRevision")
    model_id: StrictStr = Field(alias="modelId")
    options: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    expected_session_id: StrictStr = Field(alias="expectedSessionId")
    expected_runtime_id: StrictStr = Field(alias="expectedRuntimeId")
    expected_adapter_generation: StrictStr = Field(
        alias="expectedAdapterGeneration"
    )

    @field_validator(
        "catalog_revision",
        "model_id",
        "expected_session_id",
        "expected_runtime_id",
        "expected_adapter_generation",
    )
    @classmethod
    def _valid_id(cls, value: str, info) -> str:
        return _validate_id(value, f"selection {info.field_name}")

    @field_validator("options")
    @classmethod
    def _valid_options(cls, options: dict[str, str]) -> dict[str, str]:
        return _validate_option_entries(options, "selection options")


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
