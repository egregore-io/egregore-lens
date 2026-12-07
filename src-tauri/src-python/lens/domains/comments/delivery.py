"""Freeze local comments for ordinary provider delivery and file enveloped replies."""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from typing import TYPE_CHECKING, Any

from lens import appspace
from lens.domains.comments import threads
from lens.domains.comments.file_ownership import (
    _read_stored_owner,
    file_owner_identity,
    normalize_file_owner_endpoint,
    require_file_owner_envelope,
)
from lens.domains.comments.file_threads import project_for_path
from lens.domains.comments.review_batch import review_document_kind
from lens.domains.comments.lens_thread import (
    FILE_LOCATION_FIELDS,
    FILE_SOURCE,
    TASK_SOURCE,
    encode_message,
    file_location,
    lookup_thread,
)
from lens.domains.comments.threads import _comment_read, _comment_write, record_comment_receipt
from lens.domains.comments.subjects import absolute_path
from lens.domains.projects.action_board_rules import entity_id, single_line_text
from lens.stores.comment_replies import append_agent_reply
from lens.schemas import (
    CommentAdmissionArgs,
    CommentDeliveryRecipient,
    CommentEntryAdmitArgs,
    CommentEntryAdmitResult,
    CommentFileOwnerEndpoint,
    CommentReceipt,
    CommentReceiptArgs,
    CommentThread,
)

if TYPE_CHECKING:
    from pytauri import AppHandle


def host_admission_authority() -> Any:
    """The ``host_local_user`` authority of this process, for this store."""
    from lens.domains.comments.authority import _HOST, AdmissionAuthority, profile_binding, read_store_identity

    with _comment_read() as conn:
        store_identity_id = read_store_identity(conn)
    return AdmissionAuthority(
        kind="host_local_user",
        account_uid=os.geteuid(),
        store_identity_id=store_identity_id,
        profile_binding=profile_binding(),
        ref=None,
        _token=_HOST,
    )


def _file_owner_admission(
    conn: Any, entry_id: str, endpoint: CommentFileOwnerEndpoint,
) -> tuple[CommentAdmissionArgs, tuple[str, str, str, str]]:
    """Resolve an ordinary file comment's explicit standalone owner.

    The reserved recipient row backs the existing immutable C39 snapshot,
    not audience membership: no project, no runtime link, and never added to
    or resolved through the ordinary project recipient picker.
    """
    entry_id = entity_id(entry_id, "comment id")
    row = conn.execute("SELECT thread_id FROM comment_entries WHERE id = ?", (entry_id,)).fetchone()
    if row is None:
        raise RuntimeError(f"comment not found: {entry_id}")
    thread = threads._require_thread(conn, str(row[0]))
    if thread.project_id is not None or thread.subject_kind not in ("file", "file_mark"):
        raise RuntimeError("File-owner delivery is only for a standalone file thread.")
    path = absolute_path(thread.subject.get("path"))
    if path != thread.subject_key or project_for_path(conn, path) is not None:
        raise RuntimeError("File-owner delivery is only for a standalone file.")
    if thread.state != "open":
        raise RuntimeError(f"comment thread is closed: {thread.id}")

    recipient = file_owner_identity(endpoint)
    admitted = conn.execute(
        "SELECT 1 FROM comment_entry_admissions WHERE entry_id = ?", (entry_id,)
    ).fetchone()
    if admitted is not None:
        saved = conn.execute(
            "SELECT thread_recipient_id, label, project_id, kind, source, target_id"
            " FROM comment_entry_recipients WHERE entry_id = ? LIMIT 2",
            (entry_id,),
        ).fetchall()
        if (
            len(saved) != 1 or saved[0][0] is None or saved[0][1] is None
            or tuple(saved[0][2:]) != recipient
        ):
            raise threads.CommentAdmissionRefused(
                "frozen", "comment already admitted; its recipient snapshot is frozen"
            )
        row_id, label = saved[0][:2]
    else:
        _, owner = _read_stored_owner(conn, path)
        if owner is None or owner.direct != endpoint:
            raise RuntimeError("The assigned file owner changed; choose the owner again before sending.")
        label = owner.label
        existing = conn.execute(
            """
            SELECT id FROM comment_thread_recipients
            WHERE thread_id = ? AND project_id = ? AND kind = ? AND source = ? AND target_id = ?
              AND removed_at IS NULL
            """,
            (thread.id, *recipient),
        ).fetchone()
        if existing is not None:
            row_id = existing[0]
        else:
            (count,) = conn.execute(
                "SELECT COUNT(*) FROM comment_thread_recipients WHERE thread_id = ? AND project_id = ''",
                (thread.id,),
            ).fetchone()
            if int(count) >= threads._RECIPIENT_ROWS_MAX:
                raise RuntimeError("This thread has too many historical file owners; start a new thread.")
            row_id = uuid.uuid4().hex
            conn.execute(
                "INSERT INTO comment_thread_recipients"
                " (id, thread_id, project_id, kind, source, target_id, added_at, removed_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
                (row_id, thread.id, *recipient, time.time()),
            )
    return CommentAdmissionArgs(
        entry_id=entry_id,
        recipients=[{"thread_recipient_id": row_id, "label": label, "agent_id": endpoint.agent_id}],
    ), recipient


_MENTION_PREFIX = r"(?:^|[\s(\[{<\"'`])"
_MENTION_END = r"(?![A-Za-z0-9_@-]|\.+[A-Za-z0-9_@-])"


def _body_mentions_label(body: str, label: str) -> bool:
    """True only when the saved note body contains an exact boundary-safe @mention for label."""
    if not body or "@" not in body or not label:
        return False
    return re.search(
        rf"{_MENTION_PREFIX}@{re.escape(label)}{_MENTION_END}",
        body,
        re.IGNORECASE,
    ) is not None


def _direct_review_admission(
    conn: Any, entry_id: str, endpoint: CommentFileOwnerEndpoint, raw_label: str,
) -> tuple[CommentAdmissionArgs, tuple[str, str, str, str]]:
    """Admit a standalone PDF/HTML review mark for an explicitly @mentioned agent
    without requiring a pre-assigned ``file_owners`` record (T-1035 / TH-394)."""
    entry_id = entity_id(entry_id, "comment id")
    row = conn.execute(
        "SELECT thread_id, body, author_type, source, kind FROM comment_entries WHERE id = ?",
        (entry_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"comment not found: {entry_id}")
    thread_id, entry_body, author_type, entry_source, entry_kind = row
    if author_type != "user" or entry_source != "local_user" or entry_kind not in ("note", "ask"):
        raise RuntimeError("Direct review delivery is only for a saved local review comment.")
    thread = threads._require_thread(conn, str(thread_id))
    if thread.project_id is not None or thread.subject_kind != "file_mark":
        raise RuntimeError("Direct review delivery is only for a standalone reviewed document.")
    path = absolute_path(thread.subject.get("path"))
    if path != thread.subject_key or review_document_kind(path) is None or project_for_path(conn, path) is not None:
        raise RuntimeError("Direct review delivery is only for a standalone PDF or HTML document.")
    if thread.state != "open":
        raise RuntimeError(f"comment thread is closed: {thread.id}")
    visible_mark = conn.execute(
        "SELECT 1 FROM review_marks WHERE thread_id = ? AND path = ? AND hidden = 0",
        (thread.id, path),
    ).fetchone()
    if visible_mark is None:
        raise RuntimeError("Direct review delivery requires an active review mark on this document.")

    recipient = file_owner_identity(endpoint)
    admitted = conn.execute(
        "SELECT 1 FROM comment_entry_admissions WHERE entry_id = ?", (entry_id,)
    ).fetchone()
    if admitted is not None:
        saved = conn.execute(
            "SELECT thread_recipient_id, label, project_id, kind, source, target_id"
            " FROM comment_entry_recipients WHERE entry_id = ? LIMIT 2",
            (entry_id,),
        ).fetchall()
        if (
            len(saved) != 1 or saved[0][0] is None or saved[0][1] is None
            or tuple(saved[0][2:]) != recipient
        ):
            raise threads.CommentAdmissionRefused(
                "frozen", "comment already admitted; its recipient snapshot is frozen"
            )
        row_id, label = saved[0][:2]
    else:
        label = single_line_text(raw_label, "recipient label", max_len=120, required=True)
        if not _body_mentions_label(str(entry_body or ""), label):
            raise RuntimeError(
                "Direct review delivery requires an explicit @mention in the saved comment matching the recipient."
            )
        existing = conn.execute(
            """
            SELECT id FROM comment_thread_recipients
            WHERE thread_id = ? AND project_id = ? AND kind = ? AND source = ? AND target_id = ?
              AND removed_at IS NULL
            """,
            (thread.id, *recipient),
        ).fetchone()
        if existing is not None:
            row_id = existing[0]
        else:
            (count,) = conn.execute(
                "SELECT COUNT(*) FROM comment_thread_recipients WHERE thread_id = ? AND project_id = ''",
                (thread.id,),
            ).fetchone()
            if int(count) >= threads._RECIPIENT_ROWS_MAX:
                raise RuntimeError("This thread has too many historical recipients; start a new thread.")
            row_id = uuid.uuid4().hex
            conn.execute(
                "INSERT INTO comment_thread_recipients"
                " (id, thread_id, project_id, kind, source, target_id, added_at, removed_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
                (row_id, thread.id, *recipient, time.time()),
            )
    return CommentAdmissionArgs(
        entry_id=entry_id,
        recipients=[{"thread_recipient_id": row_id, "label": label, "agent_id": endpoint.agent_id}],
    ), recipient


def _entry_envelope(conn: Any, thread: CommentThread, number: int, content: str) -> str:
    location = None
    if thread.subject_kind in ("file", "file_mark"):
        # A file comment is named by its thread alone, and says what it points at.
        discussion = thread.ref
        location = file_location(conn, thread.id)
    elif thread.subject_ref is None:
        raise RuntimeError("Action Board comment delivery requires a task or decision reference")
    else:
        # A task's T-<n>/TH-<m> or a decision's D-<n>/TH-<m>.
        discussion = f"{thread.subject_ref}/{thread.ref}"
    return encode_message(
        discussion, thread.subject_kind, number - 1, content,
        home=appspace.LENS_DATA_HOME, location=location,
    )


async def comment_entry_admit_impl(body: CommentEntryAdmitArgs, app_handle: "AppHandle") -> CommentEntryAdmitResult:
    """wire: comments.entry_admit"""
    args = CommentAdmissionArgs(
        entry_id=body.entry_id.strip(), recipients=[r.model_dump() for r in body.recipients],
    )
    endpoint = normalize_file_owner_endpoint(body.file_owner) if body.file_owner is not None else None
    direct_endpoint = (
        normalize_file_owner_endpoint(body.direct_recipient.endpoint)
        if body.direct_recipient is not None
        else None
    )
    authority = host_admission_authority()
    with _comment_write() as conn:
        standalone = None
        if endpoint is not None:
            args, standalone = _file_owner_admission(conn, args.entry_id, endpoint)
        elif direct_endpoint is not None and body.direct_recipient is not None:
            if not body.for_batch:
                raise RuntimeError("Direct review delivery requires the marked-page batch path.")
            args, standalone = _direct_review_admission(
                conn, args.entry_id, direct_endpoint, body.direct_recipient.label,
            )
        # A NEW admission is decided on a membership: it must still be the
        # thread's, in this transaction. A frozen admission's replay (a Retry)
        # is not refused: its audience was decided when it was admitted.
        if body.expected_membership is not None and conn.execute(
            "SELECT 1 FROM comment_entry_admissions WHERE entry_id = ?", (args.entry_id,)
        ).fetchone() is None:
            owner = conn.execute("SELECT thread_id FROM comment_entries WHERE id = ?", (args.entry_id,)).fetchone()
            if owner is not None:
                threads.require_membership(conn, str(owner[0]), body.expected_membership)
        # A NEW admission's rows each have the link the person chose, still
        # current: a link replaced since (same identity) is never frozen.
        if body.expected_links is not None and conn.execute(
            "SELECT 1 FROM comment_entry_admissions WHERE entry_id = ?", (args.entry_id,)
        ).fetchone() is None:
            owner = conn.execute(
                "SELECT e.thread_id, t.project_id FROM comment_entries e JOIN comment_threads t ON t.id = e.thread_id"
                " WHERE e.id = ?",
                (args.entry_id,),
            ).fetchone()
            if owner is not None:
                covering = []
                for part in args.recipients:
                    row = conn.execute(
                        "SELECT project_id, kind, source, target_id FROM comment_thread_recipients"
                        " WHERE id = ? AND thread_id = ?",
                        (part.thread_recipient_id, str(owner[0])),
                    ).fetchone()
                    if row is not None:
                        covering.append(tuple(str(value) for value in row))
                threads.require_links(conn, owner[1], body.expected_links, covering)
        thread, replayed = threads.freeze_comment_recipients(conn, args, authority, file_owner=standalone)
        number, content = conn.execute(
            "SELECT number, body FROM comment_entries WHERE id = ?", (args.entry_id,)
        ).fetchone()
        snapshots = threads._snapshots(conn, [args.entry_id])[args.entry_id]
        if standalone is None:
            message = _entry_envelope(conn, thread, number, content)
        else:
            (snapshot,) = snapshots
            if replayed:
                message = require_file_owner_envelope(conn, snapshot.id)
            else:
                # Capture before returning either an individual dispatch or a
                # candidate for batching. The anchor can move after this commit.
                message = _entry_envelope(conn, thread, number, content)
                conn.execute(
                    "INSERT INTO comment_file_owner_envelopes (entry_recipient_id, message_body) VALUES (?, ?)",
                    (snapshot.id, message),
                )
        # Unified durable dispatch-claim authority (T-660):
        # 1) Never hand out a standalone lens-comment:<snapshotId> dispatch grant
        #    for a comment already claimed by a distinct batch key.
        # 2) For standalone sends (`for_batch=False`), durably reserve the
        #    standalone key BEFORE returning so even a lost local receipt still
        #    blocks the file bar from re-keying this snapshot into a new batch.
        snapshot_ids = [snapshot.id for snapshot in snapshots]
        accepted_ids = {
            snapshot.id
            for snapshot in snapshots
            if snapshot.delivery is not None and snapshot.delivery.state == "accepted_by_bus"
        }
        if snapshot_ids:
            marks = ", ".join("?" for _ in snapshot_ids)
            claims = conn.execute(
                f"""
                SELECT entry_recipient_id, dispatch_key
                FROM comment_dispatch_claims
                WHERE entry_recipient_id IN ({marks})
                """,
                snapshot_ids,
            ).fetchall()
            for snap_id, dispatch_key in claims:
                snap_key = str(snap_id)
                if snap_key in accepted_ids:
                    continue
                if str(dispatch_key) != f"lens-comment:{snap_key}":
                    raise RuntimeError(
                        f"This comment belongs to an unsettled file delivery batch ({dispatch_key}). "
                        "Retry from the file bar to replay that batch instead of sending individually."
                    )
            active_batches = conn.execute(
                f"""
                SELECT m.entry_recipient_id, b.id, b.idempotency_key, b.state
                FROM comment_delivery_batch_members m
                JOIN comment_delivery_batches b ON b.id = m.batch_id
                WHERE m.entry_recipient_id IN ({marks})
                  AND b.state <> 'accepted_by_bus'
                """,
                snapshot_ids,
            ).fetchall()
            for snap_id, _batch_id, idem_key, _bstate in active_batches:
                snap_key = str(snap_id)
                if snap_key in accepted_ids:
                    continue
                if str(idem_key) != f"lens-comment:{snap_key}":
                    raise RuntimeError(
                        f"This comment belongs to an unsettled file delivery batch ({idem_key}). "
                        "Retry from the file bar to replay that batch instead of sending individually."
                    )
            if not body.for_batch:
                now = time.time()
                for snap_id in snapshot_ids:
                    if snap_id in accepted_ids:
                        continue
                    conn.execute(
                        """
                        INSERT INTO comment_dispatch_claims (
                            entry_recipient_id, dispatch_key, batch_id, created_at, updated_at
                        )
                        VALUES (?, ?, NULL, ?, ?)
                        ON CONFLICT(entry_recipient_id) DO NOTHING
                        """,
                        (snap_id, f"lens-comment:{snap_id}", now, now),
                    )
        recipients = [
            CommentDeliveryRecipient(
                snapshot_id=snapshot.id,
                recipient=snapshot.recipient,
                label=snapshot.label,
                delivery_state=snapshot.delivery.state if snapshot.delivery else None,
                message=message,
            )
            for snapshot in snapshots
        ]
    if not replayed:
        event = threads._event(thread, "admitted", entryId=args.entry_id)
        threads.emit_change(app_handle, threads._CHANGE_CHANNEL, event)
    return CommentEntryAdmitResult(
        entry_id=args.entry_id, entry_ref=f"{thread.ref}#{number}", replayed=replayed, recipients=recipients,
    )


async def comment_receipt_record_impl(body: CommentReceiptArgs, app_handle: "AppHandle") -> CommentReceipt:
    """wire: comments.receipt_record"""
    return await record_comment_receipt(body, app_handle)


def _invalid_constant(value: str) -> None:
    raise ValueError(f"invalid JSON constant: {value}")


def _parse_reply(body: str) -> tuple[str, str, str] | None:
    """Read the complete object, or a first-line header followed by its content."""
    if not body.lstrip().startswith("{"):
        return None
    try:
        value = json.loads(body.strip(), parse_constant=_invalid_constant)
        trailing = None
    except (ValueError, RecursionError):
        header, separator, trailing = body.lstrip().partition("\n")
        if not separator:
            return None
        try:
            value = json.loads(header, parse_constant=_invalid_constant)
        except (ValueError, RecursionError):
            return None
    if (not isinstance(value, dict) or value.keys() != {"type", "source", "payload"}
            or value["type"] != "message-thread" or value["source"] not in (TASK_SOURCE, FILE_SOURCE)):
        return None
    payload = value["payload"]
    # A file comment's reply may echo what it points at; that is never stored.
    allowed = {"id", "type", "seq", "content"}
    if value["source"] == FILE_SOURCE:
        allowed |= set(FILE_LOCATION_FIELDS)
    if not isinstance(payload, dict) or payload.keys() - allowed:
        return None
    if (payload.get("type") in ("file","file_mark")) != (value["source"] == FILE_SOURCE):
        return None
    if ("content" in payload) != (trailing is None):
        return None
    fields = payload.get("id"), payload.get("type"), payload.get("content", trailing)
    if not all(isinstance(field, str) for field in fields):
        return None
    try:
        for field in fields:
            field.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return fields


async def file_thread_reply(
    *, provider_id: str, integration_id: str, kind: str, source: str, sender_id: str,
    message_id: str, body: str, app_handle: "AppHandle",
) -> bool:
    """File a gateway observation only against a current link with an accepted send."""
    envelope = _parse_reply(body)
    if envelope is None or not all((provider_id, integration_id, kind, source, sender_id, message_id)):
        return False
    discussion, subject_type, content = envelope
    with _comment_write() as conn:
        subject = lookup_thread(conn, discussion)
        if subject is None or subject[1] != subject_type:
            return False
        thread_id, _ = subject
        target = conn.execute(
            """
            SELECT s.label FROM comment_entries e
            JOIN comment_entry_recipients s ON s.entry_id = e.id
            JOIN project_runtime_links l ON l.project_id = s.project_id
                AND l.kind = s.kind AND l.source = s.source AND l.target_id = s.target_id
            WHERE e.thread_id = ? AND l.kind = ? AND l.source = ? AND l.target_id = ?
                AND ((l.provider_id IS NULL AND l.integration_id IS NULL)
                     OR (l.provider_id = ? AND l.integration_id = ?))
                AND EXISTS (SELECT 1 FROM comment_entry_receipts r WHERE r.entry_recipient_id = s.id
                            AND r.provider_id = ? AND r.state = 'accepted_by_bus')
            ORDER BY e.number DESC LIMIT 1
            """,
            (thread_id, kind, source, sender_id, provider_id, integration_id, provider_id),
        ).fetchone()
        if target is None:
            return False
        thread = threads._require_thread(conn, thread_id)
        if thread.state != "open" and thread.closed_reason is not None and not (thread.closed_reason == "decision decided" and threads.lifecycle.allows_decision_followup(conn, thread.subject_kind, thread.subject_key)):
            return False  # closed with its ticket or decision: takes no new entry
        entry_id = append_agent_reply(conn, thread.id, sender_id, target[0] or sender_id, content,
                                      provider_id=provider_id, message_id=message_id)
    if entry_id:
        threads._export_review_thread(thread)
        threads.emit_change(app_handle, threads._CHANGE_CHANNEL, threads._event(thread, "reply", entryId=entry_id))
    return bool(entry_id)
