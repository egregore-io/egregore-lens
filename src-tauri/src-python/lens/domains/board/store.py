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
_PM_ROLES = frozenset({"pm", "earl", "owner", "operator", "user", "system"})
_PM_ACTORS = frozenset({"user", "earl", "trisha", "system", "pm"})


class PmOnlyError(PermissionError):
    """Raised when an agent attempts a PM-only action (O12: pause/start)."""

    code = "PM_ONLY"
    status_code = 403

    def __init__(self, message: str, *, conflict: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.conflict = conflict


class AlreadyInProgressError(ValueError):
    """Raised when starting a second in_progress ticket for an agent without a matching parkCurrentItemId."""

    code = "ALREADY_IN_PROGRESS"
    status_code = 409

    def __init__(self, message: str, *, conflict: dict[str, Any]) -> None:
        super().__init__(message)
        self.conflict = conflict


class StaleConflictError(ValueError):
    """Raised when parkCurrentItemId does not match the agent's current active in_progress item."""

    code = "STALE_CONFLICT"
    status_code = 409

    def __init__(self, message: str, *, conflict: dict[str, Any]) -> None:
        super().__init__(message)
        self.conflict = conflict


class NotReadyToCloseError(ValueError):
    """Raised when attempting to close an item that is not in a Ready state (O10)."""

    code = "NOT_READY"
    status_code = 409


class ClosePolicyRefusedError(PermissionError):
    """Raised when the caller is not permitted to close an item under the close policy (§3)."""

    code = "CLOSE_POLICY_REFUSED"
    status_code = 403

    def __init__(self, message: str, *, allowed_closers: list[str]) -> None:
        super().__init__(message)
        self.allowed_closers = allowed_closers


READY_STATUSES = frozenset({"ready", "ready_for_earl", "ready_for_pm"})
VALID_SYNC_MODES = frozenset({"local_only", "egregore_sync", "self_hosted"})
DEFAULT_CLOSE_POLICY: dict[str, Any] = {
    "earlOnlyKinds": ["feature", "bug", "ui", "requested_by_earl"],
    "pmAllowedKinds": ["chore", "internal", "sub_task", "duplicate", "agent_bug_confirmed"],
    "earlCanCloseAnything": True,
}


def _sync_canonical_action_item_conn(
    conn: Any,
    item_id: str,
    *,
    status: str,
    agent_id: str | None = None,
    now: float,
    completed_at: float | None = ...,  # type: ignore[assignment]
) -> None:
    """Keep canonical ``action_items`` (read by ``projects.action_items_list``) in sync atomically."""
    tbl = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_items'"
    ).fetchone()
    if tbl is None:
        return
    row = conn.execute(
        "SELECT item_json, assignee_json, completed_at FROM action_items WHERE id = ?",
        (item_id,),
    ).fetchone()
    if row is None:
        return
    raw_item, raw_assignee, existing_completed = row
    try:
        item_obj = json.loads(raw_item) if raw_item else {}
    except ValueError:
        item_obj = {}
    if not isinstance(item_obj, dict):
        item_obj = {}
    now_ms = int(now * 1000)
    prev_status = item_obj.get("status")
    item_obj["status"] = status
    item_obj["updatedAt"] = now_ms
    if prev_status != status:
        item_obj["statusChangedAt"] = now_ms

    new_assignee_json = raw_assignee
    if agent_id is not None and agent_id.strip():
        clean_agent = agent_id.strip()
        assignee_obj = {"type": "profile", "id": clean_agent}
        item_obj["assignee"] = assignee_obj
        item_obj["owner"] = "agent"
        new_assignee_json = json.dumps(assignee_obj, ensure_ascii=False)

    if completed_at is ...:
        new_completed = existing_completed
    elif completed_at is None:
        new_completed = None
        item_obj.pop("completedAt", None)
    else:
        new_completed = float(completed_at)
        item_obj["completedAt"] = int(float(completed_at) * 1000)

    conn.execute(
        """
        UPDATE action_items
        SET status = ?, assignee_json = ?, item_json = ?, updated_at = ?, completed_at = ?
        WHERE id = ?
        """,
        (
            status,
            new_assignee_json,
            json.dumps(item_obj, ensure_ascii=False),
            now,
            new_completed,
            item_id,
        ),
    )
    board_lane.stage(conn, "item", item_id, {"id": item_id, "updated": True})


def _ensure_board_item_from_canonical_conn(conn: Any, item_id: str) -> Any:
    """Return board_items row, hydrating from canonical action_items if only legacy row exists."""
    row = _select_item_row(conn, item_id)
    if row is not None:
        return row
    tbl = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_items'"
    ).fetchone()
    if tbl is None:
        return None
    legacy = conn.execute(
        "SELECT item_json, ref_number FROM action_items WHERE id = ?",
        (item_id,),
    ).fetchone()
    if legacy is None:
        return None
    try:
        item_obj = json.loads(legacy[0]) if legacy[0] else {}
    except ValueError:
        return None
    if not isinstance(item_obj, dict):
        return None
    sync_legacy_action_item(conn, item_obj, legacy[1], before_dict=item_obj, actor="system")
    return _select_item_row(conn, item_id)


def _is_pm_or_operator(actor: str, actor_role: str | None) -> bool:
    if actor_role is not None:
        role = actor_role.strip().lower()
        if role == "agent":
            return False
        if role in _PM_ROLES:
            return True
    norm_actor = (actor or "").strip().lower()
    if norm_actor in _PM_ACTORS or norm_actor.startswith("pm"):
        return True
    return False


def _target_key(to_type: str, to_ref: str) -> str:
    return f"{to_type.strip()}:{to_ref.strip()}"


def _decorate_link_dict(link: dict[str, Any]) -> dict[str, Any]:
    meta = link.get("metadata") if isinstance(link.get("metadata"), dict) else {}
    origin = str(meta.get("origin") or "manual")
    if origin not in ("auto", "manual"):
        origin = "manual"
    rule = str(meta.get("rule") or ("manual" if origin == "manual" else "auto"))
    doc_state = meta.get("docState")
    out = dict(link)
    out["origin"] = origin
    out["rule"] = rule
    out["removable"] = True
    if doc_state in ("draft", "complete"):
        out["docState"] = doc_state
    return out


def _is_link_tombstoned_conn(
    conn: Any,
    item_id: str,
    kind: str,
    to_type: str,
    to_ref: str,
) -> bool:
    row = conn.execute(
        """
        SELECT 1 FROM board_link_tombstones
        WHERE item_id = ? AND link_kind = ? AND target_key = ?
        """,
        (item_id, kind.strip().lower(), _target_key(to_type, to_ref)),
    ).fetchone()
    return row is not None


def _open_active_window_conn(
    conn: Any,
    *,
    agent_id: str,
    item_id: str,
    started_by: str,
    now_ms: int,
) -> None:
    clean_agent = agent_id.strip()
    if not clean_agent:
        return
    existing = conn.execute(
        "SELECT id FROM board_active_windows WHERE agent_id = ? AND item_id = ? AND ended_at_ms IS NULL",
        (clean_agent, item_id),
    ).fetchone()
    if existing is not None:
        return
    conn.execute(
        """
        INSERT INTO board_active_windows (id, agent_id, item_id, started_at_ms, ended_at_ms, started_by)
        VALUES (?, ?, ?, ?, NULL, ?)
        """,
        (_new_id("win"), clean_agent, item_id, int(now_ms), started_by or "user"),
    )


def _close_active_windows_for_item_conn(
    conn: Any,
    *,
    item_id: str,
    ended_by: str,
    end_reason: str,
    now_ms: int,
) -> int:
    cur = conn.execute(
        """
        UPDATE board_active_windows
        SET ended_at_ms = ?, ended_by = ?, end_reason = ?
        WHERE item_id = ? AND ended_at_ms IS NULL
        """,
        (int(now_ms), ended_by or "system", end_reason, item_id),
    )
    return int(cur.rowcount or 0)


def _find_active_in_progress_for_agent_conn(
    conn: Any,
    agent_id: str,
    *,
    exclude_item_id: str | None = None,
) -> dict[str, Any] | None:
    clean_agent = agent_id.strip()
    if not clean_agent:
        return None
    if exclude_item_id:
        row = conn.execute(
            "SELECT * FROM board_items WHERE owner = ? AND status = 'in_progress' AND id <> ? ORDER BY updated_at DESC LIMIT 1",
            (clean_agent, exclude_item_id),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT * FROM board_items WHERE owner = ? AND status = 'in_progress' ORDER BY updated_at DESC LIMIT 1",
            (clean_agent,),
        ).fetchone()
    return _row_to_item(conn, row) if row is not None else None


def resolve_active_ticket_at_conn(conn: Any, agent_id: str, timestamp_ms: int) -> str | None:
    """Resolve an agent's ONE active in_progress ticket at ``timestamp_ms`` (§10.3 Priority 5)."""
    clean_agent = (agent_id or "").strip()
    if not clean_agent:
        return None
    row = conn.execute(
        """
        SELECT item_id FROM board_active_windows
        WHERE agent_id = ? AND started_at_ms <= ? AND (ended_at_ms IS NULL OR ended_at_ms >= ?)
        ORDER BY started_at_ms DESC LIMIT 1
        """,
        (clean_agent, int(timestamp_ms), int(timestamp_ms)),
    ).fetchone()
    if row is not None:
        return str(row[0])
    # Fallback for legacy items already in_progress before window tracking existed
    legacy = conn.execute(
        """
        SELECT id FROM board_items
        WHERE owner = ? AND status = 'in_progress'
        ORDER BY updated_at DESC LIMIT 1
        """,
        (clean_agent,),
    ).fetchone()
    return str(legacy[0]) if legacy is not None else None


def resolve_active_ticket_at(agent_id: str, timestamp_ms: int) -> str | None:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        return resolve_active_ticket_at_conn(conn, agent_id, timestamp_ms)
    finally:
        conn.close()


def resolve_item_id_by_ref_conn(conn: Any, ref_or_id: str) -> str | None:
    """Resolve a canonical ticket ref (e.g. ``T-1234``) or item UUID to an existing board_items.id."""
    raw = (ref_or_id or "").strip()
    if not raw:
        return None
    direct = conn.execute("SELECT id FROM board_items WHERE id = ?", (raw,)).fetchone()
    if direct is not None:
        return str(direct[0])
    norm = raw.upper()
    alias_row = conn.execute(
        "SELECT item_id FROM board_aliases WHERE UPPER(alias) = ? ORDER BY is_primary DESC LIMIT 1",
        (norm,),
    ).fetchone()
    if alias_row is not None:
        return str(alias_row[0])
    return None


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
    actor_role: str | None = None,
    park_current: bool = False,
    park_current_item_id: str | None = None,
    cause: str | None = None,
) -> dict[str, Any]:
    conn = _connect_ui_cache_db()
    parked_item: dict[str, Any] | None = None
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _ensure_board_item_from_canonical_conn(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        before = _row_to_item(conn, row)
        now = max(time.time(), float(before["updatedAt"]) + 0.001)
        now_ms = int(now * 1000)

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

        # O12 enforcement on status transitions into in_progress or paused
        if new_status != before["status"] and new_status in ("in_progress", "paused"):
            if actor_role is not None and not _is_pm_or_operator(actor, actor_role):
                existing_active = _find_active_in_progress_for_agent_conn(conn, new_owner or actor)
                if existing_active is not None:
                    raise PmOnlyError(
                        f'Refused: pause and start are PM-only; @{new_owner or actor} is currently in progress on {existing_active["ref"] or existing_active["id"]} ("{existing_active["title"]}").',
                        conflict={
                            "itemId": existing_active["id"],
                            "ref": existing_active["ref"] or existing_active["id"],
                            "title": existing_active["title"],
                            "agentId": new_owner or actor,
                        },
                    )
                raise PmOnlyError(f"Refused: pause and start are PM-only (caller @{actor}).")
            if new_status == "in_progress" and new_owner:
                conflict_item = _find_active_in_progress_for_agent_conn(conn, new_owner, exclude_item_id=item_id)
                if conflict_item is not None:
                    conflict_payload = {
                        "itemId": conflict_item["id"],
                        "ref": conflict_item["ref"] or conflict_item["id"],
                        "title": conflict_item["title"],
                        "agentId": new_owner,
                    }
                    if park_current_item_id is not None:
                        if conflict_item["id"] != park_current_item_id.strip():
                            raise StaleConflictError(
                                f'Active ticket changed: @{new_owner} is now in progress on {conflict_payload["ref"]} ("{conflict_payload["title"]}").',
                                conflict=conflict_payload,
                            )
                    elif not park_current:
                        raise AlreadyInProgressError(
                            f'@{new_owner} is already in progress on {conflict_payload["ref"]} ("{conflict_payload["title"]}").',
                            conflict=conflict_payload,
                        )
                    # Atomically park the existing active ticket (board_items + canonical action_items)
                    conn.execute(
                        "UPDATE board_items SET status = 'paused', status_changed_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
                        (now, now, conflict_item["id"]),
                    )
                    _sync_canonical_action_item_conn(
                        conn,
                        conflict_item["id"],
                        status="paused",
                        now=now,
                    )
                    _close_active_windows_for_item_conn(
                        conn,
                        item_id=conflict_item["id"],
                        ended_by=actor,
                        end_reason="parked",
                        now_ms=now_ms,
                    )
                    parked_after = _row_to_item(conn, _select_item_row(conn, conflict_item["id"]))
                    parked_item = parked_after
                    _stage_board_event(
                        conn,
                        event_type="item.status_changed",
                        item_id=conflict_item["id"],
                        actor=actor,
                        cause=cause,
                        payload={
                            "itemId": conflict_item["id"],
                            "itemRef": parked_after["ref"] or conflict_item["id"],
                            "itemType": parked_after["type"],
                            "title": parked_after["title"],
                            "projectId": parked_after["projectId"],
                            "actor": actor,
                            "before": {"status": "in_progress", "owner": conflict_item["owner"]},
                            "after": {"status": "paused", "owner": parked_after["owner"]},
                            "reason": "parked_for_switch",
                        },
                    )

        # Maintain historical active-ticket windows
        if before["status"] == "in_progress" and new_status != "in_progress":
            _close_active_windows_for_item_conn(
                conn,
                item_id=item_id,
                ended_by=actor,
                end_reason=new_status,
                now_ms=now_ms,
            )
        if new_status == "in_progress" and new_owner:
            if before["owner"] and before["owner"] != new_owner and before["status"] == "in_progress":
                _close_active_windows_for_item_conn(
                    conn,
                    item_id=item_id,
                    ended_by=actor,
                    end_reason="reassigned",
                    now_ms=now_ms,
                )
            _open_active_window_conn(
                conn,
                agent_id=new_owner,
                item_id=item_id,
                started_by=actor,
                now_ms=now_ms,
            )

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
        if new_status != before["status"] or new_owner != before["owner"]:
            _sync_canonical_action_item_conn(
                conn,
                item_id,
                status=new_status,
                agent_id=new_owner if new_owner != before["owner"] else None,
                now=now,
                completed_at=completed_at,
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
    if parked_item is not None:
        after["parkedItem"] = parked_item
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
    origin: str = "manual",
    rule: str | None = None,
    doc_state: str | None = None,
) -> dict[str, Any]:
    norm_origin = "auto" if str(origin).strip().lower() == "auto" else "manual"
    norm_rule = (rule or ("manual" if norm_origin == "manual" else "auto")).strip()
    clean_kind = kind.strip().lower()
    clean_to_type = to_type.strip()
    clean_to_ref = to_ref.strip()
    merged_meta = dict(metadata or {})
    merged_meta["origin"] = norm_origin
    merged_meta["rule"] = norm_rule
    if doc_state in ("draft", "complete"):
        merged_meta["docState"] = doc_state

    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_row = _select_item_row(conn, from_id)
        if item_row is None:
            raise ValueError(f"Unknown board item: {from_id}")
        item = _row_to_item(conn, item_row)

        if norm_origin == "auto":
            # Tombstone blocks live hooks and audit from re-creating removed auto-links.
            if _is_link_tombstoned_conn(conn, from_id, clean_kind, clean_to_type, clean_to_ref):
                conn.rollback()
                return {
                    "suppressed": True,
                    "tombstoned": True,
                    "fromId": from_id,
                    "kind": clean_kind,
                    "toType": clean_to_type,
                    "toRef": clean_to_ref,
                    "targetKey": _target_key(clean_to_type, clean_to_ref),
                }
            # Never override an existing active manual link; upsert active auto-link in place.
            existing = conn.execute(
                """
                SELECT id, to_version, metadata_json, created_at
                FROM board_links
                WHERE from_id = ? AND kind = ? AND to_type = ? AND to_ref = ? AND state = 'active'
                LIMIT 1
                """,
                (from_id, clean_kind, clean_to_type, clean_to_ref),
            ).fetchone()
            if existing is not None:
                ex_id, ex_ver, ex_meta_raw, ex_created = existing
                ex_meta = json.loads(ex_meta_raw) if ex_meta_raw else {}
                if str(ex_meta.get("origin") or "manual") == "manual":
                    conn.rollback()
                    return _decorate_link_dict(
                        {
                            "id": str(ex_id),
                            "fromId": from_id,
                            "kind": clean_kind,
                            "toType": clean_to_type,
                            "toRef": clean_to_ref,
                            "toVersion": ex_ver,
                            "state": "active",
                            "metadata": ex_meta,
                            "createdAt": coerce_epoch_seconds_required(ex_created, 0.0),
                            "updatedAt": coerce_epoch_seconds_required(ex_created, 0.0),
                            "preservedManual": True,
                        }
                    )
                now = time.time()
                updated_meta = dict(ex_meta)
                updated_meta.update(merged_meta)
                new_ver = to_version.strip() if isinstance(to_version, str) and to_version.strip() else ex_ver
                conn.execute(
                    """
                    UPDATE board_links
                    SET to_version = ?, metadata_json = ?, revision = revision + 1, updated_at = ?
                    WHERE id = ?
                    """,
                    (new_ver, json.dumps(updated_meta, ensure_ascii=False), now, ex_id),
                )
                link = _decorate_link_dict(
                    {
                        "id": str(ex_id),
                        "fromId": from_id,
                        "kind": clean_kind,
                        "toType": clean_to_type,
                        "toRef": clean_to_ref,
                        "toVersion": new_ver,
                        "state": "active",
                        "metadata": updated_meta,
                        "createdAt": coerce_epoch_seconds_required(ex_created, 0.0),
                        "updatedAt": now,
                        "updatedInPlace": True,
                    }
                )
                event = _stage_board_event(
                    conn,
                    event_type="link.updated",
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
                board_lane.committed()
                link["event"] = event
                return link
        else:
            # Explicit manual link clears any prior suppression tombstone.
            conn.execute(
                """
                DELETE FROM board_link_tombstones
                WHERE item_id = ? AND link_kind = ? AND target_key = ?
                """,
                (from_id, clean_kind, _target_key(clean_to_type, clean_to_ref)),
            )

        link = _decorate_link_dict(
            _insert_link_conn(
                conn,
                from_id=from_id,
                kind=clean_kind,
                to_type=clean_to_type,
                to_ref=clean_to_ref,
                to_version=to_version,
                metadata=merged_meta,
            )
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


def remove_link(
    *,
    item_id: str,
    link_id: str,
    suppress_auto: bool = True,
    actor: str = "user",
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Remove a board link and (when suppress_auto=True) write a durable suppression tombstone (§10.7)."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_row = _select_item_row(conn, item_id)
        if item_row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        item = _row_to_item(conn, item_row)
        row = conn.execute(
            """
            SELECT id, from_id, kind, to_type, to_ref, to_version, state, metadata_json
            FROM board_links
            WHERE id = ? AND from_id = ?
            """,
            (link_id, item_id),
        ).fetchone()
        if row is None:
            conn.rollback()
            return {"removed": False, "itemId": item_id, "linkId": link_id}
        lid, fid, kind, to_type, to_ref, to_ver, _state, meta_raw = row
        meta = json.loads(meta_raw) if meta_raw else {}
        now = time.time()
        ts_ms = int(now_ms) if now_ms is not None else int(now * 1000)

        conn.execute(
            "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
            (now, lid),
        )
        tombstone: dict[str, Any] | None = None
        if suppress_auto:
            tkey = _target_key(str(to_type), str(to_ref))
            conn.execute(
                """
                INSERT INTO board_link_tombstones (item_id, link_kind, target_key, removed_by, removed_at_ms)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(item_id, link_kind, target_key) DO UPDATE SET
                    removed_by = excluded.removed_by,
                    removed_at_ms = excluded.removed_at_ms
                """,
                (item_id, str(kind), tkey, actor or "user", ts_ms),
            )
            tombstone = {
                "itemId": item_id,
                "linkKind": str(kind),
                "targetKey": tkey,
                "removedBy": actor or "user",
                "removedAtMs": ts_ms,
            }
        event = _stage_board_event(
            conn,
            event_type="link.removed",
            item_id=item_id,
            actor=actor,
            payload={
                "itemId": item_id,
                "itemRef": item["ref"] or item_id,
                "itemType": item["type"],
                "title": item["title"],
                "projectId": item["projectId"],
                "actor": actor,
                "link": {
                    "id": str(lid),
                    "kind": str(kind),
                    "toType": str(to_type),
                    "toRef": str(to_ref),
                    "toVersion": to_ver,
                    "origin": str(meta.get("origin") or "manual"),
                },
                "tombstone": tombstone,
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
        "removed": True,
        "itemId": item_id,
        "linkId": link_id,
        "tombstone": tombstone,
        "event": event,
    }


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
            _decorate_link_dict(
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
            )
            for r in rows
        ]
    finally:
        conn.close()


def start_item(
    *,
    item_id: str,
    agent_id: str | None = None,
    park_current: bool = False,
    park_current_item_id: str | None = None,
    actor: str = "user",
    actor_role: str | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """PM-only start with O12 one-active-ticket enforcement and optional parkCurrentItemId fence."""
    if not _is_pm_or_operator(actor, actor_role):
        conn = _connect_ui_cache_db()
        try:
            ensure_board_v2_schema(conn)
            target_agent = (agent_id or actor).strip()
            active = _find_active_in_progress_for_agent_conn(conn, target_agent)
        finally:
            conn.close()
        if active is not None:
            raise PmOnlyError(
                f'Refused: pause and start are PM-only; @{target_agent} is currently in progress on {active["ref"] or active["id"]} ("{active["title"]}").',
                conflict={
                    "itemId": active["id"],
                    "ref": active["ref"] or active["id"],
                    "title": active["title"],
                    "agentId": target_agent,
                },
            )
        raise PmOnlyError(f"Refused: pause and start are PM-only (caller @{actor}).")
    kwargs: dict[str, Any] = {
        "status": "in_progress",
        "actor": actor,
        "actor_role": actor_role or "pm",
        "park_current": park_current,
        "park_current_item_id": park_current_item_id,
    }
    if agent_id is not None and agent_id.strip():
        kwargs["owner"] = agent_id.strip()
    return update_item(item_id, **kwargs)


def pause_item(
    *,
    item_id: str,
    actor: str = "user",
    actor_role: str | None = None,
    reason: str = "",
) -> dict[str, Any]:
    """PM-only pause (O12)."""
    if not _is_pm_or_operator(actor, actor_role):
        raise PmOnlyError(f"Refused: pause and start are PM-only (caller @{actor}).")
    return update_item(
        item_id,
        status="paused",
        actor=actor,
        actor_role=actor_role or "pm",
        cause=reason or None,
    )


def _normalize_close_policy(raw: dict[str, Any] | None) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    ui_part = src.get("earlOnlyKinds")
    pm_allowed = src.get("pmAllowedKinds")
    pm_allowed = src.get("earlCanCloseAnything")
    return {
        "earlOnlyKinds": [str(x).strip().lower() for x in ui_part if str(x).strip()]
        if isinstance(ui_part, list)
        else list(DEFAULT_CLOSE_POLICY["earlOnlyKinds"]),
        "pmAllowedKinds": [str(x).strip().lower() for x in pm_allowed if str(x).strip()]
        if isinstance(pm_allowed, list)
        else list(DEFAULT_CLOSE_POLICY["pmAllowedKinds"]),
        "earlCanCloseAnything": bool(pm_allowed) if isinstance(pm_allowed, bool) else True,
    }


def get_close_policy(project_id: str | None = None) -> dict[str, Any]:
    scope = (project_id or "").strip()
    key = f"close_policy:{scope}"
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        row = conn.execute("SELECT value FROM board_meta WHERE key = ?", (key,)).fetchone()
        raw = json.loads(row[0]) if row and row[0] else None
        return {"projectId": scope, "policy": _normalize_close_policy(raw)}
    finally:
        conn.close()


def set_close_policy(
    *,
    project_id: str | None = None,
    policy: dict[str, Any],
    actor: str = "earl",
    actor_role: str | None = "operator",
) -> dict[str, Any]:
    if not _is_pm_or_operator(actor, actor_role):
        raise PmOnlyError("Refused: close policy updates require PM or operator authority.")
    scope = (project_id or "").strip()
    key = f"close_policy:{scope}"
    norm = _normalize_close_policy(policy)
    now = time.time()
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_meta (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            """,
            (key, json.dumps(norm, ensure_ascii=False), now),
        )
        ev = _stage_board_event(
            conn,
            event_type="close_policy.updated",
            item_id=f"project:{scope or '_'}",
            actor=actor,
            payload={"projectId": scope, "policy": norm, "actor": actor},
        )
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    return {"ok": True, "projectId": scope, "policy": norm, "event": ev}


def _allowed_closers_for_item(item: dict[str, Any], policy: dict[str, Any]) -> list[str]:
    subtype = str(item.get("subtype") or "").strip().lower()
    meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
    ui_part = str(meta.get("uiPart") or "").strip().lower()
    ui_part = set(policy.get("earlOnlyKinds") or [])
    pm_allowed = set(policy.get("pmAllowedKinds") or [])
    if ui_part in ("ui", "both") and "ui" in ui_part:
        return ["earl"]
    if subtype in ui_part:
        return ["earl"]
    if subtype in pm_allowed:
        return ["earl", "pm"] if policy.get("earlCanCloseAnything", True) else ["pm"]
    return ["earl", "pm"] if policy.get("earlCanCloseAnything", True) else ["earl"]


def close_item(
    *,
    item_id: str,
    actor: str = "earl",
    actor_role: str | None = "operator",
    reason: str = "",
    expected_updated_at: float | int | None = None,
    expected_project_id: str | None = None,
) -> dict[str, Any]:
    """Close an item atomically inside a single BEGIN IMMEDIATE transaction enforcing
    O10 (Ready-only), §3 close policy, and optional expectedUpdatedAt / expectedProjectId fences."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _ensure_board_item_from_canonical_conn(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        before = _row_to_item(conn, row)

        if expected_project_id is not None:
            actual_proj = str(before.get("projectId") or "")
            if actual_proj != str(expected_project_id or ""):
                raise StaleConflictError(
                    f"Target ticket project changed before close (item {item_id}).",
                    conflict={
                        "itemId": item_id,
                        "ref": before["ref"] or item_id,
                        "title": before["title"],
                        "projectId": actual_proj,
                    },
                )

        if expected_updated_at is not None:
            exp_val = float(expected_updated_at)
            # Accept either epoch seconds or epoch milliseconds from callers
            actual_sec = float(before["updatedAt"])
            actual_ms = int(round(actual_sec * 1000))
            matches_sec = abs(actual_sec - exp_val) <= 0.002
            matches_ms = abs(actual_ms - exp_val) <= 2.0
            # Also check canonical action_items.item_json.updatedAt if present
            canon_ms: float | None = None
            tbl = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_items'"
            ).fetchone()
            if tbl is not None:
                crow = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
                if crow and crow[0]:
                    try:
                        cobj = json.loads(crow[0])
                        if isinstance(cobj, dict) and isinstance(cobj.get("updatedAt"), (int, float)):
                            canon_ms = float(cobj["updatedAt"])
                    except ValueError:
                        pass
            matches_canon = canon_ms is not None and abs(canon_ms - exp_val) <= 2.0
            if not (matches_sec or matches_ms or matches_canon):
                raise StaleConflictError(
                    f"Target ticket was modified before close (item {item_id}).",
                    conflict={
                        "itemId": item_id,
                        "ref": before["ref"] or item_id,
                        "title": before["title"],
                        "updatedAt": actual_ms,
                    },
                )

        if before["status"] not in READY_STATUSES:
            raise NotReadyToCloseError(
                f'Refused: Close is only allowed on Ready items; {before["ref"] or item_id} is currently "{before["status"]}".'
            )

        scope = str(before.get("projectId") or "").strip()
        prow = conn.execute("SELECT value FROM board_meta WHERE key = ?", (f"close_policy:{scope}",)).fetchone()
        raw_policy = json.loads(prow[0]) if prow and prow[0] else None
        policy = _normalize_close_policy(raw_policy)
        allowed = _allowed_closers_for_item(before, policy)
        norm_role = (actor_role or "").strip().lower()
        norm_actor = (actor or "").strip().lower()
        is_operator = norm_role in ("earl", "owner", "operator", "user") or norm_actor in ("earl", "user")
        is_pm = norm_role == "pm" or norm_actor in ("trisha", "pm") or norm_actor.startswith("pm")
        if is_operator and "earl" in allowed:
            pass
        elif is_pm and "pm" in allowed:
            pass
        else:
            raise ClosePolicyRefusedError(
                f'Refused: close policy requires {" or ".join(allowed)} to close {before["ref"] or item_id}.',
                allowed_closers=allowed,
            )

        now = max(time.time(), float(before["updatedAt"]) + 0.001)
        now_ms = int(now * 1000)
        conn.execute(
            """
            UPDATE board_items
            SET status = 'done', status_changed_at = ?, completed_at = ?,
                revision = revision + 1, updated_at = ?
            WHERE id = ?
            """,
            (now, now, now, item_id),
        )
        _close_active_windows_for_item_conn(
            conn,
            item_id=item_id,
            ended_by=actor,
            end_reason="done",
            now_ms=now_ms,
        )
        _sync_canonical_action_item_conn(
            conn,
            item_id,
            status="done",
            now=now,
            completed_at=now,
        )
        after = _row_to_item(conn, _select_item_row(conn, item_id))
        canonical_item: dict[str, Any] | None = None
        tbl = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_items'"
        ).fetchone()
        if tbl is not None:
            crow = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
            if crow and crow[0]:
                try:
                    canonical_item = json.loads(crow[0])
                except ValueError:
                    canonical_item = None
        event = _stage_board_event(
            conn,
            event_type="item.status_changed",
            item_id=item_id,
            actor=actor,
            cause=reason or None,
            payload={
                "itemId": item_id,
                "itemRef": after["ref"] or item_id,
                "itemType": after["type"],
                "title": after["title"],
                "projectId": after["projectId"],
                "actor": actor,
                "before": {"status": before["status"], "owner": before["owner"]},
                "after": {"status": "done", "owner": after["owner"], "completedAt": after["completedAt"]},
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
    if canonical_item is not None:
        after["canonicalItem"] = canonical_item
    return after


def get_sync_config(plugin_id: str | None = None) -> dict[str, Any]:
    pid = (plugin_id or "lens.action-board").strip() or "lens.action-board"
    key = f"sync_config:{pid}"
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        row = conn.execute("SELECT value FROM board_meta WHERE key = ?", (key,)).fetchone()
        raw = json.loads(row[0]) if row and row[0] else {}
        mode = str(raw.get("mode") or "local_only")
        if mode not in VALID_SYNC_MODES:
            mode = "local_only"
        return {
            "ok": True,
            "pluginId": pid,
            "mode": mode,
            "lastSyncMs": raw.get("lastSyncMs"),
            "conflictsCount": int(raw.get("conflictsCount") or 0),
            "replicaStatus": raw.get("replicaStatus"),
        }
    finally:
        conn.close()


def set_sync_config(
    *,
    plugin_id: str | None = None,
    mode: str,
    actor: str = "earl",
    actor_role: str | None = "operator",
) -> dict[str, Any]:
    if not _is_pm_or_operator(actor, actor_role):
        raise PmOnlyError("Refused: sync configuration requires operator authority.")
    clean_mode = (mode or "").strip().lower()
    if clean_mode not in VALID_SYNC_MODES:
        raise ValueError(f"Invalid sync mode: {mode}. Must be one of: {', '.join(sorted(VALID_SYNC_MODES))}")
    pid = (plugin_id or "lens.action-board").strip() or "lens.action-board"
    key = f"sync_config:{pid}"
    now = time.time()
    payload = {"mode": clean_mode, "lastSyncMs": None, "conflictsCount": 0, "replicaStatus": None}
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_meta (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            """,
            (key, json.dumps(payload, ensure_ascii=False), now),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return {"ok": True, "pluginId": pid, **payload}


def request_ticket_switch(
    *,
    from_item_id: str,
    to_item_id: str,
    agent_id: str,
    reason: str = "",
    actor: str | None = None,
) -> dict[str, Any]:
    """Agent-side mid-ticket switch request event sent to the PM (O12); never mutates status."""
    conn = _connect_ui_cache_db()
    try:
        ensure_board_v2_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        from_row = _select_item_row(conn, from_item_id)
        to_row = _select_item_row(conn, to_item_id)
        if from_row is None:
            raise ValueError(f"Unknown board item: {from_item_id}")
        if to_row is None:
            raise ValueError(f"Unknown board item: {to_item_id}")
        from_item = _row_to_item(conn, from_row)
        to_item = _row_to_item(conn, to_row)
        eff_actor = (actor or agent_id or "agent").strip()
        payload = {
            "agentId": agent_id.strip(),
            "fromItemId": from_item["id"],
            "fromItemRef": from_item["ref"] or from_item["id"],
            "fromTitle": from_item["title"],
            "toItemId": to_item["id"],
            "toItemRef": to_item["ref"] or to_item["id"],
            "toTitle": to_item["title"],
            "reason": reason.strip(),
            "actor": eff_actor,
        }
        ev = _stage_board_event(
            conn,
            event_type="ticket.switch_requested",
            item_id=to_item["id"],
            actor=eff_actor,
            payload=payload,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()
    return {"requested": True, "event": ev, **payload}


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
        # O12: handing a ticket to review frees the agent's active slot automatically.
        _close_active_windows_for_item_conn(
            conn,
            item_id=item_id,
            ended_by=actor,
            end_reason="in_review",
            now_ms=int(now * 1000),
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
