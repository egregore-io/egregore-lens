from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator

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

    @model_validator(mode="before")
    @classmethod
    def _unversioned_catalog(cls, value: Any) -> Any:
        if isinstance(value, dict) and "version" in value:
            raise ValueError("the legacy session model catalog is unversioned")
        return value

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


class SessionModelCatalogBinding(WireModel):
    agent_id: StrictStr = Field(alias="agentId", min_length=1)
    runtime_id: StrictStr = Field(alias="runtimeId", min_length=1)
    session_id: StrictStr = Field(alias="sessionId", min_length=1)


class ConfiguredSessionModelOption(WireModel):
    # Forwarded from the native selector; missing native keys are omitted in JSON.
    config_id: Any = Field(default=None, alias="configId")
    value: Any = None


EffortAvailability = Literal["available", "unavailable", "unsupported"]


class ReportedSessionModel(WireModel):
    """Native observation; configured state is not response-generation evidence."""

    kind: Literal["configured", "responseReported"]
    model_id: StrictStr = Field(alias="modelId", min_length=1)
    source: StrictStr = Field(min_length=1)
    observed_at: StrictInt = Field(alias="observedAt", ge=-9007199254740991, le=9007199254740991)
    effort: StrictStr | None = None
    choice_id: StrictStr | None = Field(default=None, alias="choiceId", min_length=1)
    provider_id: StrictStr | None = Field(default=None, alias="providerId")
    native_session_id: StrictStr | None = Field(default=None, alias="nativeSessionId")
    native_turn_id: StrictStr | None = Field(default=None, alias="nativeTurnId")
    native_message_id: StrictStr | None = Field(default=None, alias="nativeMessageId")
    native_reported_at: StrictInt | None = Field(
        default=None, alias="nativeReportedAt", ge=-9007199254740991, le=9007199254740991
    )


class HeadedSessionModelOption(WireModel):
    model_id: StrictStr = Field(alias="modelId", min_length=1)
    name: StrictStr
    efforts: list[StrictStr]
    alias: StrictBool | None = None
    description: StrictStr | None = None
    resolved_model_id: StrictStr | None = Field(default=None, alias="resolvedModelId", min_length=1)
    effort_availability: EffortAvailability | None = Field(default=None, alias="effortAvailability")


class HeadedSessionModelCatalog(WireModel):
    source: StrictStr = Field(min_length=1)
    options: list[HeadedSessionModelOption]
    global_default_risk: StrictBool | None = Field(default=None, alias="globalDefaultRisk")
    note: StrictStr | None = None
    effort_availability: EffortAvailability | None = Field(default=None, alias="effortAvailability")
    effort_reason: StrictStr | None = Field(default=None, alias="effortReason")


class NativeConfigSessionModelCatalog(WireModel):
    """Gateway projection of native ACP configuration for the exact binding."""

    version: Literal[1]
    binding: SessionModelCatalogBinding
    backend: Literal["acp", "headed", "unsupported"]
    revision: StrictInt = Field(ge=0, le=9007199254740991)
    availability: Literal["available", "unavailable", "unsupported"]
    reason: StrictStr | None
    effort_availability: EffortAvailability | None = Field(default=None, alias="effortAvailability")
    # Gateway retains the raw native options, including groups and ACP extensions.
    config_options: list[Any] = Field(alias="configOptions")
    selectors: list[dict[str, Any]]
    configured: list[ConfiguredSessionModelOption]
    models: Any = None
    reported_active: ReportedSessionModel | None = Field(alias="reportedActive")
    reported_active_reason: StrictStr | None = Field(default=None, alias="reportedActiveReason")
    model_catalog: HeadedSessionModelCatalog | None = Field(default=None, alias="modelCatalog")
    # Switch delivery facts are forwarded, never interpreted as an applied receipt.
    model_switch: dict[str, Any] | None = Field(default=None, alias="modelSwitch")
    history_capabilities: dict[str, Any] | None = Field(default=None, alias="historyCapabilities")
    methods: list[StrictStr]

    @field_validator("version", mode="before")
    @classmethod
    def _supported_version(cls, version: Any) -> int:
        if type(version) is not int or version != 1:
            raise ValueError("unsupported session model catalog version; expected integer 1")
        return version

    @property
    def agent_id(self) -> str:
        return self.binding.agent_id

    @property
    def session_id(self) -> str:
        return self.binding.session_id

    @property
    def runtime_id(self) -> str:
        return self.binding.runtime_id


NativeModelConfigureMethod = Literal[
    "_nexus/session/queue_model_switch", "session/set_config_option"
]


class NativeModelRequest(WireModel):
    """Correlation from this native mutation's direct receipt, not a shared read."""

    binding_id: StrictStr = Field(alias="bindingId", min_length=1, max_length=256)
    request_id: StrictInt = Field(alias="requestId", ge=1, le=9007199254740991)
    model_id: StrictStr = Field(alias="modelId", min_length=1, max_length=1024)
    effort: StrictStr | None = Field(default=None, min_length=1, max_length=1024, exclude_if=lambda value: value is None)

    @field_validator("binding_id")
    @classmethod
    def _bounded_binding_id(cls, value: str) -> str:
        if not value.strip() or _byte_length(value) > 256:
            raise ValueError("native binding id must be nonblank and at most 256 bytes")
        return value

    @field_validator("model_id", "effort")
    @classmethod
    def _bounded_receipt_value(cls, value: str | None) -> str | None:
        if value is not None and _byte_length(value) > 1024:
            raise ValueError("native request value exceeds 1024 bytes")
        return value


class NativeConfiguredModel(WireModel):
    """Configured-state acknowledgement from this ACP setter's native result."""

    config_id: StrictStr = Field(alias="configId", min_length=1, max_length=1024)
    value: StrictStr = Field(min_length=1, max_length=1024)

    @field_validator("config_id", "value")
    @classmethod
    def _bounded_config_value(cls, value: str) -> str:
        if _byte_length(value) > 1024:
            raise ValueError("native configured value exceeds 1024 bytes")
        return value


class ConfigureSessionModelResult(WireModel):
    """RPC delivery outcome, never proof that the requested model ran a turn."""

    status: Literal["acknowledged", "rejected", "unknown"]
    method: NativeModelConfigureMethod | None = None
    catalog: NativeConfigSessionModelCatalog | None = None
    native_request: NativeModelRequest | None = Field(
        default=None, alias="nativeRequest", exclude_if=lambda value: value is None
    )
    configured: NativeConfiguredModel | None = Field(default=None, exclude_if=lambda value: value is None)
    error_code: StrictInt | None = Field(
        default=None, alias="errorCode", ge=-9007199254740991, le=9007199254740991
    )

    @model_validator(mode="after")
    def _proven_local_refusal(self) -> "ConfigureSessionModelResult":
        if self.method is None and (self.status != "rejected" or self.error_code != -32602):
            raise ValueError("only a proven local refusal may omit the native method")
        if self.native_request is not None and (
            self.status != "acknowledged" or self.method != "_nexus/session/queue_model_switch"
        ):
            raise ValueError("native request correlation requires a direct headed acknowledgement")
        if self.configured is not None and (
            self.status != "acknowledged" or self.method != "session/set_config_option"
        ):
            raise ValueError("configured evidence requires a direct ACP setter acknowledgement")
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
    command_id: StrictStr = Field(alias="commandId", min_length=1)
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    state: CommandState
    revision: StrictInt = Field(ge=0, le=9007199254740991)
    seq: StrictInt = Field(ge=0, le=9007199254740991)


class TerminalCommandReceipt(WireModel):
    t: Literal["command.receipt"] = "command.receipt"
    command_kind: StrictStr = Field(alias="commandKind", min_length=1)
    command_id: StrictStr = Field(alias="commandId", min_length=1)
    client_id: StrictStr = Field(alias="clientId", min_length=1)
    session_id: StrictStr = Field(alias="sessionId", min_length=1)
    state: Literal["completed", "failed"]
    revision: StrictInt = Field(ge=0, le=9007199254740991)
    seq: StrictInt = Field(ge=0, le=9007199254740991)
    caller_id: StrictStr = Field(alias="callerId", min_length=1)
    caller_kind: StrictStr = Field(alias="callerKind", min_length=1)
    caller_name: StrictStr = Field(alias="callerName", min_length=1)
    caller_session_id: StrictStr = Field(alias="callerSessionId", min_length=1)
    caller_agent_id: StrictStr | None = Field(
        default=None, alias="callerAgentId", exclude_if=lambda value: value is None
    )
    caller_principal_id: StrictStr | None = Field(
        default=None, alias="callerPrincipalId", exclude_if=lambda value: value is None
    )
    result: Any = Field(default=None, exclude_if=lambda value: value is None)
    error: dict[str, Any] | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def validate_terminal(self):
        for value in (
            self.command_kind, self.command_id, self.client_id, self.session_id,
            self.caller_id, self.caller_kind, self.caller_name, self.caller_session_id,
            self.caller_agent_id, self.caller_principal_id,
        ):
            if value is not None and (not value.strip() or _byte_length(value) > 256):
                raise ValueError("invalid terminal identity")
        if self.caller_id != (self.caller_agent_id or self.caller_session_id):
            raise ValueError("terminal caller identity conflict")
        if self.state == "completed":
            if "error" in self.model_fields_set:
                raise ValueError("completed terminal cannot have an error")
        else:
            if "result" in self.model_fields_set or not isinstance(self.error, dict):
                raise ValueError("failed terminal requires structured error only")
            code = self.error.get("code")
            if type(code) is not int or not -2147483648 <= code <= 2147483647:
                raise ValueError("terminal error code must be signed32")
            if not isinstance(self.error.get("message"), str):
                raise ValueError("terminal error requires a message")
        return self


class QueueCommand(WireModel):
    native_queued: StrictBool | None = Field(
        default=None, alias="nativeQueued", exclude_if=lambda value: value is None
    )
    command_id: str = Field(alias="commandId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    text: str = ""
    state: CommandState
    mode: Literal["queue", "redirect"] | None = None
    revision: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    seq: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    created_at: int = Field(default=0, alias="createdAt")
    error: str | None = None
    error_code: StrictInt | None = Field(default=None, alias="errorCode", ge=-2147483648, le=2147483647)
    # the Gateway's structured terminal reason (error_json.reason), e.g.
    # "interrupted" for a prompt Stop cut off before any reply. A malformed value
    # is dropped, never a reason to refuse the whole queue read.
    error_reason: str | None = Field(
        default=None, alias="errorReason", exclude_if=lambda value: value is None
    )
    correlation_owned: StrictBool | None = Field(default=None, alias="correlationOwned")

    @field_validator("error_reason", mode="wrap")
    @classmethod
    def _bounded_error_reason(cls, value: Any, handler: Any) -> str | None:
        if isinstance(value, str) and 0 < len(value) <= 64 and value.isascii() and value.isprintable():
            return value
        return None


class QueueTurnObservation(WireModel):
    session_id: StrictStr = Field(alias="sessionId", min_length=1)
    state: Literal["verifiedIdle", "nativeOpen", "unknown", "unavailable"]
    owner: StrictStr | None = Field(
        default=None, min_length=1, exclude_if=lambda value: value is None
    )
    revision: StrictInt | None = Field(
        default=None, ge=0, le=9007199254740991,
        exclude_if=lambda value: value is None,
    )
    steer_capability: Literal[
        "native_steer", "interrupt_and_send", "none"
    ] = Field(alias="steerCapability")

    @model_validator(mode="after")
    def validate_stamp(self):
        if (self.owner is None) != (self.revision is None):
            raise ValueError("observation owner and revision must be paired")
        if self.owner is not None and not self.owner.strip():
            raise ValueError("observation owner must be nonempty")
        if self.state in ("verifiedIdle", "nativeOpen") and self.owner is None:
            raise ValueError("positive observation requires an owner stamp")
        return self


NativeQueueItemOrigin = Literal["operator", "bus", "terminal"]
NativeQueueSendNowTrigger = Literal["manual", "auto_threshold"]


class NativeQueueTrayItem(WireModel):
    index: StrictInt = Field(ge=0, le=9007199254740991)
    preview: StrictStr = ""
    truncated: StrictBool = False
    send_now: StrictBool = Field(default=False, alias="sendNow")
    origin: NativeQueueItemOrigin = "terminal"
    message_count: StrictInt = Field(default=1, alias="messageCount", ge=1, le=9007199254740991)
    message_ids: list[StrictStr] = Field(default_factory=list, alias="messageIds")
    command_id: StrictStr | None = Field(
        default=None, alias="commandId", exclude_if=lambda value: value is None
    )
    client_message_id: StrictStr | None = Field(
        default=None, alias="clientMessageId", exclude_if=lambda value: value is None
    )


class NativeQueueOverflowItem(WireModel):
    index: StrictInt = Field(ge=0, le=9007199254740991)
    origin: NativeQueueItemOrigin = "bus"
    id: StrictStr = Field(min_length=1)
    from_: StrictStr | None = Field(
        default=None, alias="from", exclude_if=lambda value: value is None
    )
    preview: StrictStr = ""
    created_at: StrictInt = Field(default=0, alias="createdAt", ge=0, le=9007199254740991)
    client_message_id: StrictStr | None = Field(
        default=None, alias="clientMessageId", exclude_if=lambda value: value is None
    )


class NativeQueueSendNowEvent(WireModel):
    seq: StrictInt = Field(ge=1, le=9007199254740991)
    trigger: NativeQueueSendNowTrigger
    tray_count: StrictInt = Field(default=0, alias="trayCount", ge=0, le=9007199254740991)
    message_count: StrictInt = Field(default=0, alias="messageCount", ge=0, le=9007199254740991)
    triggered_at: StrictInt = Field(default=0, alias="triggeredAt", ge=0, le=9007199254740991)


class NativeQueueState(WireModel):
    session_id: StrictStr = Field(alias="sessionId", min_length=1)
    owner: StrictStr | None = Field(
        default=None, min_length=1, exclude_if=lambda value: value is None
    )
    revision: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    tray_observable: StrictBool = Field(default=False, alias="trayObservable")
    tray_count: StrictInt = Field(default=0, alias="trayCount", ge=0, le=9007199254740991)
    tray_message_count: StrictInt = Field(default=0, alias="trayMessageCount", ge=0, le=9007199254740991)
    tray_capacity: StrictInt = Field(default=0, alias="trayCapacity", ge=0, le=9007199254740991)
    auto_send_now_threshold: StrictInt = Field(
        default=0, alias="autoSendNowThreshold", ge=0, le=9007199254740991
    )
    send_now_available: StrictBool = Field(default=False, alias="sendNowAvailable")
    sending: StrictBool = False
    tray: list[NativeQueueTrayItem] = Field(default_factory=list)
    overflow_count: StrictInt = Field(default=0, alias="overflowCount", ge=0, le=9007199254740991)
    overflow: list[NativeQueueOverflowItem] = Field(default_factory=list)
    last_send_now: NativeQueueSendNowEvent | None = Field(
        default=None, alias="lastSendNow", exclude_if=lambda value: value is None
    )


class QueueSnapshot(WireModel):
    observation: QueueTurnObservation | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    native_queue: NativeQueueState | None = Field(
        default=None, alias="nativeQueue", exclude_if=lambda value: value is None
    )
    target: str
    session_id: str | None = Field(default=None, alias="sessionId")
    turn_active: bool = Field(default=False, alias="turnActive")
    steer_capability: Literal[
        "native_steer", "interrupt_and_send", "none"
    ] = Field(default="none", alias="steerCapability")
    seq: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    revision: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    commands: list[QueueCommand] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_observation_session(self):
        if (
            self.observation is not None
            and self.observation.session_id != self.session_id
        ):
            raise ValueError("observation does not match the queue session")
        if (
            self.native_queue is not None
            and self.native_queue.session_id != self.session_id
        ):
            raise ValueError("nativeQueue does not match the queue session")
        return self


class DeliveryConfirmation(WireModel):
    session_id: StrictStr = Field(alias="sessionId", min_length=1)
    client_message_id: StrictStr = Field(alias="clientMessageId", min_length=1)
    confirmed_by: StrictStr = Field(alias="confirmedBy", min_length=1)
    tier: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    state: Literal["sent", "delivered", "completed", "in_context", "accepted"] = "sent"


class PromptOutcome(WireModel):
    disposition: Literal["acknowledged", "ack_pending_uncertain", "terminal_uncertain"]
    session_id: StrictStr = Field(alias="sessionId", min_length=1)
    client_message_id: StrictStr = Field(alias="clientMessageId", min_length=1)
    receipt: QueueReceipt | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    terminal: TerminalCommandReceipt | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    queue_terminal: QueueCommand | None = Field(
        default=None, alias="queueTerminal", exclude_if=lambda value: value is None
    )
    delivery: DeliveryConfirmation | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    source_generation: StrictStr | None = Field(
        default=None, alias="sourceGeneration", exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def validate_evidence(self):
        evidence = [
            item
            for item in (self.receipt, self.terminal, self.queue_terminal, self.delivery)
            if item is not None
        ]
        if self.disposition == "ack_pending_uncertain":
            if evidence:
                raise ValueError("awaiting ACK cannot invent receipt evidence")
            return self
        if len(evidence) != 1:
            raise ValueError("durable disposition requires exactly one actual receipt")
        item = evidence[0]
        client_id = (
            item.client_id if isinstance(item, TerminalCommandReceipt)
            else item.client_message_id
        )
        if item.session_id != self.session_id or client_id != self.client_message_id:
            raise ValueError("prompt outcome identity mismatch")
        if (
            isinstance(item, TerminalCommandReceipt)
            and item.command_kind not in {"harness.prompt", "harness.steer"}
        ):
            raise ValueError("prompt outcome requires prompt terminal")
        if self.queue_terminal is not None and item.state not in ("completed", "failed", "cancelled"):
            raise ValueError("queue terminal must be terminal")
        code = (
            self.terminal.error.get("code") if self.terminal and self.terminal.error
            else self.queue_terminal.error_code if self.queue_terminal else None
        )
        uncertain = (
            not isinstance(item, DeliveryConfirmation)
            and item.state == "failed"
            and code == -32011
        )
        if uncertain != (self.disposition == "terminal_uncertain"):
            raise ValueError("terminal uncertainty requires structured durable code")
        return self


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


class SwitchSessionModeResult(WireModel):
    ok: StrictBool
    session_id: StrictStr = Field(alias="sessionId")
    agent_id: StrictStr = Field(alias="agentId")
    mode: Literal["headed", "headless"]
    transport_mode: StrictStr = Field(alias="transportMode")
    runtime_id: StrictStr | None = Field(
        default=None, alias="runtimeId", exclude_if=lambda value: value is None
    )
