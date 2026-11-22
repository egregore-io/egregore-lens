"""Comment store availability: selective degradation, per exact store.

When the comment store's schema is refused (an unknown or partial state, or a
failed migration that rolled back cleanly), only the comments feature becomes
unavailable; the rest of the Lens store keeps working. Shared-database I/O
errors, corruption and rollback failures are never recorded here: they
propagate. This is not a promise that every mutation stays available: some
deletions that must prove a comment invariant are refused while unavailable.

State is kept per exact store and profile, keyed by ``(profile binding,
realpath of the database file, st_dev, st_ino)``, with the store's
``PRAGMA schema_version`` at the time it was decided. A recorded state is
re-examined only when that schema version changes or the process restarts.
"""
from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger(__name__)

_REASON_MAX = 200


class CommentStoreUnavailable(RuntimeError):
    """The comment store cannot be used in this process (schema refused)."""

    code = "comment_store_unavailable"


@dataclass(frozen=True)
class Status:
    available: bool
    reason: str
    schema_version: int


_LOCK = threading.Lock()
_STATUS: dict[tuple[Any, ...], Status] = {}
_LOGGED: set[tuple[tuple[Any, ...], int]] = set()


def store_key(conn: Any) -> tuple[Any, ...]:
    """(profile binding, realpath, st_dev, st_ino) of the connection's main file."""
    from lens.domains.comments.authority import profile_binding_or_unavailable

    path = ""
    for row in conn.execute("PRAGMA database_list").fetchall():
        if row[1] == "main":
            path = str(row[2] or "")
    real = os.path.realpath(path) if path else ""
    try:
        st = os.stat(real) if real else None
    except OSError:
        st = None
    return (
        profile_binding_or_unavailable(),
        real,
        st.st_dev if st else None,
        st.st_ino if st else None,
    )


def status(key: tuple[Any, ...]) -> Status | None:
    with _LOCK:
        return _STATUS.get(key)


def record_available(key: tuple[Any, ...], schema_version: int) -> None:
    with _LOCK:
        _STATUS[key] = Status(True, "", schema_version)


def record_refused(key: tuple[Any, ...], reason: str, schema_version: int) -> str:
    """Record a refusal and log a bounded, non-secret reason once per version."""
    bounded = " ".join(str(reason).split())[:_REASON_MAX] or "unrecognised comment store"
    with _LOCK:
        _STATUS[key] = Status(False, bounded, schema_version)
        first = (key, schema_version) not in _LOGGED
        _LOGGED.add((key, schema_version))
    if first:
        logger.error("[comments] comment store unavailable: %s", bounded)
    return bounded


def require_available(conn: Any) -> None:
    """Refuse comment operations on a store whose comment schema was refused."""
    current = status(store_key(conn))
    if current is not None and not current.available:
        raise CommentStoreUnavailable(f"comment store unavailable: {current.reason}")


def reset_for_tests() -> None:
    with _LOCK:
        _STATUS.clear()
        _LOGGED.clear()
