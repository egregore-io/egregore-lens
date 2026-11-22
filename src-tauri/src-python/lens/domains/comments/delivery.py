"""Send-side wire verbs of comment threads (C39 delivery slice).

``comments.entry_admit`` is the backend acting on the OS user's explicit Send
in this Lens: it builds the ``host_local_user`` authority itself (never from
caller fields), admits the saved comment for its explicit thread recipients
(``threads.admit_comment_for_delivery``: one frozen snapshot, one reply
capability per recipient), and returns for each recipient the exact plain
text to send it. It refuses before minting anything when this profile's
reply door is not listening, so no message ever names a door that cannot
answer.

``comments.receipt_record`` records the provider's returned evidence
(``threads.record_comment_receipt``).

The backend sends nothing. The renderer hands the message to the provider
that owns the recipient's runtime-link kind (Nexus for ``nexus-agent``) and
records what it returned.
"""
from __future__ import annotations

import os
import shlex
import sys
from typing import TYPE_CHECKING, Any

from lens.domains.comments.threads import _comment_read, _read_thread, admit_comment_for_delivery
from lens.domains.comments.threads import record_comment_receipt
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

_TITLE_MAX = 200
_PROJECT_MAX = 120
_HEREDOC = "LENS_REPLY"
DOOR_NOT_RUNNING = (
    "replies cannot be received right now: the Lens reply door is not running for this profile,"
    " so nothing was admitted or sent"
)


def _one_line(text: Any, limit: int) -> str:
    value = " ".join(str(text or "").split())
    return value if len(value) <= limit else value[: limit - 1] + "…"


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


def reply_command(request_id: str) -> str:
    """The exact command an agent runs to answer (the reply body on stdin)."""
    from lens.domains.comments import reply_ingress
    from lens.domains.comments.authority import _data_home

    home = os.path.abspath(_data_home())
    return " ".join([
        shlex.quote(sys.executable), "-I", shlex.quote(str(reply_ingress.HELPER_PATH)),
        "--home", shlex.quote(home), request_id, f"<<'{_HEREDOC}'",
    ])


def compose_message(*, task_ref: str, task_title: str, project_name: str, entry_ref: str,
                    author: str, body: str, request_id: str) -> str:
    """Plain, short and self-contained: which task, the comment, how to reply.

    It names the public request id only: the reply key stays in its private
    credential file, which the command reads.
    """
    head = f"[lens] Comment on {task_ref}"
    if task_title:
        head += f" · {_one_line(task_title, _TITLE_MAX)}"
    if project_name:
        head += f" · project {_one_line(project_name, _PROJECT_MAX)}"
    return "\n".join([
        head,
        f"{entry_ref} from {_one_line(author, 120)}:",
        body,
        "",
        "Reply in this thread (one reply, within 24 hours, while Lens is open):",
        reply_command(request_id),
        "<your reply>",
        _HEREDOC,
    ])


def _context(conn: Any, entry_id: str) -> dict[str, Any]:
    entry = conn.execute(
        "SELECT thread_id, number, author_label, body FROM comment_entries WHERE id = ?", (entry_id,)
    ).fetchone()
    if entry is None:
        raise RuntimeError(f"comment not found: {entry_id}")
    thread = _read_thread(conn, str(entry[0]))
    if thread is None:
        raise RuntimeError(f"comment thread not found: {entry[0]}")
    # A task is named by its alias and title; any other subject by its thread.
    task_ref, task_title, project_name = thread.subject_ref or thread.ref, "", ""
    if thread.subject_kind == "task":
        row = conn.execute("SELECT title FROM action_items WHERE id = ?", (thread.subject_key,)).fetchone()
        task_title = str(row[0]) if row else ""
    if thread.project_id:
        row = conn.execute("SELECT name FROM projects WHERE id = ?", (thread.project_id,)).fetchone()
        project_name = str(row[0]) if row else ""
    return {
        "task_ref": task_ref,
        "task_title": task_title,
        "project_name": project_name,
        "entry_ref": f"{thread.ref}#{int(entry[1])}",
        "author": str(entry[2] or "User"),
        "body": str(entry[3]),
    }


async def comment_entry_admit_impl(body: CommentEntryAdmitArgs, app_handle: "AppHandle") -> CommentEntryAdmitResult:
    """wire: comments.entry_admit"""
    from lens.domains.comments import capabilities, reply_ingress
    from lens.domains.comments.threads import _RECEIPT_COLUMNS

    if reply_ingress.listening_door() is None:
        raise RuntimeError(DOOR_NOT_RUNNING)
    authority = host_admission_authority()
    admitted = await admit_comment_for_delivery(
        CommentAdmissionArgs(entry_id=body.entry_id, recipients=[r.model_dump() for r in body.recipients]),
        authority,
        app_handle,
    )
    now_ms = capabilities._now_ms()
    with _comment_read() as conn:
        context = _context(conn, admitted.entry_id)
        recipients = []
        for item in admitted.recipients:
            latest = conn.execute(
                f"SELECT {_RECEIPT_COLUMNS} FROM comment_entry_receipts WHERE entry_recipient_id = ?"
                " ORDER BY number DESC LIMIT 1",
                (item.snapshot_id,),
            ).fetchone()
            recipients.append(CommentDeliveryRecipient(
                snapshot_id=item.snapshot_id,
                recipient=item.recipient,
                label=item.label,
                request_id=item.request_id,
                capability_state=item.capability_state,
                expires_at_ms=item.expires_at_ms,
                credential=item.credential,
                reply_ready=(
                    item.capability_state == "issued"
                    and item.credential == "present"
                    and now_ms < item.expires_at_ms
                ),
                delivery_state=None if latest is None else str(latest[3]),
                message=compose_message(request_id=item.request_id, **context),
            ))
    return CommentEntryAdmitResult(
        entry_id=admitted.entry_id,
        entry_ref=context["entry_ref"],
        replayed=admitted.replayed,
        recipients=recipients,
    )


async def comment_receipt_record_impl(body: CommentReceiptArgs, app_handle: "AppHandle") -> CommentReceipt:
    """wire: comments.receipt_record"""
    return await record_comment_receipt(body, app_handle)
