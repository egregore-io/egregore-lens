"""The discussion lifecycle inside Lens's own writes (rules: ``lens.stores.comment_lifecycle``).

The status writers (a ticket update, a column re-kind or delete, a decision
transition) call ``close_for_subject`` inside their write transaction and
``announce`` after commit. Closing also revokes the reply capabilities
issued for those discussions, exactly as closing one by hand does.

B3: a ticket's or decision's closures are queued on the board lane
(``thread.changed``) by ``close_for_subject`` itself, in the same
transaction; ``announce`` emits ``comment_threads_changed`` only for any
subject the lane does not carry.
"""
from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.comments import availability
from lens.domains.projects import board_lane
from lens.stores.comments_moved import discussions_moved, remember_closing
from lens.stores import comment_lifecycle as rules

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_CHANNEL = "comment_threads_changed"


@dataclass
class Closed:
    """What one write did to discussions that is left for ``announce`` after
    its commit: closures on subjects the board lane does not carry (those on
    tickets and decisions were already queued in the transaction), and the
    reply capabilities revoked."""

    subjects: list[tuple[str, str]] = field(default_factory=list)
    threads: list[tuple[str, str, str]] = field(default_factory=list)
    revoked: list[str] = field(default_factory=list)


def usable(conn: Any) -> bool:
    """The comment store of this connection was recognised (selective degradation)."""
    current = availability.status(availability.store_key(conn))
    return current is not None and current.available


def is_terminal(conn: Any, kind: str, key: str) -> bool:
    return rules.subject_terminal(conn, kind, key)[1] is not None


def close_for_subject(
    conn: Any,
    kind: str,
    key: str,
    was_terminal: bool,
    closed: Closed,
    *,
    defer_ms: int | None = None,
    now: float | None = None,
) -> None:
    """In the caller's write transaction: close the subject's open
    discussions when it is terminal now, and record each closure and a change
    of terminal state (either way): on the board lane for a ticket or
    decision, else in ``closed`` for ``announce``.

    When ``defer_ms`` is positive on entering a terminal state, closing is
    recorded durably in ``pending_discussion_closes`` instead of running
    immediately so an Undo within the grace window leaves open discussions
    and their reply capabilities untouched. Leaving the terminal state
    cancels any pending close."""
    if not usable(conn):
        return
    current_now = time.time() if now is None else float(now)
    now_terminal = is_terminal(conn, kind, key)
    if not now_terminal:
        _clear_pending_close(conn, kind, key)
        if was_terminal and not board_lane.stage_thread(conn, _payload(None, kind, key, "subject_state")):
            closed.subjects.append((kind, key))
        return
    if not was_terminal and defer_ms is not None and int(defer_ms) > 0:
        close_at = current_now + (int(defer_ms) / 1000.0)
        _schedule_pending_close(conn, kind, key, close_at)
        if not board_lane.stage_thread(conn, _payload(None, kind, key, "subject_state")):
            closed.subjects.append((kind, key))
        return
    if was_terminal:
        if pending_close_at(conn, kind, key) is not None:
            return
    _clear_pending_close(conn, kind, key)
    moved = discussions_moved(conn)
    if moved and (not was_terminal or kind == "decision"):
        _close_in_nexus(conn, kind, key)
    ids = rules.close_subject_threads(conn, kind, key) if not moved else []
    if ids:
        from lens.domains.comments import capabilities

        marks = ", ".join("?" for _ in ids)
        closed.revoked += capabilities.revoke_issued(conn, f"thread_id IN ({marks})", tuple(ids), "thread_closed")
    for thread_id in ids:
        if not board_lane.stage_thread(conn, _payload(thread_id, kind, key, "closed")):
            closed.threads.append((thread_id, kind, key))
    if now_terminal != was_terminal and not board_lane.stage_thread(conn, _payload(None, kind, key, "subject_state")):
        closed.subjects.append((kind, key))


def _ensure_pending_table(conn: Any) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS pending_discussion_closes (
            subject_kind TEXT NOT NULL,
            subject_key TEXT NOT NULL,
            close_at REAL NOT NULL,
            PRIMARY KEY (subject_kind, subject_key)
        )
        """
    )


def _schedule_pending_close(conn: Any, kind: str, key: str, close_at: float) -> None:
    _ensure_pending_table(conn)
    conn.execute(
        """
        INSERT INTO pending_discussion_closes (subject_kind, subject_key, close_at)
        VALUES (?, ?, ?)
        ON CONFLICT(subject_kind, subject_key) DO UPDATE SET close_at = excluded.close_at
        """,
        (kind, key, float(close_at)),
    )


def pending_close_at(conn: Any, kind: str, key: str) -> float | None:
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_discussion_closes'"
    ).fetchone() is None:
        return None
    row = conn.execute(
        "SELECT close_at FROM pending_discussion_closes WHERE subject_kind = ? AND subject_key = ?",
        (kind, key),
    ).fetchone()
    return None if row is None else float(row[0])


_pending_close_at = pending_close_at


def _clear_pending_close(conn: Any, kind: str, key: str) -> None:
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_discussion_closes'"
    ).fetchone() is None:
        return
    conn.execute(
        "DELETE FROM pending_discussion_closes WHERE subject_kind = ? AND subject_key = ?",
        (kind, key),
    )


def flush_due_closes(app_handle: "AppHandle | None" = None, *, now: float | None = None) -> int:
    """Close subjects whose deferred discussion close grace window has elapsed."""
    from lens.domains.projects.action_items import _write_transaction

    cutoff = time.time() if now is None else float(now)
    closed = Closed()
    processed = 0
    with _write_transaction() as conn:
        if conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_discussion_closes'"
        ).fetchone() is None:
            return 0
        due = conn.execute(
            "SELECT subject_kind, subject_key FROM pending_discussion_closes WHERE close_at <= ? ORDER BY close_at ASC",
            (cutoff,),
        ).fetchall()
        for kind, key in due:
            kind_s, key_s = str(kind), str(key)
            _clear_pending_close(conn, kind_s, key_s)
            if not is_terminal(conn, kind_s, key_s):
                continue
            close_for_subject(conn, kind_s, key_s, False, closed)
            processed += 1
    if processed or closed.revoked or closed.threads or closed.subjects:
        announce(app_handle, closed)
    return processed


def _close_in_nexus(conn: Any, kind: str, key: str) -> None:
    ref, word = rules.subject_terminal(conn, kind, key)
    if word == "decided":
        return  # Its answer says so itself, with the words for the discussion.
    table = "action_items" if kind == "task" else "action_decisions"
    project = conn.execute(f"SELECT project_id FROM {table} WHERE id = ?", (key,)).fetchone()[0]
    remember_closing(conn, {"id": uuid.uuid4().hex, "kind": kind, "key": key, "projectId": project or None, "ref": ref,
                            "state": "dropped" if word == "cancelled" else word, "at": time.time()})


def _payload(thread_id: str | None, kind: str, key: str, change: str) -> dict[str, Any]:
    return {"threadId": thread_id, "subjectKind": kind, "subjectKey": key, "change": change}


def announce(app_handle: "AppHandle | None", closed: Closed) -> None:
    """After commit: each closed discussion, then each subject whose terminal
    state changed (panels re-read whether a new discussion may start), for
    the subjects the board lane does not carry; then tidy revoked
    credentials."""
    if app_handle is not None:
        for thread_id, kind, key in closed.threads:
            emit_change(app_handle, _CHANNEL, _payload(thread_id, kind, key, "closed"))
        for kind, key in closed.subjects:
            emit_change(app_handle, _CHANNEL, _payload(None, kind, key, "subject_state"))
    if closed.revoked:
        from lens.domains.comments import capabilities

        capabilities.tidy_credentials(closed.revoked)


def terminal_tasks(conn: Any, task_ids: Iterable[str]) -> set[str]:
    """Which of these tasks are terminal now (read before a bulk rewrite)."""
    return {task_id for task_id in task_ids if is_terminal(conn, "task", task_id)}


def run_catch_up(conn: Any) -> None:
    """Once per store: close the discussions on subjects that were already
    terminal before these rules, and record the count. A read-only check on
    every later open. Called on an idle connection whose comment store was
    recognised."""
    if not usable(conn) or discussions_moved(conn) or not rules.catch_up_pending(conn):
        return
    from lens.domains.comments import capabilities

    conn.execute("BEGIN IMMEDIATE")
    try:
        ids = [] if discussions_moved(conn) else rules.catch_up_in_transaction(conn)
        revoked: list[str] = []
        if ids:
            marks = ", ".join("?" for _ in ids)
            revoked = capabilities.revoke_issued(conn, f"thread_id IN ({marks})", tuple(ids), "thread_closed")
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    if ids:
        logger.info("[comments] closed %d discussion(s) on tickets and decisions already done", len(ids))
    capabilities.tidy_credentials(revoked)
