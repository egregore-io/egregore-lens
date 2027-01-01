"""B3: the Action Board's change feed, ``lens.action-board/items``.

The board's tables in ``ui-cache.sqlite3`` stay the truth. Every board write
stages its change on the lane INSIDE its own write transaction, so the event
and the data commit together or not at all (plan section 6.1). The changed
row's ``last_seq`` is the event's seq; a deleted row leaves a tombstone. A
window resumes by ``changes_since(seq)`` instead of re-reading on a notice.

Envelope contract (for and which adopt it later unchanged):
* lane ``lens.action-board/items``, publisher ``lens.action-board``;
* key ``<kind>:<id>`` with kind in item, track, column, decision,
  document, link, update, thread; a column's id is ``<project scope>|<id>``
  (column ids repeat across scopes) and an order change is
  ``track:order:<project>`` / ``column:order:<scope>``;
* type ``board.changed`` carries the C37 change payload (ids and change
  flags, never titles or bodies); ``thread.changed`` carries the comment
  threads change payload for ticket and decision subjects;
* the bus event id (``ev_…``), ``seq``, ``hlc``, ``origin`` and ``cause``
  are the identity a ``Event`` row takes; ``last_seq`` on a record is
  the seq of the last event that changed it.

The kernel publishes on the plugin's lane on its behalf until moves
board writes behind the host data API.
"""
from __future__ import annotations

import logging
import os
import socket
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
# exact revision 2 schema, so a new column would refuse comments. Thread changes ride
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
    if path is not None:
        if kind == "item":
            dirty = getattr(_local, "search_dirty", None)
            if dirty is None:
                dirty = []
                _local.search_dirty = dirty
            dirty.append((path, str(record_id), bool(deleted)))
            _local.search_wake = True
        elif kind == "update":
            upd_item_id = payload.get("itemId") if isinstance(payload, dict) else None
            if isinstance(upd_item_id, str) and upd_item_id:
                dirty = getattr(_local, "search_dirty", None)
                if dirty is None:
                    dirty = []
                    _local.search_dirty = dirty
                dirty.append((path, upd_item_id, False))
                _local.search_wake = True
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
    search_dirty = getattr(_local, "search_dirty", None)
    if search_dirty:
        _local.search_dirty = []
        # Optional local consumer. An invalidation carries no ticket content or authority.
        if os.environ.get("LENS_DONE_CHECK_KEY") and hasattr(socket, "AF_UNIX") and hasattr(os, "getuid"):
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as signal:
                    signal.setblocking(False)
                    for item_id in {row[1] for row in search_dirty}:
                        signal.sendto(item_id.encode(), f"\0lens-ticket-change-{os.getuid()}")
            except OSError:
                logger.debug("No local ticket change listener")
        try:
            from lens.domains.projects import ticket_search_index

            ticket_search_index.notify_items_changed(search_dirty)
        except Exception:
            logger.debug("ticket search index notification failed after board commit", exc_info=True)
    should_wake = False
    if getattr(_local, "jira_wake", False):
        _local.jira_wake = False
        should_wake = True
    if getattr(_local, "search_wake", False):
        _local.search_wake = False
        should_wake = True
    if should_wake:
        try:
            from lens.domains.board.scheduler import wake_board_scheduler

            wake_board_scheduler()
        except Exception:
            logger.debug("board scheduler wake failed after board commit", exc_info=True)


def discard() -> None:
    """After ROLLBACK: the staged events went with the transaction."""
    _local.pending = False
    _local.jira_wake = False
    _local.search_wake = False
    _local.search_dirty = []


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


def ensure_out_of_process_schema(conn: Any) -> None:
    """Ensure the transient bus queue tables exist before an out-of-process CLI
    begins its write transaction (never opens a second connection)."""
    from lens.bus import queue as bus_queue

    bus_queue.ensure_schema(conn)


def stage_out_of_process(
    conn: Any,
    kind: str,
    record_id: str,
    payload: dict[str, Any],
    *,
    event_type: str = BOARD_CHANGED,
    deleted: bool = False,
    row_id: str | None = None,
) -> int | None:
    """Stage a ``lens.action-board/items`` event from an out-of-process CLI
    writer inside its open ``BEGIN IMMEDIATE`` transaction.

    Writes directly to ``lens_bus_queue`` / ``lens_bus_lane_heads`` on the
    caller's connection so data + event commit atomically with zero lock
    contention, then stamps ``last_seq`` on the mutated board row. Call
    :func:`nudge_out_of_process` after ``COMMIT`` so the running Lens pumps
    and delivers the event immediately without polling.
    """
    import time
    from lens.bus import queue as bus_queue
    from lens.bus.envelope import Envelope, Hlc, new_event_id, utc_now_iso

    try:
        has_queue = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lens_bus_queue'"
            ).fetchone()
            is not None
        )
        if not has_queue:
            return None
        _epoch, seq = bus_queue.next_seq(conn, LANE)
        now_ms = int(time.time() * 1000)
        key = f"{kind}:{record_id}"
        env = Envelope(
            id=new_event_id(),
            lane=LANE,
            type=event_type,
            seq=seq,
            origin={
                "device": "cli",
                "seq": seq,
                "plugin": PUBLISHER,
                "actor": {"kind": "plugin", "id": PUBLISHER},
            },
            hlc=Hlc("cli").now(),
            at=utc_now_iso(),
            payload=payload,
            key=key,
        )
        bus_queue.insert(conn, env, now_ms)
        if deleted:
            bus_queue.record_tombstone(conn, LANE, key, seq, now_ms)
        table = SEQ_TABLES.get(kind)
        if table is not None and not deleted:
            target = row_id or record_id
            if kind == "column" and "|" in target:
                scope, column_id = target.split("|", 1)
                conn.execute(
                    "UPDATE action_columns SET last_seq = ? WHERE project_scope = ? AND id = ?",
                    (seq, scope, column_id),
                )
            else:
                conn.execute(f"UPDATE {table} SET last_seq = ? WHERE id = ?", (seq, target))
        return seq
    except Exception:
        logger.exception("out-of-process board lane staging failed; write commits without event")
        return None


def nudge_out_of_process(home: Path) -> bool:
    """Wake the running Lens bus after an out-of-process CLI commits to SQLite."""
    from lens.bus.nudge import nudge

    try:
        return nudge(home)
    except Exception:
        return False


def hydrated_changes_since(after_seq: int) -> dict[str, Any]:
    """Compact delta fetch for Action Board UI refreshes.

    Reads the lane head, changed rows across ``SEQ_TABLES``, tombstones, and
    hydrates ONLY the changed/affected items, tracks, column scopes, and
    decisions inside one SQLite snapshot so the UI never re-fetches the whole
    board on a single-ticket mutation.
    """
    from lens.bus import queue as bus_queue
    from lens.domains.board.store import (
        batch_project_active_reviews_conn,
        batch_project_planned_reviewers_conn,
    )
    from lens.domains.projects.action_column_rules import ColumnsCache, read_scope_columns
    from lens.domains.projects.action_columns import _result as column_scope_result
    from lens.domains.projects.action_decisions import _decision_from_row, _read_row as read_decision_row
    from lens.domains.projects.action_item_associations import attach_item_association_summaries
    from lens.domains.projects.action_item_updates import (
        batch_latest_assigned_at,
        batch_update_summaries,
        resolve_assigned_at,
    )
    from lens.domains.projects.action_items import _action_item_from_row, served_item
    from lens.domains.projects.action_tracks import _read_track
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN")
        try:
            head_row = conn.execute(
                "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?", (LANE,)
            ).fetchone()
        except Exception:
            head_row = None
        head = int(head_row[0]) if head_row else 0

        if after_seq <= 0 or after_seq > head:
            conn.execute("ROLLBACK")
            return {
                "headSeq": head,
                "fullReload": True,
                "items": [],
                "deletedItemIds": [],
                "tracks": [],
                "deletedTrackIds": [],
                "columnScopes": [],
                "decisions": [],
                "deletedDecisionIds": [],
                "updatedItemIds": [],
                "associatedItemIds": [],
                "tombstones": [],
            }

        changed_by_kind: dict[str, list[str]] = {k: [] for k in SEQ_TABLES}
        for kind, table in SEQ_TABLES.items():
            ident = "project_scope || '|' || id" if kind == "column" else "id"
            try:
                rows = conn.execute(
                    f"SELECT {ident} FROM {table} WHERE last_seq > ? ORDER BY last_seq",
                    (after_seq,),
                ).fetchall()
            except Exception:
                continue
            changed_by_kind[kind] = [str(r[0]) for r in rows]

        try:
            floor = bus_queue.tombstone_floor(conn, LANE)
            raw_tombstones = bus_queue.tombstones_after(conn, LANE, after_seq)
            full_reload = after_seq < floor
        except Exception:
            raw_tombstones = []
            full_reload = False

        tombstones = [
            {"key": k, "lastSeq": seq, "deletedAt": at}
            for (k, seq, at) in raw_tombstones
        ]

        deleted_item_ids: list[str] = []
        deleted_track_ids: list[str] = []
        deleted_decision_ids: list[str] = []
        affected_column_scopes: set[str] = set()
        for t in tombstones:
            key = str(t["key"])
            if ":" not in key:
                continue
            tkind, tid = key.split(":", 1)
            if tkind == "item":
                deleted_item_ids.append(tid)
            elif tkind == "track":
                deleted_track_ids.append(tid)
            elif tkind == "decision":
                deleted_decision_ids.append(tid)
            elif tkind == "column" and "|" in tid:
                affected_column_scopes.add(tid.split("|", 1)[0])
            elif tkind in ("document", "link", "update"):
                # Deleted association/update rows no longer carry item_id in SQL;
                # fall back to a full reload for these rare deletes.
                full_reload = True

        # Collect all affected item IDs (direct item writes + board_items + updates + docs + links).
        item_ids: set[str] = set(changed_by_kind["item"])
        try:
            for (bid,) in conn.execute(
                "SELECT id FROM board_items WHERE last_seq > ?",
                (after_seq,),
            ).fetchall():
                if bid:
                    item_ids.add(str(bid))
        except Exception:
            pass
        updated_item_ids: set[str] = set()
        associated_item_ids: set[str] = set()

        if changed_by_kind["update"]:
            placeholders = ",".join("?" for _ in changed_by_kind["update"])
            for (iid,) in conn.execute(
                f"SELECT DISTINCT item_id FROM action_item_updates WHERE id IN ({placeholders})",
                changed_by_kind["update"],
            ).fetchall():
                if iid:
                    updated_item_ids.add(str(iid))
                    item_ids.add(str(iid))

        if changed_by_kind["document"]:
            placeholders = ",".join("?" for _ in changed_by_kind["document"])
            for (iid,) in conn.execute(
                f"SELECT DISTINCT item_id FROM action_item_documents WHERE id IN ({placeholders})",
                changed_by_kind["document"],
            ).fetchall():
                if iid:
                    associated_item_ids.add(str(iid))
                    item_ids.add(str(iid))

        if changed_by_kind["link"]:
            placeholders = ",".join("?" for _ in changed_by_kind["link"])
            for src_id, tgt_id in conn.execute(
                f"SELECT source_item_id, target_item_id FROM action_item_links WHERE id IN ({placeholders})",
                changed_by_kind["link"],
            ).fetchall():
                for iid in (src_id, tgt_id):
                    if iid:
                        associated_item_ids.add(str(iid))
                        item_ids.add(str(iid))

        # Hydrate changed items with the exact same projection as board.items_list.
        hydrated_items: list[dict[str, Any]] = []
        if item_ids and not full_reload:
            from lens.domains.board.service import _max_board_seq, _project_lens_items_subset

            ordered_ids = sorted(item_ids)
            placeholders = ",".join("?" for _ in ordered_ids)
            acols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            has_last_seq = "last_seq" in acols
            item_rows = conn.execute(
                f"SELECT item_json, ref_number{', last_seq' if has_last_seq else ''} FROM action_items WHERE id IN ({placeholders})",
                ordered_ids,
            ).fetchall()
            columns = ColumnsCache(conn)
            summaries = batch_update_summaries(conn, ordered_ids)
            assigned_map = batch_latest_assigned_at(conn, ordered_ids)
            active_reviews = batch_project_active_reviews_conn(conn, ordered_ids)
            served_rows: list[tuple[Any, Any]] = []
            planned_meta: dict[str, tuple[str | None, str | None]] = {}
            for row in item_rows:
                served = served_item(columns, _action_item_from_row((row[0], row[1])))
                served_rows.append((served, row[2] if has_last_seq else None))
                planned_meta[served.id] = (
                    str(served.egregoreProjectId or "").strip() or None,
                    str(served.assignee.id or "").strip() or None,
                )
            planned_reviewers = batch_project_planned_reviewers_conn(conn, planned_meta)
            item_models: list[Any] = []
            for served, last_seq_val in served_rows:
                latest, count = summaries.get(served.id, (None, 0))
                active_review = active_reviews.get(served.id)
                planned_pair = planned_reviewers.get(served.id)
                item_models.append(
                    served.model_copy(
                        update={
                            "latestUpdate": latest,
                            "updateCount": count,
                            "activeReview": active_review,
                            "plannedReviewerId": planned_pair[0] if planned_pair else None,
                            "plannedReviewerSource": planned_pair[1] if planned_pair else None,
                            "assignedAt": resolve_assigned_at(served, assigned_map.get(served.id)),
                            "boardSeq": _max_board_seq(last_seq_val),
                        }
                    )
                )
            item_models = attach_item_association_summaries(conn, columns, item_models)
            hydrated_items = _project_lens_items_subset(conn, item_models, item_ids)

        # Hydrate changed tracks.
        hydrated_tracks: list[Any] = []
        if not full_reload:
            for track_id in changed_by_kind["track"]:
                track = _read_track(conn, track_id)
                if track is not None:
                    hydrated_tracks.append(track)

        # Hydrate changed column scopes.
        for col_ident in changed_by_kind["column"]:
            if "|" in col_ident:
                affected_column_scopes.add(col_ident.split("|", 1)[0])
        hydrated_column_scopes: list[Any] = []
        if not full_reload:
            for scope in sorted(affected_column_scopes):
                hydrated_column_scopes.append(column_scope_result(read_scope_columns(conn, scope)))

        # Hydrate changed decisions.
        hydrated_decisions: list[Any] = []
        if not full_reload:
            for dec_id in changed_by_kind["decision"]:
                drow = read_decision_row(conn, dec_id)
                if drow is not None:
                    hydrated_decisions.append(_decision_from_row(drow))

        conn.execute("ROLLBACK")
    finally:
        conn.close()

    return {
        "headSeq": head,
        "fullReload": full_reload,
        "items": hydrated_items,
        "deletedItemIds": deleted_item_ids,
        "tracks": hydrated_tracks,
        "deletedTrackIds": deleted_track_ids,
        "columnScopes": hydrated_column_scopes,
        "decisions": hydrated_decisions,
        "deletedDecisionIds": deleted_decision_ids,
        "updatedItemIds": sorted(updated_item_ids),
        "associatedItemIds": sorted(associated_item_ids),
        "tombstones": tombstones,
    }
