"""Stdlib-only agent reply storage shared by the board script and provider ingress."""
from __future__ import annotations

import sqlite3
import time
import uuid

SCRIPT_PROVIDER_ID = "lens.thread-script"


def append_agent_reply(
    conn: sqlite3.Connection, thread_id: str, author_id: str, author_label: str,
    body: str, *, provider_id: str, message_id: str | None = None,
) -> str | None:
    """Append under the caller's BEGIN IMMEDIATE, or ignore a repeated provider message.

    The frozen comment_entries schema stores agent replies in the relay shape.
    The local script uses its own provider namespace and entry UUID for both
    ids. No Nexus message or delivery receipt exists for a local write.
    """
    from lens.stores.comment_lifecycle import reopen_for_reply

    entry_id = uuid.uuid4().hex
    inserted = conn.execute(
        """INSERT INTO comment_entries (id, thread_id, number, kind, author_type,
               author_id, author_label, source, relay_provider_id, relay_message_id, body, created_at)
           SELECT ?, ?, COALESCE(MAX(number), 0) + 1, 'reply', 'agent', ?, ?, 'relay', ?, ?, ?, ?
           FROM comment_entries WHERE thread_id = ?
           ON CONFLICT(relay_provider_id, relay_message_id) WHERE relay_message_id IS NOT NULL
           DO NOTHING""",
        (entry_id, thread_id, author_id, author_label, provider_id, message_id or entry_id,
         body, time.time(), thread_id),
    ).rowcount
    if inserted:
        reopen_for_reply(conn, thread_id)
    return entry_id if inserted else None
