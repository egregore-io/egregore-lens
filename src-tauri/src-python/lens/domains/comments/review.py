"""File review commands. History, delivery and recipients use ordinary threads."""

from __future__ import annotations

import base64
import hashlib
import json
import time
import uuid
from pathlib import Path

from lens import appspace
from lens.bridge_events import emit_change
from lens.domains.comments import threads
from lens.domains.comments.file_threads import project_for_path
from lens.domains.projects._helpers import _validate_project_id
from lens.domains.projects.action_board_rules import multiline_text, single_line_text
from lens.schemas import reviews as wire
from lens.stores import comment_lifecycle, file_reviews as files


def _entries(conn, thread):
    rows = conn.execute(
        f"SELECT {threads._ENTRY_READ_COLUMNS} FROM comment_entries WHERE thread_id=? ORDER BY number",
        (thread.id,),
    ).fetchall()
    return threads._entries_from_rows(conn, rows, thread)


def _view(conn, path):
    marks = []
    for tid, number, kept, addressed, seq, repeat in conn.execute(
        """SELECT m.thread_id,number,kept_version,addressed_version,addressed_entry,COALESCE(r.through_entry,0)
           FROM review_marks m LEFT JOIN review_repeat r ON m.thread_id=r.thread_id
           WHERE path=? AND hidden=0 ORDER BY number""",
        (path,),
    ):
        thread = threads._require_thread(conn, tid)
        entries = _entries(conn, thread)
        latest = next(
            e for e in reversed(entries) if e.author.type == "user" and e.kind in ("note", "ask")
        )
        sent = (
            latest.number > repeat
            and bool(latest.recipients)
            and all(r.delivery and r.delivery.state == "accepted_by_bus" for r in latest.recipients)
        )
        if seq is not None and latest.number > seq:
            addressed = None
        reply = next(
            (e for e in reversed(entries) if e.author.type == "agent" and e.number > latest.number), None
        )
        # The receipt proves dispatch. The badge means awaiting an agent's
        # return; only an explicit version-bearing agent reply marks a pin ready.
        working = bool(sent and addressed is None and thread.state == "open" and reply is None)
        recipients = latest.recipients
        agent = (
            reply.author.label
            if reply
            else (recipients[0].label or recipients[0].recipient.target_id if recipients else None)
        )
        s = thread.subject
        marks.append(
            wire.ReviewMark(
                number=number,
                thread=thread,
                entries=entries,
                version=s["version"],
                page=s["page"],
                rect=s["rect"],
                key=s.get("key"),
                quote=s.get("quote"),
                kept_version=kept,
                addressed_version=addressed,
                sent=sent,
                working=working,
                agent=agent,
            )
        )
    return wire.ReviewFile(
        path=path,
        project_id=project_for_path(conn, path),
        versions=files.versions(conn, path),
        marks=marks,
        suggestions=files.suggestions(conn, path),
    )


def _head(conn, path):
    files.ensure(conn)
    files.observe(conn, appspace.LENS_DATA_HOME, path)


def _fresh(conn, path, n):
    if files.version(conn, path)[0] != n:
        raise ValueError("Review version changed. Reopen the latest version before saving.")


def _view_export(path, created=None):
    # Snapshot and sidecar bookkeeping are serialized, AFTER the substantive
    # change commits. A read-only folder cannot roll back a durable note.
    with threads._comment_write(after_move="unaffected") as conn:
        state = _view(conn, path)
        state.sidecar_error = files.export_sidecar(conn, path)
        state.created_thread_id = created
        return state


def open_review(body):
    path = files.canonical(body.path)
    # Fast read-only path for unchanged periodic polls: avoid taking two
    # BEGIN IMMEDIATE write locks every 4.5 s when disk_stamp and sidecar are current.
    with threads._comment_read() as conn:
        if files.is_observed_unchanged(conn, path):
            can_skip_write, sidecar_error = files.sidecar_readonly_status(conn, path)
            if can_skip_write:
                state = _view(conn, path)
                state.sidecar_error = sidecar_error
                return state
    with threads._comment_write(after_move="unaffected") as conn:
        _head(conn, path)
    return _view_export(path)


def content(body):
    path = files.canonical(body.path)
    with threads._comment_read() as conn:
        _, _, blob, _ = files.version(conn, path, body.version)
    if body.source_only:
        # C47: Electron reads the pinned file itself. No HTML crosses this bridge.
        if Path(path).suffix.lower() not in (".html", ".htm"):
            raise ValueError("Only HTML review snapshots are available for mock-ups.")
        return wire.ReviewContent(data_url="", source_hash=blob)
    data, _ = files.read_bytes(str(files.blob_path(appspace.LENS_DATA_HOME, path, blob)))
    if hashlib.sha256(data).hexdigest() != blob:
        raise ValueError("Stored rendition failed its integrity check")
    mime = files.MEDIA[Path(path).suffix.lower()]
    return wire.ReviewContent(
        data_url=f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}", source_hash=blob
    )


def _author(author):
    return (
        single_line_text(author.id, "author id", max_len=128, required=True),
        single_line_text(author.label, "author label", max_len=120, required=True),
    )


def note(body, handle):
    path = files.canonical(body.path)
    text = multiline_text(body.body, "comment body", max_len=8000)
    if not text.strip():
        raise ValueError("A note needs text")
    author_id, label = _author(body.author)
    now = time.time()
    with threads._comment_write(after_move="refused") as conn:
        _head(conn, path)
        _, fingerprint, _, _ = files.version(conn, path, body.version)
        project = project_for_path(conn, path)
        if project is None and body.project_id:
            project = _validate_project_id(body.project_id)
            if not conn.execute("SELECT 1 FROM projects WHERE id=?", (project,)).fetchone():
                raise ValueError("Unknown review project")
        number = conn.execute(
            "SELECT COALESCE(MAX(number),0)+1 FROM review_marks WHERE path=?", (path,)
        ).fetchone()[0]
        subject = dict(
            kind="file_mark",
            v=1,
            path=path,
            version=body.version,
            contentHash=fingerprint,
            number=number,
            page=body.page,
            rect=list(body.rect),
            key=body.key,
            quote=body.quote,
        )
        tid, _ = comment_lifecycle.insert_thread(
            conn,
            subject_kind="file_mark",
            subject_version=1,
            subject_key=path,
            subject_json=json.dumps(subject, ensure_ascii=False),
            project_id=project,
            title=None,
            now=now,
        )
        conn.execute(
            "INSERT INTO review_marks (thread_id,path,number) VALUES (?,?,?)", (tid, path, number)
        )
        eid = uuid.uuid4().hex
        conn.execute(
            """INSERT INTO comment_entries(id,thread_id,number,kind,author_type,author_id,author_label,
            source,body,created_at) VALUES (?,?,1,'note','user',?,?,'local_user',?,?)""",
            (eid, tid, author_id, label, text, now),
        )
        thread = threads._require_thread(conn, tid)
    emit_change(handle, threads._CHANGE_CHANNEL, threads._event(thread, "opened", entryId=eid))
    return _view_export(path, tid)


def _publish_review_change(path: str, change: str, *, thread_id: str | None = None) -> None:
    from lens.bus.core_events import publish_core

    key = (thread_id or path)[:256]
    publish_core(
        "lens.core/comments",
        "review.changed",
        {
            "threadId": key,
            "subjectKind": "file_mark",
            "subjectKey": path[:1024],
            "path": path[:1024],
            "change": change,
        },
        by="lens.comments",
    )


def edit(body):
    path = files.canonical(body.path)
    _, label = _author(body.author)
    if files.MEDIA[Path(path).suffix.lower()].startswith("image/"):
        raise ValueError("An image has no editable text")
    with threads._comment_write(after_move="unaffected") as conn:
        _head(conn, path)
        _fresh(conn, path, body.version)
        _, _, blob, raw = files.version(conn, path)
        current = {e["key"]: e for e in json.loads(raw)}
        for edit in body.edits:
            old = current.get(edit.key)
            if old and old["after"] != edit.before:
                raise ValueError("Text changed before this edit")
            if edit.before == edit.after:
                continue
            patch = edit.model_dump()
            if old:
                patch["before"] = old["before"]
            if patch["before"] == patch["after"]:
                current.pop(edit.key, None)
            else:
                current[edit.key] = patch
        edits = list(current.values())
        if edits == json.loads(raw):
            raise ValueError("No text changes to save")
        if len(json.dumps(edits, ensure_ascii=False).encode()) > 512 * 1024:
            raise ValueError("Review text edits exceed 512 KiB")
        files.revision(conn, path, blob, label, edits)
    _publish_review_change(path, "edited")
    return _view_export(path)


def change_mark(body, remove):
    path = files.canonical(body.path)
    with threads._comment_write(after_move="refused") as conn:
        _head(conn, path)
        if remove:
            changed = conn.execute(
                "UPDATE review_marks SET hidden=1 WHERE thread_id=? AND path=? AND hidden=0",
                (body.thread_id, path),
            ).rowcount
        else:
            files.version(conn, path, body.version)
            changed = conn.execute(
                "SELECT 1 FROM review_marks WHERE thread_id=? AND path=? AND hidden=0",
                (body.thread_id, path),
            ).fetchone()
            if changed:
                files.reset_request(conn, body.thread_id, body.version)
        if not changed:
            raise ValueError("Unknown review mark on this file")
    _publish_review_change(path, "mark_removed" if remove else "mark_kept", thread_id=body.thread_id)
    return _view_export(path)


def send_entry(body, handle):
    path = files.canonical(body.path)
    author_id, label = _author(body.author)
    with threads._comment_write(after_move="refused") as conn:
        row = conn.execute(
            """SELECT COALESCE(r.through_entry,0) FROM review_marks m
            LEFT JOIN review_repeat r ON r.thread_id=m.thread_id
            WHERE m.path=? AND m.thread_id=? AND m.hidden=0""",
            (path, body.thread_id),
        ).fetchone()
        if not row:
            raise ValueError("Unknown review mark on this file")
        thread = threads._require_thread(conn, body.thread_id)
        if thread.state != "open":
            raise ValueError("Reopen the note before sending")
        if body.version is not None:
            files.version(conn, path, body.version)
        if body.entry_id is not None:
            requested_id = body.entry_id.strip()
            if not requested_id:
                raise ValueError("Unknown review note entry on this thread")
            exact = conn.execute(
                """SELECT number,body,id FROM comment_entries WHERE id=? AND thread_id=?
                AND author_type='user' AND kind IN ('note','ask')""",
                (requested_id, thread.id),
            ).fetchone()
            if exact is None:
                raise ValueError("Unknown review note entry on this thread")
            if body.version is not None:
                files.record_send_version(conn, thread.id, int(exact[0]), int(body.version))
            return threads._read_entry(conn, thread, exact[0])
        latest = conn.execute(
            """SELECT number,body,id FROM comment_entries WHERE thread_id=?
            AND author_type='user' AND kind IN ('note','ask') ORDER BY number DESC LIMIT 1""",
            (thread.id,),
        ).fetchone()
        previously_admitted = conn.execute(
            "SELECT 1 FROM comment_entry_recipients WHERE entry_id=? LIMIT 1", (latest[2],)
        ).fetchone()
        if latest[0] > row[0] or not previously_admitted:
            if body.version is not None:
                files.record_send_version(conn, thread.id, int(latest[0]), int(body.version))
            return threads._read_entry(conn, thread, latest[0])
        number = thread.entry_count + 1
        conn.execute(
            """INSERT INTO comment_entries(id,thread_id,number,kind,author_type,author_id,
            author_label,source,body,created_at) VALUES(?,?,?,'note','user',?,?,'local_user',?,?)""",
            (uuid.uuid4().hex, thread.id, number, author_id, label, latest[1], time.time()),
        )
        if body.version is not None:
            files.record_send_version(conn, thread.id, int(number), int(body.version))
        entry = threads._read_entry(conn, thread, number)
    threads._export_review_thread(thread)
    emit_change(handle, threads._CHANGE_CHANNEL, threads._event(thread, "appended", entryId=entry.id))
    return entry


def record_save(body):
    path = files.canonical(body.path)
    author = single_line_text(body.author, "author", max_len=120, required=True)
    summary = single_line_text(body.summary, "summary", max_len=500, required=False)
    with threads._comment_write(after_move="unaffected") as conn:
        _, conflict_ids = files.record_save_with_conflicts(
            conn,
            appspace.LENS_DATA_HOME,
            path,
            author=author,
            summary=summary,
            kind=body.kind,
            merge_window_sec=body.merge_window_sec,
            expected_sha256=body.expected_sha256,
            accepted_suggestion_ids=body.accepted_suggestion_ids,
            mark_rebinds=[
                (item.thread_id, item.page, item.key)
                for item in body.mark_rebinds
            ],
        )
    _publish_review_change(path, "saved")
    view = _view_export(path)
    if conflict_ids:
        view = view.model_copy(update={"conflict_suggestion_ids": conflict_ids})
    return view


def suggestion_create(body):
    path = files.canonical(body.path)
    author = single_line_text(body.author, "author", max_len=120, required=True)
    summary = multiline_text(body.summary, "summary", max_len=1000)
    thread_id = (
        single_line_text(body.thread_id, "thread_id", max_len=128, required=False) or None
        if body.thread_id is not None
        else None
    )
    anchor_key = single_line_text(body.anchor_key, "anchor_key", max_len=2048, required=False)
    with threads._comment_write(after_move="refused") as conn:
        _head(conn, path)
        base_hash = (
            single_line_text(body.base_hash, "base_hash", max_len=128, required=True)
            if body.base_hash is not None
            else files.version(conn, path)[2]
        )
        files.create_suggestion(
            conn,
            path,
            author=author,
            kind=body.kind,
            page=body.page,
            base_hash=base_hash,
            thread_id=thread_id,
            summary=summary,
            rect=body.rect.model_dump() if body.rect else None,
            before_text=body.before_text,
            after_text=body.after_text,
            anchor_key=anchor_key,
            payload=body.payload,
        )
    _publish_review_change(path, "suggestion_created", thread_id=thread_id)
    return _view_export(path)


def suggestion_set_status(body):
    path = files.canonical(body.path)
    suggestion_id = single_line_text(body.suggestion_id, "suggestion_id", max_len=128, required=True)
    with threads._comment_write(after_move="refused") as conn:
        _head(conn, path)
        files.set_suggestion_status(conn, path, suggestion_id, body.status)
    _publish_review_change(path, f"suggestion_{body.status}")
    return _view_export(path)


def restore_version(body):
    path = files.canonical(body.path)
    with threads._comment_read() as conn:
        ver_num, _, blob, raw_edits = files.version(conn, path, body.version)
    if json.loads(raw_edits):
        raise ValueError(
            "This legacy review version contains unbaked text overlays that cannot be restored as raw PDF bytes."
        )
    blob_file = files.blob_path(appspace.LENS_DATA_HOME, path, blob)
    actual_sha, _, data = files._hash_and_maybe_read(
        str(blob_file), max_blob_bytes=files.MAX_HISTORY_BLOB_BYTES
    )
    if actual_sha != blob or data is None:
        raise ValueError("Stored rendition failed its integrity check")
    mime = files.MEDIA[Path(path).suffix.lower()]
    size_bytes = len(data)
    inline_data_url = (
        f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
        if size_bytes <= files.MAX_BYTES
        else ""
    )
    return wire.ReviewRestoreVersion(
        path=path,
        version=ver_num,
        hash=blob,
        data_url=inline_data_url,
        size_bytes=size_bytes,
        blob_path=str(blob_file),
    )
