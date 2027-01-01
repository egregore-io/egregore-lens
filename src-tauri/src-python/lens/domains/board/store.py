"""Action Board unified core item, link, review round, and event data layer.

- Only this Lens data layer opens ``ui-cache.sqlite3`` (via ``_connect_ui_cache_db``).
- Every write runs inside ``BEGIN IMMEDIATE``, records an append-only ``board_events`` row
  sharing the exact bus event ID/envelope, and stages onto ``lens.action-board/items``
  in the same transaction.
- Reviewer is NEVER a column on ``board_items``; it is projected from the active review
  round's ``reviewed_by`` link.
"""
from __future__ import annotations

import json
import logging
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Sequence

from lens.domains.projects import board_lane
from lens.stores.action_column_rules import OVERSIGHT_READY
from lens.stores.board_schema import (
    coerce_epoch_seconds,
    coerce_epoch_seconds_required,
    ensure_board_schema,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

_MENTION_RE = re.compile(r"(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})")
_TERMINAL_STATUSES = frozenset({"done", "dropped", "cancelled", "decided", "withdrawn"})
_VALID_TYPES = frozenset({"ticket", "idea", "decision"})
_PM_ROLES = frozenset({"pm", "owner", "operator", "user", "system"})
logger = logging.getLogger(__name__)
_PM_ACTORS = frozenset({"user", "operator", "system", "pm"})
_OPERATOR_ROLES = frozenset({"owner", "operator", "user"})
_OPERATOR_ACTORS = frozenset({"operator", "user"})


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


class InvalidCloseOutcomeError(ValueError):
    """Raised when close_item receives an invalid close outcome or non-terminal status."""

    code = "INVALID_INPUT"
    status_code = 400


READY_STATUSES = frozenset({"ready", OVERSIGHT_READY, "ready_for_pm"})
VALID_SYNC_MODES = frozenset({"local_only", "egregore_sync", "self_hosted"})
DEFAULT_CLOSE_POLICY: dict[str, Any] = {
    "oversightOnlyKinds": ["feature", "bug", "ui", "requested_by_operator"],
    "pmAllowedKinds": ["chore", "internal", "sub_task", "duplicate", "agent_bug_confirmed"],
    "operatorCanCloseAnything": True,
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


def _agent_identity_aliases_conn(
    conn: Any,
    agent_id: str,
    agent_name: str | None = None,
) -> list[str]:
    """Return candidate owner identifiers (durable ID + known name/label) for an agent."""
    candidates: list[str] = []
    for raw in (agent_id, agent_name or ""):
        clean = str(raw or "").strip()
        if clean and clean not in candidates:
            candidates.append(clean)
    if not candidates:
        return []
    # Also resolve label <-> target_id via project_runtime_links when present (alignment).
    try:
        has_links = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_runtime_links'"
            ).fetchone()
            is not None
        )
    except Exception:
        has_links = False
    if has_links:
        try:
            rows = conn.execute(
                "SELECT target_id, metadata_json FROM project_runtime_links"
            ).fetchall()
            lowered = {c.lower() for c in candidates}
            for target_id, meta_raw in rows:
                tid = str(target_id or "").strip()
                label = ""
                if meta_raw:
                    try:
                        meta = json.loads(meta_raw)
                        if isinstance(meta, dict):
                            label = str(meta.get("label") or meta.get("name") or "").strip()
                    except ValueError:
                        label = ""
                if tid and tid.lower() in lowered and label and label not in candidates:
                    candidates.append(label)
                elif label and label.lower() in lowered and tid and tid not in candidates:
                    candidates.append(tid)
        except Exception:
            pass
    return candidates


def resolve_active_ticket_at_conn(
    conn: Any,
    agent_id: str,
    timestamp_ms: int,
    *,
    agent_name: str | None = None,
) -> str | None:
    """Resolve an agent's ONE active in_progress ticket at ``timestamp_ms`` (§10.3 Priority 5, O12).

    Matches either durable ``agent_id`` or known ``agent_name`` alias, and NEVER guesses
    by ``updated_at`` when more than one ``in_progress`` item exists; ambiguous
    multi-active state returns ``None`` so the event routes to unattributed.
    """
    candidates = _agent_identity_aliases_conn(conn, agent_id, agent_name=agent_name)
    if not candidates:
        return None
    placeholders = ",".join("?" for _ in candidates)
    windows = conn.execute(
        f"""
        SELECT DISTINCT item_id FROM board_active_windows
        WHERE LOWER(agent_id) IN ({placeholders})
          AND started_at_ms <= ? AND (ended_at_ms IS NULL OR ended_at_ms >= ?)
        LIMIT 2
        """,
        (*[c.lower() for c in candidates], int(timestamp_ms), int(timestamp_ms)),
    ).fetchall()
    if len(windows) == 1:
        return str(windows[0][0])
    if len(windows) > 1:
        return None
    # Fallback for legacy items already in_progress before window tracking existed:
    # strictly require ONE in_progress item (never pick by updated_at).
    legacy = conn.execute(
        f"""
        SELECT DISTINCT id FROM board_items
        WHERE LOWER(owner) IN ({placeholders}) AND status = 'in_progress'
        LIMIT 2
        """,
        tuple(c.lower() for c in candidates),
    ).fetchall()
    return str(legacy[0][0]) if len(legacy) == 1 else None


def resolve_active_ticket_at(agent_id: str, timestamp_ms: int) -> str | None:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        return resolve_active_ticket_at_conn(conn, agent_id, timestamp_ms)
    finally:
        conn.close()


def resolve_item_id_by_ref_conn(conn: Any, ref_or_id: str) -> str | None:
    """Resolve a canonical ticket ref (e.g. ````) or item UUID to an existing board_items.id."""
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


def _hydrate_served_item_for_event(conn: Any, item_id: str) -> dict[str, Any] | None:
    """Hydrate one served ActionItem payload inside the open write transaction so
    live `lens.action-board/items` subscribers can patch the card in place with
    zero follow-up RPCs. Includes canonical boardLinks, linkedDocs, childIds,
    and boardSeq so live pushes never wipe link/order state."""
    try:
        from lens.domains.board.service import _max_board_seq, _project_lens_items_subset
        from lens.domains.projects.action_columns import ColumnsCache
        from lens.domains.projects.action_item_associations import attach_item_association_summaries
        from lens.domains.projects.action_item_updates import (
            batch_latest_assigned_at,
            batch_update_summaries,
            resolve_assigned_at,
        )
        from lens.domains.projects.action_items import served_item_from_row

        acols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
        has_last_seq = "last_seq" in acols
        row = conn.execute(
            f"SELECT item_json, ref_number{', last_seq' if has_last_seq else ''} FROM action_items WHERE id = ?",
            (item_id,),
        ).fetchone()
        if row is None:
            return None
        columns = ColumnsCache(conn)
        item = served_item_from_row(conn, (row[0], row[1]))
        latest, count = batch_update_summaries(conn, [item.id]).get(item.id, (None, 0))
        assigned_map = batch_latest_assigned_at(conn, [item.id])
        reviews = batch_project_active_reviews_conn(conn, [item.id])
        item = item.model_copy(
            update={
                "latestUpdate": latest,
                "updateCount": count,
                "assignedAt": resolve_assigned_at(item, assigned_map.get(item.id)),
                "activeReview": reviews.get(item.id),
                "boardSeq": _max_board_seq(row[2] if has_last_seq else None),
            }
        )
        item = attach_item_association_summaries(conn, columns, [item])[0]
        projected = _project_lens_items_subset(conn, [item], {item.id})
        for entry in projected:
            if entry.get("id") == item.id:
                return entry
        return item.model_dump(mode="json")
    except Exception:
        return None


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
    """Commit one append-only board_events row sharing the bus event ID & envelope."""
    from lens.bus import default_bus
    from lens.bus.envelope import actor as bus_actor
    from lens.bus.registry import BusRefused
    from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_agent_display_name

    effective_actor = actor
    effective_payload = payload
    if is_durable_agent_id(actor):
        proj_id = str(payload.get("projectId") or "").strip() or None
        resolved_actor = resolve_agent_display_name(conn, actor, project_id=proj_id)
        if resolved_actor != actor:
            effective_actor = resolved_actor
            if payload.get("actor") == actor:
                effective_payload = {**payload, "actor": resolved_actor, "actorId": actor}
            elif "actorId" not in payload:
                effective_payload = {**payload, "actorId": actor}

    now = time.time()
    at_iso = _now_iso()
    bus = default_bus()
    ev_id = _new_id("ev")
    seq = 0
    hlc = ""
    origin_dict: dict[str, Any] = {"actor": {"kind": "user", "id": effective_actor}}

    bus_payload = effective_payload
    if (
        not deleted
        and event_type in (
            "item.created",
            "item.updated",
            "item.status_changed",
            "item.assigned",
            "item.reassigned",
            "item.priority_changed",
            "item.planning_moved",
            "link.added",
            "link.removed",
        )
        and "item" not in effective_payload
    ):
        hydrated_item = _hydrate_served_item_for_event(conn, item_id)
        if hydrated_item is not None:
            bus_payload = {**effective_payload, "item": hydrated_item}

    if bus.registry.lane(board_lane.LANE) is not None:
        path = board_lane._db_path(conn)
        try:
            if path is not None and bus.bound_store(board_lane.LANE) != path:
                bus.bind_store(board_lane.LANE, path)
            env = bus.publish(
                board_lane.PUBLISHER,
                board_lane.LANE,
                event_type,
                bus_payload,
                key=f"item:{item_id}",
                actor=bus_actor("user", effective_actor or "system"),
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
            json.dumps(effective_payload, ensure_ascii=False),
            bus_message_id,
            now,
        ),
    )
    if seq > 0 and not deleted:
        conn.execute("UPDATE board_items SET last_seq = ? WHERE id = ?", (seq, item_id))

    if not deleted:
        try:
            from lens.domains.board import jira_sync

            if jira_sync.queue_item_push_conn(
                conn,
                item_id=item_id,
                event_type=event_type,
                actor=effective_actor,
                cause=cause,
            ):
                board_lane._local.jira_wake = True
        except Exception:
            logger.debug("jira outbound push enqueue skipped for %s", item_id, exc_info=True)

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
        "payload": effective_payload,
    }


def _batch_primary_aliases_conn(
    conn: Any,
    item_ids: Sequence[str] | None = None,
) -> dict[str, str]:
    """Fetch primary alias per item in O(1) SQL queries (parity with ``_primary_alias``)."""
    out: dict[str, str] = {}
    if item_ids is not None:
        unique = list(dict.fromkeys(str(i) for i in item_ids if i))
        if not unique:
            return out
        for offset in range(0, len(unique), 500):
            chunk = unique[offset : offset + 500]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"""
                SELECT item_id, alias
                FROM board_aliases
                WHERE item_id IN ({placeholders})
                ORDER BY is_primary DESC, created_at ASC
                """,
                chunk,
            ).fetchall()
            for iid, alias in rows:
                key = str(iid)
                if key not in out:
                    out[key] = str(alias)
        return out

    rows = conn.execute(
        "SELECT item_id, alias FROM board_aliases ORDER BY is_primary DESC, created_at ASC"
    ).fetchall()
    for iid, alias in rows:
        key = str(iid)
        if key not in out:
            out[key] = str(alias)
    return out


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
        WHERE from_id = ? AND kind = 'review_round' AND state != 'pruned'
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
            WHERE from_id = ? AND kind = 'reviewed_by' AND to_type IN ('agent', 'person')
              AND json_extract(metadata_json, '$.roundRef') = ?
            ORDER BY created_at DESC LIMIT 1
            """,
            (item_id, round_ref),
        ).fetchone()
        reviewer_id = str(rev_row[0]) if rev_row else (str(meta.get("reviewerId") or "") or None)

        verdict_row = conn.execute(
            """
            SELECT to_ref, metadata_json, created_at FROM board_links
            WHERE from_id = ? AND kind = 'verdict' AND to_type = 'verdict' AND state = 'active'
              AND json_extract(metadata_json, '$.roundRef') = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 1
            """,
            (item_id, round_ref),
        ).fetchone()
        verdict = None
        verdict_meta: dict[str, Any] = {}
        verdict_at = None
        if verdict_row:
            verdict_meta = json.loads(verdict_row[1]) if verdict_row[1] else {}
            verdict = str(verdict_meta.get("verdict") or verdict_row[0])
            verdict_at = coerce_epoch_seconds(verdict_row[2], default=None)

        raw_reason = verdict_meta.get("holdReason") or verdict_meta.get("reasonTag") or verdict_meta.get("reason")
        raw_tags = verdict_meta.get("holdReasons") or verdict_meta.get("tags")
        reason_tags: list[str] = []
        if isinstance(raw_tags, list):
            for tag in raw_tags:
                s = str(tag or "").strip()
                if s and len(s) <= 48 and s not in reason_tags:
                    reason_tags.append(s)
        if isinstance(raw_reason, str) and raw_reason.strip():
            s = raw_reason.strip()[:48]
            if s not in reason_tags:
                reason_tags.append(s)

        rounds.append(
            {
                "linkId": str(lnk_id),
                "roundRef": str(round_ref),
                "round": int(meta.get("round") or (len(rounds) + 1)),
                "pin": str(pin) if pin else (str(meta.get("pin") or "") or None),
                "reviewerId": reviewer_id,
                "verdict": verdict,
                "verdictActor": str(verdict_meta.get("actor") or "") or None,
                "verdictActorName": str(verdict_meta.get("actorName") or "") or None,
                "verdictAt": verdict_at,
                "changeLink": str(verdict_meta.get("changeLink") or "") or None,
                "holdReasons": reason_tags,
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
    return _project_active_review_from_rounds(rounds)


def _project_active_review_from_rounds(rounds: list[dict[str, Any]]) -> dict[str, Any]:
    hold_count = 0
    hold_reasons: list[str] = []
    last_verdict: dict[str, Any] | None = None
    for rnd in rounds:
        v = str(rnd.get("verdict") or "").strip().lower()
        if v:
            last_verdict = {
                "verdict": str(rnd["verdict"]),
                "roundRef": rnd["roundRef"],
                "actor": rnd.get("verdictActor") or rnd.get("reviewerId"),
                "actorName": rnd.get("verdictActorName"),
                "at": rnd.get("verdictAt") or rnd.get("updatedAt"),
                "body": str(rnd.get("body") or ""),
                "holdReasons": list(rnd.get("holdReasons") or []),
                "changeLink": rnd.get("changeLink"),
            }
        if v in ("hold", "held"):
            hold_count += 1
            for tag in rnd.get("holdReasons") or []:
                s = str(tag).strip()[:48]
                if s and s not in hold_reasons:
                    hold_reasons.append(s)
    active = [r for r in rounds if r["state"] == "active"]
    chosen = dict(active[-1] if active else rounds[-1])
    chosen["holdCount"] = hold_count
    chosen["holdReasons"] = hold_reasons
    chosen["lastVerdict"] = last_verdict
    return chosen


def batch_project_active_reviews_conn(
    conn: Any,
    item_ids: Sequence[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Project active review summaries for items in O(1) SQL passes (parity with
    ``project_active_review_conn`` without N+1 queries per ticket)."""
    rows: list[tuple[Any, ...]] = []
    try:
        if item_ids is not None:
            unique = list(dict.fromkeys(str(i) for i in item_ids if i))
            if not unique:
                return {}
            for offset in range(0, len(unique), 500):
                chunk = unique[offset : offset + 500]
                placeholders = ",".join("?" for _ in chunk)
                rows.extend(
                    conn.execute(
                        f"""
                        SELECT from_id, kind, id, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
                        FROM board_links
                        WHERE from_id IN ({placeholders})
                          AND kind IN ('review_round', 'reviewed_by', 'verdict')
                        ORDER BY created_at ASC, rowid ASC
                        """,
                        chunk,
                    ).fetchall()
                )
        else:
            rows = conn.execute(
                """
                SELECT from_id, kind, id, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
                FROM board_links
                WHERE kind IN ('review_round', 'reviewed_by', 'verdict')
                ORDER BY created_at ASC, rowid ASC
                """
            ).fetchall()
    except Exception as exc:
        logger.error("[board.reviews.batch_project_failed] batch_project_active_reviews_conn failed: %s", exc)
        return {}
    round_rows_by_item: dict[str, list[tuple[Any, ...]]] = {}
    reviewers: dict[tuple[str, str], str] = {}
    verdicts: dict[tuple[str, str], tuple[str, dict[str, Any], Any]] = {}

    for from_id, kind, lnk_id, to_type, to_ref, pin, state, meta_raw, created_at, updated_at in rows:
        iid = str(from_id)
        if kind == "review_round":
            if str(state) != "pruned":
                round_rows_by_item.setdefault(iid, []).append(
                    (lnk_id, to_ref, pin, state, meta_raw, created_at, updated_at)
                )
        elif kind == "reviewed_by" and to_type == "agent":
            meta = json.loads(meta_raw) if meta_raw else {}
            rref = meta.get("roundRef")
            if rref is not None:
                reviewers[(iid, str(rref))] = str(to_ref)
        elif kind == "verdict" and to_type == "verdict" and str(state) == "active":
            meta = json.loads(meta_raw) if meta_raw else {}
            rref = meta.get("roundRef")
            if rref is not None:
                verdicts[(iid, str(rref))] = (str(to_ref), meta, created_at)

    projected: dict[str, dict[str, Any]] = {}
    for iid, item_rounds in round_rows_by_item.items():
        rounds: list[dict[str, Any]] = []
        for lnk_id, round_ref, pin, state, meta_raw, created_at, updated_at in item_rounds:
            rref = str(round_ref)
            meta = json.loads(meta_raw) if meta_raw else {}
            reviewer_id = reviewers.get((iid, rref)) or (str(meta.get("reviewerId") or "") or None)
            v_entry = verdicts.get((iid, rref))
            verdict = None
            verdict_meta: dict[str, Any] = {}
            verdict_at = None
            if v_entry is not None:
                verdict_meta = v_entry[1]
                verdict = str(verdict_meta.get("verdict") or v_entry[0])
                verdict_at = coerce_epoch_seconds(v_entry[2], default=None)
            raw_reason = verdict_meta.get("holdReason") or verdict_meta.get("reasonTag") or verdict_meta.get("reason")
            raw_tags = verdict_meta.get("holdReasons") or verdict_meta.get("tags")
            reason_tags: list[str] = []
            if isinstance(raw_tags, list):
                for tag in raw_tags:
                    s = str(tag or "").strip()
                    if s and len(s) <= 48 and s not in reason_tags:
                        reason_tags.append(s)
            if isinstance(raw_reason, str) and raw_reason.strip():
                s = raw_reason.strip()[:48]
                if s not in reason_tags:
                    reason_tags.append(s)
            rounds.append(
                {
                    "linkId": str(lnk_id),
                    "roundRef": rref,
                    "round": int(meta.get("round") or (len(rounds) + 1)),
                    "pin": str(pin) if pin else (str(meta.get("pin") or "") or None),
                    "reviewerId": reviewer_id,
                    "verdict": verdict,
                    "verdictActor": str(verdict_meta.get("actor") or "") or None,
                    "verdictActorName": str(verdict_meta.get("actorName") or "") or None,
                    "verdictAt": verdict_at,
                    "changeLink": str(verdict_meta.get("changeLink") or "") or None,
                    "holdReasons": reason_tags,
                    "body": str(verdict_meta.get("body") or ""),
                    "receipt": verdict_meta.get("receipt"),
                    "repro": verdict_meta.get("repro"),
                    "state": str(state),
                    "createdAt": coerce_epoch_seconds_required(created_at, 0.0),
                    "updatedAt": coerce_epoch_seconds_required(updated_at, 0.0),
                }
            )
        if rounds:
            projected[iid] = _project_active_review_from_rounds(rounds)
    return projected


_DOC_LINK_KINDS = frozenset(
    {
        "documented_by",
        "documents",
        "rca",
        "brief",
        "spec",
        "plan",
        "report",
        "receipt",
        "research",
        "mockup",
        "design",
        "approved_mockup",
    }
)


def _project_item_links_conn(conn: Any, item_id: str) -> dict[str, Any]:
    out_rows = conn.execute(
        """
        SELECT id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
        FROM board_links
        WHERE from_id = ? AND state NOT IN ('removed', 'pruned')
        ORDER BY created_at ASC, id ASC
        """,
        (item_id,),
    ).fetchall()
    links: list[dict[str, Any]] = []
    child_ids: list[str] = []
    linked_docs: list[dict[str, Any]] = []
    parent_id: str | None = None
    for lid, kind, to_type, to_ref, to_ver, state, meta_json, c_at, u_at in out_rows:
        meta = {} if not meta_json or meta_json == "{}" else json.loads(meta_json)
        entry = {
            "id": str(lid),
            "fromId": item_id,
            "kind": str(kind),
            "toType": str(to_type),
            "toRef": str(to_ref),
            "toVersion": str(to_ver) if to_ver else None,
            "state": str(state),
            "origin": str(meta.get("origin") or "manual"),
            "metadata": meta,
            "createdAt": coerce_epoch_seconds_required(c_at, 0.0),
            "updatedAt": coerce_epoch_seconds_required(u_at, 0.0),
        }
        links.append(entry)
        k_low = str(kind).lower()
        if k_low == "parent_of" and str(to_type) == "item":
            child_ids.append(str(to_ref))
        elif k_low == "sub_task_of" and str(to_type) == "item" and parent_id is None:
            parent_id = str(to_ref)
        if k_low in _DOC_LINK_KINDS or str(to_type).lower() in ("doc", "file", "mockup", "document"):
            linked_docs.append(
                {
                    "linkId": str(lid),
                    "kind": str(kind),
                    "docKind": str(meta.get("docKind") or meta.get("doc_kind") or kind),
                    "path": str(to_ref),
                    "state": str(state),
                    "origin": str(meta.get("origin") or "manual"),
                }
            )
    in_parent_rows = conn.execute(
        """
        SELECT id, from_id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
        FROM board_links
        WHERE kind = 'parent_of' AND to_type = 'item' AND to_ref = ? AND state NOT IN ('removed', 'pruned')
        ORDER BY created_at DESC, id DESC
        """,
        (item_id,),
    ).fetchall()
    board_links: list[dict[str, Any]] = list(links)
    for lid, from_id, kind, to_type, to_ref, to_ver, state, meta_json, c_at, u_at in in_parent_rows:
        if parent_id is None:
            parent_id = str(from_id)
        meta = json.loads(meta_json) if meta_json else {}
        board_links.append(
            {
                "id": str(lid),
                "fromId": str(from_id),
                "kind": str(kind),
                "toType": str(to_type),
                "toRef": str(to_ref),
                "toVersion": str(to_ver) if to_ver else None,
                "state": str(state),
                "origin": str(meta.get("origin") or "manual"),
                "metadata": meta,
                "createdAt": coerce_epoch_seconds_required(c_at, 0.0),
                "updatedAt": coerce_epoch_seconds_required(u_at, 0.0),
            }
        )
    return {
        "links": links,
        "boardLinks": board_links,
        "parentId": parent_id,
        "childIds": child_ids,
        "linkedDocs": linked_docs,
    }


def _empty_link_projection() -> dict[str, Any]:
    return {
        "links": [],
        "boardLinks": [],
        "parentId": None,
        "childIds": [],
        "linkedDocs": [],
    }


def _batch_project_item_links_conn(
    conn: Any,
    item_ids: Sequence[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Batch-project outgoing + incoming parent_of links (parity with ``_project_item_links_conn``)."""
    out_rows: list[tuple[Any, ...]] = []
    in_parent_rows: list[tuple[Any, ...]] = []

    if item_ids is not None:
        unique = list(dict.fromkeys(str(i) for i in item_ids if i))
        if not unique:
            return {}
        for offset in range(0, len(unique), 500):
            chunk = unique[offset : offset + 500]
            placeholders = ",".join("?" for _ in chunk)
            out_rows.extend(
                conn.execute(
                    f"""
                    SELECT from_id, id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
                    FROM board_links
                    WHERE from_id IN ({placeholders}) AND state NOT IN ('removed', 'pruned')
                    ORDER BY created_at ASC, id ASC
                    """,
                    chunk,
                ).fetchall()
            )
            in_parent_rows.extend(
                conn.execute(
                    f"""
                    SELECT to_ref, id, from_id, kind, to_type, to_version, state, metadata_json, created_at, updated_at
                    FROM board_links
                    WHERE kind = 'parent_of' AND to_type = 'item' AND to_ref IN ({placeholders})
                      AND state NOT IN ('removed', 'pruned')
                    ORDER BY created_at DESC, id DESC
                    """,
                    chunk,
                ).fetchall()
            )
    else:
        out_rows = conn.execute(
            """
            SELECT from_id, id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
            FROM board_links
            WHERE state NOT IN ('removed', 'pruned')
            ORDER BY created_at ASC, id ASC
            """
        ).fetchall()
        in_parent_rows = conn.execute(
            """
            SELECT to_ref, id, from_id, kind, to_type, to_version, state, metadata_json, created_at, updated_at
            FROM board_links
            WHERE kind = 'parent_of' AND to_type = 'item' AND state NOT IN ('removed', 'pruned')
            ORDER BY created_at DESC, id DESC
            """
        ).fetchall()

    projected: dict[str, dict[str, Any]] = {}
    for from_id, lid, kind, to_type, to_ref, to_ver, state, meta_json, c_at, u_at in out_rows:
        iid = str(from_id)
        bucket = projected.get(iid)
        if bucket is None:
            bucket = _empty_link_projection()
            projected[iid] = bucket
        meta = {} if not meta_json or meta_json == "{}" else json.loads(meta_json)
        entry = {
            "id": str(lid),
            "fromId": iid,
            "kind": str(kind),
            "toType": str(to_type),
            "toRef": str(to_ref),
            "toVersion": str(to_ver) if to_ver else None,
            "state": str(state),
            "origin": str(meta.get("origin") or "manual"),
            "metadata": meta,
            "createdAt": coerce_epoch_seconds_required(c_at, 0.0),
            "updatedAt": coerce_epoch_seconds_required(u_at, 0.0),
        }
        bucket["links"].append(entry)
        bucket["boardLinks"].append(entry)
        k_low = str(kind).lower()
        if k_low == "parent_of" and str(to_type) == "item":
            bucket["childIds"].append(str(to_ref))
        elif k_low == "sub_task_of" and str(to_type) == "item" and bucket["parentId"] is None:
            bucket["parentId"] = str(to_ref)
        if k_low in _DOC_LINK_KINDS or str(to_type).lower() in ("doc", "file", "mockup", "document"):
            bucket["linkedDocs"].append(
                {
                    "linkId": str(lid),
                    "kind": str(kind),
                    "docKind": str(meta.get("docKind") or meta.get("doc_kind") or kind),
                    "path": str(to_ref),
                    "state": str(state),
                    "origin": str(meta.get("origin") or "manual"),
                }
            )

    for target_ref, lid, from_id, kind, to_type, to_ver, state, meta_json, c_at, u_at in in_parent_rows:
        iid = str(target_ref)
        bucket = projected.get(iid)
        if bucket is None:
            bucket = _empty_link_projection()
            projected[iid] = bucket
        if bucket["parentId"] is None:
            bucket["parentId"] = str(from_id)
        meta = {} if not meta_json or meta_json == "{}" else json.loads(meta_json)
        bucket["boardLinks"].append(
            {
                "id": str(lid),
                "fromId": str(from_id),
                "kind": str(kind),
                "toType": str(to_type),
                "toRef": iid,
                "toVersion": str(to_ver) if to_ver else None,
                "state": str(state),
                "origin": str(meta.get("origin") or "manual"),
                "metadata": meta,
                "createdAt": coerce_epoch_seconds_required(c_at, 0.0),
                "updatedAt": coerce_epoch_seconds_required(u_at, 0.0),
            }
        )
    return projected


def _row_to_item_with_maps(
    row: tuple[Any, ...],
    *,
    alias: str | None,
    active_review: dict[str, Any] | None,
    link_proj: dict[str, Any],
    planned_reviewer: tuple[str | None, str | None] = (None, None),
) -> dict[str, Any]:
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
    meta = json.loads(meta_json) if meta_json and meta_json != "{}" else {}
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
        "turnOverWhen": json.loads(tow_json) if tow_json and tow_json != "[]" else [],
        "labels": json.loads(labels_json) if labels_json and labels_json != "[]" else [],
        "metadata": meta,
        "sortOrder": meta.get("sortOrder") if isinstance(meta.get("sortOrder"), (int, float)) else None,
        "currentStep": meta.get("currentStep") if isinstance(meta.get("currentStep"), str) else None,
        "steps": meta.get("steps") if isinstance(meta.get("steps"), list) else [],
        "parentId": link_proj["parentId"],
        "childIds": link_proj["childIds"],
        "links": link_proj["links"],
        "boardLinks": link_proj["boardLinks"],
        "linkedDocs": link_proj["linkedDocs"],
        "decision": json.loads(dec_json) if dec_json and dec_json != "null" else None,
        "activeReview": active_review,
        "plannedReviewerId": planned_reviewer[0],
        "plannedReviewerSource": planned_reviewer[1],
        "statusChangedAt": coerce_epoch_seconds(status_changed_at, default=None),
        "completedAt": coerce_epoch_seconds(completed_at, default=None),
        "revision": int(revision),
        "lastSeq": int(last_seq) if last_seq is not None else None,
        "createdAt": coerce_epoch_seconds_required(created_at, 0.0),
        "updatedAt": coerce_epoch_seconds_required(updated_at, 0.0),
    }


def _rows_to_items_batch(
    conn: Any,
    rows: Sequence[tuple[Any, ...]],
    *,
    full_board: bool = False,
    active_reviews: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Materialize many ``board_items`` rows with O(1) SQL queries instead of N+1."""
    if not rows:
        return []
    item_ids = None if full_board else [str(r[0]) for r in rows]
    aliases = _batch_primary_aliases_conn(conn, item_ids)
    resolved_reviews = (
        active_reviews
        if active_reviews is not None
        else batch_project_active_reviews_conn(conn, item_ids)
    )
    links_by_item = _batch_project_item_links_conn(conn, item_ids)
    planned_meta = {
        str(r[0]): (str(r[9]).strip() if r[9] else None, str(r[7] or "").strip() or None)
        for r in rows
    }
    planned_map = batch_project_planned_reviewers_conn(conn, planned_meta)
    out: list[dict[str, Any]] = []
    for row in rows:
        iid = str(row[0])
        out.append(
            _row_to_item_with_maps(
                row,
                alias=aliases.get(iid),
                active_review=resolved_reviews.get(iid),
                link_proj=links_by_item.get(iid) or _empty_link_projection(),
                planned_reviewer=planned_map.get(iid, (None, None)),
            )
        )
    return out


def _row_to_item(conn: Any, row: tuple[Any, ...]) -> dict[str, Any]:
    item_id = str(row[0])
    pid = str(row[9]).strip() if row[9] else None
    owner_id = str(row[7] or "").strip() or None
    return _row_to_item_with_maps(
        row,
        alias=_primary_alias(conn, item_id),
        active_review=project_active_review_conn(conn, item_id),
        link_proj=_project_item_links_conn(conn, item_id),
        planned_reviewer=project_planned_reviewer_conn(conn, item_id, project_id=pid, owner_id=owner_id),
    )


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
        ensure_board_schema(conn)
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
        ensure_board_schema(conn)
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
        return _rows_to_items_batch(conn, rows, full_board=(not clauses))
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
    parent_id: str | None = None,
    links: list[dict[str, Any]] | None = None,
    item_id: str | None = None,
    actor: str = "user",
    validate_ticket: bool = False,
) -> dict[str, Any]:
    if item_type not in _VALID_TYPES:
        raise ValueError(f"Unsupported item type: {item_type}")
    clean_title = (title or "").strip()
    if not clean_title:
        raise ValueError("Item title is required")
    if item_type == "ticket":
        from lens.project_document_rules import require_message
        require_message("ticket", clean_title)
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
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM board_items WHERE id = ?", (eff_id,)).fetchone() is not None:
            raise ValueError(f"Item already exists: {eff_id}")
        clean_project_id = project_id.strip() if isinstance(project_id, str) and project_id.strip() else None
        if validate_ticket and item_type == "ticket":
            from lens.domains.projects.ticket_rules import named_project, required_type, require_shape

            metadata = dict(metadata or {})
            require_shape({"metadata": metadata}, ticket=True)
            subtype = required_type(subtype or metadata.get("ticketType"))
            metadata["ticketType"] = subtype
            if parent_id is not None:
                if not isinstance(parent_id, str) or not parent_id.strip():
                    raise ValueError("A non-empty parent ticket is required")
                parent = _select_item_row(conn, parent_id.strip())
                if parent is None:
                    raise ValueError("Parent ticket not found")
                story = _row_to_item(conn, parent)
                require_shape(story, ticket=True)
                if story["type"] != "ticket" or story["parentId"]:
                    raise ValueError("A subtask needs a top-level ticket as its parent")
                if project_id is None:
                    clean_project_id = story["projectId"]
            clean_project_id, _ = named_project(conn, clean_project_id)
            if parent_id and clean_project_id != story["projectId"]:
                raise ValueError("A subtask belongs to the same project as its parent")
        elif clean_project_id:
            from lens.domains.projects.project_scope import resolve_project_scope_detailed
            from lens.trace_context import emit_lens_nexus_event

            scope_res = resolve_project_scope_detailed(conn, clean_project_id)
            if scope_res.status == "ambiguous":
                raise ValueError(
                    f"ambiguous project name {clean_project_id!r}; specify canonical project id ({', '.join(scope_res.candidate_ids)})"
                )
            if scope_res.status == "name" and scope_res.canonical_id:
                emit_lens_nexus_event(
                    component="lens.board.store",
                    event="board.project_id_resolved_from_name",
                    level="warn",
                    outcome="resolved",
                    summary=f"Normalized board create project_id {clean_project_id!r} to {scope_res.canonical_id}",
                    data={
                        "item_id": eff_id,
                        "requested_project_id": clean_project_id,
                        "resolved_project_id": scope_res.canonical_id,
                        "project_name": scope_res.canonical_name or "",
                    },
                )
                clean_project_id = scope_res.canonical_id
        eff_meta = dict(metadata or {})
        clean_owner = owner.strip()
        if item_type == "ticket" and clean_project_id:
            explicit_reviewer = str(eff_meta.get("reviewerId") or "").strip()
            if not explicit_reviewer:
                from lens.domains.projects.role_policies import resolve_project_default_reviewer_conn

                default_rev = resolve_project_default_reviewer_conn(
                    conn, clean_project_id, builder_id=clean_owner
                )
                if default_rev:
                    eff_meta["reviewerId"] = default_rev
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
                clean_owner,
                required_role.strip().lower(),
                clean_project_id,
                track_id.strip() if isinstance(track_id, str) and track_id.strip() else None,
                json.dumps(norm_tow, ensure_ascii=False),
                json.dumps(labels or [], ensure_ascii=False),
                json.dumps(eff_meta, ensure_ascii=False),
                json.dumps(decision, ensure_ascii=False) if decision is not None else None,
                now,
                now,
                now,
            ),
        )
        alias = _ensure_alias(conn, eff_id, item_type, clean_project_id, now)
        for target_id in decides_item_ids or []:
            _insert_link_conn(
                conn,
                from_id=eff_id,
                kind="decides",
                to_type="item",
                to_ref=str(target_id),
                metadata={"origin": "manual"},
                now=now,
            )
        if isinstance(parent_id, str) and parent_id.strip():
            clean_parent = parent_id.strip()
            if conn.execute("SELECT 1 FROM board_items WHERE id = ?", (clean_parent,)).fetchone() is None:
                raise ValueError(f"Unknown parent item: {clean_parent}")
            _insert_link_conn(
                conn,
                from_id=clean_parent,
                kind="parent_of",
                to_type="item",
                to_ref=eff_id,
                metadata={"origin": "manual"},
                now=now,
            )
        for raw_link in links or []:
            if not isinstance(raw_link, dict):
                raise ValueError("Each link entry must be an object")
            l_kind = str(raw_link.get("kind") or "").strip()
            l_to_type = str(raw_link.get("toType") or raw_link.get("targetType") or raw_link.get("to_type") or "item").strip()
            l_to_ref = str(raw_link.get("toRef") or raw_link.get("targetId") or raw_link.get("to_ref") or "").strip()
            l_to_ver = raw_link.get("toVersion") or raw_link.get("to_version")
            l_meta = dict(raw_link.get("metadata") or {}) if isinstance(raw_link.get("metadata"), dict) else {}
            if "origin" not in l_meta:
                l_meta["origin"] = str(raw_link.get("origin") or "manual")
            if not l_kind or not l_to_ref:
                raise ValueError("Each link requires non-empty kind and toRef/targetId")
            _insert_link_conn(
                conn,
                from_id=eff_id,
                kind=l_kind,
                to_type=l_to_type,
                to_ref=l_to_ref,
                to_version=str(l_to_ver) if l_to_ver else None,
                metadata=l_meta,
                now=now,
            )
        if item_type in ("ticket", "idea") and (description or "").strip():
            from lens.domains.board.brief_links import sync_brief_links_conn

            sync_brief_links_conn(
                conn,
                item_id=eff_id,
                description=description or "",
                ref=alias,
                actor=actor,
                now=now,
            )
        if item_type == "ticket" and eff_status == "in_review":
            initial_rev = str(eff_meta.get("reviewerId") or "").strip() or None
            if initial_rev and clean_owner and initial_rev.lower() == clean_owner.lower():
                initial_rev = None
            if initial_rev:
                start_review_round_conn(
                    conn,
                    item_id=eff_id,
                    reviewer_id=initial_rev,
                    actor=actor,
                    status=eff_status,
                    allow_default=False,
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
    defer_discussion_close_ms: int | None = None,
) -> dict[str, Any]:
    conn = _connect_ui_cache_db()
    parked_item: dict[str, Any] | None = None
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _ensure_board_item_from_canonical_conn(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        before = _row_to_item(conn, row)
        now = max(time.time(), review_seconds(before["updatedAt"]) + 0.001)
        now_ms = int(now * 1000)

        new_title = title.strip() if title is not None else before["title"]
        if before["type"] == "ticket" and new_title != before["title"]:
            from lens.project_document_rules import require_message
            require_message("ticket", new_title)
        new_desc = description if description is not None else before["description"]
        new_status = status.strip() if status is not None else before["status"]
        new_priority = priority.strip().lower() if priority is not None else before["priority"]
        new_owner = owner.strip() if owner is not None else before["owner"]
        new_role = required_role.strip().lower() if required_role is not None else before["requiredRole"]
        new_project = before["projectId"] if project_id is ... else (project_id.strip() if isinstance(project_id, str) and project_id.strip() else None)
        if new_project:
            from lens.domains.projects.project_scope import resolve_project_scope_detailed
            from lens.trace_context import emit_lens_nexus_event

            scope_res = resolve_project_scope_detailed(conn, new_project)
            if scope_res.status == "ambiguous":
                raise ValueError(
                    f"ambiguous project name {new_project!r}; specify canonical project id ({', '.join(scope_res.candidate_ids)})"
                )
            if scope_res.status == "name" and scope_res.canonical_id:
                emit_lens_nexus_event(
                    component="lens.board.store",
                    event="board.project_id_resolved_from_name",
                    level="warn",
                    outcome="resolved",
                    summary=f"Normalized board update project_id {new_project!r} to {scope_res.canonical_id}",
                    data={
                        "item_id": item_id,
                        "requested_project_id": new_project,
                        "resolved_project_id": scope_res.canonical_id,
                        "project_name": scope_res.canonical_name or "",
                    },
                )
                new_project = scope_res.canonical_id
        if new_status != before["status"] or new_project != before["projectId"]:
            from lens.domains.projects.action_column_rules import ColumnsCache
            if ColumnsCache(conn).get(new_project or "").kind_of(new_status) == "done":
                require_checked_merge(conn, item_id)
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

        from lens.domains.comments import lifecycle as comment_lifecycle

        closed_discussions = comment_lifecycle.Closed()
        was_terminal = (
            comment_lifecycle.is_terminal(conn, "task", item_id)
            if comment_lifecycle.usable(conn)
            else False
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
        if new_status != before["status"] or new_project != before["projectId"]:
            comment_lifecycle.close_for_subject(
                conn,
                "task",
                item_id,
                was_terminal,
                closed_discussions,
                defer_ms=defer_discussion_close_ms,
            )
        if description is not None and before["type"] in ("ticket", "idea") and new_desc != before["description"]:
            from lens.domains.board.brief_links import sync_brief_links_conn

            sync_brief_links_conn(
                conn,
                item_id=item_id,
                description=new_desc,
                ref=before.get("ref"),
                actor=actor,
                now=now,
            )

        if before["type"] == "ticket" and new_owner and new_owner != before["owner"]:
            _recheck_active_review_for_owner_conn(
                conn,
                item_id=item_id,
                project_id=new_project,
                new_owner_id=new_owner,
                metadata=new_meta,
                actor=actor,
                status=new_status,
            )

        if new_status == "in_review" and before["status"] != "in_review" and before["type"] == "ticket":
            active_rev = project_active_review_conn(conn, item_id)
            if not active_rev or not active_rev.get("reviewerId") or active_rev.get("verdict"):
                default_rev = _default_reviewer_for_item_conn(
                    conn, item_id=item_id,
                    project_id=new_project,
                    owner_id=new_owner,
                    metadata=new_meta,
                )
                if default_rev:
                    start_review_round_conn(
                        conn,
                        item_id=item_id,
                        reviewer_id=default_rev,
                        pin=(active_rev or {}).get("pin"),
                        actor=actor,
                        status=new_status,
                        allow_default=False,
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
    if closed_discussions.revoked:
        from lens.domains.comments import capabilities as comment_capabilities

        comment_capabilities.tidy_credentials(closed_discussions.revoked)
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
    expected_project_id: str | None = None,
    expected_updated_at: Any = None,
    event_ts_ms: int | None = None,
    require_ticket: bool = False,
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
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        item_row = _select_item_row(conn, from_id)
        if item_row is None:
            raise ValueError(f"Unknown board item: {from_id}")
        item = _row_to_item(conn, item_row)
        if require_ticket:
            from lens.domains.projects.ticket_rules import require_shape
            require_shape(item, ticket=True)
            if item["type"] != "ticket":
                raise ValueError("A ticket is required to link work")
        if expected_project_id is not None:
            stored_proj = str(item.get("projectId") or "")
            if stored_proj != str(expected_project_id or ""):
                raise StaleConflictError(
                    f"Stale project scope on link_add for {from_id}",
                    conflict={
                        "itemId": from_id,
                        "expectedProjectId": str(expected_project_id or ""),
                        "actualProjectId": stored_proj,
                    },
                )
        if require_ticket and expected_updated_at is not None:
            # Ticket commands carry the version returned by ref_lookup. Its JSON
            # timestamp is in milliseconds, while the board has a separate clock.
            row = conn.execute(
                "SELECT json_extract(item_json, '$.updatedAt') FROM action_items WHERE id = ?",
                (from_id,),
            ).fetchone()
            actual = row[0] if row else None
            if expected_updated_at != actual:
                raise StaleConflictError(
                    f"Ticket changed before linking work for {from_id}. Reload and retry.",
                    conflict={"itemId": from_id, "expectedUpdatedAt": expected_updated_at,
                              "actualUpdatedAt": actual},
                )
        elif expected_updated_at is not None:
            exp_num = float(expected_updated_at)
            stored_s = float(item["updatedAt"])
            stored_ms = int(round(stored_s * 1000))
            legacy_ms: int | None = None
            try:
                lrow = conn.execute("SELECT updated_at FROM action_items WHERE id = ?", (from_id,)).fetchone()
                if lrow is not None and lrow[0] is not None:
                    legacy_ms = int(lrow[0])
            except Exception:
                legacy_ms = None
            matches_board = abs(exp_num - stored_ms) <= 1.0 or abs(exp_num - stored_s) <= 0.002
            matches_legacy = legacy_ms is not None and abs(exp_num - legacy_ms) <= 1.0
            if not matches_board and not matches_legacy:
                raise StaleConflictError(
                    f"Stale updatedAt on link_add for {from_id}",
                    conflict={
                        "itemId": from_id,
                        "expectedUpdatedAt": expected_updated_at,
                        "actualUpdatedAt": legacy_ms if legacy_ms is not None else stored_ms,
                    },
                )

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
            # Atomically serialize worktree add supersession check + added_at_ms high-water mark
            # with link upsert/insert inside this BEGIN IMMEDIATE transaction.
            worktree_lifecycle_updated = False
            if (
                clean_kind == "implemented_in"
                and clean_to_type == "worktree"
                and event_ts_ms is not None
            ):
                wt_ts = int(event_ts_ms)
                lc_row = conn.execute(
                    """
                    SELECT added_at_ms, removed_at_ms
                    FROM board_worktree_lifecycle
                    WHERE item_id = ? AND worktree = ?
                    LIMIT 1
                    """,
                    (from_id, clean_to_ref),
                ).fetchone()
                prev_added = int(lc_row[0]) if lc_row is not None else 0
                prev_removed = int(lc_row[1]) if lc_row is not None else 0
                if prev_removed >= wt_ts:
                    conn.rollback()
                    return {
                        "suppressed": True,
                        "superseded": True,
                        "fromId": from_id,
                        "kind": clean_kind,
                        "toType": clean_to_type,
                        "toRef": clean_to_ref,
                        "targetKey": _target_key(clean_to_type, clean_to_ref),
                    }
                if lc_row is None or wt_ts > prev_added:
                    conn.execute(
                        """
                        INSERT INTO board_worktree_lifecycle (item_id, worktree, added_at_ms, removed_at_ms)
                        VALUES (?, ?, ?, 0)
                        ON CONFLICT(item_id, worktree) DO UPDATE SET
                            added_at_ms = CASE
                                WHEN excluded.added_at_ms > board_worktree_lifecycle.added_at_ms
                                THEN excluded.added_at_ms
                                ELSE board_worktree_lifecycle.added_at_ms
                            END
                        """,
                        (from_id, clean_to_ref, wt_ts),
                    )
                    worktree_lifecycle_updated = True
            # Never override an existing active manual link; upsert active auto-link in place.
            existing = conn.execute(
                """
                SELECT id, to_version, metadata_json, created_at, updated_at
                FROM board_links
                WHERE from_id = ? AND kind = ? AND to_type = ? AND to_ref = ? AND state = 'active'
                LIMIT 1
                """,
                (from_id, clean_kind, clean_to_type, clean_to_ref),
            ).fetchone()
            if existing is not None:
                ex_id, ex_ver, ex_meta_raw, ex_created, ex_updated = existing
                ex_meta = json.loads(ex_meta_raw) if ex_meta_raw else {}
                if str(ex_meta.get("origin") or "manual") == "manual":
                    if worktree_lifecycle_updated:
                        conn.commit()
                    else:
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
                            "updatedAt": coerce_epoch_seconds_required(ex_updated, 0.0),
                            "preservedManual": True,
                        }
                    )
                updated_meta = dict(ex_meta)
                updated_meta.update(merged_meta)
                new_ver = to_version.strip() if isinstance(to_version, str) and to_version.strip() else ex_ver
                if new_ver == ex_ver and updated_meta == ex_meta:
                    if worktree_lifecycle_updated:
                        conn.commit()
                    else:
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
                            "updatedAt": coerce_epoch_seconds_required(ex_updated, 0.0),
                            "unchanged": True,
                        }
                    )
                now = time.time()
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
            # Upsert an existing active link with matching (from_id, kind, to_type, to_ref[, to_version])
            # in place (e.g. promoting an unapproved mockup link to approved=true without duplicates).
            clean_ver = to_version.strip() if isinstance(to_version, str) and to_version.strip() else None
            if clean_ver is not None:
                existing_manual = conn.execute(
                    """
                    SELECT id, to_version, metadata_json, created_at, updated_at
                    FROM board_links
                    WHERE from_id = ? AND kind = ? AND to_type = ? AND to_ref = ?
                      AND (to_version = ? OR to_version IS NULL) AND state = 'active'
                    ORDER BY updated_at DESC LIMIT 1
                    """,
                    (from_id, clean_kind, clean_to_type, clean_to_ref, clean_ver),
                ).fetchone()
            else:
                existing_manual = conn.execute(
                    """
                    SELECT id, to_version, metadata_json, created_at, updated_at
                    FROM board_links
                    WHERE from_id = ? AND kind = ? AND to_type = ? AND to_ref = ? AND state = 'active'
                    ORDER BY updated_at DESC LIMIT 1
                    """,
                    (from_id, clean_kind, clean_to_type, clean_to_ref),
                ).fetchone()
            if existing_manual is not None:
                ex_id, ex_ver, ex_meta_raw, ex_created, ex_updated = existing_manual
                ex_meta = json.loads(ex_meta_raw) if ex_meta_raw else {}
                updated_meta = dict(ex_meta)
                updated_meta.update(merged_meta)
                new_ver = clean_ver if clean_ver is not None else ex_ver
                if new_ver == ex_ver and updated_meta == ex_meta:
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
                            "updatedAt": coerce_epoch_seconds_required(ex_updated, 0.0),
                            "unchanged": True,
                        }
                    )
                now = time.time()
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
        ensure_board_schema(conn)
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
        ensure_board_schema(conn)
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
            ensure_board_schema(conn)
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
    operator_only = src.get("oversightOnlyKinds")
    pm_allowed = src.get("pmAllowedKinds")
    operator_any = src.get("operatorCanCloseAnything")
    return {
        "oversightOnlyKinds": [str(x).strip().lower() for x in operator_only if str(x).strip()]
        if isinstance(operator_only, list)
        else list(DEFAULT_CLOSE_POLICY["oversightOnlyKinds"]),
        "pmAllowedKinds": [str(x).strip().lower() for x in pm_allowed if str(x).strip()]
        if isinstance(pm_allowed, list)
        else list(DEFAULT_CLOSE_POLICY["pmAllowedKinds"]),
        "operatorCanCloseAnything": bool(operator_any) if isinstance(operator_any, bool) else True,
    }


def get_close_policy(project_id: str | None = None) -> dict[str, Any]:
    scope = (project_id or "").strip()
    key = f"close_policy:{scope}"
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        row = conn.execute("SELECT value FROM board_meta WHERE key = ?", (key,)).fetchone()
        raw = json.loads(row[0]) if row and row[0] else None
        return {"projectId": scope, "policy": _normalize_close_policy(raw)}
    finally:
        conn.close()


def set_close_policy(
    *,
    project_id: str | None = None,
    policy: dict[str, Any],
    actor: str = "operator",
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
        ensure_board_schema(conn)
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
    operator_only = set(policy.get("oversightOnlyKinds") or [])
    pm_allowed = set(policy.get("pmAllowedKinds") or [])
    if ui_part in ("ui", "both") and "ui" in operator_only:
        return ["operator"]
    if subtype in operator_only:
        return ["operator"]
    if subtype in pm_allowed:
        return ["operator", "pm"] if policy.get("operatorCanCloseAnything", True) else ["pm"]
    return ["operator", "pm"] if policy.get("operatorCanCloseAnything", True) else ["operator"]


def _classify_close_caller(actor: str, actor_role: str | None) -> tuple[bool, bool]:
    """Return ``(is_operator, is_pm)``, honoring an explicit ``actor_role`` first."""
    norm_role = (actor_role or "").strip().lower()
    norm_actor = (actor or "").strip().lower()
    if norm_role:
        if norm_role in _OPERATOR_ROLES:
            return True, False
        if norm_role == "pm":
            return False, True
        return False, False
    if norm_actor in _OPERATOR_ACTORS:
        return True, False
    if norm_actor.startswith("pm"):
        return False, True
    return False, False


def _resolve_close_target_conn(
    conn: Any,
    scope: str,
    *,
    outcome: str | None = None,
    status: str | None = None,
) -> tuple[str, str]:
    """Resolve ``(target_status, target_kind)`` where ``target_kind`` is ``'done'`` or ``'dropped'``."""
    from lens.stores.action_column_rules import _built_ins, read_scope_columns

    has_cols_tbl = (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_columns'"
        ).fetchone()
        is not None
    )
    scope_cols = read_scope_columns(conn, scope) if has_cols_tbl else _built_ins(scope)

    raw_outcome = (outcome or "").strip().lower()
    raw_status = (status or "").strip()

    want_kind: str | None = None
    if raw_outcome:
        if raw_outcome == "done":
            want_kind = "done"
        elif raw_outcome in ("abandoned", "dropped", "cancelled"):
            want_kind = "dropped"
        else:
            raise InvalidCloseOutcomeError(
                f"Invalid close outcome {outcome!r}; expected 'done' or 'abandoned'."
            )

    if raw_status:
        col = scope_cols.get(raw_status)
        if col is not None:
            if col.kind not in ("done", "dropped"):
                raise InvalidCloseOutcomeError(
                    f"Status {raw_status!r} is not a terminal close column (kind={col.kind!r})."
                )
            if want_kind is not None and col.kind != want_kind:
                raise InvalidCloseOutcomeError(
                    f"Status {raw_status!r} has kind {col.kind!r}, which conflicts with outcome {outcome!r}."
                )
            return col.id, col.kind
        low_status = raw_status.lower()
        if low_status == "done":
            if want_kind == "dropped":
                raise InvalidCloseOutcomeError(
                    f"Status {raw_status!r} conflicts with outcome {outcome!r}."
                )
            return "done", "done"
        if low_status in ("abandoned", "dropped", "cancelled"):
            if want_kind == "done":
                raise InvalidCloseOutcomeError(
                    f"Status {raw_status!r} conflicts with outcome {outcome!r}."
                )
            want_kind = "dropped"
        else:
            raise InvalidCloseOutcomeError(
                f"Unknown or non-terminal close status {raw_status!r}."
            )

    if want_kind is None or want_kind == "done":
        return "done", "done"

    dropped_col = next((c for c in scope_cols.columns if c.kind == "dropped"), None)
    return (dropped_col.id if dropped_col is not None else "cancelled"), "dropped"


def _sanitize_close_note(reason: str) -> str:
    cleaned = re.sub(r"[\r\n\t]+", " ", reason or "")
    cleaned = re.sub(r"[\x00-\x1f\x7f]", "", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned[:500]


def close_item(
    *,
    item_id: str,
    actor: str = "operator",
    actor_role: str | None = "operator",
    reason: str = "",
    outcome: str | None = None,
    status: str | None = None,
    expected_updated_at: float | int | None = None,
    expected_project_id: str | None = None,
    defer_discussion_close_ms: int | None = None,
) -> dict[str, Any]:
    """Close or abandon an item atomically inside a single BEGIN IMMEDIATE transaction.

    - Server-side caller authorization: the human operator (Operator) may close or
      abandon any ticket from any status (operator override).
    - Non-operators (PM and agents) still enforce O10 (Ready-only) and §3 project
      close policy.
    - Optional ``expectedUpdatedAt`` / ``expectedProjectId`` fences are enforced
      for all callers.
    """
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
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

        scope = str(before.get("projectId") or "").strip()
        target_status, target_kind = _resolve_close_target_conn(
            conn,
            scope,
            outcome=outcome,
            status=status,
        )
        if target_kind == "done":
            require_checked_merge(conn, item_id)
        is_operator, is_pm = _classify_close_caller(actor, actor_role)
        operator_override = False

        if is_operator:
            operator_override = before["status"] not in READY_STATUSES
        else:
            if before["status"] not in READY_STATUSES:
                raise NotReadyToCloseError(
                    f'Refused: Close is only allowed on Ready items; {before["ref"] or item_id} is currently "{before["status"]}".'
                )
            prow = conn.execute("SELECT value FROM board_meta WHERE key = ?", (f"close_policy:{scope}",)).fetchone()
            raw_policy = json.loads(prow[0]) if prow and prow[0] else None
            policy = _normalize_close_policy(raw_policy)
            allowed = _allowed_closers_for_item(before, policy)
            if is_pm and "pm" in allowed:
                pass
            else:
                raise ClosePolicyRefusedError(
                    f'Refused: close policy requires {" or ".join(allowed)} to close {before["ref"] or item_id}.',
                    allowed_closers=allowed,
                )

        from lens.domains.comments import lifecycle as comment_lifecycle

        closed_discussions = comment_lifecycle.Closed()
        was_terminal = (
            comment_lifecycle.is_terminal(conn, "task", item_id)
            if comment_lifecycle.usable(conn)
            else False
        )
        now = max(time.time(), float(before["updatedAt"]) + 0.001)
        now_ms = int(now * 1000)
        completed_val = now if target_kind == "done" else None
        conn.execute(
            """
            UPDATE board_items
            SET status = ?, status_changed_at = ?, completed_at = ?,
                revision = revision + 1, updated_at = ?
            WHERE id = ?
            """,
            (target_status, now, completed_val, now, item_id),
        )
        _close_active_windows_for_item_conn(
            conn,
            item_id=item_id,
            ended_by=actor,
            end_reason=target_status,
            now_ms=now_ms,
        )
        _sync_canonical_action_item_conn(
            conn,
            item_id,
            status=target_status,
            now=now,
            completed_at=completed_val,
        )
        comment_lifecycle.close_for_subject(
            conn,
            "task",
            item_id,
            was_terminal,
            closed_discussions,
            defer_ms=defer_discussion_close_ms,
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
                upd_tbl = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_item_updates'"
                ).fetchone()
                if upd_tbl is not None:
                    from lens.domains.projects.action_item_updates import (
                        batch_update_summaries,
                        insert_update,
                        record_auto_updates,
                    )

                    record_auto_updates(
                        conn,
                        item_id=item_id,
                        old_status=str(before["status"]),
                        new_status=target_status,
                        old_assignee_id=str(before.get("owner") or ""),
                        new_assignee_id=str(after.get("owner") or ""),
                        now_s=now,
                        author=actor or "user",
                    )
                    clean_note = _sanitize_close_note(reason)
                    if clean_note:
                        insert_update(
                            conn,
                            item_id=item_id,
                            kind="note",
                            body=clean_note,
                            author=actor or "user",
                            source="ui",
                            now_s=now,
                        )
                    if isinstance(canonical_item, dict):
                        latest, count = batch_update_summaries(conn, [item_id]).get(item_id, (None, 0))
                        canonical_item["latestUpdate"] = (
                            latest.model_dump(mode="json") if latest is not None else None
                        )
                        canonical_item["updateCount"] = count
        resolved_outcome = "done" if target_kind == "done" else "abandoned"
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
                "outcome": resolved_outcome,
                "operatorOverride": operator_override,
                "before": {"status": before["status"], "owner": before["owner"]},
                "after": {
                    "status": target_status,
                    "owner": after["owner"],
                    "completedAt": after["completedAt"],
                },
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
    if closed_discussions.revoked:
        from lens.domains.comments import capabilities as comment_capabilities

        comment_capabilities.tidy_credentials(closed_discussions.revoked)
    after["event"] = event
    if canonical_item is not None:
        after["canonicalItem"] = canonical_item
    return after


def get_sync_config(plugin_id: str | None = None) -> dict[str, Any]:
    pid = (plugin_id or "lens.action-board").strip() or "lens.action-board"
    key = f"sync_config:{pid}"
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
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
    actor: str = "operator",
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
        ensure_board_schema(conn)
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
        ensure_board_schema(conn)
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


def review_seconds(value):
    # Legacy action_items mirrors can contain epoch milliseconds.
    return value / 1000 if value >= 1_000_000_000_000 else value


def latest_check(conn, item_id, actions):
    row = conn.execute(
        "SELECT json_extract(payload_json, '$.doneCheck') FROM board_events "
        "WHERE item_key=? AND json_extract(payload_json, '$.doneCheck.action') "
        "IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC LIMIT 1",
        (item_id, json.dumps(actions)),
    ).fetchone()
    return json.loads(row[0]) if row else None


def require_checked_merge(conn, item_id):
    if not latest_check(conn, item_id, ["ask", "yes"]):
        return
    check = latest_check(conn, item_id, ["ask", "yes", "no", "reject", "pass", "merge"])
    if not check:
        return
    review = project_active_review_conn(conn, item_id)
    if not (review and review["state"] == "active" and review["verdict"] == "PASS"
            and check["action"] == "merge" and check.get("mergeCommit")
            and review["roundRef"] == check["roundRef"]):
        raise ValueError("Done-check requires a recorded PASS and merge confirmation")


def is_person(actor_id: str | None) -> bool:
    """Whether an id means the person who uses Lens and not an agent."""
    from lens.domains.projects.needs_badge import PERSON_ASSIGNEES
    return (actor_id or "").strip().lower() in PERSON_ASSIGNEES


def _default_reviewer_for_item_conn(
    conn: Any,
    *,
    item_id: str,
    project_id: str | None,
    owner_id: str | None,
    metadata: dict[str, Any] | None,
) -> str | None:
    """Resolve the default reviewer for an item entering review without an explicit reviewer.

    Prefer the planned ticket link, then a pre-filled metadata reviewerId, then the project's
    policy reviewer. Never return the item's builder.
    """
    planned = get_planned_reviewer_conn(conn, item_id)
    if planned:
        return None if same_actor_conn(conn, project_id, planned, owner_id) else planned
    clean_owner = str(owner_id or "").strip().lower()
    meta_rev = str((metadata or {}).get("reviewerId") or "").strip()
    if meta_rev:
        if not clean_owner or meta_rev.lower() != clean_owner:
            return meta_rev
        return None
    from lens.domains.projects.role_policies import resolve_project_default_reviewer_conn

    return resolve_project_default_reviewer_conn(conn, project_id, builder_id=owner_id)


def _recheck_active_review_for_owner_conn(
    conn: Any,
    *,
    item_id: str,
    project_id: str | None,
    new_owner_id: str | None,
    metadata: dict[str, Any] | None,
    actor: str,
    status: str,
) -> bool:
    """Ensure changing a ticket's owner never leaves an active review round assigned to that builder."""
    clean_owner = str(new_owner_id or "").strip()
    if not clean_owner or is_person(clean_owner):
        return False
    active = project_active_review_conn(conn, item_id)
    if not active or active.get("verdict"):
        return False
    active_reviewer = str(active.get("reviewerId") or "").strip()
    if not active_reviewer or active_reviewer.lower() != clean_owner.lower():
        return False
    from lens.domains.projects.role_policies import resolve_project_default_reviewer_conn

    replacement = resolve_project_default_reviewer_conn(conn, project_id, builder_id=clean_owner)
    if replacement and replacement.strip().lower() == clean_owner.lower():
        replacement = None
    start_review_round_conn(
        conn,
        item_id=item_id,
        reviewer_id=replacement,
        pin=active.get("pin"),
        actor=actor,
        status=status,
        allow_default=False,
    )
    return True


def same_actor_conn(conn: Any, project_id: str | None, left: str | None, right: str | None) -> bool:
    """True when ``left`` and ``right`` name the same person or agent."""
    a = str(left or "").strip()
    b = str(right or "").strip()
    if not a or not b:
        return False
    if a == b:
        return True
    if is_person(a) or is_person(b):
        return is_person(a) and is_person(b)
    if a.casefold() == b.casefold():
        return True
    try:
        from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_agent_display_name

        if is_durable_agent_id(a) and is_durable_agent_id(b):
            return False
        la = resolve_agent_display_name(conn, a, project_id=project_id or None)
        lb = resolve_agent_display_name(conn, b, project_id=project_id or None)
        if la and lb and la.casefold() == lb.casefold():
            return True
    except Exception:
        pass
    return False


def get_planned_reviewer_conn(conn: Any, item_id: str) -> str | None:
    """Return the ticket's standing planned reviewer from its active ``reviewed_by`` link (without ``roundRef``)."""
    row = conn.execute(
        """
        SELECT to_ref FROM board_links
        WHERE from_id = ? AND kind = 'reviewed_by' AND state = 'active'
          AND to_type IN ('agent', 'person')
          AND json_extract(metadata_json, '$.roundRef') IS NULL
        ORDER BY created_at DESC, rowid DESC LIMIT 1
        """,
        (item_id,),
    ).fetchone()
    if not row or not row[0]:
        return None
    clean = str(row[0]).strip()
    return clean or None


def set_planned_reviewer_conn(
    conn: Any,
    *,
    item_id: str,
    reviewer_id: str,
    actor: str = "user",
) -> bool:
    """Set or clear a ticket's standing planned reviewer via a ``reviewed_by`` link (no ``roundRef``).
    Returns True when the stored planned reviewer link changed."""
    clean = str(reviewer_id or "").strip()
    if is_person(clean):
        clean = "you"
    existing_rows = conn.execute(
        """
        SELECT id, to_ref FROM board_links
        WHERE from_id = ? AND kind = 'reviewed_by' AND state = 'active'
          AND json_extract(metadata_json, '$.roundRef') IS NULL
        ORDER BY created_at DESC, rowid DESC
        """,
        (item_id,),
    ).fetchall()
    if clean and len(existing_rows) == 1 and str(existing_rows[0][1] or "").strip() == clean:
        return False
    if not clean and not existing_rows:
        return False
    now = time.time()
    next_old_state = "superseded" if clean else "removed"
    for (link_id, _old_ref) in existing_rows:
        conn.execute(
            "UPDATE board_links SET state = ?, updated_at = ? WHERE id = ?",
            (next_old_state, now, str(link_id)),
        )
    if clean:
        _insert_link_conn(
            conn,
            from_id=item_id,
            kind="reviewed_by",
            to_type="person" if is_person(clean) else "agent",
            to_ref=clean,
            to_version=None,
            metadata={"planned": True, "origin": "manual", "actor": actor},
            now=now,
        )
    return True


def resolve_planned_reviewer_conn(
    conn: Any,
    item_id: str,
    *,
    project_id: str | None = None,
    owner_id: str | None = None,
) -> dict[str, Any]:
    """Resolve who will review ``item_id`` before review: explicit ticket link first,
    otherwise the project's ``reviewer``. Reports whether that reviewer is the builder."""
    from lens.domains.projects import role_policies

    ticket_rev = get_planned_reviewer_conn(conn, item_id)
    proj_rev: str | None = None
    if project_id:
        proj_rev = role_policies.resolve_project_default_reviewer_conn(conn, project_id)
    effective = ticket_rev or proj_rev
    source = "ticket" if ticket_rev else ("project" if proj_rev else None)
    same_as_builder = bool(
        effective
        and owner_id
        and same_actor_conn(conn, project_id, effective, owner_id)
    )
    return {
        "reviewerId": effective,
        "source": source,
        "ticketReviewerId": ticket_rev,
        "projectReviewerId": proj_rev,
        "sameAsBuilder": same_as_builder,
    }


def project_planned_reviewer_conn(
    conn: Any,
    item_id: str,
    *,
    project_id: str | None = None,
    owner_id: str | None = None,
) -> tuple[str | None, str | None]:
    """Return ``(plannedReviewerId, plannedReviewerSource)`` safe to show before review
    (never returns the ticket's own builder)."""
    res = resolve_planned_reviewer_conn(conn, item_id, project_id=project_id, owner_id=owner_id)
    if not res["reviewerId"] or res["sameAsBuilder"]:
        return None, None
    return res["reviewerId"], res["source"]


def batch_project_planned_reviewers_conn(
    conn: Any,
    items_meta: dict[str, tuple[str | None, str | None]],
) -> dict[str, tuple[str, str]]:
    """Batch-project ``{item_id: (plannedReviewerId, source)}`` for a board page."""
    if not items_meta:
        return {}
    from lens.domains.projects import role_policies

    item_ids = list(items_meta.keys())
    ticket_planned: dict[str, str] = {}
    for offset in range(0, len(item_ids), 500):
        chunk = item_ids[offset : offset + 500]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"""
            SELECT from_id, to_ref FROM board_links
            WHERE from_id IN ({placeholders})
              AND kind = 'reviewed_by' AND state = 'active'
              AND to_type IN ('agent', 'person')
              AND json_extract(metadata_json, '$.roundRef') IS NULL
            ORDER BY created_at DESC, rowid DESC
            """,
            chunk,
        ).fetchall()
        for from_id, to_ref in rows:
            fid = str(from_id)
            clean = str(to_ref or "").strip()
            if fid and clean and fid not in ticket_planned:
                ticket_planned[fid] = clean

    project_ids = {str(pid).strip() for pid, _ in items_meta.values() if str(pid or "").strip()}
    project_defaults = role_policies.batch_default_reviewers_conn(conn, project_ids)

    out: dict[str, tuple[str, str]] = {}
    conflicts = {}
    for iid, (pid, owner_id) in items_meta.items():
        ticket_rev = ticket_planned.get(iid)
        proj_rev = project_defaults.get(str(pid).strip()) if pid else None
        effective = ticket_rev or proj_rev
        if not effective:
            continue
        source = "ticket" if ticket_rev else "project"
        pair = (pid, effective, owner_id)
        if pair not in conflicts:
            conflicts[pair] = same_actor_conn(conn, *pair)
        if conflicts[pair]:
            continue
        out[iid] = (effective, source)
    return out


def ask_reviewer_conn(conn: Any, *, item_id: str, reviewer_id: str, actor: str, status: str) -> None:
    """Writes down who is asked to review a ticket. Somebody else, or nobody, starts a round of its own,
    so what was asked before stays to be read."""
    active = project_active_review_conn(conn, item_id)
    if ((active or {}).get("reviewerId") or "") != reviewer_id or (active or {}).get("verdict"):
        start_review_round_conn(
            conn,
            item_id=item_id,
            reviewer_id=reviewer_id or None,
            pin=(active or {}).get("pin"),
            actor=actor,
            status=status,
            allow_default=False,
        )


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
    from lens.domains.projects.action_items import _write_transaction
    with _write_transaction() as conn:
        ensure_board_schema(conn)
        return start_review_round_conn(
            conn, item_id=item_id, reviewer_id=reviewer_id, pin=pin, actor=actor,
        )


def start_review_round_conn(
    conn: Any,
    *,
    item_id: str,
    reviewer_id: str | None = None,
    pin: str | None = None,
    actor: str = "user",
    status: str = "in_review",
    extra_metadata: dict[str, Any] | None = None,
    allow_default: bool = True,
) -> dict[str, Any]:
    """``status``: the board's own column for review, when it is not the standard one."""
    row = _select_item_row(conn, item_id)
    if row is None:
        raise ValueError(f"Unknown board item: {item_id}")
    before = _row_to_item(conn, row)
    now = max(time.time(), review_seconds(before["updatedAt"]) + 0.001)
    if reviewer_id is None and allow_default and before.get("type") == "ticket":
        reviewer_id = _default_reviewer_for_item_conn(
            conn, item_id=item_id,
            project_id=before.get("projectId"),
            owner_id=before.get("owner"),
            metadata=before.get("metadata"),
        )

    prior_rounds = list_review_rounds_conn(conn, item_id)
    next_round_num = (prior_rounds[-1]["round"] + 1) if prior_rounds else 1
    round_ref = f"{item_id}:r{next_round_num}"

    # Mark prior active review_round links superseded (their reviewed_by & verdict links remain intact).
    conn.execute(
        "UPDATE board_links SET state = 'superseded', updated_at = ? WHERE from_id = ? AND kind = 'review_round' AND state = 'active'",
        (now, item_id),
    )
    round_meta: dict[str, Any] = {"round": next_round_num, "pin": pin, "reviewerId": reviewer_id}
    if extra_metadata:
        round_meta.update(extra_metadata)
    round_link = _insert_link_conn(
        conn,
        from_id=item_id,
        kind="review_round",
        to_type="review_round",
        to_ref=round_ref,
        to_version=pin,
        metadata=round_meta,
        now=now,
    )
    if reviewer_id and reviewer_id.strip():
        _insert_link_conn(
            conn,
            from_id=item_id,
            kind="reviewed_by",
            to_type="person" if is_person(reviewer_id) else "agent",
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
        "UPDATE board_items SET status_changed_at = CASE WHEN status = ? THEN status_changed_at ELSE ? END, status = ?, "
        "revision = revision + 1, updated_at = ? WHERE id = ?",
        (status, now, status, now, item_id),
    )
    # O12: handing a ticket to review frees the agent's active slot automatically,
    # but only when the ticket actually enters a review column.
    from lens.domains.projects.action_column_rules import read_scope_columns

    try:
        scope_cols = read_scope_columns(conn, str(before.get("projectId") or ""))
        entering_review = scope_cols.kind_of(status) == "review"
    except Exception:
        entering_review = status == "in_review"
    if entering_review:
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
    from lens.project_document_rules import check_turnover
    checks = check_turnover({str(row[0]) for row in conn.execute(
        "SELECT DISTINCT kind FROM board_links WHERE from_id=? AND state='active'", (item_id,)
    )})
    return {
        "roundRef": round_ref,
        "round": next_round_num,
        "linkId": round_link["id"],
        **({"documentChecks": checks} if checks else {}),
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
    hold_reasons: list[str] | None = None,
    actor: str = "reviewer",
    actor_name: str | None = None,
    change_link: str | None = None,
    change_builder_id: str | None = None,
    change_key: str | None = None,
) -> dict[str, Any]:
    """Record PASS or HOLD on a specific review round, linking receipt and (on HOLD) repro,
    and emitting review.verdict on lens.action-board/items."""
    from lens.domains.projects.action_items import _write_transaction
    with _write_transaction() as conn:
        ensure_board_schema(conn)
        return record_review_verdict_conn(
            conn,
            item_id=item_id,
            round_ref=round_ref,
            verdict=verdict,
            body=body,
            receipt=receipt,
            repro=repro,
            hold_reasons=hold_reasons,
            actor=actor,
            actor_name=actor_name,
            change_link=change_link,
            change_builder_id=change_builder_id,
            change_key=change_key,
        )


def record_review_verdict_conn(
    conn: Any,
    *,
    item_id: str,
    round_ref: str,
    verdict: str,
    body: str = "",
    receipt: str | None = None,
    repro: str | None = None,
    hold_reasons: list[str] | None = None,
    actor: str = "reviewer",
    actor_name: str | None = None,
    change_link: str | None = None,
    change_builder_id: str | None = None,
    change_key: str | None = None,
) -> dict[str, Any]:
    norm_verdict = verdict.strip().upper()
    if norm_verdict not in ("PASS", "HOLD"):
        raise ValueError("verdict must be PASS or HOLD")
    row = _select_item_row(conn, item_id)
    if row is None:
        raise ValueError(f"Unknown board item: {item_id}")
    item = _row_to_item(conn, row)
    now = max(time.time(), review_seconds(item["updatedAt"]) + 0.001)

    round_row = conn.execute(
        "SELECT id, to_version, metadata_json FROM board_links WHERE from_id = ? AND kind = 'review_round' AND to_ref = ?",
        (item_id, round_ref),
    ).fetchone()
    if round_row is None:
        raise ValueError(f"Unknown review round {round_ref} for item {item_id}")

    clean_hold_reasons = [
        str(tag).strip()[:48]
        for tag in (hold_reasons or [])
        if str(tag or "").strip()
    ]
    clean_change_link = str(change_link or "").strip() or None
    clean_change_builder = str(change_builder_id or "").strip() or None
    clean_change_key = str(change_key or "").strip() or None
    clean_actor_name = str(actor_name or "").strip() or None
    verdict_ref = f"{round_ref}:verdict:{norm_verdict.lower()}"
    verdict_meta: dict[str, Any] = {
        "roundRef": round_ref,
        "verdict": norm_verdict,
        "body": body,
        "receipt": receipt,
        "repro": repro,
        "holdReasons": clean_hold_reasons,
        "actor": actor,
    }
    if clean_actor_name:
        verdict_meta["actorName"] = clean_actor_name
    if clean_change_link:
        verdict_meta["changeLink"] = clean_change_link
    if clean_change_key:
        verdict_meta["changeKey"] = clean_change_key
    # Supersede any prior active verdict link on the same review round so repeated
    # verdicts (such as second thoughts or rapid updates) keep history without colliding
    # on the active link uniqueness index.
    conn.execute(
        """
        UPDATE board_links
        SET state = 'superseded', revision = revision + 1, updated_at = ?
        WHERE from_id = ? AND kind = 'verdict' AND to_type = 'verdict' AND state = 'active'
          AND json_extract(metadata_json, '$.roundRef') = ?
        """,
        (now, item_id, round_ref),
    )
    _insert_link_conn(
        conn,
        from_id=item_id,
        kind="verdict",
        to_type="verdict",
        to_ref=verdict_ref,
        to_version=str(round_row[1]) if round_row[1] else None,
        metadata=verdict_meta,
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

    event_payload: dict[str, Any] = {
        "itemId": item_id,
        "itemRef": item["ref"] or item_id,
        "itemType": item["type"],
        "title": item["title"],
        "projectId": item["projectId"],
        "actor": actor,
        "actorId": actor,
        "builderId": item["owner"],
        "ownerId": item["owner"],
        "roundRef": round_ref,
        "verdict": norm_verdict,
        "body": body,
        "holdReasons": clean_hold_reasons,
        "receipt": receipt,
        "repro": repro,
        "mentions": extract_mentions(body),
    }
    if clean_change_builder:
        event_payload["changeBuilderId"] = clean_change_builder
    if clean_change_link:
        event_payload["changeLink"] = clean_change_link
    if clean_change_key:
        event_payload["changeKey"] = clean_change_key

    event = _stage_board_event(
        conn,
        event_type="review.verdict",
        item_id=item_id,
        actor=actor,
        payload=event_payload,
    )
    return {
        "itemId": item_id,
        "roundRef": round_ref,
        "verdict": norm_verdict,
        "receipt": receipt,
        "repro": repro,
        "event": event,
    }


def withdraw_review_verdict(
    *,
    item_id: str,
    round_ref: str | None = None,
    actor: str = "reviewer",
    change_key: str | None = None,
) -> dict[str, Any]:
    """Withdraw a recorded review verdict on a ticket's review round."""
    from lens.domains.projects.action_items import _write_transaction
    with _write_transaction() as conn:
        ensure_board_schema(conn)
        return withdraw_review_verdict_conn(
            conn,
            item_id=item_id,
            round_ref=round_ref,
            actor=actor,
            change_key=change_key,
        )


def withdraw_review_verdict_conn(
    conn: Any,
    *,
    item_id: str,
    round_ref: str | None = None,
    actor: str = "reviewer",
    change_key: str | None = None,
) -> dict[str, Any]:
    row = _select_item_row(conn, item_id)
    if row is None:
        raise ValueError(f"Unknown board item: {item_id}")
    item = _row_to_item(conn, row)
    now = max(time.time(), review_seconds(item["updatedAt"]) + 0.001)

    target_round = (round_ref or "").strip() or None
    if target_round is None:
        active = project_active_review_conn(conn, item_id)
        if active is not None:
            target_round = str(active["roundRef"])

    clean_actor = (actor or "").strip()
    clean_change_key = (change_key or "").strip() or None
    verdict_rows = conn.execute(
        """
        SELECT id, metadata_json
        FROM board_links
        WHERE from_id = ? AND kind = 'verdict' AND to_type = 'verdict' AND state = 'active'
        ORDER BY created_at DESC, rowid DESC
        """,
        (item_id,),
    ).fetchall()

    withdrawn_ids: list[str] = []
    matched_round = target_round
    for lnk_id, meta_raw in verdict_rows:
        meta = json.loads(meta_raw) if meta_raw else {}
        rref = str(meta.get("roundRef") or "")
        if target_round and rref != target_round:
            continue
        if clean_change_key:
            stored_ck = str(meta.get("changeKey") or "").strip()
            if stored_ck != clean_change_key:
                continue
        stored_actor = str(meta.get("actor") or "").strip()
        if clean_actor and stored_actor and stored_actor != clean_actor:
            if not (is_person(clean_actor) and is_person(stored_actor)):
                continue
        withdrawn_ids.append(str(lnk_id))
        if matched_round is None and rref:
            matched_round = rref

    for lnk_id in withdrawn_ids:
        conn.execute(
            "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
            (now, lnk_id),
        )

    # If the round was auto-opened solely to hold this change's verdict and now has no active
    # verdict left, prune that auto-opened round so it does not leave a stray reviewer lock.
    if withdrawn_ids and matched_round:
        remaining = conn.execute(
            """
            SELECT 1 FROM board_links
            WHERE from_id = ? AND kind = 'verdict' AND to_type = 'verdict' AND state = 'active'
              AND json_extract(metadata_json, '$.roundRef') = ?
            LIMIT 1
            """,
            (item_id, matched_round),
        ).fetchone()
        if remaining is None:
            rnd_row = conn.execute(
                """
                SELECT id, metadata_json FROM board_links
                WHERE from_id = ? AND kind = 'review_round' AND to_ref = ? AND state = 'active'
                LIMIT 1
                """,
                (item_id, matched_round),
            ).fetchone()
            if rnd_row is not None:
                rnd_meta = json.loads(rnd_row[1]) if rnd_row[1] else {}
                auto_ck = str(rnd_meta.get("autoOpenedForChangeKey") or "").strip()
                same_origin = (not clean_change_key) or (not auto_ck) or (auto_ck == clean_change_key)
                if rnd_meta.get("autoOpenedForVerdict") is True and same_origin:
                    conn.execute(
                        "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
                        (now, str(rnd_row[0])),
                    )
                    conn.execute(
                        """
                        UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ?
                        WHERE from_id = ? AND kind = 'reviewed_by' AND state = 'active'
                          AND json_extract(metadata_json, '$.roundRef') = ?
                        """,
                        (now, item_id, matched_round),
                    )

    event = None
    if withdrawn_ids:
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
                "ownerId": item["owner"],
                "roundRef": matched_round or "",
                "verdict": "WITHDRAWN",
                "body": "",
                "changeKey": clean_change_key,
                "mentions": [],
            },
        )
    return {
        "itemId": item_id,
        "roundRef": matched_round,
        "withdrawnCount": len(withdrawn_ids),
        "event": event,
    }


def list_review_rounds(item_id: str) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        return list_review_rounds_conn(conn, item_id)
    finally:
        conn.close()


def list_events(item_id: str, *, limit: int = 100) -> list[dict[str, Any]]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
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
    sync_brief_links: bool = True,
) -> None:
    """Keep board_items / board_aliases in sync when legacy projects.action_item_* commands
    commit, and emit the declarative item.* event on lens.action-board/items inside the same
    BEGIN IMMEDIATE transaction."""
    from lens.stores.board_schema import _extract_owner, _extract_subtype, _extract_turn_over_when

    item_id = str(item_dict.get("id") or "")
    if not item_id:
        return
    now = time.time()
    item_type = "idea" if item_dict.get("idea") is True else "ticket"
    project_id = str(item_dict.get("egregoreProjectId") or item_dict.get("projectId") or "").strip() or None
    track_id = str(item_dict.get("trackId") or "").strip() or None
    owner = _extract_owner(item_dict)
    subtype = (item_dict.get("metadata") or {}).get("ticketType") or _extract_subtype(item_dict)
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

    desired_parent = str(item_dict.get("parent_id") or "").strip() or None
    active_parent_rows = conn.execute(
        """
        SELECT id, from_id
        FROM board_links
        WHERE kind = 'parent_of' AND to_type = 'item' AND to_ref = ?
          AND state NOT IN ('removed', 'pruned')
        """,
        (item_id,),
    ).fetchall()
    has_desired_parent = False
    for link_id, from_id in active_parent_rows:
        if desired_parent is not None and str(from_id) == desired_parent and not has_desired_parent:
            has_desired_parent = True
        else:
            conn.execute(
                "UPDATE board_links SET state = 'pruned', updated_at = ? WHERE id = ?",
                (now, link_id),
            )
    if (
        desired_parent is not None
        and not has_desired_parent
        and desired_parent != item_id
        and conn.execute("SELECT 1 FROM board_items WHERE id = ?", (desired_parent,)).fetchone() is not None
    ):
        _insert_link_conn(
            conn,
            from_id=desired_parent,
            kind="parent_of",
            to_type="item",
            to_ref=item_id,
            metadata={"origin": "manual"},
            now=now,
        )

    if sync_brief_links and item_type in ("ticket", "idea"):
        prev_desc = str(before_dict.get("description") or "") if before_dict is not None else None
        if (prev_desc is None and description.strip()) or (prev_desc is not None and description != prev_desc):
            from lens.domains.board.brief_links import sync_brief_links_conn

            sync_brief_links_conn(
                conn,
                item_id=item_id,
                description=description,
                ref=alias,
                actor=actor,
                now=now,
            )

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

    is_external = actor == "jira-sync" or bool(metadata.get("externalData"))
    _stage_board_event(
        conn,
        event_type=ev_type,
        item_id=item_id,
        actor=actor,
        cause="jira.poll" if actor == "jira-sync" else None,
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
            "mentions": [] if is_external else extract_mentions(description),
        },
    )


def delete_legacy_action_item(conn: Any, item_id: str, *, actor: str = "user") -> None:
    conn.execute("DELETE FROM board_items WHERE id = ?", (item_id,))
    conn.execute("DELETE FROM board_aliases WHERE item_id = ?", (item_id,))
    has_jira_links = (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jira_issue_links'"
        ).fetchone()
        is not None
    )
    if has_jira_links:
        conn.execute("DELETE FROM jira_issue_links WHERE item_id = ?", (item_id,))
    _stage_board_event(
        conn,
        event_type="item.deleted",
        item_id=item_id,
        actor=actor,
        payload={"itemId": item_id, "actor": actor},
        deleted=True,
    )


_PLANNING_STATUSES = frozenset({"backlog", "todo"})


def move_item_planning(
    item_id: str,
    target_status: str,
    *,
    position: int | None = None,
    expected_updated_at: Any = None,
    expected_project_id: str | None = None,
    actor: str = "user",
) -> dict[str, Any]:
    """Move a planning item cleanly between ``backlog`` and ``todo`` (with optional stale scope/timestamp fences)."""
    target = (target_status or "").strip().lower()
    if target not in _PLANNING_STATUSES:
        raise ValueError(f"Planning move targetStatus must be 'backlog' or 'todo', got {target_status!r}")
    now = time.time()
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _select_item_row(conn, item_id)
        if row is None:
            raise ValueError(f"Unknown board item: {item_id}")
        before = _row_to_item(conn, row)
        if expected_project_id is not None:
            stored_proj = str(before.get("projectId") or "")
            if stored_proj != str(expected_project_id or ""):
                raise StaleConflictError(
                    f"Stale project scope on planning move for {item_id}",
                    conflict={
                        "itemId": item_id,
                        "expectedProjectId": str(expected_project_id or ""),
                        "actualProjectId": stored_proj,
                    },
                )
        if expected_updated_at is not None:
            exp_num = float(expected_updated_at)
            stored_s = float(before["updatedAt"])
            stored_ms = int(round(stored_s * 1000))
            if abs(exp_num - stored_ms) > 1.0 and abs(exp_num - stored_s) > 0.002:
                raise StaleConflictError(
                    f"Stale updatedAt on planning move for {item_id}",
                    conflict={
                        "itemId": item_id,
                        "expectedUpdatedAt": expected_updated_at,
                        "actualUpdatedAt": stored_ms,
                    },
                )
        if before["status"] not in _PLANNING_STATUSES:
            raise ValueError(
                f"Planning move only applies to backlog/todo items (current status: {before['status']})"
            )
        meta = dict(before.get("metadata") or {})
        if position is not None:
            meta["sortOrder"] = int(position)
        conn.execute(
            """
            UPDATE board_items
            SET status = ?, metadata_json = ?, status_changed_at = ?, revision = revision + 1, updated_at = ?
            WHERE id = ?
            """,
            (target, json.dumps(meta, ensure_ascii=False), now, now, item_id),
        )
        _sync_canonical_action_item_conn(conn, item_id, status=target, now=now)
        event = _stage_board_event(
            conn,
            event_type="item.planning_moved",
            item_id=item_id,
            actor=actor,
            payload={
                "itemId": item_id,
                "itemRef": before["ref"],
                "actor": actor,
                "before": {"status": before["status"], "sortOrder": before.get("sortOrder")},
                "after": {"status": target, "sortOrder": meta.get("sortOrder")},
            },
        )
        after = _row_to_item(conn, _select_item_row(conn, item_id))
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


def reorder_todo_items(
    ordered_item_ids: list[str],
    *,
    project_id: str | None = None,
    actor: str = "user",
) -> dict[str, Any]:
    """Atomically set deterministic ``sortOrder`` for ``todo`` items."""
    clean_ids = [str(i).strip() for i in (ordered_item_ids or []) if str(i).strip()]
    now = time.time()
    conn = _connect_ui_cache_db()
    updated_ids: list[str] = []
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        for idx, iid in enumerate(clean_ids):
            row = _select_item_row(conn, iid)
            if row is None:
                continue
            item = _row_to_item(conn, row)
            if item["status"] != "todo":
                continue
            if project_id is not None and item.get("projectId") != project_id:
                continue
            meta = dict(item.get("metadata") or {})
            meta["sortOrder"] = idx
            conn.execute(
                """
                UPDATE board_items
                SET metadata_json = ?, revision = revision + 1, updated_at = ?
                WHERE id = ?
                """,
                (json.dumps(meta, ensure_ascii=False), now, iid),
            )
            updated_ids.append(iid)
        event = _stage_board_event(
            conn,
            event_type="todo.reordered",
            item_id=updated_ids[0] if updated_ids else "board",
            actor=actor,
            payload={
                "orderedItemIds": updated_ids,
                "projectId": project_id,
                "actor": actor,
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
    return {"ok": True, "orderedItemIds": updated_ids, "event": event}


def get_agent_nudge_pause(agent_id: str, *, now_ms: int | None = None) -> dict[str, Any]:
    """O6 per-agent nudge pause state (auto-expires if ``untilMs`` has passed)."""
    clean_agent = (agent_id or "").strip()
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    if not clean_agent:
        return {"agentId": "", "paused": False, "untilMs": None, "updatedAt": None}
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        row = conn.execute(
            "SELECT value FROM board_meta WHERE key = ?",
            (f"nudge_pause:{clean_agent}",),
        ).fetchone()
        if row is None:
            return {"agentId": clean_agent, "paused": False, "untilMs": None, "updatedAt": None}
        data = json.loads(str(row[0]))
        paused = bool(data.get("paused", False))
        until_ms = data.get("untilMs")
        if paused and isinstance(until_ms, (int, float)) and ts_ms >= int(until_ms):
            paused = False
        return {
            "agentId": clean_agent,
            "paused": paused,
            "untilMs": int(until_ms) if isinstance(until_ms, (int, float)) else None,
            "updatedAt": data.get("updatedAt"),
        }
    finally:
        conn.close()


def set_agent_nudge_pause(
    agent_id: str,
    *,
    paused: bool,
    until_ms: int | None = None,
    actor: str = "operator",
) -> dict[str, Any]:
    """O6: pause or resume Action Board nudges for a single agent."""
    clean_agent = (agent_id or "").strip()
    if not clean_agent:
        raise ValueError("agentId is required")
    now = time.time()
    payload = {
        "agentId": clean_agent,
        "paused": bool(paused),
        "untilMs": int(until_ms) if paused and until_ms is not None else None,
        "updatedAt": now,
        "actor": actor,
    }
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)",
            (f"nudge_pause:{clean_agent}", json.dumps(payload, ensure_ascii=False), now),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return {"ok": True, **payload}
