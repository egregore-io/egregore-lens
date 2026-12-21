"""Comment thread tables in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA: comment threads, their append-only comments,
their explicit recipients, the frozen per-comment recipient snapshot, receipts,
admissions, reply capabilities and the store identity. They live in the same
SQLite file as ``projects`` and ``action_items`` (one transaction can span
them), but they are not a cache projection: never drop, rebuild, reset or move
them. The single ratified exception is the C39 revision 1 -> revision 2 reconstruction in
``lens.stores.comment_threads_migration``.

Opening the store recognises the comment schema from ONE read snapshot,
releases it, and only for an absent or exact-revision 1 store takes ``BEGIN
IMMEDIATE``, recognises again and re-dispatches under the writer lock. A
concurrent winner's revision 2 is success. A partial or unknown schema is refused
with no writes: only the comments feature becomes unavailable for that exact
store (selective degradation, ``lens.domains.comments.availability``), and
only after a confirmed rollback. I/O errors, corruption and rollback failures
propagate and are never degraded.

``subject_kind`` has no CHECK on purpose: a new subject kind is a code
change (its validator), never a migration.
"""
from __future__ import annotations

from typing import Any

import lens.stores.comment_threads_migration as migration
from lens.stores.additive_schema import apply_missing_in_transaction
from lens.stores.ref_counters import REF_COUNTERS_STEP

#: The live revision 2 DDL a fresh store is built from (frozen in the migration module).
_COMMENT_THREAD_OBJECTS: tuple[tuple[str, str, str], ...] = (REF_COUNTERS_STEP, *migration.CURRENT_OBJECTS)


class CommentStoreSchemaRefused(RuntimeError):
    """The comment schema was refused after a confirmed rollback (or with no
    write at all). Only the comments feature is unavailable."""

    code = "comment_store_schema_refused"

    def __init__(self, reason: str) -> None:
        super().__init__(f"comment store unavailable: {reason}")
        self.reason = reason


class CommentStoreMigrationError(RuntimeError):
    """A migration failed in a way that may not be degraded (for example the
    original tables failed ``quick_check`` after rollback)."""

    code = "comment_store_migration_failed"


def _schema_version(conn: Any) -> int:
    return int(conn.execute("PRAGMA schema_version").fetchone()[0])


def _recognise_in_snapshot(conn: Any) -> tuple[migration.Recognition, int]:
    """Every recognition read from one read snapshot, then release it."""
    if conn.in_transaction:
        raise CommentStoreMigrationError("the comment schema check needs an idle connection")
    conn.execute("BEGIN")
    try:
        conn.execute("SELECT COUNT(*) FROM main.sqlite_master").fetchone()
        first = _schema_version(conn)
        recognition = migration.recognise_state(conn)
        if _schema_version(conn) != first:
            raise CommentStoreMigrationError("the read snapshot moved during recognition")
        return recognition, first
    finally:
        conn.rollback()


def _refuse(conn: Any, key: tuple[Any, ...], reason: str, schema_version: int) -> None:
    from lens.domains.comments import availability

    if conn.in_transaction:
        raise CommentStoreMigrationError("refusal without a confirmed rollback")
    bounded = availability.record_refused(key, reason, schema_version)
    raise CommentStoreSchemaRefused(bounded)


def _confirmed_rollback(conn: Any) -> None:
    conn.rollback()  # a failing rollback propagates: never degraded
    if conn.in_transaction:
        raise CommentStoreMigrationError("rollback did not end the transaction")


def ensure_comment_threads_schema(conn: Any) -> None:
    """Recognise, create or migrate the comment schema; refuse anything else."""
    from lens.domains.comments import availability

    key = availability.store_key(conn)
    cached = availability.status(key)
    if cached is not None and cached.schema_version == _schema_version(conn):
        if cached.available:
            return
        raise CommentStoreSchemaRefused(cached.reason)

    recognition, version = _recognise_in_snapshot(conn)
    if recognition.state == "v2":
        availability.record_available(key, version)
        return
    if recognition.state == "unknown":
        _refuse(conn, key, recognition.reason, version)

    problem = migration.connection_settings_problem(conn)
    if problem and recognition.state == "v1":
        _refuse(conn, key, problem, version)

    conn.execute("BEGIN IMMEDIATE")
    try:
        locked = migration.recognise_state(conn)
        if locked.state == "v2":
            _confirmed_rollback(conn)
            availability.record_available(key, _schema_version(conn))
            return
        if locked.state == "absent":
            apply_missing_in_transaction(conn, _COMMENT_THREAD_OBJECTS)
            migration.seed_store_identity(conn)
            created = migration.recognise_state(conn)
            if created.state != "v2":
                raise migration.VerificationFailure("a fresh store is not exact v2: " + created.reason)
        elif locked.state == "v1":
            migration.migrate_legacy_comment_threads(conn)
        else:
            raise migration.Refusal(locked.reason)
        conn.commit()
    except migration.Refusal as refusal:
        _confirmed_rollback(conn)
        if isinstance(refusal, migration.VerificationFailure) and not migration.originals_pass_quick_check(conn):
            raise CommentStoreMigrationError(
                "the comment tables failed quick_check after a rolled-back migration"
            ) from refusal
        _refuse(conn, key, refusal.reason, _schema_version(conn))
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    availability.record_available(key, _schema_version(conn))
