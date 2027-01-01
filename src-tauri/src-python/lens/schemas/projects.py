"""Projects wire shapes — projects, resources, docs/wiki, plan comments,
action items, git changes, and the dashboard layout surface."""

from __future__ import annotations

from typing import Annotated, Any, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, model_validator

from lens.schemas.comments import CommentEntry, CommentThread, CommentRecipientIdentity
from lens.schemas.common import SessionMeta
from lens.schemas.workspace import LensTransport


class ProjectMeta(BaseModel):
    id: str
    name: str
    created_at: int
    updated_at: int
    session_count: int = 0
    description: str = ""
    status: str = "active"
    status_revision: int = 0
    color: str | None = None
    icon: str | None = None
    appearance: dict[str, Any] | None = None


class ProjectListResult(BaseModel):
    projects: list[ProjectMeta]


class ProjectsCliContext(BaseModel):
    """Host-derived profile identity for the local CLI's target check."""

    profile_binding: str


class ProjectSetupSuggestions(BaseModel):
    harnesses: list[str]
    folders: list[str]


class CreateProjectArgs(BaseModel):
    name: str
    purpose: str = ""
    color: str | None = None
    icon: str | None = None
    cover: str | None = None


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
    status_revision: int = 0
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
    contributors: list[str] = []
    last_author: str | None = None
    added: int | None = None
    removed: int | None = None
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
    # The header as written (every key, in order; lists as lists), and the
    # keys Lens reads beyond the five above.
    date: str | None = None
    depends_on: list[str] = []
    related: list[str] = []
    header: dict[str, Any] = {}
    # Markdown task boxes in the body: a progress that cannot go stale.
    checklist_done: int = 0
    checklist_total: int = 0
    lead: str | None = None
    word_count: int | None = None
    # Iteration 6: the section the page belongs to (its ``section:``
    # header, else plans/reports by folder; None for an unsectioned doc), the
    # SHA-256 of the file's bytes as read (the base for a guarded write), and
    # the decision aliases (``D-<n>``) the page cites, in order.
    section: str | None = None
    sha256: str = ""
    decision_refs: list[str] = []
    # Who owns the page, by the file owner rule (``comments.file_owner_get``):
    # the file owner set in Lens, else (never set) the header ``author``, else
    # the folder's ``.mockup-owner``. ``page_owner_source`` is ``record`` |
    # ``page_author`` | ``mockup_owner`` | ``none`` (a cleared owner reads
    # ``none``); None when the page's owner was not resolved.
    page_owner: str | None = None
    page_owner_source: str | None = None
    redirected_from: str | None = None
    renamed_from_path: str | None = None


class ProjectDoc(BaseModel):
    # Coding Mode edits ``content`` and saves it back over the file: it crosses
    # the Electron bridge whole or not at all (see LensTransport).
    lens_transport: ClassVar[LensTransport] = "whole_or_refused"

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
    date: str | None = None
    depends_on: list[str] = []
    related: list[str] = []
    header: dict[str, Any] = {}
    checklist_done: int = 0
    checklist_total: int = 0
    lead: str | None = None
    word_count: int | None = None
    section: str | None = None
    sha256: str = ""
    decision_refs: list[str] = []
    page_owner: str | None = None
    page_owner_source: str | None = None
    redirected_from: str | None = None
    renamed_from_path: str | None = None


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
    slug: str = ""
    content: str
    author: str | None = None
    session_id: str | None = None
    profile_id: str | None = None
    # C-048: the ``sha256`` of the page as the editor read it. When given, the
    # write is refused (``page_changed``) if the file on disk no longer has
    # these bytes, or (``page_missing``) if it is gone.
    expected_sha256: str | None = None
    create_only: StrictBool = False


class ProjectDocRenameArgs(BaseModel):
    project_id: str
    kind: str
    slug: str
    new_slug: str = ""
    new_title: str | None = None
    author: str | None = None
    expected_sha256: str | None = None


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
    # C-075: decision alias -> the pages that cite it (collected at index time).
    decision_backlinks: dict[str, list["ProjectDecisionBacklink"]] = {}


# --- Iteration 6: Nerve Center pages ---------------------------------
#
# Refusals cross the bridge as ``RuntimeError`` text that starts with
# ``[lens:<code>]`` (see ``lens.domains.projects.page_templates``); the
# TS runtime turns that into a typed ``ProjectPageRefusedError``.
ProjectPageRefusalCode = Literal[
    "page_changed",
    "page_missing",
    "unknown_section",
    "unknown_template",
    "empty_title",
    "empty_query",
    "invalid_section",
    "section_exists",
    "destination_refused",
    "not_a_page",
    "bad_field",
]


class ProjectDecisionBacklink(BaseModel):
    kind: str
    slug: str
    title: str
    path: str
    section: str | None = None


ProjectDocIndexResult.model_rebuild()


class ProjectDecisionBacklinksArgs(BaseModel):
    project_id: str


class ProjectDecisionBacklinksResult(BaseModel):
    project_id: str
    backlinks: dict[str, list[ProjectDecisionBacklink]] = {}


class ProjectDocsSearchArgs(BaseModel):
    project_id: str
    query: str
    limit: int = 20
    mode: Literal["pages", "passages"] = "pages"
    ranking: Literal["bm25", "hybrid"] = "bm25"

    @model_validator(mode="before")
    @classmethod
    def _fixed_passage_scope(cls, values: Any) -> Any:
        if isinstance(values, dict) and values.get("mode") == "passages" and values.keys() - cls.model_fields.keys():
            raise ValueError("Passage search accepts only project_id, query, limit, mode and ranking.")
        return values


class ProjectDocsSearchHit(BaseModel):
    sha256: str | None = None
    project_id: str
    kind: str
    slug: str
    title: str
    path: str
    section: str | None = None
    # "title" when the title matched, else "body".
    match: Literal["title", "body"]
    # One line around the first match (at most 160 characters).
    snippet: str
    # 1-based line of the first body match; None for a title match.
    line: int | None = None
    updated_at: int


class PassageRange(BaseModel):
    start_line: int
    end_line: int
    start_byte: int
    end_byte: int


class ProjectDocsPassageHit(ProjectDocsSearchHit):
    sha256: str
    line: int
    source_id: Literal["project-home"] = "project-home"
    access_scope_id: Literal["local-operator"] = "local-operator"
    audience: Literal["internal"] = "internal"
    document_id: str
    revision_id: str
    block_id: str
    block_kind: str
    heading_path: list[str]
    range: PassageRange
    parent_range: PassageRange


class ProjectDocsSearchResult(BaseModel):
    project_id: str
    query: str
    results: list[ProjectDocsPassageHit | ProjectDocsSearchHit] = []
    # True when a cap (results, files or bytes) stopped the scan early.
    truncated: bool = False


class ProjectPassageSearchResult(ProjectDocsSearchResult):
    ranking: Literal["bm25", "hybrid", "bm25_fallback"]


class ProjectPageInventoryArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str


class ProjectStatisticsArgs(ProjectPageInventoryArgs):
    days: Literal[7, 14]
    timezone: str = Field(min_length=1, max_length=128)


class StatisticsTicket(BaseModel):
    ref: str
    opened_ms: int | None
    closed_ms: int | None
    assignee: str
    cycle_minutes: float | None


class StatisticsReview(BaseModel):
    ref: str
    at_ms: int
    verdict: Literal["passed", "held"]


class StatisticsBuild(BaseModel):
    ref: str
    run_id: str
    at_ms: int
    status: Literal["passed", "failed", "interrupted", "unknown"]


class ProjectStatisticsResult(ProjectStatisticsArgs):
    start_ms: int
    end_ms: int
    total: int
    missing: int
    partial: bool
    tickets: list[StatisticsTicket]
    reviews: list[StatisticsReview]
    builds: list[StatisticsBuild]


class ProjectPageInventoryResult(BaseModel):
    state: Literal["not_enrolled", "enrolled", "enrollment_interrupted", "refused"]
    reason: str | None
    digest: str
    tracked_count: int
    excluded_count: int


class ProjectPageEnrollArgs(ProjectPageInventoryArgs):
    digest: StrictStr
    confirmed: StrictBool


class ProjectPageEnrollResult(BaseModel):
    status: Literal["enrolled", "refused"]
    reason: str | None
    baseline_commit: str | None
    deferred: list[str]


class ProjectPageCaptureOutcome(BaseModel):
    state: Literal[
        "recorded", "pending", "failed", "partial", "unknown", "held",
        "not_queued", "not_enrolled", "not_tracked",
    ]
    commit: str | None = None
    reason: str | None = None


class ProjectPageCapturePendingResult(BaseModel):
    outcomes: list[ProjectPageCaptureOutcome] = []


class ProjectPageFinishPartialArgs(ProjectPageInventoryArgs):
    action_id: StrictStr
    confirmed: StrictBool


class ProjectPageStateResult(BaseModel):
    repository: Literal["absent", "lens", "foreign", "invalid", "unknown"]
    history_branch: str | None = None
    head_branch: str | None = None
    detached: bool | None = None
    head_commit: str | None = None
    history_tip: str | None = None
    operation: str | None = None
    index_locked: bool | None = None
    publisher_active: bool | None = None
    staged_paths: list[str] | None = None
    differs_from_history: list[str] | None = None
    modified_pages: list[str] | None = None
    unreadable_pages: list[str] | None = None
    interrupted: list[str] | None = None
    hooks: list[str] | None = None
    signing_configured: bool | None = None
    identity_configured: bool | None = None


class ProjectGitStatusResult(BaseModel):
    enabled: bool
    working: bool
    code: Literal[
        "ok",
        "disabled",
        "git_unavailable",
        "index_locked",
        "git_operation",
        "detached_head",
        "unmerged_index",
        "bare_repo",
        "missing_repo",
        "error",
    ]
    has_commits: bool = False
    reason: str | None = None
    action: str | None = None
    recovered_lock: str | None = None


class ProjectPageHistoryArgs(ProjectPageInventoryArgs):
    kind: Literal["plans", "docs", "reports", "templates"]
    slug: str
    before: str | None = None
    limit: StrictInt = Field(default=25, ge=1, le=100)


class ProjectPageDiffArgs(ProjectPageInventoryArgs):
    kind: Literal["plans", "docs", "reports", "templates"]
    slug: str
    commit: str


class ProjectPageHistoryEntry(BaseModel):
    commit: str
    parent: str | None
    recorded_at: int
    claimed_at: int
    saved_at: int | None
    source: Literal["save", "observed", "baseline", "outside_commit"]
    writer_kind: Literal["local_user", "unknown", "claimed"]
    writer_label: str
    summary: str
    recorded_by_lens: bool


class ProjectPagePendingEntry(BaseModel):
    action_id: str
    seq: int
    path: str
    saved_at: int
    source: Literal["save", "observed"]
    state: Literal["pending", "failed", "partial", "unknown", "held"]
    reason: str


class ProjectPageHistoryResult(BaseModel):
    state: Literal["ok", "not_enrolled", "unavailable"]
    reason: str | None = None
    entries: list[ProjectPageHistoryEntry] = []
    pending: list[ProjectPagePendingEntry] = []
    has_more: bool = False
    next_before: str | None = None


class ProjectPageDiffResult(BaseModel):
    lens_transport: ClassVar[LensTransport] = "whole_or_refused"
    commit: str
    parent: str | None
    path: str
    text: str
    added: int
    removed: int
    truncated: bool
    content: str | None


class ProjectSection(BaseModel):
    id: str
    label: str
    # The folder new pages of this section are written to (plans/docs/reports).
    kind: str
    # The template "New" uses by default, or None for a blank page.
    template: str | None = None
    icon: str | None = None
    hidden: bool = False
    # "seeded" for the initial sections, "project" for added ones.
    source: Literal["seeded", "project"] = "seeded"
    # Who made the section: "Lens" for the seeded ones.
    created_by: str = "Lens"
    created_at: int = 0
    # Pages whose section is this one (filled on read).
    page_count: int = 0


class ProjectSectionsArgs(BaseModel):
    project_id: str


class ProjectSectionsResult(BaseModel):
    project_id: str
    path: str
    sections: list[ProjectSection] = []


class ProjectSectionAddArgs(BaseModel):
    project_id: str
    label: str
    template: str | None = None
    icon: str | None = None
    created_by: str | None = None


class ProjectSectionUpdateArgs(BaseModel):
    project_id: str
    section_id: str
    label: str | None = None
    hidden: bool | None = None
    template: str | None = None
    # True to set ``template`` to None (a blank page) rather than leave it.
    clear_template: bool = False
    icon: str | None = None


class ProjectPageTemplateReviewArgs(ProjectPageInventoryArgs):
    template: StrictStr
    sha256: StrictStr
    confirmed: StrictBool


_CoverageAudience = Literal["user", "developer", "internal"]
_CoverageState = Literal["covered", "outstanding", "exempt", "unassessed"]
_CoverageKind = Literal["docs", "plans", "reports"]
_CoverageSlug = Annotated[StrictStr, Field(pattern=r"^[a-z0-9]+(-[a-z0-9]+)*$", max_length=120)]
_CoverageLabel = Annotated[StrictStr, Field(pattern=r"^\S([^\r\n\x00]*\S)?$", max_length=120)]
_CoverageHash = Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{64}$")]
_CoverageCommit = Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{40}([0-9a-f]{24})?$")]


class ProjectPageCoverageArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: StrictStr = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$")
    release: _CoverageLabel | None = None
    feature: _CoverageLabel | None = None
    audience: _CoverageAudience | None = None
    state: _CoverageState | None = None
    ticket_id: StrictStr | None = Field(default=None, min_length=1, max_length=256)
    kind: _CoverageKind | None = None
    slug: _CoverageSlug | None = None
    sha256: _CoverageHash | None = None
    commit: _CoverageCommit | None = None
    offset: StrictInt = Field(default=0, ge=0, le=2_147_483_647)
    limit: StrictInt = Field(default=50, ge=1, le=50)

    @model_validator(mode="after")
    def _page_selector(self):
        if (self.kind is None) != (self.slug is None) or ((self.commit or self.sha256) and not self.kind):
            raise ValueError("Choose a page by kind and slug before selecting a revision.")
        return self


class ProjectCoverageEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: _CoverageLabel
    ref: StrictStr = Field(min_length=1, max_length=256)
    version: StrictStr | None = Field(default=None, max_length=128)
    sha256: _CoverageHash | None = None


class ProjectCoverageBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")
    block_id: _CoverageLabel
    start_line: StrictInt = Field(ge=1)
    end_line: StrictInt = Field(ge=1)
    sha256: _CoverageHash
    evidence: list[ProjectCoverageEvidence] = Field(min_length=1, max_length=16)


class ProjectCoverageGuide(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: _CoverageKind
    slug: _CoverageSlug
    audience: _CoverageAudience
    sha256: _CoverageHash | None = None
    commit: _CoverageCommit | None = None
    state: Literal["verified", "missing_evidence", "pending_generation", "failed_verification", "pending_review"]
    changed: StrictBool
    blocks: list[ProjectCoverageBlock] = Field(default_factory=list, max_length=100)
    generation_ref: _CoverageLabel | None = None
    verification_ref: _CoverageLabel | None = None
    agent: _CoverageLabel | None = None


class ProjectCoverageRow(BaseModel):
    ticket_id: StrictStr = Field(min_length=1, max_length=256)
    ticket_ref: _CoverageLabel
    title: StrictStr = Field(min_length=1, max_length=1024)
    feature: _CoverageLabel
    release: _CoverageLabel
    repository_id: _CoverageLabel
    commit: _CoverageCommit
    state: _CoverageState
    reason: StrictStr | None = Field(default=None, max_length=500)
    guides: list[ProjectCoverageGuide] = Field(max_length=32)
    evidence: list[ProjectCoverageEvidence] = Field(max_length=128)


class ProjectCoverageCounts(BaseModel):
    merged: int = 0
    covered: int = 0
    outstanding: int = 0
    exempt: int = 0
    unassessed: int = 0


class ProjectPageCoverageResult(BaseModel):
    lens_transport: ClassVar[LensTransport] = "whole_or_refused"
    project_id: str
    release: str | None = None
    releases: list[str] = []
    features: list[str] = []
    audiences: list[_CoverageAudience] = []
    counts: ProjectCoverageCounts = ProjectCoverageCounts()
    rows: list[ProjectCoverageRow] = []
    has_more: bool = False


class ProjectPageReviewArgs(ProjectPageInventoryArgs):
    project_id: StrictStr = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$")
    kind: Literal["plans", "docs", "reports"]
    slug: StrictStr = Field(pattern=r"^[a-z0-9]+(-[a-z0-9]+)*$", max_length=120)
    sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")


class ProjectPageApproveArgs(ProjectPageReviewArgs):
    confirmed: StrictBool


class ProjectPageReviewResult(ProjectPageReviewArgs):
    approved: bool
    approved_at: int | None
    approved_by: str | None


class ProjectPageTemplate(BaseModel):
    approved: bool = False
    sha256: str
    pending_content: str | None = None
    approved_content: str | None = None
    created_by: str | None = None
    id: str
    label: str
    description: str = ""
    icon: str | None = None
    section: str | None = None
    plugins: list[str] = []
    # "built_in" ships with Lens; "project" lives in the home's templates/.
    source: Literal["built_in", "project"] = "built_in"
    path: str


class ProjectPageTemplatesArgs(BaseModel):
    project_id: str


class ProjectPageTemplatesResult(BaseModel):
    project_id: str
    templates: list[ProjectPageTemplate] = []


class ProjectPageCreateArgs(BaseModel):
    project_id: str
    section: str
    title: str
    # None uses the section's template; "" asks for a blank page.
    template: str | None = None
    created_by: str | None = None
    session_id: str | None = None
    profile_id: str | None = None
    # Starter values for the template's ``{{name}}`` placeholders, e.g. the
    # quick New brief's ``ticket`` and ``bottom_line`` (C-041). One line each.
    fields: dict[str, str] | None = None


class ProjectPageCreateResult(BaseModel):
    project_id: str
    section: str
    template: str | None = None
    page: ProjectDocSummary


class ProjectPageRead(BaseModel):
    path: str
    read_at: int
    read_sha256: str
    # True when the file's bytes differ from the ones marked read (or it is gone).
    changed_since_read: bool = False


class ProjectPageReadsArgs(BaseModel):
    project_id: str


class ProjectPageReadsResult(BaseModel):
    project_id: str
    reads: list[ProjectPageRead] = []


class ProjectPageMarkReadArgs(BaseModel):
    project_id: str
    path: str
    read: bool = True


class ProjectPageMarkReadResult(BaseModel):
    project_id: str
    path: str
    read: ProjectPageRead | None = None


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


NoteForm = Annotated[str, Field(min_length=8, max_length=200, pattern=r"^[^\[\]?]+$")]


class ActionItemLatestUpdate(BaseModel):
    id: str
    kind: str
    body: str
    author: str
    auto: bool = False
    createdAt: int


class ActionItemUpdate(BaseModel):
    id: str
    itemId: str
    kind: str
    body: str
    findings: list[str] = []
    author: str
    source: str
    auto: bool = False
    createdAt: int
    busMessageId: str | None = None


class ActionItemUpdatesListArgs(BaseModel):
    include_done_check: bool = False
    item_id: str
    # Forms of notes that something else on the page shows, with * for any text.
    without: list[NoteForm] = Field(default=[], max_length=16)


class ActionItemNotesMatchingArgs(BaseModel):
    forms: list[NoteForm] = Field(min_length=1, max_length=16)
    # Of one ticket, or of all of them.
    item_id: str | None = None


class ActionItemNote(BaseModel):
    id: str
    itemId: str
    author: str
    body: str
    createdAt: int


class ActionItemNotesResult(BaseModel):
    notes: list[ActionItemNote] = []


class ActionItemUpdatesListResult(BaseModel):
    doneCheck: dict[str, Any] | None = None
    updates: list[ActionItemUpdate] = []


class ActionItemUpdateAddArgs(BaseModel):
    item_id: str
    body: str
    kind: str = "note"
    findings: list[str] | None = None
    author: str | None = None
    source: str = "ui"
    bus_message_id: str | None = None
    expected_project_id: str | None = None


class ActionItem(BaseModel):
    id: str
    # Display alias ``T-<n>`` of ``id`` (the immutable primary id). Unique
    # within this Lens data root only; allocated by the store, never changed
    # or recycled. Ignored on input; served from the ``ref_number`` column.
    ref: str | None = None
    title: str
    description: str = ""
    # A column id of the item's scope (C37 "Columns"). Empty on create means
    # the scope's fallback column. Served projected: an unknown or legacy
    # stored value reads as its column (or the fallback), with the stored
    # value in ``statusRaw``.
    status: str = ""
    # Output only: the stored status when it differs from the served one.
    statusRaw: str | None = None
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
    # Output only (D6): projected from the active review round's
    # ``reviewed_by`` link in ``board_links`` — never a stored reviewer field.
    activeReview: dict[str, Any] | None = None
    # Output only (D6): projected from the ticket's standing planned
    # ``reviewed_by`` link or project default reviewer — never stored in item_json.
    plannedReviewerId: str | None = None
    plannedReviewerSource: str | None = None
    # Input only on create: standing or active reviewer to link via ``reviewed_by``.
    reviewerId: str | None = None
    acceptance_criteria: str = ""
    origin: ActionItemOrigin = ActionItemOrigin()
    parent_id: str | None = None
    # One record for every kind of work (ruling 2): ``epic``, ``story`` or
    # ``ticket``. A story holds tickets as subtasks (``parent_id``).
    kind: str = "ticket"
    # In Ideas: off the board and out of every count until promoted. An idea
    # has no parent; a record with subtasks cannot be one.
    idea: bool = False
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
    # When the ticket last changed column (epoch ms): its time in status.
    # Owned by the store (stamped on create and on every column change);
    # ignored when sent.
    statusChangedAt: int | None = None
    # Output only: epoch ms of the latest assignee_change (or createdAt if created
    # assigned with no assignee_change row); None when unassigned. Never stored in item_json.
    assignedAt: int | None = None
    metadata: dict[str, Any] = {}
    # Output only: derived from action_item_documents and action_item_links.
    blocked: bool = False
    blockedByCount: int = 0
    blockedByRefs: list[str] = []
    documentCount: int = 0
    linkCount: int = 0
    # Output only: projected from action_item_updates in batch (never stored in item_json).
    latestUpdate: ActionItemLatestUpdate | None = None
    updateCount: int = 0
    # (D-112a): first-class non-destructive archive metadata.
    archivedAt: int | None = None
    archivedBy: str = ""
    archiveReason: str = ""
    canonicalItemId: str | None = None
    canonicalItemRef: str | None = None
    # Output only: max board-lane sequence number across action_items/board_items
    # so live stores order reads and pushed events monotonically.
    boardSeq: int | None = None
    # Output only: present when Change Management prompts the builder to review/update
    # their change document before sending a review request to the reviewer.
    reviewConfirmation: dict[str, Any] | None = None


ActionItemDocumentKind = Literal["file", "url"]
ActionItemLinkKind = Literal[
    "relates_to",
    "blocks",
    "blocked_by",
    "duplicates",
    "duplicated_by",
    "causes",
    "caused_by",
    "supersedes",
    "superseded_by",
    "regression_of",
    "regressed_by",
]


class ActionItemDocument(BaseModel):
    id: str
    item_id: str
    kind: ActionItemDocumentKind
    target: str
    label: str = ""
    file_name: str = ""
    location: str = ""
    exists: bool = True
    is_image: bool = False
    created_at: int
    created_by: str = ""


class ActionItemLink(BaseModel):
    id: str
    kind: ActionItemLinkKind
    target_item_id: str
    target_ref: str | None = None
    target_title: str = ""
    target_status: str = ""
    target_status_kind: str = "not_started"
    target_assignee: ActionItemAssignee = ActionItemAssignee()
    target_project_id: str = ""
    created_at: int
    created_by: str = ""


class ActionItemAssociationsListArgs(BaseModel):
    item_id: str


class ActionItemAssociationsResult(BaseModel):
    item_id: str
    documents: list[ActionItemDocument] = []
    links: list[ActionItemLink] = []
    blocked: bool = False
    blocked_by_refs: list[str] = []


class ActionItemDocumentAddArgs(BaseModel):
    item_id: str
    kind: ActionItemDocumentKind
    target: str
    label: str = ""
    created_by: str = ""
    expected_project_id: str | None = None


class ActionItemDocumentRemoveArgs(BaseModel):
    id: str


class ActionItemDocumentReadImageArgs(BaseModel):
    document_id: str


class ActionItemDocumentImageResult(BaseModel):
    document_id: str
    mime_type: str
    byte_length: int
    data_url: str


class ActionItemLinkAddArgs(BaseModel):
    source_item_id: str
    target_item_id: str
    kind: ActionItemLinkKind
    created_by: str = ""
    expected_source_project_id: str | None = None
    expected_target_project_id: str | None = None


class ActionItemLinkUpdateArgs(BaseModel):
    id: str
    kind: ActionItemLinkKind
    item_id: str | None = None


class ActionItemLinkRemoveArgs(BaseModel):
    id: str


class ActionItemsListResult(BaseModel):
    items: list[ActionItem] = []
    headSeq: int = 0


class ActionBoardChangesSinceArgs(BaseModel):
    after_seq: int = 0


class ActionBoardTombstone(BaseModel):
    key: str
    lastSeq: int
    deletedAt: int


class ActionBoardChangesSinceResult(BaseModel):
    headSeq: int = 0
    fullReload: bool = False
    items: list[dict[str, Any]] = []
    deletedItemIds: list[str] = []
    tracks: list[Any] = []
    deletedTrackIds: list[str] = []
    columnScopes: list[Any] = []
    decisions: list[Any] = []
    deletedDecisionIds: list[str] = []
    updatedItemIds: list[str] = []
    associatedItemIds: list[str] = []
    tombstones: list[ActionBoardTombstone] = []


class ActionItemDedupeResolution(BaseModel):
    """Explicit caller resolution when create-time dedupe surfaces a strong match (D-111a)."""

    action: Literal["add_update", "link_and_create", "create_distinct"]
    target_item_id: str | None = None
    link_kind: ActionItemLinkKind | None = None
    reason: str = ""


class ActionItemDuplicateMatch(BaseModel):
    item_id: str
    ref: str | None = None
    title: str
    status: str = ""
    status_kind: str = "not_started"
    project_id: str = ""
    score: float
    dense_score: float = 0.0
    lexical_score: float = 0.0
    anchor_bonus: float = 0.0
    classification: Literal["strong_duplicate", "possible_duplicate", "possible_regression"]
    shared_anchors: list[str] = []
    snippet: str = ""
    archived: bool = False
    via_archived_id: str | None = None
    via_archived_ref: str | None = None


class ActionItemCheckDuplicatesArgs(BaseModel):
    title: str
    description: str = ""
    labels: list[str] = []
    project_id: str = ""
    exclude_item_id: str | None = None
    include_cross_project: bool = False
    limit: int = 5


class ActionItemCheckDuplicatesResult(BaseModel):
    mode: Literal["hybrid", "lexical_fallback"] = "lexical_fallback"
    model_id: str = ""
    verdict: Literal["clear", "warn", "block"] = "clear"
    blocked: bool = False
    strong_threshold: float = 0.78
    medium_threshold: float = 0.60
    matches: list[ActionItemDuplicateMatch] = []


class ActionItemArchiveArgs(BaseModel):
    id: str
    reason: str
    actor: str = ""
    canonical_item_id: str | None = None
    link_kind: Literal["duplicates", "supersedes"] = "duplicates"
    expected_project_id: str | None = None


class ActionItemRestoreArgs(BaseModel):
    id: str
    actor: str = ""
    note: str = ""
    expected_project_id: str | None = None


class ActionItemsArchivedListArgs(BaseModel):
    project_id: str | None = None
    query: str = ""


class ActionItemSearchMatch(BaseModel):
    itemId: str
    ref: str | None = None
    title: str = ""
    status: str = ""
    priority: str = "medium"
    projectId: str = ""
    score: float = 0.0
    denseScore: float = 0.0
    lexicalScore: float = 0.0
    matchKind: Literal["exact_ref", "hybrid", "semantic", "lexical"] = "lexical"
    passage: str = ""
    highlight: str | None = None


class ActionItemsSearchArgs(BaseModel):
    query: str = ""
    project_id: str | None = Field(default=None, alias="projectId")
    include_closed: bool = Field(default=True, alias="includeClosed")
    include_ideas: bool = Field(default=False, alias="includeIdeas")
    include_archived: bool = Field(default=False, alias="includeArchived")
    limit: int = 50

    model_config = ConfigDict(populate_by_name=True)


class ActionItemsSearchResult(BaseModel):
    matches: list[ActionItemSearchMatch] = []
    mode: Literal["exact_ref", "hybrid", "lexical_fallback"] = "lexical_fallback"
    modelId: str = ""
    total: int = 0
    elapsedMs: float = 0.0


class ActionItemsSearchRebuildArgs(BaseModel):
    project_id: str | None = Field(default=None, alias="projectId")

    model_config = ConfigDict(populate_by_name=True)


class ActionItemsSearchRebuildResult(BaseModel):
    ok: bool = True
    indexed: int = 0
    embedded: int = 0
    modelId: str = ""
    mode: str = "lexical_fallback"
    elapsedMs: float = 0.0


class ActionDedupeSweepArgs(BaseModel):
    project_id: str | None = None
    dry_run: bool = False
    max_open: int = 5
    min_score: float = 0.72
    actor: str = "dedupe-sweep"


class ActionDedupeSweepCluster(BaseModel):
    cluster_hash: str
    project_id: str = ""
    action_kind: Literal["duplicate", "superseded", "related"]
    canonical_item_id: str
    canonical_ref: str | None = None
    duplicate_item_ids: list[str] = []
    duplicate_refs: list[str] = []
    max_score: float
    shared_anchors: list[str] = []
    evidence: str = ""
    decision_id: str | None = None
    decision_ref: str | None = None
    skipped_reason: str | None = None


class ActionDedupeSweepResult(BaseModel):
    mode: Literal["hybrid", "lexical_fallback"] = "lexical_fallback"
    scanned_count: int = 0
    clusters_found: int = 0
    decisions_created: int = 0
    open_dedupe_decisions: int = 0
    skipped_decided: int = 0
    skipped_open: int = 0
    skipped_cap: int = 0
    clusters: list[ActionDedupeSweepCluster] = []


class ActionDedupeSweepSchedule(BaseModel):
    """Pausable weekly duplicate sweep schedule (ships PAUSED by default)."""

    paused: bool = True
    interval_secs: int = 7 * 24 * 3600
    max_open: int = 5
    last_run_at_ms: int | None = None
    next_run_at_ms: int | None = None
    updated_by: str = "default"
    updated_at_ms: int | None = None


class ActionDedupeSweepScheduleSetArgs(BaseModel):
    paused: bool
    interval_secs: int | None = None
    max_open: int | None = None
    actor: str = "user"


class ActionItemCreateArgs(BaseModel):
    item: ActionItem
    expected_parent_project_id: str | None = None
    dedupe_resolution: ActionItemDedupeResolution | None = None


class ActionItemUpdateArgs(BaseModel):
    """``expected_project_id``: an optional precondition for project-scoped
    automations (the plan-comment sync). When given, the update is refused
    (code ``action_item_project_mismatch``) unless the stored item's project
    is exactly that id ("" meaning no project), checked inside the write
    transaction before any mutation or event. Omitted: unchanged behaviour."""

    id: str
    patch: dict[str, Any] = {}
    expected_project_id: str | None = None
    expected_parent_project_id: str | None = None
    expected_updated_at: int | None = None
    update_note: str | None = None
    update_author: str | None = None
    update_source: str | None = None
    defer_discussion_close_ms: int | None = None
    require_pending_discussion_close: bool = False
    confirm_change_document: bool = False


class ActionItemLabelArgs(BaseModel):
    """Add or remove a single label on an Action Board ticket."""

    id: str
    action: Literal["add", "remove"]
    label: str
    expected_project_id: str | None = None
    expected_updated_at: int | None = None
    update_author: str | None = None
    update_source: str | None = None


class ActionItemDeleteArgs(BaseModel):
    """``delete_threads`` must be true to delete an item that has comment threads.

    Without it, deleting an item that is the subject of comment threads is
    refused and nothing is deleted; with it, those threads and all their rows
    are deleted with the item in one transaction.
    """

    id: str
    delete_threads: bool = False
    expected_project_id: str | None = None


class ActionItemsGroupIntoStoryArgs(BaseModel):
    """Group existing tickets into a new story, in one write (C-107, ruling 2).

    Creates one record of kind ``story`` in ``project_id`` ("" = no project)
    titled ``title``, in column ``status`` (empty: the board's start column),
    and makes every ticket of ``item_ids`` its subtask. Each ticket keeps its
    id, alias, history and discussion. Refused as a whole, writing nothing,
    when a ticket is missing, of another project, in Ideas, or a story with
    subtasks of its own (one level), changed since ``expected_updated_at``,
    or already in a story without ``expected_parent_ids`` naming it."""

    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr = ""
    title: StrictStr
    item_ids: list[StrictStr]
    status: StrictStr = ""
    # The snapshot the person picked from: each ticket's ``updatedAt`` as
    # seen. A ticket stored with another stamp is refused (a repeat submit
    # included). Omitted for a ticket: not fenced.
    expected_updated_at: dict[StrictStr, StrictInt] = {}
    # Explicit intent to move a ticket out of the story it is in: its current
    # parent id. Without it, a ticket that already has a story is refused.
    expected_parent_ids: dict[StrictStr, StrictStr] = {}


class ActionItemsGroupIntoStoryResult(BaseModel):
    story: ActionItem
    items: list[ActionItem] = []


class ActionTrack(BaseModel):
    """A track (epic/category) inside one project. Non-rebuildable product data.

    ``position`` orders tracks within their project. ``state`` is ``active``
    or ``archived``; archiving is the normal way to retire a track.
    """

    id: str
    # Display alias ``TR-<n>`` of ``id``; unique within this Lens data root
    # only, never changed or recycled.
    ref: str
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


# ---------------------------------------------------------------------------
# Action Board columns (C37 "Columns"). Project data keyed by
# ``(project_scope, id)``; ``project_scope`` is a project id or ``""`` for
# tickets with no project. Argument models refuse unknown fields.
# ---------------------------------------------------------------------------


class ActionColumn(BaseModel):
    id: str
    project_scope: str
    name: str
    # not_started | active | waiting | review | done | dropped
    kind: str
    colour: str = ""
    position: int
    # "Count in metrics": off leaves the column's tickets on the board and out
    # of every count (board header, quick pills, scope counts, Overview, reports).
    counts_in_metrics: bool = True


class ActionColumnsResult(BaseModel):
    project_scope: str
    columns: list[ActionColumn] = []
    # New tickets with no column go here; always of kind ``not_started``.
    fallback_id: str


class ActionColumnsListArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_scope: StrictStr = ""


class ActionColumnCreateArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_scope: StrictStr = ""
    name: StrictStr
    kind: StrictStr
    colour: StrictStr = ""
    counts_in_metrics: StrictBool = True


class ActionColumnUpdateArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_scope: StrictStr = ""
    id: StrictStr
    name: StrictStr | None = None
    kind: StrictStr | None = None
    colour: StrictStr | None = None
    counts_in_metrics: StrictBool | None = None


class ActionColumnsReorderArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_scope: StrictStr = ""
    column_ids: list[StrictStr]


class ActionColumnDeleteArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_scope: StrictStr = ""
    id: StrictStr
    # Where the column's tickets go, in the same scope (required, even when empty).
    destination_id: StrictStr


class ActionColumnFallbackArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_scope: StrictStr = ""
    id: StrictStr


# ---------------------------------------------------------------------------
# Action Board decisions (contract C43). Non-rebuildable product data with a
# ``D-<n>`` alias. Every argument model refuses unknown fields: a caller can
# never supply an id, alias, state, revision, origin, asker or answer
# evidence; the host stamps them.
# ---------------------------------------------------------------------------


class ActionDecisionOptionInput(BaseModel):
    """An option as the caller writes it. Its key is assigned by position."""

    model_config = ConfigDict(extra="forbid")

    label: StrictStr
    description: StrictStr = ""


class ActionDecisionOption(BaseModel):
    """``key`` is ``a``..``h`` by position, assigned by the host."""

    key: str
    label: str
    description: str = ""


class ActionDecisionActor(BaseModel):
    """Who asked or answered, stamped by the host (never by the caller)."""

    type: Literal["user", "agent"]
    id: str
    label: str


class ActionDecisionAsker(BaseModel):
    """Descriptive asking identity; never authentication or write provenance."""
    model_config = ConfigDict(extra="forbid")
    kind: Literal["person", "agent", "system"]
    id: StrictStr


class ActionDecisionMetadataUpdateArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: StrictStr
    expected_revision: StrictInt
    asker: ActionDecisionAsker | None = None
    linked_ticket_id: StrictStr | None = None


class ActionDecisionEvent(BaseModel):
    """One immutable history row: an answer, a reopen or a withdrawal.

    ``option_label`` is a copy of the option's label at answer time.
    ``decision_revision`` is the revision the decision reached with it.
    Times are epoch milliseconds.
    """

    id: str
    decision_id: str
    number: int
    action: Literal["approve", "change", "reopen", "withdraw", "imported"]
    option_key: str | None = None
    option_label: str | None = None
    text: str | None = None
    note: str = ""
    by: ActionDecisionActor
    source: Literal["local_user", "import", "agent_door"]
    decision_revision: int
    created_at: int


class ActionDecision(BaseModel):
    """A decision with its frozen question and its current answer.

    ``ref`` is the display alias ``D-<n>``, unique within this Lens data root
    only and never changed or reused. ``answer`` is the current answer while
    ``state`` is ``decided`` and ``None`` otherwise. Times are epoch
    milliseconds.
    """

    id: str
    ref: str
    project_id: str | None = None
    track_id: str | None = None
    title: str
    context: str = ""
    area: str = ""
    options: list[ActionDecisionOption] = []
    recommended_key: str | None = None
    recommendation: str = ""
    state: Literal["open", "decided", "withdrawn"]
    origin: Literal["local_user", "import", "agent_door"]
    asked_by: ActionDecisionActor
    asker: ActionDecisionAsker | None = None
    linked_ticket_id: str | None = None
    answer: ActionDecisionEvent | None = None
    revision: int
    created_at: int
    updated_at: int
    decided_at: int | None = None


class ActionDecisionCounts(BaseModel):
    """True totals per state for the list's project scope, counted in SQL."""

    open: int = 0
    decided: int = 0
    withdrawn: int = 0


class ActionDecisionGetArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictStr


class ActionDecisionsGetArgs(BaseModel):
    """Fetch multiple decisions by ID or D-<n> ref in one snapshot."""

    model_config = ConfigDict(extra="forbid")

    ids: list[StrictStr] = []
    refs: list[StrictStr] = []


class ActionDecisionsGetResult(BaseModel):
    decisions: list[ActionDecision] = []


class ActionDecisionsListArgs(BaseModel):
    """``project_id`` scopes the list (omitted: every decision); ``state``
    filters the rows (never the counts). ``cursor`` is a previous page's
    ``next_cursor``, passed back verbatim."""

    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr | None = None
    state: StrictStr | None = None
    limit: StrictInt | None = None
    cursor: StrictStr | None = None


class ActionDecisionsListResult(BaseModel):
    """One page in ``D-<n>`` order. ``has_more``/``next_cursor`` say whether
    another page follows; ``counts`` are true totals, never page sizes."""

    decisions: list[ActionDecision] = []
    counts: ActionDecisionCounts = ActionDecisionCounts()
    has_more: bool = False
    next_cursor: str | None = None


class ActionDecisionCreateArgs(BaseModel):
    """Insert a new open decision asked by the local user. Insert-only."""

    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr | None = None
    track_id: StrictStr | None = None
    title: StrictStr
    context: StrictStr = ""
    area: StrictStr = ""
    options: list[ActionDecisionOptionInput] = []
    recommended_key: StrictStr | None = None
    recommendation: StrictStr = ""

    asker: ActionDecisionAsker | None = None
    linked_ticket_id: StrictStr | None = None


class ActionDecisionAnswerArgs(BaseModel):
    """``via: approve`` takes no option or text (it selects the stored
    recommendation); ``via: change`` takes exactly one of ``option_key`` or
    ``text``."""

    model_config = ConfigDict(extra="forbid")

    id: StrictStr
    expected_revision: StrictInt
    via: StrictStr
    option_key: StrictStr | None = None
    text: StrictStr | None = None
    note: StrictStr = ""


class ActionDecisionReopenArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictStr
    expected_revision: StrictInt
    note: StrictStr = ""


class ActionDecisionWithdrawArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictStr
    expected_revision: StrictInt
    note: StrictStr = ""


class ActionDecisionWriteResult(BaseModel):
    """``ok``: committed (one revision, one history row, one event).
    ``conflict``: ``expected_revision`` was not the stored revision; nothing
    was written and ``decision`` is the current row."""

    status: Literal["ok", "conflict"]
    decision: ActionDecision


class ActionDecisionEventsListArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictStr
    limit: StrictInt | None = None
    cursor: StrictStr | None = None


class ActionDecisionEventsListResult(BaseModel):
    """One page of a decision's history in ``number`` order; ``total`` is the
    true count of its history rows."""

    decision_id: str
    events: list[ActionDecisionEvent] = []
    total: int = 0
    has_more: bool = False
    next_cursor: str | None = None


class UpdateProjectArgs(BaseModel):
    project_id: str
    expected_metadata: dict[str, Any] | None = None
    expected_status_revision: StrictInt | None = None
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


class SaveProjectAssetArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str
    slot: Literal["cover", "icon"]
    data_base64: str
    expected_metadata: dict[str, Any] | None = None
    expected_status_revision: StrictInt | None = None


class ReadProjectAssetArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str
    slot: Literal["cover", "icon"]


class ClearProjectAssetArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: str
    slot: Literal["cover", "icon"]
    expected_metadata: dict[str, Any] | None = None
    expected_status_revision: StrictInt | None = None


class ProjectAssetData(BaseModel):
    slot: Literal["cover", "icon"]
    file: str
    mime: str
    sha256: str
    data_url: str


class SaveProjectAssetResult(BaseModel):
    project: Project
    asset: ProjectAssetData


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


class LinkProjectFolderArgs(BaseModel):
    """Link a local directory to a project (C44). The host validates the path
    and decides repo or folder; the caller sends nothing else."""

    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr
    path: StrictStr


class LinkProjectFolderResult(BaseModel):
    """`linked`: a new row. `already_linked`: the same directory was linked to
    this project already; `resource` is that row and nothing was written."""

    status: Literal["linked", "already_linked"]
    resource: ProjectResource
    detail: ProjectDetail


# --- Repo branches and workspace owners (C44) ------------------------------


class ProjectResolveCommitsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr
    prefixes: list[Annotated[StrictStr, Field(pattern=r"^[a-fA-F0-9]{7,40}$")]] = Field(max_length=64)
    repo: Annotated[StrictStr, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")] | None = None


class ProjectReadCommitArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr
    resource_id: StrictStr
    oid: StrictStr = Field(pattern=r"^([a-f0-9]{40}|[a-f0-9]{64})$")


class ProjectCommit(BaseModel):
    prefix: str
    oid: str
    subject: str
    date: str
    repo: str
    resource_id: str


class ProjectCommitsResult(BaseModel):
    project_id: str
    commits: list[ProjectCommit]


class ProjectSymbolQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[StrictStr, Field(pattern=r"^[A-Za-z_][A-Za-z0-9_$.:-]{0,127}$")]
    repo: Annotated[StrictStr, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")] | None = None
    path: Annotated[StrictStr, Field(pattern=r"^[A-Za-z0-9._/-]{1,260}$")] | None = None


class ProjectResolveSymbolsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr
    queries: list[ProjectSymbolQuery] = Field(max_length=32)


class ProjectSymbolMatch(BaseModel):
    query: str
    name: str
    kind: str
    repo: str
    resource_id: str
    path: str
    relative_path: str
    line: int
    signature: str


class ProjectSymbolsResult(BaseModel):
    project_id: str
    symbols: list[ProjectSymbolMatch]


class ProjectChangedFile(BaseModel):
    path: str
    additions: int | None
    deletions: int | None


class ProjectCommitPreview(ProjectCommit):
    project_id: str
    files: list[ProjectChangedFile]
    diff: str
    truncated: bool


class ProjectRepoBranchesArgs(BaseModel):
    """Read a linked repo's local branches and worktrees (C44). Read-only."""

    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr
    resource_id: StrictStr


class ProjectWorkspaceOwner(BaseModel):
    """An agent the user assigned to a linked repo or folder (C44).

    A user statement, not detection. ``link_kind``/``source``/``target_id``
    are copied from the project's runtime link when it was assigned (the
    stable identity); ``name`` is the display name then. ``link_id`` is the
    project's CURRENT runtime link with that identity at read time, or
    ``None`` when the agent is no longer linked to the project (stale).
    """

    link_kind: str
    source: str
    target_id: str
    name: str
    assigned_at: int
    link_id: str | None = None


class ProjectRepoBranch(BaseModel):
    name: str
    commit: str
    #: Epoch milliseconds of the head commit's committer date.
    committed_at: int
    #: The head commit's author name (never the email).
    author_name: str
    #: Checked out in the linked directory itself.
    is_head: bool = False
    #: Relative to the default branch; ``None`` when not computed.
    ahead: int | None = None
    behind: int | None = None


class ProjectRepoWorktree(BaseModel):
    """One ``git worktree list --porcelain`` entry of the repo."""

    path: str
    name: str
    branch: str | None = None
    commit: str | None = None
    detached: bool = False
    bare: bool = False
    locked: bool = False
    prunable: bool = False
    #: The directory no longer exists.
    missing: bool = False
    #: The repo's main worktree (the first entry).
    is_main: bool = False
    #: The linked directory this read was made for.
    is_self: bool = False
    #: The project's linked resource at this directory, if it is linked.
    resource_id: str | None = None
    assigned: ProjectWorkspaceOwner | None = None


class ProjectRepoClone(BaseModel):
    """Another linked directory of the project that is a separate clone of
    this repo (its origin is this repo, this repo's origin is it, or both
    have the same origin URL)."""

    path: str
    name: str
    resource_id: str
    branch: str | None = None
    commit: str | None = None
    detached: bool = False
    assigned: ProjectWorkspaceOwner | None = None


class ProjectRepoRef(BaseModel):
    resource_id: str
    label: str


class ProjectRepoBranchesResult(BaseModel):
    project_id: str
    resource_id: str
    path: str
    default_branch: str | None = None
    head_branch: str | None = None
    head_commit: str | None = None
    #: Most recent commit first; at most ``branch_limit`` rows.
    branches: list[ProjectRepoBranch] = []
    #: More local branches exist than ``branch_limit``.
    truncated: bool = False
    branch_limit: int
    #: Some branches have no ahead/behind counts (bounded work).
    ahead_behind_partial: bool = False
    worktrees: list[ProjectRepoWorktree] = []
    clones: list[ProjectRepoClone] = []
    #: Set when this linked directory is a worktree of another linked repo
    #: of the project; its branches are listed under that one.
    worktree_of: ProjectRepoRef | None = None
    #: The assignment on this linked resource itself.
    assigned: ProjectWorkspaceOwner | None = None
    read_at: int


class ProjectWorkspaceOwnerSetArgs(BaseModel):
    """Assign an agent (one of the project's runtime links) to a linked repo
    or folder, or clear it with ``link_id: null`` (C44)."""

    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr
    resource_id: StrictStr
    link_id: StrictStr | None
    #: Display name to store with the assignment; defaults to the link's label.
    name: StrictStr | None = None


class ProjectWorkspaceOwnerResult(BaseModel):
    status: Literal["assigned", "cleared", "unchanged"]
    resource: ProjectResource
    assigned: ProjectWorkspaceOwner | None = None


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


class _RemoveRuntimeLinkTarget(BaseModel):
    project_id: str
    link_id: str


class RemoveProjectRuntimeLinkArgs(_RemoveRuntimeLinkTarget):
    """Trusted Projects path: remove any link of the project by id.

    ``promotion`` is optional host evidence used only when the removed link is
    the project manager (C41): the candidate must be exactly R[0], the first
    remaining link of the captured ``expected.eligible_kinds`` on the stored
    source in association order, re-checked in the delete transaction.
    Without valid evidence the project manager becomes unset and the removal
    is recorded as vacated; it is never guessed.
    """

    promotion: ProjectManagerPromotion | None = None


class ProjectRuntimeLinkOwner(BaseModel):
    provider_id: str
    integration_id: str


class AddScopedProjectRuntimeLinkArgs(AddProjectRuntimeLinkArgs):
    """Add a runtime link on behalf of one provider integration."""

    owner: ProjectRuntimeLinkOwner


class RemoveScopedProjectRuntimeLinkArgs(_RemoveRuntimeLinkTarget):
    """Remove a runtime link only if this provider integration owns it.

    There is no ``promotion`` field: the scoped provider path cannot supply
    project manager evidence (an extra key is ignored), so removing the
    project manager's link here always leaves it unset.
    """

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


class RelinkProjectRuntimeLinkArgs(BaseModel):
    """Update a runtime link's target_id in place when a linked agent relaunched."""

    project_id: str
    link_id: str
    expected_target_id: str
    new_target_id: str
    expected_manager_revision: int | None = None


class RelinkProjectRuntimeLinkResult(BaseModel):
    """Result of an in-place runtime link target update."""

    updated: bool
    link: ProjectRuntimeLink | None = None


# ---------------------------------------------------------------------------
# Project manager designation (contract C41). Trusted Projects host only.
# ---------------------------------------------------------------------------


class ProjectManagerEvidence(BaseModel):
    """Eligibility the trusted host observed at preflight, before dispatch.

    ``observed_at`` is the host's epoch milliseconds. ``source`` is the
    source under which the provider resolved the candidate; it must equal
    the link's ``source`` exactly. This records when and where eligibility
    was observed. It is not a claim that the target is live at commit.
    """

    observed_at: StrictInt
    source: StrictStr


class ProjectManagerLinkRef(BaseModel):
    """A stored reference to one runtime link row and its exact identity."""

    link_row_id: str
    kind: str
    source: str
    target_id: str


class ProjectManagerCandidate(BaseModel):
    """A link the host validated through the provider, with its evidence."""

    link_row_id: StrictStr
    kind: StrictStr
    source: StrictStr
    target_id: StrictStr
    evidence: ProjectManagerEvidence


class ProjectManagerExpected(BaseModel):
    """What the caller saw: the designation revision (0 for no row) and the
    ids of ALL runtime links of the project, compared as a set.

    ``eligible_kinds`` (1-16 unique link-kind tokens, order without meaning)
    is the trusted host's PM-eligibility assertion for this call. Required by
    ``initialise``, ``set`` and link-removal promotion; ignored by ``clear``
    and ``reset_to_auto``. It is not an independently verified registry
    version: storage compares the revision and the link set and checks
    identities and membership in the scope, and never persists the scope.
    """

    designation_revision: StrictInt
    link_set: list[StrictStr]
    eligible_kinds: list[StrictStr] | None = None


class ProjectManagerGetArgs(BaseModel):
    project_id: str


class ProjectManagerSelectArgs(BaseModel):
    """``initialise`` (auto) and ``set`` (explicit)."""

    project_id: str
    expected: ProjectManagerExpected
    candidate: ProjectManagerCandidate | None = None


class ProjectManagerChangeArgs(BaseModel):
    """``clear`` and ``reset_to_auto``: no candidate."""

    project_id: str
    expected: ProjectManagerExpected


class ProjectManagerState(BaseModel):
    """The stored designation as read, never repaired or selected by a read.

    ``status`` is derived: ``set`` (the stored link row exists in this
    project with the stored identity), ``unset`` (no stored reference) or
    ``dangling`` (stored reference, but the row is gone or its identity
    changed). ``revision`` is 0 and ``updated_at`` is ``None`` when the
    project has no row. ``vacated_*`` names the link removal that left the
    designation without a reference. ``initialisable`` (derived) is true
    only for a project without a row or for ``auto`` with no reference, no
    vacated record and a known removal history. ``reset_required`` (derived)
    marks an upgraded ``auto`` row with no reference whose removal history
    is unknown: it needs ``reset_to_auto``, ``set`` or ``clear`` before it
    can initialise. ``link_set`` lists the ids of all the project's
    runtime links in association order ``(created_at, id)``. Times are
    epoch milliseconds.
    """

    project_id: str
    policy: Literal["auto", "explicit", "cleared"]
    revision: int
    status: Literal["set", "unset", "dangling"]
    link: ProjectManagerLinkRef | None = None
    evidence: ProjectManagerEvidence | None = None
    promoted_from_row_id: str | None = None
    promoted_at: int | None = None
    updated_at: int | None = None
    vacated_from_row_id: str | None = None
    vacated_at: int | None = None
    initialisable: bool
    reset_required: bool
    link_set: list[str] = []


class ProjectManagerWriteResult(BaseModel):
    """Bounded result of a designation write; nothing expected is thrown.

    - ``committed``: the change was written (revision bumped, one event).
    - ``unchanged``: nothing to change (``already_current``, or for
      ``initialise`` ``not_initialisable``: the designation is not
      initialisable, for example explicit, cleared, holding a reference,
      vacated by a removal or ``reset_required`` after an upgrade).
    - ``unavailable``: ``initialise`` without a candidate (``no_candidate``)
      or with one that is not the first link of the captured eligible kinds
      (``not_first_link``); the designation stays unset.
    - ``conflict``: ``stale_revision``, ``stale_link_set`` or
      ``candidate_mismatch``; nothing written.

    ``state`` is always the current designation, read in the same
    transaction.
    """

    status: Literal["committed", "unchanged", "unavailable", "conflict"]
    code: str | None = None
    message: str = ""
    state: ProjectManagerState


class ProjectManagerPromotion(BaseModel):
    """Trusted-host evidence for promoting R[0] when the project manager's
    link is removed (``RemoveProjectRuntimeLinkArgs.promotion``)."""

    expected: ProjectManagerExpected
    candidate: ProjectManagerCandidate


# Defined after the runtime-link remove arguments that reference it.
RemoveProjectRuntimeLinkArgs.model_rebuild()


class RefLookupArgs(BaseModel):
    """``ref`` is a display alias, matched exactly: ``T-<n>``, ``TR-<n>``,
    ``TH-<n>``, ``TH-<n>#<m>`` or ``D-<n>``."""

    ref: str


class RefLookupResult(BaseModel):
    """The record a display alias names in this Lens data root.

    ``kind`` is ``task``, ``track``, ``comment_thread``, ``comment`` or
    ``decision``. A comment also carries its thread.
    """

    ref: str
    kind: str
    task: ActionItem | None = None
    track: ActionTrack | None = None
    thread: CommentThread | None = None
    comment: CommentEntry | None = None
    decision: ActionDecision | None = None


class ProjectActivityListArgs(BaseModel):
    """Bounded keyset-paginated read of a project's recent activity stream."""

    project_id: StrictStr
    limit: int = 50
    before_cursor: str | None = None
    actor: str | None = None
    kind: str | None = None
    overview: Literal["key", "everything"] | None = None
    batch_id: str | None = Field(default=None, max_length=2048)
    include_facets: bool = True


class ProjectActivityEntry(BaseModel):
    batch_id: str | None = None
    batch_size: int | None = None
    id: str
    source_kind: str
    kind: str
    auto: bool = False
    actor: str
    summary: str
    created_at: int
    target_kind: Literal["ticket", "decision", "thread", "batch"]
    target_id: str
    target_ref: str | None = None
    ticket_id: str | None = None
    ticket_ref: str | None = None


class ProjectActivityListResult(BaseModel):
    items: list[ProjectActivityEntry] = []
    has_more: bool = False
    next_cursor: str | None = None
    actors: list[str] = []
    kinds: list[str] = []


class DecisionOutcomePrepareArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: StrictStr
    expected_revision: StrictInt
    recipient: CommentRecipientIdentity

    answer_id: StrictStr | None = None


class DecisionOutcomeReceiptArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: StrictStr
    status: Literal["accepted_by_bus", "failed", "unknown"]
    provider_id: StrictStr | None = None
    message_id: StrictStr | None = None
    detail: StrictStr = ""


class DecisionOutcome(BaseModel):
    id: str
    decision_id: str
    answer_id: str
    recipient: CommentRecipientIdentity | None
    body: str
    delivery_key: str
    status: Literal["pending", "accepted_by_bus", "failed", "unknown"]
    provider_id: str | None = None
    message_id: str | None = None
    detail: str = ""


class ProjectKnowledgeArgs(ProjectPageInventoryArgs):
    project_id: StrictStr = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$")
    release: _CoverageLabel | None = None
    feature: _CoverageLabel | None = None


class ProjectKnowledgeReviewArgs(ProjectKnowledgeArgs):
    release: _CoverageLabel
    feature: _CoverageLabel
    expected_revision: _CoverageHash
    candidate_id: _CoverageHash
    action: Literal["accept", "reject", "merge", "retire"]
    merge_into: _CoverageHash | None = None
    confirmed: StrictBool


class KnowledgeLink(BaseModel):
    id: _CoverageHash
    source: str
    relation: str
    target: str
    kind: Literal["feature", "component", "api", "decision", "ticket", "test", "release", "document"]
    reason: str
    origin: Literal["coverage", "reviewed", "inferred"]
    state: Literal["verified", "pending", "accepted", "rejected", "merged", "retired"]
    ticket_ref: str
    commit: _CoverageCommit
    via: list[str] = []
    merged_into: str | None = None


class ProjectKnowledgeResult(BaseModel):
    lens_transport: ClassVar[LensTransport] = "whole_or_refused"
    project_id: str
    release: str | None
    releases: list[str]
    features: list[str]
    feature: str | None
    aliases: list[str]
    revision: _CoverageHash
    editable: bool
    links: list[KnowledgeLink]
    candidates: list[KnowledgeLink]
    truncated: bool


# ---------------------------------------------------------------------------
# Needs-you cross-project attention queue
# ---------------------------------------------------------------------------

NeedsYouItemType = Literal["decision", "conversation", "action"]
NeedsYouItemStatus = Literal["open", "resolved", "dismissed"]
NeedsYouActionKind = Literal["command", "sign_in", "general"]
NeedsYouVerificationStatus = Literal["verified", "failed", "unverified", "skipped"]


class NeedsYouDecisionPayload(BaseModel):
    """Embedded details for an open ``action_decisions`` row."""

    id: str
    ref: str
    context: str = ""
    area: str = ""
    options: list[ActionDecisionOption] = []
    recommended_key: str | None = None
    recommendation: str = ""
    revision: int = 1


class NeedsYouAskUserOption(BaseModel):
    """One choice inside an AskUser question carried on a Needs-you conversation item."""

    label: str
    description: str | None = None
    recommended: bool = False


class NeedsYouAskUserQuestion(BaseModel):
    """One validated question inside an AskUser set (matches askUserModel.ts)."""

    id: str
    header: str
    question: str
    multi_select: bool = False
    options: list[NeedsYouAskUserOption] = []


class NeedsYouAskUserSet(BaseModel):
    """Validated AskUser question set carried on a Needs-you conversation item."""

    set_id: str
    mode: Literal["interactive", "sterile"] = "interactive"
    questions: list[NeedsYouAskUserQuestion] = []
    expires_at: int | None = None


class NeedsYouConversationPayload(BaseModel):
    """Target pointer for an agent conversation needing the operator."""

    agent_id: str
    agent_name: str = ""
    session_id: str | None = None
    message_id: str | None = None
    gateway_url: str | None = None
    link: str = ""
    ask_user: NeedsYouAskUserSet | None = None
    ask_user_set_id: str | None = None


class NeedsYouVerificationResult(BaseModel):
    """Result of verifying an operator Done click on a Needs-you action item."""

    status: NeedsYouVerificationStatus
    detail: str = ""
    checker: str = ""
    checked_at: int


class NeedsYouActionPayload(BaseModel):
    """Operator action payload: command to run or sign-in to complete."""

    action_kind: NeedsYouActionKind = "general"
    command: str | None = None
    cwd: str | None = None
    sign_in_url: str | None = None
    gateway_url: str | None = None
    link: str = ""
    verification_status: NeedsYouVerificationStatus | None = None
    verification_detail: str = ""


class NeedsYouItem(BaseModel):
    """One item in the cross-project, oldest-first Needs-you list."""

    id: str
    ref: str = ""
    type: NeedsYouItemType
    status: NeedsYouItemStatus = "open"
    project_id: str | None = None
    project_name: str | None = None
    agent_id: str
    agent_name: str = ""
    reason: str
    detail: str = ""
    link: str = ""
    dedupe_key: str = ""
    version_key: str = ""
    created_at: int
    updated_at: int
    revision: int = 1
    request_count: int = 1
    resolved_at: int | None = None
    resolved_by: str | None = None
    resolution_reason: str = ""
    decision: NeedsYouDecisionPayload | None = None
    conversation: NeedsYouConversationPayload | None = None
    action: NeedsYouActionPayload | None = None
    metadata: dict[str, Any] = {}


class NeedsYouCounts(BaseModel):
    """True open totals across the matched scope (never capped by page limit)."""

    total: int = 0
    decision: int = 0
    conversation: int = 0
    action: int = 0


class NeedsYouListArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: StrictStr | None = None
    types: list[NeedsYouItemType] | None = None
    include_resolved: StrictBool = False
    limit: StrictInt | None = None


class NeedsYouListResult(BaseModel):
    items: list[NeedsYouItem] = []
    counts: NeedsYouCounts = NeedsYouCounts()
    has_more: bool = False
    limit: int = 100


class ProjectsNeedsBadgeCountArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProjectsNeedsBadgeCountResult(BaseModel):
    """Pushed cross-project Projects rail badge count (decisions + actionable tickets)."""

    count: int = 0
    decisions: int = 0
    tickets: int = 0
    revision: int = 0


class NeedsYouRequestArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: NeedsYouItemType
    reason: StrictStr
    link: StrictStr = ""
    detail: StrictStr = ""
    project_id: StrictStr | None = None
    agent_id: StrictStr
    agent_name: StrictStr = ""
    dedupe_key: StrictStr | None = None
    version_key: StrictStr = ""
    action_kind: NeedsYouActionKind | None = None
    command: StrictStr | None = None
    cwd: StrictStr | None = None
    sign_in_url: StrictStr | None = None
    session_id: StrictStr | None = None
    message_id: StrictStr | None = None
    gateway_url: StrictStr | None = None
    ask_user: dict[str, Any] | None = None
    ask_user_set_id: StrictStr | None = None
    metadata: dict[str, Any] | None = None


class NeedsYouRequestResult(BaseModel):
    item: NeedsYouItem
    created: bool = False
    updated: bool = False
    deduplicated: bool = False
    superseded: bool = False
    notified: bool = False


class NeedsYouResolveArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictStr | None = None
    dedupe_key: StrictStr | None = None
    dismiss: StrictBool = False
    resolved_by: StrictStr = "user"
    resolution_reason: StrictStr = ""
    verify: StrictBool | None = None
    force: StrictBool = False
    notify_agent: StrictBool | None = None


class NeedsYouResolveResult(BaseModel):
    cleared: bool = False
    item: NeedsYouItem | None = None
    verification: NeedsYouVerificationResult | None = None
    agent_notified: bool = False
    agent_notify_error: str | None = None


class NeedsYouNoteMessageArgs(BaseModel):
    """A message of the person that an agent has got."""

    model_config = ConfigDict(extra="forbid")

    agent_id: StrictStr | None = None
    agent_name: StrictStr | None = None
    session_id: StrictStr | None = None
    gateway_url: StrictStr | None = None
    sent_at_ms: StrictInt | None = None
    message: StrictStr = ""
    # A comment, or words written on the card of one question.
    about_something_else: StrictBool = False


class NeedsYouNoteMessageResult(BaseModel):
    closed_ids: list[str] = []
    # Still open, and the agent was not told so before.
    asked_again: list[NeedsYouItem] = []


class NeedsYouPushVapidKeyArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


class NeedsYouPushVapidKeyResult(BaseModel):
    public_key: str
    subscription_count: int = 0


class NeedsYouPushSubscribeArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint: StrictStr
    p256dh: StrictStr
    auth: StrictStr
    label: StrictStr = ""


class NeedsYouPushSubscribeResult(BaseModel):
    ok: bool = True
    subscription_count: int = 0


class NeedsYouPushUnsubscribeArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint: StrictStr


class NeedsYouPushUnsubscribeResult(BaseModel):
    ok: bool = True
    removed: bool = False
    subscription_count: int = 0


class _TicketCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    item_id: str
    expected_updated_at: int
    expected_project_id: str
    note: str = Field(default="", max_length=200)


class TicketDoneCheckArgs(_TicketCommand):
    request_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    answer: Literal["yes", "no"]
    reviewer_id: str | None = Field(default=None, min_length=1, max_length=128)
    confirm_change_document: bool = False


class TicketReviewArgs(_TicketCommand):
    verdict: Literal["pass", "reject", "merge"]
    round_ref: str | None = None
    commit: str | None = Field(default=None, pattern=r"^(?:[0-9a-f]{7,64})$")
    merge_commit: str | None = Field(default=None, pattern=r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")


class TicketNudgeArgs(_TicketCommand):
    reviewer_id: str | None = Field(default=None, min_length=1, max_length=128)
    request_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    operation: Literal["ask", "expire", "sent", "escalate"] = "ask"
    assignee: str
    note: str = Field(min_length=1, max_length=500)


class TicketWorkLinkArgs(_TicketCommand):
    kind: Literal["branch", "worktree"]
    target: StrictStr = Field(min_length=1, max_length=4096)
    author: StrictStr = Field(min_length=1, max_length=128)
