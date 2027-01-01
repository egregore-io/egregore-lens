"""Action Board revision 2 IPC service (``board.*`` commands)."""
from __future__ import annotations

import json
import logging
import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, ConfigDict

from lens.domains.board import attribution as board_attribution
from lens.domains.board import delivery as board_delivery
from lens.domains.board import hooks as board_hooks
from lens.domains.board import store as board_store
from lens.json_safety import JsonReadyDict
from lens.runtime.command import CommandService, register_command, register_wire_domain
from lens.stores.board_schema import _conn_file_key, coerce_epoch_seconds_required

if TYPE_CHECKING:
    from pytauri import AppHandle


register_wire_domain("board", owner="lens.action-board")
logger = logging.getLogger(__name__)

# IPC commands on BoardService are only reachable from the local authenticated Lens UI
# (operator session). Never trust client-supplied actor/actorRole for authorization.
_IPC_OPERATOR_ACTOR = "operator"
_IPC_OPERATOR_ROLE = "operator"


class _AnyArgs(BaseModel):
    model_config = ConfigDict(extra="allow")


def _served_ms(value: Any) -> int:
    """A time of the board in milliseconds. Its rows keep seconds, or milliseconds where a ticket was mirrored."""
    return int(round(board_store.review_seconds(float(value)) * 1000))


def _max_board_seq(*values: Any) -> int | None:
    best: int | None = None
    for value in values:
        if isinstance(value, bool) or value is None:
            continue
        if isinstance(value, (int, float)):
            seq = int(value)
            if seq > 0 and (best is None or seq > best):
                best = seq
    return best


def _board_only_to_lens_dict(item: dict[str, Any]) -> dict[str, Any]:
    """Project a board_items-only row into a full PersistedActionItem-compatible dict (ms timestamps)."""
    ref = item.get("ref")
    ref_num: int | None = None
    if isinstance(ref, str) and ref.upper().startswith("T-"):
        tail = ref[2:].strip()
        if tail.isdigit():
            ref_num = int(tail)
    created_ms = _served_ms(item["createdAt"])
    updated_ms = _served_ms(item["updatedAt"])
    status_changed_ms = (
        _served_ms(item["statusChangedAt"])
        if item.get("statusChangedAt") is not None
        else updated_ms
    )
    completed_ms = (
        _served_ms(item["completedAt"])
        if item.get("completedAt") is not None
        else None
    )
    labels = list(item.get("labels") or [])
    return {
        "id": item["id"],
        "refNumber": ref_num,
        "ref": ref,
        "title": item["title"],
        "description": item["description"],
        "status": item["status"],
        "priority": item["priority"],
        "kind": "story" if item.get("subtype") == "story" else "ticket",
        "idea": item.get("type") == "idea",
        "assignee": {"id": item["owner"], "name": item["owner"]} if item["owner"] else None,
        "egregoreProjectId": item["projectId"],
        "project": None,
        "repo": None,
        "trackId": item["trackId"],
        "parent_id": item["parentId"],
        "childIds": item["childIds"],
        "labels": labels,
        "tags": labels,
        "blockedByRefs": [],
        "latestUpdate": None,
        "updateCount": 0,
        "boardLinks": item["boardLinks"],
        "linkedDocs": item["linkedDocs"],
        "activeReview": item["activeReview"],
        "plannedReviewerId": item.get("plannedReviewerId"),
        "plannedReviewerSource": item.get("plannedReviewerSource"),
        "currentStep": item["currentStep"],
        "sortOrder": item["sortOrder"],
        "steps": item["steps"],
        "createdAt": created_ms,
        "updatedAt": updated_ms,
        "statusChangedAt": status_changed_ms,
        "completedAt": completed_ms,
        "boardSeq": _max_board_seq(item.get("lastSeq")),
    }


def _project_lens_items(items_models: list[Any]) -> list[dict[str, Any]]:
    """Enrich PersistedActionItem models (ms timestamps) with canonical board_items precedence & boardLinks."""
    conn = board_store._connect_ui_cache_db()
    try:
        board_store.ensure_board_schema(conn)
        # Load canonical board_items map first so canonical board_items takes precedence on conflicting rows
        brows = conn.execute(
            """
            SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                   project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                   decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                   created_at, updated_at
            FROM board_items
            ORDER BY updated_at DESC, created_at DESC
            """
        ).fetchall()
        canonical_by_id: dict[str, dict[str, Any]] = {
            bitem["id"]: bitem
            for bitem in board_store._rows_to_items_batch(conn, brows, full_board=True)
        }

        dumped: list[tuple[str, dict[str, Any]]] = []
        fallback_ids: list[str] = []
        for m in items_models:
            d = m.model_dump(by_alias=True) if hasattr(m, "model_dump") else dict(m)
            iid = str(d.get("id") or "")
            dumped.append((iid, d))
            if iid and iid not in canonical_by_id:
                fallback_ids.append(iid)
        fallback_links = (
            board_store._batch_project_item_links_conn(conn, fallback_ids)
            if fallback_ids
            else {}
        )

        out: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for iid, d in dumped:
            seen_ids.add(iid)
            bitem = canonical_by_id.get(iid)
            if bitem is not None:
                # Canonical board_items precedence on conflicting fields
                canonical_changed = (
                    d.get("status") != bitem["status"]
                    or d.get("title") != bitem["title"]
                    or d.get("priority") != bitem["priority"]
                )
                d["status"] = bitem["status"]
                d["title"] = bitem["title"]
                d["priority"] = bitem["priority"]
                if bitem["owner"] and (not isinstance(d.get("assignee"), dict) or d["assignee"].get("id") != bitem["owner"]):
                    d["assignee"] = {"id": bitem["owner"], "name": bitem["owner"]}
                    canonical_changed = True
                elif not bitem["owner"] and d.get("assignee") is not None:
                    d["assignee"] = None
                    canonical_changed = True
                if bitem.get("projectId") is not None:
                    d["egregoreProjectId"] = bitem["projectId"]
                d["boardLinks"] = bitem["boardLinks"]
                d["linkedDocs"] = bitem["linkedDocs"]
                d["childIds"] = bitem["childIds"]
                d["parent_id"] = bitem["parentId"] if bitem["parentId"] is not None else d.get("parent_id")
                d["currentStep"] = bitem["currentStep"]
                d["sortOrder"] = bitem["sortOrder"]
                d["steps"] = bitem["steps"]
                b_upd_ms = _served_ms(bitem["updatedAt"])
                if canonical_changed and isinstance(d.get("updatedAt"), (int, float)) and b_upd_ms > int(d["updatedAt"]):
                    d["updatedAt"] = b_upd_ms
                if bitem.get("activeReview") is not None:
                    d["activeReview"] = bitem["activeReview"]
                d["plannedReviewerId"] = bitem.get("plannedReviewerId")
                d["plannedReviewerSource"] = bitem.get("plannedReviewerSource")
                d["boardSeq"] = _max_board_seq(d.get("boardSeq"), bitem.get("lastSeq"))
            else:
                link_proj = fallback_links.get(iid) or board_store._empty_link_projection()
                d["boardLinks"] = link_proj["boardLinks"]
                d["linkedDocs"] = link_proj["linkedDocs"]
                if not d.get("parent_id") and link_proj["parentId"]:
                    d["parent_id"] = link_proj["parentId"]
                d["childIds"] = link_proj["childIds"]
                d.setdefault("currentStep", None)
                d.setdefault("sortOrder", None)
                d.setdefault("steps", [])
                d["boardSeq"] = _max_board_seq(d.get("boardSeq"))
            out.append(d)

        archived_ids: set[str] = set()
        try:
            acols = {r[1] for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            if "archived_at" in acols:
                archived_ids = {
                    str(r[0])
                    for r in conn.execute("SELECT id FROM action_items WHERE archived_at IS NOT NULL").fetchall()
                }
        except Exception:
            archived_ids = set()

        # Also include any board_items-only rows not yet mirrored in action_items so nothing is hidden
        # (never re-inject items that were explicitly archived in action_items).
        for iid, bitem in canonical_by_id.items():
            if iid in seen_ids or iid in archived_ids:
                continue
            out.append(_board_only_to_lens_dict(bitem))
        from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn

        attach_jira_metadata_dicts_conn(conn, out)
        return out
    finally:
        conn.close()


def _project_lens_items_subset(conn: Any, items_models: list[Any], item_ids: set[str]) -> list[dict[str, Any]]:
    """Enrich a bounded subset of PersistedActionItem models with canonical board_items fields."""
    if not item_ids:
        return []
    ordered = sorted(item_ids)
    placeholders = ",".join("?" for _ in ordered)
    canonical_by_id: dict[str, dict[str, Any]] = {}
    try:
        board_store.ensure_board_schema(conn)
        brows = conn.execute(
            f"""
            SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                   project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                   decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                   created_at, updated_at
            FROM board_items
            WHERE id IN ({placeholders})
            """,
            ordered,
        ).fetchall()
        for bitem in board_store._rows_to_items_batch(conn, brows, full_board=False):
            canonical_by_id[bitem["id"]] = bitem
    except Exception as exc:
        logger.error(
            "[board.projection.canonical_read_failed] canonical board_items read failed (count=%d): %s",
            len(ordered),
            exc,
        )
        canonical_by_id = {}

    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for m in items_models:
        d = m.model_dump(by_alias=True) if hasattr(m, "model_dump") else dict(m)
        iid = str(d.get("id") or "")
        seen_ids.add(iid)
        bitem = canonical_by_id.get(iid)
        if bitem is not None:
            canonical_changed = (
                d.get("status") != bitem["status"]
                or d.get("title") != bitem["title"]
                or d.get("priority") != bitem["priority"]
            )
            d["status"] = bitem["status"]
            d["title"] = bitem["title"]
            d["priority"] = bitem["priority"]
            if bitem["owner"] and (not isinstance(d.get("assignee"), dict) or d["assignee"].get("id") != bitem["owner"]):
                d["assignee"] = {"id": bitem["owner"], "name": bitem["owner"]}
                canonical_changed = True
            elif not bitem["owner"] and d.get("assignee") is not None:
                d["assignee"] = None
                canonical_changed = True
            if bitem.get("projectId") is not None:
                d["egregoreProjectId"] = bitem["projectId"]
            d["boardLinks"] = bitem["boardLinks"]
            d["linkedDocs"] = bitem["linkedDocs"]
            d["childIds"] = bitem["childIds"]
            d["parent_id"] = bitem["parentId"] if bitem["parentId"] is not None else d.get("parent_id")
            d["currentStep"] = bitem["currentStep"]
            d["sortOrder"] = bitem["sortOrder"]
            d["steps"] = bitem["steps"]
            b_upd_ms = _served_ms(bitem["updatedAt"])
            if canonical_changed and isinstance(d.get("updatedAt"), (int, float)) and b_upd_ms > int(d["updatedAt"]):
                d["updatedAt"] = b_upd_ms
            if bitem.get("activeReview") is not None:
                d["activeReview"] = bitem["activeReview"]
            d["plannedReviewerId"] = bitem.get("plannedReviewerId")
            d["plannedReviewerSource"] = bitem.get("plannedReviewerSource")
            d["boardSeq"] = _max_board_seq(d.get("boardSeq"), bitem.get("lastSeq"))
        else:
            try:
                link_proj = board_store._project_item_links_conn(conn, iid)
                d["boardLinks"] = link_proj["boardLinks"]
                d["linkedDocs"] = link_proj["linkedDocs"]
                if not d.get("parent_id") and link_proj["parentId"]:
                    d["parent_id"] = link_proj["parentId"]
                d["childIds"] = link_proj["childIds"]
            except Exception as exc:
                logger.error(
                    "[board.projection.canonical_read_failed] fallback link projection failed (item=%s): %s",
                    iid,
                    exc,
                )
                d.setdefault("boardLinks", [])
                d.setdefault("linkedDocs", [])
                d.setdefault("childIds", [])
            d.setdefault("currentStep", None)
            d.setdefault("sortOrder", None)
            d.setdefault("steps", [])
            d["boardSeq"] = _max_board_seq(d.get("boardSeq"))
        out.append(d)

    for iid, bitem in canonical_by_id.items():
        if iid in seen_ids:
            continue
        out.append(_board_only_to_lens_dict(bitem))
    from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn

    attach_jira_metadata_dicts_conn(conn, out)
    return out


def _project_single_lens_item(item_id: str, items_models: list[Any] | None = None) -> dict[str, Any]:
    if items_models is not None:
        matched = [
            m
            for m in items_models
            if (getattr(m, "id", None) if not isinstance(m, dict) else m.get("id")) == item_id
        ]
        if matched:
            conn = board_store._connect_ui_cache_db()
            try:
                projected = _project_lens_items_subset(conn, matched, {item_id})
                for it in projected:
                    if it.get("id") == item_id:
                        return it
            finally:
                conn.close()
    item_dict = _board_only_to_lens_dict(board_store.get_item(item_id))
    conn = board_store._connect_ui_cache_db()
    try:
        from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn

        attach_jira_metadata_dicts_conn(conn, [item_dict])
    finally:
        conn.close()
    return item_dict


_BATCH_ITEMS_LIMIT = 200


def _parse_task_ref_number(ref: str) -> int | None:
    cleaned = ref.strip().upper()
    if cleaned.startswith("T-") and cleaned[2:].isdigit():
        num = int(cleaned[2:])
        if num > 0:
            return num
    return None


def _resolve_lens_item_id_conn(conn: Any, item_id: str, ref: str | None = None) -> str:
    raw_id = (item_id or "").strip()
    if raw_id:
        ref_num = _parse_task_ref_number(raw_id)
        if ref_num is None:
            return raw_id
        # Allow callers to pass T-<n> in either `id` or `ref`.
        ref = raw_id
    raw_ref = (ref or "").strip()
    if not raw_ref:
        return raw_id
    ref_num = _parse_task_ref_number(raw_ref)
    if ref_num is not None:
        row = conn.execute(
            "SELECT id FROM action_items WHERE ref_number = ? LIMIT 1",
            (ref_num,),
        ).fetchone()
        if row is not None:
            return str(row[0])
    resolved = board_store.resolve_item_id_by_ref_conn(conn, raw_ref)
    if resolved:
        return resolved
    return raw_id or raw_ref


def _hydrate_single_lens_item_sync(item_id: str, ref: str | None = None) -> dict[str, Any]:
    """Fetch and project one item for ``projection='lens'`` in O(1) SQL queries
    without scanning the whole ``action_items`` / ``board_items`` tables."""
    from lens.domains.projects.action_column_rules import ColumnsCache
    from lens.domains.projects.action_item_associations import attach_item_association_summaries
    from lens.domains.projects.action_item_updates import (
        batch_latest_assigned_at,
        batch_update_summaries,
        resolve_assigned_at,
    )
    from lens.domains.projects.action_items import _action_item_from_row, served_item

    conn = board_store._connect_ui_cache_db()
    resolved_id = item_id
    try:
        board_store.ensure_board_schema(conn)
        resolved_id = _resolve_lens_item_id_conn(conn, item_id, ref)
        acols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
        has_last_seq = "last_seq" in acols
        row = conn.execute(
            f"SELECT item_json, ref_number{', last_seq' if has_last_seq else ''} FROM action_items WHERE id = ?",
            (resolved_id,),
        ).fetchone()
        if row is not None:
            columns = ColumnsCache(conn)
            served = served_item(columns, _action_item_from_row((row[0], row[1])))
            summaries = batch_update_summaries(conn, [served.id])
            assigned_map = batch_latest_assigned_at(conn, [served.id])
            active_reviews = board_store.batch_project_active_reviews_conn(conn, [served.id])
            planned_rev_id, planned_rev_src = board_store.project_planned_reviewer_conn(
                conn,
                served.id,
                project_id=str(served.egregoreProjectId or "").strip() or None,
                owner_id=str(served.assignee.id or "").strip() or None,
            )
            latest, count = summaries.get(served.id, (None, 0))
            hydrated = served.model_copy(
                update={
                    "latestUpdate": latest,
                    "updateCount": count,
                    "activeReview": active_reviews.get(served.id),
                    "plannedReviewerId": planned_rev_id,
                    "plannedReviewerSource": planned_rev_src,
                    "assignedAt": resolve_assigned_at(served, assigned_map.get(served.id)),
                    "boardSeq": _max_board_seq(row[2] if has_last_seq else None),
                }
            )
            hydrated_list = attach_item_association_summaries(conn, columns, [hydrated])
            projected = _project_lens_items_subset(conn, hydrated_list, {served.id})
            for it in projected:
                if it.get("id") == served.id:
                    return it
    finally:
        conn.close()
    return _project_single_lens_item(resolved_id, None)


def _hydrate_lens_items_batch_sync(
    ids: list[str],
    refs: list[str],
) -> dict[str, Any]:
    """Hydrate a bounded batch of tickets by ID and/or ``T-<n>`` ref inside one
    SQLite snapshot. Missing entries are omitted cleanly."""
    from lens.domains.projects import board_lane
    from lens.domains.projects.action_column_rules import ColumnsCache
    from lens.domains.projects.action_item_associations import attach_item_association_summaries
    from lens.domains.projects.action_item_updates import (
        batch_latest_assigned_at,
        batch_update_summaries,
        resolve_assigned_at,
    )
    from lens.domains.projects.action_items import _action_item_from_row, served_item

    raw_ids = [str(s).strip() for s in ids if isinstance(s, str) and str(s).strip()]
    raw_refs = [str(s).strip() for s in refs if isinstance(s, str) and str(s).strip()]
    if len(raw_ids) + len(raw_refs) > _BATCH_ITEMS_LIMIT:
        raise ValueError(
            f"too many items requested ({len(raw_ids) + len(raw_refs)} > {_BATCH_ITEMS_LIMIT})"
        )

    conn = board_store._connect_ui_cache_db()
    try:
        board_store.ensure_board_schema(conn)
        conn.execute("BEGIN")
        try:
            head_row = _safe_watermark_tuple(
                conn,
                "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
                (board_lane.LANE,),
            )
            head_seq = int(head_row[0]) if head_row and head_row[0] is not None else 0

            ordered_ids: list[str] = []
            seen: set[str] = set()
            for token in (*raw_ids, *raw_refs):
                resolved = _resolve_lens_item_id_conn(conn, token)
                if resolved and resolved not in seen:
                    seen.add(resolved)
                    ordered_ids.append(resolved)

            if not ordered_ids:
                return {"items": [], "headSeq": head_seq}

            acols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            has_last_seq = "last_seq" in acols
            has_archived = "archived_at" in acols
            placeholders = ",".join("?" for _ in ordered_ids)
            extra_cols = (
                f"{', last_seq' if has_last_seq else ''}"
                f"{', archived_at' if has_archived else ''}"
            )
            arows = conn.execute(
                f"SELECT id, item_json, ref_number{extra_cols} "
                f"FROM action_items WHERE id IN ({placeholders})",
                ordered_ids,
            ).fetchall()

            columns = ColumnsCache(conn)
            summaries = batch_update_summaries(conn, ordered_ids)
            assigned_map = batch_latest_assigned_at(conn, ordered_ids)
            active_reviews = board_store.batch_project_active_reviews_conn(conn, ordered_ids)
            served_rows_batch: list[tuple[Any, Any, Any]] = []
            planned_meta_batch: dict[str, tuple[str | None, str | None]] = {}
            for row in arows:
                served = served_item(columns, _action_item_from_row((row[1], row[2])))
                idx = 3
                last_seq_val = row[idx] if has_last_seq else None
                if has_last_seq:
                    idx += 1
                archived_col = row[idx] if has_archived else None
                archived_at = served.archivedAt if served.archivedAt is not None else archived_col
                served_rows_batch.append((served, last_seq_val, archived_at))
                planned_meta_batch[served.id] = (
                    str(served.egregoreProjectId or "").strip() or None,
                    str(served.assignee.id or "").strip() or None,
                )
            planned_batch = board_store.batch_project_planned_reviewers_conn(conn, planned_meta_batch)
            models: list[Any] = []
            for served, last_seq_val, archived_at in served_rows_batch:
                latest, count = summaries.get(served.id, (None, 0))
                planned_pair = planned_batch.get(served.id)
                models.append(
                    served.model_copy(
                        update={
                            "latestUpdate": latest,
                            "updateCount": count,
                            "activeReview": active_reviews.get(served.id),
                            "plannedReviewerId": planned_pair[0] if planned_pair else None,
                            "plannedReviewerSource": planned_pair[1] if planned_pair else None,
                            "assignedAt": resolve_assigned_at(served, assigned_map.get(served.id)),
                            "boardSeq": _max_board_seq(last_seq_val),
                            **({"archivedAt": archived_at} if archived_at is not None else {}),
                        }
                    )
                )
            if models:
                models = attach_item_association_summaries(conn, columns, models)
            candidate_ids = set(ordered_ids)
            projected = _project_lens_items_subset(conn, models, candidate_ids)
            by_id = {str(it.get("id") or ""): it for it in projected}
            ordered_items = [by_id[iid] for iid in ordered_ids if iid in by_id]
            return {"items": ordered_items, "headSeq": head_seq}
        finally:
            if conn.in_transaction:
                conn.rollback()
    finally:
        conn.close()


def _list_project_item_links_sync(
    project_id: str,
    kinds: list[str] | None = None,
) -> dict[str, Any]:
    """Return active ``board_links`` for non-archived items of one project,
    optionally filtered to a small set of link kinds (e.g. mockup or worktree links)."""
    from lens.domains.projects import board_lane

    pid = (project_id or "").strip()
    if not pid:
        return {"projectId": "", "linksByItemId": {}, "headSeq": 0}
    clean_kinds = [str(k).strip() for k in (kinds or []) if isinstance(k, str) and str(k).strip()]

    conn = board_store._connect_ui_cache_db()
    try:
        board_store.ensure_board_schema(conn)
        conn.execute("BEGIN")
        try:
            head_row = _safe_watermark_tuple(
                conn,
                "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
                (board_lane.LANE,),
            )
            head_seq = int(head_row[0]) if head_row and head_row[0] is not None else 0

            acols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            has_archived = "archived_at" in acols
            archived_clause = " AND archived_at IS NULL" if has_archived else ""
            item_ids: set[str] = {
                str(r[0])
                for r in conn.execute(
                    f"SELECT id FROM action_items WHERE (project_id = ? OR json_extract(item_json, '$.egregoreProjectId') = ?){archived_clause}",
                    (pid, pid),
                ).fetchall()
                if r[0]
            }
            archived_ids: set[str] = set()
            if has_archived:
                archived_ids = {
                    str(r[0])
                    for r in conn.execute(
                        "SELECT id FROM action_items WHERE archived_at IS NOT NULL"
                    ).fetchall()
                }
            for (bid,) in conn.execute(
                "SELECT id FROM board_items WHERE project_id = ?",
                (pid,),
            ).fetchall():
                if bid and str(bid) not in archived_ids:
                    item_ids.add(str(bid))

            links_by_item: dict[str, list[dict[str, Any]]] = {}
            if item_ids:
                ordered_ids = sorted(item_ids)
                for offset in range(0, len(ordered_ids), 500):
                    chunk = ordered_ids[offset : offset + 500]
                    id_ph = ",".join("?" for _ in chunk)
                    params: list[Any] = list(chunk)
                    kind_sql = ""
                    if clean_kinds:
                        kind_ph = ",".join("?" for _ in clean_kinds)
                        kind_sql = f" AND kind IN ({kind_ph})"
                        params.extend(clean_kinds)
                    rows = conn.execute(
                        f"""
                        SELECT from_id, id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at
                        FROM board_links
                        WHERE from_id IN ({id_ph}) AND state = 'active'{kind_sql}
                        ORDER BY created_at ASC, id ASC
                        """,
                        params,
                    ).fetchall()
                    for from_id, lid, kind, to_type, to_ref, to_ver, state, meta_json, c_at, u_at in rows:
                        iid = str(from_id)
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
                        links_by_item.setdefault(iid, []).append(entry)
            return {"projectId": pid, "linksByItemId": links_by_item, "headSeq": head_seq}
        finally:
            if conn.in_transaction:
                conn.rollback()
    finally:
        conn.close()


_ACTION_ITEM_SCHEMA_KEYS: frozenset[str] | None = None


def _action_item_schema_keys() -> frozenset[str]:
    global _ACTION_ITEM_SCHEMA_KEYS
    if _ACTION_ITEM_SCHEMA_KEYS is None:
        from lens.schemas import ActionItem

        _ACTION_ITEM_SCHEMA_KEYS = frozenset(ActionItem.model_fields.keys())
    return _ACTION_ITEM_SCHEMA_KEYS


@dataclass
class _LensBoardListCacheEntry:
    file_key: tuple[int, int]
    schema_version: int
    watermark: tuple[Any, ...]
    head_seq: int
    items: list[dict[str, Any]]
    items_by_id: dict[str, dict[str, Any]]
    sort_keys: dict[str, tuple[int, float, float]]
    unfiltered_response: JsonReadyDict


_LENS_BOARD_LIST_CACHE_LOCK = threading.Lock()
_LENS_BOARD_LIST_CACHE: _LensBoardListCacheEntry | None = None


def _clear_lens_board_list_cache() -> None:
    global _LENS_BOARD_LIST_CACHE
    with _LENS_BOARD_LIST_CACHE_LOCK:
        _LENS_BOARD_LIST_CACHE = None


def _safe_watermark_tuple(conn: Any, sql: str, params: tuple[Any, ...] = ()) -> tuple[Any, ...]:
    try:
        row = conn.execute(sql, params).fetchone()
        return tuple(row) if row is not None else ()
    except Exception:
        return ()


def _read_board_list_watermark(conn: Any) -> tuple[int, tuple[Any, ...]]:
    """Read an exact multi-table watermark inside an active snapshot (~0.3 ms)."""
    from lens.domains.projects import board_lane

    head_row = _safe_watermark_tuple(
        conn,
        "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
        (board_lane.LANE,),
    )
    head_seq = int(head_row[0]) if head_row and head_row[0] is not None else 0
    watermark = (
        head_seq,
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at), 0), COALESCE(MAX(last_seq), 0), "
            "SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) FROM action_items",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at), 0), COALESCE(MAX(last_seq), 0), COALESCE(MAX(revision), 0) FROM board_items",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at), 0), COALESCE(MAX(rowid), 0) FROM board_links",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(created_at), 0), COALESCE(MAX(rowid), 0) FROM action_item_updates",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(created_at), 0), COALESCE(MAX(rowid), 0) FROM action_item_documents",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(created_at), 0), COALESCE(MAX(rowid), 0) FROM action_item_links",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at), 0), COALESCE(MAX(rowid), 0) FROM action_columns",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM board_aliases",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at), 0) FROM project_runtime_links",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at_ms), 0), COALESCE(MAX(rowid), 0) FROM jira_issue_links",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at_ms), 0) FROM jira_configs",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at_ms), 0) FROM jira_connections",
        ),
        _safe_watermark_tuple(
            conn,
            "SELECT COUNT(*), COALESCE(MAX(updated_at), 0), COALESCE(MAX(revision), 0) FROM project_role_policies",
        ),
    )
    return head_seq, watermark


def _list_lens_items_direct_conn(conn: Any) -> tuple[list[dict[str, Any]], dict[str, tuple[int, float, float]]]:
    """Build the full ``projection='lens'`` item list inside one SQLite snapshot
    using direct dict projection (zero Pydantic validate/copy/dump round-trips)."""
    from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn
    from lens.domains.projects.action_column_rules import ColumnsCache
    from lens.domains.projects.action_item_associations import attach_item_association_summaries_dicts
    from lens.domains.projects.action_item_updates import (
        batch_latest_assigned_at,
        batch_update_summaries_dicts,
        resolve_assigned_at,
    )
    from lens.domains.projects.action_items import _normalize_action_item_dict, task_ref

    acols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
    has_archived_col = "archived_at" in acols
    has_last_seq_col = "last_seq" in acols
    where = " WHERE archived_at IS NULL" if has_archived_col else ""
    arows = conn.execute(
        f"SELECT item_json, ref_number, updated_at, created_at{', last_seq' if has_last_seq_col else ''} "
        f"FROM action_items{where} ORDER BY updated_at DESC, created_at DESC"
    ).fetchall()
    archived_ids: set[str] = set()
    if has_archived_col:
        archived_ids = {
            str(r[0])
            for r in conn.execute("SELECT id FROM action_items WHERE archived_at IS NOT NULL").fetchall()
        }

    columns = ColumnsCache(conn)
    summaries = batch_update_summaries_dicts(conn)
    assigned_map = batch_latest_assigned_at(conn)
    active_reviews = board_store.batch_project_active_reviews_conn(conn)
    links_by_item = board_store._batch_project_item_links_conn(conn, None)
    schema_keys = _action_item_schema_keys()

    items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    sort_keys: dict[str, tuple[int, float, float]] = {}

    # Batch-decode item_json in a single C-level json.loads pass (with per-row fallback).
    parsed_payloads: list[Any] | None = None
    if arows:
        try:
            joined = "[" + ",".join(str(r[0] or "{}") for r in arows) + "]"
            candidate = json.loads(joined)
            if isinstance(candidate, list) and len(candidate) == len(arows):
                parsed_payloads = candidate
        except Exception:
            parsed_payloads = None

    for idx, arow in enumerate(arows):
        raw_json, ref_num, row_upd, row_crt = arow[0], arow[1], arow[2], arow[3]
        a_last_seq = arow[4] if has_last_seq_col else None
        if parsed_payloads is not None:
            payload = parsed_payloads[idx]
            if not isinstance(payload, dict):
                payload = {}
        else:
            try:
                payload = json.loads(str(raw_json or "{}"))
            except Exception:
                payload = {}
        d = _normalize_action_item_dict(payload)
        if d.get("archivedAt") is not None:
            archived_ids.add(str(d.get("id") or ""))
            continue
        # Drop any unknown keys so key-set matches ActionItem.model_dump(by_alias=True) exactly.
        if len(d) > len(schema_keys):
            d = {k: v for k, v in d.items() if k in schema_keys}
        else:
            for k in list(d.keys()):
                if k not in schema_keys:
                    del d[k]
        iid = str(d.get("id") or "")
        stored = str(d.get("status") or "")
        served_status = columns.get(str(d.get("egregoreProjectId") or "")).serve(stored)
        d["status"] = served_status
        d["statusRaw"] = stored if stored != served_status else None
        d["ref"] = task_ref(ref_num)
        latest, count = summaries.get(iid, (None, 0))
        d["latestUpdate"] = latest
        d["updateCount"] = count
        d["activeReview"] = active_reviews.get(iid)
        d["reviewerId"] = None  # Write-only choice, never a standing or active projection.
        d["assignedAt"] = resolve_assigned_at(d, assigned_map.get(iid))
        d["canonicalItemRef"] = None
        d["boardSeq"] = _max_board_seq(a_last_seq)
        items.append(d)
        seen_ids.add(iid)
        sort_keys[iid] = (0, float(row_upd or 0.0), float(row_crt or 0.0))

    attach_item_association_summaries_dicts(conn, columns, items)

    # Read only the small overlay columns from board_items (skipping large description /
    # item_json / labels / decision blobs for the ~1,700 rows already in action_items).
    brows = conn.execute(
        """
        SELECT id, title, status, priority, owner, project_id, metadata_json, updated_at, created_at, last_seq
        FROM board_items
        ORDER BY updated_at DESC, created_at DESC
        """
    ).fetchall()

    overlay_by_id: dict[str, tuple[Any, ...]] = {}
    board_only_ids: list[str] = []
    for row in brows:
        bid = str(row[0])
        if bid in seen_ids:
            overlay_by_id[bid] = row
        elif bid not in archived_ids:
            board_only_ids.append(bid)

    empty_links = board_store._empty_link_projection
    for d in items:
        iid = str(d.get("id") or "")
        brow = overlay_by_id.get(iid)
        link_proj = links_by_item.get(iid) or empty_links()
        if brow is not None:
            b_title = str(brow[1])
            b_status = str(brow[2])
            b_priority = str(brow[3])
            b_owner = str(brow[4] or "")
            b_project_id = str(brow[5]) if brow[5] else None
            b_meta_raw = brow[6]
            b_meta = json.loads(b_meta_raw) if b_meta_raw and b_meta_raw != "{}" else {}
            b_updated_at = coerce_epoch_seconds_required(brow[7], 0.0)

            canonical_changed = (
                d.get("status") != b_status
                or d.get("title") != b_title
                or d.get("priority") != b_priority
            )
            d["status"] = b_status
            d["title"] = b_title
            d["priority"] = b_priority
            if b_owner and (not isinstance(d.get("assignee"), dict) or d["assignee"].get("id") != b_owner):
                d["assignee"] = {"id": b_owner, "name": b_owner}
                canonical_changed = True
            elif not b_owner and d.get("assignee") is not None:
                d["assignee"] = None
                canonical_changed = True
            if b_project_id is not None:
                d["egregoreProjectId"] = b_project_id
            d["boardLinks"] = link_proj["boardLinks"]
            d["linkedDocs"] = link_proj["linkedDocs"]
            d["childIds"] = link_proj["childIds"]
            d["parent_id"] = link_proj["parentId"] if link_proj["parentId"] is not None else d.get("parent_id")
            d["currentStep"] = b_meta.get("currentStep") if isinstance(b_meta.get("currentStep"), str) else None
            d["sortOrder"] = b_meta.get("sortOrder") if isinstance(b_meta.get("sortOrder"), (int, float)) else None
            d["steps"] = b_meta.get("steps") if isinstance(b_meta.get("steps"), list) else []
            b_upd_ms = _served_ms(b_updated_at)
            if canonical_changed and isinstance(d.get("updatedAt"), (int, float)) and b_upd_ms > int(d["updatedAt"]):
                d["updatedAt"] = b_upd_ms
            b_review = active_reviews.get(iid)
            if b_review is not None:
                d["activeReview"] = b_review
            d["boardSeq"] = _max_board_seq(d.get("boardSeq"), brow[9])
        else:
            d["boardLinks"] = link_proj["boardLinks"]
            d["linkedDocs"] = link_proj["linkedDocs"]
            if not d.get("parent_id") and link_proj["parentId"]:
                d["parent_id"] = link_proj["parentId"]
            d["childIds"] = link_proj["childIds"]
            d.setdefault("currentStep", None)
            d.setdefault("sortOrder", None)
            d.setdefault("steps", [])
            d["boardSeq"] = _max_board_seq(d.get("boardSeq"))

    planned_meta_all = {
        str(d.get("id") or ""): (
            str(d.get("egregoreProjectId") or "").strip() or None,
            str((d.get("assignee") or {}).get("id") or "").strip() or None if isinstance(d.get("assignee"), dict) else None,
        )
        for d in items
        if d.get("id")
    }
    planned_all = board_store.batch_project_planned_reviewers_conn(conn, planned_meta_all)
    for d in items:
        iid = str(d.get("id") or "")
        planned_pair = planned_all.get(iid)
        d["plannedReviewerId"] = planned_pair[0] if planned_pair else None
        d["plannedReviewerSource"] = planned_pair[1] if planned_pair else None

    if board_only_ids:
        aliases = board_store._batch_primary_aliases_conn(conn, board_only_ids)
        board_only_full: dict[str, tuple[Any, ...]] = {}
        for offset in range(0, len(board_only_ids), 500):
            chunk = board_only_ids[offset : offset + 500]
            placeholders = ",".join("?" for _ in chunk)
            for full_row in conn.execute(
                f"""
                SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                       project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                       decision_json, NULL, status_changed_at, completed_at, revision, last_seq,
                       created_at, updated_at
                FROM board_items
                WHERE id IN ({placeholders})
                """,
                chunk,
            ).fetchall():
                board_only_full[str(full_row[0])] = full_row
        for bid in board_only_ids:
            row = board_only_full.get(bid)
            if row is None:
                continue
            bitem = board_store._row_to_item_with_maps(
                row,
                alias=aliases.get(bid),
                active_review=active_reviews.get(bid),
                link_proj=links_by_item.get(bid) or empty_links(),
            )
            items.append(_board_only_to_lens_dict(bitem))
            sort_keys[bid] = (
                1,
                coerce_epoch_seconds_required(row[21], 0.0),
                coerce_epoch_seconds_required(row[20], 0.0),
            )

    attach_jira_metadata_dicts_conn(conn, items)
    return items, sort_keys


def _filter_lens_items(
    items: list[dict[str, Any]],
    *,
    project_id: Any = None,
    status: Any = None,
    owner: Any = None,
) -> list[dict[str, Any]]:
    if project_id is None and status is None and owner is None:
        return list(items)
    out = items
    if project_id is not None:
        out = [it for it in out if it.get("egregoreProjectId") == project_id]
    if status is not None:
        out = [it for it in out if it.get("status") == status]
    if owner is not None:
        out = [
            it
            for it in out
            if (isinstance(it.get("assignee"), dict) and it["assignee"].get("id") == owner)
            or it.get("owner") == owner
        ]
    return list(out)


# What a lean list leaves out: it is the bulk of the board, and one opened
# ticket brings its own with ``board.item_get``.
_LEFT_OUT_OF_LEAN = ("description", "boardLinks", "linkedDocs")
_UNTITLED = ("", "New action", "New Linear-linked action", "Untitled action")
_NOTHING = (None, "", [], {})
_ASSIGNED_KEYS = ("id", "ref", "title", "description", "status", "owner", "egregoreProjectId", "updatedAt", "boardSeq", "lean")


def _lean_lens_item(item: dict[str, Any]) -> dict[str, Any]:
    """One ticket for a slow line. ``lean`` says that something was left out, so
    a missing text is never taken for an empty one. Ideas are edited in their
    list and an untitled ticket is named by its text: both keep the text."""
    keeps_text = item.get("idea") is True or str(item.get("title") or "").strip() in _UNTITLED
    left_out = {
        key for key in _LEFT_OUT_OF_LEAN
        if item.get(key) and not (key == "description" and keeps_text)
    }
    lean = {
        key: value for key, value in item.items()
        if key not in left_out and (key in ("metadata", "boardLinks") or value not in _NOTHING)
    }
    if left_out:
        lean["lean"] = True
    return lean


def _assigned_to_people(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The tickets a person owns, as the Workspace section counts them: no
    subtasks of a ticket on the board, no ideas; only what one line shows."""
    ids = {item.get("id") for item in items}
    return [
        {key: value for key, value in _lean_lens_item(item).items() if key in _ASSIGNED_KEYS}
        for item in items
        if item.get("owner") in ("human", "mixed") and not item.get("idea")
        and item.get("parent_id") not in ids and item.get("status") not in ("done", "cancelled")
    ]


def _list_lens_items_cached_sync(
    *,
    project_id: Any = None,
    status: Any = None,
    owner: Any = None,
) -> dict[str, Any]:
    """Return ``{"items": ..., "headSeq": ...}`` using exact multi-table watermark
    caching + incremental delta patching + fast direct dict projection."""
    global _LENS_BOARD_LIST_CACHE

    conn = board_store._connect_ui_cache_db()
    try:
        board_store.ensure_board_schema(conn)
        file_key = _conn_file_key(conn)
        sv_row = conn.execute("PRAGMA schema_version").fetchone()
        schema_version = int(sv_row[0]) if sv_row is not None else -1

        conn.execute("BEGIN")
        try:
            head_seq, watermark = _read_board_list_watermark(conn)
            with _LENS_BOARD_LIST_CACHE_LOCK:
                cached = _LENS_BOARD_LIST_CACHE

            if (
                file_key is not None
                and cached is not None
                and cached.file_key == file_key
                and cached.schema_version == schema_version
                and cached.watermark == watermark
            ):
                if project_id is None and status is None and owner is None:
                    return cached.unfiltered_response
                return JsonReadyDict({
                    "items": _filter_lens_items(
                        cached.items,
                        project_id=project_id,
                        status=status,
                        owner=owner,
                    ),
                    "headSeq": cached.head_seq,
                })

            # Incremental delta path: when only a small batch of items/updates/docs
            # changed since cached.head_seq and columns/links/jira/agents are unchanged.
            # Any deletion in updates/documents fails closed to full rebuild so removed
            # latestUpdate/documentCount rows are never missed.
            updates_non_shrinking = (
                len(watermark[4]) >= 3
                and len(cached.watermark[4]) >= 3
                and int(watermark[4][0] or 0) >= int(cached.watermark[4][0] or 0)
            ) if cached is not None else False
            docs_non_shrinking = (
                len(watermark[5]) >= 3
                and len(cached.watermark[5]) >= 3
                and int(watermark[5][0] or 0) >= int(cached.watermark[5][0] or 0)
            ) if cached is not None else False
            no_bus_fallback_safe = (
                cached is not None
                and head_seq == cached.head_seq
                and watermark[1][0] == cached.watermark[1][0]
                and watermark[2][0] == cached.watermark[2][0]
                and (watermark[4] == cached.watermark[4] or int(watermark[4][2] or 0) > int(cached.watermark[4][2] or 0))
                and (watermark[5] == cached.watermark[5] or int(watermark[5][2] or 0) > int(cached.watermark[5][2] or 0))
            )

            patched_items: list[dict[str, Any]] | None = None
            patched_by_id: dict[str, dict[str, Any]] | None = None
            patched_sort: dict[str, tuple[int, float, float]] | None = None
            if (
                file_key is not None
                and cached is not None
                and cached.file_key == file_key
                and cached.schema_version == schema_version
                and updates_non_shrinking
                and docs_non_shrinking
                and (
                    (cached.head_seq > 0 and head_seq > cached.head_seq)
                    or no_bus_fallback_safe
                )
                # Unchanged: board_links, action_item_links, action_columns,
                # board_aliases, project_runtime_links, jira_* tables.
                and watermark[3] == cached.watermark[3]
                and watermark[6] == cached.watermark[6]
                and watermark[7] == cached.watermark[7]
                and watermark[8] == cached.watermark[8]
                and watermark[9] == cached.watermark[9]
                and watermark[10] == cached.watermark[10]
                and watermark[11] == cached.watermark[11]
                and watermark[12] == cached.watermark[12]
                and watermark[13] == cached.watermark[13]
            ):
                try:
                    from lens.bus import queue as bus_queue
                    from lens.domains.projects import board_lane

                    delta_allowed = True
                    if head_seq > cached.head_seq:
                        floor = bus_queue.tombstone_floor(conn, board_lane.LANE)
                        delta_allowed = cached.head_seq >= floor
                    if delta_allowed:
                        changed_ids: set[str] = set()
                        if head_seq > cached.head_seq:
                            for (iid,) in conn.execute(
                                "SELECT id FROM action_items WHERE last_seq > ?",
                                (cached.head_seq,),
                            ).fetchall():
                                if iid:
                                    changed_ids.add(str(iid))
                            for (iid,) in conn.execute(
                                "SELECT id FROM board_items WHERE last_seq > ?",
                                (cached.head_seq,),
                            ).fetchall():
                                if iid:
                                    changed_ids.add(str(iid))
                            for (iid,) in conn.execute(
                                "SELECT DISTINCT item_id FROM action_item_updates WHERE last_seq > ?",
                                (cached.head_seq,),
                            ).fetchall():
                                if iid:
                                    changed_ids.add(str(iid))
                            for (iid,) in conn.execute(
                                "SELECT DISTINCT item_id FROM action_item_documents WHERE last_seq > ?",
                                (cached.head_seq,),
                            ).fetchall():
                                if iid:
                                    changed_ids.add(str(iid))
                            raw_tombstones = bus_queue.tombstones_after(conn, board_lane.LANE, cached.head_seq)
                        else:
                            # Fallback when writes occurred without advancing head_seq:
                            # detect modified rows strictly by updated_at / rowid watermarks.
                            prev_a_upd = float(cached.watermark[1][1] or 0)
                            prev_b_upd = float(cached.watermark[2][1] or 0)
                            prev_u_rid = int(cached.watermark[4][2] or 0)
                            prev_d_rid = int(cached.watermark[5][2] or 0)
                            for (iid,) in conn.execute(
                                "SELECT id FROM action_items WHERE updated_at > ?",
                                (prev_a_upd,),
                            ).fetchall():
                                if iid:
                                    changed_ids.add(str(iid))
                            for (iid,) in conn.execute(
                                "SELECT id FROM board_items WHERE updated_at > ?",
                                (prev_b_upd,),
                            ).fetchall():
                                if iid:
                                    changed_ids.add(str(iid))
                            if watermark[4] != cached.watermark[4]:
                                for (iid,) in conn.execute(
                                    "SELECT DISTINCT item_id FROM action_item_updates WHERE rowid > ?",
                                    (prev_u_rid,),
                                ).fetchall():
                                    if iid:
                                        changed_ids.add(str(iid))
                            if watermark[5] != cached.watermark[5]:
                                for (iid,) in conn.execute(
                                    "SELECT DISTINCT item_id FROM action_item_documents WHERE rowid > ?",
                                    (prev_d_rid,),
                                ).fetchall():
                                    if iid:
                                        changed_ids.add(str(iid))
                            raw_tombstones = []
                        deleted_ids: set[str] = set()
                        for tkey, _seq, _at in raw_tombstones:
                            if tkey.startswith("item:"):
                                deleted_ids.add(tkey.split(":", 1)[1])

                        # Expand blocker dependents: if any changed/deleted item is a `blocks`
                        # source, its target tickets must be re-hydrated so `blocked`,
                        # `blockedByCount`, and `blockedByRefs` never go stale.
                        touched_sources = changed_ids | deleted_ids
                        if touched_sources:
                            from lens.domains.projects.action_item_associations import _extended_link_rows

                            src_list = sorted(touched_sources)
                            src_placeholders = ",".join("?" for _ in src_list)
                            for (tgt_id,) in conn.execute(
                                f"SELECT DISTINCT target_item_id FROM action_item_links "
                                f"WHERE kind = 'blocks' AND source_item_id IN ({src_placeholders})",
                                src_list,
                            ).fetchall():
                                if tgt_id:
                                    changed_ids.add(str(tgt_id))
                            for _lid, ext_src, ext_tgt, ext_kind, _ts, _by in _extended_link_rows(conn):
                                if str(ext_kind) == "blocks" and str(ext_src) in touched_sources and ext_tgt:
                                    changed_ids.add(str(ext_tgt))

                        # If head_seq didn't advance and no changed_ids were found (e.g.
                        # in-place edit with older/equal timestamp), fail closed to full rebuild.
                        if (head_seq > cached.head_seq or changed_ids) and len(changed_ids) <= 50:
                            from lens.domains.projects.action_column_rules import ColumnsCache
                            from lens.domains.projects.action_item_associations import attach_item_association_summaries
                            from lens.domains.projects.action_item_updates import (
                                batch_latest_assigned_at,
                                batch_update_summaries,
                                resolve_assigned_at,
                            )
                            from lens.domains.projects.action_items import _action_item_from_row, served_item

                            next_by_id = dict(cached.items_by_id)
                            next_sort = dict(cached.sort_keys)
                            for did in deleted_ids:
                                next_by_id.pop(did, None)
                                next_sort.pop(did, None)

                            ordered_changed = sorted(changed_ids - deleted_ids)
                            if ordered_changed:
                                placeholders = ",".join("?" for _ in ordered_changed)
                                arows = conn.execute(
                                    f"SELECT id, item_json, ref_number, archived_at, updated_at, created_at "
                                    f"FROM action_items WHERE id IN ({placeholders})",
                                    ordered_changed,
                                ).fetchall()
                                columns = ColumnsCache(conn)
                                summaries = batch_update_summaries(conn, ordered_changed)
                                assigned_map = batch_latest_assigned_at(conn, ordered_changed)
                                active_reviews = board_store.batch_project_active_reviews_conn(conn, ordered_changed)

                                active_models: list[Any] = []
                                active_id_set: set[str] = set()
                                archived_set: set[str] = set()
                                delta_served: list[Any] = []
                                delta_planned_meta: dict[str, tuple[str | None, str | None]] = {}
                                for row_id, item_json, ref_num, arch_at, row_upd, row_crt in arows:
                                    rid = str(row_id)
                                    if arch_at is not None:
                                        archived_set.add(rid)
                                        next_by_id.pop(rid, None)
                                        next_sort.pop(rid, None)
                                        continue
                                    served = served_item(columns, _action_item_from_row((item_json, ref_num)))
                                    if served.archivedAt is not None:
                                        archived_set.add(rid)
                                        next_by_id.pop(rid, None)
                                        next_sort.pop(rid, None)
                                        continue
                                    delta_served.append(served)
                                    delta_planned_meta[served.id] = (
                                        str(served.egregoreProjectId or "").strip() or None,
                                        str(served.assignee.id or "").strip() or None,
                                    )
                                    active_id_set.add(served.id)
                                    next_sort[served.id] = (0, float(row_upd or 0.0), float(row_crt or 0.0))

                                delta_planned = board_store.batch_project_planned_reviewers_conn(conn, delta_planned_meta)
                                for served in delta_served:
                                    latest, count = summaries.get(served.id, (None, 0))
                                    planned_pair = delta_planned.get(served.id)
                                    active_models.append(
                                        served.model_copy(
                                            update={
                                                "latestUpdate": latest,
                                                "updateCount": count,
                                                "activeReview": active_reviews.get(served.id),
                                                "plannedReviewerId": planned_pair[0] if planned_pair else None,
                                                "plannedReviewerSource": planned_pair[1] if planned_pair else None,
                                                "assignedAt": resolve_assigned_at(served, assigned_map.get(served.id)),
                                            }
                                        )
                                    )

                                if active_models:
                                    active_models = attach_item_association_summaries(conn, columns, active_models)

                                sub_ids = set(ordered_changed) - archived_set
                                hydrated = _project_lens_items_subset(conn, active_models, sub_ids)
                                seen_hydrated: set[str] = set()
                                for it in hydrated:
                                    iid = str(it.get("id") or "")
                                    seen_hydrated.add(iid)
                                    next_by_id[iid] = it
                                    if iid not in active_id_set:
                                        # board-only item
                                        next_sort[iid] = (
                                            1,
                                            float(it.get("updatedAt") or 0) / 1000.0,
                                            float(it.get("createdAt") or 0) / 1000.0,
                                        )
                                for cid in sub_ids - seen_hydrated:
                                    next_by_id.pop(cid, None)
                                    next_sort.pop(cid, None)

                            # Final safety check: total active action_items count must match SQLite.
                            expected_active_action = int(watermark[1][0] or 0) - int(watermark[1][3] or 0)
                            actual_active_action = sum(1 for k in next_by_id if next_sort.get(k, (1, 0, 0))[0] == 0)
                            if actual_active_action == expected_active_action:
                                ordered_keys = sorted(
                                    next_by_id.keys(),
                                    key=lambda k: (
                                        next_sort.get(k, (1, 0.0, 0.0))[0],
                                        -next_sort.get(k, (1, 0.0, 0.0))[1],
                                        -next_sort.get(k, (1, 0.0, 0.0))[2],
                                    ),
                                )
                                patched_items = [next_by_id[k] for k in ordered_keys]
                                patched_by_id = next_by_id
                                patched_sort = next_sort
                except Exception:
                    patched_items = None

            if patched_items is not None and patched_by_id is not None and patched_sort is not None:
                items = patched_items
                items_by_id = patched_by_id
                sort_keys = patched_sort
            else:
                items, sort_keys = _list_lens_items_direct_conn(conn)
                items_by_id = {str(it.get("id") or ""): it for it in items}

            unfiltered_response = JsonReadyDict({
                "items": items,
                "headSeq": head_seq,
            })
            if file_key is not None:
                entry = _LensBoardListCacheEntry(
                    file_key=file_key,
                    schema_version=schema_version,
                    watermark=watermark,
                    head_seq=head_seq,
                    items=items,
                    items_by_id=items_by_id,
                    sort_keys=sort_keys,
                    unfiltered_response=unfiltered_response,
                )
                with _LENS_BOARD_LIST_CACHE_LOCK:
                    _LENS_BOARD_LIST_CACHE = entry

            if project_id is None and status is None and owner is None:
                return unfiltered_response
            return JsonReadyDict({
                "items": _filter_lens_items(items, project_id=project_id, status=status, owner=owner),
                "headSeq": head_seq,
            })
        finally:
            if conn.in_transaction:
                conn.rollback()
    finally:
        conn.close()


class BoardService(CommandService):
    name = "board"

    @register_command
    async def item_create(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_create"""
        d = body.model_dump()
        requested_project = d.get("projectId", d.get("project_id", d.get("egregoreProjectId")))
        requested_parent = d.get("parentId", d.get("parent_id"))
        if str(d.get("projection") or "").lower() == "lens":
            from lens.domains.projects.action_items import action_item_create_impl, action_items_list_impl
            from lens.schemas import ActionItem, ActionItemCreateArgs, ActionItemDedupeResolution

            raw_links = d.get("links") or []
            for raw_link in raw_links:
                if not isinstance(raw_link, dict):
                    raise ValueError("Each link entry must be an object")
                l_kind = str(raw_link.get("kind") or "").strip()
                l_to_ref = str(raw_link.get("toRef") or raw_link.get("targetId") or raw_link.get("to_ref") or "").strip()
                if not l_kind or not l_to_ref:
                    raise ValueError("Each link requires non-empty kind and toRef/targetId")
            raw_item = dict(d.get("item") or {})
            if not raw_item:
                raw_item = {
                    "id": str(d.get("id") or ""),
                    "title": str(d.get("title") or ""),
                    "description": str(d.get("description") or ""),
                    "status": d.get("status") or "todo",
                    "priority": str(d.get("priority") or "medium"),
                    "metadata": d.get("metadata") or {"ticketType": d.get("subtype")},
                    "trackId": d.get("trackId") or d.get("track_id"),
                    "assignee": d.get("assignee") or ({"id": d["owner"], "name": d["owner"]} if d.get("owner") else {}),
                    "createdAt": int(d.get("createdAt") or int(board_store.time.time() * 1000)),
                    "updatedAt": int(d.get("updatedAt") or int(board_store.time.time() * 1000)),
                }
            if requested_project is not None:
                raw_item.setdefault("egregoreProjectId", requested_project)
            if requested_parent is not None:
                raw_item.setdefault("parent_id", requested_parent)
            top_reviewer = d.get("reviewerId") if "reviewerId" in d else d.get("reviewer_id")
            if top_reviewer is not None and "reviewerId" not in raw_item:
                raw_item["reviewerId"] = top_reviewer
            raw_dedupe = d.get("dedupeResolution") or d.get("dedupe_resolution")
            dedupe_resolution = (
                ActionItemDedupeResolution.model_validate(raw_dedupe)
                if isinstance(raw_dedupe, dict)
                else None
            )
            created = await action_item_create_impl(
                ActionItemCreateArgs(
                    item=ActionItem.model_validate(raw_item),
                    expected_parent_project_id=d.get("expectedParentProjectId") or d.get("expected_parent_project_id"),
                    dedupe_resolution=dedupe_resolution,
                ),
                app_handle,
                board_links=raw_links,
                ticket=True,
            )
            from lens.stores.blocking import run_blocking

            return await run_blocking(lambda: _hydrate_single_lens_item_sync(created.id))
        return board_store.create_item(
            validate_ticket=True,
            title=str(d.get("title") or ""),
            item_type=str(d.get("type") or d.get("itemType") or "ticket"),
            subtype=str(d.get("subtype") or ""),
            description=str(d.get("description") or ""),
            status=d.get("status"),
            priority=str(d.get("priority") or "medium"),
            owner=str(d.get("owner") or ""),
            required_role=str(d.get("requiredRole") or d.get("required_role") or ""),
            project_id=requested_project,
            track_id=d.get("trackId") or d.get("track_id"),
            turn_over_when=d.get("turnOverWhen") or d.get("turn_over_when"),
            labels=d.get("labels"),
            metadata=d.get("metadata"),
            decision=d.get("decision"),
            decides_item_ids=d.get("decidesItemIds") or d.get("decides_item_ids"),
            parent_id=requested_parent,
            links=d.get("links"),
            item_id=d.get("id"),
            actor=str(d.get("actor") or "user"),
        )

    @register_command
    async def item_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_get"""
        d = body.model_dump()
        iid = str(d.get("id") or d.get("itemId") or "")
        ref = str(d.get("ref") or "").strip() or None
        if str(d.get("projection") or "").lower() == "lens":
            from lens.stores.blocking import run_blocking

            return await run_blocking(lambda: _hydrate_single_lens_item_sync(iid, ref=ref))
        return board_store.get_item(iid or (ref or ""))

    @register_command
    async def items_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.items_get"""
        d = body.model_dump()
        raw_ids = d.get("ids") if isinstance(d.get("ids"), list) else []
        raw_refs = d.get("refs") if isinstance(d.get("refs"), list) else []
        if str(d.get("projection") or "").lower() == "lens":
            from lens.stores.blocking import run_blocking

            return await run_blocking(lambda: _hydrate_lens_items_batch_sync(raw_ids, raw_refs))
        out: list[dict[str, Any]] = []
        seen: set[str] = set()
        for token in (*raw_ids, *raw_refs):
            key = str(token or "").strip()
            if not key:
                continue
            try:
                item = board_store.get_item(key)
            except Exception:
                continue
            iid = str(item.get("id") or "")
            if iid and iid not in seen:
                seen.add(iid)
                out.append(item)
        return {"items": out}

    @register_command
    async def items_links(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.items_links"""
        d = body.model_dump()
        pid = str(d.get("projectId") or d.get("project_id") or "")
        raw_kinds = d.get("kinds") if isinstance(d.get("kinds"), list) else None
        from lens.stores.blocking import run_blocking

        return await run_blocking(lambda: _list_project_item_links_sync(pid, raw_kinds))

    @register_command
    async def items_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.items_list"""
        d = body.model_dump()
        if str(d.get("projection") or "").lower() == "lens":
            from lens.stores.blocking import run_blocking

            pid = d.get("projectId") or d.get("project_id")
            st = d.get("status")
            owner = d.get("owner")
            listed = await run_blocking(
                lambda: _list_lens_items_cached_sync(project_id=pid, status=st, owner=owner)
            )
            if d.get("assigned") is True:
                return JsonReadyDict({"items": _assigned_to_people(listed["items"]), "headSeq": listed["headSeq"]})
            if d.get("lean") is True:
                return JsonReadyDict({"items": [_lean_lens_item(item) for item in listed["items"]],
                                      "headSeq": listed["headSeq"]})
            return listed
        return {
            "items": board_store.list_items(
                project_id=d.get("projectId") or d.get("project_id"),
                item_type=d.get("type") or d.get("itemType"),
                status=d.get("status"),
                owner=d.get("owner"),
            )
        }

    @register_command
    async def item_update(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_update"""
        d = body.model_dump()
        if str(d.get("projection") or "").lower() == "lens":
            from lens.domains.projects.action_items import action_item_update_impl, action_items_list_impl
            from lens.schemas import ActionItemUpdateArgs

            raw_patch = d.get("patch") if isinstance(d.get("patch"), dict) else d.get("item")
            if not isinstance(raw_patch, dict):
                raw_patch = {
                    k: v
                    for k, v in d.items()
                    if k
                    not in (
                        "id",
                        "itemId",
                        "projection",
                        "expectedUpdatedAt",
                        "expected_updated_at",
                        "expectedProjectId",
                        "expected_project_id",
                        "expectedParentProjectId",
                        "expected_parent_project_id",
                        "updateNote",
                        "update_note",
                        "updateAuthor",
                        "update_author",
                        "updateSource",
                        "update_source",
                        "deferDiscussionCloseMs",
                        "defer_discussion_close_ms",
                        "requirePendingDiscussionClose",
                        "require_pending_discussion_close",
                        "actor",
                    )
                }
            target_id = str(d.get("id") or d.get("itemId") or raw_patch.get("id") or "").strip()
            clean_patch = {k: v for k, v in raw_patch.items() if k not in ("id", "boardLinks", "linkedDocs", "childIds", "activeReview", "plannedReviewerId", "plannedReviewerSource", "latestUpdate", "updateCount", "assignedAt", "boardSeq")}
            # A lean ticket never had its text: what it says about it is not an edit.
            if clean_patch.pop("lean", None):
                clean_patch.pop("description", None)
            defer_close_ms = (
                d.get("deferDiscussionCloseMs")
                if "deferDiscussionCloseMs" in d
                else d.get("defer_discussion_close_ms")
            )
            require_pending_close = bool(
                d.get("requirePendingDiscussionClose")
                if "requirePendingDiscussionClose" in d
                else d.get("require_pending_discussion_close", False)
            )
            updated = await action_item_update_impl(
                ActionItemUpdateArgs(
                    id=target_id,
                    patch=clean_patch,
                    expected_updated_at=d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at"),
                    expected_project_id=d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id"),
                    expected_parent_project_id=d.get("expectedParentProjectId") if "expectedParentProjectId" in d else d.get("expected_parent_project_id"),
                    update_note=d.get("updateNote") if "updateNote" in d else d.get("update_note"),
                    update_author=d.get("updateAuthor") if "updateAuthor" in d else d.get("update_author"),
                    update_source=d.get("updateSource") if "updateSource" in d else d.get("update_source"),
                    defer_discussion_close_ms=defer_close_ms,
                    require_pending_discussion_close=require_pending_close,
                ),
                app_handle,
            )
            from lens.stores.blocking import run_blocking

            return await run_blocking(lambda: _hydrate_single_lens_item_sync(updated.id))
        kwargs: dict[str, Any] = {"actor": str(d.get("actor") or "user")}
        for wire_k, py_k in (
            ("title", "title"),
            ("description", "description"),
            ("status", "status"),
            ("priority", "priority"),
            ("owner", "owner"),
            ("requiredRole", "required_role"),
            ("required_role", "required_role"),
            ("projectId", "project_id"),
            ("project_id", "project_id"),
            ("trackId", "track_id"),
            ("track_id", "track_id"),
            ("turnOverWhen", "turn_over_when"),
            ("labels", "labels"),
            ("metadata", "metadata"),
        ):
            if wire_k in d:
                kwargs[py_k] = d[wire_k]
        if "actorRole" in d or "actor_role" in d:
            kwargs["actor_role"] = d.get("actorRole") or d.get("actor_role")
        if "parkCurrent" in d or "park_current" in d:
            kwargs["park_current"] = bool(d.get("parkCurrent", d.get("park_current", False)))
        return board_store.update_item(str(d.get("id") or d.get("itemId") or ""), **kwargs)

    @register_command
    async def item_start(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_start"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        park_id = d.get("parkCurrentItemId") or d.get("park_current_item_id")
        try:
            item = board_store.start_item(
                item_id=item_id,
                agent_id=d.get("agentId") or d.get("agent_id"),
                park_current_item_id=str(park_id) if isinstance(park_id, str) and park_id.strip() else None,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
            )
            return {
                "ok": True,
                "item": item,
                "parkedItem": item.get("parkedItem"),
                "event": item.get("event"),
            }
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except (board_store.AlreadyInProgressError, board_store.StaleConflictError) as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def item_pause(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_pause"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        try:
            item = board_store.pause_item(
                item_id=item_id,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
                reason=str(d.get("reason") or ""),
            )
            return {"ok": True, "item": item, "event": item.get("event")}
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def item_close(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_close"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        exp_updated = d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at")
        exp_project = d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id")
        defer_close_ms = (
            d.get("deferDiscussionCloseMs")
            if "deferDiscussionCloseMs" in d
            else d.get("defer_discussion_close_ms")
        )
        outcome = d.get("outcome") if "outcome" in d else d.get("disposition")
        status = d.get("status")
        try:
            item = board_store.close_item(
                item_id=item_id,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
                reason=str(d.get("reason") or ""),
                outcome=str(outcome) if outcome is not None else None,
                status=str(status) if status is not None else None,
                expected_updated_at=exp_updated,
                expected_project_id=exp_project,
                defer_discussion_close_ms=defer_close_ms,
            )
            canonical_item = item.get("canonicalItem")
            if canonical_item is None:
                canonical_item = _board_only_to_lens_dict(item)
            return {
                "ok": True,
                "item": item,
                "canonicalItem": canonical_item,
                "event": item.get("event"),
            }
        except board_store.StaleConflictError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except board_store.NotReadyToCloseError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except board_store.ClosePolicyRefusedError as exc:
            return {
                "ok": False,
                "code": exc.code,
                "message": str(exc),
                "allowedClosers": exc.allowed_closers,
            }
        except board_store.InvalidCloseOutcomeError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def close_policy_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.close_policy_get"""
        d = body.model_dump()
        res = board_store.get_close_policy(d.get("projectId") or d.get("project_id"))
        return {"ok": True, **res}

    @register_command
    async def close_policy_set(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.close_policy_set"""
        d = body.model_dump()
        policy = d.get("policy")
        if not isinstance(policy, dict):
            return {"ok": False, "code": "INVALID_INPUT", "message": "policy object is required"}
        try:
            return board_store.set_close_policy(
                project_id=d.get("projectId") or d.get("project_id"),
                policy=policy,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
            )
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}

    @register_command
    async def sync_config_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.sync_config_get"""
        d = body.model_dump()
        return board_store.get_sync_config(d.get("pluginId") or d.get("plugin_id"))

    @register_command
    async def sync_config_set(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.sync_config_set"""
        d = body.model_dump()
        try:
            return board_store.set_sync_config(
                plugin_id=d.get("pluginId") or d.get("plugin_id"),
                mode=str(d.get("mode") or ""),
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
            )
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_INPUT", "message": str(exc)}

    @register_command
    async def switch_request(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.switch_request"""
        d = body.model_dump()
        return board_store.request_ticket_switch(
            from_item_id=str(d.get("fromItemId") or d.get("from_item_id") or ""),
            to_item_id=str(d.get("toItemId") or d.get("to_item_id") or ""),
            agent_id=str(d.get("agentId") or d.get("agent_id") or d.get("actor") or ""),
            reason=str(d.get("reason") or ""),
            actor=d.get("actor"),
        )

    @register_command
    async def link_add(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.link_add"""
        d = body.model_dump()
        exp_proj = d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id")
        exp_upd = d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at")
        try:
            return board_store.add_link(
                from_id=str(d.get("fromId") or d.get("from_id") or ""),
                kind=str(d.get("kind") or ""),
                to_type=str(d.get("toType") or d.get("to_type") or "item"),
                to_ref=str(d.get("toRef") or d.get("to_ref") or ""),
                to_version=d.get("toVersion") or d.get("to_version"),
                metadata=d.get("metadata"),
                actor=str(d.get("actor") or "user"),
                origin=str(d.get("origin") or "manual"),
                rule=d.get("rule"),
                doc_state=d.get("docState") or d.get("doc_state"),
                expected_project_id=exp_proj,
                expected_updated_at=exp_upd,
            )
        except board_store.StaleConflictError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}

    @register_command
    async def link_remove(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.link_remove"""
        d = body.model_dump()
        try:
            res = board_store.remove_link(
                item_id=str(d.get("itemId") or d.get("item_id") or ""),
                link_id=str(d.get("linkId") or d.get("link_id") or ""),
                suppress_auto=bool(d.get("suppressAuto", d.get("suppress_auto", True))),
                actor=_IPC_OPERATOR_ACTOR,
            )
            return {"ok": True, **res}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def links_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.links_list"""
        d = body.model_dump()
        return {
            "links": board_store.list_links(
                str(d.get("itemId") or d.get("item_id") or d.get("id") or ""),
                include_inactive=bool(d.get("includeInactive", False)),
            )
        }

    @register_command
    async def review_round_start(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.review_round_start"""
        d = body.model_dump()
        result = board_store.start_review_round(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            reviewer_id=d.get("reviewerId") or d.get("reviewer_id"),
            pin=d.get("pin"),
            actor=str(d.get("actor") or "user"),
        )
        # R2: non-blocking deterministic reminder if zero branch/worktree/doc links at handoff
        reminder = board_attribution.evaluate_missing_link_at_handoff(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            session_id=str(d.get("sessionId") or d.get("actor") or "_"),
        )
        if reminder is not None:
            result["reminder"] = reminder
        return result

    @register_command
    async def review_verdict_record(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.review_verdict_record"""
        d = body.model_dump()
        return board_store.record_review_verdict(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            round_ref=str(d.get("roundRef") or d.get("round_ref") or ""),
            verdict=str(d.get("verdict") or ""),
            body=str(d.get("body") or ""),
            receipt=d.get("receipt"),
            repro=d.get("repro"),
            hold_reasons=d.get("holdReasons") or d.get("hold_reasons"),
            actor=str(d.get("actor") or "reviewer"),
        )

    @register_command
    async def review_rounds_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.review_rounds_list"""
        d = body.model_dump()
        return {"rounds": board_store.list_review_rounds(str(d.get("itemId") or d.get("item_id") or ""))}

    @register_command
    async def events_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.events_list"""
        d = body.model_dump()
        return {
            "events": board_store.list_events(
                str(d.get("itemId") or d.get("item_id") or ""),
                limit=int(d.get("limit") or 100),
            )
        }

    @register_command
    async def hook_intents_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.hook_intents_list"""
        d = body.model_dump()
        return {
            "intents": board_hooks.list_hook_intents(
                item_id=d.get("itemId") or d.get("item_id"),
                state=d.get("state"),
            )
        }

    @register_command
    async def hook_flush(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.hook_flush"""
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        return {"delivered": await run_blocking(board_hooks.flush_due_intents, sender=sender)}

    @register_command
    async def reminder_tick(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.reminder_tick"""
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        facts = d.get("runtimeFacts")
        if not isinstance(facts, dict):
            facts = await board_delivery.collect_nexus_runtime_facts_async(app_handle)
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        sent = await run_blocking(board_hooks.evaluate_reminders, runtime_facts=facts, sender=sender)
        return {"sent": sent}

    @register_command
    async def msg_send(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_send"""
        from lens.domains.board import inbox as board_inbox
        from lens.domains.projects.ticket_caller import caller as ticket_caller_var
        from lens.stores.blocking import run_blocking

        peer = ticket_caller_var.get()
        if not isinstance(peer, tuple) or len(peer) != 2 or not peer[0] or peer[1] not in ("agent", "operator"):
            raise PermissionError("Verified local caller identity is required")
        actor_id, _actor_kind = peer
        d = body.model_dump()
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        return await run_blocking(
            board_inbox.send_message,
            to=str(d.get("to") or ""),
            topic=str(d.get("topic") or ""),
            body=str(d.get("body") or d.get("message") or ""),
            priority=str(d.get("priority") or "normal"),
            urgency=str(d["urgency"]) if d.get("urgency") is not None else None,
            reason=str(d["reason"]) if d.get("reason") is not None else None,
            answer_expected=bool(d.get("answerExpected", False)),
            reply_with=str(d.get("replyWith") or ""),
            link=str(d.get("link") or ""),
            envelope=bool(d.get("envelope", False)),
            sender_id=str(actor_id),
            sender=sender,
        )

    @register_command
    async def msg_infraction_record(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_infraction_record"""
        from lens.domains.board import inbox as board_inbox
        from lens.domains.projects.ticket_caller import caller as ticket_caller_var
        from lens.stores.blocking import run_blocking

        peer = ticket_caller_var.get()
        if not isinstance(peer, tuple) or len(peer) != 2 or not peer[0] or peer[1] not in ("agent", "operator"):
            raise PermissionError("Verified PM or operator identity is required")
        actor_id, actor_kind = peer
        await run_blocking(board_inbox.require_pm_or_operator, str(actor_id), actor_kind=str(actor_kind))
        d = body.model_dump()
        return await run_blocking(
            board_inbox.record_infraction,
            agent_id=str(d.get("agentId") or d.get("agent") or ""),
            reason=str(d.get("reason") or ""),
            issued_by=str(actor_id),
            message_id=str(d.get("messageId") or ""),
            note=str(d.get("note") or ""),
        )

    @register_command
    async def msg_shadow_ban_lift(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_shadow_ban_lift"""
        from lens.domains.board import inbox as board_inbox
        from lens.domains.projects.ticket_caller import caller as ticket_caller_var
        from lens.stores.blocking import run_blocking

        peer = ticket_caller_var.get()
        if not isinstance(peer, tuple) or len(peer) != 2 or not peer[0] or peer[1] not in ("agent", "operator"):
            raise PermissionError("Verified PM or operator identity is required")
        actor_id, actor_kind = peer
        await run_blocking(board_inbox.require_pm_or_operator, str(actor_id), actor_kind=str(actor_kind))
        d = body.model_dump()
        return await run_blocking(
            board_inbox.lift_shadow_ban,
            agent_id=str(d.get("agentId") or d.get("agent") or ""),
            lifted_by=str(actor_id),
        )

    @register_command
    async def msg_attention_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_attention_list"""
        from lens.domains.board import inbox as board_inbox
        from lens.domains.projects.ticket_caller import caller as ticket_caller_var
        from lens.stores.blocking import run_blocking

        peer = ticket_caller_var.get()
        if not isinstance(peer, tuple) or len(peer) != 2 or not peer[0] or peer[1] not in ("agent", "operator"):
            raise PermissionError("Verified PM or operator identity is required")
        actor_id, actor_kind = peer
        await run_blocking(board_inbox.require_pm_or_operator, str(actor_id), actor_kind=str(actor_kind))
        d = body.model_dump()
        items = await run_blocking(
            board_inbox.list_attention_items,
            recipient_id=str(d["recipient"]) if d.get("recipient") is not None else None,
            unreported_only=bool(d.get("unreportedOnly", True)),
            limit=int(d.get("limit") or 200),
        )
        return {"items": items}

    @register_command
    async def msg_attention_mark_reported(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_attention_mark_reported"""
        from lens.domains.board import inbox as board_inbox
        from lens.domains.projects.ticket_caller import caller as ticket_caller_var
        from lens.stores.blocking import run_blocking

        peer = ticket_caller_var.get()
        if not isinstance(peer, tuple) or len(peer) != 2 or not peer[0] or peer[1] not in ("agent", "operator"):
            raise PermissionError("Verified PM or operator identity is required")
        actor_id, actor_kind = peer
        await run_blocking(board_inbox.require_pm_or_operator, str(actor_id), actor_kind=str(actor_kind))
        d = body.model_dump()
        raw_ids = d.get("ids") or []
        count = await run_blocking(
            board_inbox.mark_attention_reported,
            ids=[str(x) for x in raw_ids],
        )
        return {"markedReported": count}

    @register_command
    async def inbox_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.inbox_list"""
        from lens.domains.board import inbox as board_inbox

        d = body.model_dump()
        return {
            "messages": board_inbox.list_inbox(
                str(d.get("recipient") or d.get("to") or d.get("agent") or ""),
                unread_only=bool(d.get("unreadOnly", True)),
            )
        }

    @register_command
    async def inbox_read(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.inbox_read"""
        from lens.domains.board import inbox as board_inbox

        d = body.model_dump()
        count = board_inbox.mark_inbox_read(
            str(d.get("recipient") or d.get("to") or d.get("agent") or ""),
            message_ids=d.get("messageIds") or d.get("ids"),
        )
        return {"markedRead": count}

    @register_command
    async def inbox_tick(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.inbox_tick"""
        from pathlib import Path
        from lens.domains.board import inbox as board_inbox
        from lens.domains.board import scheduler as board_scheduler

        d = body.model_dump()
        facts = d.get("runtimeFacts")
        if not isinstance(facts, dict):
            facts = await board_delivery.collect_nexus_runtime_facts_async(app_handle)
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        digest_sec = (
            int(d["digestIntervalSec"])
            if d.get("digestIntervalSec") is not None
            else board_scheduler._resolve_digest_interval_sec()
        )
        overflow_chars = (
            int(d["overflowMaxChars"])
            if d.get("overflowMaxChars") is not None
            else board_scheduler._resolve_overflow_max_chars()
        )
        raw_dir = d.get("overflowDir")
        overflow_dir = Path(str(raw_dir)) if raw_dir else board_scheduler._resolve_overflow_dir()
        from lens.stores.blocking import run_blocking

        notices = await run_blocking(
            board_inbox.evaluate_inbox_digests,
            runtime_facts=facts,
            sender=sender,
            digest_interval_sec=digest_sec,
            overflow_max_chars=overflow_chars,
            overflow_dir=overflow_dir,
        )
        return {"notices": notices}

    @register_command
    async def scheduler_status(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.scheduler_status"""
        from lens.domains.board.scheduler import default_board_scheduler

        return default_board_scheduler().status()

    @register_command
    async def activity_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.activity_list"""
        d = body.model_dump()
        return board_attribution.list_activity(
            str(d.get("itemId") or d.get("item_id") or ""),
            cursor=d.get("cursor"),
            limit=int(d.get("limit") or 50),
            kinds=d.get("kinds"),
        )

    @register_command
    async def unattributed_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.unattributed_list"""
        d = body.model_dump()
        return {
            "items": board_attribution.list_unattributed(
                include_within_grace=bool(d.get("includeWithinGrace", False)),
                limit=int(d.get("limit") or 100),
            )
        }

    @register_command
    async def unattributed_resolve(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.unattributed_resolve"""
        d = body.model_dump()
        try:
            res = board_attribution.resolve_unattributed(
                entry_id=str(d.get("id") or d.get("entryId") or ""),
                action=str(d.get("action") or ""),
                item_id=d.get("itemId") or d.get("item_id"),
                actor=_IPC_OPERATOR_ACTOR,
            )
            return {"ok": True, **res}
        except ValueError as exc:
            msg = str(exc)
            code = "NOT_FOUND" if msg.startswith("Unknown ") else "INVALID_INPUT"
            return {"ok": False, "code": code, "message": msg}

    @register_command
    async def attribution_ingest(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.attribution_ingest"""
        d = body.model_dump()
        envelope = d.get("envelope") if isinstance(d.get("envelope"), dict) else d
        return board_attribution.ingest_event(
            envelope,
            skip_unattributed=bool(d.get("skipUnattributed", False)),
            skip_reminders=bool(d.get("skipReminders", False)),
        )

    @register_command
    async def link_reattribute(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.link_reattribute"""
        d = body.model_dump()
        try:
            res = board_attribution.reattribute_link(
                target_item_ref=str(d.get("toItemRef") or d.get("toItemId") or d.get("targetItemRef") or d.get("targetItemId") or ""),
                link_id=d.get("linkId") or d.get("link_id"),
                commit_sha=d.get("commitSha") or d.get("commit_sha") or d.get("sha"),
                to_ref=d.get("toRef") or d.get("to_ref"),
                from_item_ref=d.get("fromItemRef") or d.get("fromItemId") or d.get("from_item_ref"),
                actor=_IPC_OPERATOR_ACTOR,
            )
            return {"ok": True, **res}
        except ValueError as exc:
            msg = str(exc)
            code = "NOT_FOUND" if msg.startswith(("Unknown ", "No matching ")) else "INVALID_INPUT"
            return {"ok": False, "code": code, "message": msg}

    @register_command
    async def pact_git_scan(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.pact_git_scan"""
        from pathlib import Path
        from lens.domains.board import pact_git_reader

        d = body.model_dump()
        raw_dirs = d.get("recordingsDirs") or d.get("recordings_dirs")
        roots = [Path(str(p)).expanduser() for p in raw_dirs if str(p).strip()] if isinstance(raw_dirs, list) else None
        return pact_git_reader.scan_pact_git_incremental(
            roots=roots,
            max_wall_ms=int(d.get("maxWallMs") or pact_git_reader.DEFAULT_INCREMENTAL_WALL_MS),
            max_files=int(d.get("maxFiles") or pact_git_reader.DEFAULT_INCREMENTAL_MAX_FILES),
            max_traces_per_file=int(
                d.get("maxTracesPerFile") or pact_git_reader.DEFAULT_INCREMENTAL_MAX_TRACES_PER_FILE
            ),
            max_envelopes=int(d.get("maxEnvelopes") or pact_git_reader.DEFAULT_INCREMENTAL_MAX_ENVELOPES),
        )

    @register_command
    async def backfill_git_work(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.backfill_git_work"""
        from pathlib import Path
        from lens.domains.board import pact_git_reader

        d = body.model_dump()
        raw_dirs = d.get("recordingsDirs") or d.get("recordings_dirs")
        roots = [Path(str(p)).expanduser() for p in raw_dirs if str(p).strip()] if isinstance(raw_dirs, list) else None
        since = d.get("since", pact_git_reader.DEFAULT_BACKFILL_SINCE)
        try:
            return {
                "ok": True,
                **pact_git_reader.backfill_git_work_from_pact(
                    since=since,
                    roots=roots,
                    max_files=int(d.get("maxFiles") or pact_git_reader.DEFAULT_BACKFILL_MAX_FILES),
                    max_wall_ms=int(d.get("maxWallMs") or pact_git_reader.DEFAULT_BACKFILL_WALL_MS),
                    dry_run=bool(d.get("dryRun", d.get("dry_run", False))),
                ),
            }
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_INPUT", "message": str(exc)}

    @register_command
    async def audit_run(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.audit_run"""
        from pathlib import Path

        d = body.model_dump()
        raw_root = d.get("nerveCenterRoot") or d.get("nerve_center_root")
        root = Path(str(raw_root)) if raw_root else None
        return board_attribution.run_deterministic_audit(nerve_center_root=root)

    @register_command
    async def reminder_check(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.reminder_check"""
        d = body.model_dump()
        trigger = str(d.get("trigger") or "R3").upper()
        if trigger == "R2":
            rem = board_attribution.evaluate_missing_link_at_handoff(
                item_id=str(d.get("itemId") or d.get("item_id") or ""),
                session_id=str(d.get("sessionId") or "_"),
            )
        else:
            rem = board_attribution.evaluate_unlinked_work_on_idle(
                agent_id=str(d.get("agentId") or d.get("agent_id") or ""),
                session_id=str(d.get("sessionId") or "_"),
                had_edits_or_commits=bool(d.get("hadEditsOrCommits", True)),
            )
        return {"reminder": rem}

    @register_command
    async def item_move_planning(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_move_planning"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        target_status = str(d.get("targetStatus") or d.get("target_status") or d.get("status") or "")
        pos = d.get("position") if "position" in d else d.get("sortOrder")
        exp_updated = d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at")
        exp_project = d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id")
        try:
            item = board_store.move_item_planning(
                item_id=item_id,
                target_status=target_status,
                position=int(pos) if pos is not None else None,
                expected_updated_at=exp_updated,
                expected_project_id=exp_project,
                actor=_IPC_OPERATOR_ACTOR,
            )
            if str(d.get("projection") or "").lower() == "lens":
                from lens.domains.projects.action_items import action_items_list_impl

                listed = await action_items_list_impl(app_handle)
                return {"ok": True, "item": _project_single_lens_item(item_id, listed.items), "event": item.get("event")}
            return {"ok": True, "item": item, "event": item.get("event")}
        except board_store.StaleConflictError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_PLANNING_MOVE", "message": str(exc)}

    @register_command
    async def item_delete(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_delete"""
        from lens.domains.projects.action_items import action_item_delete_impl
        from lens.schemas import ActionItemDeleteArgs

        d = body.model_dump()
        item_id = str(d.get("id") or d.get("itemId") or "").strip()
        if not item_id:
            return {"ok": False, "code": "INVALID_ARGS", "message": "id is required"}
        conn = board_store._connect_ui_cache_db()
        try:
            board_store.ensure_board_schema(conn)
            in_legacy = (
                conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_items'").fetchone() is not None
                and conn.execute("SELECT 1 FROM action_items WHERE id = ?", (item_id,)).fetchone() is not None
            )
        finally:
            conn.close()
        if in_legacy:
            result = await action_item_delete_impl(
                ActionItemDeleteArgs(
                    id=item_id,
                    delete_threads=bool(d.get("deleteThreads", d.get("delete_threads", False))),
                    expected_project_id=d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id"),
                ),
                app_handle, require_undo=d.get("requireUndo") is True, return_deletion=True,
            )
            return {"ok": True, "deleted": True, "id": item_id,
                    **({"deletion": result} if isinstance(result, str) else {})}
        conn = board_store._connect_ui_cache_db()
        try:
            board_store.ensure_board_schema(conn)
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM board_items WHERE id = ?", (item_id,)).fetchone() is None:
                conn.rollback()
                return {"ok": False, "code": "NOT_FOUND", "message": f"Unknown board item: {item_id}"}
            if (conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_items'").fetchone()
                    and conn.execute("SELECT 1 FROM action_items WHERE id=?", (item_id,)).fetchone()):
                raise RuntimeError("Ticket changed during deletion")
            from lens.domains.board.deleted_tickets import remember
            deletion = remember(conn, item_id, legacy=False)
            if not deletion and d.get("requireUndo") is True:
                raise RuntimeError("Undo is unavailable for this ticket")
            board_store.delete_legacy_action_item(conn, item_id, actor=_IPC_OPERATOR_ACTOR)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        board_store.board_lane.committed()
        return {"ok": True, "deleted": True, "id": item_id, **({"deletion": deletion} if deletion else {})}

    @register_command
    async def shared_discussions_enabled(self, body: _AnyArgs, app_handle: "AppHandle") -> bool:
        """wire: board.shared_discussions_enabled"""
        from lens.domains.board.deleted_tickets import shared_discussions_enabled
        from lens.domains.projects.action_items import _read_connection
        from lens.stores.blocking import run_blocking

        def read() -> bool:
            with _read_connection() as conn:
                return shared_discussions_enabled(conn)

        return await run_blocking(read)

    @register_command
    async def discussions_begin(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any] | None:
        """wire: board.discussions_begin (once at the start of Lens, by the main process)

        What the marker names; None while the former comments are in use. A
        data folder without any discussion gets the marker here."""
        from lens.domains.board.deleted_tickets import begin_shared_discussions
        from lens.stores.blocking import run_blocking

        return await run_blocking(begin_shared_discussions)

    @register_command
    async def discussion_outcomes(self, body: _AnyArgs, app_handle: "AppHandle") -> list[dict[str, Any]]:
        """wire: board.discussion_outcomes (committed answers awaiting a shared discussion write)"""
        import json
        from lens.domains.projects.action_items import _read_connection, _write_transaction
        from lens.stores.blocking import run_blocking
        from lens.stores.comments_moved import discussions_moved

        done = body.model_dump().get("done")

        def run() -> list[dict[str, Any]]:
            with (_write_transaction() if done else _read_connection()) as conn:
                if not discussions_moved(conn):
                    return []
                if isinstance(done, str):
                    conn.execute("DELETE FROM board_meta WHERE key = ?", ("decision_discussion:" + done,))
                    return []
                return [json.loads(row[0]) for row in conn.execute(
                    "SELECT value FROM board_meta WHERE key GLOB 'decision_discussion:*' ORDER BY rowid LIMIT 32"
                )]

        return await run_blocking(run)

    @register_command
    async def discussion_relinks(self, body: _AnyArgs, app_handle: "AppHandle") -> list[dict[str, Any]]:
        """wire: board.discussion_relinks (what the host still has to change in Nexus, in order)

        ``done`` first forgets one that the host has finished."""
        from lens.domains.projects.action_items import _read_connection, _write_transaction
        from lens.stores.blocking import run_blocking
        from lens.stores.comments_moved import forget_relink, pending_relinks

        done = body.model_dump().get("done")

        def run() -> list[dict[str, Any]]:
            if isinstance(done, str):
                with _write_transaction() as conn:
                    forget_relink(conn, done)
                    return pending_relinks(conn)
            with _read_connection() as conn:
                return pending_relinks(conn)

        return await run_blocking(run)

    @register_command
    async def item_undo_delete(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_undo_delete"""
        from lens.domains.board.deleted_tickets import undo, UndoRefused
        from lens.stores.blocking import run_blocking
        data = body.model_dump()
        item_id, deletion = data.get("id"), data.get("deletion")
        if not isinstance(item_id, str) or not item_id or not isinstance(deletion, str) or not deletion:
            return {"ok": False, "code": "INVALID_ARGS", "message": "Missing ticket ID or deletion"}
        try:
            skipped = await run_blocking(lambda: undo(item_id, deletion))
        except UndoRefused as error:
            return {"ok": False, "code": error.code, "message": str(error),
                    **({"parentRef": error.parent_ref} if error.parent_ref else {})}
        return {"ok": True, "id": item_id, "deletion": deletion, "restored": True, "skippedLinks": skipped}

    @register_command
    async def todo_reorder(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.todo_reorder"""
        d = body.model_dump()
        ids = d.get("orderedItemIds") or d.get("ordered_item_ids") or []
        return board_store.reorder_todo_items(
            ordered_item_ids=[str(i) for i in ids],
            project_id=d.get("projectId") or d.get("project_id"),
            actor=_IPC_OPERATOR_ACTOR,
        )

    @register_command
    async def nudge_pause_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.nudge_pause_get"""
        d = body.model_dump()
        return board_store.get_agent_nudge_pause(str(d.get("agentId") or d.get("agent_id") or ""))

    @register_command
    async def nudge_pause_set(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.nudge_pause_set"""
        d = body.model_dump()
        until_ms = d.get("untilMs") if "untilMs" in d else d.get("until_ms")
        try:
            return board_store.set_agent_nudge_pause(
                str(d.get("agentId") or d.get("agent_id") or ""),
                paused=bool(d.get("paused", False)),
                until_ms=int(until_ms) if until_ms is not None else None,
                actor=_IPC_OPERATOR_ACTOR,
            )
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_ARGS", "message": str(exc)}

    @register_command
    async def jira_connections(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_connections"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        return await run_blocking(jira_sync.list_jira_connections)

    @register_command
    async def jira_status(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_status"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        return await run_blocking(jira_sync.get_jira_status, project_id)

    @register_command
    async def jira_connect(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_connect"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        label = d.get("label") if "label" in d else None
        site_url = str(d.get("siteUrl") or d.get("site_url") or "")
        email = str(d.get("email") or "")
        token = str(d.get("token") or "")
        return await run_blocking(
            jira_sync.connect_jira,
            project_id,
            connection_id=connection_id,
            label=str(label) if label is not None else None,
            site_url=site_url,
            email=email,
            token=token,
        )

    @register_command
    async def jira_list_projects(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_list_projects"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        return await run_blocking(
            jira_sync.list_jira_projects,
            project_id,
            connection_id=connection_id,
        )

    @register_command
    async def jira_project_links(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_project_links"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        include_default = bool(d.get("includeDefault", d.get("include_default", False)))
        return await run_blocking(jira_sync.list_jira_project_links, include_default=include_default)

    @register_command
    async def jira_link_project(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_link_project"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        jira_project_key = (
            d.get("jiraProjectKey")
            if "jiraProjectKey" in d
            else d.get("jira_project_key")
            if "jira_project_key" in d
            else d.get("projectKey")
            if "projectKey" in d
            else d.get("project_key")
        )
        jira_project_name = (
            d.get("jiraProjectName")
            if "jiraProjectName" in d
            else d.get("jira_project_name")
            if "jira_project_name" in d
            else d.get("projectName")
            if "projectName" in d
            else d.get("project_name")
        )
        inbound_enabled = (
            d.get("inboundEnabled")
            if "inboundEnabled" in d
            else d.get("inbound_enabled")
            if "inbound_enabled" in d
            else None
        )
        inbound_receiver = (
            d.get("inboundReceiver")
            if "inboundReceiver" in d
            else d.get("inbound_receiver")
            if "inbound_receiver" in d
            else None
        )
        return await run_blocking(
            jira_sync.link_jira_project,
            project_id,
            connection_id=connection_id,
            jira_project_key=jira_project_key,
            jira_project_name=str(jira_project_name) if jira_project_name is not None else None,
            inbound_enabled=bool(inbound_enabled) if inbound_enabled is not None else None,
            inbound_receiver=bool(inbound_receiver) if inbound_receiver is not None else None,
        )

    @register_command
    async def jira_set_inbound(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_set_inbound"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        inbound_enabled = (
            d.get("inboundEnabled")
            if "inboundEnabled" in d
            else d.get("inbound_enabled")
            if "inbound_enabled" in d
            else None
        )
        inbound_receiver = (
            d.get("inboundReceiver")
            if "inboundReceiver" in d
            else d.get("inbound_receiver")
            if "inbound_receiver" in d
            else None
        )
        return await run_blocking(
            jira_sync.set_jira_inbound_settings,
            project_id,
            inbound_enabled=bool(inbound_enabled) if inbound_enabled is not None else None,
            inbound_receiver=bool(inbound_receiver) if inbound_receiver is not None else None,
        )

    @register_command
    async def jira_resolve_conflict(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_resolve_conflict"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("item_id") or d.get("id") or "").strip()
        choices = d.get("choices") if "choices" in d else d.get("choice")
        return await run_blocking(
            jira_sync.resolve_jira_conflict,
            item_id,
            choices=choices,
        )

    @register_command
    async def jira_list_statuses(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_list_statuses"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        jira_project_key = (
            d.get("jiraProjectKey")
            if "jiraProjectKey" in d
            else d.get("jira_project_key", d.get("projectKey", d.get("project_key")))
        )
        return await run_blocking(
            jira_sync.list_jira_statuses,
            project_id,
            connection_id=connection_id,
            jira_project_key=jira_project_key,
        )

    @register_command
    async def jira_set_status_mapping(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_set_status_mapping"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        status_mapping = d.get("statusMapping") if "statusMapping" in d else d.get("status_mapping")
        return await run_blocking(
            jira_sync.set_jira_status_mapping,
            project_id,
            status_mapping=status_mapping,
        )

    @register_command
    async def jira_list_users(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_list_users"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        jira_project_key = (
            d.get("jiraProjectKey")
            if "jiraProjectKey" in d
            else d.get("jira_project_key", d.get("projectKey", d.get("project_key")))
        )
        query = str(d.get("query") or "")
        return await run_blocking(
            jira_sync.list_jira_assignable_users,
            project_id,
            connection_id=connection_id,
            jira_project_key=jira_project_key,
            query=query,
        )

    @register_command
    async def jira_list_people(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_list_people"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        return await run_blocking(jira_sync.list_project_people, project_id)

    @register_command
    async def jira_upsert_person(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_upsert_person"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        person_id = d.get("personId") if "personId" in d else d.get("person_id")
        name = d.get("name")
        kind = str(d.get("kind") or "contact")
        return await run_blocking(
            jira_sync.upsert_project_person,
            project_id,
            person_id=str(person_id) if person_id is not None else None,
            name=str(name) if name is not None else None,
            kind=kind,
        )

    @register_command
    async def jira_link_person(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_link_person"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        person_id = d.get("personId") if "personId" in d else d.get("person_id")
        jira_account_id = d.get("jiraAccountId") if "jiraAccountId" in d else d.get("jira_account_id")
        jira_display_name = d.get("jiraDisplayName") if "jiraDisplayName" in d else d.get("jira_display_name")
        jira_avatar_url = d.get("jiraAvatarUrl") if "jiraAvatarUrl" in d else d.get("jira_avatar_url")
        person_name = d.get("personName") if "personName" in d else d.get("person_name")
        person_kind = str(d.get("personKind") or d.get("person_kind") or "contact")
        return await run_blocking(
            jira_sync.link_jira_person,
            project_id,
            person_id=str(person_id) if person_id is not None else None,
            jira_account_id=str(jira_account_id) if jira_account_id is not None else None,
            jira_display_name=str(jira_display_name) if jira_display_name is not None else None,
            jira_avatar_url=str(jira_avatar_url) if jira_avatar_url is not None else None,
            person_name=str(person_name) if person_name is not None else None,
            person_kind=person_kind,
        )

    @register_command
    async def jira_set_project(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_set_project"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        project_key = str(d.get("projectKey") or d.get("project_key") or "")
        project_name = d.get("projectName") if "projectName" in d else d.get("project_name")
        return await run_blocking(
            jira_sync.set_jira_project,
            project_id,
            project_key=project_key,
            project_name=str(project_name) if project_name is not None else None,
        )

    @register_command
    async def jira_disconnect_impact(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_disconnect_impact"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        return await run_blocking(jira_sync.get_jira_disconnect_impact, connection_id)

    @register_command
    async def jira_disconnect(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_disconnect"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        return await run_blocking(
            jira_sync.disconnect_jira,
            project_id,
            connection_id=connection_id,
        )

    @register_command
    async def jira_sync_now(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_sync_now"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        item_id = d.get("itemId") if "itemId" in d else d.get("item_id")
        include_done = bool(d.get("includeDone", d.get("include_done", False)))
        pull_only = bool(d.get("pullOnly", d.get("pull_only", False)))
        return await run_blocking(
            jira_sync.sync_now,
            connection_id=connection_id,
            project_id=project_id,
            item_id=str(item_id) if item_id else None,
            include_done=include_done,
            pull_only=pull_only,
        )
