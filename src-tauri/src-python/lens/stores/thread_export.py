"""One-time Lens export of open discussions from a single legacy snapshot.

The caller supplies the connection. A rehearsal uses a private database copy
including its WAL. No referenced file is opened. Only historical evidence
travels with the comments, never credentials, admissions or dispatch work.
"""
from __future__ import annotations

import sqlite3
from typing import Any


def export_open_threads(conn: sqlite3.Connection) -> dict[str, Any]:
    """Read one snapshot, preserving a caller's existing transaction."""
    own = not conn.in_transaction
    if own:
        conn.execute("BEGIN")
    try:
        return _snapshot(conn)
    finally:
        if own:
            conn.rollback()


def _snapshot(conn: sqlite3.Connection) -> dict[str, Any]:
    cursor = conn.cursor()
    cursor.row_factory = sqlite3.Row
    available = {row[0] for row in cursor.execute("SELECT name FROM main.sqlite_schema WHERE type='table'")}
    # Closed discussions and deleted aliases still reserve their numbers.
    highest, counter = cursor.execute("""
        SELECT COALESCE(MAX(ref_number), 0),
               COALESCE((SELECT value FROM main.ref_counters WHERE name='thread'), 0)
        FROM main.comment_threads
    """).fetchone()
    if any(type(value) is not int or not 0 <= value < 2**53 for value in (highest, counter)):
        raise ValueError("Invalid discussion counter")

    def rows(sql: str) -> list[dict[str, Any]]:
        return [dict(row) for row in cursor.execute(sql)]

    # Select the current C39 tables explicitly. Keep inactive recipients and
    # all receipt attempts, even when a later attempt failed.
    tables = {
        "comment_threads": rows("""
            SELECT * FROM main.comment_threads WHERE state='open' ORDER BY ref_number
        """),
        "comment_thread_recipients": rows("""
            SELECT r.* FROM main.comment_threads t
            JOIN main.comment_thread_recipients r ON r.thread_id=t.id
            WHERE t.state='open' ORDER BY t.ref_number, r.added_at, r.id
        """),
        "comment_entries": rows("""
            SELECT e.* FROM main.comment_threads t
            JOIN main.comment_entries e ON e.thread_id=t.id
            WHERE t.state='open' ORDER BY t.ref_number, e.number
        """),
        "comment_entry_recipients": rows("""
            SELECT r.* FROM main.comment_threads t
            JOIN main.comment_entries e ON e.thread_id=t.id
            JOIN main.comment_entry_recipients r ON r.entry_id=e.id
            WHERE t.state='open' ORDER BY t.ref_number, e.number, r.admitted_at, r.id
        """),
        "comment_entry_receipts": rows("""
            SELECT d.* FROM main.comment_threads t
            JOIN main.comment_entries e ON e.thread_id=t.id
            JOIN main.comment_entry_recipients r ON r.entry_id=e.id
            JOIN main.comment_entry_receipts d ON d.entry_recipient_id=r.id
            WHERE t.state='open' ORDER BY t.ref_number, e.number, r.id, d.number
        """),
    }
    # These tables are created lazily. A missing mark is still an open
    # discussion with its original placement and quote in subject_json.
    tables["comment_superseded_snapshots"] = rows("""
        SELECT s.* FROM main.comment_threads t
        JOIN main.comment_entries e ON e.thread_id=t.id
        JOIN main.comment_superseded_snapshots s ON s.entry_id=e.id
        WHERE t.state='open' ORDER BY t.ref_number, e.number, s.entry_recipient_id
    """) if "comment_superseded_snapshots" in available else []
    for name, order in (
        ("file_comment_anchors", ""),
        ("review_marks", ""),
        ("review_repeat", ""),
        ("review_send_versions", ", r.entry_number"),
    ):
        tables[name] = rows(f"""
            SELECT r.* FROM main.comment_threads t
            JOIN main.{name} r ON r.thread_id=t.id
            WHERE t.state='open' ORDER BY t.ref_number{order}
        """) if name in available else []
    # One baseline per path, shared by all of its discussions.
    tables["file_comment_baselines"] = rows("""
        SELECT r.* FROM main.file_comment_baselines r WHERE r.path IN (
            SELECT subject_key FROM main.comment_threads
            WHERE state='open' AND subject_kind='file'
        ) ORDER BY r.path
    """) if "file_comment_baselines" in available else []
    # Saved versions and explicit owners belong to the file, also without a discussion.
    for name, order in (("file_owners", "path"), ("review_documents", "path"),
                        ("review_versions", "path, number")):
        tables[name] = rows(f"SELECT * FROM main.{name} ORDER BY {order}") if name in available else []
    # Pins of closed discussions stay behind, but their numbers are not given out again.
    highest_marks = {
        row["path"]: row["highest"]
        for row in rows("SELECT path, MAX(number) AS highest FROM main.review_marks GROUP BY path")
    } if "review_marks" in available else {}
    for document in tables["review_documents"]:
        document["highest_mark_number"] = highest_marks.get(document["path"], 0)
    # Only a suggestion in a closed discussion stays behind with it.
    tables["review_suggestions"] = rows("""
        SELECT s.* FROM main.review_suggestions s
        LEFT JOIN main.comment_threads t ON t.id=s.thread_id
        WHERE t.id IS NULL OR t.state='open' ORDER BY s.path, s.created_at, s.id
    """) if "review_suggestions" in available else []
    for baseline in tables["file_comment_baselines"]:
        # JSON numbers cannot represent modern nanosecond timestamps in JS.
        if baseline["mtime_ns"] is not None:
            baseline["mtime_ns"] = str(baseline["mtime_ns"])
    return {"version": 1, "highWater": max(highest, counter), "tables": tables}


def compare_open_threads(snapshot: dict[str, Any], stored: dict[str, list[dict[str, Any]]]) -> dict[str, Any]:
    """Compare exported rows with a full readback of the new store's open rows.

    Return only counts. Keying entries by their discussion and sequence
    makes a move or reordering visible even when the texts are identical.
    """
    def index(tables):
        threads = {row["ref_number"]: row["id"] for row in tables["comment_threads"]}
        entries = {(row["thread_id"], row["number"]): row for row in tables["comment_entries"]}
        if len(threads) != len(tables["comment_threads"]) or len(entries) != len(tables["comment_entries"]):
            raise ValueError("Duplicate discussion or entry number")
        return threads, entries

    before, original = index(snapshot["tables"])
    after, copied = index(stored)
    shared = original.keys() & copied.keys()
    author = ("author_type", "author_id", "author_label")
    differences = {
        "discussions": len(before.items() ^ after.items()),
        "entries": len(original.keys() ^ copied.keys()) + sum(original[k]["id"] != copied[k]["id"] for k in shared),
        "text": sum(original[k]["body"] != copied[k]["body"] for k in shared),
        "authors": sum(any(original[k][field] != copied[k][field] for field in author) for k in shared),
    }
    return {
        "before": {"discussions": len(before), "entries": len(original)},
        "after": {"discussions": len(after), "entries": len(copied)},
        "differences": differences,
        "ok": not any(differences.values()),
    }
