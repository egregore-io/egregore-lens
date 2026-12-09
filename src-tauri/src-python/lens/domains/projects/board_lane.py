"""T-1170 B3: the Action Board's change feed, ``lens.action-board/items``.

The board's tables in ``ui-cache.sqlite3`` stay the truth. Every board write
stages its change on the lane INSIDE its own write transaction, so the event
and the data commit together or not at all (plan section 6.1). The changed
row's ``last_seq`` is the event's seq; a deleted row leaves a tombstone. A
window resumes by ``changes_since(seq)`` instead of re-reading on a notice.

Envelope contract (for T-1125 and T-1133, which adopt it later unchanged):
* lane ``lens.action-board/items``, publisher ``lens.action-board``;
* key ``<kind>:<id>`` with kind in item, track, column, decision,
  document, link, update, thread; a column's id is ``<project scope>|<id>``
  (column ids repeat across scopes) and an order change is
  ``track:order:<project>`` / ``column:order:<scope>``;
* type ``board.changed`` carries the C37 change payload (ids and change
  flags, never titles or bodies); ``thread.changed`` carries the comment
  threads change payload for ticket and decision subjects;
* the bus event id (``ev_…``), ``seq``, ``hlc``, ``origin`` and ``cause``
  are the identity a T-1125 ``Event`` row takes; ``last_seq`` on a record is
  the seq of the last event that changed it.

The kernel publishes on the plugin's lane on its behalf until T-1133 moves
board writes behind the host data API.
"""
from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

LANE = "lens.action-board/items"
PUBLISHER = "lens.action-board"
BOARD_CHANGED = "board.changed"
THREAD_CHANGED = "thread.changed"
BOARD_SUBJECTS = frozenset({"task", "decision"})

# Tables whose rows carry ``last_seq`` (nullable, added additively).
SEQ_TABLES = {
    "item": "action_items",
    "track": "action_tracks",
    "column": "action_columns",
    "decision": "action_decisions",
    "document": "action_item_documents",
    "link": "action_item_links",
    "update": "action_item_updates",
}
# Comment threads are not in SEQ_TABLES: the comment store accepts only its
# exact v2 schema, so a new column would refuse comments. Thread changes ride
# the lane (thread.changed) and a resume past a gap re-reads the threads.

_local = threading.local()


def _db_path(conn: Any) -> Path | None:
    for _seq, name, path in conn.execute("PRAGMA database_list").fetchall():
        if name == "main" and path:
            return Path(path).resolve()
    return None


def stage(conn: Any, kind: str, record_id: str, payload: dict[str, Any], *,
          event_type: str = BOARD_CHANGED, deleted: bool = False, row_id: str | None = None) -> int | None:
    """Queue one board change in the caller's open write transaction.

    Returns the event's seq, or None when the lane is not registered (the
    write still commits: the tables are the truth). Never raises for a bus
    problem: a board write is never lost to its change feed."""
    from lens.bus import default_bus
    from lens.bus.registry import BusRefused

    bus = default_bus()
    if bus.registry.lane(LANE) is None:
        if not getattr(bus, "_board_lane_warned", False):     # once per bus, not per process
            logger.warning("%s is not registered; board writes commit without a change event", LANE)
            bus._board_lane_warned = True
        return None
    path = _db_path(conn)
    try:
        if path is not None and bus.bound_store(LANE) != path:
            bus.bind_store(LANE, path)          # normally done once, at the plugin's register()
        env = bus.publish(PUBLISHER, LANE, event_type, payload, key=f"{kind}:{record_id}", conn=conn,
                          tombstone=deleted)
    except BusRefused:
        logger.exception("board change on %s was refused; the write commits without it", LANE)
        return None
    table = SEQ_TABLES.get(kind)
    if table is not None and not deleted:
        target = row_id or record_id
        if kind == "column" and "|" in target:
            # Column ids repeat across project scopes: the record id is "<scope>|<id>".
            scope, column_id = target.split("|", 1)
            conn.execute("UPDATE action_columns SET last_seq = ? WHERE project_scope = ? AND id = ?",
                         (env.seq, scope, column_id))
        else:
            conn.execute(f"UPDATE {table} SET last_seq = ? WHERE id = ?", (env.seq, target))
    _local.pending = True
    return env.seq


def committed() -> None:
    """After COMMIT: let the bus deliver what this thread staged. The write has
    already committed, so a delivery problem is logged, never raised."""
    if getattr(_local, "pending", False):
        _local.pending = False
        from lens.bus import default_bus

        try:
            default_bus().committed(LANE)
        except Exception:
            logger.exception("delivery after a board write failed; the change is queued and delivered on the next pass")


def discard() -> None:
    """After ROLLBACK: the staged events went with the transaction."""
    _local.pending = False


def stage_thread(conn: Any, payload: dict[str, Any]) -> bool:
    """A comment-thread change on a ticket or decision goes on the lane.
    Returns False for other subjects (files, plans), which keep their notice."""
    if payload.get("subjectKind") not in BOARD_SUBJECTS:
        return False
    thread_id = payload.get("threadId")
    record = str(thread_id) if thread_id else f"{payload.get('subjectKind')}:{payload.get('subjectKey')}"
    seq = stage(conn, "thread", record, payload, event_type=THREAD_CHANGED,
                deleted=payload.get("change") == "subject_deleted", row_id=str(thread_id) if thread_id else None)
    return seq is not None     # nothing queued: the caller keeps its notice


def changes_since(after_seq: int) -> dict[str, Any]:
    """Resume from the tables (plan section 7): records whose ``last_seq`` is
    past the cursor, plus deletions since it, and the head to subscribe from."""
    from lens.bus import default_bus
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN")
        changed: list[dict[str, Any]] = []
        for kind, table in SEQ_TABLES.items():
            ident = "project_scope || '|' || id" if kind == "column" else "id"
            try:
                rows = conn.execute(f"SELECT {ident}, last_seq FROM {table} WHERE last_seq > ? ORDER BY last_seq",
                                    (after_seq,)).fetchall()
            except Exception:
                continue        # a table this store does not have yet
            changed.extend({"kind": kind, "id": str(row_id), "lastSeq": int(seq)} for row_id, seq in rows)
        try:
            head_row = conn.execute("SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?", (LANE,)).fetchone()
        except Exception:
            head_row = None
        conn.execute("ROLLBACK")
    finally:
        conn.close()
    head = int(head_row[0]) if head_row else 0
    changed.sort(key=lambda c: c["lastSeq"])
    bus = default_bus()
    tombstones: list[dict[str, Any]] = []
    full_reload = False
    if bus.registry.lane(LANE) is not None and after_seq > 0:
        deleted = bus.tombstones_since(LANE, after_seq)
        tombstones, full_reload = deleted["items"], bool(deleted["fullReload"])
    return {"headSeq": head, "changed": changed, "tombstones": tombstones, "fullReload": full_reload}
