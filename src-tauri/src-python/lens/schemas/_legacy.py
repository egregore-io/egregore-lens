"""Pydantic wire schemas for the Lens Python bridge."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


# --- Wire shapes ------------------------------------------------------------

class InitArgs(BaseModel):
    provider: str
    scaffolds: list[str] = []   # scaffold ids from list_scaffolds()
    navigation_epoch: int | None = None
    navigation_client_id: str | None = None
    session_id: str | None = None
    project_id: str | None = None
    profile_id: str | None = None   # mint the session bound to this profile, not the active default


class ScaffoldStateArgs(BaseModel):
    session_id: str
    scaffold_key: str


class ScaffoldStateMetadata(BaseModel):
    source: str = "appspace_state_manager"
    runtime_attached: bool = False
    revision: int | None = None


class ScaffoldStateRecord(BaseModel):
    scaffold_key: str
    scaffold_type: str | None = None
    state: dict[str, Any] = Field(default_factory=dict)
    metadata: ScaffoldStateMetadata = Field(default_factory=ScaffoldStateMetadata)


class ScaffoldStateResult(BaseModel):
    schema: str = "lens.scaffold_state.v1"
    session_id: str
    appspace: str = "egregore"
    scaffold_key: str
    state: dict[str, Any] = Field(default_factory=dict)
    metadata: ScaffoldStateMetadata = Field(default_factory=ScaffoldStateMetadata)


class ScaffoldStatesResult(BaseModel):
    schema: str = "lens.scaffold_states.v1"
    session_id: str
    appspace: str = "egregore"
    scaffolds: list[ScaffoldStateRecord] = Field(default_factory=list)


class SessionToolInfo(BaseModel):
    name: str
    description: str = ""
    source: str = "core"


class SessionToolsResult(BaseModel):
    schema: str = "lens.session_tools.v1"
    session_id: str
    tools: list[SessionToolInfo] = Field(default_factory=list)


class InvokeScaffoldArgs(BaseModel):
    scaffold_type: str | None = None
    scaffold_key: str | None = None
    operation: str
    params: dict[str, Any] = {}
    session_id: str | None = None
    agent_id: str | None = None


class InvokeScaffoldResult(BaseModel):
    ok: bool
    schema: str = "lens.scaffold_control_result.v1"
    session_id: str | None = None
    scaffold_key: str | None = None
    result: Any = None
    operation: str | None = None
    agent_id: str | None = None
    state_invalidated: bool = True
    snapshot: dict[str, Any] | None = None


class MediaAttachment(BaseModel):
    path: str
    media_kind: str | None = None
    mime_type: str | None = None
    label: str | None = None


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


class SetStepSimulatorModeArgs(BaseModel):
    session_id: str | None = None
    enabled: bool = False


class ResolveStepSimulatorChoiceArgs(BaseModel):
    trigger_id: str
    choice: str


class InjectMessageArgs(BaseModel):
    """Mid-turn user injection. Routes through the YIELD hook + the
    Context injection queue — see
    internal/plans/tool-loop-yield-and-injection.md for the model.

    `priority`:
      - "now"   — drain at the next between-hops yield (mid-loop steer)
      - "later" — drain at end-of-turn (queued for the next turn)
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


class UsageBucket(BaseModel):
    """One subscription rate-limit window."""
    label: str
    utilization_pct: float | None = None
    resets_at: str | None = None


class UsageExtra(BaseModel):
    """Extra-usage credit balance on top of subscription buckets."""
    is_enabled: bool = False
    monthly_limit: float | None = None
    used_credits: float | None = None
    utilization_pct: float | None = None
    currency: str | None = None


class UsageArgs(BaseModel):
    provider_id: str | None = None


class UsageResult(BaseModel):
    """Subscription utilization snapshot for the active OAuth provider.
    ``available=False`` when the user isn't on a known OAuth path or
    the upstream call failed — the UI hides the pill in that case."""
    available: bool = False
    provider: str | None = None         # "anthropic-oauth" / "codex-oauth" / "gemini-oauth"
    plan: str | None = None             # "Pro", "Max", "Plus" — provider-specific
    buckets: list[UsageBucket] = []
    extra: UsageExtra | None = None
    fetched_at: str | None = None       # ISO timestamp
    error: str | None = None


class ScaffoldInfo(BaseModel):
    id: str         # "shell" | "internal_notes" | "file_manager"
    label: str      # display name for the dropdown
    description: str


class ScaffoldListResult(BaseModel):
    scaffolds: list[ScaffoldInfo]


class ProviderModel(BaseModel):
    id: str       # "openai:gpt-4o"
    label: str    # "GPT 4O"
    model: str    # "gpt-4o"


class ProviderGroup(BaseModel):
    provider: str         # "openai"
    available: bool       # API key present?
    models: list[ProviderModel]


class ProviderListResult(BaseModel):
    groups: list[ProviderGroup]


class SessionMeta(BaseModel):
    id: str
    title: str
    provider: str
    scaffolds: list[str]
    created_at: int
    updated_at: int
    current_cycle: int | None = None
    parent_id: str | None = None
    branch_id: str | None = None
    parent_branch_id: str | None = None
    branch_kind: str | None = None
    auxiliary_kind: str | None = None
    target_branch_id: str | None = None
    fork_ref: dict[str, Any] | None = None
    auxiliary_events: list[dict[str, Any]] = []
    project_id: str | None = None
    is_current: bool = False
    is_running: bool = False
    active_task_id: str | None = None
    hydration_state: str | None = None
    archived_at: int | None = None
    provider_request_count: int = 0
    provider_request_counts_by_turn: dict[str, int] = {}
    outbound_ai_request_count: int = 0
    outbound_ai_request_counts_by_turn: dict[str, int] = {}
    awaiting_assistant: bool = False
    terminal_chat_kind: str | None = None
    terminal_chat_role: str | None = None
    terminal_tool_status: str | None = None
    profile_id: str | None = None
    profile_name: str | None = None
    agent_id: str | None = None
    agent_name: str | None = None
    runtime_source: str | None = None
    chat_head: dict[str, Any] | None = None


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


class ProjectMeta(BaseModel):
    id: str
    name: str
    created_at: int
    updated_at: int
    session_count: int = 0
    description: str = ""
    status: str = "active"
    color: str | None = None
    icon: str | None = None


class ProjectListResult(BaseModel):
    projects: list[ProjectMeta]


class CreateProjectArgs(BaseModel):
    name: str


class ProjectTrustPolicy(BaseModel):
    default_resource_trust: str = "ask"
    allow_cross_resource_file_ops: bool = False
    allow_shell_in_trusted_repos: bool = False
    allow_network_connectors: bool = False
    require_review_for_external_write: bool = True


class Project(BaseModel):
    id: str
    name: str
    description: str = ""
    status: str = "active"
    color: str | None = None
    icon: str | None = None
    created_at: int
    updated_at: int
    purpose: str = ""
    instructions: str = ""
    default_profile_id: str | None = None
    default_scaffold_profile_id: str | None = None
    trust_policy: ProjectTrustPolicy = ProjectTrustPolicy()
    metadata: dict[str, Any] = {}


class ProjectResource(BaseModel):
    id: str
    project_id: str
    kind: str
    label: str
    uri: str
    path: str | None = None
    external_source: str | None = None
    external_id: str | None = None
    role: str = "supporting"
    trust_level: str = "ask"
    created_at: int
    updated_at: int
    metadata: dict[str, Any] = {}


class ProjectResourceRelation(BaseModel):
    id: str
    project_id: str
    from_resource_id: str
    to_resource_id: str
    relation: str
    created_at: int
    metadata: dict[str, Any] = {}


class ProjectRuntimeLink(BaseModel):
    id: str
    project_id: str
    kind: str
    target_id: str
    role: str = "related"
    created_at: int
    updated_at: int
    metadata: dict[str, Any] = {}


class ProjectWorkLink(BaseModel):
    id: str
    project_id: str
    source: str
    target_id: str
    role: str = "task"
    created_at: int
    updated_at: int
    metadata: dict[str, Any] = {}


class ProjectDetail(BaseModel):
    project: Project
    resources: list[ProjectResource] = []
    resource_relations: list[ProjectResourceRelation] = []
    runtime_links: list[ProjectRuntimeLink] = []
    work_links: list[ProjectWorkLink] = []
    sessions: list[SessionMeta] = []


class GetProjectArgs(BaseModel):
    project_id: str


class ProjectStatusDigestArgs(BaseModel):
    project_id: str


class ProjectStatusDigestResult(BaseModel):
    project_id: str
    project_name: str
    summary: str
    running_sessions: int = 0
    idle_sessions: int = 0
    open_actions: int = 0
    in_progress_actions: int = 0
    waiting_on_user: int = 0
    draft_plans: int = 0
    open_plan_comments: int = 0
    updated_at: int
    sessions: list[dict[str, Any]] = []
    actions: list[dict[str, Any]] = []
    docs: list[dict[str, Any]] = []


class ProjectConciergeSessionArgs(BaseModel):
    project_id: str


class ProjectDocSummary(BaseModel):
    project_id: str
    kind: str
    slug: str
    title: str
    status: str = "active"
    importance: str = "normal"
    category: str | None = None
    repo: str | None = None
    owner: str | None = None
    updated_at: int
    path: str
    wikilinks: list[str] = []
    metadata: dict[str, Any] = {}


class ProjectDoc(BaseModel):
    project_id: str
    kind: str
    slug: str
    title: str
    status: str = "active"
    importance: str = "normal"
    category: str | None = None
    repo: str | None = None
    owner: str | None = None
    updated_at: int
    path: str
    content: str
    body: str
    wikilinks: list[str] = []
    metadata: dict[str, Any] = {}


class ProjectDocsListArgs(BaseModel):
    project_id: str
    kind: str


class ProjectDocsListResult(BaseModel):
    project_id: str
    kind: str
    docs: list[ProjectDocSummary] = []


class ProjectDocReadArgs(BaseModel):
    project_id: str
    kind: str
    slug: str


class ProjectDocWriteArgs(BaseModel):
    project_id: str
    kind: str
    slug: str
    content: str
    author: str | None = None
    session_id: str | None = None
    profile_id: str | None = None


class ProjectDocPromoteArgs(BaseModel):
    project_id: str
    slug: str
    target_kind: str = "reports"


class ProjectDocIndexArgs(BaseModel):
    project_id: str


class ProjectDocIndexResult(BaseModel):
    project_id: str
    generated_at: int
    plans: list[ProjectDocSummary] = []
    by_category: dict[str, list[ProjectDocSummary]] = {}
    by_repo: dict[str, list[ProjectDocSummary]] = {}
    links: list[dict[str, str]] = []


class ProjectDashboardLayoutArgs(BaseModel):
    project_id: str


class ProjectDashboardLayoutWriteArgs(BaseModel):
    project_id: str
    content: dict[str, Any]


class ProjectDashboardLayoutResult(BaseModel):
    project_id: str
    path: str
    content: dict[str, Any] = {}
    updated_at: int | None = None


class ProjectWorkspaceArgs(BaseModel):
    project_id: str


class ProjectWorkspaceResult(BaseModel):
    project_id: str
    path: str


class ProjectGitChangesArgs(BaseModel):
    project_id: str | None = None
    resource_id: str | None = None
    repo_path: str
    file_path: str | None = None
    session_id: str | None = None


class ProjectGitChange(BaseModel):
    path: str
    absolute_path: str
    status: str
    additions: int = 0
    deletions: int = 0
    binary: bool = False


class ProjectGitChangesResult(BaseModel):
    repo_path: str
    branch: str = ""
    base_ref: str | None = "HEAD"
    changes: list[ProjectGitChange] = []
    selected_path: str | None = None
    diff: str | None = None
    diff_truncated: bool = False
    error: str | None = None
    updated_at: int


class ProjectPlanCommentAuthor(BaseModel):
    type: str = "user"
    id: str = "user"


class ProjectPlanCommentReply(BaseModel):
    id: str
    author: ProjectPlanCommentAuthor = ProjectPlanCommentAuthor()
    body: str
    round: int = 1
    created_at: int


class ProjectPlanComment(BaseModel):
    id: str
    quote: str = ""
    quote_offset: int | None = None
    anchor: str = ""
    body: str
    author: ProjectPlanCommentAuthor = ProjectPlanCommentAuthor()
    created_at: int
    updated_at: int
    round: int = 1
    resolved: bool = False
    resolved_round: int | None = None
    drifted: bool = False
    drifted_on_round: int | None = None
    replies: list[ProjectPlanCommentReply] = []


class ProjectPlanCommentsResult(BaseModel):
    project_id: str
    kind: str
    slug: str
    path: str
    round: int = 1
    comments: list[ProjectPlanComment] = []
    open_count: int = 0


class ProjectPlanCommentsGetArgs(BaseModel):
    project_id: str
    kind: str = "plans"
    slug: str


class ProjectPlanCommentAddArgs(BaseModel):
    project_id: str
    kind: str = "plans"
    slug: str
    quote: str = ""
    quote_offset: int | None = None
    anchor: str = ""
    body: str
    author: ProjectPlanCommentAuthor = ProjectPlanCommentAuthor()
    round: int | None = None
    session_id: str | None = None


class ProjectPlanCommentReplyArgs(BaseModel):
    project_id: str
    kind: str = "plans"
    slug: str
    comment_id: str
    body: str
    author: ProjectPlanCommentAuthor = ProjectPlanCommentAuthor()
    round: int | None = None
    session_id: str | None = None


class ProjectPlanCommentResolveArgs(BaseModel):
    project_id: str
    kind: str = "plans"
    slug: str
    comment_id: str
    resolved: bool = True
    round: int | None = None
    session_id: str | None = None


class ActionItemAssignee(BaseModel):
    type: str = "user"
    id: str = ""


class ActionItemOrigin(BaseModel):
    type: str = "user"
    id: str = ""


class ActionItem(BaseModel):
    id: str
    title: str
    description: str = ""
    status: str = "todo"
    owner: str = "unassigned"
    executionMode: str = "manual"
    priority: str = "medium"
    source: str = "lens"
    project: str = ""
    egregoreProjectId: str = ""
    assignee: ActionItemAssignee = ActionItemAssignee()
    acceptance_criteria: str = ""
    origin: ActionItemOrigin = ActionItemOrigin()
    parent_id: str | None = None
    labels: list[str] = []
    dueDate: str = ""
    scheduledStart: str = ""
    scheduledEnd: str = ""
    estimateMinutes: int | None = None
    repo: str = ""
    repoUrl: str = ""
    branch: str = ""
    linkedFile: str = ""
    linkedSessionIds: list[str] = []
    linkedPullRequest: str = ""
    linkedIssue: str = ""
    linearKey: str = ""
    linearUrl: str = ""
    externalId: str = ""
    runId: str = ""
    sessionId: str = ""
    lastAgentStatus: str = ""
    lastAgentError: str = ""
    lastAgentEventAt: int | None = None
    createdAt: int
    updatedAt: int
    completedAt: int | None = None
    metadata: dict[str, Any] = {}


class ActionItemsListResult(BaseModel):
    items: list[ActionItem] = []


class ActionItemCreateArgs(BaseModel):
    item: ActionItem


class ActionItemUpdateArgs(BaseModel):
    id: str
    patch: dict[str, Any] = {}


class ActionItemDeleteArgs(BaseModel):
    id: str


class UpdateProjectArgs(BaseModel):
    project_id: str
    name: str | None = None
    description: str | None = None
    status: str | None = None
    color: str | None = None
    icon: str | None = None
    purpose: str | None = None
    instructions: str | None = None
    default_profile_id: str | None = None
    default_scaffold_profile_id: str | None = None
    trust_policy: ProjectTrustPolicy | None = None
    metadata: dict[str, Any] | None = None


class AddProjectResourceArgs(BaseModel):
    project_id: str
    kind: str
    label: str
    uri: str
    path: str | None = None
    external_source: str | None = None
    external_id: str | None = None
    role: str = "supporting"
    trust_level: str = "ask"
    metadata: dict[str, Any] = {}


class UpdateProjectResourceArgs(BaseModel):
    resource_id: str
    kind: str | None = None
    label: str | None = None
    uri: str | None = None
    path: str | None = None
    external_source: str | None = None
    external_id: str | None = None
    role: str | None = None
    trust_level: str | None = None
    metadata: dict[str, Any] | None = None


class RemoveProjectResourceArgs(BaseModel):
    resource_id: str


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


class ReadWorkspaceFileArgs(BaseModel):
    path: str
    cwd: str | None = None
    max_bytes: int | None = None


class WorkspaceFileReadResult(BaseModel):
    path: str
    contents: str
    lines: int
    tokens: int
    size_bytes: int
    truncated: bool = False
    binary: bool = False


class ReadWorkspaceTreeArgs(BaseModel):
    path: str
    cwd: str | None = None
    max_depth: int | None = None
    max_items: int | None = None


class WorkspaceTreeNode(BaseModel):
    name: str
    path: str
    is_dir: bool
    node_type: str | None = None
    size: int | None = None
    children: list["WorkspaceTreeNode"] | None = None
    truncated: bool = False
    overflow: bool = False
    overflow_count: int | None = None
    synthetic: bool = False
    hidden_child_count: int | None = None
    hidden_child_names: list[str] | None = None
    skipped_child_count: int | None = None
    skipped_child_names: list[str] | None = None
    skipped_child_reason: str | None = None
    error: str | None = None
    vcs_status: str | None = None


class WorkspaceTreeResult(BaseModel):
    path: str
    root: WorkspaceTreeNode
    updated_at: int


class OpenExternalEditorArgs(BaseModel):
    path: str
    cwd: str | None = None
    command: str | None = None


class OpenExternalEditorResult(BaseModel):
    ok: bool
    target: str
    command: list[str]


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
    mode: str = "activity_surface"
    anchor_row_id: str | None = None
    anchor_seq: int | None = None
    direction: str = "before"
    limit: int = 80


# --- Display shape broker ---------------------------------------------------
# SQLite is a thin broker for display shape, paging, and layout memory. PACT
# stays the source of truth for content; these schemas never carry message
# text, tool payloads, reasoning, or scaffold content.

class IndexDisplayShapeArgs(BaseModel):
    session_id: str | None = None
    pact_head_id: str | None = None
    force: bool = False


class DisplayShapeRevisionResult(BaseModel):
    session_id: str
    shape_revision: str
    pact_head_id: str
    pact_revision: str | None = None
    row_count: int = 0
    indexed_at_ms: int = 0
    reused: bool = False


class DisplayShapeRow(BaseModel):
    row_id: str
    row_kind: str
    pact_node_id: str | None = None
    parent_row_id: str | None = None
    order_key: str
    depth: int = 0
    collapsed: int = 0
    hidden_by_row_id: str | None = None


class DisplayWindowAnchor(BaseModel):
    row_id: str | None = None
    order_key: str | None = None
    offset: int | None = None


class GetDisplayWindowArgs(BaseModel):
    session_id: str | None = None
    anchor: DisplayWindowAnchor | None = None
    direction: str = "around"
    visible_limit: int = 60
    overscan_before: int = 40
    overscan_after: int = 40
    layout_context_key: str = "default"


class LayoutMeasurement(BaseModel):
    row_id: str
    row_kind: str
    measured_width: int
    measured_height: int
    measured_at_ms: int = 0


class DisplayWindowResult(BaseModel):
    session_id: str
    shape_revision: str
    pact_head_id: str
    rows: list[DisplayShapeRow] = []
    visible_start_order_key: str = ""
    visible_end_order_key: str = ""
    padded_start_order_key: str = ""
    padded_end_order_key: str = ""
    pact_viewport_selector: str = ""
    layout_measurements: dict[str, LayoutMeasurement] = {}
    total_rows: int = 0
    has_before: bool = False
    has_after: bool = False


class HydratePactViewportArgs(BaseModel):
    session_id: str | None = None
    selector: str
    shape_revision: str | None = None


class HydratePactViewportResult(BaseModel):
    selector: str
    pact_head_id: str
    contents_by_node_id: dict[str, Any] = {}


class RecordLayoutMeasurementInput(BaseModel):
    row_id: str
    row_kind: str
    measured_width: int
    measured_height: int


class RecordLayoutMeasurementsArgs(BaseModel):
    session_id: str | None = None
    layout_context_key: str
    measurements: list[RecordLayoutMeasurementInput] = []


class RecordLayoutResult(BaseModel):
    session_id: str
    layout_context_key: str
    recorded: int = 0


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


# --- Profile shapes ---------------------------------------------------------
#
# A profile is a reusable bundle of agent boot config: name, provider,
# system instructions, scaffold ids + per-scaffold configs, and any
# agent params. Apply = parameterized new_session — fresh agent built
# from the bundle, conversation starts clean. Profiles persist in
# $XDG_DATA_HOME/egregore-lens/profiles/{id}.json.

class ProfileMeta(BaseModel):
    id: str
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    scaffolds: list[str]
    created_at: int
    updated_at: int


class ProfileListResult(BaseModel):
    profiles: list[ProfileMeta]


class AgentDirective(BaseModel):
    id: str
    label: str
    text: str = ""
    enabled: bool = True


class AgentDefinition(BaseModel):
    id: str
    name: str
    short_code: str = ""
    description: str = ""
    profile_id: str
    status: str = "enabled"
    instructions: str = ""
    directives: list[AgentDirective] = []
    tool_overrides: dict[str, Any] = {}
    auxiliary_overrides: dict[str, Any] = {}
    io: dict[str, Any] = {}
    created_at: int
    updated_at: int


class AgentMeta(BaseModel):
    id: str
    name: str
    short_code: str = ""
    description: str = ""
    profile_id: str
    status: str = "enabled"
    created_at: int
    updated_at: int
    source: str = "saved"
    session_id: str | None = None
    session_title: str | None = None
    provider: str | None = None
    is_running: bool = False
    active_task_id: str | None = None
    hydration_state: str | None = None
    runtime_source: str | None = None


class AgentListResult(BaseModel):
    agents: list[AgentMeta]


class SaveAgentArgs(BaseModel):
    id: str | None = None
    name: str
    short_code: str = ""
    description: str = ""
    profile_id: str
    status: str = "enabled"
    instructions: str = ""
    directives: list[AgentDirective] = []
    tool_overrides: dict[str, Any] = {}
    auxiliary_overrides: dict[str, Any] = {}
    io: dict[str, Any] = {}


class GetAgentArgs(BaseModel):
    agent_id: str


class DeleteAgentArgs(BaseModel):
    agent_id: str


class ResolveAgentArgs(BaseModel):
    agent_id: str | None = None
    draft: dict[str, Any] | None = None


class AgentResolvedRuntime(BaseModel):
    agent: dict[str, Any]
    profile: dict[str, Any]
    tools: list[dict[str, Any]] = []
    auxiliaries: list[dict[str, Any]] = []
    directives: list[dict[str, Any]] = []
    composed_instructions: str = ""
    composed_profile: dict[str, Any]


class ProfileBundle(BaseModel):
    """Full profile contents — what gets serialized to disk and applied.

    On disk: each profile is a directory `profiles/<id>/` containing
    `profile.json` (everything except `instructions`) and `instructions.md`
    (the long-form markdown system prompt). The two-file split mirrors how
    the data is shaped — small structured config vs. prose. Wire-shape over
    IPC keeps both halves combined in one ProfileBundle for simplicity.
    """
    id: str
    source_profile_id: str | None = None
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    # Default send mode for sessions booted from this profile. UI-facing
    # values are "call" | "stream"; Egregore aliases "acall" / "astream"
    # are accepted and normalized before dispatch.
    call_mode: str = "call"
    # Agent-level mutable settings — keyed by LensAgent.SETTINGS_FIELDS
    # name (max_tool_hops, tool_retention, etc). Empty dict = use the
    # LensAgent built-in defaults. Persisted into the profile so the
    # full agent config travels with it.
    agent_settings: dict[str, Any] = {}
    # True for the auto-bootstrapped default profile. Frontend treats it
    # as undeletable / unrenameable so the system always has a profile.
    builtin: bool = False
    created_at: int
    updated_at: int


class ActiveProfileResult(BaseModel):
    profile_id: str
    bundle: ProfileBundle
    source_profile_id: str | None = None
    matched_profile_id: str | None = None
    is_saved_match: bool = False


class SaveProfileArgs(BaseModel):
    """Persist the running agent's current config as a named profile.
    Reuses an existing profile_id (overwrite) or mints a new one."""
    name: str
    profile_id: str | None = None


class SaveProfileBundleArgs(BaseModel):
    """Persist a profile from a complete bundle — used by the editor
    modal to save without touching the running agent. id may be omitted
    on create (mints one) or supplied to overwrite an existing profile.
    """
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    call_mode: str = "call"
    agent_settings: dict[str, Any] = {}
    profile_id: str | None = None
    session_id: str | None = None


class GetProfileArgs(BaseModel):
    profile_id: str


class ApplyProfileArgs(BaseModel):
    profile_id: str
    session_id: str | None = None


def _body_has_field(body: BaseModel, field_name: str) -> bool:
    fields = getattr(body, "model_fields_set", None)
    if fields is None:
        fields = getattr(body, "__fields_set__", set())
    return field_name in fields


class RenameProfileArgs(BaseModel):
    profile_id: str
    name: str


class DeleteProfileArgs(BaseModel):
    profile_id: str


class OverseerProfileMeta(BaseModel):
    id: str
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    concurrency: str = "concurrent"
    first_wake: int = 2
    cadence: int = 5
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int = 2
    overseer_cadence: int = 5
    overseer_token_threshold: int | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    builtin: bool = False
    created_at: int
    updated_at: int


class OverseerProfileListResult(BaseModel):
    profiles: list[OverseerProfileMeta]


class OverseerProfileBundle(BaseModel):
    id: str
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    concurrency: str = "concurrent"
    first_wake: int = 2
    cadence: int = 5
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int = 2
    overseer_cadence: int = 5
    overseer_token_threshold: int | None = None
    system_message: str | None = None
    wake_ingress_template: str | None = None
    first_wake_ingress_template: str | None = None
    recurring_wake_ingress_template: str | None = None
    introspection_request_template: str | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    builtin: bool = False
    created_at: int
    updated_at: int


class SaveOverseerProfileBundleArgs(BaseModel):
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    concurrency: str = "concurrent"
    first_wake: int | None = None
    cadence: int | None = None
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int | None = None
    overseer_cadence: int | None = None
    overseer_token_threshold: int | None = None
    system_message: str | None = None
    wake_ingress_template: str | None = None
    first_wake_ingress_template: str | None = None
    recurring_wake_ingress_template: str | None = None
    introspection_request_template: str | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    profile_id: str | None = None
    target_profile_id: str | None = None


class GetOverseerProfileArgs(BaseModel):
    profile_id: str


class ApplyOverseerProfileArgs(BaseModel):
    profile_id: str
    target_profile_id: str | None = None


class OverseerTemplateVariable(BaseModel):
    key: str
    description: str = ""
    value: Any = None
    source: str = "agent.state"
    readonly: bool = True


class OverseerTemplateVariablesResult(BaseModel):
    variables: list[OverseerTemplateVariable]


# --- Scaffold settings shapes ----------------------------------------------
#
# Settings panel = per-scaffold params introspected from each scaffold's
# __init__. Each field gets a type kind so the UI can render the right
# input (number / checkbox / text / select / json textarea).

class ScaffoldField(BaseModel):
    name: str
    kind: str       # "int" | "float" | "bool" | "str" | "select" | "json"
    default: Any = None
    description: str = ""
    optional: bool = False
    # Populated only when kind == "select" (Literal types).
    choices: list[str] | None = None


class ScaffoldSchema(BaseModel):
    scaffold_id: str            # "shell" | "file_manager" | …
    label: str                  # display name
    description: str
    fields: list[ScaffoldField]
    # @operation method names exposed by this scaffold. Lets the UI
    # render disabled_operations as a checkbox picker instead of a JSON
    # textarea (typing operation names is error-prone).
    operations: list[str] = []
    # Field names hoisted out of `fields` and into the global "Agent"
    # section in the UI. Hidden from per-scaffold rendering, but still
    # applied per-scaffold on save.
    agent_section_fields: list[str] = []


class ScaffoldSchemasResult(BaseModel):
    scaffolds: list[ScaffoldSchema]


class ScaffoldConfigsResult(BaseModel):
    # Map scaffold_id → user-set kwargs dict. Empty dict for scaffolds
    # never explicitly configured (they boot with defaults).
    configs: dict[str, dict[str, Any]]


class UpdateScaffoldConfigsArgs(BaseModel):
    # Replace the entire per-scaffold config map atomically. Apply
    # rebuilds the agent and reloads the current session's history so
    # conversation continuity is preserved.
    configs: dict[str, dict[str, Any]]


class ScaffoldProfileMeta(BaseModel):
    id: str
    name: str
    scaffolds: list[str]
    instruction_profile_name: str | None = None
    created_at: int
    updated_at: int
    builtin: bool = False


class ScaffoldProfileListResult(BaseModel):
    profiles: list[ScaffoldProfileMeta]


class ProfileManagerSnapshotResult(BaseModel):
    active: ActiveProfileResult
    profiles: list[ProfileMeta]
    scaffold_profiles: list[ScaffoldProfileMeta]
    overseer_profiles: list[OverseerProfileMeta]
    provider_groups: list[ProviderGroup]
    agents: list[AgentMeta] = []
    scaffolds: list[ScaffoldInfo] = []
    scaffold_schemas: list[ScaffoldSchema] = []


class ScaffoldProfileBundle(BaseModel):
    id: str
    name: str
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    instruction_profile_name: str | None = None
    instructions: str = ""
    builtin: bool = False
    created_at: int
    updated_at: int


class ActiveScaffoldProfileResult(BaseModel):
    profile_id: str
    bundle: ScaffoldProfileBundle


class SaveScaffoldProfileBundleArgs(BaseModel):
    name: str
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    instruction_profile_name: str | None = None
    instructions: str = ""
    profile_id: str | None = None


class GetScaffoldProfileArgs(BaseModel):
    profile_id: str


class ApplyScaffoldProfileArgs(BaseModel):
    profile_id: str


class InstructionsResult(BaseModel):
    content: str
    path: str           # absolute path to the .md file backing this


class UpdateInstructionsArgs(BaseModel):
    content: str

# --- Agent-level settings --------------------------------------------------

class AgentSettingsResult(BaseModel):
    # Flat dict of field → value. Includes immutable read-only fields
    # (provider, scaffolds) so the UI can display them; only the
    # mutable subset is honored by update_agent_settings.
    settings: dict[str, Any]
    mutable_fields: list[str]


class UpdateAgentSettingsArgs(BaseModel):
    updates: dict[str, Any]
