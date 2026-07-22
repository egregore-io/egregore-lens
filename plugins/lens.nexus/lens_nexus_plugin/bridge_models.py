"""Nexus bridge domain schemas.

Wire types mirror the nexus gateway contract (parked snapshot at
``src/runtime/nexus/contract/``; field provenance: harbor's stated contract +
shapes observed from the live daemon — the authoritative deploy snapshot
wins on any divergence). JSON is camelCase on the nexus wire; these models
declare aliases so the bridge passes gateway payloads through unchanged.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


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
    capabilities_version: int | None = Field(
        default=None, alias="capabilitiesVersion"
    )
    error: str | None = None
    # Send-readiness is NOT connectivity: the writable agent-session WS needs
    # the (nexus_human + nexus_csrf) pair or a bearer. Surfaces key the
    # sign-in affordance off this, never off any renderer-local identity echo.
    write_authenticated: bool = Field(default=False, alias="writeAuthenticated")


class NexusEmptyArgs(_Camel):
    pass


class NexusThread(_Camel):
    name: str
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
    from_: str = Field(alias="from")
    when: int
    summary: str | None = None
    body: str


class NexusHistoryResult(_Camel):
    entries: list[NexusHistoryEntry]


class NexusMember(_Camel):
    # Live gateway (re-pinned 2026-07-03) has no agentId on member rows;
    # derived from sessionId when absent. kind/tier are new live fields.
    agent_id: str | None = Field(default=None, alias="agentId")
    identity: str | None = None
    kind: str | None = None
    tier: str | None = None
    name: str
    session_id: str = Field(alias="sessionId")
    # Humans have no harness — agent absent on human rows (Owner registered as
    # a human via login). Defaults to "human" when kind is human, else "other".
    agent: str | None = None
    # Lens-owned affordances joined from agent metadata.lens after the raw
    # Gateway roster is read.
    role: str | None = None
    project: str | None = None
    presence: str
    current_work: str | None = Field(default=None, alias="currentWork")


class NexusMembersResult(_Camel):
    members: list[NexusMember]


class NexusAgentArgs(_Camel):
    agent_id: str = Field(alias="agentId")


class NexusAgent(_Camel):
    agent_id: str = Field(alias="agentId")
    name: str
    tier: str | None = None
    disabled: bool
    # Lens-owned presentation labels. These are populated from
    # GET /agents/:id/metadata, never from the transport identity envelope.
    role: str | None = None
    project: str | None = None


class NexusRuntime(_Camel):
    # Live /api/v1/runtimes rows (re-pinned 2026-07-05 against the deployed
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
    last_heartbeat: int | None = Field(default=None, alias="lastHeartbeat")
    capabilities: list[str] | None = None
    # Reported model, straight from the gateway row. Optional: absent rows
    # render as "not reported" — nothing downstream may fabricate one.
    model: str | None = None


class NexusRuntimesResult(_Camel):
    runtimes: list[NexusRuntime]


class NexusAgentShowResult(_Camel):
    agent: NexusAgent
    runtimes: list[NexusRuntime]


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


class NexusPostArgs(_Camel):
    thread: str
    message: str


class NexusPromptArgs(_Camel):
    name: str
    agent_id: str | None = Field(default=None, alias="agentId")
    session_id: str | None = Field(default=None, alias="sessionId")
    message: str
    client_message_id: str | None = Field(default=None, alias="clientMessageId")


class NexusSteerArgs(_Camel):
    """Immediate redirect through the daemon-advertised harness adapter.

    The daemon chooses native steer, atomic interrupt-and-send, or rejects;
    Lens never writes directly to a harness PTY.
    """

    name: str
    session_id: str | None = Field(default=None, alias="sessionId")
    message: str
    client_message_id: str | None = Field(default=None, alias="clientMessageId")


class NexusQueueReceipt(_Camel):
    command_id: str = Field(alias="commandId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    state: Literal["queued", "claimed", "started", "completed", "failed", "cancelled"]
    revision: int
    seq: int


class NexusQueueCommand(_Camel):
    command_id: str = Field(alias="commandId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")
    session_id: str | None = Field(default=None, alias="sessionId")
    text: str = ""
    state: Literal[
        "queued", "claimed", "started", "completed", "failed", "cancelled"
    ]
    mode: Literal["queue", "redirect"] | None = None
    revision: int = 0
    seq: int = 0
    created_at: int = Field(default=0, alias="createdAt")
    error: str | None = None


class NexusQueueSnapshotResult(_Camel):
    target: str
    session_id: str | None = Field(default=None, alias="sessionId")
    turn_active: bool = Field(default=False, alias="turnActive")
    steer_capability: Literal[
        "native_steer", "interrupt_and_send", "none"
    ] = Field(default="none", alias="steerCapability")
    seq: int = 0
    revision: int = 0
    commands: list[NexusQueueCommand] = Field(default_factory=list)


class NexusSteerResult(_Camel):
    accepted: bool
    delivery: str
    turn_id: str | None = Field(default=None, alias="turnId")


class NexusInterruptArgs(_Camel):
    """Stop the active agent-session turn WITHOUT injecting replacement
    input (the visible session Stop). Distinct from steer: no message."""

    name: str
    session_id: str | None = Field(default=None, alias="sessionId")
    client_message_id: str | None = Field(default=None, alias="clientMessageId")


class NexusInterruptResult(_Camel):
    # Returned only after BOTH the interrupt.ack and the completed
    # caller-bound command.receipt arrive (either order — they race).
    interrupted: bool
    command_id: str | None = Field(default=None, alias="commandId")
    state: Literal["completed"] = "completed"


class NexusQueueExpectedRevision(_Camel):
    command_id: str = Field(alias="commandId")
    revision: int


class NexusQueueMutationArgs(_Camel):
    name: str
    agent_id: str | None = Field(default=None, alias="agentId")
    session_id: str | None = Field(default=None, alias="sessionId")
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


class NexusCompactArgs(_Camel):
    name: str


# -- structured commands (SPEC-ws-full-command-access v1) ---------------------


class NexusCommandArgs(_Camel):
    """Invoke one catalog command on a session over the AG-UI websocket."""

    name: str  # target session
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


class NexusAgentLifecycleArgs(_Camel):
    name: str


class NexusAgentLaunchArgs(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    # The launchable harnesses. pi is NOT offered — unsupported for now
    # (Owner 2026-07-10: daemon enum exists but headed → "no TUI binary",
    # headless → "not found: Pi").
    kind: Literal["claude", "codex", "opencode", "hermes"]
    name: str | None = None
    #: Lens presentation label stored under agent metadata.lens.role.
    role: str | None = None
    initial_prompt: str | None = Field(default=None, alias="initialPrompt")
    cwd: str | None = None
    #: LENS project tag — nexus has no first-class projects (Owner 2026-07-10);
    #: this rides agent metadata ({"lens":{"project":...}}), never the
    #: daemon's project namespace.
    project: str | None = None
    #: Headless = ACP + MCP, no TUI (wire: Mode toggle; default headed PTY).
    headless: bool = False


class NexusAgentLaunchResult(_Camel):
    model_config = ConfigDict(
        populate_by_name=True, serialize_by_alias=True, extra="forbid"
    )

    name: str
    session_id: str = Field(alias="sessionId")


class NexusTerminalAttachArgs(_Camel):
    """Attach a live terminal to an agent's PTY-backed runtime by name."""

    name: str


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


class NexusObserveArgs(_Camel):
    name: str
    agent_id: str | None = Field(default=None, alias="agentId")
    session_id: str | None = Field(default=None, alias="sessionId")


class NexusReadMessageArgs(_Camel):
    id: str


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


class NexusObserveEvent(_Camel):
    id: str | None = None
    message_id: str | None = Field(default=None, alias="messageId")
    stream_event_id: str | int | None = Field(default=None, alias="streamEventId")
    source_seq: str | int | None = Field(default=None, alias="sourceSeq")
    role: str                     # "operator" | "agent" | "tool"
    from_: str | None = Field(default=None, alias="from")
    when: int
    text: str
    tool: NexusObserveToolCall | None = None


class NexusObserveTailResult(_Camel):
    events: list[NexusObserveEvent]
    live: bool
    #: Agent mid-turn (RUN_STARTED..RUN_FINISHED) — drives Queue/Steer fork.
    turn_active: bool = Field(default=False, alias="turnActive")
    queue: dict[str, Any] | None = None


class NexusLoginArgs(_Camel):
    name: str
    password: str


class NexusLoginResult(_Camel):
    ok: bool = True
    name: str


class NexusCreateThreadArgs(_Camel):
    name: str
    members: list[str] | None = None


class NexusRenameThreadArgs(_Camel):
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


class NexusDeleteThreadArgs(_Camel):
    name: str


class NexusThreadMemberArgs(_Camel):
    name: str
    member: str


class NexusThreadMetadataArgs(_Camel):
    name: str


class NexusThreadMetadataResult(_Camel):
    metadata: dict[str, Any] = Field(default_factory=dict)


class NexusThreadDescriptionArgs(_Camel):
    name: str
    description: str


class NexusSessionArtifactsArgs(_Camel):
    name: str
    query: str | None = None
    limit: int = 200


class NexusSessionTranscriptArgs(_Camel):
    name: str
    anchor_row_id: str | None = Field(default=None, alias="anchorRowId")
    anchor_seq: int | None = Field(default=None, alias="anchorSeq")
    direction: Literal["before", "after"] = "before"
    limit: int = 80
