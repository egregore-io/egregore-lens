"""The local CLI's ticket reply, through the host-owned comment transaction.

This is the existing script provenance, not verified provider authorship or a
capability reply. The profile witness selects a data home; it grants no policy.
"""
from __future__ import annotations

import argparse
import hmac
from typing import TYPE_CHECKING

from lens.domains.comments import authority, lens_thread, threads
from lens.schemas import CommentAgentReplyArgs, CommentEntry
from lens.stores import comment_lifecycle as lifecycle
from lens.stores.comment_replies import SCRIPT_PROVIDER_ID, append_agent_reply

if TYPE_CHECKING:
    from pytauri import AppHandle


async def agent_reply_impl(body: CommentAgentReplyArgs, app_handle: "AppHandle") -> CommentEntry:
    # Check before opening the connector: even schema initialization belongs
    # to the intended profile only.
    if not hmac.compare_digest(body.expected_profile_binding, authority.profile_binding()):
        raise RuntimeError("Lens profile does not match the requested data home; nothing was written")

    args = argparse.Namespace(command="reply", who=body.who, text=body.body, suggestions=None)
    lens_thread._prepare(args, lens_thread._Parser(prog="lens"))
    with threads._comment_write() as conn:
        # Resolve the combined reference under the same writer lock as the
        # existing isolated script. A TH alias belonging to another ticket
        # cannot be used to reply here.
        found = lens_thread.lookup_thread(conn, body.ref)
        if found is None:
            raise ValueError("Unknown Action Board thread.")
        thread_id, _ = found
        thread = threads._require_thread(conn, thread_id)
        if thread.state != "open" and not lifecycle.reopen_for_reply(conn, thread_id):
            raise ValueError(lifecycle.closed_thread_message(body.ref, lifecycle.closure_reason(conn, thread_id)))
        ref, word = lifecycle.subject_terminal(conn, thread.subject_kind, thread.subject_key)
        if word is not None and not lifecycle.allows_decision_followup(conn, thread.subject_kind, thread.subject_key):
            raise ValueError(f"{ref or body.ref} is {word}: its discussions are closed")
        reply_id = append_agent_reply(
            conn, thread_id, args.who, args.who, args.body, provider_id=SCRIPT_PROVIDER_ID,
        )
        if reply_id is None:
            raise ValueError("Could not append the Action Board reply.")
        thread = threads._require_thread(conn, thread_id)
        entry = threads.read_entry_by_number(conn, thread, thread.entry_count)
        if entry is None or entry.id != reply_id:
            raise RuntimeError("Could not read the Action Board reply.")
    threads.emit_change(app_handle, "comment_threads_changed", threads._event(thread, "appended", entryId=entry.id))
    return entry
