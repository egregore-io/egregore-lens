"""Core comment threads: storage verbs.

Non-rebuildable product data in the Lens store (see
``lens.stores.comment_threads_schema``). A thread is about one typed subject
(``lens.domains.comments.subjects``). Membership (thread -> subject task or
decision, comment -> thread, snapshot -> comment) is checked in code inside
each write transaction; the store enforces no foreign keys.

Rules:

- Comments are append-only: body and authorship never change, no verb edits
  or deletes one, and a storage trigger refuses ``UPDATE``.
- The local append verb records only comments typed in this Lens:
  ``note``/``ask`` (and ``system``), user-authored, ``source == "local_user"``.
  Agent ``reply`` comments use the relay storage shape. The board script
  has its own local provider namespace, exposed to readers as ``local_script``.
- Recipients are an explicit selection stored on the thread (a caller may
  copy a default in at open; never a live alias). Removal is a tombstone.
- Admission freezes each comment's deduplicated recipients and their agent/session
  evidence. Later recipient changes never rewrite earlier snapshots. Each snapshot row has its own append-only
  receipts (``not_sent``, ``accepted_by_bus``, ``failed``, ``unknown``).
- Storing or listing a thread never reads a file, sends a message or edits
  anything. A thread's subject and project never change, so moving a task
  never touches its threads.

Writes announce ``{threadId, subjectKind, subjectKey, change, entryId?,
recipientId?}``. A ticket or decision discussion's change is queued as
``thread.changed`` on the board lane inside the write transaction (T-1170
B3, ``board_lane.stage_thread``); any other subject's is emitted as
``comment_threads_changed`` after commit.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.comments.subjects import subject_filter, validate_subject
from lens.domains.comments.summary_types import (
    DecisionDiscussionSummaries,
    DecisionDiscussionSummary,
    OnlyCommentThread,
    TaskDiscussionSummaries,
    TaskDiscussionSummary,
)
from lens.domains.projects._helpers import _project_ms, _validate_project_id
from lens.domains.projects.action_board_rules import (
    entity_id,
    has_control_character,
    multiline_text,
    single_line_text,
)
from lens.domains.comments.availability import require_available
from lens.domains.comments.file_threads import insert_anchor, project_for_path, with_file_anchors
from lens.domains.comments.metadata import canonical_json, parse_stored as parse_stored_metadata
from lens.domains.comments.metadata import validate_v1 as validate_metadata
from lens.domains.projects import board_lane
from lens.domains.projects.action_items import _read_connection, _write_transaction
from lens.schemas import (
    CommentAdmissionArgs,
    CommentAdmissionResult,
    CommentAuthor,
    CommentDecisionSummariesArgs,
    CommentEntriesListArgs,
    CommentEntriesListResult,
    CommentEntry,
    CommentEntryAppendArgs,
    CommentEntryPreview,
    CommentEntryRecipient,
    CommentLastSent,
    CommentReceipt,
    CommentReceiptArgs,
    CommentRecipientAddArgs,
    CommentRecipientIdentity,
    CommentRecipientRemoveArgs,
    CommentRecipientsListArgs,
    CommentRecipientsListResult,
    CommentReplier,
    CommentRelayRef,
    CommentTaskSummariesArgs,
    CommentThread,
    CommentThreadOpenArgs,
    CommentThreadPage,
    CommentThreadRecipient,
    CommentThreadsListArgs,
    CommentThreadsListResult,
    CommentThreadStateArgs,
)
from lens.stores import comment_lifecycle as lifecycle
from lens.stores.blocking import run_blocking
from lens.stores.comment_replies import SCRIPT_PROVIDER_ID

if TYPE_CHECKING:
    from pytauri import AppHandle

_CHANGE_CHANNEL = "comment_threads_changed"
_TITLE_MAX = 200
_BODY_MAX = 8000
_AUTHOR_ID_MAX = 128
_AUTHOR_LABEL_MAX = 120
_LOCAL_KINDS = ("note", "ask", "system")
_DELIVERABLE_KINDS = ("note", "ask")
_RECEIPT_STATES = ("not_sent", "accepted_by_bus", "failed", "unknown")
_TOKEN = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
_LOCATOR_MAX = 512
_EVIDENCE_MAX = 256
_MESSAGE_ID_MAX = 256
_DETAIL_MAX = 1000
_ACTIVE_RECIPIENTS_MAX = 32
_RECIPIENT_ROWS_MAX = 256
_ENTRY_LIMIT_MAX = 100
_THREAD_LIMIT_MAX = 50
_ENTRIES_PAGE_MAX = 200

_THREAD_COLUMNS = (
    "t.id, t.ref_number, t.subject_kind, t.subject_key, t.subject_json, t.project_id, "
    "t.title, t.state, t.created_at, t.closed_at, "
    "(SELECT COUNT(*) FROM comment_entries e WHERE e.thread_id = t.id), "
    "CASE WHEN t.subject_kind = 'task' "
    "THEN (SELECT i.ref_number FROM action_items i WHERE i.id = t.subject_key) "
    "WHEN t.subject_kind = 'decision' "
    "THEN (SELECT d.ref_number FROM action_decisions d WHERE d.id = t.subject_key) END, "
    "(SELECT c.reason FROM comment_thread_closures c WHERE c.thread_id = t.id)"
)
#: The display alias prefix of a subject whose record has a ``ref_number``.
_SUBJECT_REF_PREFIX = {"task": "T", "decision": "D"}
_ENTRY_COLUMNS = (
    "id, thread_id, number, kind, author_type, author_id, author_label, source, "
    "relay_provider_id, relay_message_id, body, created_at"
)
#: Read shape of a comment: the v1 columns plus the v2 metadata and reply fields.
_ENTRY_READ_COLUMNS = _ENTRY_COLUMNS + ", metadata_json, reply_to_entry_id, reply_capability_id"
_RECIPIENT_COLUMNS = "id, thread_id, project_id, kind, source, target_id, added_at, removed_at"
_SNAPSHOT_COLUMNS = (
    "id, entry_id, thread_recipient_id, project_id, kind, source, target_id, "
    "agent_id, session_id, admitted_at"
)
_SNAPSHOT_READ_COLUMNS = _SNAPSHOT_COLUMNS + ", origin, mention_ordinal, link_id, label"
#: At most this many recipients in one comment's effective snapshot.
_ADMISSION_MAX = 32
_RECEIPT_COLUMNS = (
    "id, entry_recipient_id, number, state, provider_id, message_id, detail, recorded_at"
)


class CommentAdmissionRefused(RuntimeError):
    """An admission refused with a C39 code (``frozen`` or ``historical``)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def capabilities() -> Any:
    """The capabilities module (imported late: it imports this one)."""
    from lens.domains.comments import capabilities as module

    return module


class CommentMembershipChanged(RuntimeError):
    """Who a thread goes to changed since the caller read it (explicit-choice
    successor 3, Bravo 2026-11-24). Raised inside the write transaction, before
    any mutation or event: nothing is added or admitted."""

    code = "comment_membership_changed"

    def __init__(self, thread_id: str) -> None:
        super().__init__(
            f"{self.code}: who comment thread {thread_id} goes to changed since it was read; "
            "nothing was added or admitted"
        )


def require_membership(conn: Any, thread_id: str, expected: Any) -> None:
    """The thread's recipient rows are exactly ``expected`` (its active ids
    and, when given, its removed ids), checked in the caller's transaction."""
    if expected is None:
        return
    rows = conn.execute(
        "SELECT id, removed_at FROM comment_thread_recipients WHERE thread_id = ? AND project_id <> ''",
        (thread_id,),
    ).fetchall()
    active = sorted(str(row[0]) for row in rows if row[1] is None)
    if active != sorted(set(expected.active)):
        raise CommentMembershipChanged(thread_id)
    if expected.removed is not None:
        removed = sorted(str(row[0]) for row in rows if row[1] is not None)
        if removed != sorted(set(expected.removed)):
            raise CommentMembershipChanged(thread_id)


class CommentLinkChanged(RuntimeError):
    """A link the person chose is no longer the project's current link for
    its identity, or a written row has no chosen link (explicit-choice
    successor 4, Bravo 2026-11-24). Raised inside the write transaction, before
    any mutation or event: nothing is added or admitted, and no other link
    is frozen in its place."""

    code = "comment_link_changed"

    def __init__(self, detail: str) -> None:
        super().__init__(f"{self.code}: {detail}; nothing was added or admitted")


def require_links(
    conn: Any,
    project_id: str | None,
    expected: Any,
    covering: list[tuple[str, ...]],
) -> None:
    """Every chosen link (``expected``) is still the project's CURRENT link
    for its exact identity, and every identity in ``covering`` (the rows this
    write adds or admits) is one of them; checked in the caller's
    transaction. ``None``: no precondition."""
    if expected is None:
        return
    proved: dict[tuple[str, ...], str] = {}
    for proof in expected:
        identity = _recipient_identity(proof.recipient)
        if project_id is not None and identity[0] != project_id:
            raise CommentLinkChanged("a chosen link is not of the thread's project")
        if _current_link(conn, list(identity)) != proof.link_id:
            raise CommentLinkChanged(f"link {proof.link_id} is no longer the project's link for that agent")
        proved[tuple(identity)] = proof.link_id
    for identity in covering:
        if tuple(identity) not in proved:
            raise CommentLinkChanged("a recipient has no chosen link")


class CommentSubjectHasThreadsError(RuntimeError):
    """Deleting a subject that has comment threads needs explicit consent."""

    code = "subject_has_comment_threads"

    def __init__(self, subject_label: str, thread_count: int) -> None:
        self.thread_count = thread_count
        noun = "comment thread" if thread_count == 1 else "comment threads"
        super().__init__(
            f"{subject_label} has {thread_count} {noun}; "
            "pass delete_threads to delete them with it"
        )


# ---------------------------------------------------------------------------
# Row mapping
# ---------------------------------------------------------------------------

def thread_ref(ref_number: Any) -> str:
    return f"TH-{int(ref_number)}"


@contextmanager
def _comment_write() -> Iterator[Any]:
    """A write transaction on an available comment store (selective degradation)."""
    with _write_transaction() as conn:
        require_available(conn)
        yield conn


@contextmanager
def _comment_read() -> Iterator[Any]:
    with _read_connection() as conn:
        require_available(conn)
        yield conn


def _thread_from_row(row: Any) -> CommentThread:
    (
        thread_id, ref_number, subject_kind, subject_key, subject_json, project_id,
        title, state, created_at, closed_at, entry_count, subject_number, closed_reason,
    ) = row
    try:
        subject = json.loads(str(subject_json))
    except ValueError:
        subject = {}
    prefix = _SUBJECT_REF_PREFIX.get(str(subject_kind))
    return CommentThread(
        id=str(thread_id),
        ref=thread_ref(ref_number),
        subject_kind=str(subject_kind),
        subject_key=str(subject_key),
        subject=subject if isinstance(subject, dict) else {},
        subject_ref=None if subject_number is None or prefix is None else f"{prefix}-{int(subject_number)}",
        project_id=None if project_id is None else str(project_id),
        title=None if title is None else str(title),
        state=str(state),
        created_at=_project_ms(created_at),
        closed_at=None if closed_at is None else _project_ms(closed_at),
        closed_reason=None if closed_reason is None or state != "closed" else str(closed_reason),
        entry_count=int(entry_count),
    )


def _identity(project_id: Any, kind: Any, source: Any, target_id: Any) -> CommentRecipientIdentity:
    return CommentRecipientIdentity(
        project_id=str(project_id), kind=str(kind), source=str(source), target_id=str(target_id)
    )


def _recipient_from_row(row: Any) -> CommentThreadRecipient:
    recipient_id, thread_id, project_id, kind, source, target_id, added_at, removed_at = row
    return CommentThreadRecipient(
        id=str(recipient_id),
        thread_id=str(thread_id),
        recipient=_identity(project_id, kind, source, target_id),
        added_at=_project_ms(added_at),
        removed_at=None if removed_at is None else _project_ms(removed_at),
    )


def _receipt_from_row(row: Any) -> CommentReceipt:
    receipt_id, entry_recipient_id, _number, state, provider_id, message_id, detail, recorded_at = row
    return CommentReceipt(
        id=str(receipt_id),
        entry_recipient_id=str(entry_recipient_id),
        state=str(state),
        provider_id=None if provider_id is None else str(provider_id),
        message_id=None if message_id is None else str(message_id),
        detail=str(detail or ""),
        recorded_at=_project_ms(recorded_at),
    )


_SQL_IN_CHUNK = 400


def _has_superseded_table(conn: Any) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'comment_superseded_snapshots' LIMIT 1"
        ).fetchone()
        is not None
    )


def _snapshots(conn: Any, entry_ids: list[str]) -> dict[str, list[CommentEntryRecipient]]:
    """Each comment's active frozen recipient snapshots with their latest receipt.

    Snapshots explicitly superseded while unsettled stay in ``comment_entry_recipients``
    so late receipts still record cleanly; they are hidden from the active set UNLESS
    they later receive an ``accepted_by_bus`` receipt, in which case they surface again.
    """
    if not entry_ids:
        return {}
    has_sup = _has_superseded_table(conn)
    rows: list[Any] = []
    for start in range(0, len(entry_ids), _SQL_IN_CHUNK):
        chunk = entry_ids[start : start + _SQL_IN_CHUNK]
        marks = ", ".join("?" for _ in chunk)
        if has_sup:
            rows.extend(
                conn.execute(
                    f"SELECT {_SNAPSHOT_READ_COLUMNS} FROM comment_entry_recipients s"
                    f" WHERE s.entry_id IN ({marks})"
                    " AND ("
                    "   NOT EXISTS (SELECT 1 FROM comment_superseded_snapshots sup WHERE sup.entry_recipient_id = s.id)"
                    "   OR EXISTS (SELECT 1 FROM comment_entry_receipts r WHERE r.entry_recipient_id = s.id AND r.state = 'accepted_by_bus')"
                    " )"
                    " ORDER BY s.admitted_at, s.rowid",
                    chunk,
                ).fetchall()
            )
        else:
            rows.extend(
                conn.execute(
                    f"SELECT {_SNAPSHOT_READ_COLUMNS} FROM comment_entry_recipients"
                    f" WHERE entry_id IN ({marks}) ORDER BY admitted_at, rowid",
                    chunk,
                ).fetchall()
            )
    snapshot_ids = [str(row[0]) for row in rows]
    latest: dict[str, CommentReceipt] = {}
    if snapshot_ids:
        prefixed = ", ".join(f"r.{name.strip()}" for name in _RECEIPT_COLUMNS.split(","))
        for start in range(0, len(snapshot_ids), _SQL_IN_CHUNK):
            chunk = snapshot_ids[start : start + _SQL_IN_CHUNK]
            marks = ", ".join("?" for _ in chunk)
            for receipt_row in conn.execute(
                f"""
                SELECT {prefixed} FROM comment_entry_receipts r
                JOIN (
                    SELECT entry_recipient_id, MAX(number) AS number
                    FROM comment_entry_receipts
                    WHERE entry_recipient_id IN ({marks})
                    GROUP BY entry_recipient_id
                ) m ON m.entry_recipient_id = r.entry_recipient_id AND m.number = r.number
                """,
                chunk,
            ).fetchall():
                latest[str(receipt_row[1])] = _receipt_from_row(receipt_row)
    out: dict[str, list[CommentEntryRecipient]] = {}
    for row in rows:
        (
            snapshot_id, entry_id, thread_recipient_id, project_id, kind, source,
            target_id, agent_id, session_id, admitted_at, origin, mention_ordinal, link_id, label,
        ) = row
        out.setdefault(str(entry_id), []).append(
            CommentEntryRecipient(
                id=str(snapshot_id),
                origin=str(origin),
                thread_recipient_id=None if thread_recipient_id is None else str(thread_recipient_id),
                mention_ordinal=None if mention_ordinal is None else int(mention_ordinal),
                link_id=None if link_id is None else str(link_id),
                label=None if label is None else str(label),
                recipient=_identity(project_id, kind, source, target_id),
                agent_id=None if agent_id is None else str(agent_id),
                session_id=None if session_id is None else str(session_id),
                admitted_at=_project_ms(admitted_at),
                delivery=latest.get(str(snapshot_id)),
            )
        )
    return out


def _provenance(
    entry_id: str, source: str, provider_id: str | None, message_id: str | None,
) -> tuple[str, CommentRelayRef | None]:
    if source == "relay" and provider_id == SCRIPT_PROVIDER_ID and message_id == entry_id:
        return "local_script", None
    if provider_id is not None and message_id is not None:
        return source, CommentRelayRef(provider_id=provider_id, message_id=message_id)
    return source, None


def _entries_from_rows(
    conn: Any,
    rows: list[Any],
    thread: CommentThread,
    snapshots: dict[str, list[CommentEntryRecipient]] | None = None,
) -> list[CommentEntry]:
    if snapshots is None:
        snapshots = _snapshots(conn, [str(row[0]) for row in rows])
    entries = []
    for row in rows:
        (
            entry_id, thread_id, number, kind, author_type, author_id, author_label,
            source, relay_provider_id, relay_message_id, body, created_at,
            metadata_json, reply_to_entry_id, reply_capability_id,
        ) = row
        source, relay = _provenance(entry_id, source, relay_provider_id, relay_message_id)
        entries.append(
            CommentEntry(
                id=str(entry_id),
                ref=f"{thread.ref}#{int(number)}",
                thread_id=str(thread_id),
                number=int(number),
                kind=str(kind),
                author=CommentAuthor(type=str(author_type), id=str(author_id), label=str(author_label)),
                source=str(source),
                relay=relay,
                body=str(body),
                created_at=_project_ms(created_at),
                metadata=parse_stored_metadata(metadata_json),
                reply_to_entry_id=None if reply_to_entry_id is None else str(reply_to_entry_id),
                reply_capability_id=None if reply_capability_id is None else str(reply_capability_id),
                recipients=snapshots.get(str(entry_id), []),
            )
        )
    return entries


def _read_thread(conn: Any, thread_id: str) -> CommentThread | None:
    row = conn.execute(
        f"SELECT {_THREAD_COLUMNS} FROM comment_threads t WHERE t.id = ?",
        (thread_id,),
    ).fetchone()
    if row is None:
        return None
    thread = _thread_from_row(row)
    return with_file_anchors(conn, [thread])[0] if thread.subject_kind == "file" else thread


def _thread_label(thread: CommentThread) -> str:
    """``T-12/TH-3`` (``TH-3`` when the subject has no alias)."""
    return f"{thread.subject_ref}/{thread.ref}" if thread.subject_ref else thread.ref


def _require_thread(conn: Any, thread_id: str) -> CommentThread:
    thread = _read_thread(conn, thread_id)
    if thread is None:
        raise RuntimeError(f"comment thread not found: {thread_id}")
    return thread


def _require_decision(conn: Any, thread: CommentThread) -> None:
    """A decision thread's decision still exists, in the caller's write transaction.

    Decisions have no delete verb, so their threads are never deleted with
    them (as a task's are); a thread whose decision is gone takes no new
    comment and sends nothing.
    """
    if thread.subject_kind == "decision" and conn.execute(
        "SELECT 1 FROM action_decisions WHERE id = ?", (thread.subject_key,)
    ).fetchone() is None:
        raise RuntimeError(f"action decision not found: {thread.subject_key}")


def _entry_page(
    conn: Any, thread: CommentThread, before: int | None, limit: int
) -> tuple[list[CommentEntry], int | None]:
    """The ``limit`` newest comments numbered below ``before``, oldest first."""
    rows = conn.execute(
        f"""
        SELECT {_ENTRY_READ_COLUMNS} FROM comment_entries
        WHERE thread_id = ? AND (? IS NULL OR number < ?)
        ORDER BY number DESC
        LIMIT ?
        """,
        (thread.id, before, before, limit + 1),
    ).fetchall()
    more = len(rows) > limit
    entries = _entries_from_rows(conn, list(reversed(rows[:limit])), thread)
    return entries, (entries[0].number if more and entries else None)


def _read_entry(conn: Any, thread: CommentThread, number: int) -> CommentEntry | None:
    row = conn.execute(
        f"SELECT {_ENTRY_READ_COLUMNS} FROM comment_entries WHERE thread_id = ? AND number = ?",
        (thread.id, number),
    ).fetchone()
    return None if row is None else _entries_from_rows(conn, [row], thread)[0]


def read_thread_by_ref_number(conn: Any, ref_number: int) -> CommentThread | None:
    require_available(conn)
    row = conn.execute(
        f"SELECT {_THREAD_COLUMNS} FROM comment_threads t WHERE t.ref_number = ?",
        (ref_number,),
    ).fetchone()
    return None if row is None else _thread_from_row(row)


def read_entry_by_number(conn: Any, thread: CommentThread, number: int) -> CommentEntry | None:
    return _read_entry(conn, thread, number)


# ---------------------------------------------------------------------------
# Input rules
# ---------------------------------------------------------------------------

def _bounded_int(value: int, label: str, high: int) -> int:
    if not 1 <= int(value) <= high:
        raise RuntimeError(f"{label} must be between 1 and {high}")
    return int(value)


def _cursor(value: int | None, label: str) -> int | None:
    if value is None:
        return None
    if int(value) < 1:
        raise RuntimeError(f"{label} must be a positive number")
    return int(value)


def _locator(value: Any, label: str) -> str:
    text = value if isinstance(value, str) else ""
    if not text.strip():
        raise RuntimeError(f"{label} cannot be empty")
    if len(text) > _LOCATOR_MAX:
        raise RuntimeError(f"{label} exceeds {_LOCATOR_MAX} characters")
    if has_control_character(text):
        raise RuntimeError(f"{label} contains control characters")
    return text


def _recipient_identity(value: CommentRecipientIdentity) -> tuple[str, str, str, str]:
    """Shape-only check of an opaque runtime-link identity (never resolved)."""
    project_id = _validate_project_id(value.project_id)
    if not _TOKEN.fullmatch(value.kind):
        raise RuntimeError("invalid recipient kind")
    return (
        project_id,
        value.kind,
        _locator(value.source, "recipient source"),
        _locator(value.target_id, "recipient target_id"),
    )


def _optional_evidence(value: str | None, label: str) -> str | None:
    if value is None:
        return None
    return single_line_text(value, label, max_len=_EVIDENCE_MAX, required=True)


def _export_review_thread(thread: CommentThread) -> None:
    if thread.subject_kind == "file_mark":
        from lens.stores.file_reviews import export_sidecar
        with _comment_write() as conn:
            export_sidecar(conn, thread.subject_key)


def _event(thread: CommentThread, change: str, **extra: Any) -> dict[str, Any]:
    return {
        "threadId": thread.id,
        "subjectKind": thread.subject_kind,
        "subjectKey": thread.subject_key,
        "change": change,
        **extra,
    }


def _stage_change(conn: Any, thread: CommentThread, change: str, **extra: Any) -> dict[str, Any] | None:
    """In the write transaction: a ticket or decision discussion's change is
    queued on the board lane and commits with the write; any other subject's
    payload is returned for ``_notify`` to emit after commit."""
    payload = _event(thread, change, **extra)
    return None if board_lane.stage_thread(conn, payload) else payload


def _notify(app_handle: "AppHandle", notice: dict[str, Any] | None) -> None:
    """After commit: the notice ``_stage_change`` left for a non-board subject."""
    if notice is not None:
        emit_change(app_handle, _CHANGE_CHANNEL, notice)


def _insert_recipient(conn: Any, thread_id: str, identity: tuple[str, str, str, str], now: float) -> str | None:
    """Add an active recipient; returns its id, or None if it was already active."""
    existing = conn.execute(
        """
        SELECT id FROM comment_thread_recipients
        WHERE thread_id = ? AND project_id = ? AND kind = ? AND source = ? AND target_id = ?
          AND removed_at IS NULL
        """,
        (thread_id, *identity),
    ).fetchone()
    if existing is not None:
        return None
    (active, total) = conn.execute(
        """
        SELECT COUNT(*) FILTER (WHERE removed_at IS NULL), COUNT(*)
        FROM comment_thread_recipients WHERE thread_id = ? AND project_id <> ''
        """,
        (thread_id,),
    ).fetchone()
    if int(active) >= _ACTIVE_RECIPIENTS_MAX:
        raise RuntimeError(f"a comment thread has at most {_ACTIVE_RECIPIENTS_MAX} recipients")
    if int(total) >= _RECIPIENT_ROWS_MAX:
        raise RuntimeError(f"a comment thread keeps at most {_RECIPIENT_ROWS_MAX} recipient records")
    recipient_id = uuid.uuid4().hex
    conn.execute(
        f"INSERT INTO comment_thread_recipients ({_RECIPIENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
        (recipient_id, thread_id, *identity, now),
    )
    return recipient_id


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------

def latest_entry_id() -> str | None:
    """A single rowid-index seek, skipping store initialization on each poll."""
    from lens.stores.scaffold_cache import UI_CACHE_DB_PATH

    uri = UI_CACHE_DB_PATH.absolute().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as conn:
        require_available(conn)
        row = conn.execute("SELECT id FROM comment_entries ORDER BY rowid DESC LIMIT 1").fetchone()
    return row[0] if row else None


def _subject_summaries(kind: str, ids: list[str]) -> list[dict[str, Any]]:
    """Per subject key of ``kind`` with at least one thread: counts, state,
    the sole thread and the latest entry, in one read snapshot."""
    marks = ", ".join("?" for _ in ids)
    # Count on the (thread_id, number) index, then fetch only the last appended
    # entry per subject. A single snapshot includes closed and still-empty threads.
    with _comment_read() as conn:
        rows = conn.execute(
            f"""
            WITH totals AS (
                SELECT t.subject_key, COUNT(e.rowid) AS count, MAX(e.rowid) AS last_row,
                       MAX(t.state = 'open') AS has_open,
                       COUNT(DISTINCT CASE WHEN t.state = 'open' THEN t.id END) AS open_threads,
                       CASE WHEN MIN(t.ref_number) = MAX(t.ref_number) THEN MIN(t.ref_number) END AS only_ref
                FROM comment_threads t LEFT JOIN comment_entries e ON e.thread_id = t.id
                WHERE t.subject_kind = ? AND t.subject_key IN ({marks})
                GROUP BY t.subject_key
            )
            SELECT totals.subject_key, totals.count, totals.open_threads,
                   COALESCE(t.state, CASE WHEN totals.has_open THEN 'open' ELSE 'closed' END),
                   single_thread.id, single_thread.created_at,
                   e.id, substr(e.body, 1, 160), e.created_at,
                   e.kind, e.author_type, e.author_id, e.author_label, e.source,
                   e.relay_provider_id, e.relay_message_id, e.reply_to_entry_id, e.reply_capability_id
            FROM totals LEFT JOIN comment_entries e ON e.rowid = totals.last_row
            LEFT JOIN comment_threads t ON t.id = e.thread_id
            LEFT JOIN comment_threads single_thread ON single_thread.ref_number = totals.only_ref
            """,
            [kind, *ids],
        ).fetchall()
    summaries = []
    for (key, count, open_threads, state, thread_id, thread_created_at, entry_id, preview, created_at,
         entry_kind, author_type, author_id, label, source, provider_id, message_id, reply_to,
         capability_id) in rows:
        latest = None
        if entry_id is not None:
            source, relay = _provenance(entry_id, source, provider_id, message_id)
            latest = CommentEntryPreview(
                id=entry_id, preview=preview, created_at=_project_ms(created_at), kind=entry_kind,
                author=CommentAuthor(type=author_type, id=author_id, label=label), source=source,
                relay=relay,
                reply_to_entry_id=reply_to, reply_capability_id=capability_id,
            )
        only_thread = None if thread_id is None else OnlyCommentThread(
            id=thread_id, created_at=_project_ms(thread_created_at),
        )
        summaries.append({
            "key": key, "count": count, "open_threads": int(open_threads), "state": state,
            "only_thread": only_thread, "latest": latest,
        })
    return summaries


def comment_task_summaries(body: CommentTaskSummariesArgs) -> TaskDiscussionSummaries:
    ids = [entity_id(task_id, "task id") for task_id in body.task_ids]
    return TaskDiscussionSummaries(summaries=[
        TaskDiscussionSummary(
            task_id=row["key"], count=row["count"], state=row["state"],
            only_thread=row["only_thread"], latest=row["latest"],
        )
        for row in _subject_summaries("task", ids)
    ])


#: At most this many discussed decisions in one project read.
_PROJECT_DECISIONS_MAX = 200


def comment_decision_summaries(body: CommentDecisionSummariesArgs) -> DecisionDiscussionSummaries:
    """A decision's discussions as a task card reads its own, plus its open
    threads, its ``D-<n>`` and its question. By ``project_id``: the project's
    decisions that have a thread, the latest activity first (bounded)."""
    has_more = False
    if body.project_id is not None:
        project_id = _validate_project_id(body.project_id)
        with _comment_read() as conn:
            keys = [str(row[0]) for row in conn.execute(
                """
                SELECT t.subject_key, MAX(COALESCE(e.created_at, t.created_at)) AS active_at
                FROM comment_threads t LEFT JOIN comment_entries e ON e.thread_id = t.id
                WHERE t.subject_kind = 'decision' AND t.project_id = ?
                GROUP BY t.subject_key
                ORDER BY active_at DESC, t.subject_key
                LIMIT ?
                """,
                (project_id, _PROJECT_DECISIONS_MAX + 1),
            ).fetchall()]
        has_more = len(keys) > _PROJECT_DECISIONS_MAX
        ids = keys[:_PROJECT_DECISIONS_MAX]
    else:
        ids = [entity_id(decision_id, "decision id") for decision_id in body.decision_ids or []]
    rows = _subject_summaries("decision", ids) if ids else []
    names: dict[str, tuple[Any, Any]] = {}
    if rows:
        marks = ", ".join("?" for _ in rows)
        with _read_connection() as conn:
            for decision_id, ref_number, title in conn.execute(
                f"SELECT id, ref_number, title FROM action_decisions WHERE id IN ({marks})",
                [row["key"] for row in rows],
            ).fetchall():
                names[str(decision_id)] = (ref_number, title)
    order = {key: index for index, key in enumerate(ids)}
    rows.sort(key=lambda row: order.get(row["key"], len(order)))
    return DecisionDiscussionSummaries(has_more=has_more, summaries=[
        DecisionDiscussionSummary(
            decision_id=row["key"],
            ref=None if row["key"] not in names else f"D-{int(names[row['key']][0])}",
            title=None if row["key"] not in names else str(names[row["key"]][1]),
            count=row["count"], open_threads=row["open_threads"],
            state=row["state"], only_thread=row["only_thread"], latest=row["latest"],
        )
        for row in rows
    ])


def _entry_pages_batch(
    conn: Any, threads: list[CommentThread], entry_limit: int,
) -> dict[str, tuple[list[CommentEntry], int | None]]:
    """Fetch the newest ``entry_limit`` comments for every thread in one window query."""
    if not threads:
        return {}
    thread_ids = [thread.id for thread in threads]
    marks = ", ".join("?" for _ in thread_ids)
    rows = conn.execute(
        f"""
        SELECT {_ENTRY_READ_COLUMNS}
        FROM (
            SELECT {_ENTRY_READ_COLUMNS},
                   ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY number DESC) AS rn
            FROM comment_entries
            WHERE thread_id IN ({marks})
        )
        WHERE rn <= ?
        ORDER BY thread_id, number DESC
        """,
        (*thread_ids, entry_limit + 1),
    ).fetchall()
    rows_by_thread: dict[str, list[Any]] = {}
    for row in rows:
        rows_by_thread.setdefault(str(row[1]), []).append(row)
    kept_by_thread: dict[str, tuple[list[Any], bool]] = {}
    all_entry_ids: list[str] = []
    for thread in threads:
        thread_rows = rows_by_thread.get(thread.id, [])
        more = len(thread_rows) > entry_limit
        kept = list(reversed(thread_rows[:entry_limit]))
        kept_by_thread[thread.id] = (kept, more)
        all_entry_ids.extend(str(row[0]) for row in kept)
    snapshots = _snapshots(conn, all_entry_ids)
    result: dict[str, tuple[list[CommentEntry], int | None]] = {}
    for thread in threads:
        kept, more = kept_by_thread[thread.id]
        entries = _entries_from_rows(conn, kept, thread, snapshots=snapshots)
        result[thread.id] = (entries, (entries[0].number if more and entries else None))
    return result


def _recipients_and_repliers_batch(
    conn: Any, thread_ids: list[str],
) -> tuple[dict[str, list[CommentThreadRecipient]], dict[str, list[CommentReplier]]]:
    """Fetch recipients (including tombstones) and repliers for a page of threads in two queries."""
    recipients_by_thread: dict[str, list[CommentThreadRecipient]] = {tid: [] for tid in thread_ids}
    repliers_by_thread: dict[str, list[CommentReplier]] = {tid: [] for tid in thread_ids}
    if not thread_ids:
        return recipients_by_thread, repliers_by_thread
    marks = ", ".join("?" for _ in thread_ids)
    for row in conn.execute(
        f"""
        SELECT {_RECIPIENT_COLUMNS} FROM comment_thread_recipients
        WHERE thread_id IN ({marks}) AND project_id <> ''
        ORDER BY added_at, rowid
        """,
        thread_ids,
    ).fetchall():
        recipient = _recipient_from_row(row)
        recipients_by_thread.setdefault(recipient.thread_id, []).append(recipient)
    groups_by_thread: dict[str, dict[tuple[str, str], CommentReplier]] = {}
    for row in conn.execute(
        f"""
        SELECT thread_id, id, source, relay_provider_id, relay_message_id, author_id, author_label, created_at
        FROM (
            SELECT thread_id, id, source, relay_provider_id, relay_message_id, author_id, author_label, created_at,
                   ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at DESC, number DESC) AS rn
            FROM comment_entries
            WHERE thread_id IN ({marks}) AND author_type = 'agent' AND author_id IS NOT NULL AND author_id <> ''
        )
        WHERE rn <= ?
        ORDER BY thread_id, rn ASC
        """,
        (*thread_ids, _REPLIER_ROWS_MAX),
    ).fetchall():
        thread_id, entry_id, source, provider, message_id, author_id, label, created_at = row
        tid = str(thread_id)
        groups = groups_by_thread.setdefault(tid, {})
        if len(groups) >= _ACTIVE_RECIPIENTS_MAX:
            continue
        how = "local_script" if source == "relay" and provider == SCRIPT_PROVIDER_ID and message_id == entry_id else str(source)
        key = (how, str(author_id))
        if key in groups:
            continue
        groups[key] = CommentReplier(
            source=how,
            author_id=str(author_id),
            author_label=str(label or ""),
            last_reply_at=_project_ms(created_at),
        )
    for tid, groups in groups_by_thread.items():
        repliers_by_thread[tid] = list(groups.values())
    return recipients_by_thread, repliers_by_thread


def _comment_threads_list_sync(
    where: list[str],
    params: list[Any],
    entry_limit: int,
    thread_limit: int,
    before: int | None,
    subject_kind_key: tuple[str, str] | None,
) -> CommentThreadsListResult:
    with _comment_read() as conn:
        rows = conn.execute(
            f"""
            SELECT {_THREAD_COLUMNS} FROM comment_threads t
            WHERE {" AND ".join(where)} AND (? IS NULL OR t.ref_number < ?)
            ORDER BY t.ref_number DESC
            LIMIT ?
            """,
            (*params, before, before, thread_limit + 1),
        ).fetchall()
        more = len(rows) > thread_limit
        threads = with_file_anchors(conn, [_thread_from_row(row) for row in rows[:thread_limit]])
        entry_pages = _entry_pages_batch(conn, threads, entry_limit)
        include_context = entry_limit > 1 and bool(threads)
        if include_context:
            recipients_by_thread, repliers_by_thread = _recipients_and_repliers_batch(
                conn, [thread.id for thread in threads],
            )
        else:
            recipients_by_thread, repliers_by_thread = {}, {}
        pages = []
        for thread in threads:
            entries, entries_before = entry_pages.get(thread.id, ([], None))
            pages.append(
                CommentThreadPage(
                    thread=thread,
                    entries=entries,
                    entries_before=entries_before,
                    recipients=recipients_by_thread.get(thread.id, []) if include_context else None,
                    repliers=repliers_by_thread.get(thread.id, []) if include_context else None,
                )
            )
        last_sent = _last_sent(conn) if before is None else None
        subject_closed = None
        if subject_kind_key is not None:
            kind, key = subject_kind_key
            ref, word = lifecycle.subject_terminal(conn, kind, key)
            if word is not None and not lifecycle.allows_decision_followup(conn, kind, key):
                subject_closed = lifecycle.closed_subject_message(kind, ref, word)
    return CommentThreadsListResult(
        threads=pages,
        threads_before=int(threads[-1].ref[3:]) if more and threads else None,
        last_sent=last_sent,
        subject_closed=subject_closed,
    )


async def comment_threads_list_impl(
    body: CommentThreadsListArgs,
    app_handle: "AppHandle",
) -> CommentThreadsListResult:
    """Threads for a subject and/or project, newest first, each with its newest comments."""
    if body.subject is None and body.project_id is None:
        raise RuntimeError("list comment threads by subject, project_id or both")
    where: list[str] = []
    params: list[Any] = []
    subject_kind_key: tuple[str, str] | None = None
    if body.subject is not None:
        kind, key = subject_filter(body.subject)
        subject_kind_key = (kind, key)
        where.append("t.subject_kind = ? AND t.subject_key = ?")
        params += [kind, key]
    if body.project_id is not None:
        where.append("t.project_id = ?")
        params.append(_validate_project_id(body.project_id))
    entry_limit = _bounded_int(body.entry_limit, "entry_limit", _ENTRY_LIMIT_MAX)
    thread_limit = _bounded_int(body.thread_limit, "thread_limit", _THREAD_LIMIT_MAX)
    before = _cursor(body.threads_before, "threads_before")
    return await run_blocking(
        _comment_threads_list_sync,
        where,
        params,
        entry_limit,
        thread_limit,
        before,
        subject_kind_key,
    )


def _comment_entries_list_sync(
    thread_id: str, before: int | None, limit: int,
) -> CommentEntriesListResult:
    with _comment_read() as conn:
        thread = _require_thread(conn, thread_id)
        entries, next_before = _entry_page(conn, thread, before, limit)
    return CommentEntriesListResult(thread_id=thread_id, entries=entries, before=next_before)


async def comment_entries_list_impl(
    body: CommentEntriesListArgs,
    app_handle: "AppHandle",
) -> CommentEntriesListResult:
    """Older comments of one thread: the newest ``limit`` numbered below ``before``."""
    thread_id = entity_id(body.thread_id, "thread id")
    limit = _bounded_int(body.limit, "limit", _ENTRIES_PAGE_MAX)
    before = _cursor(body.before, "before")
    return await run_blocking(_comment_entries_list_sync, thread_id, before, limit)


def _comment_recipients_list_sync(
    thread_id: str, include_removed: bool,
) -> CommentRecipientsListResult:
    with _comment_read() as conn:
        _require_thread(conn, thread_id)
        rows = conn.execute(
            f"""
            SELECT {_RECIPIENT_COLUMNS} FROM comment_thread_recipients
            WHERE thread_id = ? AND project_id <> '' AND (? OR removed_at IS NULL)
            ORDER BY added_at, rowid
            """,
            (thread_id, 1 if include_removed else 0),
        ).fetchall()
        repliers = _repliers(conn, thread_id)
    return CommentRecipientsListResult(
        thread_id=thread_id, recipients=[_recipient_from_row(row) for row in rows], repliers=repliers,
    )


async def comment_recipients_list_impl(
    body: CommentRecipientsListArgs,
    app_handle: "AppHandle",
) -> CommentRecipientsListResult:
    """A thread's recipients in the order added; tombstoned ones only when asked."""
    thread_id = entity_id(body.thread_id, "thread id")
    return await run_blocking(
        _comment_recipients_list_sync, thread_id, bool(body.include_removed),
    )


#: At most this many of a thread's newest agent replies are read for its repliers.
_REPLIER_ROWS_MAX = 500


def _repliers(conn: Any, thread_id: str) -> list[CommentReplier]:
    """Who replied on the thread, one per way of arriving and stored author id,
    with the newest time and label of its own replies; newest first. A
    SUGGESTION source only (Bravo 2026-11-24): nothing here binds an identity,
    and no reply makes its author a recipient. A script row is a relay row
    under the script's provider whose message id is its own entry id."""
    rows = conn.execute(
        """
        SELECT id, source, relay_provider_id, relay_message_id, author_id, author_label, created_at
        FROM comment_entries
        WHERE thread_id = ? AND author_type = 'agent' AND author_id IS NOT NULL AND author_id <> ''
        ORDER BY created_at DESC, number DESC
        LIMIT ?
        """,
        (thread_id, _REPLIER_ROWS_MAX),
    ).fetchall()
    groups: dict[tuple[str, str], CommentReplier] = {}
    for entry_id, source, provider, message_id, author_id, label, created_at in rows:
        how = "local_script" if source == "relay" and provider == SCRIPT_PROVIDER_ID and message_id == entry_id else str(source)
        key = (how, str(author_id))
        if key in groups:
            continue
        groups[key] = CommentReplier(source=how, author_id=str(author_id), author_label=str(label or ""),
                                     last_reply_at=_project_ms(created_at))
        if len(groups) >= _ACTIVE_RECIPIENTS_MAX:
            break
    return list(groups.values())


def _last_sent(conn: Any) -> CommentLastSent | None:
    """The newest snapshot recipient whose send the bus accepted (any thread): a suggestion only."""
    row = conn.execute(
        """
        SELECT s.project_id, s.kind, s.source, s.target_id, s.label, r.recorded_at
        FROM comment_entry_receipts r
        JOIN comment_entry_recipients s ON s.id = r.entry_recipient_id
        WHERE r.state = 'accepted_by_bus'
        ORDER BY r.recorded_at DESC, r.rowid DESC
        LIMIT 1
        """
    ).fetchone()
    if row is None:
        return None
    project_id, kind, source, target_id, label, sent_at = row
    return CommentLastSent(recipient=_identity(project_id, kind, source, target_id), label=str(label or ""),
                           sent_at=_project_ms(sent_at))


# ---------------------------------------------------------------------------
# Writes
# ---------------------------------------------------------------------------

async def comment_thread_open_impl(
    body: CommentThreadOpenArgs,
    app_handle: "AppHandle",
) -> CommentThread:
    """Open a thread about a subject, with the caller's explicit recipients.

    A task or decision subject must exist in this transaction, and the
    thread takes its stored project. With ``expect_project_id`` the derived
    project must be exactly that one, else nothing is written.
    """
    subject = validate_subject(body.subject)
    title = (
        None
        if body.title is None
        else single_line_text(body.title, "thread title", max_len=_TITLE_MAX, required=False) or None
    )
    identities = list(dict.fromkeys(_recipient_identity(r) for r in body.recipients))
    if len(identities) > _ACTIVE_RECIPIENTS_MAX:
        raise RuntimeError(f"a comment thread has at most {_ACTIVE_RECIPIENTS_MAX} recipients")
    expected = None if body.expect_project_id is None else _validate_project_id(body.expect_project_id)
    now = time.time()
    with _comment_write() as conn:
        project_id = subject.project_id
        label = "this comment subject"
        if subject.task_id is not None:
            row = conn.execute(
                "SELECT project_id, ref_number FROM action_items WHERE id = ?", (subject.task_id,)
            ).fetchone()
            if row is None:
                raise RuntimeError(f"action item not found: {subject.task_id}")
            project_id = None if row[0] is None else str(row[0])
            label = "this task" if row[1] is None else f"T-{int(row[1])}"
        elif subject.decision_id is not None:
            row = conn.execute(
                "SELECT project_id, ref_number FROM action_decisions WHERE id = ?", (subject.decision_id,)
            ).fetchone()
            if row is None:
                raise RuntimeError(f"action decision not found: {subject.decision_id}")
            project_id = None if row[0] is None else str(row[0])
            label = f"D-{int(row[1])}"
        elif subject.kind == "file" and (found := project_for_path(conn, subject.key)) is not None:
            # The project the file belongs to (its Nerve Center or linked
            # folder), so its agents can be asked, whatever project the
            # reader named; the named one is only for a file in no project.
            project_id = found
        elif project_id is not None:
            if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
                raise RuntimeError(f"project not found: {project_id}")
        if expected is not None and project_id != expected:
            raise RuntimeError(f"{label} belongs to another project")
        # The one insert the agent thread script shares; it refuses a
        # subject that is done, dropped, decided or withdrawn first.
        thread_id, _ref_number = lifecycle.insert_thread(
            conn, subject_kind=subject.kind, subject_version=subject.version, subject_key=subject.key,
            subject_json=subject.json(), project_id=project_id, title=title, now=now,
        )
        for identity in identities:
            _insert_recipient(conn, thread_id, identity, now)
        if subject.kind == "file":
            insert_anchor(conn, thread_id, subject.value, now)
        thread = _require_thread(conn, thread_id)
        notice = _stage_change(conn, thread, "opened")
    _notify(app_handle, notice)
    return thread


async def comment_entry_append_impl(
    body: CommentEntryAppendArgs,
    app_handle: "AppHandle",
) -> CommentEntry:
    """Append a locally typed, user-authored comment.

    ``note``/``ask`` need an open thread; ``system`` may go on a closed one.
    Agent replies use the board script. Appending sends nothing.
    """
    thread_id = entity_id(body.thread_id, "thread id")
    if body.kind == "reply":
        raise RuntimeError("use the thread script for agent replies")
    if body.kind not in _LOCAL_KINDS:
        raise RuntimeError("invalid comment kind: must be note, ask or system")
    text = multiline_text(body.body, "comment body", max_len=_BODY_MAX)
    if not text.strip():
        raise RuntimeError("comment body cannot be empty")
    author_id = single_line_text(body.author.id, "author id", max_len=_AUTHOR_ID_MAX, required=True)
    author_label = single_line_text(body.author.label, "author label", max_len=_AUTHOR_LABEL_MAX, required=True)
    metadata = validate_metadata(body.metadata)
    if metadata["mentions"] and body.kind not in _DELIVERABLE_KINDS:
        raise RuntimeError("mentions are allowed only on note and ask comments")
    with _comment_write() as conn:
        thread = _require_thread(conn, thread_id)
        _require_decision(conn, thread)
        if thread.state == "closed" and body.kind != "system" and lifecycle.reopen_for_reply(conn, thread_id):
            thread = _require_thread(conn, thread_id)
        if thread.state == "closed" and body.kind != "system":
            if thread.closed_reason is not None:
                raise lifecycle.SubjectClosed(lifecycle.closed_thread_message(_thread_label(thread), thread.closed_reason))
            raise RuntimeError(f"comment thread is closed: {thread_id}")
        for item in metadata["mentions"]:
            if item["recipient"]["project_id"] != thread.project_id:
                raise RuntimeError("a mention must name the thread's project")
        entry_id = uuid.uuid4().hex
        number = thread.entry_count + 1
        conn.execute(
            f"""
            INSERT INTO comment_entries ({_ENTRY_COLUMNS}, metadata_json)
            VALUES (?, ?, ?, ?, 'user', ?, ?, 'local_user', NULL, NULL, ?, ?, ?)
            """,
            (entry_id, thread_id, number, body.kind, author_id, author_label, text, time.time(),
             canonical_json(metadata)),
        )
        entry = _read_entry(conn, thread, number)
        assert entry is not None
        notice = _stage_change(conn, thread, "appended", entryId=entry.id)
    _export_review_thread(thread)
    _notify(app_handle, notice)
    return entry


async def _set_state(body: CommentThreadStateArgs, app_handle: "AppHandle", *, state: str, change: str) -> CommentThread:
    thread_id = entity_id(body.thread_id, "thread id")
    with _comment_write() as conn:
        thread = _require_thread(conn, thread_id)
        if thread.state == state:
            return thread
        if state == "open":
            # Nothing reopens on a terminal subject, and a discussion its
            # subject closed stays closed: a new one is started instead.
            lifecycle.refuse_if_terminal(conn, thread.subject_kind, thread.subject_key)
            if thread.closed_reason is not None:
                raise lifecycle.SubjectClosed(
                    f"{_thread_label(thread)} was closed ({thread.closed_reason}); start a new discussion"
                )
        conn.execute(
            "UPDATE comment_threads SET state = ?, closed_at = ? WHERE id = ?",
            (state, time.time() if state == "closed" else None, thread_id),
        )
        if state == "open" and thread.subject_kind == "file_mark":
            from lens.stores import file_reviews
            latest = file_reviews.version(conn,thread.subject_key)[0]
            file_reviews.reset_request(conn,thread.id,latest)
        revoked: list[str] = []
        if state == "open":
            conn.execute("DELETE FROM comment_thread_closures WHERE thread_id = ?", (thread_id,))
        if state == "closed":
            revoked = capabilities().revoke_issued(conn, "thread_id = ?", (thread_id,), "thread_closed")
        thread = _require_thread(conn, thread_id)
        notice = _stage_change(conn, thread, change)
    _export_review_thread(thread)
    _notify(app_handle, notice)
    capabilities().tidy_credentials(revoked)
    return thread


async def comment_thread_close_impl(body: CommentThreadStateArgs, app_handle: "AppHandle") -> CommentThread:
    """Close a thread (a state change, never a delete); a no-op when closed."""
    return await _set_state(body, app_handle, state="closed", change="closed")


async def comment_thread_reopen_impl(body: CommentThreadStateArgs, app_handle: "AppHandle") -> CommentThread:
    """Reopen a closed thread; a no-op when open."""
    return await _set_state(body, app_handle, state="open", change="reopened")


def _adopt_recipient_project(conn: Any, thread: CommentThread, project_id: str) -> None:
    """A ``file`` thread with no project takes its first recipient's project.

    A file in no project has no project when its thread opens; the reader
    then offers the active project's agents. The first recipient added
    captures that project (only an existing one) as the thread's, once: it is
    never changed afterwards, and a task thread never takes one this way.
    A thread saved before its file had an owner (a Nerve Center document
    before that rule) takes the file's owner, resolved here in the same
    transaction: a first recipient of any other project is refused before
    anything is written.
    """
    if thread.subject_kind not in ("file", "file_mark") or thread.project_id is not None:
        return
    owner = project_for_path(conn, thread.subject_key)
    if owner is not None and owner != project_id:
        raise RuntimeError(
            f"comment thread {thread.ref} is about a file that belongs to another project; "
            "choose one of that project's agents"
        )
    if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
        return
    conn.execute(
        "UPDATE comment_threads SET project_id = ? WHERE id = ? AND project_id IS NULL",
        (project_id, thread.id),
    )


async def comment_recipient_add_impl(
    body: CommentRecipientAddArgs,
    app_handle: "AppHandle",
) -> CommentThreadRecipient:
    """Add an explicit recipient. Adding an active one returns it unchanged.

    A new recipient receives only comments admitted after it was added; it
    never triggers sending earlier comments.
    """
    thread_id = entity_id(body.thread_id, "thread id")
    identity = _recipient_identity(body.recipient)
    with _comment_write() as conn:
        thread = _require_thread(conn, thread_id)
        # The membership the registration was decided on, before any write.
        require_membership(conn, thread_id, body.expected_membership)
        # The whole chosen set's links, each still current, this one among them.
        require_links(conn, thread.project_id or identity[0], body.expected_links, [tuple(identity)])
        _adopt_recipient_project(conn, thread, identity[0])
        recipient_id = _insert_recipient(conn, thread_id, identity, time.time())
        row = conn.execute(
            f"""
            SELECT {_RECIPIENT_COLUMNS} FROM comment_thread_recipients
            WHERE thread_id = ? AND project_id = ? AND kind = ? AND source = ? AND target_id = ?
              AND removed_at IS NULL
            """,
            (thread_id, *identity),
        ).fetchone()
        recipient = _recipient_from_row(row)
        notice = (
            None if recipient_id is None
            else _stage_change(conn, thread, "recipient_added", recipientId=recipient.id)
        )
    _notify(app_handle, notice)
    return recipient


async def comment_recipient_remove_impl(
    body: CommentRecipientRemoveArgs,
    app_handle: "AppHandle",
) -> CommentThreadRecipient:
    """Tombstone a recipient: history is kept, it gains no new comments."""
    thread_id = entity_id(body.thread_id, "thread id")
    recipient_id = entity_id(body.recipient_id, "recipient id")
    with _comment_write() as conn:
        thread = _require_thread(conn, thread_id)
        row = conn.execute(
            f"SELECT {_RECIPIENT_COLUMNS} FROM comment_thread_recipients"
            " WHERE id = ? AND thread_id = ? AND project_id <> ''",
            (recipient_id, thread_id),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"comment thread recipient not found: {recipient_id}")
        changed = row[7] is None
        revoked: list[str] = []
        notice = None
        if changed:
            conn.execute(
                "UPDATE comment_thread_recipients SET removed_at = ? WHERE id = ?",
                (time.time(), recipient_id),
            )
            revoked = capabilities().revoke_issued(
                conn,
                "entry_recipient_id IN (SELECT id FROM comment_entry_recipients WHERE thread_recipient_id = ?)",
                (recipient_id,),
                "recipient_removed",
            )
            row = conn.execute(
                f"SELECT {_RECIPIENT_COLUMNS} FROM comment_thread_recipients WHERE id = ?",
                (recipient_id,),
            ).fetchone()
            notice = _stage_change(conn, thread, "recipient_removed", recipientId=recipient_id)
    _notify(app_handle, notice)
    capabilities().tidy_credentials(revoked)
    return _recipient_from_row(row)


# ---------------------------------------------------------------------------
# Send-side shapes (for the future relay; deliberately not wire verbs)
# ---------------------------------------------------------------------------

def _admission_request(
    conn: Any,
    entry: tuple[Any, ...],
    thread: CommentThread,
    defaults: list[tuple[str, str, str | None, str | None]],
    mention_evidence: dict[int, tuple[str | None, str | None]],
    authority: Any,
) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    """The complete normalised request, plus the default and mention parts."""
    default_parts = []
    for recipient_id, label, agent_id, session_id in defaults:
        row = conn.execute(
            f"SELECT {_RECIPIENT_COLUMNS} FROM comment_thread_recipients WHERE id = ? AND thread_id = ?",
            (recipient_id, thread.id),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"recipient {recipient_id} is not an active recipient of this thread")
        default_parts.append({
            "origin": "thread",
            "thread_recipient_id": recipient_id,
            "mention_ordinal": None,
            "identity": list(row[2:6]),
            "label": label,
            "agent_id": agent_id,
            "session_id": session_id,
            "_active": row[7] is None,
        })
    mentions = parse_stored_metadata(entry[3])["mentions"]
    unknown = sorted(set(mention_evidence) - set(range(1, len(mentions) + 1)))
    if unknown:
        raise RuntimeError(f"the comment has no mention {unknown[0]}")
    mention_parts = []
    for ordinal, item in enumerate(mentions, start=1):
        agent_id, session_id = mention_evidence.get(ordinal, (None, None))
        r = item["recipient"]
        mention_parts.append({
            "origin": "mention",
            "thread_recipient_id": None,
            "mention_ordinal": ordinal,
            "identity": [r["project_id"], r["kind"], r["source"], r["target_id"]],
            "label": item["label"],
            "agent_id": agent_id,
            "session_id": session_id,
        })
    request = {
        "v": 2,
        "entry_id": str(entry[0]),
        "thread_id": thread.id,
        "authority": {
            "kind": authority.kind,
            "account_uid": authority.account_uid,
            "store_identity_id": authority.store_identity_id,
            "profile_binding": authority.profile_binding,
            "ref": authority.ref,
        },
        "recipients": sorted(
            ({k: v for k, v in part.items() if not k.startswith("_")} for part in default_parts + mention_parts),
            key=lambda part: (part["identity"], part["origin"], part["thread_recipient_id"] or "",
                              part["mention_ordinal"] or 0),
        ),
    }
    return request, default_parts, mention_parts


def freeze_comment_recipients(
    conn: Any, body: CommentAdmissionArgs, authority: Any, *, legacy_credentials: list[str] | None = None,
    file_owner: tuple[str, str, str, str] | None = None,
    direct_identities: set[tuple[str, str, str, str]] | None = None,
) -> tuple[CommentThread, bool]:
    """Freeze a snapshot in the caller's transaction; identical requests replay it."""
    from lens.domains.comments.authority import check_authority

    entry_id = entity_id(body.entry_id, "comment id")
    if len(body.recipients) > _ADMISSION_MAX or len(body.mentions) > _ADMISSION_MAX:
        raise RuntimeError(f"admission takes at most {_ADMISSION_MAX} recipients")
    defaults: list[tuple[str, str, str | None, str | None]] = []
    seen_defaults: set[str] = set()
    for item in body.recipients:
        recipient_id = entity_id(item.thread_recipient_id, "thread recipient id")
        if recipient_id in seen_defaults:
            raise RuntimeError(f"recipient {recipient_id} is named twice")
        seen_defaults.add(recipient_id)
        defaults.append((
            recipient_id,
            single_line_text(item.label, "recipient label", max_len=_AUTHOR_LABEL_MAX, required=True),
            _optional_evidence(item.agent_id, "agent_id"),
            _optional_evidence(item.session_id, "session_id"),
        ))
    mention_evidence: dict[int, tuple[str | None, str | None]] = {}
    for item in body.mentions:
        if type(item.ordinal) is not int or item.ordinal < 1 or item.ordinal in mention_evidence:
            raise RuntimeError("mention evidence needs distinct positive ordinals")
        mention_evidence[item.ordinal] = (
            _optional_evidence(item.agent_id, "agent_id"),
            _optional_evidence(item.session_id, "session_id"),
        )
    entry = conn.execute(
        "SELECT id, thread_id, kind, metadata_json, source FROM comment_entries WHERE id = ?",
        (entry_id,),
    ).fetchone()
    if entry is None:
        raise RuntimeError(f"comment not found: {entry_id}")
    if str(entry[2]) not in _DELIVERABLE_KINDS or str(entry[4]) != "local_user":
        raise RuntimeError("only local note and ask comments are delivered")
    check_authority(conn, authority)
    thread = _require_thread(conn, str(entry[1]))
    # Before a replay too: nothing is handed out to send once the decision is gone.
    _require_decision(conn, thread)
    request, default_parts, mention_parts = _admission_request(
        conn, entry, thread, defaults, mention_evidence, authority
    )
    allowed_direct = direct_identities or set()
    if file_owner is not None:
        if (
            legacy_credentials is not None or thread.project_id is not None
            or thread.subject_kind not in ("file", "file_mark") or len(default_parts) != 1
            or tuple(default_parts[0]["identity"]) != file_owner or mention_parts
        ):
            raise RuntimeError("Standalone file-owner delivery must send only to the file's owner.")
        request["file_owner"] = list(file_owner)
    else:
        for part in default_parts:
            identity = tuple(part["identity"])
            if identity[0] == "" and identity not in allowed_direct:
                raise RuntimeError("Standalone file-owner delivery is not a project recipient.")
        if allowed_direct:
            if legacy_credentials is not None:
                raise RuntimeError("Direct roster delivery is not supported on legacy capability admission.")
            request["direct_recipients"] = [list(item) for item in sorted(allowed_direct)]
    digest = "sha256:" + hashlib.sha256(canonical_json(request).encode("utf-8")).hexdigest()
    existing = conn.execute(
        "SELECT request_digest FROM comment_entry_admissions WHERE entry_id = ?", (entry_id,)
    ).fetchone()
    if existing is not None:
        if str(existing[0]) != digest:
            raise CommentAdmissionRefused(
                "frozen", "comment already admitted; its recipient snapshot is frozen"
            )
        return thread, True
    if conn.execute(
        """
        SELECT 1 FROM comment_entry_receipts r
        JOIN comment_entry_recipients s ON s.id = r.entry_recipient_id
        WHERE s.entry_id = ? AND r.state = 'accepted_by_bus'
        LIMIT 1
        """,
        (entry_id,),
    ).fetchone() is not None:
        raise CommentAdmissionRefused(
            "frozen", "comment already has an accepted delivery and cannot be re-admitted"
        )
    if _has_superseded_table(conn):
        has_active_historical = conn.execute(
            """
            SELECT 1 FROM comment_entry_recipients s
            WHERE s.entry_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM comment_superseded_snapshots sup WHERE sup.entry_recipient_id = s.id
              )
            LIMIT 1
            """,
            (entry_id,),
        ).fetchone() is not None
    else:
        has_active_historical = conn.execute(
            "SELECT 1 FROM comment_entry_recipients WHERE entry_id = ? LIMIT 1", (entry_id,)
        ).fetchone() is not None
    if has_active_historical:
        raise CommentAdmissionRefused(
            "historical", "historical recipient snapshot has no recorded admission request"
        )
    _store_admission(
        conn, thread, entry_id, digest, authority, default_parts, mention_parts, legacy_credentials,
        file_owner=file_owner,
        direct_identities=allowed_direct,
    )
    return thread, False


async def admit_comment_for_delivery(
    body: CommentAdmissionArgs, authority: Any, app_handle: "AppHandle",
) -> CommentAdmissionResult:
    """Legacy capability-bearing admission, retained for the local reply door."""
    caps = capabilities()
    caps.reconcile_once()
    written: list[str] = []
    try:
        with _comment_write() as conn:
            thread, replayed = freeze_comment_recipients(conn, body, authority, legacy_credentials=written)
            result = caps.admission_result(conn, body.entry_id.strip(), replayed=replayed)
            notice = None if replayed else _stage_change(conn, thread, "admitted", entryId=result.entry_id)
    except BaseException:
        caps._discard_files_after_rollback(written)
        raise
    _notify(app_handle, notice)
    return result


def _current_link(conn: Any, identity: list[str]) -> str | None:
    """The id of the one runtime link with exactly this identity, or None.

    Exact ``(project_id, kind, source, target_id)``: no normalisation, and a
    legacy link without a source never matches. More than one row (which
    the identity index forbids) is treated as no match.
    """
    project_id, kind, source, target_id = identity
    rows = conn.execute(
        "SELECT id FROM project_runtime_links WHERE project_id = ? AND kind = ? AND source = ?"
        " AND target_id = ? LIMIT 2",
        (project_id, kind, source, target_id),
    ).fetchall()
    return str(rows[0][0]) if len(rows) == 1 else None


def _store_admission(
    conn: Any,
    thread: CommentThread,
    entry_id: str,
    digest: str,
    authority: Any,
    default_parts: list[dict[str, Any]],
    mention_parts: list[dict[str, Any]],
    legacy_credentials: list[str] | None,
    *,
    file_owner: tuple[str, str, str, str] | None,
    direct_identities: set[tuple[str, str, str, str]] | None = None,
) -> None:
    """Store the admission and its frozen recipient rows.

    Project recipients resolve to a CURRENT runtime link of the thread's
    captured project, in this same transaction, and the link row id is
    recorded: a default needs a thread with a project and an identity of that
    project; any default or mention that does not resolve exactly refuses the
    whole admission. A replay is decided earlier from the request digest,
    which does not include the resolved link ids. The explicit standalone
    file-owner route has already verified the saved owner in this transaction;
    its snapshot deliberately has no project or runtime link.
    """
    if thread.state != "open":
        raise RuntimeError(f"comment thread is closed: {thread.id}")
    effective: dict[tuple[str, ...], dict[str, Any]] = {}
    for part in default_parts:
        recipient_id = part["thread_recipient_id"]
        if not part["_active"]:
            raise RuntimeError(f"recipient {recipient_id} is not an active recipient of this thread")
        identity = tuple(part["identity"])
        if (file_owner is not None and identity == file_owner) or (
            direct_identities is not None and identity in direct_identities
        ):
            effective[identity] = dict(part, link_id=None)
            continue
        if thread.project_id is None:
            raise RuntimeError("comment thread has no project, so its recipients cannot be resolved")
        if part["identity"][0] != thread.project_id:
            raise RuntimeError(f"recipient {recipient_id} is not in the thread's project")
        linked = _current_link(conn, part["identity"])
        if linked is None:
            raise RuntimeError(f"recipient {recipient_id} does not match a runtime link of the thread's project")
        effective.setdefault(identity, dict(part, link_id=linked))
    for part in mention_parts:
        linked = _current_link(conn, part["identity"])
        if linked is None or thread.project_id is None or part["identity"][0] != thread.project_id:
            raise RuntimeError(
                f"mention {part['mention_ordinal']} does not match a runtime link of the thread's project"
            )
        effective.setdefault(tuple(part["identity"]), dict(part, link_id=linked))
    if not effective:
        raise RuntimeError("admission needs at least one recipient")
    if len(effective) > _ADMISSION_MAX:
        raise RuntimeError(f"admission takes at most {_ADMISSION_MAX} recipients")
    now = time.time()
    now_ms = int(now * 1000) if legacy_credentials is None else capabilities()._now_ms()
    conn.execute(
        """
        INSERT INTO comment_entry_admissions (entry_id, admission_version, thread_id, store_identity_id,
            authority_kind, authority_account_uid, authority_ref, request_digest, recipient_count,
            admitted_at_ms)
        VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (entry_id, thread.id, authority.store_identity_id, authority.kind, authority.account_uid,
         authority.ref, digest, len(effective), now_ms),
    )
    issued = []
    for identity, part in effective.items():
        snapshot_id = uuid.uuid4().hex
        conn.execute(
            f"""
            INSERT INTO comment_entry_recipients ({_SNAPSHOT_COLUMNS}, origin, mention_ordinal, link_id,
                label, admission_version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)
            """,
            (snapshot_id, entry_id, part["thread_recipient_id"], *identity, part["agent_id"],
             part["session_id"], now, part["origin"], part["mention_ordinal"], part["link_id"],
             part["label"]),
        )
        issued.append((snapshot_id, identity, part))
    if legacy_credentials is not None:
        capabilities().mint_capabilities(conn, thread.id, entry_id, authority, issued, now_ms, legacy_credentials)


async def record_comment_receipt(
    body: CommentReceiptArgs,
    app_handle: "AppHandle",
) -> CommentReceipt:
    """Append delivery evidence for one snapshot recipient. Sends nothing.

    ``accepted_by_bus`` needs the bus's ``provider_id`` and ``message_id``;
    ``not_sent`` cannot carry a message id. A provider message id already
    used by another snapshot recipient is refused.

    Idempotency compares the complete normalised evidence ``(state,
    provider_id, message_id, detail)`` with this recipient's LATEST receipt,
    inside the transaction; ``None`` equals only ``None``. An identical repeat
    returns that stored row and emits no event. Any other evidence (a changed
    detail, provider or message id, or an older state seen again) is appended
    as a new immutable row, which becomes the latest. Nothing is ever dropped
    or rewritten.
    """
    from lens.domains.comments.file_ownership import FILE_OWNER_RECIPIENT_PREFIX

    snapshot_id = entity_id(body.entry_recipient_id, "comment recipient id")
    if body.state not in _RECEIPT_STATES:
        raise RuntimeError("invalid receipt state: must be not_sent, accepted_by_bus, failed or unknown")
    provider_id = body.provider_id
    if provider_id is not None and not _TOKEN.fullmatch(provider_id):
        raise RuntimeError("invalid receipt provider_id")
    message_id = (
        None
        if body.message_id is None
        else single_line_text(body.message_id, "receipt message_id", max_len=_MESSAGE_ID_MAX, required=True)
    )
    if body.state == "accepted_by_bus" and (provider_id is None or message_id is None):
        raise RuntimeError("accepted_by_bus needs provider_id and message_id")
    if body.state == "not_sent" and message_id is not None:
        raise RuntimeError("not_sent cannot carry a message_id")
    detail = multiline_text(body.detail, "receipt detail", max_len=_DETAIL_MAX)
    notice = None
    with _comment_write() as conn:
        snapshot = conn.execute(
            "SELECT entry_id, project_id, kind FROM comment_entry_recipients WHERE id = ?", (snapshot_id,)
        ).fetchone()
        if snapshot is None:
            raise RuntimeError(f"comment recipient not found: {snapshot_id}")
        if (
            snapshot[1] == ""
            and provider_id is not None
            and snapshot[2] not in (FILE_OWNER_RECIPIENT_PREFIX + provider_id, "direct-agent:" + provider_id)
        ):
            if str(snapshot[2]).startswith(FILE_OWNER_RECIPIENT_PREFIX):
                raise RuntimeError("Receipt provider does not match the file owner.")
            raise RuntimeError("Receipt provider does not match the direct recipient.")
        thread_row = conn.execute(
            "SELECT thread_id FROM comment_entries WHERE id = ?", (str(snapshot[0]),)
        ).fetchone()
        thread = _require_thread(conn, str(thread_row[0]))
        if message_id is not None:
            foreign = conn.execute(
                """
                SELECT 1 FROM comment_entry_receipts
                WHERE provider_id IS ? AND message_id = ? AND entry_recipient_id <> ?
                LIMIT 1
                """,
                (provider_id, message_id, snapshot_id),
            ).fetchone()
            if foreign is not None:
                raise RuntimeError(f"message {message_id} already belongs to another comment recipient")
        latest = conn.execute(
            f"""
            SELECT {_RECEIPT_COLUMNS} FROM comment_entry_receipts
            WHERE entry_recipient_id = ?
            ORDER BY number DESC
            LIMIT 1
            """,
            (snapshot_id,),
        ).fetchone()
        existing = (
            latest
            if latest is not None
            and (latest[3], latest[4], latest[5], latest[6]) == (body.state, provider_id, message_id, detail)
            else None
        )
        if existing is not None:
            receipt = _receipt_from_row(existing)
        else:
            (last,) = conn.execute(
                "SELECT MAX(number) FROM comment_entry_receipts WHERE entry_recipient_id = ?",
                (snapshot_id,),
            ).fetchone()
            receipt_id = uuid.uuid4().hex
            conn.execute(
                f"INSERT INTO comment_entry_receipts ({_RECEIPT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (receipt_id, snapshot_id, int(last or 0) + 1, body.state, provider_id, message_id, detail, time.time()),
            )
            receipt = _receipt_from_row(
                conn.execute(
                    f"SELECT {_RECEIPT_COLUMNS} FROM comment_entry_receipts WHERE id = ?", (receipt_id,)
                ).fetchone()
            )
            notice = _stage_change(conn, thread, "receipt", entryId=str(snapshot[0]), recipientId=snapshot_id)
    _notify(app_handle, notice)
    return receipt


# ---------------------------------------------------------------------------
# Subject deletion (inside the subject's delete transaction)
# ---------------------------------------------------------------------------

def delete_subject_threads(conn: Any, kind: str, key: str, label: str, *, delete_threads: bool) -> int:
    """Refuse, or delete every thread about ``(kind, key)`` with all its rows.

    Without ``delete_threads`` a subject that has threads cannot be deleted
    (``CommentSubjectHasThreadsError`` with the count) and nothing changes.
    With it, reply capabilities, admissions, receipts, snapshots, comments,
    recipients and threads are all deleted in the caller's transaction.
    """
    (count,) = conn.execute(
        "SELECT COUNT(*) FROM comment_threads WHERE subject_kind = ? AND subject_key = ?",
        (kind, key),
    ).fetchone()
    count = int(count)
    if count == 0:
        return 0
    if not delete_threads:
        raise CommentSubjectHasThreadsError(label, count)
    threads = "SELECT id FROM comment_threads WHERE subject_kind = ? AND subject_key = ?"
    entries = f"SELECT id FROM comment_entries WHERE thread_id IN ({threads})"
    snapshots = f"SELECT id FROM comment_entry_recipients WHERE entry_id IN ({entries})"
    # Capabilities and admissions go first, in the same transaction: a deleted
    # target can never accept a reply and is never recreated.
    conn.execute(f"DELETE FROM comment_file_owner_envelopes WHERE entry_recipient_id IN ({snapshots})", (kind, key))
    conn.execute(f"DELETE FROM comment_dispatch_claims WHERE entry_recipient_id IN ({snapshots})", (kind, key))
    if _has_superseded_table(conn):
        conn.execute(f"DELETE FROM comment_superseded_snapshots WHERE entry_id IN ({entries})", (kind, key))
    conn.execute(f"DELETE FROM comment_delivery_batch_members WHERE entry_recipient_id IN ({snapshots})", (kind, key))
    conn.execute(
        "DELETE FROM comment_delivery_batches "
        "WHERE id NOT IN (SELECT DISTINCT batch_id FROM comment_delivery_batch_members)"
    )
    conn.execute(f"DELETE FROM comment_reply_capabilities WHERE thread_id IN ({threads})", (kind, key))
    conn.execute(f"DELETE FROM comment_entry_admissions WHERE thread_id IN ({threads})", (kind, key))
    conn.execute(f"DELETE FROM comment_entry_receipts WHERE entry_recipient_id IN ({snapshots})", (kind, key))
    conn.execute(f"DELETE FROM comment_entry_recipients WHERE entry_id IN ({entries})", (kind, key))
    conn.execute(f"DELETE FROM comment_entries WHERE thread_id IN ({threads})", (kind, key))
    conn.execute(f"DELETE FROM comment_thread_recipients WHERE thread_id IN ({threads})", (kind, key))
    conn.execute(f"DELETE FROM comment_thread_closures WHERE thread_id IN ({threads})", (kind, key))
    conn.execute("DELETE FROM comment_threads WHERE subject_kind = ? AND subject_key = ?", (kind, key))
    return count
