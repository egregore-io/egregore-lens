"""Nexus bridge domain schemas.

Wire types mirror the nexus gateway contract (parked snapshot at
``src/runtime/nexus/contract/``; field provenance: editor's stated contract +
shapes observed from the live daemon — the authoritative deploy snapshot
wins on any divergence). JSON is camelCase on the nexus wire; these models
declare aliases so the bridge passes gateway payloads through unchanged.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal, get_args

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    RootModel,
    SecretStr,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
    model_serializer,
)

from lens_nexus.models import (
    AppliedSessionModel,
    ApproveEnrollmentResult,
    DeviceAuthKind,
    DeviceKind,
    DeviceScope,
    DevicesOverview,
    FrozenSessionModelSelection,
    IssuedEnrollment,
    OwnerAuthState,
    OwnerDeviceRole,
    OwnerSignupChallengeResult,
    OwnerSignupRegisterResult,
    PeerGrant,
    PeerGrantCapability,
    PeerGrantsPage,
    PeerGrantsRevokeAllResult,
    PeerGrantSubjectKind,
    PeerGrantUpsertResult,
    PeerInvite,
    PeerInviteCreateResult,
    PeerInviteGrantSpec,
    PeerInvitePreviewResult,
    PeerInvitesPage,
    PeerLink,
    PeerLinkActionResult,
    PeerLinkDetailResult,
    PeerLinkMode,
    PeerLinksPage,
    PeerLinkUpsertResult,
    PeerSessionHitlStatusResult,
    PeerSessionPresenceResult,
    PeerSharedThread,
    PeerSharedThreadsPage,
    RefuseEnrollmentResult,
    RemoteAccessCarrierMode,
    RemoteAccessSettingsResult,
    OwnerPasskeyRevokeResult,
    RevokeDeviceResult,
    RevokeScope,
    RuntimeIncarnation,
    RuntimeLifecycleAction,
    RuntimeLifecycleJournalStatus,
    RuntimeLifecycleMemory,
    RuntimeLifecyclePhase,
    RuntimeLifecycleReason,
    SessionModelCatalog,
    NativeConfigSessionModelCatalog,
    Subagent,
    SupervisionReport,
    UpdateDeviceGrantsResult,
    parse_subagents_field,
)
from lens_nexus.models.sessions import (
    ConfigureSessionModelResult,
    NativeQueueState,
    PromptOutcome,
    QueueTurnObservation,
)
from lens_nexus.models.runtime_telemetry import RuntimeModelReport

from .terminal import terminal


class NexusPromptOutcome(PromptOutcome):
    """Existing prompt command outcome; handled is not native delivery."""


class _Camel(BaseModel):
    # serialize_by_alias: the bridge's to_jsonable calls model_dump() with no
    # args — without this, results cross the IPC as snake_case and the FE
    # (reading camelCase) sees undefined fields. The live bug: 'Agent
    # sessions 1' because every member's sessionId dumped as session_id.
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)


class NexusStatusResult(_Camel):
    """Bridge → gateway health. `connected` false is a FIRST-CLASS state the
    surfaces must render loudly (never a silent empty)."""

    configured: bool
    connected: bool
    gateway_url: str | None = Field(default=None, alias="gatewayUrl")
    local_gateway_url: str | None = Field(
        default=None, alias="localGatewayUrl", exclude_if=lambda value: value is None
    )
    offline_gateway_url: str | None = Field(
        default=None, alias="offlineGatewayUrl", exclude_if=lambda value: value is None
    )
    send_now_available: bool = Field(
        default=False, alias="sendNowAvailable", exclude_if=lambda value: not value
    )
    agent_avatar_available: bool = Field(
        default=False, alias="agentAvatarAvailable", exclude_if=lambda value: not value
    )
    #: Lists a program's models before an agent exists, and takes one at launch.
    launch_model_available: bool = Field(
        default=False, alias="launchModelAvailable", exclude_if=lambda value: not value
    )
    return_when_starting_available: bool = Field(
        default=False,
        alias="returnWhenStartingAvailable",
        exclude_if=lambda value: not value,
    )
    #: False where Lens cannot open the terminal of an agent on this computer: then no way to one is shown.
    local_agent_terminals: bool = Field(
        default_factory=lambda: terminal.local_agent_terminals_supported(),
        alias="localAgentTerminals", exclude_if=lambda value: value,
    )
    capabilities_version: int | None = Field(
        default=None, alias="capabilitiesVersion"
    )
    error: str | None = None
    # Send-readiness is NOT connectivity: the writable agent-session WS needs
    # the (nexus_human + nexus_csrf) pair or a bearer. Surfaces key the
    # sign-in affordance off this, never off any renderer-local identity echo.
    write_authenticated: bool = Field(default=False, alias="writeAuthenticated")
    # Verified human Admin principal with `agent:lifecycle` (or `admin:*`) scope.
    # `writeAuthenticated` alone is insufficient for lifecycle controls.
    agent_lifecycle_authorized: bool = Field(
        default=False,
        alias="agentLifecycleAuthorized",
        exclude_if=lambda value: not value,
    )
    recording_mode: Literal["gateway", "bridge"] = Field(
        default="gateway", alias="recordingMode"
    )
    local_operator_name: str | None = Field(default=None, alias="localOperatorName")
    local_operator_project: str | None = Field(default=None, alias="localOperatorProject")
    source_generation: str | None = Field(
        default=None, alias="sourceGeneration", exclude_if=lambda value: value is None
    )
    gateway_push_unsupported: bool = Field(
        default=False,
        alias="gatewayPushUnsupported",
        exclude_if=lambda value: not value,
    )
    gateway_push_unsupported_error: str | None = Field(
        default=None,
        alias="gatewayPushUnsupportedError",
        exclude_if=lambda value: value is None,
    )


class NexusEmptyArgs(_Camel):
    pass


class NexusLocalBridgeModeArgs(_Camel):
    enabled: StrictBool
    agents_subscribed: StrictBool = Field(default=False, alias="agentsSubscribed")


class NexusHarnessLaunchable(_Camel):
    headed: StrictBool
    headless: StrictBool


HarnessKind = Literal["claude", "codex", "agy", "opencode", "hermes"]


def _known_harnesses(rows: Any) -> Any:
    # A newer Gateway may include programs this Lens cannot launch yet.
    if not isinstance(rows, list):
        return rows
    return [row for row in rows if not (
        isinstance(row, dict) and isinstance(row.get("kind"), str)
        and row["kind"] and row["kind"] not in get_args(HarnessKind)
    )]


class NexusHarnessAvailability(_Camel):
    kind: HarnessKind
    installed: StrictBool
    version: StrictStr | None
    launchable: NexusHarnessLaunchable
    signed_in_state: Literal["signed_in", "signed_out", "unknown"] = Field(alias="signedInState")


class NexusHarnessAvailabilityResult(_Camel):
    checked_at_ms: StrictInt = Field(alias="checkedAtMs")
    harnesses: Annotated[list[NexusHarnessAvailability], BeforeValidator(_known_harnesses)]


class NexusHarnessModelsArgs(_Camel):
    model_config = ConfigDict(extra="forbid")

    kind: HarnessKind
    refresh: StrictBool = False


class NexusHarnessModel(_Camel):
    """One model a program offers before any agent runs. `id` is what a launch takes."""

    id: StrictStr = Field(min_length=1)
    name: StrictStr = Field(min_length=1)
    provider: StrictStr | None = None
    free: StrictBool = False
    #: Needs a sign-in now; false once its provider is signed in.
    requires_sign_in: StrictBool = Field(default=False, alias="requiresSignIn")
    #: Low to high; empty when the model takes no effort.
    efforts: list[StrictStr] = Field(default_factory=list)
    default_effort: StrictStr | None = Field(default=None, alias="defaultEffort")


class NexusHarnessModelsResult(_Camel):
    kind: HarnessKind
    status: Literal["ok", "not_installed", "sign_in_required", "unsupported", "unavailable"]
    refreshing: StrictBool = False
    default_model: StrictStr | None = Field(default=None, alias="defaultModel")
    default_effort: StrictStr | None = Field(default=None, alias="defaultEffort")
    #: What to start on when the program has no configured default; always in `models`.
    suggested_model: StrictStr | None = Field(default=None, alias="suggestedModel")
    #: What to start on right after a provider was connected; left out by an older Gateway.
    suggested_by_provider: dict[StrictStr, StrictStr] = Field(
        default_factory=dict, alias="suggestedByProvider", exclude_if=lambda value: not value
    )
    models: list[NexusHarnessModel] = Field(default_factory=list)


OpenCodeKeyProvider = Literal["opencode", "openai", "anthropic", "google", "openrouter"]
OpenCodeKeyVerdict = Literal["works", "refused", "expired", "no_credit", "not_reached"]


def _known_key_providers(rows: Any) -> Any:
    # A newer Gateway may take keys from makers this Lens cannot name yet.
    if not isinstance(rows, list):
        return rows
    return [row for row in rows if not (
        isinstance(row, dict) and isinstance(row.get("providerId"), str)
        and row["providerId"] and row["providerId"] not in get_args(OpenCodeKeyProvider)
    )]


class _OpenCodeKeyWriteArgs(_Camel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider_id: OpenCodeKeyProvider = Field(alias="providerId")
    #: From the list the person is looking at: a key never goes to another Gateway.
    expected_source_generation: StrictStr = Field(alias="expectedSourceGeneration", min_length=1)


class NexusOpenCodeKeyArgs(_OpenCodeKeyWriteArgs):
    api_key: SecretStr = Field(alias="apiKey", min_length=1, max_length=4096)


class NexusOpenCodeKeyRemoveArgs(_OpenCodeKeyWriteArgs):
    #: The one key the person pressed Remove on.
    credential_id: StrictStr = Field(alias="credentialId", min_length=1, max_length=128)


class NexusOpenCodeCredential(_Camel):
    id: StrictStr = Field(min_length=1)
    kind: Literal["api_key", "oauth", "other"]


class NexusOpenCodeKeyProvider(_Camel):
    provider_id: OpenCodeKeyProvider = Field(alias="providerId")
    configured: StrictBool
    credentials: list[NexusOpenCodeCredential] = Field(default_factory=list)


class NexusOpenCodeKeysResult(_Camel):
    """Which makers OpenCode has a key from. Never a key."""

    source_generation: StrictStr = Field(alias="sourceGeneration")
    #: False: this Nexus takes keys, but OpenCode is not on its computer yet.
    installed: StrictBool
    providers: Annotated[list[NexusOpenCodeKeyProvider], BeforeValidator(_known_key_providers)]


class NexusOpenCodeKeyCheckResult(_Camel):
    provider_id: OpenCodeKeyProvider = Field(alias="providerId")
    verdict: OpenCodeKeyVerdict


class NexusOpenCodeKeySaveResult(_Camel):
    saved: StrictBool
    verdict: OpenCodeKeyVerdict


class NexusHarnessInstallationsArgs(_Camel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", min_length=1)
    expected_source_generation: StrictStr = Field(alias="expectedSourceGeneration", min_length=1)


class NexusHarnessInstallActionArgs(NexusHarnessInstallationsArgs):
    kind: HarnessKind
    action: Literal["start", "cancel", "retry", "code"]
    job_id: StrictStr | None = Field(default=None, alias="jobId", min_length=1, max_length=256)
    code: StrictStr | None = Field(default=None, min_length=1, max_length=8192, repr=False)

    @model_validator(mode="after")
    def validate_action(self):
        if (self.action != "start") != (self.job_id is not None):
            raise ValueError("Only start may omit the installation job ID.")
        if (self.action == "code") != (self.code is not None):
            raise ValueError("A sign-in code belongs only to the code step.")
        return self


class NexusHarnessInstallDetails(_Camel):
    url: StrictStr | None = None
    command: StrictStr | None = None
    folder: StrictStr | None = None
    log: StrictStr | None = Field(default=None, max_length=65536)


class NexusHarnessInstallSignIn(_Camel):
    url: StrictStr = Field(min_length=1, max_length=8192, repr=False)
    code: StrictStr | None = Field(default=None, max_length=8192, repr=False)


class NexusHarnessInstallJob(_Camel):
    job_id: StrictStr = Field(alias="jobId", min_length=1, max_length=256)
    kind: HarnessKind
    revision: StrictInt = Field(ge=0)
    state: Literal["downloading", "checking", "signing_in", "ready", "failed", "cancelled"]
    done_bytes: StrictInt = Field(alias="doneBytes", ge=0)
    total_bytes: StrictInt | None = Field(alias="totalBytes", ge=0)
    reason: StrictStr | None = None
    phase: Literal["preparing", "downloading", "checking", "installing", "finding"] | None = None
    version: StrictStr | None = None
    output: StrictStr | None = Field(default=None, max_length=4096)
    percent: StrictInt | None = Field(default=None, ge=0, le=100)
    details: NexusHarnessInstallDetails | None = None
    sign_in: NexusHarnessInstallSignIn | None = Field(default=None, alias="signIn", repr=False)


class NexusHarnessInstallSupport(_Camel):
    kind: HarnessKind
    supported: StrictBool
    reason: StrictStr | None = None


class NexusHarnessInstallationsResult(_Camel):
    harnesses: Annotated[list[NexusHarnessInstallSupport], BeforeValidator(_known_harnesses)]
    jobs: Annotated[list[NexusHarnessInstallJob], BeforeValidator(_known_harnesses)]


class NexusPromptRejection(_Camel):
    """Local preparation failed before any enqueue; not a transport inference."""
    disposition: Literal["rejected_before_submission"] = "rejected_before_submission"
    session_id: StrictStr = Field(alias="sessionId")
    client_message_id: StrictStr = Field(alias="clientMessageId")
    error: StrictStr


class NexusSteerRefused(_Camel):
    """Nexus refused the redirect by code: no turn was running and nothing was written."""
    disposition: Literal["refused_no_turn"] = "refused_no_turn"
    session_id: StrictStr = Field(alias="sessionId")
    client_message_id: StrictStr = Field(alias="clientMessageId")


class NexusSubmissionInspection(_Camel):
    client_message_id: StrictStr = Field(alias="clientMessageId")
    text: StrictStr
    created_at: StrictInt = Field(alias="createdAt")
    operation: Literal["prompt", "steer"]
    command: Any = None
    lookup_sequence: StrictInt | None = Field(default=None, alias="lookupSequence")
    lookup_revision: StrictInt | None = Field(default=None, alias="lookupRevision")
    status: Literal["searching", "accepted", "unavailable", "operation_changed"]


class NexusQueueDismissal(_Camel):
    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)
    client_message_id: StrictStr | None = Field(default=None, alias="clientMessageId", min_length=1, max_length=256)


class NexusQueueDismissed(NexusQueueDismissal):
    """A stored dismissal matching a selector, with what the row showed when
    it was dismissed: `unconfirmed` or `other`. Diagnostics only: the
    dismissal is final whatever evidence arrives later."""

    evidence: Literal["unconfirmed", "other"]


class NexusQueueDismissResult(_Camel):
    source_generation: StrictStr = Field(alias="sourceGeneration")
    session_id: StrictStr = Field(alias="sessionId")
    # Always computed by the door: no default, so "unknown" is never "none".
    dismissed: list[NexusQueueDismissed]


class NexusSubmissionRecoveryResult(NexusQueueDismissResult):
    source_generation: StrictStr = Field(alias="sourceGeneration")
    session_id: StrictStr = Field(alias="sessionId")
    entries: list[NexusSubmissionInspection]
    session_not_retained: StrictBool | None = Field(
        default=None,
        alias="sessionNotRetained",
        exclude_if=lambda value: value is None,
    )
    retired_reason: Literal["session_not_retained"] | None = Field(
        default=None,
        alias="retiredReason",
        exclude_if=lambda value: value is None,
    )


class NexusThread(_Camel):
    name: str
    thread_id: str | None = Field(default=None, alias="threadId")
    members: list[str]
    last_at: int | None = Field(default=None, alias="lastAt")


class NexusThreadsResult(_Camel):
    threads: list[NexusThread]


class NexusHistoryArgs(_Camel):
    name: str
    limit: int | None = None
    # DM lanes only: view the lane AS this agent (agent<->agent synthetic
    # threads); the gateway honors it when the caller allows override.
    me: str | None = None


class NexusHistoryEntry(_Camel):
    message_id: str | None = Field(default=None, alias="messageId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId", exclude_if=lambda value: value is None)
    from_self: bool | None = Field(default=None, alias="fromSelf", exclude_if=lambda value: value is None)
    from_: str = Field(alias="from")
    # The sender's provenance kind ("notification" for a peer delivery report).
    from_kind: str | None = Field(default=None, alias="fromKind", exclude_if=lambda value: value is None)
    when: int
    summary: str | None = None
    body: str
    # A queued peer DM's Gateway delivery state (waiting_for_peer, delivered,
    # not_delivered) with its waiting reason or error, when the Gateway sends it.
    delivery_status: str | None = Field(default=None, alias="deliveryStatus", exclude_if=lambda value: value is None)
    waiting_reason: str | None = Field(default=None, alias="waitingReason", exclude_if=lambda value: value is None)
    delivery_error: str | None = Field(default=None, alias="deliveryError", exclude_if=lambda value: value is None)


class NexusHistoryResult(_Camel):
    entries: list[NexusHistoryEntry]
    #: Kept channel reads only: the Gateway read, and whether entries
    #: are only messages newer than the anchor (``append``) or the channel's
    #: whole newest window (``replace``).
    gateway_url: str | None = Field(default=None, alias="gatewayUrl")
    mode: Literal["append", "replace"] | None = None
    stored: bool | None = None
    has_before: bool | None = Field(default=None, alias="hasBefore")


NexusSubagent = Subagent


class NexusAgentAvatar(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    kind: Literal["identicon", "image"]
    seed: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    palette: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    mime: Literal["image/png", "image/jpeg", "image/webp"] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    data: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class NexusMember(_Camel):
    # Live gateway (re-pinned) has no agentId on member rows;
    # derived from sessionId when absent. kind/tier are new live fields.
    agent_id: str | None = Field(default=None, alias="agentId")
    identity: str | None = None
    kind: str | None = None
    tier: str | None = None
    name: str
    session_id: str = Field(alias="sessionId")
    # Humans have no harness — agent absent on human rows (Operator registered as
    # a human via login). Defaults to "human" when kind is human, else "other".
    agent: str | None = None
    # Agent affordances joined from agent metadata after the raw Gateway
    # roster is read (metadata.lens.* for launch labels; neutral metadata.role
    # for job_role / jobRole).
    role: str | None = None
    project: str | None = None
    job_role: str | None = Field(
        default=None, alias="jobRole", exclude_if=lambda value: value is None
    )
    avatar: NexusAgentAvatar | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    presence: str
    current_work: str | None = Field(default=None, alias="currentWork")
    remote: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    node: str | None = Field(default=None, exclude_if=lambda value: value is None)
    remote_name: str | None = Field(
        default=None, alias="remoteName", exclude_if=lambda value: value is None
    )
    subagents: list[NexusSubagent] | None = Field(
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


class NexusMembersResult(_Camel):
    members: list[NexusMember]
    local_gateway_origin: str | None = Field(
        default=None, alias="localGatewayOrigin", exclude_if=lambda value: value is None,
    )


class NexusAgentArgs(_Camel):
    agent_id: str = Field(alias="agentId")


class NexusAgent(_Camel):
    agent_id: str = Field(alias="agentId")
    name: str
    tier: str | None = None
    disabled: bool
    # Presentation and role labels populated from GET /agents/:id/metadata
    # (metadata.lens.* for launch labels; neutral metadata.role for job_role),
    # never from the transport identity envelope.
    role: str | None = None
    project: str | None = None
    remote: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    node: str | None = Field(default=None, exclude_if=lambda value: value is None)
    remote_name: str | None = Field(
        default=None, alias="remoteName", exclude_if=lambda value: value is None
    )
    job_role: str | None = Field(
        default=None, alias="jobRole", exclude_if=lambda value: value is None
    )
    avatar: NexusAgentAvatar | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class NexusSetAgentAvatarArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_ref: StrictStr = Field(alias="agentRef", min_length=1, max_length=256)
    avatar: NexusAgentAvatar | None = None
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )


class NexusSetAgentAvatarResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    ok: bool = True
    agent_ref: StrictStr = Field(alias="agentRef")
    avatar: NexusAgentAvatar | None = None


class NexusOperatorProfileGetArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )


class NexusOperatorProfileUpdateArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: StrictStr | None = Field(default=None, max_length=120)
    display_name: StrictStr | None = Field(
        default=None, alias="displayName", max_length=120
    )
    avatar: NexusAgentAvatar | None = None
    email: StrictStr | None = Field(default=None, max_length=320)
    share_email_with_peers: StrictBool | None = Field(
        default=None, alias="shareEmailWithPeers"
    )
    expected_revision: StrictInt | None = Field(
        default=None, alias="expectedRevision", ge=0
    )
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )
    expected_owner_id: StrictStr | None = Field(
        default=None, alias="expectedOwnerId", min_length=1, max_length=256
    )


class NexusOperatorProfileResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    ok: bool = True
    id: StrictStr
    internal_name: StrictStr = Field(alias="internalName")
    display_name: StrictStr | None = Field(default=None, alias="displayName")
    name: StrictStr
    avatar: NexusAgentAvatar | None = None
    email: StrictStr = ""
    share_email_with_peers: StrictBool = Field(
        default=False, alias="shareEmailWithPeers"
    )
    owner_profile_supported: StrictBool = Field(
        default=False, alias="ownerProfileSupported"
    )
    owner_profile_updated_at_ms: StrictInt | None = Field(
        default=None, alias="ownerProfileUpdatedAtMs"
    )
    revision: StrictInt = 0
    source: StrictStr | None = None
    legacy_metadata_cleanup_failed: StrictBool = Field(
        default=False, alias="legacyMetadataCleanupFailed"
    )


class NexusSetAgentJobRoleArgs(_Camel):
    agent_ref: str = Field(alias="agentRef")
    job_role: str | None = Field(default=None, alias="jobRole")
    project: str | None = None
    expected_gateway_url: str | None = Field(
        default=None, alias="expectedGatewayUrl"
    )


class NexusSetAgentJobRoleResult(_Camel):
    ok: bool = True
    agent_ref: str = Field(alias="agentRef")
    job_role: str | None = Field(default=None, alias="jobRole")


class NexusRuntime(_Camel):
    # Live /api/v1/runtimes rows (re-pinned against the deployed
    # gateway) carry runtimeId/agentId/active and NO name — the old required
    # `name` made model_validate throw on every real row, which surfaced as
    # a silent empty runtimes list in the agent brief.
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
        le=9007199254740991,
        exclude_if=lambda value: value is None,
    )
    capabilities: list[str] | None = None
    # Reported model, straight from the gateway row. Optional: absent rows
    # render as "not reported" — nothing downstream may fabricate one.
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
    subagents: list[NexusSubagent] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    turn_active: bool | None = Field(
        default=None, alias="turnActive", exclude_if=lambda value: value is None
    )
    background_tasks: int | None = Field(
        default=None, alias="backgroundTasks", exclude_if=lambda value: value is None
    )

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

    @field_validator("subagents", mode="before")
    @classmethod
    def _parse_subagents(cls, value: Any) -> list[Subagent] | None:
        return parse_subagents_field(value)


class NexusRuntimesResult(_Camel):
    runtimes: list[NexusRuntime]


class NexusAgentShowResult(_Camel):
    agent: NexusAgent
    runtimes: list[NexusRuntime]


class NexusAgentDoctorEntry(_Camel):
    agent_id: str = Field(alias="agentId")
    name: str
    session_id: str = Field(alias="sessionId")
    harness: str
    transport: str
    registry_active: bool = Field(alias="registryActive")
    registry_presence: str = Field(alias="registryPresence")
    registry_session_presence: str | None = Field(default=None, alias="registrySessionPresence")
    registry_os_pid: int | None = Field(default=None, alias="registryOsPid")
    observed_pid_alive: bool | None = Field(default=None, alias="observedPidAlive")
    backend_bound: bool = Field(default=False, alias="backendBound")
    acp_live: bool | None = Field(default=None, alias="acpLive")
    acp_phase: str | None = Field(default=None, alias="acpPhase")
    active_turn: bool = Field(default=False, alias="activeTurn")
    input_health: str = Field(default="unknown", alias="inputHealth")
    prompt_readiness: str = Field(default="unknown", alias="promptReadiness")
    prompt_ready: bool = Field(default=False, alias="promptReady")
    quota_exhausted: bool = Field(default=False, alias="quotaExhausted")
    quota_reset_at: str | None = Field(default=None, alias="quotaResetAt")
    pending_deliveries: int = Field(default=0, alias="pendingDeliveries")
    injecting_deliveries: int = Field(default=0, alias="injectingDeliveries")
    oldest_pending_age_ms: int | None = Field(default=None, alias="oldestPendingAgeMs")
    delivery_stalled: bool = Field(default=False, alias="deliveryStalled")
    discrepancies: list[str] = Field(default_factory=list)
    healthy: bool = True


class NexusAgentDoctorResult(_Camel):
    available: bool
    checked_at_ms: int | None = Field(default=None, alias="checkedAtMs")
    healthy: bool | None = None
    agent: NexusAgentDoctorEntry | None = None
    agents: list[NexusAgentDoctorEntry] = Field(default_factory=list)
    reason: str | None = None


class NexusSetGatewayUrlArgs(_Camel):
    """Manual gateway override (operator affordance): url=None clears back
    to auto-detect; a non-null url is health-probed BEFORE it persists."""

    url: str | None = None


class NexusSearchArgs(_Camel):
    query: str
    limit: int | None = None


class NexusSearchResult(_Camel):
    """Search hits pass through as-is; the gateway shape is authoritative and
    still registry-level in the parked snapshot."""

    hits: list[dict]


class NexusRegisterArgs(_Camel):
    name: str


class NexusQuotaNotificationArgs(_Camel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    provider: Literal["claude", "codex", "agy", "opencode-go", "glm"]
    message: StrictStr = Field(min_length=1, max_length=512)
    event_id: StrictStr = Field(alias="eventId", min_length=1, max_length=256)


class NexusQuotaNotificationResult(_Camel):
    delivered: bool


class NexusActiveAgentsArgs(_Camel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    provider: StrictStr = Field(min_length=1, max_length=64)


class NexusActiveAgent(_Camel):
    name: str
    agent_id: str = Field(default="", alias="agentId")
    session_id: str = Field(default="", alias="sessionId")
    presence: str
    project: str = ""


class NexusActiveAgentsResult(_Camel):
    status: Literal["available", "unavailable"] = "available"
    reason: str | None = None
    agents: list[NexusActiveAgent] = Field(default_factory=list)


class NexusVoiceContext(_Camel):
    model_config = ConfigDict(extra="forbid")
    before: StrictStr = Field(default="", max_length=1024)
    selection: StrictStr = Field(default="", max_length=1024)
    after: StrictStr = Field(default="", max_length=1024)
    cue: Literal["sorry"] = "sorry"


class NexusVoiceCleanupContext(_Camel):
    model_config = ConfigDict(extra="forbid")
    before: StrictStr | None = Field(default=None, max_length=1024)
    selection: StrictStr | None = Field(default=None, max_length=1024)
    after: StrictStr | None = Field(default=None, max_length=1024)
    cue: StrictStr | None = Field(default=None, max_length=50)


class NexusVoiceCleanupArgs(_Camel):
    """Composer dictation cleanup: POST /api/v1/voice/cleanup (reviewer's fast route)."""

    model_config = ConfigDict(extra="forbid")
    transcript: StrictStr = Field(min_length=1, max_length=8192)
    context: NexusVoiceCleanupContext | None = None


class NexusVoiceCleanupResult(_Camel):
    text: StrictStr
    changed: StrictBool
    skipped: StrictBool
    reason: StrictStr | None = None
    model: StrictStr | None = None
    duration_ms: float = Field(alias="durationMs")


class NexusVoiceMetadata(_Camel):
    model_config = ConfigDict(extra="forbid")
    origin: Literal["voice"]
    voice_context: NexusVoiceContext = Field(alias="voiceContext")


class _VoiceSendArgs(_Camel):
    metadata: NexusVoiceMetadata | None = None

    def voice_options(self) -> dict[str, Any]:
        # Leave ordinary sends (including the portable SDK call) unchanged.
        return {"metadata": self.metadata.model_dump(by_alias=True)} if self.metadata else {}


class NexusCommentRelay(_Camel):
    """the DM is the Action Board relaying ``author``'s comment on
    ``thread`` (``T-<n>/TH-<m>`` or ``D-<n>/TH-<m>``). Metadata only: the DM
    body, the envelope agents act on, is sent unchanged."""

    model_config = ConfigDict(extra="forbid")
    source: Literal["action-board"]
    thread: StrictStr = Field(max_length=64, pattern=r"^[TD]-[1-9][0-9]*/TH-[1-9][0-9]*$")
    author: StrictStr = Field(min_length=1, max_length=256)


class NexusCommentDmMetadata(_Camel):
    """A comment DM's metadata: the relay mark, with the voice context when dictated."""

    model_config = ConfigDict(extra="forbid")
    relay: NexusCommentRelay
    origin: Literal["voice"] | None = Field(default=None, exclude_if=lambda value: value is None)
    voice_context: NexusVoiceContext | None = Field(
        default=None, alias="voiceContext", exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def _voice_is_whole(self) -> "NexusCommentDmMetadata":
        if (self.origin is None) != (self.voice_context is None):
            raise ValueError("voice origin and voiceContext come together")
        return self


class NexusDmAgentArgs(_VoiceSendArgs):
    """One DM to one agent by its stable id, for a Lens comment delivery.

    ``expectedGatewayUrl`` is the runtime link's captured source: the DM is
    sent only while the plugin is connected to exactly that Gateway.
    ``idempotencyKey`` makes a retry return the original message."""

    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True, extra="forbid")

    metadata: NexusVoiceMetadata | NexusCommentDmMetadata | None = None
    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    name: StrictStr | None = Field(default=None, max_length=256)
    node: StrictStr | None = Field(default=None, max_length=64)
    message: StrictStr = Field(min_length=1, max_length=20_000)
    idempotency_key: StrictStr = Field(
        alias="idempotencyKey", min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$"
    )
    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", min_length=1, max_length=512)
    # Written in the chat with the agent, not a comment, a notice or words on the card of a question.
    from_chat: StrictBool = Field(default=False, alias="fromChat")

    @field_validator("agent_id", "expected_gateway_url")
    @classmethod
    def _non_blank_required(cls, value: str, info) -> str:
        if not value.strip():
            raise ValueError(f"{info.field_name} must not be empty")
        return value

    @field_validator("name")
    @classmethod
    def _valid_optional_name(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("name must not be empty")
        return value

    @field_validator("node")
    @classmethod
    def _valid_optional_node(cls, value: str | None) -> str | None:
        if value is None:
            return None
        clean = value.strip().lower()
        if not clean or len(clean) > 64:
            raise ValueError("node hint must be 1..64 characters")
        return clean


class NexusMessageArrivedArgs(_Camel):
    """A message that Nexus has taken from the window itself, with where and when it was sent."""

    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True, extra="forbid")

    gateway_url: StrictStr = Field(alias="gatewayUrl", min_length=1, max_length=512)
    sent_at_ms: StrictInt = Field(alias="sentAtMs", ge=0)
    message: StrictStr
    agent_id: StrictStr | None = Field(default=None, alias="agentId", max_length=256)
    name: StrictStr | None = Field(default=None, max_length=256)
    session_id: StrictStr | None = Field(default=None, alias="sessionId", max_length=256)
    from_chat: StrictBool = Field(default=False, alias="fromChat")


class NexusBoardNotificationArgs(_Camel):
    """Send an Action Board automation notification to one agent via
    ``POST /api/v1/notifications`` with server-fixed ``source="lens.action-board"``.
    Callers cannot supply or spoof ``source``."""

    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True, extra="forbid")

    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    message: StrictStr = Field(min_length=1, max_length=20_000)
    idempotency_key: StrictStr = Field(
        alias="idempotencyKey", min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$"
    )
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )

    @field_validator("agent_id")
    @classmethod
    def _non_blank_agent_id(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("agentId must not be empty")
        return value

    @field_validator("expected_gateway_url")
    @classmethod
    def _non_blank_optional_gateway(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("expectedGatewayUrl must not be empty")
        return value


class NexusDmAgentResult(_Camel):
    """``accepted``: the Gateway acknowledged it with ``messageId``.
    ``refused``: nothing was sent. ``unknown``: it may have been sent; a
    retry with the same idempotency key is safe. ``reason`` is plain words."""

    status: Literal["accepted", "refused", "unknown"]
    message_id: str | None = Field(default=None, alias="messageId")
    reason: str = ""
    # Accepted but held for an away peer (Gateway 201 waiting_for_peer).
    queued: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    delivery_status: str | None = Field(default=None, alias="deliveryStatus", exclude_if=lambda value: value is None)
    waiting_reason: str | None = Field(default=None, alias="waitingReason", exclude_if=lambda value: value is None)


class NexusFrozenSessionModelSelection(FrozenSessionModelSelection):
    """Exact target authority frozen with one configured prompt."""


def _normalize_node_hint(value: str | None) -> str | None:
    if value is None:
        return None
    clean = value.strip().lower()
    if not clean or len(clean) > 64:
        raise ValueError("node hint must be 1..64 characters")
    return clean


class _ExactSessionArgs(_Camel):
    agent_id: StrictStr = Field(alias="agentId")
    session_id: StrictStr = Field(alias="sessionId")
    name: StrictStr | None = None
    node: StrictStr | None = None

    @field_validator("agent_id", "session_id")
    @classmethod
    def _valid_exact_session_id(cls, value: str, info) -> str:
        if not value.strip():
            raise ValueError(f"{info.field_name} must not be empty")
        if len(value.encode("utf-8")) > 256:
            raise ValueError(f"{info.field_name} exceeds 256 bytes")
        return value

    @field_validator("name")
    @classmethod
    def _valid_name_hint(cls, value: str | None) -> str | None:
        if value is not None and not value:
            raise ValueError("name hint must not be empty")
        return value

    @field_validator("node")
    @classmethod
    def _valid_node_hint(cls, value: str | None) -> str | None:
        return _normalize_node_hint(value)


class _GatewaySelectorArgs(_Camel):
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl"
    )

    @field_validator("expected_gateway_url")
    @classmethod
    def _valid_gateway_selector(cls, value: str | None) -> str:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("expectedGatewayUrl must be a non-empty gateway URL")
        return value


class NexusAgentRuntimesArgs(NexusAgentArgs, _GatewaySelectorArgs):
    pass


class NexusAgentDoctorArgs(_GatewaySelectorArgs):
    session_id: str | None = Field(default=None, alias="sessionId")
    agent_id: str | None = Field(default=None, alias="agentId")
    name: str | None = None
    include_stopped: bool = Field(default=False, alias="includeStopped")


class _ExactSessionMutationArgs(_ExactSessionArgs, _GatewaySelectorArgs):
    pass


# Thread routes (C35 linked threads). A thread is addressed by its NAME, the
# only identifier the Gateway exposes, so the selector proves the same Gateway
# URL, not the same thread: a rename, or a delete and re-create under the same
# name, is not detected. Omitted: the legacy ambient behaviour. Present: the
# route refuses unless it is exactly the one Gateway the request resolves to.
class NexusExpectedViewer(_Camel):
    local_operator_name: StrictStr = Field(alias="localOperatorName")
    local_operator_project: StrictStr = Field(alias="localOperatorProject")

    @field_validator("local_operator_name", "local_operator_project")
    @classmethod
    def _nonempty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("expected viewer identity must be non-empty")
        return value


class _RosterReadArgs(_GatewaySelectorArgs):
    expected_viewer: NexusExpectedViewer | None = Field(default=None, alias="expectedViewer")

    @model_validator(mode="after")
    def _require_viewer_gateway(self):
        if self.expected_viewer is not None and self.expected_gateway_url is None:
            raise ValueError("expectedViewer requires expectedGatewayUrl")
        return self


class NexusMembersArgs(_RosterReadArgs):
    pass


class NexusThreadsArgs(_RosterReadArgs):
    pass


class NexusRuntimesArgs(_RosterReadArgs):
    """`runtimes`: the fleet runtime rows. With `expectedGatewayUrl`, only that
    Gateway's, read under the same source binding as members and threads.
    With `endedForAgent`, one agent's sessions, the ended ones included."""

    ended_for_agent: StrictStr | None = Field(
        default=None, alias="endedForAgent", min_length=1, max_length=256
    )


class NexusChannelRosterArgs(_GatewaySelectorArgs):
    """`channel_roster`: one Gateway's roster, read only from that Gateway.
    The selector is required: this read has no ambient form."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl")


class NexusRailAgentRef(_Camel):
    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)


class NexusRailUnreadArgs(_GatewaySelectorArgs):
    """`rail_unread`: unread marks for the rail's linked conversations on ONE
    Gateway (required, source-fenced). Bounded: 64 channels, 32 agent chats."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", max_length=4096)
    threads: list[Annotated[StrictStr, Field(min_length=1, max_length=512)]] = Field(
        default_factory=list, max_length=64)
    agents: list[NexusRailAgentRef] = Field(default_factory=list, max_length=32)


class NexusRailMark(_Camel):
    """One conversation's mark. ``unread`` with a ``count`` is exact; with
    ``count`` None it is a dot (``atLeast`` when a lower bound is known).
    ``unknown`` is never zero and never read: the rail shows no mark."""

    kind: Literal["thread", "agent"]
    name: StrictStr | None = None
    agent_id: StrictStr | None = Field(default=None, alias="agentId")
    session_id: StrictStr | None = Field(default=None, alias="sessionId")
    state: Literal["read", "unread", "unknown"]
    count: StrictInt | None = None
    at_least: StrictInt | None = Field(default=None, alias="atLeast")
    reason: StrictStr | None = None


class NexusRailUnreadResult(_Camel):
    gateway_url: StrictStr = Field(alias="gatewayUrl")
    marks: list[NexusRailMark]


class NexusRailSeenArgs(_GatewaySelectorArgs):
    """`rail_seen`: what the operator was shown in one conversation. A
    channel: its newest shown message (id and time). An agent's chat: the
    saved-history root and revision it showed, or ``atHead`` when the
    operator leaves a live chat (the backend reads the head then: saved
    history lags what the live stream already showed)."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", max_length=4096)
    kind: Literal["thread", "agent"]
    name: StrictStr | None = Field(default=None, min_length=1, max_length=512)
    message_id: StrictStr | None = Field(default=None, alias="messageId", min_length=1, max_length=256)
    when: StrictInt | None = Field(default=None, gt=0)
    agent_id: StrictStr | None = Field(default=None, alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr | None = Field(default=None, alias="sessionId", min_length=1, max_length=256)
    root_id: StrictStr | None = Field(default=None, alias="rootId", min_length=1, max_length=4096)
    revision: StrictInt | None = Field(default=None, ge=0)
    at_head: Literal[True] | None = Field(default=None, alias="atHead")

    @model_validator(mode="after")
    def _one_conversation(self):
        thread = (self.name, self.message_id, self.when)
        agent = (self.agent_id, self.session_id)
        position = (self.root_id, self.revision)
        if self.kind == "thread" and (None in thread or any(value is not None for value in (*agent, *position, self.at_head))):
            raise ValueError("a channel mark needs name, messageId and when, and nothing else")
        if self.kind == "agent":
            if None in agent or any(value is not None for value in thread):
                raise ValueError("an agent chat mark needs agentId and sessionId, and no channel fields")
            if self.at_head is not None and any(value is not None for value in position):
                raise ValueError("an agent chat mark is either atHead or rootId and revision")
            if self.at_head is None and None in position:
                raise ValueError("an agent chat mark needs rootId and revision, or atHead")
        return self


class NexusRailSeenResult(_Camel):
    recorded: bool
    reason: StrictStr | None = None


class NexusBannerSilenceSetArgs(_Camel):
    """`banner_silence_set`: entries to merge into the Lens-wide
    banner silence record (per kind; the newer `updatedAt` wins). Shapes are
    checked by `banner_silence.normalize`; malformed entries are dropped."""

    entries: dict[StrictStr, Any] = Field(max_length=16)


class NexusBannerSilenceResult(_Camel):
    """The whole Lens-wide banner silence record after the read or merge."""

    entries: dict[str, Any]


class NexusChannelAnchor(_Camel):
    """One message the renderer holds: the newest (sync) or oldest (scroll
    back). The Gateway's forward/backward cursor is made from it."""

    message_id: StrictStr = Field(alias="messageId", min_length=1)
    when: int


class NexusInboxMarksArgs(_GatewaySelectorArgs):
    """`inbox_marks`: the lane inbox's read state for one agent chat on ONE
    Gateway (required, source-fenced), for the proved local operator."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", max_length=4096)
    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)


class NexusInboxMarksResult(_Camel):
    """``known``: ``since`` (the inbox's first sight of the chat for this
    viewer; what arrived before is not new) and the opened and dismissed item
    ids. ``unknown`` (no proved operator): nothing is stored for the viewer."""

    gateway_url: StrictStr = Field(alias="gatewayUrl")
    state: Literal["known", "unknown"]
    since: StrictInt | None = None
    anchor: StrictStr | None = None
    read: list[StrictStr] = Field(default_factory=list)
    dismissed: list[StrictStr] = Field(default_factory=list)
    reason: StrictStr | None = None


class NexusInboxTimeItem(_Camel):
    """One inbox item to date: its id, and where it came from (a channel, or
    the member who sent it)."""

    id: StrictStr = Field(min_length=1, max_length=256)
    sender: StrictStr | None = Field(default=None, max_length=512)
    thread: StrictStr | None = Field(default=None, max_length=512)


class NexusInboxTimesArgs(_GatewaySelectorArgs):
    """`inbox_times`: the Gateway's creation time of inbox items in one agent's
    lane (``owner`` is the agent's name: its DMs are read as that agent sees
    them). Read once and kept; bounded per call."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", max_length=4096)
    owner: StrictStr = Field(min_length=1, max_length=512)
    items: list[NexusInboxTimeItem] = Field(min_length=1, max_length=256)


class NexusInboxTimesResult(_Camel):
    gateway_url: StrictStr = Field(alias="gatewayUrl")
    #: Message id to its creation time (ms); an id that could not be dated is absent.
    times: dict[StrictStr, StrictInt]


class NexusDmRecencyArgs(_GatewaySelectorArgs):
    """`dm_recency`: when the operator last exchanged a DM with each
    named member, on this Gateway and so across devices. Bounded per call."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", max_length=4096)
    names: list[Annotated[StrictStr, Field(min_length=1, max_length=512)]] = Field(min_length=1, max_length=4096)


class NexusDmRecencyResult(_Camel):
    gateway_url: StrictStr = Field(alias="gatewayUrl")
    #: Member name to the time (ms) of the newest DM either way; a member the
    #: operator never exchanged a DM with is absent.
    times: dict[StrictStr, StrictInt]


class NexusInboxSeenArgs(_GatewaySelectorArgs):
    """`inbox_seen`: items the operator opened (``read``) or, a failed
    delivery, dismissed, in one agent chat's lane inbox; or (``anchor``, one
    item) the newest item the inbox had to show at its first sight."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", max_length=4096)
    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    items: list[Annotated[StrictStr, Field(min_length=1, max_length=256)]] = Field(min_length=1, max_length=256)
    state: Literal["read", "dismissed", "anchor"] = "read"


class NexusThreadHistoryArgs(NexusHistoryArgs, _GatewaySelectorArgs):
    """Thread history. DM history has its own args, NexusDmHistoryArgs; the
    shared NexusHistoryArgs carries no selector, so a selector is never
    silently ignored by a route that does not honour it."""

    #: Lens's kept channel, with ``expectedGatewayUrl`` only: bring
    #: the copy up to date. With ``anchor`` only newer messages are asked for.
    keep: bool = False
    anchor: NexusChannelAnchor | None = None
    #: Read the newest window whole once, to reconcile edits and removals.
    verify: bool = False
    #: One older page before this message (scrolling back).
    before_anchor: NexusChannelAnchor | None = Field(default=None, alias="beforeAnchor")


class NexusThreadHistoryCachedArgs(NexusHistoryArgs, _GatewaySelectorArgs):
    """Lens's kept copy of a channel: never contacts the Gateway.
    Only for a captured Gateway: the copy is keyed by it."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl")


class NexusChatCacheReadArgs(_GatewaySelectorArgs):
    """Read Lens's derived local chat cache without contacting the Gateway."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl")
    kind: Literal["session", "thread", "dm"]
    conversation_key: StrictStr = Field(alias="conversationKey", min_length=1, max_length=512)
    limit: int | None = Field(default=None, ge=1, le=200)
    expected_operator_name: StrictStr | None = Field(default=None, alias="expectedOperatorName", min_length=1)
    expected_operator_project: StrictStr | None = Field(default=None, alias="expectedOperatorProject", min_length=1)


class NexusChatCacheWriteArgs(_GatewaySelectorArgs):
    """Persist a reconciled last-K window in Lens's derived local chat cache."""

    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl")
    kind: Literal["session", "thread", "dm"]
    conversation_key: StrictStr = Field(alias="conversationKey", min_length=1, max_length=512)
    target: StrictStr = Field(min_length=1, max_length=256)
    messages: list[dict[str, Any]] = Field(default_factory=list, max_length=200)
    mode: Literal["replace", "append"] = "replace"
    agent_id: StrictStr | None = Field(default=None, alias="agentId")
    session_id: StrictStr | None = Field(default=None, alias="sessionId")
    limit: int | None = Field(default=None, ge=1, le=200)


class NexusChatCacheClearArgs(_Camel):
    """Clear Lens's derived local chat cache (one conversation, one viewer, or all)."""

    expected_gateway_url: StrictStr | None = Field(default=None, alias="expectedGatewayUrl")
    kind: Literal["session", "thread", "dm"] | None = None
    conversation_key: StrictStr | None = Field(default=None, alias="conversationKey", min_length=1, max_length=512)


class NexusPostArgs(_GatewaySelectorArgs, _VoiceSendArgs):
    thread: str
    message: str
    client_message_id: StrictStr | None = Field(default=None, alias="clientMessageId", pattern=r"^[A-Za-z0-9._:-]{1,128}$")
    expected_thread_id: StrictStr | None = Field(default=None, alias="expectedThreadId", min_length=1)
    expected_source_generation: StrictStr | None = Field(default=None, alias="expectedSourceGeneration", min_length=1)


# DM routes. Answers to an agent's list items in a direct chat are bound to the
# Gateway the DM was read from, as in a channel. Omitted: the legacy ambient
# behaviour. Present: the route reads or sends only through the client captured
# for exactly that Gateway, or refuses.
class NexusDmHistoryArgs(NexusHistoryArgs, _GatewaySelectorArgs):
    pass


class NexusDmArgs(_GatewaySelectorArgs, _VoiceSendArgs):
    name: str
    message: str


class NexusPromptArgs(_ExactSessionMutationArgs, _VoiceSendArgs):
    message: StrictStr
    client_message_id: StrictStr | None = Field(
        default=None,
        alias="clientMessageId",
    )
    model_selection: NexusFrozenSessionModelSelection | None = Field(
        default=None,
        alias="modelSelection",
    )
    retry: bool = False

    @model_validator(mode="after")
    def _present_selection_must_not_be_null(self) -> "NexusPromptArgs":
        if (
            "model_selection" in self.model_fields_set
            and self.model_selection is None
        ):
            raise ValueError("modelSelection must be a non-null object")
        return self

    @field_validator("client_message_id")
    @classmethod
    def _valid_client_message_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not value:
            raise ValueError("clientMessageId must not be empty")
        if len(value.encode("utf-8")) > 256:
            raise ValueError("clientMessageId exceeds 256 bytes")
        return value


class NexusSessionModelsArgs(_ExactSessionArgs, _GatewaySelectorArgs):
    pass


class NexusConfigureModelArgs(_ExactSessionArgs, _GatewaySelectorArgs):
    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl")
    runtime_id: StrictStr = Field(alias="runtimeId", min_length=1, max_length=256)
    native_binding_id: StrictStr | None = Field(default=None, alias="nativeBindingId", min_length=1, max_length=256)
    revision: StrictInt = Field(ge=0, le=9007199254740991)
    model_id: StrictStr = Field(alias="modelId", min_length=1, max_length=1024)
    config_id: StrictStr | None = Field(default=None, alias="configId", min_length=1, max_length=1024)
    effort: StrictStr | None = Field(default=None, min_length=1, max_length=1024)

    @field_validator("native_binding_id")
    @classmethod
    def _bounded_native_binding(cls, value: str | None) -> str | None:
        if value is not None and (not value.strip() or len(value.encode("utf-8")) > 256):
            raise ValueError("nativeBindingId must be nonblank and at most 256 bytes")
        return value


class NexusConfigureOptionArgs(_ExactSessionArgs, _GatewaySelectorArgs):
    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl")
    runtime_id: StrictStr = Field(alias="runtimeId", min_length=1, max_length=256)
    revision: StrictInt = Field(ge=0, le=9007199254740991)
    config_id: StrictStr = Field(alias="configId", min_length=1, max_length=1024)
    value: StrictStr = Field(min_length=1, max_length=1024)


class NexusForkSessionArgs(_ExactSessionArgs, _GatewaySelectorArgs):
    expected_gateway_url: StrictStr | None = Field(default=None, alias="expectedGatewayUrl")
    message_id: StrictStr | None = Field(default=None, alias="messageId")
    message_ordinal: StrictInt | None = Field(default=None, alias="messageOrdinal", ge=0)
    native_message_id: StrictStr | None = Field(default=None, alias="nativeMessageId")
    native_turn_id: StrictStr | None = Field(default=None, alias="nativeTurnId")
    cwd: StrictStr | None = None
    label: StrictStr | None = None
    mode: StrictStr | None = None


class NexusRewindSessionArgs(_ExactSessionArgs, _GatewaySelectorArgs):
    expected_gateway_url: StrictStr | None = Field(default=None, alias="expectedGatewayUrl")
    message_id: StrictStr | None = Field(default=None, alias="messageId")
    message_ordinal: StrictInt | None = Field(default=None, alias="messageOrdinal", ge=0)
    native_message_id: StrictStr | None = Field(default=None, alias="nativeMessageId")
    native_turn_id: StrictStr | None = Field(default=None, alias="nativeTurnId")
    target_prompt_text: StrictStr | None = Field(default=None, alias="targetPromptText")
    steps_from_newest: StrictInt | None = Field(default=None, alias="stepsFromNewest", ge=0)
    context_only: bool = Field(default=True, alias="contextOnly")
    reason: StrictStr | None = None


class NexusSessionHistoryResult(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    session_id: StrictStr = Field(alias="sessionId")
    agent_id: StrictStr = Field(alias="agentId")
    agent_name: StrictStr = Field(alias="agentName")
    parent_session_id: StrictStr = Field(alias="parentSessionId")
    fork_kind: StrictStr = Field(alias="forkKind")
    harness: StrictStr
    original_preserved: bool = Field(default=True, alias="originalPreserved")
    in_place: bool = Field(default=False, alias="inPlace")
    native_session_id: StrictStr | None = Field(default=None, alias="nativeSessionId")
    previous_native_session_id: StrictStr | None = Field(default=None, alias="previousNativeSessionId")
    warnings: list[StrictStr] = Field(default_factory=list)


class NexusConfigureModelResult(ConfigureSessionModelResult):
    refusal_reason: Literal["catalog_changed"] | None = Field(default=None, alias="refusalReason")

    @model_serializer
    def _serialize_configuration(self) -> dict[str, Any]:
        return {
            "status": self.status, "method": self.method,
            "catalog": self.catalog.model_dump(by_alias=True, exclude_unset=True) if self.catalog else None,
            "errorCode": self.error_code,
            **({"refusalReason": self.refusal_reason} if self.refusal_reason else {}),
            **({"nativeRequest": self.native_request.model_dump(by_alias=True, exclude_none=True)} if self.native_request else {}),
            **({"configured": self.configured.model_dump(by_alias=True)} if self.configured else {}),
        }


class NexusSessionModelCatalogResult(RootModel[NativeConfigSessionModelCatalog | SessionModelCatalog]):
    """IPC returns the validated Gateway payload, preserving absent native fields."""

    @model_serializer
    def _serialize_catalog(self) -> dict[str, Any]:
        return self.root.model_dump(by_alias=True, exclude_unset=True)


class NexusAppliedSessionModel(AppliedSessionModel):
    """Native acknowledgement proof from a completed configured turn."""

    @model_serializer
    def _serialize_applied(self) -> dict[str, Any]:
        return {
            "catalogRevision": self.catalog_revision,
            "modelId": self.model_id,
            **(
                {"options": self.options}
                if "options" in self.model_fields_set
                else {}
            ),
            "runtimeId": self.runtime_id,
            "adapterGeneration": self.adapter_generation,
            "nativeAckId": self.native_ack_id,
        }


class NexusConfiguredTurnResult(_Camel):
    delivered: StrictBool
    applied_model: NexusAppliedSessionModel = Field(alias="appliedModel")


class NexusConfiguredTurnError(_Camel):
    code: StrictInt
    message: StrictStr

    @field_validator("code")
    @classmethod
    def _valid_code(cls, value: int) -> int:
        if value < -(2**31) or value > 2**31 - 1:
            raise ValueError("configured-turn error code exceeds i32")
        return value

    @field_validator("message")
    @classmethod
    def _valid_message(cls, value: str) -> str:
        if not value:
            raise ValueError("configured-turn error message must not be empty")
        if len(value.encode("utf-8")) > 1024:
            raise ValueError("configured-turn error message exceeds 1024 bytes")
        return value


class NexusSteerArgs(_ExactSessionMutationArgs):
    """Immediate redirect through the daemon-advertised harness adapter.

    The daemon chooses native steer, atomic interrupt-and-send, or rejects;
    Lens never writes directly to a harness PTY.
    """

    message: str
    client_message_id: str | None = Field(default=None, alias="clientMessageId")


class NexusQueueReceipt(_Camel):
    command_id: str = Field(alias="commandId")
    client_message_id: str = Field(alias="clientMessageId")
    session_id: str = Field(alias="sessionId")
    state: Literal["queued", "claimed", "started", "completed", "failed", "cancelled"]
    revision: int
    seq: int


class NexusQueueCommand(_Camel):
    native_queued: StrictBool | None = Field(
        default=None, alias="nativeQueued", exclude_if=lambda value: value is None
    )
    command_id: str = Field(alias="commandId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    text: str = ""
    state: Literal[
        "queued", "claimed", "started", "completed", "failed", "cancelled"
    ]
    mode: Literal["queue", "redirect"] | None = None
    revision: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    seq: StrictInt = Field(default=0, ge=0, le=9007199254740991)
    created_at: int = Field(default=0, alias="createdAt")
    error: str | None = None
    error_code: StrictInt | None = Field(default=None, alias="errorCode", ge=-2147483648, le=2147483647)
    # the Gateway's structured terminal reason ("interrupted" after Stop).
    # Malformed values are dropped, never a reason to refuse the queue read.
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


class NexusQueueSnapshotResult(_Camel):
    source_generation: StrictStr | None = Field(default=None, alias="sourceGeneration", exclude_if=lambda value: value is None)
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
    commands: list[NexusQueueCommand] = Field(default_factory=list)
    session_not_retained: StrictBool | None = Field(
        default=None,
        alias="sessionNotRetained",
        exclude_if=lambda value: value is None,
    )
    retired_reason: Literal["session_not_retained"] | None = Field(
        default=None,
        alias="retiredReason",
        exclude_if=lambda value: value is None,
    )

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


class NexusSteerResult(_Camel):
    session_id: str = Field(alias="sessionId")
    accepted: bool
    delivery: str
    turn_id: str | None = Field(default=None, alias="turnId")


class NexusInterruptArgs(_ExactSessionMutationArgs):
    """Stop the active agent-session turn WITHOUT injecting replacement
    input (the visible session Stop). Distinct from steer: no message."""

    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    client_clicked_at_ms: int | float | None = Field(
        default=None, alias="clientClickedAtMs"
    )


class NexusInterruptResult(_Camel):
    session_id: str = Field(alias="sessionId")
    # Returned only after BOTH the interrupt.ack and the completed
    # caller-bound command.receipt arrive (either order — they race).
    interrupted: bool
    command_id: str | None = Field(default=None, alias="commandId")
    held: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    reason: str | None = Field(default=None, exclude_if=lambda value: value is None)
    state: Literal["completed"] = "completed"


class NexusStopDiagArgs(_Camel):
    """Diagnostic-only UI turnActive clear marker."""

    model_config = ConfigDict(
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
    )

    client_message_id: StrictStr = Field(
        alias="clientMessageId", min_length=1, max_length=256
    )
    session_id: StrictStr | None = Field(
        default=None, alias="sessionId", min_length=1, max_length=256
    )
    node: StrictStr | None = Field(default=None, min_length=1, max_length=128)
    is_remote: StrictBool | None = Field(default=None, alias="isRemote")
    cleared_at_ms: int | float | None = Field(default=None, alias="clearedAtMs")
    observation_owner: StrictStr | None = Field(
        default=None, alias="observationOwner", max_length=128
    )
    has_observation_owner: StrictBool | None = Field(
        default=None, alias="hasObservationOwner"
    )
    observation_revision: StrictInt | None = Field(
        default=None, alias="observationRevision"
    )
    elapsed_ms: int | float | None = Field(default=None, alias="elapsedMs")
    attribution: Literal["effect", "observation"] | None = None
    interrupted: StrictBool | None = None


class NexusStopDiagResult(_Camel):
    recorded: bool = True


class NexusQueueExpectedRevision(_Camel):
    command_id: str = Field(alias="commandId")
    revision: int


class NexusQueueMutationArgs(_ExactSessionMutationArgs):
    action: Literal["cancel", "edit", "reorder", "redirect_now"]
    client_mutation_id: str = Field(alias="clientMutationId")
    command_id: str | None = Field(default=None, alias="commandId")
    expected_revision: int | None = Field(default=None, alias="expectedRevision")
    text: str | None = None
    command_ids: list[str] = Field(default_factory=list, alias="commandIds")
    expected_revisions: list[NexusQueueExpectedRevision] = Field(
        default_factory=list, alias="expectedRevisions"
    )


class NexusQueueMutationResult(_Camel):
    client_mutation_id: str = Field(alias="clientMutationId")
    command_id: str | None = Field(default=None, alias="commandId")
    session_id: str | None = Field(default=None, alias="sessionId")
    state: Literal["queued", "claimed", "started", "completed", "failed", "cancelled"]
    steer_capability: Literal["native_steer", "interrupt_and_send", "none"] = Field(
        alias="steerCapability"
    )
    revision: int | None = None
    seq: int


class NexusCompactArgs(_ExactSessionMutationArgs):
    client_command_id: str | None = Field(default=None, alias="clientCommandId")


class NexusCompactStatusArgs(_ExactSessionMutationArgs):
    client_command_id: StrictStr = Field(alias="clientCommandId", min_length=1)


class NexusCompactResult(_Camel):
    ok: bool = True
    status: Literal["done", "pending", "uncertain", "refused"] = "done"
    client_command_id: str | None = Field(default=None, alias="clientCommandId")
    timeout_ms: int | None = Field(default=None, alias="timeoutMs")
    error: str | None = Field(default=None, exclude_if=lambda value: value is None)


class NexusSwitchSessionModeArgs(_ExactSessionMutationArgs):
    mode: Literal["headed", "headless"]


class NexusSwitchSessionModeResult(_Camel):
    ok: StrictBool
    session_id: StrictStr = Field(alias="sessionId")
    agent_id: StrictStr = Field(alias="agentId")
    mode: Literal["headed", "headless"]
    transport_mode: StrictStr = Field(alias="transportMode")
    runtime_id: StrictStr | None = Field(
        default=None, alias="runtimeId", exclude_if=lambda value: value is None
    )


class NexusSendNowArgs(_ExactSessionMutationArgs):
    """Send all natively queued input on the exact Gateway, agent, and session lane."""


# -- structured commands (SPEC-ws-full-command-access revision 1) ---------------------


class NexusCommandArgs(_ExactSessionMutationArgs):
    """Invoke one catalog command on a session over the AG-UI websocket."""

    command: str  # catalog command name (e.g. "compact", "model")
    args: dict[str, str | int | float | bool] | None = None
    client_command_id: str | None = Field(default=None, alias="clientCommandId")


class NexusCommandParam(_Camel):
    name: str
    type: str  # "string" | "number" | "boolean"
    required: bool = False
    enum: list[str] | None = None


class NexusCommandDescriptor(_Camel):
    name: str
    command_class: str = Field(alias="class")  # "gateway" | "harness"
    title: str | None = None
    description: str | None = None
    invocation: str  # "structured" | "input-passthrough"
    needs_turn: bool = Field(default=False, alias="needsTurn")
    args: list[NexusCommandParam] = Field(default_factory=list)


class NexusCommandCatalogResult(_Camel):
    harness: str | None = None
    catalog_version: str = Field(alias="catalogVersion")
    commands: list[NexusCommandDescriptor] = Field(default_factory=list)


class NexusSessionSkillsArgs(_Camel):
    harness: StrictStr | None = Field(default=None, max_length=128)
    cwd: StrictStr | None = Field(default=None, max_length=4096)
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )


class NexusAgentSkill(_Camel):
    name: StrictStr
    description: StrictStr = ""
    source: Literal["project", "user", "plugin"]
    argument: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    allowed_tools: list[StrictStr] = Field(
        default_factory=list,
        alias="allowedTools",
        exclude_if=lambda value: not value,
    )
    required_mcp_servers: list[StrictStr] = Field(
        default_factory=list,
        alias="requiredMcpServers",
        exclude_if=lambda value: not value,
    )


class NexusSessionSkillsResult(_Camel):
    harness: str | None = None
    skills: list[NexusAgentSkill] = Field(default_factory=list)


class NexusAgentLifecycleArgs(_GatewaySelectorArgs):
    name: str
    node: StrictStr | None = None
    expected_operator: NexusExpectedViewer | None = Field(
        default=None, alias="expectedOperator"
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration"
    )

    @field_validator("node")
    @classmethod
    def _valid_node_hint(cls, value: str | None) -> str | None:
        return _normalize_node_hint(value)

    @field_validator("expected_source_generation")
    @classmethod
    def _valid_source_generation(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("expectedSourceGeneration must be non-empty")
        return value

    @model_validator(mode="after")
    def _require_operator_gateway(self):
        if self.expected_operator is not None and self.expected_gateway_url is None:
            raise ValueError("expectedOperator requires expectedGatewayUrl")
        if self.expected_source_generation is not None and self.expected_gateway_url is None:
            raise ValueError("expectedSourceGeneration requires expectedGatewayUrl")
        return self


class NexusAgentLaunchSetup(BaseModel):
    """What a person chose for the new agent itself: used by its start, then kept as its own settings."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    skills: dict[StrictStr, StrictBool] = Field(default_factory=dict)
    mcp_servers: dict[StrictStr, StrictBool] = Field(
        default_factory=dict, alias="mcpServers"
    )
    instructions: StrictStr | None = None

    def scope_patch(self) -> dict[str, Any]:
        """The same, in the words of one scope of the agent settings. Empty when nothing was chosen."""
        rules = (self.instructions or "").strip()
        return {
            **({"skills": {n: {"enabled": on} for n, on in self.skills.items()}} if self.skills else {}),
            **(
                {"mcp_servers": {n: {"enabled": on} for n, on in self.mcp_servers.items()}}
                if self.mcp_servers
                else {}
            ),
            **({"instructions": rules} if rules else {}),
        }


class NexusAgentLaunchArgs(_GatewaySelectorArgs):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    # The launchable harnesses. pi is NOT offered — unsupported for now
    # (daemon enum exists but headed → "no TUI binary",
    # headless → "not found: Pi").
    kind: Literal["claude", "codex", "agy", "opencode", "hermes"]
    name: str | None = None
    agent_id: str | None = Field(default=None, alias="agentId")
    #: Lens presentation label stored under agent metadata.lens.role.
    role: str | None = None
    #: First chat labels belong only to the greeting and metadata.lens.
    display_role_only: StrictBool = Field(default=False, alias="displayRoleOnly")
    initial_prompt: str | None = Field(default=None, alias="initialPrompt")
    cwd: str | None = None
    #: LENS project tag — nexus has no first-class projects;
    #: this rides agent metadata ({"lens":{"project":...}}), never the
    #: daemon's project namespace.
    project: str | None = None
    #: Canonical Lens project ID used for per-project role membership and role files on disk.
    project_id: str | None = Field(default=None, alias="projectId")
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1
    )

    @model_validator(mode="after")
    def _validate_launch_context(self):
        if self.display_role_only and not (self.role or "").strip():
            raise ValueError("displayRoleOnly requires a role.")
        if self.expected_source_generation and not self.expected_gateway_url:
            raise ValueError("A launch source generation requires a Gateway.")
        return self

    #: Headless = ACP + MCP, no TUI (wire: Mode toggle; default headed PTY).
    headless: bool = False
    #: Ask Nexus to return immediately once the starting session exists.
    return_when_starting: StrictBool | None = Field(
        default=None, alias="returnWhenStarting"
    )
    #: The program's own choice when absent; Nexus adds nothing by itself.
    model: StrictStr | None = Field(default=None, min_length=1)
    effort: StrictStr | None = Field(default=None, min_length=1)
    node: StrictStr | None = None
    #: Optional ordered Nexus plugin config group ids (``) applied at launch.
    group_ids: list[str] | None = Field(default=None, alias="groupIds")
    setup: NexusAgentLaunchSetup | None = None

    @field_validator("node")
    @classmethod
    def _valid_node_hint(cls, value: str | None) -> str | None:
        return _normalize_node_hint(value)


class NexusAgentConfigReadArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    harness: Literal["claude", "agy", "codex", "opencode", "hermes"] = "claude"
    project: str | None = None
    role: str | None = None
    group_ids: list[str] | None = Field(default=None, alias="groupIds")
    agent_id: str | None = Field(default=None, alias="agentId")
    cwd: StrictStr | None = Field(default=None, max_length=4096)
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )


class NexusAgentConfigLibraryArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    harness: Literal["claude", "agy", "codex", "opencode", "hermes"] = "claude"
    cwd: StrictStr | None = Field(default=None, max_length=4096)
    project: str | None = None
    agent_id: str | None = Field(default=None, alias="agentId")
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )
    #: The custom MCP a person wants asked now, whatever it said a moment ago.
    ask_again: StrictStr | None = Field(default=None, alias="askAgain", max_length=256)


class NexusLibrarySkillEntry(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: StrictStr
    description: StrictStr = ""
    source: Literal["project", "user", "plugin", "scope", "role"]
    argument: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    locked: bool = False
    allowed_tools: list[StrictStr] = Field(default_factory=list, alias="allowedTools")
    required_mcp_servers: list[StrictStr] = Field(
        default_factory=list, alias="requiredMcpServers"
    )


class NexusLibraryHubToolEntry(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: StrictStr
    description: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class NexusLibraryHubProviderEntry(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    id: StrictStr
    label: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    connected: bool = False
    locked: bool = False
    tools: list[NexusLibraryHubToolEntry] = Field(default_factory=list)


class NexusLibraryCustomMcpEntry(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: StrictStr
    type: Literal["stdio", "http"]
    summary: StrictStr = ""
    defined_in_scopes: list[StrictStr] = Field(
        default_factory=list, alias="definedInScopes"
    )
    locked: bool = False
    tools: list[NexusLibraryHubToolEntry] = Field(default_factory=list)


class NexusAgentConfigLibraryResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    harness: str
    skills: list[NexusLibrarySkillEntry] = Field(default_factory=list)
    hub_providers: list[NexusLibraryHubProviderEntry] = Field(
        default_factory=list, alias="hubProviders"
    )
    custom_mcp_servers: list[NexusLibraryCustomMcpEntry] = Field(
        default_factory=list, alias="customMcpServers"
    )


class NexusSkillShelfArgs(_Camel):
    """The folders agents work in are looked into as well."""

    folders: list[StrictStr] = Field(default_factory=list, max_length=1024)


class NexusSkillShelfEntry(_Camel):
    id: StrictStr
    name: StrictStr
    description: StrictStr = ""
    origin: Literal["lens", "own", "web", "project", "program"]
    programs: list[StrictStr]
    folders: list[StrictStr] = Field(default_factory=list)
    url: StrictStr | None = None
    needs: list[StrictStr] = Field(default_factory=list)
    more_files: bool = Field(alias="moreFiles")
    in_pack: bool = Field(alias="inPack")


class NexusSkillShelfResult(_Camel):
    skills: list[NexusSkillShelfEntry]


class NexusSkillReadArgs(NexusSkillShelfArgs):
    id: StrictStr = Field(max_length=4096)


class NexusSkillSaveArgs(NexusSkillReadArgs):
    text: StrictStr
    sha256: StrictStr


class NexusSkillText(_Camel):
    """No text when the page is too long to show."""

    text: StrictStr | None = None
    sha256: StrictStr


class NexusSkillPackPart(_Camel):
    name: StrictStr
    says: StrictStr
    path: StrictStr
    id: StrictStr


class NexusSkillPackHook(_Camel):
    event: StrictStr
    ways: list[StrictStr]
    path: StrictStr


class NexusSkillPackServer(_Camel):
    name: StrictStr
    starts: StrictStr
    host: StrictStr
    mcp: bool


class NexusSkillPackInside(_Camel):
    """What a pack brings along. `also` and `unread`: what Lens does not know or could not read."""

    skills: list[NexusSkillPackPart]
    agents: list[NexusSkillPackPart]
    commands: list[NexusSkillPackPart]
    hooks: list[NexusSkillPackHook]
    servers: list[NexusSkillPackServer]
    scripts: bool
    also: list[StrictStr]
    unread: list[StrictStr]


class NexusSkillPack(_Camel):
    id: StrictStr
    program: StrictStr
    name: StrictStr
    title: StrictStr
    says: StrictStr
    kind: StrictStr
    url: StrictStr | None
    home: StrictStr | None
    have: bool
    on: bool
    version: StrictStr
    commit: StrictStr
    added: StrictStr
    updated: StrictStr
    #: It lies on this computer, so it can be looked into.
    here: bool
    #: A catalog on this computer has it.
    listed: bool
    #: It is not here, and its public source can be looked at.
    can_fetch: bool = Field(alias="canFetch")
    inside: NexusSkillPackInside | None


class NexusSkillPacksArgs(_Camel):
    pass


class NexusSkillPacksResult(_Camel):
    packs: list[NexusSkillPack]


class NexusSkillPackArgs(_Camel):
    id: StrictStr = Field(max_length=1024)


class NexusSkillPackFetched(_Camel):
    inside: NexusSkillPackInside | None
    problem: Literal["offline", "not found", "busy", "too large", "too slow", "failed"] | None


class NexusSkillPackPathArgs(NexusSkillPackArgs):
    path: StrictStr = Field(default="", max_length=4096)


class NexusSkillPackEntry(_Camel):
    name: StrictStr
    path: StrictStr
    folder: bool


class NexusSkillPackFolder(_Camel):
    entries: list[NexusSkillPackEntry]
    more: int


class NexusSkillPackFile(_Camel):
    """No text when the file has none or too much of it."""

    text: StrictStr | None
    why: Literal["no words", "too long"] | None


class NexusAgentAccessSummaryArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    harness: Literal["claude", "agy", "codex", "opencode", "hermes"] | None = None
    cwd: StrictStr | None = Field(default=None, max_length=4096)
    project: StrictStr | None = Field(default=None, max_length=256)
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", max_length=4096
    )


class NexusAgentAccessFolder(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    path: StrictStr
    label: StrictStr
    mode: Literal["r", "rw"]
    kind: Literal["session_workdir", "workspace", "additional_dir"]
    source: Literal["nexus", "runtime", "agent_config", "harness_default"]
    locked: bool = True
    note: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class NexusAgentAccessPermissions(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    mode: StrictStr
    mode_label: StrictStr = Field(alias="modeLabel")
    sandbox_mode: StrictStr | None = Field(default=None, alias="sandboxMode")
    approval_policy: StrictStr | None = Field(default=None, alias="approvalPolicy")
    network: Literal["unrestricted", "sandboxed", "unreported"]
    network_note: StrictStr | None = Field(
        default=None, alias="networkNote", exclude_if=lambda value: value is None
    )
    auto_approve: bool | None = Field(default=None, alias="autoApprove")
    source: Literal["nexus_harness", "agent_config", "unreported"]
    note: StrictStr | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class NexusAgentAccessBridgeHook(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: StrictStr
    source: Literal["nexus"] = "nexus"
    locked: bool = True


class NexusAgentAccessCapabilities(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    read_only_folders: bool = Field(default=False, alias="readOnlyFolders")
    custom_folders: bool = Field(default=False, alias="customFolders")
    network_rules: bool = Field(default=False, alias="networkRules")
    permission_mode_edit: bool = Field(default=False, alias="permissionModeEdit")
    auto_approve_toggle: bool = Field(default=False, alias="autoApproveToggle")


class NexusAgentAccessSummaryResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_id: StrictStr = Field(alias="agentId")
    harness: StrictStr
    read_only: bool = Field(default=True, alias="readOnly")
    enforced_notice: StrictStr = Field(alias="enforcedNotice")
    folders: list[NexusAgentAccessFolder] = Field(default_factory=list)
    permissions: NexusAgentAccessPermissions
    bridge_hooks: list[NexusAgentAccessBridgeHook] = Field(
        default_factory=list, alias="bridgeHooks"
    )
    capabilities: NexusAgentAccessCapabilities


class NexusAgentConfigReadResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    version: int
    multi_group_mode: bool = Field(alias="multiGroupMode")
    groups: dict[str, dict[str, Any]]
    agent_groups: dict[str, list[str]] = Field(alias="agentGroups")
    agent_roles: dict[str, str] = Field(default_factory=dict, alias="agentRoles")
    agent_projects: dict[str, str] = Field(default_factory=dict, alias="agentProjects")
    project_members: dict[str, dict[str, dict[str, Any]]] = Field(
        default_factory=dict, alias="projectMembers"
    )
    agent_default_project: dict[str, str] = Field(
        default_factory=dict, alias="agentDefaultProject"
    )
    migrations: dict[str, Any] = Field(default_factory=dict)
    scopes: dict[str, dict[str, Any]]
    effective: dict[str, Any]


class NexusAgentConfigSetScopeArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    scope: str
    settings: dict[str, dict[str, Any]] | None = None
    mcp_servers: dict[str, dict[str, Any] | None] | None = Field(
        default=None, alias="mcpServers"
    )
    hub_grants: dict[str, str | None] | None = Field(default=None, alias="hubGrants")
    skills: dict[str, dict[str, Any] | None] | None = None
    instructions: str | None = None
    clear_instructions: bool = Field(default=False, alias="clearInstructions")
    instructions_author: str | None = Field(default=None, alias="instructionsAuthor")
    expected_instructions_version: str | None = Field(
        default=None, alias="expectedInstructionsVersion"
    )
    reset: bool = False


class NexusAgentConfigSetGroupsArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    multi_group_mode: bool | None = Field(default=None, alias="multiGroupMode")
    upsert_group: dict[str, str] | None = Field(default=None, alias="upsertGroup")
    delete_group: str | None = Field(default=None, alias="deleteGroup")
    assign_agent_id: str | None = Field(default=None, alias="assignAgentId")
    group_ids: list[str] | None = Field(default=None, alias="groupIds")


class NexusAgentConfigSetProjectMemberArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    project_id: str = Field(alias="projectId")
    agent_id: str = Field(alias="agentId")
    role_id: str | None = Field(default=None, alias="roleId")
    set_default_project: bool = Field(default=False, alias="setDefaultProject")
    expected_member_present: bool | None = Field(default=None, alias="expectedMemberPresent")
    expected_role_id: str | None = Field(default=None, alias="expectedRoleId")
    remove: bool = False
    clear_overrides: bool = Field(default=False, alias="clearOverrides")


class NexusAgentConfigMutationResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    ok: bool = True
    version: int = 2
    multi_group_mode: bool = Field(alias="multiGroupMode")
    groups: dict[str, dict[str, Any]]
    agent_groups: dict[str, list[str]] = Field(alias="agentGroups")
    agent_roles: dict[str, str] = Field(default_factory=dict, alias="agentRoles")
    agent_projects: dict[str, str] = Field(default_factory=dict, alias="agentProjects")
    project_members: dict[str, dict[str, dict[str, Any]]] = Field(
        default_factory=dict, alias="projectMembers"
    )
    agent_default_project: dict[str, str] = Field(
        default_factory=dict, alias="agentDefaultProject"
    )
    migrations: dict[str, Any] = Field(default_factory=dict)
    scopes: dict[str, dict[str, Any]]
    role_delivery: dict[str, Any] | None = Field(
        default=None, alias="roleDelivery", exclude_if=lambda value: value is None
    )


class NexusAgentLaunchResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: str
    session_id: str = Field(alias="sessionId")
    agent_id: str | None = Field(
        default=None, alias="agentId", exclude_if=lambda value: value is None
    )
    state: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class NexusTerminalAttachArgs(_GatewaySelectorArgs):
    """Exact lane identity, or a legacy name-only terminal endpoint."""

    name: StrictStr | None = Field(default=None, min_length=1)
    agent_id: StrictStr | None = Field(default=None, alias="agentId", min_length=1)
    session_id: StrictStr | None = Field(default=None, alias="sessionId", min_length=1)
    node: StrictStr | None = None
    cols: int | None = Field(default=None, gt=0, le=65535)
    rows: int | None = Field(default=None, gt=0, le=65535)

    @field_validator("node")
    @classmethod
    def _valid_node_hint(cls, value: str | None) -> str | None:
        return _normalize_node_hint(value)

    @model_validator(mode="after")
    def _complete_binding(self):
        if self.model_fields_set.intersection({"agent_id", "session_id", "expected_gateway_url", "node"}):
            if not all(value and value.strip() for value in (self.agent_id, self.session_id, self.expected_gateway_url)):
                raise ValueError("terminal binding requires Gateway, agentId and sessionId")
        elif not self.name or not self.name.strip():
            raise ValueError("legacy terminal requires a name")
        return self


class NexusTerminalStartArgs(_Camel):
    attach_id: str = Field(alias="attachId")


class NexusTerminalInputArgs(_Camel):
    attach_id: str = Field(alias="attachId")
    data: str  # base64 of raw input bytes


class NexusTerminalResizeArgs(_Camel):
    attach_id: str = Field(alias="attachId")
    cols: int
    rows: int


class NexusTerminalDetachArgs(_Camel):
    attach_id: str = Field(alias="attachId")


class NexusTerminalAttachResult(_Camel):
    attach_id: str = Field(alias="attachId")


class NexusOkResult(_Camel):
    ok: bool = True


class NexusObserveArgs(_GatewaySelectorArgs):
    probe_tool_id: StrictStr | None = Field(default=None, alias="probeToolId", max_length=4096)
    if_tail_unchanged: StrictStr | None = Field(default=None, alias="ifTailUnchanged", max_length=132)
    name: str
    agent_id: str | None = Field(default=None, alias="agentId")
    session_id: str | None = Field(default=None, alias="sessionId")
    node: StrictStr | None = None
    gateway: str | None = None
    source_generation: StrictStr | None = Field(
        default=None, alias="sourceGeneration", max_length=256
    )
    observer_epoch: int | None = Field(default=None, alias="observerEpoch", ge=0)
    observer_client_id: StrictStr | None = Field(
        default=None, alias="observerClientId", max_length=128
    )
    #: observe_tail only: also say what Lens kept of this chat (`submissions`).
    with_submissions: StrictBool = Field(default=False, alias="withSubmissions")
    # Optional original submission selector for queue_snapshot only, never a resend.
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    # Optional delivery-status cursor: return only delivery events after this sequence
    # within the same ObserveReader generation (`afterDeliveryEpoch`).
    after_delivery_seq: int | None = Field(default=None, alias="afterDeliverySeq", ge=0)
    after_delivery_epoch: StrictStr | None = Field(
        default=None, alias="afterDeliveryEpoch", max_length=128
    )


class NexusObserveReleaseClientArgs(_Camel):
    observer_client_id: StrictStr = Field(
        alias="observerClientId", min_length=1, max_length=128
    )


class NexusReconciledSubmission(_Camel):
    client_message_id: StrictStr = Field(alias="clientMessageId", min_length=1, max_length=256)
    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)


class NexusKeptSubmissions(_Camel):
    """What Lens itself kept of a chat: messages without a known arrival, and dismissed rows."""

    open: int
    dismissed: list[NexusQueueDismissed]


class NexusSubmissionRecoveryArgs(NexusObserveArgs):
    reconciled: list[NexusReconciledSubmission] = Field(default_factory=list, max_length=128)
    #: Client ids the chat itself is unsure of. They are looked up even if Lens has kept that they arrived: the
    #: answer to the chat may have been lost after that, or no event can tell their end now.
    named: list[Annotated[StrictStr, Field(min_length=1, max_length=256)]] = Field(default_factory=list, max_length=128)
    queue_entries: list[NexusQueueDismissal] = Field(default_factory=list, max_length=128, alias="queueEntries")


class NexusQueueDismissArgs(_Camel):
    name: StrictStr
    agent_id: StrictStr = Field(alias="agentId", min_length=1)
    session_id: StrictStr = Field(alias="sessionId", min_length=1)
    gateway: StrictStr = Field(min_length=1)
    source_generation: StrictStr = Field(alias="sourceGeneration", min_length=1)
    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)
    client_message_id: StrictStr | None = Field(default=None, alias="clientMessageId", min_length=1, max_length=256)
    #: What the click acknowledged, captured with the row: required.
    evidence: Literal["unconfirmed", "other"]


class NexusDlqArgs(_Camel):
    """One dead-lettered prompt/steer row on the captured session lane.
    ``inFlightId`` must be the row's own ``dlq_<commandId>`` entry."""
    name: StrictStr
    agent_id: StrictStr | None = Field(default=None, alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    gateway: StrictStr = Field(min_length=1, max_length=4096)
    source_generation: StrictStr = Field(alias="sourceGeneration", min_length=1, max_length=256)
    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=236)
    in_flight_id: StrictStr = Field(alias="inFlightId", min_length=5, max_length=244)

    @model_validator(mode="after")
    def _in_flight_matches_command(self):
        if self.in_flight_id != f"dlq_{self.command_id}":
            raise ValueError("inFlightId must be the dead-letter entry of commandId")
        return self


class NexusDlqMutationResult(_Camel):
    source_generation: StrictStr = Field(alias="sourceGeneration")
    session_id: StrictStr = Field(alias="sessionId")
    in_flight_id: StrictStr = Field(alias="inFlightId")
    count: StrictInt = Field(ge=0)
    #: The Gateway has no DLQ routes (Nexus before 8.3.73): nothing changed
    #: at the source and Lens keeps the row's pre-DLQ Retry/dismiss.
    unsupported: StrictBool = False


class NexusNativeQueuedItem(_Camel):
    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)
    client_message_id: StrictStr = Field(alias="clientMessageId", min_length=1, max_length=256)
    text: StrictStr = Field(max_length=524_288)


class NexusReconcileNativeQueuedArgs(_Camel):
    name: StrictStr
    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    expected_gateway_url: StrictStr = Field(alias="expectedGatewayUrl", min_length=1, max_length=4096)
    source_generation: StrictStr = Field(alias="sourceGeneration", min_length=1, max_length=256)
    commands: list[NexusNativeQueuedItem] = Field(min_length=1, max_length=128)


class NexusReconcileNativeQueuedResult(_Camel):
    session_id: StrictStr = Field(alias="sessionId")
    source_generation: StrictStr = Field(alias="sourceGeneration")
    delivered: list[NexusNativeQueuedItem] = Field(default_factory=list)
    complete: bool = True


class NexusReadMessageArgs(_Camel):
    id: str
    expected_gateway_url: str | None = Field(default=None, alias="expectedGatewayUrl")
    expected_source_generation: str | None = Field(default=None, alias="expectedSourceGeneration")


class NexusReadMessageResult(_Camel):
    """One bus message resolved by id — feeds the tool-chip envelope
    (GET /api/v1/messages/:id read view)."""

    id: str
    from_: str | None = Field(default=None, alias="from")
    scope: str | None = None
    thread: str | None = None
    body: str = ""
    created_at: int | None = Field(default=None, alias="createdAt")


class NexusObserveToolCall(_Camel):
    id: str
    name: str
    status: str                   # "running" | "done" | "error"
    args: str = ""
    result: str = ""


class NexusCompactionEpisode(_Camel):
    operation_id: str = Field(alias="operationId")
    phase: Literal["started", "ended"]
    source: str | None = Field(default=None, exclude_if=lambda value: value is None)
    trigger: Literal["auto", "manual"] | None = Field(default=None, exclude_if=lambda value: value is None)
    vendor_version: str | None = Field(
        default=None, alias="vendorVersion", exclude_if=lambda value: value is None
    )
    started_at: int | None = Field(
        default=None, alias="startedAt", exclude_if=lambda value: value is None
    )
    ended_at: int | None = Field(
        default=None, alias="endedAt", exclude_if=lambda value: value is None
    )
    duration_ms: int | None = Field(
        default=None, alias="durationMs", exclude_if=lambda value: value is None
    )
    detail: str | None = Field(default=None, exclude_if=lambda value: value is None)


class NexusObserveEvent(_Camel):
    id: str | None = None
    channel: Literal["reasoning", "compaction"] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    compaction: NexusCompactionEpisode | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    occurrence_id: str | None = Field(default=None, alias="occurrenceId",
                                     exclude_if=lambda value: value is None)
    message_id: str | None = Field(default=None, alias="messageId")
    aliases: list[str] | None = Field(default=None, exclude_if=lambda value: value is None)
    stream_event_id: str | int | None = Field(default=None, alias="streamEventId")
    source_seq: str | int | None = Field(default=None, alias="sourceSeq")
    role: str                     # "operator" | "agent" | "tool"
    from_: str | None = Field(default=None, alias="from")
    when: int
    text: str
    tool: NexusObserveToolCall | None = None
    settled: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    turn_ended: bool | None = Field(
        default=None, alias="turnEnded", exclude_if=lambda value: value is None
    )
    #: The line that says why a turn failed. It is no answer.
    turn_failed: bool | None = Field(
        default=None, alias="turnFailed", exclude_if=lambda value: value is None
    )
    tool_args_mode: Literal["none", "append", "replace"] | None = Field(
        default=None, alias="toolArgsMode", exclude_if=lambda value: value is None
    )
    tool_result_mode: Literal["none", "append", "replace"] | None = Field(
        default=None, alias="toolResultMode", exclude_if=lambda value: value is None
    )
    merged_continuation_ids: list[str] | None = Field(
        default=None, alias="mergedContinuationIds", exclude_if=lambda value: value is None
    )
    continuation_records: list[dict[str, Any]] | None = Field(
        default=None, alias="continuationRecords", exclude_if=lambda value: value is None
    )
    origin_base: dict[str, Any] | None = Field(
        default=None, alias="originBase", exclude_if=lambda value: value is None
    )
    preview_incomplete: bool | None = Field(
        default=None, alias="previewIncomplete", exclude_if=lambda value: value is None
    )
    step_number: int | None = Field(
        default=None, alias="stepNumber", exclude_if=lambda value: value is None
    )
    step_id: str | None = Field(
        default=None, alias="stepId", exclude_if=lambda value: value is None
    )
    turn_id: str | None = Field(
        default=None, alias="turnId", exclude_if=lambda value: value is None
    )
    helper_id: str | None = Field(
        default=None, alias="helperId", exclude_if=lambda value: value is None
    )
    parent_turn_id: str | None = Field(
        default=None, alias="parentTurnId", exclude_if=lambda value: value is None
    )


class NexusObserveTailResult(_Camel):
    tail_agent_seen: bool = Field(default=False, alias="tailAgentSeen")
    probed_tool_id: str | None = Field(default=None, alias="probedToolId", exclude_if=lambda value: value is None)
    tail_has_probed_tool: bool | None = Field(default=None, alias="tailHasProbedTool", exclude_if=lambda value: value is None)
    tail_revision: str | None = Field(default=None, alias="tailRevision", exclude_if=lambda value: value is None)
    tail_unchanged: bool = Field(default=False, alias="tailUnchanged", exclude_if=lambda value: not value)
    tail_order: list[str] | None = Field(default=None, alias="tailOrder", exclude_if=lambda value: value is None)
    tail_delta: bool = Field(default=False, alias="tailDelta", exclude_if=lambda value: not value)
    source_generation: StrictStr | None = Field(default=None, alias="sourceGeneration", exclude_if=lambda value: value is None)
    events: list[NexusObserveEvent]
    live: bool
    activity_live: bool = Field(default=False, alias="activityLive")
    #: Agent mid-turn (RUN_STARTED..RUN_FINISHED) — drives Queue/Steer fork.
    turn_active: bool = Field(default=False, alias="turnActive")
    queue: dict[str, Any] | None = None
    delivery_epoch: StrictStr | None = Field(
        default=None,
        alias="deliveryEpoch",
        exclude_if=lambda value: value is None,
    )
    delivery_events: list[dict[str, Any]] | None = Field(
        default=None,
        alias="deliveryEvents",
        exclude_if=lambda value: not value,
    )
    #: The last turn failed, and nothing has started since. Empty text: no reason was given.
    turn_error: str | None = Field(
        default=None, alias="turnError", exclude_if=lambda value: value is None,
    )
    turn_error_at: int | None = Field(
        default=None, alias="turnErrorAt", exclude_if=lambda value: value is None,
    )
    submissions: NexusKeptSubmissions | None = Field(default=None, exclude_if=lambda value: value is None)
    #: Set while the reader is parked on a repeating observe stream error.
    stream_error: dict[str, Any] | None = Field(
        default=None,
        alias="streamError",
        exclude_if=lambda value: value is None,
    )


class NexusLoginArgs(_Camel):
    name: str
    password: str


class NexusLoginResult(_Camel):
    source_generation: StrictStr | None = Field(default=None, alias="sourceGeneration", exclude_if=lambda value: value is None)
    ok: bool = True
    name: str


class NexusCreateThreadArgs(_GatewaySelectorArgs):
    name: str
    members: list[str] | None = None


class NexusRenameThreadArgs(_GatewaySelectorArgs):
    name: str
    new_name: str = Field(alias="newName")


class NexusRenameAgentArgs(_Camel):
    """Admin-owned identity rename. ``source`` is a stable agent/session id."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    source: str
    new_name: str = Field(alias="newName")


class NexusRenameAgentResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_id: str = Field(alias="agentId")
    session_id: str | None = Field(default=None, alias="sessionId")
    name: str
    previous: str | None = None


class NexusDeleteThreadArgs(_GatewaySelectorArgs):
    name: str
    expected_thread_id: str | None = Field(default=None, alias="expectedThreadId")


class NexusThreadMemberArgs(_GatewaySelectorArgs):
    name: str
    member: str


class NexusThreadMetadataArgs(_GatewaySelectorArgs):
    name: str


class NexusThreadMetadataResult(_Camel):
    metadata: dict[str, Any] = Field(default_factory=dict)


class NexusThreadDescriptionArgs(_GatewaySelectorArgs):
    name: str
    description: str


class NexusSessionArtifactsArgs(_Camel):
    name: str
    query: str | None = None
    limit: int = 200


class NexusSessionTranscriptArgs(_Camel):
    sync_latest: bool = Field(default=False, alias="syncLatest")
    name: str
    agent_id: StrictStr | None = Field(default=None, alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr | None = Field(default=None, alias="sessionId", min_length=1, max_length=256)
    node: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    expected_gateway_url: StrictStr | None = Field(default=None, alias="expectedGatewayUrl", min_length=1, max_length=4096)
    anchor_row_id: str | None = Field(default=None, alias="anchorRowId")
    anchor_seq: int | None = Field(default=None, alias="anchorSeq")
    anchor_root_id: StrictStr | None = Field(default=None, alias="anchorRootId", min_length=1, max_length=256)
    direction: Literal["before", "after"] = "before"
    limit: int = 80
    #: How many rows an answer to "what is new since" may have. With more, the newest page comes in their place.
    max_catchup: int | None = Field(default=None, alias="maxCatchup", ge=1, le=2000)


# -- two-node Gateway peer links (`/api/v1/links`) ----------------------------


class NexusLinksListArgs(_GatewaySelectorArgs):
    pass


class NexusLinkUpsertArgs(_GatewaySelectorArgs):
    node: StrictStr = Field(min_length=1, max_length=64)
    url: StrictStr | None = Field(default=None, max_length=2048)
    token: StrictStr | None = Field(default=None, max_length=512)
    mode: PeerLinkMode | None = None


class NexusLinkNodeArgs(_GatewaySelectorArgs):
    node: StrictStr = Field(min_length=1, max_length=64)


class NexusLinkInviteCreateArgs(_GatewaySelectorArgs):
    node: StrictStr | None = Field(default=None, max_length=64)
    mode: PeerLinkMode | None = None
    owner_name: StrictStr | None = Field(default=None, alias="ownerName", max_length=128)
    expires_in_ms: StrictInt | None = Field(default=None, alias="expiresInMs", ge=1_000)
    public_url: StrictStr | None = Field(default=None, alias="publicUrl", max_length=2048)
    visibility: StrictStr | None = Field(default=None, min_length=1, max_length=16_384)
    grants: list[PeerInviteGrantSpec] | None = None


class NexusLinkInviteRevokeArgs(_GatewaySelectorArgs):
    invite_id: StrictStr = Field(alias="inviteId", min_length=1, max_length=256)


class NexusLinkAcceptPreviewArgs(_GatewaySelectorArgs):
    invite_code: StrictStr = Field(alias="inviteCode", min_length=1, max_length=8192)
    probe_remote: StrictBool | None = Field(default=None, alias="probeRemote")


class NexusLinkAcceptArgs(_GatewaySelectorArgs):
    invite_code: StrictStr | None = Field(default=None, alias="inviteCode", max_length=8192)
    node: StrictStr | None = Field(default=None, max_length=64)
    url: StrictStr | None = Field(default=None, max_length=2048)
    token: StrictStr | None = Field(default=None, max_length=512)
    mode: PeerLinkMode | None = None
    visibility: StrictStr | None = Field(default=None, min_length=1, max_length=16_384)


class NexusLinkVisibilitySetArgs(_GatewaySelectorArgs):
    node: StrictStr = Field(min_length=1, max_length=64)
    visibility: StrictStr = Field(min_length=1, max_length=16_384)


class NexusLinkGrantUpsertArgs(_GatewaySelectorArgs):
    node: StrictStr = Field(min_length=1, max_length=64)
    subject_kind: PeerGrantSubjectKind = Field(alias="subjectKind")
    subject_id: StrictStr = Field(alias="subjectId", min_length=1, max_length=256)
    capabilities: list[PeerGrantCapability] | None = None


class NexusLinkGrantRevokeArgs(_GatewaySelectorArgs):
    node: StrictStr = Field(min_length=1, max_length=64)
    subject_kind: PeerGrantSubjectKind = Field(alias="subjectKind")
    subject_id: StrictStr = Field(alias="subjectId", min_length=1, max_length=256)


class NexusLinkThreadArgs(_GatewaySelectorArgs):
    node: StrictStr = Field(min_length=1, max_length=64)
    thread: StrictStr = Field(min_length=1, max_length=128)


class NexusSessionPresenceArgs(_GatewaySelectorArgs):
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    agent_id: StrictStr | None = Field(default=None, alias="agentId", max_length=256)


class NexusSessionHitlStatusArgs(_GatewaySelectorArgs):
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    agent_id: StrictStr | None = Field(default=None, alias="agentId", max_length=256)
    node: StrictStr | None = Field(default=None, max_length=64)


NexusPeerLink = PeerLink
NexusLinksListResult = PeerLinksPage
NexusLinkDetailResult = PeerLinkDetailResult
NexusLinkUpsertResult = PeerLinkUpsertResult
NexusLinkActionResult = PeerLinkActionResult
NexusPeerInvite = PeerInvite
NexusLinkInvitesListResult = PeerInvitesPage
NexusLinkInviteCreateResult = PeerInviteCreateResult
NexusLinkInvitePreviewResult = PeerInvitePreviewResult
NexusPeerGrant = PeerGrant
NexusLinkGrantsListResult = PeerGrantsPage
NexusLinkGrantUpsertResult = PeerGrantUpsertResult
NexusLinkGrantsRevokeAllResult = PeerGrantsRevokeAllResult
NexusPeerSharedThread = PeerSharedThread
NexusLinkThreadsListResult = PeerSharedThreadsPage
NexusSessionPresenceResult = PeerSessionPresenceResult
NexusSessionHitlStatusResult = PeerSessionHitlStatusResult


def _validate_exact_lifecycle_token(value: str, field: str) -> str:
    if (
        not value
        or len(value) > 256
        or value != value.strip()
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
    ):
        raise ValueError(f"invalid {field}")
    return value


class NexusAgentLifecycleSubmitArgs(_Camel):
    """Exact-target operator lifecycle submission (POST /api/v1/agents/:agentId/lifecycle)."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    action: RuntimeLifecycleAction
    node: StrictStr | None = None
    harness: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    project: StrictStr | None = Field(default=None, min_length=1, max_length=256)
    role: StrictStr | None = Field(default=None, min_length=1, max_length=128)
    idempotency_key: StrictStr | None = Field(
        default=None, alias="idempotencyKey", min_length=1, max_length=256
    )
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_operator: NexusExpectedViewer | None = Field(
        default=None, alias="expectedOperator"
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )

    @field_validator("node")
    @classmethod
    def _valid_node_hint(cls, value: str | None) -> str | None:
        return _normalize_node_hint(value)

    @field_validator("agent_id", "session_id")
    @classmethod
    def _valid_exact_ids(cls, value: str, info) -> str:
        return _validate_exact_lifecycle_token(value, info.field_name)

    @field_validator("idempotency_key")
    @classmethod
    def _valid_idempotency_key(cls, value: str | None) -> str | None:
        return (
            _validate_exact_lifecycle_token(value, "idempotencyKey")
            if value is not None
            else None
        )


class NexusAgentLifecycleReceiptResult(_Camel):
    """Generic durable 202 acceptance receipt (acceptance only, never lifecycle phase/readiness)."""

    command_id: StrictStr = Field(alias="commandId")
    status: RuntimeLifecycleJournalStatus
    created_at: StrictInt = Field(alias="createdAt")
    revision: StrictInt
    seq: StrictInt
    session_id: StrictStr | None = Field(
        default=None, alias="sessionId", exclude_if=lambda value: value is None
    )


class NexusAgentLifecycleStatusArgs(_Camel):
    """Exact-target operator lifecycle status read (GET /api/v1/agents/:agentId/lifecycle/:commandId?sessionId=...)."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    command_id: StrictStr = Field(alias="commandId", min_length=1, max_length=256)
    session_id: StrictStr = Field(alias="sessionId", min_length=1, max_length=256)
    action: RuntimeLifecycleAction | None = None
    node: StrictStr | None = None
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_operator: NexusExpectedViewer | None = Field(
        default=None, alias="expectedOperator"
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )

    @field_validator("node")
    @classmethod
    def _valid_node_hint(cls, value: str | None) -> str | None:
        return _normalize_node_hint(value)

    @field_validator("agent_id", "command_id", "session_id")
    @classmethod
    def _valid_exact_ids(cls, value: str, info) -> str:
        return _validate_exact_lifecycle_token(value, info.field_name)


class NexusAgentLifecycleStatusResult(_Camel):
    """Bounded operator lifecycle status DTO (Nexus 54fee9fe / a0955b23 / 2abcf06c)."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    command_id: StrictStr = Field(alias="commandId")
    agent_id: StrictStr = Field(alias="agentId")
    session_id: StrictStr = Field(alias="sessionId")
    action: RuntimeLifecycleAction
    phase: RuntimeLifecyclePhase
    reason: RuntimeLifecycleReason | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    memory: RuntimeLifecycleMemory | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    rebound_incarnation: RuntimeIncarnation | None = Field(
        default=None,
        alias="reboundIncarnation",
        exclude_if=lambda value: value is None,
    )
    revision: StrictInt = Field(ge=0, le=9007199254740991)

    @model_validator(mode="after")
    def _validate_rebound_incarnation_action(self) -> "NexusAgentLifecycleStatusResult":
        if self.action == "stop" and self.rebound_incarnation is not None:
            raise ValueError("stop lifecycle status cannot carry reboundIncarnation")
        return self


class NexusMemoryProfileOverride(_Camel):
    """Per-harness or per-agent memory limit / launch env override."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    memory_high: StrictStr | None = Field(
        default=None,
        alias="memoryHigh",
        max_length=64,
        exclude_if=lambda value: value is None,
    )
    memory_max: StrictStr | None = Field(
        default=None,
        alias="memoryMax",
        max_length=64,
        exclude_if=lambda value: value is None,
    )
    env: dict[StrictStr, StrictStr] = Field(default_factory=dict)


class NexusGlobalMemorySettings(_Camel):
    """Global MemoryHigh / MemoryMax defaults."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    memory_high: StrictStr | None = Field(
        default=None, alias="memoryHigh", max_length=64
    )
    memory_max: StrictStr | None = Field(
        default=None, alias="memoryMax", max_length=64
    )


class NexusAgentMemoryDefaults(_Camel):
    """Factory defaults reported by the Gateway."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    memory_high: StrictStr = Field(alias="memoryHigh")
    memory_max: StrictStr = Field(alias="memoryMax")
    harnesses: dict[StrictStr, NexusMemoryProfileOverride] = Field(
        default_factory=dict
    )


class NexusAgentMemorySettingsGetArgs(_Camel):
    """Fenced read of GET /api/v1/admin/settings/agent-memory."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )


class NexusAgentMemorySettingsSetArgs(_Camel):
    """Fenced update of PUT /api/v1/admin/settings/agent-memory."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )
    global_settings: NexusGlobalMemorySettings = Field(alias="global")
    harnesses: dict[StrictStr, NexusMemoryProfileOverride] = Field(
        default_factory=dict
    )
    agents: dict[StrictStr, NexusMemoryProfileOverride] = Field(
        default_factory=dict
    )


class NexusAgentMemorySettingsResult(_Camel):
    """Gateway response for GET/PUT /api/v1/admin/settings/agent-memory."""

    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    defaults: NexusAgentMemoryDefaults
    global_settings: NexusGlobalMemorySettings = Field(alias="global")
    harnesses: dict[StrictStr, NexusMemoryProfileOverride] = Field(
        default_factory=dict
    )
    agents: dict[StrictStr, NexusMemoryProfileOverride] = Field(
        default_factory=dict
    )
    apply_policy: StrictStr = Field(
        default="next_natural_restart", alias="applyPolicy"
    )


# -- owner devices & per-node remote access -------------------


class NexusDevicesOverviewArgs(_GatewaySelectorArgs):
    pass


class NexusDeviceIssueEnrollmentArgs(_GatewaySelectorArgs):
    ttl_ms: StrictInt | None = Field(default=None, alias="ttlMs")


class NexusDeviceApproveEnrollmentArgs(_GatewaySelectorArgs):
    enrollment_id: StrictStr = Field(alias="enrollmentId", min_length=1, max_length=256)
    confirmation_code: StrictStr = Field(alias="confirmationCode", min_length=1, max_length=64)
    role: OwnerDeviceRole | None = None
    owner_name: StrictStr | None = Field(default=None, alias="ownerName", max_length=256)


class NexusDeviceRefuseEnrollmentArgs(_GatewaySelectorArgs):
    enrollment_id: StrictStr = Field(alias="enrollmentId", min_length=1, max_length=256)
    reason: StrictStr | None = Field(default=None, max_length=240)


class NexusDeviceUpdateGrantsArgs(_GatewaySelectorArgs):
    device_id: StrictStr = Field(alias="deviceId", min_length=1, max_length=256)
    scopes: list[DeviceScope]


class NexusDeviceRevokeArgs(_GatewaySelectorArgs):
    device_id: StrictStr = Field(alias="deviceId", min_length=1, max_length=256)
    reason: StrictStr | None = Field(default=None, max_length=240)


class NexusRemoteAccessGetArgs(_GatewaySelectorArgs):
    pass


class NexusRemoteAccessUpdateArgs(_GatewaySelectorArgs):
    enabled: StrictBool
    carrier_mode: RemoteAccessCarrierMode | None = Field(
        default=None, alias="carrierMode"
    )
    public_url: StrictStr | None = Field(
        default=None, alias="publicUrl", max_length=2048
    )
    relay_url: StrictStr | None = Field(
        default=None, alias="relayUrl", max_length=2048
    )
    relay_consent_accepted: StrictBool | None = Field(
        default=None, alias="relayConsentAccepted"
    )


class NexusOwnerAuthStateArgs(_GatewaySelectorArgs):
    pass


class NexusOwnerSignupChallengeArgs(_GatewaySelectorArgs):
    owner_name: StrictStr | None = Field(default=None, alias="ownerName", max_length=256)


class NexusOwnerPasskeyAssertion(_Camel):
    authenticator_data_b64: StrictStr = Field(alias="authenticatorDataB64", min_length=1)
    client_data_json_b64: StrictStr = Field(alias="clientDataJSONB64", min_length=1)
    signature_b64: StrictStr = Field(alias="signatureB64", min_length=1)
    type: Literal["webauthn.create", "webauthn.get"] | None = None


class NexusOwnerSignupRegisterArgs(_GatewaySelectorArgs):
    challenge_id: StrictStr = Field(alias="challengeId", min_length=1, max_length=256)
    owner_name: StrictStr = Field(alias="ownerName", min_length=1, max_length=256)
    label: StrictStr = Field(min_length=1, max_length=80)
    device_kind: DeviceKind = Field(alias="deviceKind")
    auth_kind: DeviceAuthKind = Field(alias="authKind")
    public_key_spki_b64: StrictStr = Field(alias="publicKeySpkiB64", min_length=1)
    credential_id: StrictStr = Field(alias="credentialId", min_length=1, max_length=512)
    proof_assertion: NexusOwnerPasskeyAssertion = Field(alias="proofAssertion")


class NexusOwnerPasskeyRevokeArgs(_GatewaySelectorArgs):
    device_id: StrictStr | None = Field(default=None, alias="deviceId", min_length=1, max_length=256)
    scope: RevokeScope = "everywhere"
    reason: StrictStr | None = Field(default=None, max_length=240)


NexusDevicesOverviewResult = DevicesOverview
NexusIssuedEnrollmentResult = IssuedEnrollment
NexusApproveEnrollmentResult = ApproveEnrollmentResult
NexusRefuseEnrollmentResult = RefuseEnrollmentResult
NexusUpdateDeviceGrantsResult = UpdateDeviceGrantsResult
NexusRevokeDeviceResult = RevokeDeviceResult
NexusOwnerPasskeyRevokeResult = OwnerPasskeyRevokeResult
NexusRemoteAccessSettingsResult = RemoteAccessSettingsResult
NexusOwnerAuthStateResult = OwnerAuthState
NexusOwnerSignupChallengeResult = OwnerSignupChallengeResult
NexusOwnerSignupRegisterResult = OwnerSignupRegisterResult


# -- Nexus-owned MCP Hub access grants -----------------------

McpGrantEffect = Literal["allow", "deny"]


class _McpGrantsScopeArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )


class NexusMcpGrantsListArgs(_McpGrantsScopeArgs):
    agent: StrictStr | None = Field(default=None, min_length=1, max_length=256)
    provider: StrictStr | None = Field(default=None, min_length=1, max_length=256)


class NexusMcpGrantsSetArgs(_McpGrantsScopeArgs):
    agent: StrictStr = Field(min_length=1, max_length=256)
    target: StrictStr = Field(min_length=1, max_length=256)
    note: StrictStr | None = Field(default=None, max_length=512)
    expected_revision: StrictInt | None = Field(
        default=None, alias="expectedRevision", ge=0
    )


class NexusMcpGrantsResetArgs(_McpGrantsScopeArgs):
    agent: StrictStr = Field(min_length=1, max_length=256)
    target: StrictStr | None = Field(default=None, min_length=1, max_length=256)
    expected_revision: StrictInt | None = Field(
        default=None, alias="expectedRevision", ge=0
    )


class NexusMcpGrantsEffectiveArgs(_McpGrantsScopeArgs):
    agent: StrictStr = Field(min_length=1, max_length=256)


class NexusMcpGrantsAuditArgs(_McpGrantsScopeArgs):
    limit: StrictInt | None = Field(default=None, ge=1, le=200)


class NexusMcpGrantsGlobalArgs(_McpGrantsScopeArgs):
    pass


class NexusMcpGrantsSetGlobalArgs(_McpGrantsScopeArgs):
    target: StrictStr = Field(min_length=1, max_length=160)
    enabled: StrictBool
    note: StrictStr | None = Field(default=None, max_length=256)
    expected_revision: StrictInt | None = Field(
        default=None, alias="expectedRevision", ge=0
    )


class NexusAgentToolRequirementsArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    agent_id: StrictStr = Field(alias="agentId", min_length=1, max_length=256)
    project_id: StrictStr | None = Field(
        default=None, alias="projectId", max_length=256
    )
    harness: StrictStr | None = Field(default=None, max_length=64)
    cwd: StrictStr | None = Field(default=None, max_length=1024)
    role: StrictStr | None = Field(default=None, max_length=128)
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )


class NexusMcpGrantEntry(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    agent_id: StrictStr = Field(alias="agentId")
    agent_name: StrictStr | None = Field(default=None, alias="agentName")
    target: StrictStr
    effect: McpGrantEffect
    updated_at: StrictInt = Field(alias="updatedAt")
    updated_by: StrictStr = Field(alias="updatedBy")
    note: StrictStr | None = None


class NexusMcpGrantListResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    default_policy: StrictStr = Field(alias="defaultPolicy")
    updated_at: StrictInt | None = Field(default=None, alias="updatedAt")
    grants: list[NexusMcpGrantEntry] = Field(default_factory=list)


class NexusMcpGrantMutationResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    entry: NexusMcpGrantEntry
    changed: StrictBool


class NexusMcpGrantResetResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    agent_id: StrictStr = Field(alias="agentId")
    agent_name: StrictStr | None = Field(default=None, alias="agentName")
    removed_count: StrictInt = Field(alias="removedCount")


class NexusMcpGrantEffectiveTool(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    tool_id: StrictStr = Field(alias="toolId")
    wire_name: StrictStr = Field(alias="wireName")
    allowed: StrictBool
    effect: McpGrantEffect
    reason: StrictStr
    matched_target: StrictStr | None = Field(default=None, alias="matchedTarget")
    is_override: StrictBool = Field(alias="isOverride")
    global_enabled: StrictBool = Field(default=True, alias="globalEnabled")
    blocked_by: StrictStr | None = Field(default=None, alias="blockedBy")
    can_grant_for_agent: StrictBool = Field(default=True, alias="canGrantForAgent")


class NexusMcpGrantEffectiveProvider(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    provider_id: StrictStr = Field(alias="providerId")
    display_name: StrictStr = Field(alias="displayName")
    online: StrictBool
    allowed: StrictBool
    effect: McpGrantEffect
    reason: StrictStr
    matched_target: StrictStr | None = Field(default=None, alias="matchedTarget")
    is_override: StrictBool = Field(alias="isOverride")
    global_enabled: StrictBool = Field(default=True, alias="globalEnabled")
    blocked_by: StrictStr | None = Field(default=None, alias="blockedBy")
    can_grant_for_agent: StrictBool = Field(default=True, alias="canGrantForAgent")
    tools: list[NexusMcpGrantEffectiveTool] = Field(default_factory=list)


class NexusMcpGrantEffectiveResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    agent_id: StrictStr = Field(alias="agentId")
    agent_name: StrictStr | None = Field(default=None, alias="agentName")
    origin: StrictStr
    default_policy: StrictStr = Field(alias="defaultPolicy")
    overrides: list[NexusMcpGrantEntry] = Field(default_factory=list)
    providers: list[NexusMcpGrantEffectiveProvider] = Field(default_factory=list)


class NexusMcpGrantAuditEntry(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    at: StrictInt
    actor: StrictStr
    op: StrictStr
    agent_id: StrictStr = Field(alias="agentId")
    agent_name: StrictStr | None = Field(default=None, alias="agentName")
    target: StrictStr | None = None
    effect: McpGrantEffect | None = None
    removed_count: StrictInt | None = Field(default=None, alias="removedCount")
    note: StrictStr | None = None


class NexusMcpGrantAuditResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    entries: list[NexusMcpGrantAuditEntry] = Field(default_factory=list)


class NexusMcpGrantGlobalTool(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    tool_id: StrictStr = Field(alias="toolId")
    wire_name: StrictStr = Field(alias="wireName")
    enabled: StrictBool


class NexusMcpGrantGlobalProvider(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    provider_id: StrictStr = Field(alias="providerId")
    display_name: StrictStr = Field(alias="displayName")
    online: StrictBool
    enabled: StrictBool
    source: StrictStr | None = None
    plugin_id: StrictStr | None = Field(default=None, alias="pluginId")
    plugin_display_name: StrictStr | None = Field(
        default=None, alias="pluginDisplayName"
    )
    tools: list[NexusMcpGrantGlobalTool] = Field(default_factory=list)


class NexusMcpGrantGlobalResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    default_policy: StrictStr = Field(alias="defaultPolicy")
    migration_version: StrictInt = Field(default=0, alias="migrationVersion")
    enforce_deny_all: StrictBool = Field(default=False, alias="enforceDenyAll")
    disabled_providers: list[StrictStr] = Field(
        default_factory=list, alias="disabledProviders"
    )
    disabled_tools: list[StrictStr] = Field(
        default_factory=list, alias="disabledTools"
    )
    providers: list[NexusMcpGrantGlobalProvider] = Field(default_factory=list)


class NexusMcpGrantGlobalMutationResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    revision: StrictInt
    target: StrictStr
    enabled: StrictBool
    changed: StrictBool
    notified_sessions: StrictInt = Field(default=0, alias="notifiedSessions")


class NexusAgentToolRequirementSource(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    kind: Literal["role", "skill"]
    id: StrictStr
    label: StrictStr


class NexusAgentToolRequirement(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    target: StrictStr
    provider_id: StrictStr = Field(alias="providerId")
    tool_id: StrictStr | None = Field(default=None, alias="toolId")
    sources: list[NexusAgentToolRequirementSource] = Field(default_factory=list)


class NexusAgentToolRequirementsResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="ignore"
    )

    agent_id: StrictStr = Field(alias="agentId")
    requirements: list[NexusAgentToolRequirement] = Field(default_factory=list)
