"""Freeze local comments for ordinary provider delivery and file enveloped replies."""
from __future__ import annotations

import json
import os
import time
import uuid
from typing import TYPE_CHECKING, Any

from lens.domains.comments import threads
from lens.domains.comments.lens_thread import encode_message, lookup_thread
from lens.domains.comments.threads import _comment_read, _comment_write, record_comment_receipt
from lens.schemas import (
    CommentAdmissionArgs,
    CommentDeliveryRecipient,
    CommentEntryAdmitArgs,
    CommentEntryAdmitResult,
    CommentReceipt,
    CommentReceiptArgs,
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


async def comment_entry_admit_impl(body: CommentEntryAdmitArgs, app_handle: "AppHandle") -> CommentEntryAdmitResult:
    """wire: comments.entry_admit"""
    args = CommentAdmissionArgs(
        entry_id=body.entry_id.strip(), recipients=[r.model_dump() for r in body.recipients],
    )
    authority = host_admission_authority()
    with _comment_write() as conn:
        thread, replayed = threads.freeze_comment_recipients(conn, args, authority)
        if thread.subject_ref is None:
            raise RuntimeError("Action Board comment delivery requires a task reference")
        number, content = conn.execute(
            "SELECT number, body FROM comment_entries WHERE id = ?", (args.entry_id,)
        ).fetchone()
        message = encode_message(f"{thread.subject_ref}/{thread.ref}", thread.subject_kind, number - 1, content)
        recipients = [
            CommentDeliveryRecipient(
                snapshot_id=snapshot.id,
                recipient=snapshot.recipient,
                label=snapshot.label,
                delivery_state=snapshot.delivery.state if snapshot.delivery else None,
                message=message,
            )
            for snapshot in threads._snapshots(conn, [args.entry_id])[args.entry_id]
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
            or value["type"] != "message-thread" or value["source"] != "action-board"):
        return None
    payload = value["payload"]
    if not isinstance(payload, dict) or payload.keys() - {"id", "type", "seq", "content"}:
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
        entry_id = uuid.uuid4().hex
        # The existing unique relay-message index guards all threads, including on replay.
        appended = conn.execute(
            f"""
            INSERT INTO comment_entries ({threads._ENTRY_COLUMNS})
            VALUES (?, ?, ?, 'reply', 'agent', ?, ?, 'relay', ?, ?, ?, ?)
            ON CONFLICT(relay_provider_id, relay_message_id) WHERE relay_message_id IS NOT NULL DO NOTHING
            """,
            (entry_id, thread.id, thread.entry_count + 1, sender_id, target[0] or sender_id,
             provider_id, message_id, content, time.time()),
        ).rowcount
    if appended:
        threads.emit_change(app_handle, threads._CHANGE_CHANNEL, threads._event(thread, "reply", entryId=entry_id))
    return bool(appended)
