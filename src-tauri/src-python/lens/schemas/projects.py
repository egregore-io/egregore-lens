"""Projects wire shapes — projects, resources, docs/wiki, plan comments,
action items, git changes, and the dashboard layout surface."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict

from lens.schemas.common import SessionMeta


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
    """A project's link to a runtime target owned by some provider.

    Identity of a scoped link is ``(project_id, kind, source, target_id)``.
    ``source`` is a locator for where the target lives (for example a
    gateway URL), not a credential and not proof of authorization.
    ``source`` is ``None`` on legacy rows written before it existed
    ("unresolved"). ``provider_id``/``integration_id`` are host-stamped
    ownership; ``None`` means the row is unstamped (trusted Projects path or
    legacy).
    """

    id: str
    project_id: str
    kind: str
    source: str | None = None
    target_id: str
    role: str = "related"
    created_at: int
    updated_at: int
    metadata: dict[str, Any] = {}
    provider_id: str | None = None
    integration_id: str | None = None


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
    # Optional track of ``egregoreProjectId``; ``None`` = no track. Items
    # stored before tracks existed carry no key and read back as ``None``.
    trackId: str | None = None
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
    """``delete_threads`` must be true to delete an item that has threads.

    Without it, deleting an item with threads is refused and nothing is
    deleted; with it, the item's threads, entries and receipts are deleted
    with the item in one transaction.
    """

    id: str
    delete_threads: bool = False


class ActionTrack(BaseModel):
    """A track (epic/category) inside one project. Non-rebuildable product data.

    ``position`` orders tracks within their project. ``state`` is ``active``
    or ``archived``; archiving is the normal way to retire a track.
    """

    id: str
    project_id: str
    name: str
    summary: str = ""
    position: int
    state: str = "active"
    created_at: int
    updated_at: int


class ActionTracksListArgs(BaseModel):
    """``project_id`` lists one project's tracks; ``None`` lists every track."""

    project_id: str | None = None


class ActionTracksListResult(BaseModel):
    tracks: list[ActionTrack] = []


class ActionTrackCreateArgs(BaseModel):
    project_id: str
    name: str
    summary: str = ""


class ActionTrackUpdateArgs(BaseModel):
    """Fields left as ``None`` are not changed."""

    id: str
    name: str | None = None
    summary: str | None = None
    state: str | None = None


class ActionTracksReorderArgs(BaseModel):
    """``track_ids`` must list every track of the project exactly once."""

    project_id: str
    track_ids: list[str]


class ActionTrackDeleteArgs(BaseModel):
    id: str


class ActionTrackDeleteResult(BaseModel):
    id: str
    project_id: str
    cleared_task_count: int = 0


class ActionItemThreadAuthor(BaseModel):
    """Who wrote an entry. ``type`` is ``user`` or ``agent``."""

    type: str
    id: str
    label: str


class ActionItemThreadRelayRef(BaseModel):
    """Provider message that carried a relayed entry (``source == "relay"``)."""

    provider_id: str
    message_id: str


class ActionItemThreadEntryReceipt(BaseModel):
    """Evidence about delivering one entry; a separate, append-only record.

    ``state``: ``not_sent``, ``accepted_by_bus`` (the bus returned
    ``message_id``), ``failed`` or ``unknown``. ``target`` is the opaque
    destination captured when the attempt was made.
    """

    id: str
    entry_id: str
    state: str
    target: dict[str, Any] = {}
    provider_id: str | None = None
    message_id: str | None = None
    detail: str = ""
    recorded_at: int


class ActionItemThreadEntry(BaseModel):
    """An append-only entry. Body and authorship never change after append.

    ``source`` is the provenance of the authorship: ``local_user`` (typed in
    this Lens, always ``author.type == "user"``) or ``relay`` (arrived through
    a provider; carries ``relay``). ``delivery`` is the latest receipt, if
    any; receipts are separate records, never a rewrite of the entry.
    ``number`` is the entry's ordinal in its thread (1, 2, ...); it orders
    and pages entries and is never reused.
    """

    id: str
    thread_id: str
    kind: str
    author: ActionItemThreadAuthor
    source: str
    relay: ActionItemThreadRelayRef | None = None
    body: str
    created_at: int
    number: int
    delivery: ActionItemThreadEntryReceipt | None = None


class ActionItemThread(BaseModel):
    """A comment thread on one task. ``number`` is its ordinal in the task."""

    id: str
    task_id: str
    number: int
    title: str | None = None
    state: str = "open"
    created_at: int
    closed_at: int | None = None
    entry_count: int = 0


class ActionItemThreadPage(BaseModel):
    """A thread with its latest entries, oldest first.

    ``entries_before`` is the entry number to pass as ``before`` to
    ``projects.action_item_thread_entries_list`` for older entries, or
    ``None`` when there are none.
    """

    thread: ActionItemThread
    entries: list[ActionItemThreadEntry] = []
    entries_before: int | None = None


class ActionItemThreadsListArgs(BaseModel):
    """Threads of one task, newest first, each with its latest entries.

    ``threads_before`` (a thread number, exclusive) pages older threads.
    """

    task_id: str
    entry_limit: int = 20
    thread_limit: int = 20
    threads_before: int | None = None


class ActionItemThreadsListResult(BaseModel):
    task_id: str
    threads: list[ActionItemThreadPage] = []
    threads_before: int | None = None


class ActionItemThreadEntriesListArgs(BaseModel):
    """Entries numbered below ``before``; the latest entries when omitted."""

    thread_id: str
    before: int | None = None
    limit: int = 50


class ActionItemThreadEntriesListResult(BaseModel):
    thread_id: str
    entries: list[ActionItemThreadEntry] = []
    before: int | None = None


class ActionItemThreadOpenArgs(BaseModel):
    task_id: str
    title: str | None = None


class ActionItemThreadLocalAuthor(BaseModel):
    """The local user writing an entry. No ``type``: local entries are user-authored."""

    model_config = ConfigDict(extra="forbid")

    id: str = "user"
    label: str = "User"


class ActionItemThreadAppendArgs(BaseModel):
    """Append a locally typed entry: ``kind`` is ``note``, ``ask`` or ``system``.

    Extra fields (an author ``type``, a ``source``, relay ids) are refused:
    this verb cannot record agent authorship or a relayed entry.
    """

    model_config = ConfigDict(extra="forbid")

    thread_id: str
    kind: str
    body: str
    author: ActionItemThreadLocalAuthor = ActionItemThreadLocalAuthor()


class ActionItemThreadStateArgs(BaseModel):
    thread_id: str


class ActionItemThreadReceiptArgs(BaseModel):
    """Record delivery evidence for an entry (relay-side; not a wire verb yet)."""

    entry_id: str
    state: str
    target: dict[str, Any] = {}
    provider_id: str | None = None
    message_id: str | None = None
    detail: str = ""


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


class AddProjectRuntimeLinkArgs(BaseModel):
    """Add a runtime link through the trusted Projects path (no owner stamp).

    ``source`` locates the target (for example a gateway URL) and is stored
    verbatim. It must never carry tokens, cookies or other credentials.
    ``role``/``metadata`` left as ``None`` mean "not supplied": a new link
    gets ``"related"``/``{}``, an existing link keeps its values.
    """

    project_id: str
    kind: str
    source: str
    target_id: str
    role: str | None = None
    metadata: dict[str, Any] | None = None


class RemoveProjectRuntimeLinkArgs(BaseModel):
    project_id: str
    link_id: str


class ProjectRuntimeLinkOwner(BaseModel):
    provider_id: str
    integration_id: str


class AddScopedProjectRuntimeLinkArgs(AddProjectRuntimeLinkArgs):
    """Add a runtime link on behalf of one provider integration."""

    owner: ProjectRuntimeLinkOwner


class RemoveScopedProjectRuntimeLinkArgs(RemoveProjectRuntimeLinkArgs):
    """Remove a runtime link only if this provider integration owns it."""

    owner: ProjectRuntimeLinkOwner


class ProjectRuntimeLinkReceipt(BaseModel):
    """Bounded result of a scoped write; never the whole project detail."""

    id: str
    kind: str
    source: str
    targetId: str
    role: str
    createdAt: int
    updatedAt: int
