"""Freeze local comments for ordinary provider delivery and file enveloped replies."""
from __future__ import annotations

import json
import os
import time
import uuid
from typing import TYPE_CHECKING, Any

from lens import appspace
from lens.domains.comments import threads
from lens.domains.comments.file_ownership import (
    _owner_target_key,
    _read_stored_owner,
    file_owner_identity,
    normalize_file_owner_endpoint,
    require_file_owner_envelope,
)
from lens.domains.comments.file_threads import project_for_path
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
    CommentAdmissionRecipient,
    CommentDeliveryRecipient,
    CommentDirectRecipient,
    CommentEntryAdmitArgs,
    CommentEntryAdmitResult,
    CommentEntryRecipient,
    CommentEntryResetDeliveryArgs,
    CommentEntryResetDeliveryResult,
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
        healed_local = (
            owner is not None
            and owner.direct is not None
            and owner.direct.node is None
            and endpoint.node is None
            and owner.direct.provider_id == endpoint.provider_id
            and owner.direct.gateway_url == endpoint.gateway_url
        )
        if owner is None or (owner.direct != endpoint and not healed_local):
            raise RuntimeError("The assigned file owner changed; choose the owner again before sending.")
        if healed_local and owner.direct != endpoint:
            conn.execute(
                "UPDATE file_owners SET recipient_target_id = ?, updated_at = ? WHERE path = ?",
                (_owner_target_key(endpoint), time.time(), path),
            )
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


def _recipient_previously_accepted_on_thread(
    conn: Any,
    thread_id: str,
    current_entry_id: str,
    snapshot: CommentEntryRecipient,
) -> bool:
    """True when this recipient already received an accepted comment on this thread (T-979)."""
    recipient = snapshot.recipient
    row = conn.execute(
        """
        SELECT 1
        FROM comment_entries e
        JOIN comment_entry_recipients s ON s.entry_id = e.id
        JOIN comment_entry_receipts r ON r.entry_recipient_id = s.id
        WHERE e.thread_id = ?
          AND e.id <> ?
          AND r.state = 'accepted_by_bus'
          AND (
            (s.project_id = ? AND s.kind = ? AND s.source = ? AND s.target_id = ?)
            OR (? IS NOT NULL AND s.source = ? AND s.agent_id = ?)
          )
        LIMIT 1
        """,
        (
            thread_id,
            current_entry_id,
            recipient.project_id,
            recipient.kind,
            recipient.source,
            recipient.target_id,
            snapshot.agent_id,
            recipient.source,
            snapshot.agent_id,
        ),
    ).fetchone()
    return row is not None


def _entry_envelope(
    conn: Any,
    thread: CommentThread,
    number: int,
    content: str,
    *,
    include_reply: bool = False,
) -> str:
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
        include_reply=include_reply,
    )


DIRECT_AGENT_RECIPIENT_PREFIX = "direct-agent:"


def direct_agent_identity(endpoint: CommentFileOwnerEndpoint) -> tuple[str, str, str, str]:
    normalized = normalize_file_owner_endpoint(endpoint)
    return (
        "",
        f"{DIRECT_AGENT_RECIPIENT_PREFIX}{normalized.provider_id}",
        normalized.gateway_url,
        _owner_target_key(normalized),
    )


def _prepare_direct_recipients(
    conn: Any,
    entry_id: str,
    direct_recipients: list[CommentDirectRecipient],
) -> tuple[list[CommentAdmissionRecipient], set[tuple[str, str, str, str]]]:
    """Ensure reserved non-membership rows exist for explicit direct-roster recipients (T-1073 / T-1055)."""
    entry_id = entity_id(entry_id, "comment id")
    row = conn.execute("SELECT thread_id FROM comment_entries WHERE id = ?", (entry_id,)).fetchone()
    if row is None:
        raise RuntimeError(f"comment not found: {entry_id}")
    thread = threads._require_thread(conn, str(row[0]))
    if thread.state != "open":
        raise RuntimeError(f"comment thread is closed: {thread.id}")
    extra: list[CommentAdmissionRecipient] = []
    identities: set[tuple[str, str, str, str]] = set()
    for item in direct_recipients:
        endpoint = normalize_file_owner_endpoint(item.endpoint)
        label = single_line_text(item.label, "recipient label", max_len=120, required=True)
        identity = direct_agent_identity(endpoint)
        if identity in identities:
            continue
        identities.add(identity)
        existing = conn.execute(
            """
            SELECT id FROM comment_thread_recipients
            WHERE thread_id = ? AND project_id = ? AND kind = ? AND source = ? AND target_id = ?
              AND removed_at IS NULL
            """,
            (thread.id, *identity),
        ).fetchone()
        if existing is not None:
            row_id = str(existing[0])
        else:
            (count,) = conn.execute(
                "SELECT COUNT(*) FROM comment_thread_recipients WHERE thread_id = ? AND project_id = ''",
                (thread.id,),
            ).fetchone()
            if int(count) >= threads._RECIPIENT_ROWS_MAX:
                raise RuntimeError("This thread has too many historical direct recipients; start a new thread.")
            row_id = uuid.uuid4().hex
            conn.execute(
                "INSERT INTO comment_thread_recipients"
                " (id, thread_id, project_id, kind, source, target_id, added_at, removed_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
                (row_id, thread.id, *identity, time.time()),
            )
        extra.append(
            CommentAdmissionRecipient(
                thread_recipient_id=row_id,
                label=label,
                agent_id=endpoint.agent_id,
            )
        )
    return extra, identities


async def comment_entry_admit_impl(body: CommentEntryAdmitArgs, app_handle: "AppHandle") -> CommentEntryAdmitResult:
    """wire: comments.entry_admit"""
    args = CommentAdmissionArgs(
        entry_id=body.entry_id.strip(), recipients=[r.model_dump() for r in body.recipients],
    )
    endpoint = normalize_file_owner_endpoint(body.file_owner) if body.file_owner is not None else None
    authority = host_admission_authority()
    with _comment_write() as conn:
        standalone = None
        direct_identities: set[tuple[str, str, str, str]] = set()
        if endpoint is not None:
            args, standalone = _file_owner_admission(conn, args.entry_id, endpoint)
        elif body.direct_recipients:
            extra_direct, direct_identities = _prepare_direct_recipients(
                conn, args.entry_id, body.direct_recipients,
            )
            args = CommentAdmissionArgs(
                entry_id=args.entry_id,
                recipients=[*args.recipients, *extra_direct],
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
                        ident = tuple(str(value) for value in row)
                        if ident not in direct_identities:
                            covering.append(ident)
                if covering or body.expected_links:
                    threads.require_links(conn, owner[1], body.expected_links, covering)
        thread, replayed = threads.freeze_comment_recipients(
            conn,
            args,
            authority,
            file_owner=standalone,
            direct_identities=direct_identities or None,
        )
        number, content = conn.execute(
            "SELECT number, body FROM comment_entries WHERE id = ?", (args.entry_id,)
        ).fetchone()
        snapshots = threads._snapshots(conn, [args.entry_id])[args.entry_id]
        message_by_snapshot: dict[str, str] = {}
        if standalone is None:
            for snapshot in snapshots:
                first_for_recipient = (
                    number == 1
                    or not _recipient_previously_accepted_on_thread(conn, thread.id, args.entry_id, snapshot)
                )
                message_by_snapshot[snapshot.id] = _entry_envelope(
                    conn, thread, number, content, include_reply=first_for_recipient,
                )
        else:
            (snapshot,) = snapshots
            if replayed:
                message_by_snapshot[snapshot.id] = require_file_owner_envelope(conn, snapshot.id)
            else:
                # Capture before returning either an individual dispatch or a
                # candidate for batching. The anchor can move after this commit.
                first_for_recipient = (
                    number == 1
                    or not _recipient_previously_accepted_on_thread(conn, thread.id, args.entry_id, snapshot)
                )
                message = _entry_envelope(
                    conn, thread, number, content, include_reply=first_for_recipient,
                )
                conn.execute(
                    "INSERT INTO comment_file_owner_envelopes (entry_recipient_id, message_body) VALUES (?, ?)",
                    (snapshot.id, message),
                )
                message_by_snapshot[snapshot.id] = message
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
                message=message_by_snapshot[snapshot.id],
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


async def comment_entry_reset_delivery_impl(
    body: CommentEntryResetDeliveryArgs, app_handle: "AppHandle",
) -> CommentEntryResetDeliveryResult:
    """wire: comments.entry_reset_delivery

    Clears a non-accepted delivery admission and its failed/stuck snapshots,
    receipts, dispatch claims, and batch memberships so the saved comment
    returns to clean unsent draft state and can be retargeted or cleared.
    Refuses if any snapshot or batch was already ``accepted_by_bus``; refuses
    ``unknown`` unless ``allow_unknown`` is explicitly set.
    """
    entry_id = entity_id(body.entry_id, "comment id")
    revoked: list[str] = []
    cleared = False
    thread: CommentThread | None = None
    with _comment_write() as conn:
        row = conn.execute(
            "SELECT thread_id FROM comment_entries WHERE id = ?", (entry_id,)
        ).fetchone()
        if row is None:
            raise RuntimeError(f"comment not found: {entry_id}")
        thread = threads._require_thread(conn, str(row[0]))
        if thread.state != "open":
            raise RuntimeError(f"comment thread is closed: {thread.id}")
        snapshots = threads._snapshots(conn, [entry_id])[entry_id]
        has_admission = conn.execute(
            "SELECT 1 FROM comment_entry_admissions WHERE entry_id = ? LIMIT 1", (entry_id,)
        ).fetchone() is not None
        if not snapshots and not has_admission:
            return CommentEntryResetDeliveryResult(entry_id=entry_id, cleared=False)
        snapshot_ids = [snap.id for snap in snapshots]
        for snap in snapshots:
            state = snap.delivery.state if snap.delivery is not None else None
            if state == "accepted_by_bus":
                raise RuntimeError(
                    "This comment was already sent and cannot be cleared or retargeted."
                )
            if state == "unknown" and not body.allow_unknown:
                raise RuntimeError(
                    "This comment may already have been sent; confirm clearing before retargeting."
                )
        tables = {
            str(r[0])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
        }
        batch_ids: list[str] = []
        if snapshot_ids and "comment_delivery_batch_members" in tables and "comment_delivery_batches" in tables:
            marks = ", ".join("?" for _ in snapshot_ids)
            batches = conn.execute(
                f"""
                SELECT DISTINCT b.id, b.state
                FROM comment_delivery_batches b
                JOIN comment_delivery_batch_members m ON m.batch_id = b.id
                WHERE m.entry_recipient_id IN ({marks})
                """,
                snapshot_ids,
            ).fetchall()
            for batch_id, batch_state in batches:
                if str(batch_state) == "accepted_by_bus":
                    raise RuntimeError(
                        "This comment was already sent in a batch and cannot be cleared or retargeted."
                    )
                if str(batch_state) == "unknown" and not body.allow_unknown:
                    raise RuntimeError(
                        "This comment belongs to an unconfirmed batch send; confirm clearing before retargeting."
                    )
                batch_ids.append(str(batch_id))
        if snapshot_ids:
            marks = ", ".join("?" for _ in snapshot_ids)
            revoked = threads.capabilities().revoke_issued(
                conn, f"entry_recipient_id IN ({marks})", tuple(snapshot_ids), "cancelled",
            )
            if "comment_dispatch_claims" in tables:
                conn.execute(
                    f"DELETE FROM comment_dispatch_claims WHERE entry_recipient_id IN ({marks})",
                    snapshot_ids,
                )
            if "comment_file_owner_envelopes" in tables:
                conn.execute(
                    f"DELETE FROM comment_file_owner_envelopes WHERE entry_recipient_id IN ({marks})",
                    snapshot_ids,
                )
            if "comment_delivery_batch_members" in tables:
                conn.execute(
                    f"DELETE FROM comment_delivery_batch_members WHERE entry_recipient_id IN ({marks})",
                    snapshot_ids,
                )
            for batch_id in batch_ids:
                remaining = conn.execute(
                    "SELECT 1 FROM comment_delivery_batch_members WHERE batch_id = ? LIMIT 1",
                    (batch_id,),
                ).fetchone()
                if remaining is None:
                    conn.execute(
                        "DELETE FROM comment_delivery_batches WHERE id = ? AND state <> 'accepted_by_bus'",
                        (batch_id,),
                    )
            conn.execute(
                f"DELETE FROM comment_entry_receipts WHERE entry_recipient_id IN ({marks})",
                snapshot_ids,
            )
        conn.execute("DELETE FROM comment_entry_recipients WHERE entry_id = ?", (entry_id,))
        conn.execute("DELETE FROM comment_entry_admissions WHERE entry_id = ?", (entry_id,))
        cleared = True
    if revoked:
        threads.capabilities().tidy_credentials(revoked)
    if cleared and thread is not None:
        threads.emit_change(
            app_handle,
            threads._CHANGE_CHANNEL,
            threads._event(thread, "delivery_reset", entryId=entry_id),
        )
    return CommentEntryResetDeliveryResult(entry_id=entry_id, cleared=cleared)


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
            # Also match an accepted direct-roster send (unlinked @mention or standalone owner).
            target = conn.execute(
                """
                SELECT s.label FROM comment_entries e
                JOIN comment_entry_recipients s ON s.entry_id = e.id
                WHERE e.thread_id = ? AND s.project_id = '' AND s.source = ? AND s.agent_id = ?
                    AND (s.kind = ? OR s.kind = ?)
                    AND EXISTS (SELECT 1 FROM comment_entry_receipts r WHERE r.entry_recipient_id = s.id
                                AND r.provider_id = ? AND r.state = 'accepted_by_bus')
                ORDER BY e.number DESC LIMIT 1
                """,
                (
                    thread_id,
                    source,
                    sender_id,
                    f"{DIRECT_AGENT_RECIPIENT_PREFIX}{provider_id}",
                    f"file-owner:{provider_id}",
                    provider_id,
                ),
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
