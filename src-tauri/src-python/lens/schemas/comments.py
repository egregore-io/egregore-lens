"""Comment thread wire shapes (core ``comments`` domain).

A comment thread hangs off a typed SUBJECT (a task, a range of a file, later
other kinds). Its comments are append-only. Its recipients are an explicit
selection stored on the thread. Delivery is one row per recipient a
comment was sent to (``comments.entry_address``) plus Nexus's
append-only answers per row. The backend never sends anything itself. Storing or
listing a thread never reads files, sends messages or edits anything.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, StrictStr, model_validator


class CommentLatestEntry(BaseModel):
    """ID at the tail of the append-only store, or None for an empty store."""

    id: str | None


class CommentReplyStatus(BaseModel):
    """Whether this process can receive replies for the configured data home."""

    available: bool
    reason: str


class CommentRecipientIdentity(BaseModel):
    """A project runtime-link identity ``(project_id, kind, source, target_id)``.

    Opaque reference: stored verbatim and bounded, never resolved here, and
    not proof that the link (or the agent behind it) still exists.
    """

    model_config = ConfigDict(extra="forbid")

    project_id: str
    kind: str
    source: str
    target_id: str


class CommentThreadRecipient(BaseModel):
    """One explicit recipient of a thread. Removal is a tombstone (``removed_at``)."""

    id: str
    thread_id: str
    recipient: CommentRecipientIdentity
    added_at: int
    removed_at: int | None = None


class CommentReplier(BaseModel):
    """An agent that replied on a thread: a SUGGESTION source only (the
    explicit-choice cut). No identity is bound here and a
    reply never makes its author a recipient."""

    #: How the replies arrived: ``relay`` (verified at filing), ``local_reply_door``
    #: or ``local_script`` (a name given to the board script).
    source: str
    author_id: str
    author_label: str = ""
    #: The newest reply of this author and way of arriving (epoch ms).
    last_reply_at: int


class CommentReceipt(BaseModel):
    """Evidence about delivering one comment to one snapshot recipient.

    ``state``: ``not_sent``, ``accepted_by_bus`` (the bus returned
    ``message_id``), ``failed`` or ``unknown``. Append-only; the latest is
    the recipient's ``delivery``.
    """

    id: str
    entry_recipient_id: str
    state: str
    provider_id: str | None = None
    message_id: str | None = None
    detail: str = ""
    recorded_at: int


class CommentEntryRecipient(BaseModel):
    """One agent a comment was sent to (``comments.entry_address``; legacy rows were
    frozen at a send admission), with the identity and evidence the sender resolved at
    Send. Later thread recipient changes never touch it.
    """

    id: str
    #: ``thread`` (a thread recipient) or ``mention`` (comment-only).
    origin: str = "thread"
    thread_recipient_id: str | None = None
    mention_ordinal: int | None = None
    #: The project's runtime link for the identity at Send (None for a direct agent).
    link_id: str | None = None
    recipient: CommentRecipientIdentity
    #: Frozen display label (display only, never identity); None on legacy rows.
    label: str | None = None
    agent_id: str | None = None
    session_id: str | None = None
    admitted_at: int
    delivery: CommentReceipt | None = None


class CommentAuthor(BaseModel):
    """Who wrote a comment. ``type`` is ``user`` or ``agent``."""

    type: str
    id: str
    label: str


class CommentRelayRef(BaseModel):
    """Provider message that carried a relayed comment (``source == "relay"``)."""

    provider_id: str
    message_id: str


class CommentEntry(BaseModel):
    """An append-only comment. Body and authorship never change.

    ``id`` is the immutable primary id; ``ref`` (``TH-<n>#<number>``) is a
    display alias unique within this Lens data root only. ``source`` is the
    authorship provenance: ``local_user`` (typed in this Lens; always
    ``author.type == "user"``), ``relay`` (arrived through a provider;
    carries ``relay``), ``local_script`` (the named agent appended using the
    local board script, with no bus receipt), or ``local_reply_door`` (a valid local reply capability
    presented by a same-user peer under this data home: the author is the
    capability's captured recipient, never caller-supplied, and this is not
    broker-authenticated proof of authorship). ``recipients`` are the
    agents the comment was sent to (one row each), empty until it is sent.
    ``metadata`` is the comment's immutable revision 1 metadata (legacy comments read
    as empty).
    """

    id: str
    ref: str
    thread_id: str
    number: int
    kind: str
    author: CommentAuthor
    source: str
    relay: CommentRelayRef | None = None
    body: str
    created_at: int
    metadata: dict[str, Any] = {"mentions": [], "v": 1}
    reply_to_entry_id: str | None = None
    reply_capability_id: str | None = None
    recipients: list[CommentEntryRecipient] = []


class CommentFileAnchor(BaseModel):
    """Where a ``file`` thread's comment is now (its subject keeps the placement).

    ``state``: ``placed`` (the anchor text is at these lines), ``edited``
    (a rewritten version of it is) or ``drifted`` (it is gone or heavily
    rewritten; the lines are only near where it was). ``change_ref`` is the
    change-log entry (``FC-<n>``) that last edited or drifted it.
    """

    start_line: int
    end_line: int
    state: str
    change_id: str | None = None
    change_ref: str | None = None
    updated_at: int


class CommentThread(BaseModel):
    """A comment thread about one subject.

    ``id`` is the immutable primary id; ``ref`` (``TH-<n>``) is a display
    alias unique within this Lens data root only. ``subject`` is the stored,
    versioned subject object (``{kind, v, ...}``); ``subject_key`` is its
    canonical lookup key. ``project_id`` is derived from the subject when it
    has one, at creation, and never changes. ``subject_ref`` is the task's
    ``T-<n>`` for task subjects and the decision's ``D-<n>`` for decision
    subjects (``None`` once the task or decision no longer exists).
    """

    id: str
    ref: str
    subject_kind: str
    subject_key: str
    subject: dict[str, Any]
    subject_ref: str | None = None
    project_id: str | None = None
    title: str | None = None
    state: str = "open"
    created_at: int
    closed_at: int | None = None
    #: Why the thread was closed by its subject's lifecycle (``ticket done``,
    #: ``decision withdrawn``); ``None`` when open or closed by hand. Such a
    #: thread is never reopened: a new discussion is started instead.
    closed_reason: str | None = None
    entry_count: int = 0
    #: ``file`` subjects only: where the comment is now.
    file_anchor: CommentFileAnchor | None = None


class CommentEntryPreview(BaseModel):
    id: str
    preview: str
    created_at: int
    kind: str
    author: CommentAuthor
    source: str
    relay: CommentRelayRef | None = None
    reply_to_entry_id: str | None = None
    reply_capability_id: str | None = None


class CommentThreadPage(BaseModel):
    """A thread with its newest comments, oldest first.

    ``entries_before`` is the comment number to pass as ``before`` to
    ``comments.entries_list`` for older comments, or ``None``.
    ``recipients`` and ``repliers`` are included inline on full thread pages
    (``entry_limit > 1``) so the panel avoids per-thread recipient RPCs.
    """

    thread: CommentThread
    entries: list[CommentEntry] = []
    entries_before: int | None = None
    recipients: list[CommentThreadRecipient] | None = None
    repliers: list[CommentReplier] | None = None
    # Project surface summaries omit entries, recipients and delivery records.
    latest: CommentEntryPreview | None = None
    is_project_page: bool = False


class CommentThreadsListArgs(BaseModel):
    """Threads newest first, by subject and/or project; at least one filter.

    ``subject`` names the subject's key fields only: ``{kind: "task",
    taskId}``, ``{kind: "decision", decisionId}``, ``{kind: "file", path}``
    or ``{kind: "file_range", projectId?, path}``.
    ``threads_before`` (a ``TH`` number, exclusive) pages older threads.
    """

    subject: dict[str, Any] | None = None
    project_id: str | None = None
    thread_id: str | None = None
    entry_limit: int = 20
    thread_limit: int = 20
    threads_before: int | None = None
    surface_previews: bool = False


class CommentLastSent(BaseModel):
    """The agent of the newest accepted comment send (any thread): a suggestion only."""

    recipient: CommentRecipientIdentity
    label: str = ""
    sent_at: int


class CommentThreadsListResult(BaseModel):
    threads: list[CommentThreadPage] = []
    threads_before: int | None = None
    last_sent: CommentLastSent | None = None
    #: Listed by a task or decision subject in a terminal state (done or
    #: dropped; decided or withdrawn): why no discussion may start on it now,
    #: e.g. ``T-12 is done: reopen it to start a discussion``.
    subject_closed: str | None = None


class CommentTaskSummariesArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_ids: list[str] = Field(min_length=1, max_length=200)


class CommentDecisionSummariesArgs(BaseModel):
    """Exactly one of: ``decision_ids`` (1-200 stable decision ids), or
    ``project_id``: that project's decisions that have a comment thread."""

    model_config = ConfigDict(extra="forbid")

    decision_ids: list[str] | None = Field(default=None, min_length=1, max_length=200)
    project_id: str | None = None

    @model_validator(mode="after")
    def _one_scope(self) -> "CommentDecisionSummariesArgs":
        if (self.decision_ids is None) == (self.project_id is None):
            raise ValueError("decision summaries take decision_ids or project_id, not both")
        return self


class CommentTaskSummary(BaseModel):
    task_id: str
    count: int
    latest: CommentEntryPreview | None


class CommentTaskSummariesResult(BaseModel):
    summaries: list[CommentTaskSummary]


class CommentEntriesListArgs(BaseModel):
    """Comments numbered below ``before``; the newest comments when omitted."""

    thread_id: str
    before: int | None = None
    limit: int = 50


class CommentEntriesListResult(BaseModel):
    thread_id: str
    entries: list[CommentEntry] = []
    before: int | None = None


class CommentThreadOpenArgs(BaseModel):
    """Open a thread about ``subject``.

    ``recipients`` is the caller's explicit initial selection (for example a
    copy of a project default made by the caller); never a live alias.
    ``expect_project_id`` is the project the caller showed the subject in:
    when given, the open is refused, before anything is written, unless the
    project derived from the stored subject in the open's own transaction is
    exactly that project. It never sets the thread's project.
    """

    model_config = ConfigDict(extra="forbid")

    subject: dict[str, Any]
    title: str | None = None
    recipients: list[CommentRecipientIdentity] = []
    expect_project_id: str | None = None


class CommentLocalAuthor(BaseModel):
    """The local user writing a comment. No ``type``: local comments are user-authored."""

    model_config = ConfigDict(extra="forbid")

    id: str = "user"
    label: str = "User"


class CommentEntryAppendArgs(BaseModel):
    """Append a locally typed comment: ``kind`` is ``note``, ``ask`` or ``system``.

    Extra fields (an author ``type``, a ``source``, relay ids) are refused:
    this verb cannot record agent authorship or a relayed comment.
    """

    model_config = ConfigDict(extra="forbid")

    thread_id: str
    kind: str
    body: str
    author: CommentLocalAuthor = CommentLocalAuthor()
    #: Metadata revision 1 (``{"v": 1, "mentions": [...]}``); omitted means empty.
    metadata: dict[str, Any] | None = None


THREAD_REF_PATTERN = r"^(?:[TD]-[1-9][0-9]*/)?TH-[1-9][0-9]*$"


class CommentAgentReplyArgs(BaseModel):
    """An attributed agent reply on a task, decision, or file discussion."""

    model_config = ConfigDict(extra="forbid")

    ref: StrictStr = Field(pattern=THREAD_REF_PATTERN, max_length=64)
    body: StrictStr = Field(max_length=8000)
    who: StrictStr = Field(min_length=1, max_length=120)
    expected_profile_binding: StrictStr = Field(pattern=r"^pb1:[0-9a-f]{64}$", min_length=68, max_length=68)


class CommentThreadResolveArgs(BaseModel):
    """Resolve one discussion by reference (T-n/TH-m, D-n/TH-m, or bare TH-m)."""

    model_config = ConfigDict(extra="forbid")

    ref: StrictStr = Field(pattern=THREAD_REF_PATTERN, max_length=64)


class CommentThreadResolveResult(BaseModel):
    thread: CommentThread
    location: dict[str, Any] | None = None


class CommentThreadStateArgs(BaseModel):
    thread_id: str


class CommentRecipientsListArgs(BaseModel):
    thread_id: str
    include_removed: bool = False


class CommentRecipientsListResult(BaseModel):
    thread_id: str
    recipients: list[CommentThreadRecipient] = []
    #: Who replied on the thread, newest first (at most 32, over its newest 500 agent replies).
    repliers: list[CommentReplier] = []


class CommentExpectedMembership(BaseModel):
    """The thread's recipients as the caller proved them: the exact active
    thread-recipient ids and, when known (``None`` otherwise), the exact
    removed ones. The store refuses a write whose thread differs, inside its
    transaction (``comment_membership_changed``)."""

    model_config = ConfigDict(extra="forbid")

    active: list[str] = Field(default_factory=list, max_length=256)
    removed: list[str] | None = Field(default=None, max_length=1024)


class CommentExpectedLink(BaseModel):
    """One runtime link the person chose at the click: its row id and its
    exact identity. The store refuses a write (``comment_link_changed``),
    inside its transaction, unless that id is still the project's current
    link for that identity (a link replaced by another for the same identity
    is not)."""

    model_config = ConfigDict(extra="forbid")

    link_id: str = Field(min_length=1, max_length=256)
    recipient: CommentRecipientIdentity


class CommentRecipientAddArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    thread_id: str
    recipient: CommentRecipientIdentity
    #: Optional precondition: the membership this registration was decided on.
    expected_membership: CommentExpectedMembership | None = Field(default=None, exclude=True)
    #: Optional precondition: the WHOLE chosen set's links (the one added among
    #: them), each still current. A precondition: never dumped.
    expected_links: list[CommentExpectedLink] | None = Field(default=None, exclude=True, max_length=32)


class CommentRecipientRemoveArgs(BaseModel):
    thread_id: str
    recipient_id: str


class CommentAdmittedRecipient(BaseModel):
    """One recipient of a legacy (pre-) admission and its reply capability, as the
    local reply door's stored rows read. Never carries the secret or its digest."""

    snapshot_id: str
    origin: str
    recipient: CommentRecipientIdentity
    label: str
    link_id: str | None = None
    mention_ordinal: int | None = None
    request_id: str
    capability_state: str
    expires_at_ms: int
    credential_path: str
    #: ``present`` or ``unavailable`` (missing, corrupt, unsafe, or bound to
    #: another data home). An unavailable credential is never reminted.
    credential: str


class CommentAdmissionResult(BaseModel):
    entry_id: str
    admitted_at_ms: int
    #: True when this call returned an earlier identical admission unchanged.
    replayed: bool = False
    recipients: list[CommentAdmittedRecipient] = []


class CommentReplyReceipt(BaseModel):
    """The minimal receipt of an accepted local reply (no content)."""

    request_id: str
    reply_entry_id: str
    reply_ref: str
    accepted_at_ms: int


class CommentFileOwnerEndpoint(BaseModel):
    """Exact provider roster identity of a standalone file's agent owner."""

    model_config = ConfigDict(extra="forbid")

    provider_id: str
    gateway_url: str
    agent_id: str
    node: str | None = None


class CommentDeliveryRecipient(BaseModel):
    """One recipient a comment is sent to (its row) and the exact message to hand to Nexus."""

    snapshot_id: str
    recipient: CommentRecipientIdentity
    label: str
    #: The recipient's latest receipt state, or None when none was recorded.
    delivery_state: str | None = None
    #: The compact Action Board message-thread envelope.
    message: str


class CommentEntryAddressRecipient(BaseModel):
    """One agent a comment is addressed to, resolved by the renderer at Send.

    ``recipient`` is the exact identity the renderer sends through: a project runtime link
    ``(project_id, kind, source, target_id)``, or a direct roster agent (``project_id`` empty,
    ``kind`` ``direct-agent:<provider>``). Stored verbatim as data; never resolved or refused here.
    """

    model_config = ConfigDict(extra="forbid")

    recipient: CommentRecipientIdentity
    label: str
    agent_id: str | None = None


class CommentEntryAddressArgs(BaseModel):
    """``comments.entry_address``: record who a saved local comment is sent to (1 to 32
    agents: the owner first, then its @mentions) and return each one's message. Sends nothing,
    freezes nothing and refuses no recipient: Nexus owns delivery."""

    model_config = ConfigDict(extra="forbid")

    entry_id: str
    recipients: list[CommentEntryAddressRecipient] = Field(min_length=1, max_length=32)


class CommentEntryAddressResult(BaseModel):
    entry_id: str
    #: The comment's display alias ``TH-<n>#<m>``.
    entry_ref: str
    #: In request order, one per distinct recipient.
    recipients: list[CommentDeliveryRecipient] = []


class CommentReceiptArgs(BaseModel):
    """``comments.receipt_record``: record the provider's returned delivery
    evidence for one snapshot recipient."""

    model_config = ConfigDict(extra="forbid")

    entry_recipient_id: str
    state: str
    provider_id: str | None = None
    message_id: str | None = None
    detail: str = ""


class CommentFileObserveArgs(BaseModel):
    """``comments.file_observe``: compare a commented file on disk with its
    baseline; on a change, relocate its comments and record one change entry."""

    model_config = ConfigDict(extra="forbid")

    path: str


class CommentFileMoved(BaseModel):
    """One comment a file change moved, edited or drifted."""

    thread_id: str
    thread_ref: str
    state: str
    from_start: int
    from_end: int
    to_start: int
    to_end: int


class CommentFileChange(BaseModel):
    """One observed change of a commented file: when, and a short diff.

    ``changed_at`` is the file's modification time when known, else when
    Lens noticed. ``author`` is set only when actually known (never guessed).
    """

    id: str
    ref: str
    path: str
    changed_at: int
    recorded_at: int
    author: str | None = None
    added: int
    removed: int
    diff: str
    truncated: bool = False
    moved: list[CommentFileMoved] = []


class CommentFileObserveResult(BaseModel):
    path: str
    #: The file has comment threads (only then is it compared or remembered).
    tracked: bool
    exists: bool
    changed: bool
    #: The project whose folder holds the file, when one does.
    project_id: str | None = None
    change: CommentFileChange | None = None


class CommentFileChangesListArgs(BaseModel):
    """Change entries of one file, newest first; ``before`` is an ``FC`` number."""

    model_config = ConfigDict(extra="forbid")

    path: str
    limit: int = 20
    before: int | None = None


class CommentFileChangesListResult(BaseModel):
    path: str
    changes: list[CommentFileChange] = []
    before: int | None = None


class CommentFileOwner(BaseModel):
    """Synthetic comment-routing owner of a file: a linked/named agent or a human (e.g. Operator)."""

    model_config = ConfigDict(extra="forbid")

    kind: str
    id: str
    label: str
    recipient: CommentRecipientIdentity | None = None
    direct: CommentFileOwnerEndpoint | None = None


class CommentFileOwnerGetArgs(BaseModel):
    """``comments.file_owner_get``: read a file's synthetic owner from Lens's store."""

    model_config = ConfigDict(extra="forbid")

    path: str


class CommentFileOwnerSetArgs(BaseModel):
    """``comments.file_owner_set``: assign or clear a file's synthetic owner in Lens SQLite.

    Never reads or writes the file on disk.
    """

    model_config = ConfigDict(extra="forbid")

    path: str
    owner: CommentFileOwner | None = None


class CommentFileLastWriter(BaseModel):
    """Tier-1 lookup of the session that most recently wrote or edited a file."""

    session_id: str
    agent_id: str | None = None
    agent_name: str | None = None
    project_id: str | None = None


class CommentFileOwnerResult(BaseModel):
    path: str
    #: Always ``record`` (stored in Lens SQLite; files on disk are never mutated).
    storage_kind: str = "record"
    owner: CommentFileOwner | None = None
    #: ``record`` | ``mockup_owner`` | ``none``.
    source: str
    project_id: str | None = None
    #: ``True`` only when an explicit ``owner_kind = 'none'`` tombstone is stored.
    explicitly_cleared: bool = False
    last_writer: CommentFileLastWriter | None = None


class CommentFileUnsentListArgs(BaseModel):
    """``comments.file_unsent_list``: enumerate all unsent open local user comments for a file."""

    model_config = ConfigDict(extra="forbid")

    path: str
    limit: int = Field(default=200, ge=1, le=200)


class CommentFileUnsentItem(BaseModel):
    thread: CommentThread
    entry: CommentEntry


class CommentFileUnsentListResult(BaseModel):
    path: str
    items: list[CommentFileUnsentItem] = []
