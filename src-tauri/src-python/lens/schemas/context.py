"""Context-explorer wire shapes — snapshot selection + rewind-target
resolution used by the context explorer surface."""

from __future__ import annotations

from pydantic import BaseModel


class ContextExplorerSnapshotArgs(BaseModel):
    session_id: str | None = None
    selector: int | str = "current"


class RewindSnapshotsArgs(BaseModel):
    session_id: str | None = None


class ResolveRewindTargetArgs(BaseModel):
    session_id: str | None = None
    message_id: str
    mode: str = "before"


class RewindSnapshotMeta(BaseModel):
    index: int
    id: str
    message_cycle: int
    trigger: str
    turn_id: str
    timestamp: str | None = None
    provider_name: str | None = None


class RewindSnapshotsResult(BaseModel):
    snapshots: list[RewindSnapshotMeta]


class ResolveRewindTargetResult(BaseModel):
    target: int | str | None = None
    target_index: int | None = None
    mode: str
    message_id: str
    first_snapshot_id: str | None = None
    first_snapshot_index: int | None = None
    first_snapshot_message_cycle: int | None = None
    message_is_latest_in_first_snapshot: bool = False
    message_turn_ids: list[str] = []
    snapshot_count: int = 0
    reason: str | None = None
