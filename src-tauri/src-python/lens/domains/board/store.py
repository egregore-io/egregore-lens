"""T-1297 / T-1125: Action Board unified core item, link, review round, and event data layer.

- Only this Lens data layer opens ``ui-cache.sqlite3`` (via ``_connect_ui_cache_db``).
- Every write runs inside ``BEGIN IMMEDIATE``, records an append-only ``board_events`` row
  sharing the exact T-1170 bus event ID/envelope, and stages onto ``lens.action-board/items``
  in the same transaction.
- Reviewer is NEVER a column on ``board_items``; it is projected from the active review
  round's ``reviewed_by`` link.
"""
from __future__ import annotations

import json
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Any

from lens.domains.projects import board_lane
from lens.stores.board_schema import (
    coerce_epoch_seconds,
    coerce_epoch_seconds_required,
    ensure_board_v2_schema,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

_MENTION_RE = re.compile(r"(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})")
_TERMINAL_STATUSES = frozenset({"done", "dropped", "cancelled", "decided", "withdrawn"})
_VALID_TYPES = frozenset({"ticket", "idea", "decision"})


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def extract_mentions(text: str) -> list[str]:
    seen: list[str] = []
    for match in _MENTION_RE.finditer(text or ""):
        handle = match.group(1)
        if handle not in seen:
            seen.append(handle)
    return seen


def _stage_board_event(
    conn: Any,
    *,
    event_type: str,
    item_id: str,
    actor: str,
    payload: dict[str, Any],
    cause: str | None = None,
    corr: str | None = None,
    deleted: bool = False,
    bus_message_id: str | None = None,
) -> dict[str, Any]:
    """Commit one append-only board_events row sharing the T-1170 bus event ID & envelope."""
    from lens.bus import default_bus
    from lens.bus.envelope import actor as bus_actor
    from lens.bus.registry import BusRefused

    now = time.time()
    at_iso = _now_iso()
    bus = default_bus()
    ev_id = _new_id("ev")
    seq = 0
    hlc = ""
    origin_dict: dict[str, Any] = {"actor": {"kind": "user", "id": actor}}

    if bus.registry.lane(board_lane.LANE) is not None:
        path = board_lane._db_path(conn)
        try:
            if path is not None and bus.bound_store(board_lane.LANE) != path:
                bus.bind_store(board_lane.LANE, path)
            env = bus.publish(
                board_lane.PUBLISHER,
                board_lane.LANE,
                event_type,
                payload,
                key=f"item:{item_id}",
                actor=bus_actor("user", actor or "system"),
                cause=cause,
                corr=corr,
                conn=conn,
                tombstone=deleted,
            )
            ev_id = env.id
            seq = env.seq
            hlc = env.hlc
            at_iso = env.at
            origin_dict = dict(env.origin)
            board_lane._local.pending = True
        except BusRefused:
            # Lane manifest may not declare this specific subtype yet; fall back to board.changed
            # while still recording the full event in board_events.
            pass

    conn.execute(
        """
        INSERT INTO board_events
        (id, lane, event_type, seq, origin_json, hlc, at, cause, corr, item_key, payload_json, bus_message_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            ev_id,
            board_lane.LANE,
            event_type,
            seq,
            json.dumps(origin_dict, ensure_ascii=False),
            hlc,
            at_iso,
            cause,
            corr,
            item_id,
            json.dumps(payload, ensure_ascii=False),
            bus_message_id,
            now,
        ),
    )
    if seq > 0 and not deleted:
        conn.execute("UPDATE board_items SET last_seq = ? WHERE id = ?", (seq, item_id))

    return {
        "id": ev_id,
        "lane": board_lane.LANE,
        "type": event_type,
        "seq": seq,
        "origin": origin_dict,
        "hlc": hlc,
        "at": at_iso,
        "cause": cause,
        "corr": corr,
        "key": item_id,
        "payload": payload,
    }


def _primary_alias(conn: Any, item_id: str) -> str | None:
    row = conn.execute(
        "SELECT alias FROM board_aliases WHERE item_id = ? ORDER BY is_primary DESC, created_at ASC LIMIT 1",
        (item_id,),
    ).fetchone()
    return str(row[0]) if row else None


def _ensure_alias(conn: Any, item_id: str, item_type: str, project_id: str | None, now: float) -> str:
    existing = _primary_alias(conn, item_id)
    if existing:
        return existing
    from lens.stores.ref_counters import allocate_ref_number

    counter_key = "decision" if item_type == "decision" else "task"
    prefix = "D" if item_type == "decision" else "T"
    num = allocate_ref_number(conn, counter_key)
    alias = f"{prefix}-{num}"
    scope_key = f"lens.project:{project_id}" if project_id else ""
    conn.execute(
        """
        INSERT OR IGNORE INTO board_aliases (scope_key, alias, item_id, is_primary, alias_kind, created_at)
        VALUES (?, ?, ?, 1, ?, ?)
        """,
        (
            scope_key,
            alias,
            item_id,
            "legacy_decision" if item_type == "decision" else "legacy_ticket",
            now,
        ),
    )
    return alias


def list_review_rounds_conn(conn: Any, item_id: str) -> list[dict[str, Any]]:
    """Project all review rounds for an item from board_links (review_round, reviewed_by,
    verdict, implemented_in, documented_by, evidenced_by)."""
    rows = conn.execute(
        """
        SELECT id, to_ref, to_version, state, metadata_json, created_at, updated_at
        FROM board_links
        WHERE from_id = ? AND kind = 'review_round'
        ORDER BY created_at ASC, rowid ASC
        """,
        (item_id,),
    ).fetchall()
    rounds: list[dict[str, Any]] = []
    for lnk_id, round_ref, pin, state, meta_raw, created_at, updated_at in rows:
        meta = json.loads(meta_raw) if meta_raw else {}
        rev_row = conn.execute(
            """
            SELECT to_ref, metadata_json FROM board_links
            WHERE from_id = ? AND kind = 'reviewed_by' AND to_type = 'agent'
              AND json_extract(metadata_json, '$.roundRef') = ?
            ORDER BY created_at DESC LIMIT 1
            """,
            (item_id, round_ref),
        ).fetchone()
        reviewer_id = str(rev_row[0]) if rev_row else (str(meta.get("reviewerId") or "") or None)

        verdict_row = conn.execute(
            """
            SELECT to_ref, metadata_json FROM board_links
            WHERE from_id = ? AND kind = 'verdict' AND to_type = 'verdict'
              AND json_extract(metadata_json, '$.roundRef') = ?
            ORDER BY created_at DESC LIMIT 1
            """,
            (item_id, round_ref),
        ).fetchone()
        verdict = None
        verdict_meta: dict[str, Any] = {}
        if verdict_row:
            verdict_meta = json.loads(verdict_row[1]) if verdict_row[1] else {}
            verdict = str(verdict_meta.get("verdict") or verdict_row[0])

        rounds.append(
            {
                "linkId": str(lnk_id),
                "roundRef": str(round_ref),
                "round": int(meta.get("round") or (len(rounds) + 1)),
                "pin": str(pin) if pin else (str(meta.get("pin") or "") or None),
                "reviewerId": reviewer_id,
                "verdict": verdict,
                "body": str(verdict_meta.get("body") or ""),
                "receipt": verdict_meta.get("receipt"),
                "repro": verdict_meta.get("repro"),
                "state": str(state),
                "createdAt": coerce_epoch_seconds_required(created_at, 0.0),
                "updatedAt": coerce_epoch_seconds_required(updated_at, 0.0),
            }
        )
    return rounds


def project_active_review_conn(conn: Any, item_id: str) -> dict[str, Any] | None:
    rounds = list_review_rounds_conn(conn, item_id)
    if not rounds:
        return None
    active = [r for r in rounds if r["state"] == "active"]
    return active[-1] if active else rounds[-1]


def _row_to_item(conn: Any, row: tuple[Any, ...]) -> dict[str, Any]:
    (
        item_id,
        item_type,
        subtype,
        title,
        description,
        status,
        priority,
        owner,
        required_role,
        project_id,
        track_id,
        tow_json,
        labels_json,
        meta_json,
        dec_json,
        item_json,
        status_changed_at,
        completed_at,
        revision,
        last_seq,
        created_at,
        updated_at,
    ) = row
    alias = _primary_alias(conn, str(item_id))
    active_review = project_active_review_conn(conn, str(item_id))
    return {
        "id": str(item_id),
        "ref": alias,
        "type": str(item_type),
        "subtype": str(subtype or ""),
        "title": str(title),
        "description": str(description or ""),
        "status": str(status),
        "priority": str(priority),
        "owner": str(owner or ""),
        "requiredRole": str(required_role or ""),
        "projectId": str(project_id) if project_id else None,
        "trackId": str(track_id) if track_id else None,
        "turnOverWhen": json.loads(tow_json) if tow_json else [],
        "labels": json.loads(labels_json) if labels_json else [],
        "metadata": json.loads(meta_json) if meta_json else {},
        "decision": json.loads(dec_json) if dec_json else None,
        "activeReview": active_review,
        "statusChangedAt": coerce_epoch_seconds(status_changed_at, default=None),
        "completedAt": coerce_epoch_seconds(completed_at, default=None),
        "revision": int(revision),
        "lastSeq": int(last_seq) if last_seq is not None else None,
        "createdAt": coerce_epoch_seconds_required(created_at, 0.0),
        "updatedAt": coerce_epoch_seconds_required(updated_at, 0.0),
    }


def _select_item_row(conn: Any, item_id: str) -> tuple[Any, ...] | None:
    return conn.execute(
        """
        SELECT id, type, subtype, title, description, status, priority, owner, required_role,
               project_id, track_id, turn_over_when_json, labels_json, metadata_json,
               decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
               created_at, updated_at
        FROM board_items WHERE id = ?
        """,
        (item_id,),
    ).fetchone()


def get_item(item_id: str) -> dict[str, Any]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        row = _select_item_row(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        return _row_to_item(conn, row)
    finally:
        conn.close()


def list_items(
    *,
    project_id: str | None = None,
    item_type: str | None = None,
    status: str | None = None,
    owner: str | None = None,
) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        clauses: list[str] = []
        params: list[Any] = []
        if project_id is not None:
            clauses.append("project_id = ?")
            params.append(project_id)
        if item_type is not None:
            clauses.append("type = ?")
            params.append(item_type)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        if owner is not None:
            clauses.append("owner = ?")
            params.append(owner)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = conn.execute(
            f"""
            SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                   project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                   decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                   created_at, updated_at
            FROM board_items {where}
            ORDER BY created_at ASC, id ASC
            """,
            params,
        ).fetchall()
        return [_row_to_item(conn, r) for r in rows]
    finally:
        conn.close()


def create_item(
    *,
    title: str,
    item_type: str = "ticket",
    subtype: str = "",
    description: str = "",
    status: str | None = None,
    priority: str = "medium",
    owner: str = "",
    required_role: str = "",
    project_id: str | None = None,
    track_id: str | None = None,
    turn_over_when: list[Any] | None = None,
    labels: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
    decision: dict[str, Any] | None = None,
    decides_item_ids: list[str] | None = None,
    item_id: str | None = None,
    actor: str = "user",
) -> dict[str, Any]:
    if item_type not in _VALID_TYPES:
        raise ValueError(f"Unsupported item type: {item_type}")
    clean_title = (title or "").strip()
    if not clean_title:
        raise ValueError("Item title is required")
    if item_type == "decision" and not (decides_item_ids and len(decides_item_ids) >= 1):
        raise ValueError("A decision must link to at least one ticket via decides_item_ids")

    eff_id = item_id or _new_id("itm")
    eff_status = status or ("open" if item_type == "decision" else ("backlog" if item_type == "idea" else "todo"))
    norm_tow = []
    for idx, entry in enumerate(turn_over_when or []):
        if isinstance(entry, dict) and str(entry.get("text", "")).strip():
            norm_tow.append(
                {"id": str(entry.get("id") or f"tow_{idx + 1}"), "text": str(entry["text"]).strip(), "proven": bool(entry.get("proven", False))}
            )
        elif isinstance(entry, str) and entry.strip():
            norm_tow.append({"id": f"tow_{idx + 1}", "text": entry.strip(), "proven": False})

    now = time.time()
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM board_items WHERE id = ?", (eff_id,)).fetchone() is not None:
            raise ValueError(f"Item already exists: {eff_id}")
        conn.execute(
            """
            INSERT INTO board_items
            (id, type, subtype, title, description, status, priority, owner, required_role,
             project_id, track_id, turn_over_when_json, labels_json, metadata_json,
             decision_json, item_json, status_changed_at, completed_at, revision, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, NULL, 1, ?, ?)
            """,
            (
                eff_id,
                item_type,
                subtype.strip().lower(),
                clean_title,
                description or "",
                eff_status,
                priority.strip().lower(),
                owner.strip(),
                required_role.strip().lower(),
                project_id.strip() if isinstance(project_id, str) and project_id.strip() else None,
                track_id.strip() if isinstance(track_id, str) and track_id.strip() else None,
                json.dumps(norm_tow, ensure_ascii=False),
                json.dumps(labels or [], ensure_ascii=False),
                json.dumps(metadata or {}, ensure_ascii=False),
                json.dumps(decision, ensure_ascii=False) if decision is not None else None,
                now,
                now,
                now,
            ),
        )
        alias = _ensure_alias(conn, eff_id, item_type, project_id, now)
        for target_id in decides_item_ids or []:
            _insert_link_conn(
                conn,
                from_id=eff_id,
                kind="decides",
                to_type="item",
                to_ref=str(target_id),
                now=now,
            )
        event = _stage_board_event(
            conn,
            event_type="item.created",
            item_id=eff_id,
            actor=actor,
            payload={
                "itemId": eff_id,
                "itemRef": alias,
                "itemType": item_type,
                "title": clean_title,
                "projectId": project_id,
                "actor": actor,
                "after": {
                    "status": eff_status,
                    "priority": priority.strip().lower(),
                    "owner": owner.strip(),
                    "requiredRole": required_role.strip().lower(),
                    "turnOverWhen": norm_tow,
                },
                "mentions": extract_mentions(description or ""),
            },
        )
        item = _row_to_item(conn, _select_item_row(conn, eff_id))
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    item["event"] = event
    return item


def update_item(
    item_id: str,
    *,
    title: str | None = None,
    description: str | None = None,
    status: str | None = None,
    priority: str | None = None,
    owner: str | None = None,
    required_role: str | None = None,
    project_id: str | None = ...,  # type: ignore[assignment]
    track_id: str | None = ...,  # type: ignore[assignment]
    turn_over_when: list[Any] | None = None,
    labels: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
    actor: str = "user",
    cause: str | None = None,
) -> dict[str, Any]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _select_item_row(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        before = _row_to_item(conn, row)
        now = max(time.time(), float(before["updatedAt"]) + 0.001)

        new_title = title.strip() if title is not None else before["title"]
        new_desc = description if description is not None else before["description"]
        new_status = status.strip() if status is not None else before["status"]
        new_priority = priority.strip().lower() if priority is not None else before["priority"]
        new_owner = owner.strip() if owner is not None else before["owner"]
        new_role = required_role.strip().lower() if required_role is not None else before["requiredRole"]
        new_project = before["projectId"] if project_id is ... else (project_id.strip() if isinstance(project_id, str) and project_id.strip() else None)
        new_track = before["trackId"] if track_id is ... else (track_id.strip() if isinstance(track_id, str) and track_id.strip() else None)
        new_labels = labels if labels is not None else before["labels"]
        new_meta = metadata if metadata is not None else before["metadata"]
        if turn_over_when is not None:
            new_tow = [
                entry if isinstance(entry, dict) else {"id": f"tow_{i + 1}", "text": str(entry).strip(), "proven": False}
                for i, entry in enumerate(turn_over_when)
            ]
        else:
            new_tow = before["turnOverWhen"]

        status_changed_at = now if new_status != before["status"] else before["statusChangedAt"]
        completed_at = before["completedAt"]
        if new_status == "done" and before["status"] != "done":
            completed_at = now
        elif new_status != "done" and before["status"] == "done":
            completed_at = None

        conn.execute(
            """
            UPDATE board_items
            SET title = ?, description = ?, status = ?, priority = ?, owner = ?, required_role = ?,
                project_id = ?, track_id = ?, turn_over_when_json = ?, labels_json = ?,
                metadata_json = ?, status_changed_at = ?, completed_at = ?,
                revision = revision + 1, updated_at = ?
            WHERE id = ?
            """,
            (
                new_title,
                new_desc,
                new_status,
                new_priority,
                new_owner,
                new_role,
                new_project,
                new_track,
                json.dumps(new_tow, ensure_ascii=False),
                json.dumps(new_labels, ensure_ascii=False),
                json.dumps(new_meta, ensure_ascii=False),
                status_changed_at,
                completed_at,
                now,
                item_id,
            ),
        )

        # Pick the primary declarative event type while carrying full before/after diff.
        if new_owner != before["owner"]:
            ev_type = "item.reassigned" if before["owner"] and new_owner else "item.assigned"
        elif new_status != before["status"]:
            ev_type = "item.status_changed"
        elif new_priority != before["priority"]:
            ev_type = "item.priority_changed"
        else:
            ev_type = "item.updated"

        after = _row_to_item(conn, _select_item_row(conn, item_id))
        event = _stage_board_event(
            conn,
            event_type=ev_type,
            item_id=item_id,
            actor=actor,
            cause=cause,
            payload={
                "itemId": item_id,
                "itemRef": after["ref"] or item_id,
                "itemType": after["type"],
                "title": after["title"],
                "projectId": after["projectId"],
                "actor": actor,
                "before": {
                    "status": before["status"],
                    "priority": before["priority"],
                    "owner": before["owner"],
                    "projectId": before["projectId"],
                },
                "after": {
                    "status": after["status"],
                    "priority": after["priority"],
                    "owner": after["owner"],
                    "projectId": after["projectId"],
                    "turnOverWhen": after["turnOverWhen"],
                    "activeReview": after["activeReview"],
                },
                "mentions": extract_mentions(description or "") if description is not None else [],
            },
        )
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    after["event"] = event
    return after


def _check_hierarchy_cycle(conn: Any, parent_id: str, child_id: str) -> None:
    if parent_id == child_id:
        raise ValueError("An item cannot be its own parent")
    # Max 1 active parent per child (hierarchy rule).
    existing_parent = conn.execute(
        "SELECT from_id FROM board_links WHERE kind = 'parent_of' AND to_type = 'item' AND to_ref = ? AND state = 'active'",
        (child_id,),
    ).fetchone()
    if existing_parent is not None and str(existing_parent[0]) != parent_id:
        raise ValueError(f"Item {child_id} already has active parent {existing_parent[0]}")
    # Walk ancestors of parent_id to reject cycles.
    cur = parent_id
    visited = {child_id}
    while cur:
        if cur in visited:
            raise ValueError("Hierarchy cycle rejected")
        visited.add(cur)
        row = conn.execute(
            "SELECT from_id FROM board_links WHERE kind = 'parent_of' AND to_type = 'item' AND to_ref = ? AND state = 'active'",
            (cur,),
        ).fetchone()
        cur = str(row[0]) if row else ""


def _insert_link_conn(
    conn: Any,
    *,
    from_id: str,
    kind: str,
    to_type: str,
    to_ref: str,
    to_version: str | None = None,
    metadata: dict[str, Any] | None = None,
    link_id: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    ts = now if now is not None else time.time()
    clean_kind = kind.strip().lower()
    if not clean_kind:
        raise ValueError("Link kind is required")
    if to_type == "item" and from_id == to_ref:
        raise ValueError("Self-link is not allowed")
    if clean_kind == "parent_of" and to_type == "item":
        _check_hierarchy_cycle(conn, from_id, to_ref)
    # Allow free custom kinds by auto-registering as association if not yet seeded.
    if conn.execute("SELECT 1 FROM board_link_kinds WHERE kind = ?", (clean_kind,)).fetchone() is None:
        conn.execute(
            """
            INSERT INTO board_link_kinds (kind, relationship_type, inverse, owner_plugin, target_types_json, created_at, updated_at)
            VALUES (?, 'association', ?, NULL, '["*"]', ?, ?)
            """,
            (clean_kind, clean_kind, ts, ts),
        )
    lid = link_id or _new_id("lnk")
    conn.execute(
        """
        INSERT INTO board_links
        (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?)
        """,
        (
            lid,
            from_id,
            to_type.strip(),
            to_ref.strip(),
            to_version.strip() if isinstance(to_version, str) and to_version.strip() else None,
            clean_kind,
            json.dumps(metadata or {}, ensure_ascii=False),
            ts,
            ts,
        ),
    )
    return {
        "id": lid,
        "fromId": from_id,
        "kind": clean_kind,
        "toType": to_type.strip(),
        "toRef": to_ref.strip(),
        "toVersion": to_version,
        "state": "active",
        "metadata": metadata or {},
        "createdAt": ts,
        "updatedAt": ts,
    }


def add_link(
    *,
    from_id: str,
    kind: str,
    to_type: str,
    to_ref: str,
    to_version: str | None = None,
    metadata: dict[str, Any] | None = None,
    actor: str = "user",
) -> dict[str, Any]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_row = _select_item_row(conn, from_id)
        if item_row is None:
            raise ValueError(f"Unknown board item: {from_id}")
        item = _row_to_item(conn, item_row)
        link = _insert_link_conn(
            conn,
            from_id=from_id,
            kind=kind,
            to_type=to_type,
            to_ref=to_ref,
            to_version=to_version,
            metadata=metadata,
        )
        event = _stage_board_event(
            conn,
            event_type="link.added",
            item_id=from_id,
            actor=actor,
            payload={
                "itemId": from_id,
                "itemRef": item["ref"] or from_id,
                "itemType": item["type"],
                "title": item["title"],
                "projectId": item["projectId"],
                "actor": actor,
                "link": link,
            },
        )
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    link["event"] = event
    return link


def list_links(item_id: str, *, include_inactive: bool = False) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        state_clause = "" if include_inactive else "AND state = 'active'"
        rows = conn.execute(
            f"""
            SELECT id, from_id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
            FROM board_links
            WHERE (from_id = ? OR (to_type = 'item' AND to_ref = ?)) {state_clause}
            ORDER BY created_at ASC, rowid ASC
            """,
            (item_id, item_id),
        ).fetchall()
        return [
            {
                "id": str(r[0]),
                "fromId": str(r[1]),
                "kind": str(r[2]),
                "toType": str(r[3]),
                "toRef": str(r[4]),
                "toVersion": str(r[5]) if r[5] is not None else None,
                "state": str(r[6]),
                "metadata": json.loads(r[7]) if r[7] else {},
                "createdAt": coerce_epoch_seconds_required(r[8], 0.0),
                "updatedAt": coerce_epoch_seconds_required(r[9], 0.0),
            }
            for r in rows
        ]
    finally:
        conn.close()


def start_review_round(
    *,
    item_id: str,
    reviewer_id: str | None = None,
    pin: str | None = None,
    actor: str = "user",
) -> dict[str, Any]:
    """Start a new review round on an item: supersedes prior active round link (preserving its
    reviewer and verdict intact), links the new round + optional reviewed_by agent + pin,
    moves status to in_review without changing item owner, and emits review.started."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _select_item_row(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        before = _row_to_item(conn, row)
        now = max(time.time(), float(before["updatedAt"]) + 0.001)

        prior_rounds = list_review_rounds_conn(conn, item_id)
        next_round_num = (prior_rounds[-1]["round"] + 1) if prior_rounds else 1
        round_ref = f"{item_id}:r{next_round_num}"

        # Mark prior active review_round links superseded (their reviewed_by & verdict links remain intact).
        conn.execute(
            "UPDATE board_links SET state = 'superseded', updated_at = ? WHERE from_id = ? AND kind = 'review_round' AND state = 'active'",
            (now, item_id),
        )
        round_link = _insert_link_conn(
            conn,
            from_id=item_id,
            kind="review_round",
            to_type="review_round",
            to_ref=round_ref,
            to_version=pin,
            metadata={"round": next_round_num, "pin": pin, "reviewerId": reviewer_id},
            now=now,
        )
        if reviewer_id and reviewer_id.strip():
            _insert_link_conn(
                conn,
                from_id=item_id,
                kind="reviewed_by",
                to_type="agent",
                to_ref=reviewer_id.strip(),
                to_version=round_ref,
                metadata={"roundRef": round_ref, "round": next_round_num},
                now=now,
            )
        if pin and pin.strip():
            conn.execute(
                """
                INSERT OR IGNORE INTO board_links
                (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json, revision, created_at, updated_at)
                VALUES (?, ?, 'pin', ?, ?, 'implemented_in', 'active', ?, 1, ?, ?)
                """,
                (
                    _new_id("lnk"),
                    item_id,
                    pin.strip(),
                    round_ref,
                    json.dumps({"roundRef": round_ref, "round": next_round_num}, ensure_ascii=False),
                    now,
                    now,
                ),
            )

        conn.execute(
            "UPDATE board_items SET status = 'in_review', status_changed_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
            (now, now, item_id),
        )
        after = _row_to_item(conn, _select_item_row(conn, item_id))
        event = _stage_board_event(
            conn,
            event_type="review.started",
            item_id=item_id,
            actor=actor,
            payload={
                "itemId": item_id,
                "itemRef": after["ref"] or item_id,
                "itemType": after["type"],
                "title": after["title"],
                "projectId": after["projectId"],
                "actor": actor,
                "builderId": after["owner"],
                "roundRef": round_ref,
                "round": next_round_num,
                "reviewerId": reviewer_id.strip() if reviewer_id and reviewer_id.strip() else None,
                "pin": pin,
            },
        )
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    return {
        "roundRef": round_ref,
        "round": next_round_num,
        "linkId": round_link["id"],
        "reviewerId": reviewer_id.strip() if reviewer_id and reviewer_id.strip() else None,
        "pin": pin,
        "event": event,
    }


def record_review_verdict(
    *,
    item_id: str,
    round_ref: str,
    verdict: str,
    body: str = "",
    receipt: str | None = None,
    repro: str | None = None,
    actor: str = "reviewer",
) -> dict[str, Any]:
    """Record PASS or HOLD on a specific review round, linking receipt and (on HOLD) repro,
    and emitting review.verdict on lens.action-board/items."""
    norm_verdict = verdict.strip().upper()
    if norm_verdict not in ("PASS", "HOLD"):
        raise ValueError("verdict must be PASS or HOLD")
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _select_item_row(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        item = _row_to_item(conn, row)
        now = max(time.time(), float(item["updatedAt"]) + 0.001)

        round_row = conn.execute(
            "SELECT id, to_version, metadata_json FROM board_links WHERE from_id = ? AND kind = 'review_round' AND to_ref = ?",
            (item_id, round_ref),
        ).fetchone()
        if round_row is None:
            raise ValueError(f"Unknown review round {round_ref} for item {item_id}")

        verdict_ref = f"{round_ref}:verdict:{norm_verdict.lower()}"
        _insert_link_conn(
            conn,
            from_id=item_id,
            kind="verdict",
            to_type="verdict",
            to_ref=verdict_ref,
            to_version=str(round_row[1]) if round_row[1] else None,
            metadata={
                "roundRef": round_ref,
                "verdict": norm_verdict,
                "body": body,
                "receipt": receipt,
                "repro": repro,
                "actor": actor,
            },
            now=now,
        )
        if receipt and receipt.strip():
            conn.execute(
                """
                INSERT OR IGNORE INTO board_links
                (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json, revision, created_at, updated_at)
                VALUES (?, ?, 'document', ?, ?, 'documented_by', 'active', ?, 1, ?, ?)
                """,
                (
                    _new_id("lnk"),
                    item_id,
                    receipt.strip(),
                    round_ref,
                    json.dumps({"docType": "review_receipt", "roundRef": round_ref, "verdict": norm_verdict}, ensure_ascii=False),
                    now,
                    now,
                ),
            )
        if repro and repro.strip():
            conn.execute(
                """
                INSERT OR IGNORE INTO board_links
                (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json, revision, created_at, updated_at)
                VALUES (?, ?, 'evidence', ?, ?, 'evidenced_by', 'active', ?, 1, ?, ?)
                """,
                (
                    _new_id("lnk"),
                    item_id,
                    repro.strip(),
                    round_ref,
                    json.dumps({"kind": "hold_repro", "roundRef": round_ref}, ensure_ascii=False),
                    now,
                    now,
                ),
            )

        event = _stage_board_event(
            conn,
            event_type="review.verdict",
            item_id=item_id,
            actor=actor,
            payload={
                "itemId": item_id,
                "itemRef": item["ref"] or item_id,
                "itemType": item["type"],
                "title": item["title"],
                "projectId": item["projectId"],
                "actor": actor,
                "builderId": item["owner"],
                "roundRef": round_ref,
                "verdict": norm_verdict,
                "body": body,
                "receipt": receipt,
                "repro": repro,
                "mentions": extract_mentions(body),
            },
        )
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    return {
        "itemId": item_id,
        "roundRef": round_ref,
        "verdict": norm_verdict,
        "receipt": receipt,
        "repro": repro,
        "event": event,
    }


def list_review_rounds(item_id: str) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        return list_review_rounds_conn(conn, item_id)
    finally:
        conn.close()


def list_events(item_id: str, *, limit: int = 100) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        rows = conn.execute(
            """
            SELECT id, lane, event_type, seq, origin_json, hlc, at, cause, corr, item_key, payload_json, created_at
            FROM board_events
            WHERE item_key = ?
            ORDER BY created_at ASC, rowid ASC
            LIMIT ?
            """,
            (item_id, max(1, min(int(limit), 500))),
        ).fetchall()
        return [
            {
                "id": str(r[0]),
                "lane": str(r[1]),
                "type": str(r[2]),
                "seq": int(r[3]),
                "origin": json.loads(r[4]) if r[4] else {},
                "hlc": str(r[5]),
                "at": str(r[6]),
                "cause": r[7],
                "corr": r[8],
                "key": str(r[9]),
                "payload": json.loads(r[10]) if r[10] else {},
                "createdAt": coerce_epoch_seconds_required(r[11], 0.0),
            }
            for r in rows
        ]
    finally:
        conn.close()


def sync_legacy_action_item(
    conn: Any,
    item_dict: dict[str, Any],
    ref_number: int | None,
    *,
    before_dict: dict[str, Any] | None = None,
    actor: str = "user",
) -> None:
    """Keep board_items / board_aliases in sync when legacy projects.action_item_* commands
    commit, and emit the declarative item.* event on lens.action-board/items inside the same
    BEGIN IMMEDIATE transaction (T-1297)."""
    from lens.stores.board_schema import _extract_owner, _extract_subtype, _extract_turn_over_when

    item_id = str(item_dict.get("id") or "")
    if not item_id:
        return
    now = time.time()
    item_type = "idea" if item_dict.get("idea") is True else "ticket"
    project_id = str(item_dict.get("egregoreProjectId") or item_dict.get("projectId") or "").strip() or None
    track_id = str(item_dict.get("trackId") or "").strip() or None
    owner = _extract_owner(item_dict)
    subtype = _extract_subtype(item_dict)
    required_role = str(item_dict.get("requiredRole") or "").strip().lower()
    status = str(item_dict.get("status") or "todo")
    priority = str(item_dict.get("priority") or "medium").lower()
    title = str(item_dict.get("title") or "")
    description = str(item_dict.get("description") or "")
    labels = item_dict.get("labels") if isinstance(item_dict.get("labels"), list) else []
    metadata = item_dict.get("metadata") if isinstance(item_dict.get("metadata"), dict) else {}
    tow = _extract_turn_over_when(item_dict)
    created_at = coerce_epoch_seconds_required(item_dict.get("createdAt"), now)
    updated_at = coerce_epoch_seconds_required(item_dict.get("updatedAt"), now)
    status_changed_at = coerce_epoch_seconds_required(item_dict.get("statusChangedAt"), updated_at)
    completed_val = coerce_epoch_seconds(item_dict.get("completedAt"), default=None)

    conn.execute(
        """
        INSERT INTO board_items
        (id, type, subtype, title, description, status, priority, owner, required_role,
         project_id, track_id, turn_over_when_json, labels_json, metadata_json,
         decision_json, item_json, status_changed_at, completed_at, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            type = excluded.type,
            subtype = excluded.subtype,
            title = excluded.title,
            description = excluded.description,
            status = excluded.status,
            priority = excluded.priority,
            owner = excluded.owner,
            required_role = excluded.required_role,
            project_id = excluded.project_id,
            track_id = excluded.track_id,
            turn_over_when_json = excluded.turn_over_when_json,
            labels_json = excluded.labels_json,
            metadata_json = excluded.metadata_json,
            item_json = excluded.item_json,
            status_changed_at = excluded.status_changed_at,
            completed_at = excluded.completed_at,
            revision = board_items.revision + 1,
            updated_at = excluded.updated_at
        """,
        (
            item_id,
            item_type,
            subtype,
            title,
            description,
            status,
            priority,
            owner,
            required_role,
            project_id,
            track_id,
            json.dumps(tow, ensure_ascii=False),
            json.dumps(labels, ensure_ascii=False),
            json.dumps(metadata, ensure_ascii=False),
            json.dumps(item_dict, ensure_ascii=False),
            status_changed_at,
            completed_val,
            created_at,
            updated_at,
        ),
    )
    if ref_number is not None:
        scope_key = f"lens.project:{project_id}" if project_id else ""
        conn.execute(
            """
            INSERT OR IGNORE INTO board_aliases (scope_key, alias, item_id, is_primary, alias_kind, created_at)
            VALUES (?, ?, ?, 1, 'legacy_ticket', ?)
            """,
            (scope_key, f"T-{int(ref_number)}", item_id, created_at),
        )
    alias = f"T-{int(ref_number)}" if ref_number is not None else (_primary_alias(conn, item_id) or item_id)

    if before_dict is None:
        ev_type = "item.created"
        before_snap: dict[str, Any] = {}
    else:
        b_owner = _extract_owner(before_dict)
        b_status = str(before_dict.get("status") or "")
        b_prio = str(before_dict.get("priority") or "").lower()
        before_snap = {"owner": b_owner, "status": b_status, "priority": b_prio}
        if owner != b_owner:
            ev_type = "item.reassigned" if b_owner and owner else "item.assigned"
        elif status != b_status:
            ev_type = "item.status_changed"
        elif priority != b_prio:
            ev_type = "item.priority_changed"
        else:
            ev_type = "item.updated"

    _stage_board_event(
        conn,
        event_type=ev_type,
        item_id=item_id,
        actor=actor,
        payload={
            "itemId": item_id,
            "itemRef": alias,
            "itemType": item_type,
            "title": title,
            "projectId": project_id,
            "actor": actor,
            "before": before_snap,
            "after": {
                "owner": owner,
                "status": status,
                "priority": priority,
                "turnOverWhen": tow,
            },
            "mentions": extract_mentions(description),
        },
    )


def delete_legacy_action_item(conn: Any, item_id: str, *, actor: str = "user") -> None:
    conn.execute("DELETE FROM board_items WHERE id = ?", (item_id,))
    conn.execute("DELETE FROM board_aliases WHERE item_id = ?", (item_id,))
    _stage_board_event(
        conn,
        event_type="item.deleted",
        item_id=item_id,
        actor=actor,
        payload={"itemId": item_id, "actor": actor},
        deleted=True,
    )
