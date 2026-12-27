"""Host-owned comment thread reply transaction.

Used by both ``comments.agent_reply`` and the local Unix-socket reply door
(``reply_ingress.py`` ``thread_reply``) so ``lens_thread.py reply`` never opens
Lens SQLite directly, and every saved reply publishes ``comment.added`` on the
Lens event bus (``lens.core/comments``).
"""
from __future__ import annotations

import argparse
import hmac
import json
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bus.core_events import publish_core
from lens.domains.comments import authority, lens_thread, threads
from lens.domains.projects import board_lane
from lens.schemas import CommentAgentReplyArgs, CommentEntry
from lens.stores import comment_lifecycle as lifecycle
from lens.stores import file_reviews
from lens.stores.comment_replies import SCRIPT_PROVIDER_ID, append_agent_reply

if TYPE_CHECKING:
    from pytauri import AppHandle

COMMENTS_LANE = "lens.core/comments"
COMMENT_ADDED_EVENT = "comment.added"


@dataclass(frozen=True)
class ThreadReplyResult:
    thread_id: str
    entry: CommentEntry
    warning: str = ""


def execute_thread_reply(
    *,
    ref: str,
    who: str,
    body: str,
    app_handle: Any,
    home: Path | None = None,
    review_file: Path | None = None,
    base_version: int | None = None,
    for_entry: int | None = None,
    parsed_suggestions: list[dict[str, object]] | None = None,
    emit_legacy_change: bool = False,
) -> ThreadReplyResult:
    """Validate, append one local-script agent reply under the host writer lock,
    and publish ``comment.added`` on ``lens.core/comments`` after commit."""
    args = argparse.Namespace(
        command="reply",
        who=who,
        text=body,
        suggestions=None,
        review_file=review_file,
        base_version=base_version,
        for_entry=for_entry,
    )
    lens_thread._prepare(args, lens_thread._Parser(prog="lens-cmd"))
    suggestions = list(parsed_suggestions or [])
    data_home = (home or Path(authority._data_home())).expanduser()

    export_path: str | None = None
    with threads._comment_write(after_move="refused") as conn:
        found = lens_thread.lookup_thread(conn, ref)
        if found is None:
            if lens_thread._SUBJECT_REF.fullmatch(ref):
                raise ValueError(f"Name a discussion, like {ref}/TH-1; list them with: list {ref}")
            raise ValueError("Unknown Action Board thread.")
        thread_id, _ = found
        thread = threads._require_thread(conn, thread_id)
        if thread.state != "open" and not lifecycle.reopen_for_reply(conn, thread_id):
            raise ValueError(lifecycle.closed_thread_message(ref, lifecycle.closure_reason(conn, thread_id)))
        subject_ref, word = lifecycle.subject_terminal(conn, thread.subject_kind, thread.subject_key)
        if word is not None and not lifecycle.allows_decision_followup(conn, thread.subject_kind, thread.subject_key):
            raise ValueError(f"{subject_ref or ref} is {word}: its discussions are closed")
        if review_file is not None and thread.subject_kind != "file_mark":
            raise ValueError("--review-file requires a file review mark")
        if suggestions and thread.subject_kind not in ("file_mark", "file"):
            raise ValueError("--suggestions requires a file or file review thread")

        raw_subject = conn.execute(
            "SELECT subject_json FROM comment_threads WHERE id = ?",
            (thread_id,),
        ).fetchone()[0]
        target_path: str | None = None
        if thread.subject_kind == "file_mark":
            target_path = file_reviews.canonical(str(thread.subject_key))
        elif thread.subject_kind == "file" and suggestions:
            subject_obj = json.loads(raw_subject)
            target_path = file_reviews.canonical(str(subject_obj["path"]))

        reply_id = append_agent_reply(
            conn, thread_id, args.who, args.who, args.body, provider_id=SCRIPT_PROVIDER_ID,
        )
        if reply_id is None:
            raise ValueError("Could not append the Action Board reply.")

        if review_file is not None:
            returned_version, returned_blob, base_blob, replayed = file_reviews.return_file(
                conn, data_home, thread_id, reply_id, review_file, base_version, args.who, for_entry=for_entry,
            )
            if target_path and Path(target_path).suffix.lower() == ".pdf" and not replayed:
                file_reviews.ensure(conn)
                subject_obj = json.loads(raw_subject) if raw_subject else {}
                mark_page = subject_obj.get("page", 1) if isinstance(subject_obj, dict) else 1
                if isinstance(mark_page, bool) or not isinstance(mark_page, int) or mark_page < 1:
                    mark_page = 1
                payload: dict[str, object] = {
                    "replacementHash": returned_blob,
                    "returnedVersion": returned_version,
                }
                page_diffs = lens_thread._extract_pdf_page_diffs(
                    file_reviews.blob_path(data_home, target_path, base_blob),
                    file_reviews.blob_path(data_home, target_path, returned_blob),
                )
                if page_diffs:
                    payload["pageDiffs"] = page_diffs
                summary = " ".join(args.body.split())[:200] or f"PDF revision v{returned_version} by {args.who}"
                file_reviews.create_suggestion(
                    conn,
                    target_path,
                    author=args.who,
                    kind="pdf_patch",
                    page=mark_page,
                    base_hash=base_blob,
                    thread_id=thread_id,
                    summary=summary,
                    payload=payload,
                )

        if suggestions and target_path is not None:
            base_blob = file_reviews.resolve_suggestion_base(
                conn,
                data_home,
                thread_id,
                str(thread.subject_kind),
                raw_subject,
                target_path,
                args.who,
                base_version=base_version,
                for_entry=for_entry,
            )
            for item in suggestions:
                file_reviews.create_suggestion(
                    conn,
                    target_path,
                    author=args.who,
                    kind=str(item["kind"]),
                    page=int(item["page"]),  # type: ignore[arg-type]
                    base_hash=base_blob,
                    thread_id=thread_id,
                    summary=str(item["summary"]),
                    rect=item["rect"],  # type: ignore[arg-type]
                    before_text=str(item["before_text"]),
                    after_text=str(item["after_text"]),
                    anchor_key=str(item["anchor_key"]),
                    payload=item["payload"],  # type: ignore[arg-type]
                )

        if thread.subject_kind == "file_mark":
            export_path = str(thread.subject_key)

        thread = threads._require_thread(conn, thread_id)
        entry = threads.read_entry_by_number(conn, thread, thread.entry_count)
        if entry is None or entry.id != reply_id:
            raise RuntimeError("Could not read the Action Board reply.")

        event = threads._event(thread, "appended", entryId=entry.id)
        board_lane.stage_thread(conn, event)

    warning = ""
    if export_path is not None:
        with threads._comment_write(after_move="refused") as conn:
            pending = file_reviews.export_sidecar(conn, export_path)
            if pending:
                warning = str(pending)

    # Publish on the Lens event bus so all open thread views (file reader,
    # PDF/image/HTML reviews, Action Board, decisions, peek) update live.
    publish_core(COMMENTS_LANE, COMMENT_ADDED_EVENT, event, by="lens.comments")
    if emit_legacy_change and app_handle is not None:
        threads.emit_change(app_handle, "comment_threads_changed", event)
    return ThreadReplyResult(thread_id=thread.id, entry=entry, warning=warning)


async def agent_reply_impl(body: CommentAgentReplyArgs, app_handle: "AppHandle") -> CommentEntry:
    # Check before opening the connector: even schema initialization belongs
    # to the intended profile only.
    if not hmac.compare_digest(body.expected_profile_binding, authority.profile_binding()):
        raise RuntimeError("Lens profile does not match the requested data home; nothing was written")
    return execute_thread_reply(
        ref=body.ref,
        who=body.who,
        body=body.body,
        app_handle=app_handle,
        emit_legacy_change=True,
    ).entry
