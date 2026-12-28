"""Typed wire models for two-node Gateway peer links (`/api/v1/links`)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from .common import WireModel

PeerLinkDirection = Literal["inbound", "outbound"]
PeerLinkMode = Literal["owner", "talk"]
PeerLinkApprovalState = Literal["approved", "pending", "refused"]
PeerLinkStatus = Literal["connecting", "connected", "disconnected", "error"]
PeerInviteStatus = Literal["active", "expired", "used", "revoked"]
PeerHitlState = Literal["idle", "waiting_on_owner", "resolved"]
PeerHitlOutcome = Literal["approved", "denied", "cancelled"]
PeerGrantSubjectKind = Literal["agent", "thread"]
PeerGrantCapability = Literal[
    "session.read",
    "session.prompt",
    "session.interrupt",
    "session.hitl",
    "dm",
    "thread.read",
    "thread.post",
    "thread.manage",
]


class PeerActiveSessionPresence(WireModel):
    peer_node: str = Field(alias="peerNode")
    caller_name: str = Field(alias="callerName")
    caller_qualified: str = Field(alias="callerQualified")
    agent_id: str = Field(alias="agentId")
    session_id: str = Field(alias="sessionId")
    since: int = 0


class PeerLastPrompter(WireModel):
    peer_node: str = Field(alias="peerNode")
    caller_name: str = Field(alias="callerName")
    caller_qualified: str = Field(alias="callerQualified")
    at: int = 0


class PeerVisibility(WireModel):
    mode: Literal["all", "none", "selected"] = "all"
    agent_ids: list[str] = Field(default_factory=list, alias="agentIds")
    groups: list[str] = Field(default_factory=list)


class PeerLink(WireModel):
    node: str
    url: str | None = None
    direction: PeerLinkDirection
    mode: PeerLinkMode = "owner"
    approval_state: PeerLinkApprovalState = Field(default="approved", alias="approvalState")
    owner_name: str | None = Field(default=None, alias="ownerName")
    fingerprint: str | None = None
    generation: int = 1
    status: PeerLinkStatus = "disconnected"
    roster_synced: bool = Field(default=False, alias="rosterSynced")
    roster_revision: int = Field(default=0, alias="rosterRevision")
    remote_node_id: str | None = Field(default=None, alias="remoteNodeId")
    # The peer's last-reported Nexus version; older peers never report one.
    remote_nexus_version: str | None = Field(
        default=None, alias="remoteNexusVersion", exclude_if=lambda value: value is None
    )
    remote_agent_count: int = Field(default=0, alias="remoteAgentCount")
    # DMs waiting in this Gateway's outbox for the peer. Absent (None) on a
    # Gateway without the DM queue, which the UI reads as "cannot queue".
    queued_dm_count: int | None = Field(default=None, alias="queuedDmCount", exclude_if=lambda value: value is None)
    # Which local agents the peer sees. Absent on a Gateway that shows them all.
    visibility: PeerVisibility | None = Field(default=None, exclude_if=lambda value: value is None)
    last_connected_at: int | None = Field(default=None, alias="lastConnectedAt")
    last_disconnected_at: int | None = Field(default=None, alias="lastDisconnectedAt")
    last_error: str | None = Field(default=None, alias="lastError")
    created_at: int = Field(default=0, alias="createdAt")
    updated_at: int = Field(default=0, alias="updatedAt")
    in_use: list[PeerActiveSessionPresence] = Field(default_factory=list, alias="inUse")


class PeerLinksPage(WireModel):
    node: str | None = None
    owner_name: str | None = Field(default=None, alias="ownerName")
    fingerprint: str | None = None
    local_nexus_version: str | None = Field(
        default=None, alias="localNexusVersion", exclude_if=lambda value: value is None
    )
    links: list[PeerLink] = Field(default_factory=list)


class PeerLinkUpsertResult(WireModel):
    link: PeerLink
    token: str | None = None
    local_node: str | None = Field(default=None, alias="localNode")


class PeerLinkActionResult(WireModel):
    ok: bool = True
    link: PeerLink


class PeerInviteGrantSpec(WireModel):
    subject_kind: PeerGrantSubjectKind = Field(alias="subjectKind")
    subject_id: str = Field(alias="subjectId")
    capabilities: list[PeerGrantCapability] | None = None


class PeerInvite(WireModel):
    invite_id: str = Field(alias="inviteId")
    node: str
    mode: PeerLinkMode = "talk"
    owner_name: str | None = Field(default=None, alias="ownerName")
    expires_at: int = Field(alias="expiresAt")
    consumed_at: int | None = Field(default=None, alias="consumedAt")
    revoked_at: int | None = Field(default=None, alias="revokedAt")
    grants: list[PeerInviteGrantSpec] = Field(default_factory=list)
    created_at: int = Field(default=0, alias="createdAt")
    time_left_ms: int | None = Field(default=None, alias="timeLeftMs")
    status: PeerInviteStatus | None = None


class PeerInvitesPage(WireModel):
    node: str | None = None
    invites: list[PeerInvite] = Field(default_factory=list)


class PeerInviteCreateResult(WireModel):
    invite: PeerInvite
    token: str
    invite_code: str | None = Field(default=None, alias="inviteCode")
    local_node: str | None = Field(default=None, alias="localNode")


class PeerInvitePreviewResult(WireModel):
    machine: str
    owner: str | None = None
    mode: PeerLinkMode = "talk"
    fingerprint: str | None = None
    url: str
    expires_at: int | None = Field(default=None, alias="expiresAt")
    time_left_ms: int | None = Field(default=None, alias="timeLeftMs")
    status: Literal["valid"] = "valid"


class PeerGrant(WireModel):
    node: str
    subject_kind: PeerGrantSubjectKind = Field(alias="subjectKind")
    subject_id: str = Field(alias="subjectId")
    capabilities: list[PeerGrantCapability] = Field(default_factory=list)
    created_at: int = Field(default=0, alias="createdAt")
    revoked_at: int | None = Field(default=None, alias="revokedAt")


class PeerGrantsPage(WireModel):
    node: str
    grants: list[PeerGrant] = Field(default_factory=list)


class PeerGrantUpsertResult(WireModel):
    grant: PeerGrant


class PeerGrantsRevokeAllResult(WireModel):
    ok: bool = True
    node: str
    revoked_count: int = Field(default=0, alias="revokedCount")


class PeerSharedThread(WireModel):
    thread_name: str = Field(alias="threadName")
    node: str
    thread_id: str | None = Field(default=None, alias="threadId")
    created_at: int = Field(default=0, alias="createdAt")


class PeerSharedThreadsPage(WireModel):
    node: str
    threads: list[PeerSharedThread] = Field(default_factory=list)


class PeerLinkDetailResult(WireModel):
    link: PeerLink
    local_nexus_version: str | None = Field(
        default=None, alias="localNexusVersion", exclude_if=lambda value: value is None
    )
    grants: list[PeerGrant] = Field(default_factory=list)
    shared_threads: list[PeerSharedThread] = Field(default_factory=list, alias="sharedThreads")
    remote_agents: list[dict[str, Any]] = Field(default_factory=list, alias="remoteAgents")
    in_use: list[PeerActiveSessionPresence] = Field(default_factory=list, alias="inUse")


class PeerSessionPresenceResult(WireModel):
    session_id: str = Field(alias="sessionId")
    in_use: list[PeerActiveSessionPresence] = Field(default_factory=list, alias="inUse")
    last_prompter: PeerLastPrompter | None = Field(default=None, alias="lastPrompter")


class PeerSessionHitlStatusResult(WireModel):
    state: PeerHitlState = "idle"
    owner_name: str = Field(default="operator", alias="ownerName")
    pending_count: int = Field(default=0, alias="pendingCount")
    last_outcome: PeerHitlOutcome | None = Field(default=None, alias="lastOutcome")
    updated_at: int = Field(default=0, alias="updatedAt")
