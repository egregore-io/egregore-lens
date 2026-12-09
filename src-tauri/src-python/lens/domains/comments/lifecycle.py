"""The discussion lifecycle inside Lens's own writes (rules: ``lens.stores.comment_lifecycle``).

The status writers (a ticket update, a column re-kind or delete, a decision
transition) call ``close_for_subject`` inside their write transaction and
``announce`` after commit. Closing also revokes the reply capabilities
issued for those discussions, exactly as closing one by hand does.

T-1170 B3: a ticket's or decision's closures are queued on the board lane
(``thread.changed``) by ``close_for_subject`` itself, in the same
transaction; ``announce`` emits ``comment_threads_changed`` only for any
subject the lane does not carry.
"""
from __future__ import annotations

import logging
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.comments import availability
from lens.domains.projects import board_lane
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


def close_for_subject(conn: Any, kind: str, key: str, was_terminal: bool, closed: Closed) -> None:
    """In the caller's write transaction: close the subject's open
    discussions when it is terminal now, and record each closure and a change
    of terminal state (either way): on the board lane for a ticket or
    decision, else in ``closed`` for ``announce``."""
    if not usable(conn):
        return
    now_terminal = is_terminal(conn, kind, key)
    ids = rules.close_subject_threads(conn, kind, key) if now_terminal else []
    if ids:
        from lens.domains.comments import capabilities

        marks = ", ".join("?" for _ in ids)
        closed.revoked += capabilities.revoke_issued(conn, f"thread_id IN ({marks})", tuple(ids), "thread_closed")
    for thread_id in ids:
        if not board_lane.stage_thread(conn, _payload(thread_id, kind, key, "closed")):
            closed.threads.append((thread_id, kind, key))
    if now_terminal != was_terminal and not board_lane.stage_thread(conn, _payload(None, kind, key, "subject_state")):
        closed.subjects.append((kind, key))


def _payload(thread_id: str | None, kind: str, key: str, change: str) -> dict[str, Any]:
    return {"threadId": thread_id, "subjectKind": kind, "subjectKey": key, "change": change}


def announce(app_handle: "AppHandle", closed: Closed) -> None:
    """After commit: each closed discussion, then each subject whose terminal
    state changed (panels re-read whether a new discussion may start), for
    the subjects the board lane does not carry; then tidy revoked
    credentials."""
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
    if not usable(conn) or not rules.catch_up_pending(conn):
        return
    from lens.domains.comments import capabilities

    conn.execute("BEGIN IMMEDIATE")
    try:
        ids = rules.catch_up_in_transaction(conn)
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
