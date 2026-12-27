"""Session wire shapes — init, send/turn lifecycle, session admin, and the
UI-row / hydration surface."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

_SCHEMA_WIRE_CONFIG = ConfigDict(populate_by_name=True, serialize_by_alias=True)

from lens.schemas.common import SessionMeta


class InitArgs(BaseModel):
    provider: str
    scaffolds: list[str] = []   # scaffold ids from list_scaffolds()
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None
    session_id: str | None = None
    project_id: str | None = None
    profile_id: str | None = None   # mint the session bound to this profile, not the active default
    bind_as_current: bool = True    # False for background/extension agents that must not hijack current_session_id


class SessionToolInfo(BaseModel):
    name: str
    description: str = ""
    source: str = "core"


class SystemControlBlock(BaseModel):
    """The live agent's SystemControlScaffold surface: its mounted op names
    (the grant itself) plus granted-by-reference lanes (paging, rewind, …).
    Absent when the session has no live system_control scaffold."""

    ops: list[str] = Field(default_factory=list)
    granted: list[str] = Field(default_factory=list)


class SessionToolsResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.session_tools.v1", alias="schema")
    session_id: str
    tools: list[SessionToolInfo] = Field(default_factory=list)
    system_control: SystemControlBlock | None = None


class SessionArtifactInfo(BaseModel):
    id: str
    name: str
    kind: str                      # "png" | "diff" | "md" | "log" | "html" | file ext
    path: str
    sub: str | None = None
    turn: int | None = None
    created_at_ms: int | None = None


class SessionArtifactGroup(BaseModel):
    # label is "TURN <n>" only when a real cycle number exists; otherwise
    # "EARLIER" — turn numbers are never invented (brief honesty rule).
    id: str
    label: str
    turn: int | None = None
    artifacts: list[SessionArtifactInfo] = Field(default_factory=list)


class SessionArtifactsResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.session_artifacts.v1", alias="schema")
    session_id: str
    total: int = 0
    groups: list[SessionArtifactGroup] = Field(default_factory=list)


class ListSessionArtifactsArgs(BaseModel):
    session_id: str | None = None
    query: str | None = None
    limit: int = 200


class MediaAttachment(BaseModel):
    path: str
    media_kind: str | None = None
    mime_type: str | None = None
    label: str | None = None
    bytes: int | None = None
    original_path: str | None = None
    copied_path: str | None = None
    thumb_path: str | None = None


class GetAguiHistoryArgs(BaseModel):
    session_id: str | None = None


class AguiHistoryResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.agui_history.v1", alias="schema")
    session_id: str | None = None
    # AG-UI Message dicts (camelCase, MESSAGES_SNAPSHOT shape) for the CopilotKit
    # chat to setMessages() on session open, so past turns render before any send.
    messages: list[dict[str, Any]] = Field(default_factory=list)


class SendArgs(BaseModel):
    content: str
    attachments: list[MediaAttachment] = []
    # When None, falls back to the session's per-profile default
    # (set by apply_profile) and finally to "call". The frontend can
    # set this explicitly to override per-message.
    mode: str | None = None
    session_id: str | None = None
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None
    render_user_message: bool = True
    replay_of_turn_id: str | None = None
    queue_priority: str | None = None
    queue_source: str | None = None
    queue_kind: str | None = None


class ContinueSessionArgs(BaseModel):
    session_id: str
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None


class Message(BaseModel):
    id: str
    role: str
    content: str
    timestamp: int


class SendResult(BaseModel):
    message: Message
    snapshot: dict[str, Any]


class SendStartResult(BaseModel):
    """Returned by send_message to acknowledge the turn was kicked off.
    The actual reply is delivered later via a `turn_complete` event
    keyed by `task_id`. Lets the IPC dispatcher return immediately
    instead of blocking the whole UI for the duration of the LLM call."""
    task_id: str


class StopSendResult(BaseModel):
    stopped: bool
    task_id: str | None = None


class StopSendArgs(BaseModel):
    session_id: str | None = None
    discard_started_turn: bool = False


class RespondControlArgs(BaseModel):
    request_id: str
    action: str
    session_id: str | None = None
    args: dict[str, Any] | None = None
    reason: str | None = None


class OpenControlsResult(BaseModel):
    """Requests that wait for an answer, each as its ``control.request`` fact said it."""
    requests: list[dict[str, Any]] = Field(default_factory=list)


class SetStepSimulatorModeArgs(BaseModel):
    session_id: str | None = None
    enabled: bool = False


class ResolveStepSimulatorChoiceArgs(BaseModel):
    trigger_id: str
    choice: str


class InjectMessageArgs(BaseModel):
    """Runtime user message queue/steer command.

    `priority`:
      - "now"   — impose at the next safe yield, or start if idle
      - "later" — dispatch after the active tool chain, or start if idle
    """
    text: str
    priority: str = "later"
    session_id: str | None = None


class InjectMessageResult(BaseModel):
    queued: bool
    in_flight: bool
    priority: str


class InitResult(BaseModel):
    agent_id: str
    provider: str
    scaffolds: list[str]
    snapshot: dict[str, Any]
    session_id: str | None = None
    active_task_id: str | None = None
    running: bool = False
    profile_id: str | None = None
    profile_bundle: dict[str, Any] | None = None


class SessionListResult(BaseModel):
    sessions: list[SessionMeta]
    current_session_id: str | None = None


class SessionDetailsResult(BaseModel):
    session_id: str | None = None
    directory: str | None = None
    exists: bool = False
    meta: dict[str, Any] | None = None
    raw_request_count: int | None = None
    raw_requests_path: str | None = None


class SessionDetailsArgs(BaseModel):
    session_id: str | None = None


class ArchiveSessionArgs(BaseModel):
    session_id: str
    archived: bool = True


class SaveSessionArgs(BaseModel):
    title: str | None = None
    session_id: str | None = None


class SaveSessionResult(BaseModel):
    session_id: str
    meta: SessionMeta


class ExportConversationArgs(BaseModel):
    content: str
    filename: str | None = None


class ExportConversationResult(BaseModel):
    path: str


class AppendSessionEventArgs(BaseModel):
    session_id: str
    kind: str
    payload: dict[str, Any] = {}
    event_id: str | None = None
    turn_id: str | None = None
    cycle_id: str | None = None
    timestamp_ms: int | None = None


class ListSessionEventsArgs(BaseModel):
    session_id: str
    after_seq: int = 0
    limit: int = 500


class ListSessionToolTimelineEventsArgs(BaseModel):
    session_id: str
    after_seq: int = 0
    limit: int = 500


class SessionEventsResult(BaseModel):
    events: list[dict[str, Any]]


class UpsertSessionUiStateArgs(BaseModel):
    session_id: str
    active_surface: str | None = None
    maximized_surface: str | None = None
    layout: dict[str, Any] = {}
    counters: dict[str, Any] = {}
    selection: dict[str, Any] = {}
    payload: dict[str, Any] = {}


class UpsertSurfaceStateArgs(BaseModel):
    session_id: str
    surface: str
    state: dict[str, Any] = {}
    viewport: dict[str, Any] = {}


class UiRowWindowArgs(BaseModel):
    surface: str
    anchor_row_id: str | None = None
    anchor_seq: int | None = None
    stick_to_end: bool = False
    before: int = 80
    after: int = 80


class UpsertUiRowArgs(BaseModel):
    session_id: str
    surface: str
    row_id: str
    seq: int
    kind: str
    payload: dict[str, Any] = {}
    event_start_id: int | None = None
    event_end_id: int | None = None


class ReplaceUiRowsArgs(BaseModel):
    session_id: str
    surface: str
    rows: list[UpsertUiRowArgs] = []


class GetSessionUiHydrationArgs(BaseModel):
    session_id: str
    windows: list[UiRowWindowArgs] = []


class SessionUiHydrationResult(BaseModel):
    state: dict[str, Any] | None = None
    surfaces: dict[str, dict[str, Any]]
    rows: dict[str, list[dict[str, Any]]]


class LoadSessionArgs(BaseModel):
    session_id: str
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None


class NavigationArgs(BaseModel):
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None


class SessionScopedArgs(BaseModel):
    session_id: str | None = None


class ToolUiDebugDumpArgs(BaseModel):
    """Developer-only request for a session's tool-UI debug dump."""
    session_id: str | None = None


class ToolUiDebugDumpResult(BaseModel):
    """Developer dump of a session's tool-UI state.

    ``events`` are the persisted tool-timeline events (tool_start/_end/_error
    plus user/assistant messages); ``projected_rows`` are the tool-call chips the
    Lens projection derived from committed PACT; ``duplicate_groups`` flags any
    tool ``call_id`` that projected into more than one row (a render-dedupe bug
    signal). Loosely typed dicts on purpose — this is an unstable debug surface,
    not a stable contract."""
    session_id: str
    events: list[dict[str, Any]] = []
    projected_rows: list[dict[str, Any]] = []
    duplicate_groups: list[dict[str, Any]] = []


class LensProjectionWindowArgs(BaseModel):
    session_id: str | None = None
    anchor_row_id: str | None = None
    anchor_seq: int | None = None
    direction: str = "before"
    limit: int = 80


class PactStreamArgs(BaseModel):
    session_id: str | None = None
    agent_id: str | None = None
    mode: str = "activity_surface"
    anchor_row_id: str | None = None
    anchor_seq: int | None = None
    direction: str = "before"
    limit: int = 80


class FileVersionRef(BaseModel):
    file_id: str
    branch_id: str
    revision: int
    record_id: str


class ListFileVersionsArgs(BaseModel):
    session_id: str
    path: str
    cursor: dict[str, Any] | None = None
    limit: int = 40


class FileVersionItem(BaseModel):
    ref: FileVersionRef
    ended_at_ns: int
    kind: str
    entry_type: str | None = None
    size_bytes: int | None = None
    exists: bool = True


class FileVersionsResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.file_versions.v1", alias="schema")
    session_id: str
    agent_id: str | None = None
    scope_id: str | None = None
    path: str
    available: bool
    items: list[FileVersionItem] = Field(default_factory=list)
    has_before: bool = False
    before_cursor: dict[str, Any] | None = None
    current_checkpoint_id: str | None = None


class ReadFileVersionArgs(BaseModel):
    session_id: str
    path: str
    ref: FileVersionRef
    max_bytes: int | None = None


class FileVersionReadResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.file_version_read.v1", alias="schema")
    session_id: str
    agent_id: str
    scope_id: str
    path: str
    ref: FileVersionRef
    exists: bool
    contents: str = ""
    lines: int = 0
    tokens: int = 0
    size_bytes: int = 0
    binary: bool = False


class PrepareFileRestoreArgs(BaseModel):
    session_id: str
    path: str
    ref: FileVersionRef


class PreparedFileRestoreResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.file_restore_candidate.v1", alias="schema")
    session_id: str
    path: str
    candidate_id: str
    expected_target_checkpoint_id: str
    will_delete: bool = False
    expires_at_ms: int


class ApplyFileRestoreArgs(BaseModel):
    session_id: str
    candidate_id: str
    confirmed: bool = False


class AppliedFileRestoreResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.file_restore_applied.v1", alias="schema")
    session_id: str
    path: str
    checkpoint_id: str
    deleted: bool = False


class RewindSessionArgs(BaseModel):
    session_id: str | None = None
    target: int | str
    fork_session_id: str | None = None
    context_only: bool | str = True
    freeze_components: str | list[str] | None = None
    materialize_components: str | list[str] | None = None
    reason: str | None = None


class RewindSessionResult(BaseModel):
    record: dict[str, Any]
    snapshot: dict[str, Any]
    session_id: str
    parent_session_id: str | None = None
    fork_session_id: str


class ReserveBranchSessionArgs(BaseModel):
    branch_session_id: str
    parent_session_id: str | None = None
    title: str | None = None
    provider: str | None = None
    scaffolds: list[str] = []
    branch_kind: str | None = None
    auxiliary_kind: str | None = None
    target_branch_id: str | None = None
    fork_ref: dict[str, Any] | None = None


class RenameSessionArgs(BaseModel):
    session_id: str
    title: str


class GenerateSessionTitleArgs(BaseModel):
    session_id: str


class SetSessionProjectArgs(BaseModel):
    session_id: str
    project_id: str | None = None
    project_name: str | None = None


class DeleteSessionArgs(BaseModel):
    session_id: str
