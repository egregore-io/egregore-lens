"""Nexus bridge domain schemas.

Wire types mirror the nexus gateway contract (parked snapshot at
``src/runtime/nexus/contract/``; field provenance: harbor's stated contract +
shapes observed from the live daemon — the authoritative deploy snapshot
wins on any divergence). JSON is camelCase on the nexus wire; these models
declare aliases so the bridge passes gateway payloads through unchanged.
"""

from __future__ import annotations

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


class NexusHistoryEntry(_Camel):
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
    kind: str | None = None
    tier: str | None = None
    name: str
    session_id: str = Field(alias="sessionId")
    # Humans have no harness — agent absent on human rows (Owner registered as
    # a human via login). Defaults to "human" when kind is human, else "other".
    agent: str | None = None
    role: str | None = None
    presence: str
    current_work: str | None = Field(default=None, alias="currentWork")


class NexusMembersResult(_Camel):
    members: list[NexusMember]


class NexusAgentArgs(_Camel):
    agent_id: str = Field(alias="agentId")


class NexusAgent(_Camel):
    id: str
    name: str
    role: str | None = None
    tier: str | None = None
    project: str | None = None


class NexusRuntime(_Camel):
    name: str
    transport: str
    presence: str
    harness: str
    cwd: str | None = None
    started_at: int | None = Field(default=None, alias="startedAt")
    last_heartbeat: int | None = Field(default=None, alias="lastHeartbeat")
    capabilities: list[str] | None = None


class NexusRuntimesResult(_Camel):
    runtimes: list[NexusRuntime]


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
    message: str


class NexusOkResult(_Camel):
    ok: bool = True


class NexusObserveArgs(_Camel):
    name: str


class NexusObserveEvent(_Camel):
    role: str                     # "operator" | "agent"
    from_: str | None = Field(default=None, alias="from")
    when: int
    text: str


class NexusObserveTailResult(_Camel):
    events: list[NexusObserveEvent]
    live: bool


class NexusLoginArgs(_Camel):
    name: str
    password: str


class NexusLoginResult(_Camel):
    ok: bool = True
    name: str


class NexusCreateThreadArgs(_Camel):
    name: str
    members: list[str] | None = None
