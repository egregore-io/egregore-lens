"""Comment thread wire shapes (core ``comments`` domain).

A comment thread hangs off a typed SUBJECT (a task, a range of a file, later
other kinds). Its comments are append-only. Its recipients are an explicit
selection stored on the thread. Delivery (not built) is shaped as a frozen
per-comment recipient snapshot plus append-only receipts per snapshot row.
Storing or listing a thread never reads files, sends messages or edits
anything.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict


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
    thread_recipient_id: str
    recipient: CommentRecipientIdentity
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
    ``author.type == "user"``) or ``relay`` (arrived through a provider;
    carries ``relay``). ``recipients`` is the frozen delivery snapshot,
    empty until the comment is admitted for sending.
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
    """One thread recipient admitted for a comment, with resolved evidence."""

    thread_recipient_id: str
    agent_id: str | None = None
    session_id: str | None = None


class CommentAdmissionArgs(BaseModel):
    """Freeze a comment's recipient snapshot (send-side; not a wire verb)."""

    entry_id: str
    recipients: list[CommentAdmissionRecipient]


class CommentReceiptArgs(BaseModel):
    """Record delivery evidence for one snapshot recipient (send-side; not a wire verb)."""

    entry_recipient_id: str
    state: str
    provider_id: str | None = None
    message_id: str | None = None
    detail: str = ""
