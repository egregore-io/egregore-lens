"""Whether the discussions have moved to Nexus. Stdlib only: outside scripts ask too.

The Board's marker is the only truth. Every writer of the former comments looks
at it inside its own write transaction, so nothing is written there any more
once it is set, whoever began first. The former comments stay as they were.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from typing import Any, Literal

#: What a writer does after the move: it is refused, or it writes something
#: that is no discussion (file versions, design runs) and goes on.
AfterMove = Literal["refused", "unaffected"]


class DiscussionsMoved(ValueError):
    """Nothing was written. The words say where to write now."""

    code = "discussions_moved"

    def __init__(self) -> None:
        super().__init__(
            "The discussions are in Nexus now, nothing was written here. Write in the Lens window, "
            "or use lens-cmd thread history and lens-cmd thread reply."
        )


def discussions_moved(conn: Any) -> bool:
    try:
        return conn.execute("SELECT 1 FROM board_meta WHERE key = 'shared_discussions'").fetchone() is not None
    except sqlite3.OperationalError as error:
        if "no such table" in str(error):
            return False
        raise


def moved_store(conn: Any) -> dict[str, Any] | None:
    """What the marker names, or None while the former comments are in use."""
    if not discussions_moved(conn):
        return None
    value = json.loads(conn.execute("SELECT value FROM board_meta WHERE key = 'shared_discussions'").fetchone()[0])
    return value if isinstance(value, dict) else {}


async def read_in_nexus(app_handle: Any, method: str, args: dict[str, Any], seconds: float = 8) -> dict[str, Any]:
    """What the host in Lens's main process reads for Python. A refusal has words to show; a slow Nexus is one too."""
    host = getattr(app_handle, "thread_cli", None)
    if host is None:
        raise RuntimeError("Comments cannot be read here. Open the Lens desktop app.")
    try:
        return await asyncio.wait_for(host(method, args, None), seconds)
    except asyncio.TimeoutError as error:
        raise RuntimeError("Nexus did not answer in time.") from error


def refuse_moved(conn: Any) -> None:
    if discussions_moved(conn):
        raise DiscussionsMoved


# ---------------------------------------------------------------------------
# A ticket or decision was finished: its discussions close for good. Kept with
# that write itself, until the host says that Nexus has closed them.
# ---------------------------------------------------------------------------

_CLOSING = "decision_discussion:"


def remember_closing(conn: Any, event: dict[str, Any]) -> None:
    conn.execute("INSERT INTO board_meta(key, value, updated_at) VALUES (?, ?, ?)",
                 (_CLOSING + event["id"], json.dumps(event), event["at"]))


# ---------------------------------------------------------------------------
# An agent's link moved: what the host still has to change in Nexus. Kept with
# the relink itself, in its order, until the host says that it is done.
# ---------------------------------------------------------------------------

_RELINK = "discussion_relink:"


def remember_relink(conn: Any, *, project_id: str, kind: str, source: str, former: str, next_target: str) -> None:
    last = conn.execute("SELECT MAX(key) FROM board_meta WHERE key LIKE ?", (_RELINK + "%",)).fetchone()[0]
    number = int(last[len(_RELINK):]) + 1 if last else 1
    link = {"project_id": project_id, "kind": kind, "source": source}
    conn.execute("INSERT INTO board_meta(key, value, updated_at) VALUES(?, ?, ?)", (
        f"{_RELINK}{number:012d}",
        json.dumps({"former": {**link, "target_id": former}, "next": {**link, "target_id": next_target}}),
        time.time(),
    ))


def pending_relinks(conn: Any) -> list[dict[str, Any]]:
    if not discussions_moved(conn):
        return []
    return [{"id": key, **json.loads(value)} for key, value in conn.execute(
        "SELECT key, value FROM board_meta WHERE key LIKE ? ORDER BY key", (_RELINK + "%",))]


def forget_relink(conn: Any, relink: str) -> None:
    if relink.startswith(_RELINK):
        conn.execute("DELETE FROM board_meta WHERE key = ?", (relink,))
