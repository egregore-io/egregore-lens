"""Discussions follow their subject's lifecycle.

"Threads should be considered closed when a ticket is done ... a new thread
can only be registered if opened again from done." The rules, for every
subject kind with a terminal state:

- A task is terminal while its SERVED column is of kind ``done`` or
  ``dropped`` (Done, Cancelled, and any custom column of those kinds). A
  decision is terminal while it is ``decided`` or ``withdrawn``. A file
  comment has no terminal state.
- Entering a terminal state closes every open discussion on the subject in
  the same write transaction; ``comment_thread_closures`` records why.
- A closed discussion stays readable and takes no new entry.
- No discussion is opened (and none is reopened) on a terminal subject.
- Leaving the terminal state revives nothing: the closed discussions stay
  closed for good (a new one may be opened).
- ``catch_up`` closes, once, the open discussions on subjects that were
  already terminal before these rules, and records how many it closed.

Stdlib only: the Lens backend and the agent thread script
(``lens.domains.comments.lens_thread``, run with ``python3 -I``) share these
functions, so both write the same rows the same way.

``comment_thread_closures`` sits beside the C39 comment tables (which are
recognised exactly and never altered), like ``file_comment_anchors``.
"""
from __future__ import annotations

import time
import uuid
from typing import Any

from lens.stores.action_column_rules import read_scope_columns
from lens.stores.additive_schema import ensure_steps
from lens.stores.ref_counters import allocate_ref_number

#: Terminal task column kinds, with the word a message uses.
TASK_TERMINAL_KINDS = {"done": "done", "dropped": "cancelled"}
#: Terminal decision states (their own words).
DECISION_TERMINAL_STATES = ("decided", "withdrawn")
#: Why a discussion was closed (``comment_thread_closures.cause``).
CAUSE_SUBJECT = "subject"
CAUSE_CATCH_UP = "catch_up"

COMMENT_LIFECYCLE_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "comment_thread_closures",
        """
        CREATE TABLE IF NOT EXISTS comment_thread_closures (
            thread_id TEXT PRIMARY KEY,
            subject_kind TEXT NOT NULL,
            subject_key TEXT NOT NULL,
            subject_ref TEXT,
            reason TEXT NOT NULL,
            cause TEXT NOT NULL CHECK (cause IN ('subject', 'catch_up')),
            closed_at REAL NOT NULL
        )
        """,
    ),
    (
        "table",
        "comment_lifecycle_catch_up",
        """
        CREATE TABLE IF NOT EXISTS comment_lifecycle_catch_up (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            ran_at REAL NOT NULL,
            closed_count INTEGER NOT NULL CHECK (closed_count >= 0)
        )
        """,
    ),
    (
        "table",
        "pending_discussion_closes",
        """
        CREATE TABLE IF NOT EXISTS pending_discussion_closes (
            subject_kind TEXT NOT NULL,
            subject_key TEXT NOT NULL,
            close_at REAL NOT NULL,
            PRIMARY KEY (subject_kind, subject_key)
        )
        """,
    ),
)


class SubjectClosed(RuntimeError):
    """A write refused because the subject (or the discussion) is closed.

    The message names the subject and what to do, e.g. ``T-12 is done:
    reopen it to start a discussion``.
    """

    code = "subject_closed"


def ensure_comment_lifecycle_schema(conn: Any) -> None:
    """Additively create the closure tables; a read-only no-op when current."""
    ensure_steps(conn, COMMENT_LIFECYCLE_OBJECTS)


# ---------------------------------------------------------------------------
# Terminal state of a subject
# ---------------------------------------------------------------------------

def task_terminal_word(conn: Any, task_id: str) -> tuple[str | None, str | None]:
    """``(ref, word)`` of a task: ``word`` is ``done``/``cancelled`` while it
    is terminal, else None. ``ref`` is its ``T-<n>`` (None if unnumbered).
    An unknown task is ``(None, None)``."""
    row = conn.execute(
        "SELECT ref_number, COALESCE(project_id, ''), status FROM action_items WHERE id = ?", (task_id,)
    ).fetchone()
    if row is None:
        return None, None
    ref = None if row[0] is None else f"T-{int(row[0])}"
    scope = read_scope_columns(conn, str(row[1]))
    return ref, TASK_TERMINAL_KINDS.get(scope.kind_of(scope.serve(row[2])))


def decision_terminal_word(conn: Any, decision_id: str) -> tuple[str | None, str | None]:
    row = conn.execute("SELECT ref_number, state FROM action_decisions WHERE id = ?", (decision_id,)).fetchone()
    if row is None:
        return None, None
    ref = None if row[0] is None else f"D-{int(row[0])}"
    return ref, (str(row[1]) if str(row[1]) in DECISION_TERMINAL_STATES else None)


def subject_terminal(conn: Any, kind: str, key: str) -> tuple[str | None, str | None]:
    """``(ref, word)``: ``word`` is set while the subject is terminal. Kinds
    with no terminal state (files) are never terminal."""
    if kind == "task":
        return task_terminal_word(conn, key)
    if kind == "decision":
        return decision_terminal_word(conn, key)
    return None, None


def _noun(kind: str) -> str:
    return "ticket" if kind == "task" else kind


def _label(kind: str, ref: str | None) -> str:
    return ref or f"this {_noun(kind)}"


def closed_subject_message(kind: str, ref: str | None, word: str) -> str:
    """``T-12 is done: reopen it to start a discussion``."""
    return f"{_label(kind, ref)} is {word}: reopen it to start a discussion"


def allows_decision_followup(conn: Any, kind: str, key: str) -> bool:
    return kind == "decision" and decision_terminal_word(conn, key)[1] == "decided"


def reopen_for_reply(conn: Any, thread_id: str) -> bool:
    """Only a subject-closed, currently decided discussion revives on a reply."""
    row = conn.execute("SELECT state, subject_kind, subject_key FROM comment_threads WHERE id = ?", (thread_id,)).fetchone()
    if row is None or row[0] != "closed" or not allows_decision_followup(conn, row[1], row[2]):
        return False
    if closure_reason(conn, thread_id) != "decision decided":
        return False
    conn.execute("UPDATE comment_threads SET state = 'open', closed_at = NULL WHERE id = ?", (thread_id,))
    conn.execute("DELETE FROM comment_thread_closures WHERE thread_id = ?", (thread_id,))
    return True


def refuse_if_terminal(conn: Any, kind: str, key: str) -> None:
    """Refuse a new (or reopened) discussion on a terminal subject."""
    ref, word = subject_terminal(conn, kind, key)
    if word is not None and not allows_decision_followup(conn, kind, key):
        raise SubjectClosed(closed_subject_message(kind, ref, word))


# ---------------------------------------------------------------------------
# Closing
# ---------------------------------------------------------------------------

def closure_reason(conn: Any, thread_id: str) -> str | None:
    """The recorded reason a discussion was closed by its subject, if any."""
    row = conn.execute("SELECT reason FROM comment_thread_closures WHERE thread_id = ?", (thread_id,)).fetchone()
    return None if row is None else str(row[0])


def closed_thread_message(thread_label: str, reason: str | None) -> str:
    """One line for a write on a closed discussion (it keeps "is closed")."""
    if reason is None:
        return f"{thread_label} is closed"
    return f"{thread_label} is closed ({reason}): start a new discussion once it is reopened"


def close_subject_threads(conn: Any, kind: str, key: str, *, cause: str = CAUSE_SUBJECT,
                          now: float | None = None) -> list[str]:
    """Close every open discussion on a terminal subject, in the caller's
    write transaction, recording the reason. Returns the closed thread ids
    (none when the subject is not terminal). Reply capabilities issued for
    those discussions are revoked by the backend caller (the agent script has
    no capability store to tidy)."""
    ref, word = subject_terminal(conn, kind, key)
    if word is None:
        return []
    rows = conn.execute(
        "SELECT id FROM comment_threads WHERE subject_kind = ? AND subject_key = ? AND state = 'open' ORDER BY ref_number",
        (kind, key),
    ).fetchall()
    when = time.time() if now is None else now
    reason = f"{_noun(kind)} {word}"
    closed = []
    for (thread_id,) in rows:
        conn.execute(
            "UPDATE comment_threads SET state = 'closed', closed_at = ? WHERE id = ? AND state = 'open'",
            (when, thread_id),
        )
        conn.execute(
            """
            INSERT INTO comment_thread_closures
                (thread_id, subject_kind, subject_key, subject_ref, reason, cause, closed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(thread_id) DO UPDATE SET reason = excluded.reason, cause = excluded.cause,
                subject_ref = excluded.subject_ref, closed_at = excluded.closed_at
            """,
            (str(thread_id), kind, key, ref, reason, cause, when),
        )
        closed.append(str(thread_id))
    return closed


def _open_subjects(conn: Any) -> list[tuple[str, str]]:
    return [
        (str(kind), str(key))
        for kind, key in conn.execute(
            """
            SELECT DISTINCT subject_kind, subject_key FROM comment_threads
            WHERE state = 'open' AND subject_kind IN ('task', 'decision')
            ORDER BY subject_kind, subject_key
            """
        ).fetchall()
    ]


def catch_up_pending(conn: Any) -> bool:
    return conn.execute("SELECT 1 FROM comment_lifecycle_catch_up WHERE id = 1").fetchone() is None


def catch_up_in_transaction(conn: Any) -> list[str]:
    """Close open discussions on subjects already terminal and record the
    count, once. The caller holds ``BEGIN IMMEDIATE``; a second run (or a
    store that already ran it) closes nothing and writes nothing."""
    if not catch_up_pending(conn):
        return []
    now = time.time()
    closed: list[str] = []
    for kind, key in _open_subjects(conn):
        closed += close_subject_threads(conn, kind, key, cause=CAUSE_CATCH_UP, now=now)
    conn.execute(
        "INSERT INTO comment_lifecycle_catch_up (id, ran_at, closed_count) VALUES (1, ?, ?)",
        (now, len(closed)),
    )
    return closed


def count_catch_up(conn: Any) -> int:
    """How many discussions the catch-up WOULD close (read only)."""
    return sum(
        int(conn.execute(
            "SELECT COUNT(*) FROM comment_threads WHERE subject_kind = ? AND subject_key = ? AND state = 'open'",
            (kind, key),
        ).fetchone()[0])
        for kind, key in _open_subjects(conn)
        if subject_terminal(conn, kind, key)[1] is not None
    )


# ---------------------------------------------------------------------------
# Opening (the one insert, shared by Lens and the agent script)
# ---------------------------------------------------------------------------

def insert_thread(
    conn: Any, *, subject_kind: str, subject_version: int, subject_key: str, subject_json: str,
    project_id: str | None, title: str | None, now: float,
) -> tuple[str, int]:
    """Insert an open discussion in the caller's write transaction, refusing
    a terminal subject first. Returns ``(thread_id, ref_number)``."""
    refuse_if_terminal(conn, subject_kind, subject_key)
    thread_id = uuid.uuid4().hex
    ref_number = allocate_ref_number(conn, "thread")
    conn.execute(
        """
        INSERT INTO comment_threads (
            id, ref_number, subject_kind, subject_version, subject_key, subject_json,
            project_id, title, state, created_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL)
        """,
        (thread_id, ref_number, subject_kind, subject_version, subject_key, subject_json,
         project_id, title, now),
    )
    return thread_id, ref_number
