"""Project Overview Activity Feed (T-306).

Reads directly from existing ``ui-cache.sqlite3`` tables via a bounded SQL
union query with deterministic keyset cursor pagination
``(created_at DESC, source_kind ASC, row_id DESC)``. No new event log table.
"""
from __future__ import annotations

import base64
from collections import OrderedDict
import json
import math
import sqlite3
import threading
from typing import TYPE_CHECKING, Any

from lens.domains.projects._helpers import _validate_project_id
from lens.domains.projects._read_cache import (
    sqlite_change_stamp,
    sqlite_file_stamp,
)
from lens.domains.projects.project_overview_activity import operator_json, overview_creator, overview_cte
from lens.schemas import (
    ProjectActivityEntry,
    ProjectActivityListArgs,
    ProjectActivityListResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

DEFAULT_LIMIT = 50
MAX_LIMIT = 100
MAX_ACTORS = 200
MAX_SUMMARY_CHARS = 300
_MAX_ACTIVITY_CACHE = 128
_MAX_FACETS_CACHE = 64

_CACHE_LOCK = threading.Lock()
_ACTIVITY_CACHE: OrderedDict[tuple[Any, ...], tuple[tuple[Any, ...], ProjectActivityListResult]] = OrderedDict()
_FACETS_CACHE: OrderedDict[tuple[str, str], tuple[tuple[Any, ...], tuple[list[str], list[str]]]] = OrderedDict()


def _clear_project_activity_cache() -> None:
    with _CACHE_LOCK:
        _ACTIVITY_CACHE.clear()
        _FACETS_CACHE.clear()


def _lru_put(cache: OrderedDict[Any, Any], key: Any, value: Any, limit: int) -> None:
    if key in cache:
        cache.move_to_end(key)
    cache[key] = value
    while len(cache) > limit:
        cache.popitem(last=False)


def _clean_line(raw: Any, fallback: str = "") -> str:
    if raw is None:
        return fallback
    text = " ".join(str(raw).split()).strip()
    if not text:
        return fallback
    if len(text) > MAX_SUMMARY_CHARS:
        return text[: MAX_SUMMARY_CHARS - 1].rstrip() + "…"
    return text


def _actor_from_obj(raw: Any) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return None
        try:
            parsed = json.loads(text)
        except Exception:
            return None
    else:
        parsed = raw
    if isinstance(parsed, str):
        cleaned = " ".join(parsed.split()).strip()
        return cleaned or None
    if isinstance(parsed, dict):
        for key in ("label", "name", "author", "agent", "id"):
            val = parsed.get(key)
            if isinstance(val, str):
                cleaned = " ".join(val.split()).strip()
                if cleaned:
                    return cleaned
    return None


def _extract_actor_from_json(
    primary_json: Any,
    fallback_json: Any,
    default_actor: Any,
) -> str:
    for candidate in (primary_json, fallback_json):
        found = _actor_from_obj(candidate)
        if found:
            return found
    default = str(default_actor or "user").strip()
    return default or "user"


def _encode_cursor(created_at: float, source_kind: str, row_id: str) -> str:
    payload = json.dumps([float(created_at), str(source_kind), str(row_id)], separators=(",", ":"))
    return base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii")


def _decode_cursor(cursor: str) -> tuple[float, str, str]:
    if not isinstance(cursor, str) or not cursor.strip() or len(cursor) > 512:
        raise ValueError("invalid activity cursor")
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        parsed = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        raise ValueError("invalid activity cursor") from exc
    if not isinstance(parsed, list) or len(parsed) != 3:
        raise ValueError("invalid activity cursor")
    ts, source_kind, row_id = parsed
    if (
        not isinstance(ts, (int, float))
        or isinstance(ts, bool)
        or not math.isfinite(float(ts))
        or not isinstance(source_kind, str)
        or not source_kind
        or not isinstance(row_id, str)
        or not row_id
    ):
        raise ValueError("invalid activity cursor")
    return float(ts), source_kind, row_id


def _existing_tables(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    return {str(row[0]) for row in rows}


def _wrap_branch_limit(sql: str, order_by: str, branch_limit: int | None) -> str:
    if branch_limit is None:
        return sql
    return f"SELECT * FROM ({sql}\nORDER BY {order_by}\nLIMIT ?)"


def _build_union_cte(
    tables: set[str],
    project_id: str,
    *,
    overview: bool = False,
    branch_limit: int | None = None,
) -> tuple[str, list[Any]]:
    branches: list[str] = []
    params: list[Any] = []

    def _add_branch(sql: str, order_by: str) -> None:
        branches.append(_wrap_branch_limit(sql, order_by, branch_limit))
        params.append(project_id)
        if branch_limit is not None:
            params.append(branch_limit)

    if "action_item_updates" in tables and "action_items" in tables:
        _add_branch(
            """
            SELECT
                'upd:' || u.id AS row_id,
                'action_item_update' AS source_kind,
                u.kind AS kind,
                u.auto AS auto,
                COALESCE(NULLIF(TRIM(u.author), ''), 'user') AS actor,
                u.body AS summary,
                u.created_at AS created_at,
                'ticket' AS target_kind,
                i.id AS target_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS target_ref,
                i.id AS ticket_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS ticket_ref
            FROM action_item_updates u
            JOIN action_items i ON i.id = u.item_id
            WHERE i.project_id = ?
            """,
            "u.created_at DESC, u.id DESC",
        )

    if "action_items" in tables:
        creator = ("lens_activity_creator(i.origin_json)" if overview else
                   "lens_actor_from_json(i.origin_json, i.assignee_json, 'user')")
        # One atomic Action Board write records both the transition and the
        # completion timestamp. Keep its attributed transition on Overview,
        # retaining completion-only records from imports and older boards.
        distinct_completion = ""
        if overview and "action_item_updates" in tables:
            distinct_completion = """AND NOT EXISTS (
                SELECT 1 FROM action_item_updates u WHERE u.item_id=i.id
                AND u.kind='status_change' AND u.auto=1 AND u.created_at=i.completed_at
            )"""
        closer = "'Unknown'" if overview else "lens_actor_from_json(i.assignee_json, i.origin_json, 'user')"
        _add_branch(
            f"""
            SELECT
                'item_created:' || i.id AS row_id,
                'ticket_created' AS source_kind,
                'ticket_created' AS kind,
                0 AS auto,
                {creator} AS actor,
                'Created ' || i.title AS summary,
                i.created_at AS created_at,
                'ticket' AS target_kind,
                i.id AS target_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS target_ref,
                i.id AS ticket_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS ticket_ref
            FROM action_items i
            WHERE i.project_id = ?
            """,
            "i.created_at DESC, i.id DESC",
        )

        _add_branch(
            f"""
            SELECT
                'item_closed:' || i.id AS row_id,
                'ticket_closed' AS source_kind,
                'ticket_closed' AS kind,
                0 AS auto,
                {closer} AS actor,
                'Closed ' || i.title AS summary,
                i.completed_at AS created_at,
                'ticket' AS target_kind,
                i.id AS target_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS target_ref,
                i.id AS ticket_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS ticket_ref
            FROM action_items i
            WHERE i.project_id = ? AND i.completed_at IS NOT NULL {distinct_completion}
            """,
            "i.completed_at DESC, i.id DESC",
        )

    if "action_decisions" in tables:
        _add_branch(
            """
            SELECT
                'dec_asked:' || d.id AS row_id,
                'decision_asked' AS source_kind,
                'decision_asked' AS kind,
                0 AS auto,
                lens_actor_from_json(d.asked_by_json, '', 'user') AS actor,
                'Asked: ' || d.title AS summary,
                d.created_at AS created_at,
                'decision' AS target_kind,
                d.id AS target_id,
                'D-' || d.ref_number AS target_ref,
                NULL AS ticket_id,
                NULL AS ticket_ref
            FROM action_decisions d
            WHERE d.project_id = ?
            """,
            "d.created_at DESC, d.id DESC",
        )

        if "action_decision_events" in tables:
            decision_kind = """CASE e.action
                WHEN 'change' THEN 'decision_changed'
                WHEN 'reopen' THEN 'decision_reopened'
                WHEN 'withdraw' THEN 'decision_withdrawn'
                ELSE 'decision_answered' END"""
            if overview:
                decision_kind = f"""CASE WHEN lens_activity_operator(e.by_json) AND e.action != 'imported'
                    THEN 'your_decision' ELSE {decision_kind} END"""
            _add_branch(
                f"""
                SELECT
                    'dec_evt:' || e.id AS row_id,
                    'decision_event' AS source_kind,
                    {decision_kind} AS kind,
                    0 AS auto,
                    lens_actor_from_json(e.by_json, '', 'user') AS actor,
                    CASE e.action
                        WHEN 'approve' THEN 'Answered: ' || d.title || COALESCE(' (' || NULLIF(TRIM(e.option_label), '') || ')', '')
                        WHEN 'change' THEN 'Changed answer: ' || d.title || COALESCE(' (' || COALESCE(NULLIF(TRIM(e.option_label), ''), NULLIF(TRIM(e.text), '')) || ')', '')
                        WHEN 'reopen' THEN 'Reopened: ' || d.title
                        WHEN 'withdraw' THEN 'Withdrew: ' || d.title
                        ELSE 'Answered: ' || d.title
                    END AS summary,
                    e.created_at AS created_at,
                    'decision' AS target_kind,
                    d.id AS target_id,
                    'D-' || d.ref_number AS target_ref,
                    NULL AS ticket_id,
                    NULL AS ticket_ref
                FROM action_decision_events e
                JOIN action_decisions d ON d.id = e.decision_id
                WHERE d.project_id = ?
                """,
                "e.created_at DESC, e.id DESC",
            )

    if "comment_threads" in tables:
        actor_expr = (
            "COALESCE((SELECT NULLIF(TRIM(e.author_label), '') FROM comment_entries e "
            "WHERE e.thread_id = t.id ORDER BY e.number ASC LIMIT 1), 'user')"
            if "comment_entries" in tables
            else "'user'"
        )
        first_body_expr = (
            "(SELECT NULLIF(TRIM(e.body), '') FROM comment_entries e "
            "WHERE e.thread_id = t.id ORDER BY e.number ASC LIMIT 1)"
            if "comment_entries" in tables
            else "NULL"
        )
        has_items = "action_items" in tables
        has_decisions = "action_decisions" in tables
        join_items = (
            "LEFT JOIN action_items ti ON ti.id = t.subject_key AND t.subject_kind IN ('task', 'action_item')"
            if has_items
            else ""
        )
        join_decisions = (
            "LEFT JOIN action_decisions td ON td.id = t.subject_key AND t.subject_kind = 'decision'"
            if has_decisions
            else ""
        )
        target_kind_expr = (
            "CASE "
            + ("WHEN ti.id IS NOT NULL THEN 'ticket' " if has_items else "")
            + ("WHEN td.id IS NOT NULL THEN 'decision' " if has_decisions else "")
            + "ELSE 'thread' END"
        )
        target_id_expr = (
            "CASE "
            + ("WHEN ti.id IS NOT NULL THEN ti.id " if has_items else "")
            + ("WHEN td.id IS NOT NULL THEN td.id " if has_decisions else "")
            + "ELSE t.id END"
        )
        target_ref_expr = (
            "CASE "
            + (
                "WHEN ti.id IS NOT NULL AND ti.ref_number IS NOT NULL THEN 'T-' || ti.ref_number "
                if has_items
                else ""
            )
            + ("WHEN td.id IS NOT NULL THEN 'D-' || td.ref_number " if has_decisions else "")
            + "ELSE 'TH-' || t.ref_number END"
        )
        ticket_id_expr = "ti.id" if has_items else "NULL"
        ticket_ref_expr = (
            "CASE WHEN ti.id IS NOT NULL AND ti.ref_number IS NOT NULL THEN 'T-' || ti.ref_number ELSE NULL END"
            if has_items
            else "NULL"
        )
        if overview and "comment_entries" in tables:
            ticket_report = (
                "WHEN ce.author_type='agent' AND ti.project_id=t.project_id THEN 'agent_ticket_comment'"
                if has_items else ""
            )
            _add_branch(
                f"""
                SELECT 'comment:' || ce.id AS row_id, 'comment_entry' AS source_kind,
                       CASE WHEN ce.author_type='user' AND ce.source='local_user' THEN 'your_comment'
                            {ticket_report}
                            ELSE 'discussion_entry' END AS kind,
                       0 AS auto, coalesce(nullif(trim(ce.author_label),''),ce.author_id) AS actor,
                       ce.body AS summary, ce.created_at, {target_kind_expr} AS target_kind,
                       {target_id_expr} AS target_id, {target_ref_expr} AS target_ref,
                       {ticket_id_expr} AS ticket_id, {ticket_ref_expr} AS ticket_ref
                FROM comment_threads t JOIN comment_entries ce ON ce.thread_id=t.id
                {join_items} {join_decisions}
                WHERE t.project_id=?
                """,
                "ce.created_at DESC, ce.id DESC",
            )
        empty_threads = ("AND NOT EXISTS (SELECT 1 FROM comment_entries ce WHERE ce.thread_id=t.id)"
                         if overview and "comment_entries" in tables else "")
        _add_branch(
            f"""
            SELECT
                'thread:' || t.id AS row_id,
                'discussion_opened' AS source_kind,
                'discussion_opened' AS kind,
                0 AS auto,
                {actor_expr} AS actor,
                CASE
                    WHEN NULLIF(TRIM(COALESCE(t.title, '')), '') IS NOT NULL
                        THEN 'Opened discussion: ' || TRIM(t.title)
                    WHEN {first_body_expr} IS NOT NULL
                        THEN 'Opened discussion: ' || {first_body_expr}
                    ELSE 'Opened discussion'
                END AS summary,
                t.created_at AS created_at,
                {target_kind_expr} AS target_kind,
                {target_id_expr} AS target_id,
                {target_ref_expr} AS target_ref,
                {ticket_id_expr} AS ticket_id,
                {ticket_ref_expr} AS ticket_ref
            FROM comment_threads t
            {join_items}
            {join_decisions}
            WHERE t.project_id = ? {empty_threads}
            """,
            "t.created_at DESC, t.id DESC",
        )

    if "action_item_documents" in tables and "action_items" in tables:
        _add_branch(
            """
            SELECT
                'doc:' || d.id AS row_id,
                'document_added' AS source_kind,
                'document_added' AS kind,
                0 AS auto,
                COALESCE(NULLIF(TRIM(d.created_by), ''), 'user') AS actor,
                'Added ' || COALESCE(NULLIF(TRIM(d.kind), ''), 'document') || ': '
                    || COALESCE(NULLIF(TRIM(d.label), ''), d.target) AS summary,
                d.created_at AS created_at,
                'ticket' AS target_kind,
                i.id AS target_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS target_ref,
                i.id AS ticket_id,
                CASE WHEN i.ref_number IS NOT NULL THEN 'T-' || i.ref_number ELSE NULL END AS ticket_ref
            FROM action_item_documents d
            JOIN action_items i ON i.id = d.item_id
            WHERE i.project_id = ?
            """,
            "d.created_at DESC, d.id DESC",
        )

    if "action_item_links" in tables and "action_items" in tables:
        _add_branch(
            """
            SELECT
                'link:' || l.id AS row_id,
                'link_added' AS source_kind,
                'link_added' AS kind,
                0 AS auto,
                COALESCE(NULLIF(TRIM(l.created_by), ''), 'user') AS actor,
                'Linked ' || REPLACE(COALESCE(NULLIF(TRIM(l.kind), ''), 'related'), '_', ' ')
                    || CASE WHEN tgt.ref_number IS NOT NULL THEN ' T-' || tgt.ref_number ELSE '' END AS summary,
                l.created_at AS created_at,
                'ticket' AS target_kind,
                src.id AS target_id,
                CASE WHEN src.ref_number IS NOT NULL THEN 'T-' || src.ref_number ELSE NULL END AS target_ref,
                src.id AS ticket_id,
                CASE WHEN src.ref_number IS NOT NULL THEN 'T-' || src.ref_number ELSE NULL END AS ticket_ref
            FROM action_item_links l
            JOIN action_items src ON src.id = l.source_item_id
            LEFT JOIN action_items tgt ON tgt.id = l.target_item_id
            WHERE src.project_id = ?
            """,
            "l.created_at DESC, l.id DESC",
        )

    if not branches:
        return "", []

    cte = "WITH activity AS (\n" + "\nUNION ALL\n".join(branches) + "\n)"
    return cte, params


def query_project_activity(
    conn: sqlite3.Connection,
    *,
    project_id: str,
    limit: int = DEFAULT_LIMIT,
    before_cursor: str | None = None,
    actor: str | None = None,
    kind: str | None = None,
    overview: str | None = None,
    batch_id: str | None = None,
    include_facets: bool = True,
) -> ProjectActivityListResult:
    cleaned_project_id = _validate_project_id(project_id)
    clamped_limit = max(1, min(MAX_LIMIT, int(limit)))

    cursor_tuple: tuple[float, str, str] | None = None
    if before_cursor is not None and before_cursor.strip() != "":
        cursor_tuple = _decode_cursor(before_cursor)

    actor_filter = actor.strip() if isinstance(actor, str) and actor.strip() else None
    kind_filter = kind.strip() if isinstance(kind, str) and kind.strip() else None
    want_facets = bool(include_facets) and not overview

    db_info = sqlite_change_stamp(conn)
    cache_key: tuple[Any, ...] | None = None
    if db_info is not None:
        db_file, db_stamp = db_info
        cache_key = (
            db_file,
            cleaned_project_id,
            clamped_limit,
            before_cursor.strip() if isinstance(before_cursor, str) else "",
            actor_filter.lower() if actor_filter else "",
            kind_filter or "",
            overview or "",
            batch_id or "",
            want_facets,
        )
        with _CACHE_LOCK:
            cached = _ACTIVITY_CACHE.get(cache_key)
            if cached is not None and cached[0] == db_stamp:
                _ACTIVITY_CACHE.move_to_end(cache_key)
                return cached[1].model_copy(deep=True)
    else:
        db_file, db_stamp = "", ()

    conn.create_function("lens_actor_from_json", 3, _extract_actor_from_json, deterministic=True)
    tables = _existing_tables(conn)
    if overview:
        conn.create_function("lens_activity_creator", 1, overview_creator, deterministic=True)
        conn.create_function("lens_activity_operator", 1, operator_json, deterministic=True)

    # Every branch carries a unique constant source_kind, so when reading the
    # unfiltered newest page without overview folding, the global top (limit+1)
    # rows are mathematically guaranteed to come from each branch's own top
    # (limit+1) rows ordered by (created_at DESC, row_id DESC).
    can_push_branch_limit = (
        not overview
        and actor_filter is None
        and kind_filter is None
        and cursor_tuple is None
    )
    page_cte, page_base_params = _build_union_cte(
        tables,
        cleaned_project_id,
        overview=bool(overview),
        branch_limit=(clamped_limit + 1) if can_push_branch_limit else None,
    )
    if not page_cte:
        return ProjectActivityListResult()

    source = "activity"
    extra = "NULL, NULL"
    if overview:
        page_cte, page_base_params = overview_cte(
            conn, tables, cleaned_project_id, page_cte, page_base_params, overview, batch_id
        )
        source, extra = "overview_rows", "batch_id, batch_size"
    where_clauses: list[str] = []
    query_params: list[Any] = list(page_base_params)

    if actor_filter is not None:
        where_clauses.append("LOWER(actor) = LOWER(?)")
        query_params.append(actor_filter)
    if kind_filter is not None:
        where_clauses.append("kind = ?")
        query_params.append(kind_filter)
    if cursor_tuple is not None:
        c_ts, c_source, c_id = cursor_tuple
        where_clauses.append(
            "(created_at < ? OR (created_at = ? AND source_kind > ?) OR (created_at = ? AND source_kind = ? AND row_id < ?))"
        )
        query_params.extend([c_ts, c_ts, c_source, c_ts, c_source, c_id])

    where_sql = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""
    sql = (
        f"{page_cte}\n"
        f"SELECT row_id, source_kind, kind, auto, actor, summary, created_at, "
        f"target_kind, target_id, target_ref, ticket_id, ticket_ref, {extra}\n"
        f"FROM {source}\n"
        f"{where_sql}\n"
        f"ORDER BY created_at DESC, source_kind ASC, row_id DESC\n"
        f"LIMIT ?"
    )
    rows = conn.execute(sql, [*query_params, clamped_limit + 1]).fetchall()

    has_more = len(rows) > clamped_limit
    page_rows = rows[:clamped_limit]

    items: list[ProjectActivityEntry] = []
    for row in page_rows:
        ts_real = float(row[6])
        items.append(
            ProjectActivityEntry(
                id=str(row[0]),
                source_kind=str(row[1]),
                kind=str(row[2]),
                auto=bool(row[3]),
                actor=str(row[4] or "user"),
                summary=_clean_line(row[5]),
                created_at=int(round(ts_real * 1000)),
                target_kind=str(row[7]),
                target_id=str(row[8]),
                target_ref=None if row[9] is None else str(row[9]),
                ticket_id=None if row[10] is None else str(row[10]),
                ticket_ref=None if row[11] is None else str(row[11]),
                batch_id=row[12], batch_size=row[13],
            )
        )

    next_cursor: str | None = None
    if has_more and page_rows:
        last = page_rows[-1]
        next_cursor = _encode_cursor(float(last[6]), str(last[1]), str(last[0]))

    if not want_facets:
        result = ProjectActivityListResult(items=items, has_more=has_more, next_cursor=next_cursor)
        if cache_key is not None and sqlite_change_stamp(conn) == db_info:
            with _CACHE_LOCK:
                _lru_put(_ACTIVITY_CACHE, cache_key, (db_stamp, result.model_copy(deep=True)), _MAX_ACTIVITY_CACHE)
        return result

    actors: list[str]
    kinds: list[str]
    facets_hit: tuple[list[str], list[str]] | None = None
    facets_key = (db_file, cleaned_project_id) if db_info is not None else None
    if facets_key is not None:
        with _CACHE_LOCK:
            cached_facets = _FACETS_CACHE.get(facets_key)
            if cached_facets is not None and cached_facets[0] == db_stamp:
                _FACETS_CACHE.move_to_end(facets_key)
                facets_hit = (list(cached_facets[1][0]), list(cached_facets[1][1]))

    if facets_hit is not None:
        actors, kinds = facets_hit
    else:
        facet_cte, facet_params = (
            _build_union_cte(tables, cleaned_project_id, overview=False, branch_limit=None)
            if can_push_branch_limit
            else (page_cte, page_base_params)
        )
        facet_rows = conn.execute(
            f"{facet_cte}\n"
            "SELECT facet, val FROM (\n"
            "  SELECT 'a' AS facet, actor AS val, LOWER(actor) AS sort_k FROM (\n"
            "    SELECT DISTINCT actor FROM activity WHERE actor IS NOT NULL AND TRIM(actor) != ''\n"
            "    ORDER BY LOWER(actor) ASC, actor ASC LIMIT ?\n"
            "  )\n"
            "  UNION ALL\n"
            "  SELECT 'k' AS facet, kind AS val, kind AS sort_k FROM (\n"
            "    SELECT DISTINCT kind FROM activity WHERE kind IS NOT NULL AND TRIM(kind) != ''\n"
            "    ORDER BY kind ASC\n"
            "  )\n"
            ")",
            [*facet_params, MAX_ACTORS],
        ).fetchall()
        actors = [str(r[1]) for r in facet_rows if r[0] == "a"]
        kinds = [str(r[1]) for r in facet_rows if r[0] == "k"]
        if facets_key is not None and sqlite_change_stamp(conn) == db_info:
            with _CACHE_LOCK:
                _lru_put(_FACETS_CACHE, facets_key, (db_stamp, (list(actors), list(kinds))), _MAX_FACETS_CACHE)

    result = ProjectActivityListResult(
        items=items,
        has_more=has_more,
        next_cursor=next_cursor,
        actors=actors,
        kinds=kinds,
    )
    if cache_key is not None and sqlite_change_stamp(conn) == db_info:
        with _CACHE_LOCK:
            _lru_put(_ACTIVITY_CACHE, cache_key, (db_stamp, result.model_copy(deep=True)), _MAX_ACTIVITY_CACHE)
    return result


async def project_activity_list_impl(
    body: ProjectActivityListArgs,
    _app_handle: "AppHandle",
) -> ProjectActivityListResult:
    """wire: projects.project_activity_list"""
    from lens.stores import scaffold_cache
    from lens.stores.blocking import run_blocking

    # Fast cache-hit path: check the file-backed SQLite stamp before opening a
    # fresh SQLite connection (avoiding per-call connection + pragma overhead).
    cleaned_project_id = _validate_project_id(body.project_id)
    clamped_limit = max(1, min(MAX_LIMIT, int(body.limit)))
    if body.before_cursor is not None and body.before_cursor.strip() != "":
        _decode_cursor(body.before_cursor)
    actor_filter = body.actor.strip() if isinstance(body.actor, str) and body.actor.strip() else None
    kind_filter = body.kind.strip() if isinstance(body.kind, str) and body.kind.strip() else None
    want_facets = bool(body.include_facets) and not body.overview

    file_info = sqlite_file_stamp(scaffold_cache.UI_CACHE_DB_PATH)
    if file_info is not None:
        db_file, db_stamp = file_info
        cache_key = (
            db_file,
            cleaned_project_id,
            clamped_limit,
            body.before_cursor.strip() if isinstance(body.before_cursor, str) else "",
            actor_filter.lower() if actor_filter else "",
            kind_filter or "",
            body.overview or "",
            body.batch_id or "",
            want_facets,
        )
        with _CACHE_LOCK:
            cached = _ACTIVITY_CACHE.get(cache_key)
            if cached is not None and cached[0] == db_stamp:
                _ACTIVITY_CACHE.move_to_end(cache_key)
                return cached[1].model_copy(deep=True)

    def _run() -> ProjectActivityListResult:
        conn = _connect_ui_cache_db()
        try:
            return query_project_activity(
                conn,
                project_id=body.project_id,
                limit=body.limit,
                before_cursor=body.before_cursor,
                actor=body.actor,
                kind=body.kind,
                overview=body.overview,
                batch_id=body.batch_id,
                include_facets=body.include_facets,
            )
        finally:
            conn.close()

    return await run_blocking(_run)
