"""Comment thread wire shapes (core ``comments`` domain).

A comment thread hangs off a typed SUBJECT (a task, a range of a file, later
other kinds). Its comments are append-only. Its recipients are an explicit
selection stored on the thread. Delivery is a frozen per-comment recipient
snapshot (admitted under the host's authority, one reply capability per
recipient) plus append-only receipts per snapshot row; the backend never sends
anything itself. Storing or listing a thread never reads files, sends
messages or edits anything.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field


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
    """A recipient frozen into one comment's delivery snapshot at send admission.

    Copied from the thread recipient at that moment, with the agent/session
    evidence the sender resolved. Later thread recipient changes never touch it.
    """

    id: str
    #: ``thread`` (a thread recipient) or ``mention`` (comment-only).
    origin: str = "thread"
    thread_recipient_id: str | None = None
    mention_ordinal: int | None = None
    #: The project runtime link a mention matched at admission.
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
    carries ``relay``) or ``local_reply_door`` (a valid local reply capability
    presented by a same-user peer under this data home: the author is the
    capability's captured recipient, never caller-supplied, and this is not
    broker-authenticated proof of authorship). ``recipients`` is the frozen
    delivery snapshot, empty until the comment is admitted for sending.
    ``metadata`` is the comment's immutable v1 metadata (legacy comments read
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


class CommentThread(BaseModel):
    """A comment thread about one subject.

    ``id`` is the immutable primary id; ``ref`` (``TH-<n>``) is a display
    alias unique within this Lens data root only. ``subject`` is the stored,
    versioned subject object (``{kind, v, ...}``); ``subject_key`` is its
    canonical lookup key. ``project_id`` is derived from the subject when it
    has one, at creation, and never changes. ``subject_ref`` is the task's
    ``T-<n>`` for task subjects.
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
    entry_count: int = 0


class CommentThreadPage(BaseModel):
    """A thread with its newest comments, oldest first.

    ``entries_before`` is the comment number to pass as ``before`` to
    ``comments.entries_list`` for older comments, or ``None``.
    """

    thread: CommentThread
    entries: list[CommentEntry] = []
    entries_before: int | None = None


class CommentThreadsListArgs(BaseModel):
    """Threads newest first, by subject and/or project; at least one filter.

    ``subject`` names the subject's key fields only: ``{kind: "task",
    taskId}`` or ``{kind: "file_range", projectId?, path}``.
    ``threads_before`` (a ``TH`` number, exclusive) pages older threads.
    """

    subject: dict[str, Any] | None = None
    project_id: str | None = None
    entry_limit: int = 20
    thread_limit: int = 20
    threads_before: int | None = None


class CommentThreadsListResult(BaseModel):
    threads: list[CommentThreadPage] = []
    threads_before: int | None = None


class CommentTaskSummariesArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_ids: list[str] = Field(min_length=1, max_length=200)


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
    """

    model_config = ConfigDict(extra="forbid")

    subject: dict[str, Any]
    title: str | None = None
    recipients: list[CommentRecipientIdentity] = []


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
    #: Metadata v1 (``{"v": 1, "mentions": [...]}``); omitted means empty.
    metadata: dict[str, Any] | None = None


class CommentThreadStateArgs(BaseModel):
    thread_id: str


class CommentRecipientsListArgs(BaseModel):
    thread_id: str
    include_removed: bool = False


class CommentRecipientsListResult(BaseModel):
    thread_id: str
    recipients: list[CommentThreadRecipient] = []


class CommentRecipientAddArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    thread_id: str
    recipient: CommentRecipientIdentity


class CommentRecipientRemoveArgs(BaseModel):
    thread_id: str
    recipient_id: str


class CommentAdmissionRecipient(BaseModel):
    """One default (thread) recipient admitted for a comment, with its frozen
    label and resolved evidence."""

    model_config = ConfigDict(extra="forbid")

    thread_recipient_id: str
    label: str
    agent_id: str | None = None
    session_id: str | None = None


class CommentMentionEvidence(BaseModel):
    """Resolved evidence for the comment's mention at ``ordinal`` (1-based)."""

    model_config = ConfigDict(extra="forbid")

    ordinal: int
    agent_id: str | None = None
    session_id: str | None = None


class CommentAdmissionArgs(BaseModel):
    """Freeze a comment's recipient snapshot (send-side; not a wire verb).

    The snapshot is the defaults plus the comment's mentions, deduplicated.
    """

    model_config = ConfigDict(extra="forbid")

    entry_id: str
    recipients: list[CommentAdmissionRecipient] = []
    mentions: list[CommentMentionEvidence] = []


class CommentAdmittedRecipient(BaseModel):
    """One admitted recipient and its reply capability. Never carries the
    secret or its digest."""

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


class CommentEntryAdmitRecipient(BaseModel):
    """One active thread recipient to admit, with the label replies are filed under."""

    model_config = ConfigDict(extra="forbid")

    thread_recipient_id: str
    label: str


class CommentEntryAdmitArgs(BaseModel):
    """``comments.entry_admit``: admit a saved local comment for delivery to
    1 to 32 explicit thread recipients, under the host's own authority (the
    caller supplies no authority, evidence or mention fields)."""

    model_config = ConfigDict(extra="forbid")

    entry_id: str
    recipients: list[CommentEntryAdmitRecipient] = Field(min_length=1, max_length=32)


class CommentDeliveryRecipient(BaseModel):
    """One admitted recipient: its capability state, latest receipt and the
    exact message to send it. Never the secret, its digest or its path."""

    snapshot_id: str
    recipient: CommentRecipientIdentity
    label: str
    request_id: str
    capability_state: str
    expires_at_ms: int
    #: ``present`` or ``unavailable``: a reply cannot be accepted without it.
    credential: str
    #: True only while the reply key can answer: ``issued``, not expired and
    #: its credential present. The renderer sends the message only then.
    reply_ready: bool = False
    #: The recipient's latest receipt state, or None when none was recorded.
    delivery_state: str | None = None
    #: Plain text: the task, the comment and the exact reply command.
    message: str


class CommentEntryAdmitResult(BaseModel):
    entry_id: str
    #: The comment's display alias ``TH-<n>#<m>``.
    entry_ref: str
    #: True when an identical earlier admission was returned unchanged.
    replayed: bool = False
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
