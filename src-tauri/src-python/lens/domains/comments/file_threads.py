"""File-reader comments: current anchors, observed changes and the change log.

A ``file`` thread's subject is its placement as captured (path, lines,
block, anchor text, optional quote). This module keeps what changes after it
(``lens.stores.file_comments_schema``):

- opening a file thread records its captured lines in ``placed`` state;
- ``comments.file_observe`` is the one verb that reads a commented file. When
  the file differs from its baseline it relocates every file comment (including
  list items) by its saved anchor text. It records one change entry with a
  short diff, replaces the baseline and emits ``comment_threads_changed``
  (``change: "file_changed"``). A comment whose anchor text was rewritten or
  removed links to that entry and stays visible as ``edited`` or ``drifted``
  (outdated); none is dropped or hidden;
- ``comments.file_changes_list`` pages a file's change entries.

A file without comment threads is never read, compared or remembered.
"""
from __future__ import annotations

import hashlib
import json
import os
import time
import uuid
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.comments.file_anchors import Placement, relocate, short_diff, split_lines
from lens.domains.comments.subjects import absolute_path
from lens.domains.projects import _helpers as project_helpers
from lens.domains.projects._helpers import _project_ms
from lens.stores.blocking import run_blocking
from lens.stores.ref_counters import allocate_ref_number
from lens.schemas import (
    CommentFileAnchor,
    CommentFileChange,
    CommentFileChangesListArgs,
    CommentFileChangesListResult,
    CommentFileMoved,
    CommentFileObserveArgs,
    CommentFileObserveResult,
    CommentThread,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

#: Larger files are not compared (their comments keep their last placement).
MAX_FILE_BYTES = 2 * 1024 * 1024
_CHANGES_LIMIT_MAX = 100
_HEALED_BASELINES_MAX = 1024
_HEALED_BASELINES: set[tuple[str, str, str]] = set()
_CHANGE_COLUMNS = (
    "id, ref_number, path, changed_at, recorded_at, author, added, removed, diff, truncated, moved_json"
)


def change_ref(ref_number: Any) -> str:
    return f"FC-{int(ref_number)}"


def nerve_center_project(conn: Any, path: str) -> str | None:
    """The existing project whose own Lens folder (``<data home>/projects/<id>/``,
    its Nerve Center) holds ``path``, else None. A string rule on the data
    home as Lens resolved it; never touches the filesystem."""
    root = str(project_helpers.LENS_DATA_HOME / "projects").rstrip("/") + "/"
    if not path.startswith(root):
        return None
    project_id, _, rest = path[len(root):].partition("/")
    if not project_id or not rest:
        return None
    row = conn.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone()
    return None if row is None else str(row[0])


def _is_project_page(conn: Any, path: str) -> bool:
    """C45 page paths only, never ordinary Markdown in a linked repository."""
    if not path.endswith(".md"):
        return False
    canonical = os.path.realpath(path)
    project_id = nerve_center_project(conn, canonical)
    if project_id is None:
        return False
    from lens.domains.projects.nerve_history import _string_reason

    home = project_helpers._project_internal_workspace_dir(project_id)
    return _string_reason(os.path.relpath(canonical, home)) is None


def project_for_path(conn: Any, path: str) -> str | None:
    """The project a file belongs to, else None.

    A document inside a project's own Nerve Center folder belongs to that
    project. Otherwise the deepest linked workspace folder (C44 ``repo``/
    ``folder`` rows, not Lens's internal ones) containing the physical file
    wins. C44 stores the selected spelling but identifies folders by
    realpath, whereas the Editor opens the resolved path. Compare only
    their resolved locations here, so aliases cannot outrank deeper roots
    and a symlink escaping a root is not part of its project. This resolves
    path metadata for classification only, without reading file contents or
    replacing the caller's normalized key.
    """
    own = nerve_center_project(conn, path)
    if own is not None:
        return own
    canonical_path = os.path.realpath(path)
    if canonical_path != path:
        own = nerve_center_project(conn, canonical_path)
        if own is not None:
            return own
    best: tuple[int, str] | None = None
    rows = conn.execute(
        """
        SELECT r.project_id, r.path, r.metadata_json FROM project_resources r
        JOIN projects p ON p.id = r.project_id
        WHERE r.path IS NOT NULL AND r.path <> '' AND r.kind IN ('repo', 'folder')
          AND r.role NOT IN ('internal', 'session_internal')
        """
    ).fetchall()
    for project_id, root, metadata_json in rows:
        root = str(root)
        try:
            metadata = json.loads(str(metadata_json or "{}"))
        except ValueError:
            metadata = {}
        if not root.startswith("/") or (isinstance(metadata, dict) and metadata.get("lens_internal") is True):
            continue
        root = os.path.realpath(root).rstrip("/") or "/"
        inside = root == "/" or canonical_path == root or canonical_path.startswith(root + "/")
        if inside and (best is None or len(root) > best[0]):
            best = (len(root), str(project_id))
    return None if best is None else best[1]


def insert_anchor(conn: Any, thread_id: str, subject: dict[str, Any], now: float) -> None:
    start = int(subject["startLine"])
    end = int(subject["endLine"])
    state = "placed"
    baseline = None if isinstance(subject.get("revision"), dict) else conn.execute(
        "SELECT content_hash, content FROM file_comment_baselines WHERE path = ?",
        (subject["path"],),
    ).fetchone()
    disk_snapshot: tuple[str, str] | None = None
    if baseline is None and not isinstance(subject.get("revision"), dict):
        # Seed the bounded last-seen snapshot immediately on first thread
        # creation so an edit made while Lens is closed or before file_observe
        # runs still diffs by position instead of falling back to text matching.
        read = _read_file(subject["path"])
        if read is not None:
            stat, data = read
            digest = "sha256:" + hashlib.sha256(data).hexdigest()
            text = data.decode("utf-8", errors="replace")
            disk_snapshot = (digest, text)
            capture_hash = subject.get("contentHash")
            matches_disk = False
            if isinstance(capture_hash, str):
                matches_disk = capture_hash == digest
            else:
                disk_lines = split_lines(text)
                target_lines = split_lines(subject["anchor"])
                while len(target_lines) > 1 and target_lines[-1] == "":
                    target_lines.pop()
                matches_disk = (
                    1 <= start <= end <= len(disk_lines)
                    and disk_lines[start - 1:start - 1 + len(target_lines)] == target_lines
                )
            if matches_disk:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO file_comment_baselines
                        (path, content_hash, content, size, mtime_ns, observed_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (subject["path"], digest, text, stat.st_size, stat.st_mtime_ns, now),
                )
                baseline = (digest, text)
    compare = baseline if baseline is not None else disk_snapshot
    if compare is not None:
        base_hash, base_content = str(compare[0]), str(compare[1])
        capture_hash = subject.get("contentHash")
        page = _is_project_page(conn, subject["path"])
        if page or subject.get("block") == "list_item":
            base_lines = split_lines(base_content)
            target_lines = split_lines(subject["anchor"])
            while len(target_lines) > 1 and target_lines[-1] == "":
                target_lines.pop()
            exact_at_capture = (
                (capture_hash == base_hash or (page and not capture_hash and subject.get("block") != "list_item"))
                and 1 <= start <= end <= len(base_lines)
                and base_lines[start - 1:start - 1 + len(target_lines)] == target_lines
            )
            if not exact_at_capture:
                quote = subject.get("quote")
                placement = relocate(
                    subject["anchor"],
                    start,
                    end,
                    None,
                    base_lines,
                    quote=quote if isinstance(quote, str) else None,
                    block=subject.get("block"),
                    page=page,
                    capture_hash=capture_hash if isinstance(capture_hash, str) else None,
                    current_hash=base_hash,
                )
                start, end, state = placement.start_line, placement.end_line, placement.state
    conn.execute(
        """
        INSERT INTO file_comment_anchors (thread_id, path, start_line, end_line, state, change_id, updated_at)
        VALUES (?, ?, ?, ?, ?, NULL, ?)
        """,
        (thread_id, subject["path"], start, end, state, now),
    )


def _anchor_rows(conn: Any, thread_ids: list[str]) -> dict[str, CommentFileAnchor]:
    if not thread_ids:
        return {}
    marks = ", ".join("?" for _ in thread_ids)
    rows = conn.execute(
        f"""
        SELECT a.thread_id, a.start_line, a.end_line, a.state, a.change_id, c.ref_number, a.updated_at
        FROM file_comment_anchors a LEFT JOIN file_change_log c ON c.id = a.change_id
        WHERE a.thread_id IN ({marks})
        """,
        thread_ids,
    ).fetchall()
    return {
        str(thread_id): CommentFileAnchor(
            start_line=int(start), end_line=int(end), state=str(state),
            change_id=None if change_id is None else str(change_id),
            change_ref=None if ref is None else change_ref(ref),
            updated_at=_project_ms(updated_at),
        )
        for thread_id, start, end, state, change_id, ref, updated_at in rows
    }


def with_file_anchors(conn: Any, threads: list[CommentThread]) -> list[CommentThread]:
    """``file`` threads with their current anchor; other threads unchanged."""
    anchors = _anchor_rows(conn, [t.id for t in threads if t.subject_kind == "file"])
    return [
        thread.model_copy(update={"file_anchor": anchors[thread.id]}) if thread.id in anchors else thread
        for thread in threads
    ]


def _change_from_row(row: Any) -> CommentFileChange:
    (change_id, ref_number, path, changed_at, recorded_at, author, added, removed, diff, truncated, moved) = row
    try:
        moved_rows = json.loads(str(moved or "[]"))
    except ValueError:
        moved_rows = []
    return CommentFileChange(
        id=str(change_id), ref=change_ref(ref_number), path=str(path),
        changed_at=_project_ms(changed_at), recorded_at=_project_ms(recorded_at),
        author=None if author is None else str(author),
        added=int(added), removed=int(removed), diff=str(diff), truncated=bool(truncated),
        moved=[CommentFileMoved(**item) for item in moved_rows if isinstance(item, dict)],
    )


def _read_file(path: str) -> tuple[os.stat_result, bytes] | None:
    """The file's stat and bytes, or None when it is missing, not a file or too large."""
    try:
        stat = os.stat(path)
    except OSError:
        return None
    if not os.path.isfile(path) or stat.st_size > MAX_FILE_BYTES:
        return None
    try:
        with open(path, "rb") as handle:
            data = handle.read(MAX_FILE_BYTES + 1)
    except OSError:
        return None
    if len(data) > MAX_FILE_BYTES:
        return None
    return stat, data


def _relocate_all(
    conn: Any, path: str, old_lines: list[str] | None, new_lines: list[str], change_id: str | None, now: float,
    previous_hash: str | None, current_hash: str, *, heal_drifted_items: bool = False,
) -> list[dict[str, Any]]:
    """Locate every comment of ``path`` in ``new_lines``; returns the ones that moved."""
    rows = conn.execute(
        """
        SELECT t.id, t.ref_number, t.subject_json, a.start_line, a.end_line, a.state, a.change_id, a.drift_line
        FROM comment_threads t LEFT JOIN file_comment_anchors a ON a.thread_id = t.id
        WHERE t.subject_kind = 'file' AND t.subject_key = ?
        ORDER BY t.ref_number
        """,
        (path,),
    ).fetchall()
    moved: list[dict[str, Any]] = []
    page = _is_project_page(conn, path)
    for thread_id, ref_number, subject_json, start, end, state, linked, drift_line in rows:
        try:
            subject = json.loads(str(subject_json))
        except ValueError:
            continue
        if not isinstance(subject, dict) or not isinstance(subject.get("anchor"), str):
            continue
        if isinstance(subject.get("revision"), dict):
            continue
        start = int(start if start is not None else subject["startLine"])
        end = int(end if end is not None else subject["endLine"])
        state = str(state or "placed")
        stored_drift_line = None if drift_line is None else int(drift_line)
        capture_hash = subject.get("contentHash") if isinstance(subject.get("contentHash"), str) else None
        is_item = subject.get("block") == "list_item"
        should_relocate = previous_hash != current_hash or (
            heal_drifted_items and is_item and state == "drifted"
        )
        if not should_relocate:
            continue
        quote = subject.get("quote")
        placement = relocate(
            subject["anchor"], start, end, old_lines, new_lines,
            quote=quote if isinstance(quote, str) else None,
            block=subject.get("block"),
            capture_hash=capture_hash,
            current_hash=current_hash,
            current_state=state,
            placed_start_line=int(subject["startLine"]),
            drift_line=stored_drift_line,
            page=page,
        )
        next_drift_line = placement.drift_line if placement.state == "drifted" else None
        if (placement.start_line, placement.end_line, placement.state, next_drift_line) == (
            start, end, state, stored_drift_line,
        ):
            continue
        if placement.state == "placed":
            linked = None
        elif change_id is not None:
            linked = change_id
        conn.execute(
            """
            INSERT INTO file_comment_anchors (thread_id, path, start_line, end_line, state, change_id, updated_at, drift_line)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(thread_id) DO UPDATE SET start_line = excluded.start_line,
                end_line = excluded.end_line, state = excluded.state,
                change_id = excluded.change_id, updated_at = excluded.updated_at,
                drift_line = excluded.drift_line
            """,
            (thread_id, path, placement.start_line, placement.end_line, placement.state, linked, now, next_drift_line),
        )
        if (placement.start_line, placement.end_line, placement.state) != (start, end, state):
            moved.append({
                "thread_id": str(thread_id), "thread_ref": f"TH-{int(ref_number)}", "state": placement.state,
                "from_start": start, "from_end": end,
                "to_start": placement.start_line, "to_end": placement.end_line,
            })
    return moved


def _db_key(conn: Any) -> str:
    row = conn.execute("PRAGMA database_list").fetchone()
    return str(row[2] or "") if row is not None and len(row) > 2 else ""


def _remember_healed(db_key: str, path: str, digest: str) -> None:
    if len(_HEALED_BASELINES) >= _HEALED_BASELINES_MAX:
        _HEALED_BASELINES.clear()
    _HEALED_BASELINES.add((db_key, path, digest))


def _comment_file_observe_sync(path: str) -> tuple[CommentFileObserveResult, bool]:
    from lens.domains.comments.threads import _comment_read, _comment_write

    with _comment_read() as conn:
        db_key = _db_key(conn)
        tracked, has_items, has_drifted_items = conn.execute(
            """SELECT count(*),
                      max(CASE WHEN json_valid(t.subject_json)
                               AND json_extract(t.subject_json, '$.block') = 'list_item' THEN 1 ELSE 0 END),
                      max(CASE WHEN a.state = 'drifted' AND json_valid(t.subject_json)
                               AND json_extract(t.subject_json, '$.block') = 'list_item' THEN 1 ELSE 0 END)
               FROM comment_threads t
               LEFT JOIN file_comment_anchors a ON a.thread_id = t.id
               WHERE t.subject_kind = 'file' AND t.subject_key = ?""", (path,),
        ).fetchone()
        project_id = project_for_path(conn, path)
        known = conn.execute(
            "SELECT size, mtime_ns, content_hash FROM file_comment_baselines WHERE path = ?", (path,)
        ).fetchone()
    result = CommentFileObserveResult(path=path, tracked=bool(tracked), exists=os.path.isfile(path),
                                      changed=False, project_id=project_id)
    if not tracked or not result.exists:
        return result, False
    try:
        stat = os.stat(path)
    except OSError:
        return result.model_copy(update={"exists": False}), False
    needs_heal = bool(has_drifted_items) and (known is None or (db_key, path, str(known[2])) not in _HEALED_BASELINES)
    if not has_items and not needs_heal and known is not None and (int(known[0]), known[1]) == (stat.st_size, stat.st_mtime_ns):
        return result, False
    read = _read_file(path)
    if read is None:
        return result, False
    stat, data = read
    digest = "sha256:" + hashlib.sha256(data).hexdigest()
    now = time.time()
    change: CommentFileChange | None = None
    with _comment_write(after_move="refused") as conn:
        db_key = _db_key(conn)
        # A replaced or rewritten file must not let a slow observation commit
        # stale bytes after another observation. The next poll reads it again.
        try:
            current = os.stat(path)
        except OSError:
            return result.model_copy(update={"exists": False}), False
        if (current.st_dev, current.st_ino, current.st_ctime_ns) != (stat.st_dev, stat.st_ino, stat.st_ctime_ns):
            return result, False
        baseline = conn.execute(
            "SELECT content_hash, size, mtime_ns FROM file_comment_baselines WHERE path = ?", (path,)
        ).fetchone()
        previous_hash = str(baseline[0]) if baseline is not None else None
        if previous_hash == digest:
            moved: list[dict[str, Any]] = []
            heal = bool(has_drifted_items) and (db_key, path, digest) not in _HEALED_BASELINES
            if heal:
                new_lines = split_lines(data.decode("utf-8", errors="replace"))
                moved = _relocate_all(
                    conn, path, None, new_lines, None, now, previous_hash, digest, heal_drifted_items=True,
                )
            _remember_healed(db_key, path, digest)
            if (baseline[1], baseline[2]) != (stat.st_size, stat.st_mtime_ns):
                conn.execute(
                    "UPDATE file_comment_baselines SET size = ?, mtime_ns = ?, observed_at = ? WHERE path = ?",
                    (stat.st_size, stat.st_mtime_ns, now, path),
                )
        else:
            text = data.decode("utf-8", errors="replace")
            new_lines = split_lines(text)
            old_lines = None
            if baseline is not None:
                (old_text,) = conn.execute("SELECT content FROM file_comment_baselines WHERE path = ?", (path,)).fetchone()
                old_lines = split_lines(old_text)
            diff = short_diff(old_lines, new_lines) if old_lines is not None else None
            change_id = uuid.uuid4().hex if diff is not None and (diff.added or diff.removed) else None
            moved = _relocate_all(conn, path, old_lines, new_lines, change_id, now, previous_hash, digest)
            if change_id is not None and diff is not None:
                conn.execute(
                    f"INSERT INTO file_change_log ({_CHANGE_COLUMNS}, before_hash, after_hash)"
                    " VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
                    (change_id, allocate_ref_number(conn, "file_change"), path, stat.st_mtime, now,
                     diff.added, diff.removed, diff.text, 1 if diff.truncated else 0,
                     json.dumps(moved, separators=(",", ":")), previous_hash, digest),
                )
                change = _change_from_row(conn.execute(
                    f"SELECT {_CHANGE_COLUMNS} FROM file_change_log WHERE id = ?", (change_id,)
                ).fetchone())
            conn.execute(
                """
                INSERT INTO file_comment_baselines (path, content_hash, content, size, mtime_ns, observed_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash, content = excluded.content,
                    size = excluded.size, mtime_ns = excluded.mtime_ns, observed_at = excluded.observed_at
                """,
                (path, digest, text, stat.st_size, stat.st_mtime_ns, now),
            )
            _remember_healed(db_key, path, digest)
    relocated = bool(moved)
    did_change = change is not None or relocated
    return result.model_copy(update={"changed": did_change, "change": change}), did_change


async def comment_file_observe_impl(body: CommentFileObserveArgs, app_handle: "AppHandle") -> CommentFileObserveResult:
    """wire: comments.file_observe"""
    from lens.domains.comments.threads import _CHANGE_CHANNEL

    path = absolute_path(body.path)
    result, did_change = await run_blocking(_comment_file_observe_sync, path)
    if did_change:
        emit_change(app_handle, _CHANGE_CHANNEL, {
            "threadId": None, "subjectKind": "file", "subjectKey": path, "change": "file_changed",
        })
    return result


def _comment_file_changes_list_sync(path: str, before: int | None, limit: int) -> CommentFileChangesListResult:
    from lens.domains.comments.threads import _comment_read

    with _comment_read() as conn:
        rows = conn.execute(
            f"""
            SELECT {_CHANGE_COLUMNS} FROM file_change_log
            WHERE path = ? AND (? IS NULL OR ref_number < ?)
            ORDER BY ref_number DESC LIMIT ?
            """,
            (path, before, before, limit + 1),
        ).fetchall()
    changes = [_change_from_row(row) for row in rows[:limit]]
    more = len(rows) > limit
    return CommentFileChangesListResult(
        path=path, changes=changes, before=int(changes[-1].ref[3:]) if more and changes else None,
    )


async def comment_file_changes_list_impl(
    body: CommentFileChangesListArgs, app_handle: "AppHandle",
) -> CommentFileChangesListResult:
    """wire: comments.file_changes_list"""
    from lens.domains.comments.threads import _bounded_int, _cursor

    path = absolute_path(body.path)
    limit = _bounded_int(body.limit, "limit", _CHANGES_LIMIT_MAX)
    before = _cursor(body.before, "before")
    return await run_blocking(_comment_file_changes_list_sync, path, before, limit)
