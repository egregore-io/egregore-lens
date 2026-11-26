"""Read-only Overview projection of project_activity. Filter and fold before paging."""
from __future__ import annotations

import json
import re
import sqlite3
from typing import Any

from lens.stores.action_column_rules import BUILT_IN_COLUMNS, read_scope_columns

# "Build ready" is an explicit report in the author's update. Mentions,
# questions and the ordinary "shipped" verdict do not establish readiness.
_READY = re.compile(
    r"^(?:build ready\s*[:.—-]|(?:[\w.-]+\s+){0,2}build(?:\s+[\w.-]+)?\s+"
    r"(?:is\s+)?(?:packaged and )?ready (?:to install|to offer|for installation)\b)", re.I
)
# PM protocol tags are standalone, leading words in agent comments on a ticket.
_REPORT_TAG = re.compile(r"^(PASS|HOLD|READY)(?=$|[\s:.!—–-])")
_REPORT_SIGNALS = {"PASS": "verdict", "HOLD": "held", "READY": "ready"}
_SENTENCE_END = re.compile(r"(?<=[.!?])(?=\s|$)|[\r\n]")
_QUALIFIER = re.compile(r"\b(?:no|not|never|if|when)\b", re.I)
_TRANSITION = {"review": "column_review", "done": "column_done", "waiting": "column_waiting"}
_KIND = {"sent_to_review": "review", "ticket_closed": "done", "shipped": "done",
         "blocked": "blocked", "held": "held", "passed": "verdict",
         "your_comment": "your_comment", "your_decision": "your_decision"}


def _identity(raw: str | None) -> dict[str, Any]:
    try:
        parsed = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def overview_creator(raw: str | None) -> str:
    origin = _identity(raw)
    if origin.get("type") not in ("user", "agent"):
        return "Unknown"
    for key in ("label", "name", "id"):
        value = origin.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "User" if origin["type"] == "user" else "Unknown"


def overview_creator_key(raw: str | None) -> str | None:
    """Display names cannot establish or merge creator identities."""
    origin = _identity(raw)
    kind, identity = origin.get("type"), origin.get("id")
    if kind not in ("user", "agent") or not isinstance(identity, str) or not identity.strip():
        return None
    # Namespace and identifier are stored values: do not case-fold, trim or
    # substitute a mutable display label for either part of the identity.
    return json.dumps([kind, identity], separators=(",", ":"))


def operator_json(raw: str | None) -> bool:
    return _identity(raw).get("type") == "user"


def overview_cte(
    conn: sqlite3.Connection, tables: set[str], project_id: str,
    cte: str, params: list[Any], mode: str, batch_id: str | None,
) -> tuple[str, list[Any]]:
    kinds = {column_id: kind for column_id, _, kind in BUILT_IN_COLUMNS}
    if {"action_columns", "action_column_scopes"} <= tables:
        kinds = {column.id: column.kind for column in read_scope_columns(conn, project_id).columns}

    def signal(kind: str, body: str | None, priority: str | None, auto: int, completed_here: bool) -> str:
        text = (body or "").strip()
        if kind == "status_change" and auto and completed_here:
            return "done"
        if kind == "status_change" and auto and text.startswith("Status: ") and " -> " in text:
            return _TRANSITION.get(kinds.get(text.rsplit(" -> ", 1)[1], ""), "minor")
        if kind == "ticket_created" and priority == "urgent":
            return "urgent"
        if kind == "agent_ticket_comment":
            tag = _REPORT_TAG.match(text)
            if tag:
                return _REPORT_SIGNALS[tag[1]]
        if kind in {"note", "shipped", "passed"}:
            # A logistics question or negative in a later sentence doesn't
            # qualify the readiness assertion. Version numbers keep their dots.
            statement = _SENTENCE_END.split(text, maxsplit=1)[0]
            if _READY.match(statement) and "?" not in statement and not _QUALIFIER.search(statement):
                return "ready"
        return _KIND.get(kind, "minor")

    conn.create_function("lens_activity_signal", 5, signal, deterministic=True)
    conn.create_function("lens_activity_creator_key", 1, overview_creator_key, deterministic=True)
    if "action_items" in tables:
        ticket_join = "LEFT JOIN action_items i ON i.id = a.ticket_id"
        title, priority, completed_here = "i.title", "i.priority", "i.completed_at = a.created_at"
        creator_key = "CASE WHEN a.kind='ticket_created' THEN lens_activity_creator_key(i.origin_json) END"
    else:
        ticket_join, title, priority, completed_here = "", "NULL", "NULL", "0"
        creator_key = "NULL"

    # Batches are project-local, explicit same-actor/same-operation bursts in
    # five-minute windows. Count distinct tickets, not the number of writes.
    cte += f"""
    , classified AS (
        SELECT a.*, {title} AS title, {creator_key} AS creator_key, lens_activity_signal(a.kind,a.summary,{priority},a.auto,{completed_here}) AS signal
        FROM activity a {ticket_join}
    ), labelled AS (
        SELECT c.*, CASE WHEN signal='minor' AND ticket_id IS NOT NULL
            AND CASE WHEN kind='ticket_created' THEN creator_key IS NOT NULL
                     ELSE trim(lower(actor)) NOT IN ('', 'unknown', 'user', 'unassigned') END THEN
            CASE WHEN kind='assignee_change' AND summary='Unassigned' THEN 'Unassigned'
                 WHEN kind='assignee_change' AND summary LIKE 'Assigned to %' THEN 'Assigned'
                 WHEN kind='ticket_created' THEN 'Created'
                 WHEN kind IN ('status_change','note','started') THEN 'Updated'
            END END AS verb FROM classified c
    ), keyed AS (
        SELECT *, CASE WHEN verb IS NOT NULL THEN json_array(?,
            CASE WHEN kind='ticket_created' THEN creator_key ELSE lower(actor) END,
            verb,kind,cast(created_at/300 AS integer)) END AS batch
        FROM labelled
    ), batches AS (
        SELECT batch, count(DISTINCT ticket_id) AS size, max(created_at) AS latest, min(actor) AS actor, min(row_id) AS row_id
        FROM keyed WHERE batch IS NOT NULL GROUP BY batch HAVING count(DISTINCT ticket_id)>=3
    )
    """
    params = [*params, project_id]
    if batch_id is not None:
        # The same cursor/limit as the top-level list; even a mass import has
        # bounded expandable evidence, one row for each actual ticket.
        cte += """
        , representatives AS (
            SELECT k.*, row_number() OVER (PARTITION BY k.ticket_id ORDER BY k.created_at DESC,k.row_id DESC) AS seq
            FROM keyed k JOIN batches b ON b.batch=k.batch WHERE k.batch=?
        ), overview_rows AS (
            SELECT row_id,source_kind,signal AS kind,auto,actor,summary,created_at,target_kind,target_id,
                   target_ref,ticket_id,ticket_ref,NULL AS batch_id,NULL AS batch_size FROM representatives WHERE seq=1
        )
        """
        return cte, [*params, batch_id]

    # The full stream retains every standalone change. Key mode removes minor
    # singletons here, before the keyset cursor and LIMIT are applied.
    minor_filter = "AND k.signal != 'minor'" if mode == "key" else ""
    cte += f"""
    , overview_rows AS (
        SELECT k.row_id,k.source_kind,k.signal AS kind,k.auto,k.actor,
            CASE WHEN k.kind='status_change' AND k.signal='done' THEN 'Done: ' || k.title
                 WHEN k.signal IN ('column_review','column_done','column_waiting')
                   THEN 'Moved to ' || substr(k.summary, instr(k.summary, ' -> ')+4) ||
                     ' (now a ' || substr(k.signal, 8) || ' column): ' || k.title
                 WHEN k.signal='urgent' THEN 'Created: ' || k.title || ' (now urgent)'
                 ELSE k.summary END AS summary,
            k.created_at,k.target_kind,k.target_id,k.target_ref,k.ticket_id,k.ticket_ref,NULL AS batch_id,NULL AS batch_size
        FROM keyed k LEFT JOIN batches b ON b.batch=k.batch WHERE b.batch IS NULL {minor_filter}
        UNION ALL
        SELECT 'bulk:' || b.row_id,'overview_batch','bulk',1,b.actor,
               json_extract(b.batch,'$[2]') || ' ' || b.size || ' tickets', b.latest,
               'batch',b.batch,NULL,NULL,NULL,b.batch,b.size FROM batches b
    )
    """
    return cte, params
