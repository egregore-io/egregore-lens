"""The Board owns deletion while shared discussions live in Nexus.

Only a trusted store cutover sets the durable marker. Never infer the mode
from a window, request argument, or whether Nexus happens to be reachable.
"""
from __future__ import annotations

import json
import sqlite3
import time
import uuid
from typing import Any

# Exact rows removed by the two Board writers. Keep the schema's column names
# with each row so additive schema changes can supply defaults during undo.
_TABLES = {
    "board_items": "id = ?",
    "board_aliases": "item_id = ?",
    "jira_issue_links": "item_id = ?",
}
_LEGACY = {
    "action_items": "id = ?",
    "action_item_updates": "item_id = ?",
    "action_item_documents": "item_id = ?",
    "action_item_links": "source_item_id = ? OR target_item_id = ?",
}


def enable_shared_discussions(conn: Any, store: dict[str, str] | None = None) -> None:
    """Part of the host's cutover transaction, before the first shared write.

    The marker names the profile of this Lens."""
    from lens.domains.projects import board_lane
    if not conn.in_transaction:
        raise RuntimeError("Shared discussions require the Board write transaction")
    if shared_discussions_enabled(conn):
        return
    conn.execute("INSERT OR REPLACE INTO board_meta(key,value,updated_at) VALUES('shared_discussions',?,?)",
                 (json.dumps(store or {}), time.time()))
    board_lane.stage(conn, "settings", "shared_discussions", {"sharedDiscussions": True})


def begin_shared_discussions() -> dict[str, Any] | None:
    """Set the marker. Nothing is moved: former discussions and file owners stay
    in their tables untouched, and count again once the marker is gone.
    ``last_number`` is the highest TH number they ever had: new ones go on after it."""
    from lens.domains.comments.authority import profile_binding
    from lens.domains.projects.action_items import _write_transaction
    from lens.stores.comments_moved import moved_store

    profile = profile_binding()
    with _write_transaction() as conn:
        store = moved_store(conn)
        if store is None:
            enable_shared_discussions(conn, {"profile": profile})
            store = moved_store(conn)
        last = conn.execute(
            "SELECT MAX(COALESCE((SELECT value FROM ref_counters WHERE name = 'thread'), 0),"
            " COALESCE((SELECT MAX(ref_number) FROM comment_threads), 0))"
        ).fetchone()[0]
        return {**(store or {}), "last_number": last}


def shared_discussions_enabled(conn: Any) -> bool:
    from lens.stores.comments_moved import discussions_moved
    return discussions_moved(conn)


def _ref(conn: Any, item_id: str) -> str:
    from lens.domains.board.store import _primary_alias
    from lens.domains.projects.action_items import task_ref
    ticket = conn.execute("SELECT ref_number FROM action_items WHERE id=?", (item_id,)).fetchone()
    return (ticket and task_ref(ticket[0])) or _primary_alias(conn, item_id) or item_id


def _opposite(link: dict[str, Any], item_id: str) -> str:
    return link["target_item_id"] if link["source_item_id"] == item_id else link["source_item_id"]


def remember(conn: Any, item_id: str, *, legacy: bool) -> str | None:
    if not shared_discussions_enabled(conn):
        return None
    tables = {**_TABLES, **(_LEGACY if legacy else {})}
    rows = {}
    for table, condition in tables.items():
        cursor = conn.execute(f"SELECT * FROM {table} WHERE {condition}", (item_id,) * condition.count("?"))
        names = [col[0] for col in cursor.description]
        rows[table] = [dict(zip(names, row)) for row in cursor]
    if not rows["board_items"] and not rows.get("action_items"):
        raise RuntimeError("Unknown ticket")
    # Hide both inbound and outbound edges, including document mirrors.
    # Their identities stay in the Board so later edits can be detected.
    edges = "state='active' AND (from_id=? OR (to_type='item' AND to_ref=?))"
    rows["pruned"] = []
    refs = {_opposite(link, item_id) for link in rows.get("action_item_links", [])}
    for link_id, rev, source, kind, target in conn.execute(
            f"SELECT id,revision,from_id,to_type,to_ref FROM board_links WHERE {edges}", (item_id, item_id)):
        other = source if source != item_id else target if kind == "item" else None
        rows["pruned"].append([link_id, rev, other])
        if other:
            refs.add(other)
    rows["refs"] = {other: _ref(conn, other) for other in refs}
    conn.execute(f"UPDATE board_links SET state='pruned',revision=revision+1,updated_at=? WHERE {edges}",
                 (time.time(), item_id, item_id))
    deletion = uuid.uuid4().hex
    conn.execute("INSERT INTO board_deleted_tickets(id,deletion,records) VALUES(?,?,?)",
                 (item_id, deletion, json.dumps(rows, allow_nan=False)))
    return deletion


class UndoRefused(RuntimeError):
    def __init__(self, code: str, message: str, parent_ref: str | None = None):
        self.parent_ref = parent_ref
        super().__init__(message)
        self.code = code


def undo(item_id: str, deletion: str) -> list[str]:
    try:
        return _restore(item_id, deletion)
    except sqlite3.IntegrityError as error:
        raise UndoRefused("CHANGED", "The ticket or one of its links changed") from error


def _defer(conn: Any, item_id: str, other: str, table: str, record: Any) -> bool:
    """The last endpoint restored owns the pending edge, even across repeated deletes."""
    row = conn.execute("SELECT records FROM board_deleted_tickets WHERE id=?", (other,)).fetchone()
    if not row:
        return False
    saved = json.loads(row[0])
    saved.setdefault(table, []).append(record)
    saved.setdefault("refs", {})[item_id] = _ref(conn, item_id)
    conn.execute("UPDATE board_deleted_tickets SET records=? WHERE id=?", (json.dumps(saved), other))
    return True


def _restore(item_id: str, deletion: str) -> list[str]:
    """Restore only the matching delete, including after a restart."""
    from lens.domains.projects.action_items import _write_transaction, _require_story, _require_track_of_project
    from lens.domains.projects import board_lane
    from lens.domains.board.store import _stage_board_event

    with _write_transaction() as conn:
        receipt = "ticket_undo:" + item_id
        row = conn.execute("SELECT deletion, records FROM board_deleted_tickets WHERE id=?", (item_id,)).fetchone()
        if not row:
            last = conn.execute("SELECT value FROM board_meta WHERE key=?", (receipt,)).fetchone()
            if last and last[0] == deletion:  # Receipts predating skipped links.
                return []
            if last and last[0].startswith("{"):
                prior = json.loads(last[0])
                if prior["deletion"] == deletion:
                    return prior["skippedLinks"]
            if last:
                raise UndoRefused("CHANGED", "This ticket changed after deletion")
            raise UndoRefused("NOT_FOUND", "There is no saved deletion for this ticket")
        if row[0] != deletion:
            raise UndoRefused("DELETED_AGAIN", "The ticket was deleted again")
        records = json.loads(row[1])
        for item in records.get("action_items", []):
            try:
                if item["parent_id"]:
                    parent = conn.execute("SELECT records FROM board_deleted_tickets WHERE id=?",
                                          (item["parent_id"],)).fetchone()
                    if parent:
                        from lens.domains.projects.action_items import task_ref
                        ref = task_ref(json.loads(parent[0])["action_items"][0]["ref_number"])
                        raise UndoRefused("CHANGED", "Restore the parent ticket first", ref)
                    _require_story(conn, json.loads(item["item_json"]), item["parent_id"])
                if item["track_id"]:
                    _require_track_of_project(conn, item["track_id"], item["project_id"] or "")
            except UndoRefused:
                raise
            except (ValueError, RuntimeError) as error:
                raise UndoRefused("CHANGED", "The original parent or track changed") from error
        skipped: list[str] = []
        refs = records.get("refs", {})
        # Only associations may be skipped. Ticket conflicts roll everything back.
        conn.execute("DELETE FROM board_deleted_tickets WHERE id=? AND deletion=?", (item_id, deletion))
        for table in (*_LEGACY, *_TABLES):
            if not records.get(table):
                continue
            columns = [col[1] for col in conn.execute(f"PRAGMA table_info({table})")]
            for saved in records[table]:
                if table == "action_item_links":
                    other = _opposite(saved, item_id)
                    if _defer(conn, item_id, other, table, saved):
                        continue
                    if not conn.execute("SELECT 1 FROM action_items WHERE id=?", (other,)).fetchone():
                        skipped.append(refs.get(other, other))
                        continue
                names = [name for name in columns if name in saved]
                if len(names) != len(saved):
                    raise RuntimeError("Ticket storage changed")
                insert = f"INSERT INTO {table} ({','.join(names)}) VALUES ({','.join('?' for _ in names)})"
                if table in ("action_item_links", "action_item_documents"):
                    insert += " ON CONFLICT DO NOTHING"
                if not conn.execute(insert, tuple(saved[name] for name in names)).rowcount:
                    skipped.append(refs.get(other, other) if table == "action_item_links" else saved["id"])
        for link_id, revision, *original in records.get("pruned", []):
            edge = conn.execute("SELECT from_id,to_type,to_ref FROM board_links "
                                "WHERE id=? AND state='pruned' AND revision=?", (link_id, revision + 1)).fetchone()
            other = None
            if edge:
                other = edge[0] if edge[0] != item_id else edge[2] if edge[1] == "item" else None
            if not edge or (original and original[0] != other):
                skipped.append(refs.get(original[0], link_id) if original else link_id)
                continue
            if other:
                if _defer(conn, item_id, other, "pruned", [link_id, revision, item_id]):
                    continue
                if not conn.execute("SELECT 1 FROM board_items WHERE id=? UNION ALL "
                                    "SELECT 1 FROM action_items WHERE id=?", (other, other)).fetchone():
                    skipped.append(refs.get(other, other))
                    continue
            changed = conn.execute(
                "UPDATE OR IGNORE board_links SET state='active',revision=revision+1,updated_at=? "
                "WHERE id=? AND state='pruned' AND revision=?", (time.time(), link_id, revision + 1))
            if changed.rowcount != 1:
                skipped.append(refs.get(other, link_id))
        skipped = sorted(set(skipped))
        result = json.dumps({"deletion": deletion, "skippedLinks": skipped})
        conn.execute("INSERT OR REPLACE INTO board_meta(key,value,updated_at) VALUES(?,?,?)",
                     (receipt, result, time.time()))
        if records.get("action_items"):
            board_lane.stage(conn, "item", item_id, {"id": item_id, "restored": True})
        _stage_board_event(conn, event_type="item.created", item_id=item_id, actor="operator",
                           payload={"itemId": item_id, "restored": True})
        return skipped
