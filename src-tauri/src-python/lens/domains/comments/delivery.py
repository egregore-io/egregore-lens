"""Record who a local comment was sent to (``comments.entry_address``), keep Nexus's answer
(``comments.receipt_record``) and file the enveloped replies of agents it was sent to.

Lens resolves the owner and the @mentioned agents at Send and hands each one
the comment text through Nexus; it does not admit, freeze, replay, retarget or batch anything.
"""
from __future__ import annotations

import json
import time
import uuid
from typing import TYPE_CHECKING, Any

from lens import appspace
from lens.domains.comments import threads
from lens.domains.comments.file_ownership import _owner_target_key, normalize_file_owner_endpoint
from lens.domains.comments.lens_thread import (
    FILE_LOCATION_FIELDS,
    FILE_SOURCE,
    TASK_SOURCE,
    encode_message,
    file_location,
    lookup_thread,
)
from lens.domains.comments.threads import _comment_read, _comment_write, record_comment_receipt
from lens.stores.comments_moved import discussions_moved
from lens.domains.projects.action_board_rules import entity_id, single_line_text
from lens.stores.comment_replies import append_agent_reply
from lens.schemas import (
    CommentDeliveryRecipient,
    CommentEntryAddressArgs,
    CommentEntryAddressRecipient,
    CommentEntryAddressResult,
    CommentEntryRecipient,
    CommentFileOwnerEndpoint,
    CommentReceipt,
    CommentReceiptArgs,
    CommentThread,
)

if TYPE_CHECKING:
    from pytauri import AppHandle


def _recipient_previously_accepted_on_thread(
    conn: Any,
    thread_id: str,
    current_entry_id: str,
    current_number: int,
    snapshot: CommentEntryRecipient,
) -> bool:
    """True when this recipient already received an accepted preceding comment on this thread (L6)."""
    recipient = snapshot.recipient
    row = conn.execute(
        """
        SELECT 1
        FROM comment_entries e
        JOIN comment_entry_recipients s ON s.entry_id = e.id
        JOIN comment_entry_receipts r ON r.entry_recipient_id = s.id
        WHERE e.thread_id = ?
          AND e.id <> ?
          AND e.number < ?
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
            current_number,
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


def _address_identity(item: CommentEntryAddressRecipient) -> tuple[str, str, str, str]:
    """Shape-only check of the identity the renderer sends through (stored verbatim, never resolved)."""
    r = item.recipient
    project_id = single_line_text(r.project_id, "recipient project_id", max_len=128, required=True) if r.project_id else ""
    return (
        project_id,
        single_line_text(r.kind, "recipient kind", max_len=128, required=True),
        single_line_text(r.source, "recipient source", max_len=512, required=True),
        single_line_text(r.target_id, "recipient target_id", max_len=512, required=True),
    )


async def comment_entry_address_impl(
    body: CommentEntryAddressArgs, app_handle: "AppHandle",
) -> CommentEntryAddressResult:
    """wire: comments.entry_address.

    Records who a saved local comment is sent to, as the renderer resolved them from live data
    at Send (the owner first, then the agents it @mentions), and returns each one's message.
    It sends nothing and decides nothing about delivery: no admission, freeze, replay, link or
    membership proof. Nexus owns delivery; ``comments.receipt_record`` keeps Nexus's answer.
    The same agent addressed again on the same comment reuses its row (a later Send).
    """
    entry_id = entity_id(body.entry_id, "comment id")
    wanted: list[tuple[tuple[str, str, str, str], str, str | None]] = []
    for item in body.recipients:
        identity = _address_identity(item)
        if any(identity == known for known, _label, _agent in wanted):
            continue
        label = single_line_text(item.label, "recipient label", max_len=120, required=True)
        agent_id = (
            single_line_text(item.agent_id, "agent_id", max_len=256, required=True)
            if item.agent_id is not None else None
        )
        wanted.append((identity, label, agent_id))
    with _comment_write(after_move="refused") as conn:
        entry = conn.execute(
            "SELECT thread_id, number, body, kind, source FROM comment_entries WHERE id = ?", (entry_id,)
        ).fetchone()
        if entry is None:
            raise RuntimeError(f"comment not found: {entry_id}")
        if str(entry[3]) not in ("note", "ask") or str(entry[4]) != "local_user":
            raise RuntimeError("only local note and ask comments are sent")
        thread = threads._require_thread(conn, str(entry[0]))
        if thread.state != "open":
            raise RuntimeError(f"comment thread is closed: {thread.id}")
        # A decision discussion whose decision is gone has nothing to send about.
        threads._require_decision(conn, thread)
        number, content = int(entry[1]), str(entry[2])
        now = time.time()
        row_ids: list[str] = []
        labels: dict[str, str] = {}
        for identity, label, agent_id in wanted:
            existing = conn.execute(
                "SELECT id FROM comment_entry_recipients"
                " WHERE entry_id = ? AND project_id = ? AND kind = ? AND source = ? AND target_id = ?",
                (entry_id, *identity),
            ).fetchone()
            if existing is not None:
                row_ids.append(str(existing[0]))
                labels[str(existing[0])] = label
                # A legacy row a removed retarget once hid is this agent's row again.
                if threads._has_superseded_table(conn):
                    conn.execute(
                        "DELETE FROM comment_superseded_snapshots WHERE entry_recipient_id = ?", (str(existing[0]),),
                    )
                continue
            row_id = uuid.uuid4().hex
            link_id = threads._current_link(conn, list(identity)) if identity[0] else None
            conn.execute(
                f"""
                INSERT INTO comment_entry_recipients ({threads._SNAPSHOT_COLUMNS}, origin, mention_ordinal,
                    link_id, label, admission_version)
                VALUES (?, ?, '', ?, ?, ?, ?, ?, NULL, ?, 'thread', NULL, ?, ?, 2)
                """,
                (row_id, entry_id, *identity, agent_id, now, link_id, label),
            )
            row_ids.append(row_id)
            labels[row_id] = label
        rows = {row.id: row for row in threads._snapshots(conn, [entry_id]).get(entry_id, [])}
        recipients = []
        for row_id in row_ids:
            row = rows[row_id]
            first_for_recipient = number == 1 or not _recipient_previously_accepted_on_thread(
                conn, thread.id, entry_id, number, row,
            )
            recipients.append(CommentDeliveryRecipient(
                snapshot_id=row.id,
                recipient=row.recipient,
                label=row.label or labels[row_id],
                delivery_state=row.delivery.state if row.delivery else None,
                message=_entry_envelope(conn, thread, number, content, include_reply=first_for_recipient),
            ))
        notice = threads._stage_change(conn, thread, "addressed", entryId=entry_id)
    threads._notify(app_handle, notice)
    return CommentEntryAddressResult(entry_id=entry_id, entry_ref=f"{thread.ref}#{number}", recipients=recipients)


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
    with _comment_read() as conn:
        if discussions_moved(conn):
            # The host takes the answer in from the message itself, also one to a
            # question from before. Here it is only known not to be a chat message.
            return lookup_thread(conn, discussion) is not None
    with _comment_write(after_move="refused") as conn:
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
        notice = threads._stage_change(conn, thread, "reply", entryId=entry_id) if entry_id else None
    if entry_id:
        threads._export_review_thread(thread)
    threads._notify(app_handle, notice)
    return bool(entry_id)
