"""Bounded, read-only Board evidence for the Project Center statistics view."""
from __future__ import annotations

from datetime import datetime, timedelta
import math
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from lens.domains.projects.action_column_rules import read_scope_columns
from lens.domains.projects.action_items import _read_connection, _snapshot

_LIMIT = 5000

# Match the Board Lens projection. Prefer canonical status, assignment and
# project, but use action_items dates where both projections exist.
_CANDIDATES = """
WITH tickets AS (
    SELECT a.id, 'T-' || a.ref_number AS ref, coalesce(b.status, a.status) AS status,
           coalesce(b.owner, json_extract(a.assignee_json, '$.id')) AS owner,
           a.created_at AS opened, a.completed_at AS closed
      FROM action_items a LEFT JOIN board_items b ON b.id=a.id
     WHERE coalesce(b.project_id, a.project_id)=:project
       AND a.ref_number IS NOT NULL AND coalesce(a.parent_id, '')=''
       AND coalesce(b.type, 'ticket')='ticket' AND coalesce(json_extract(a.item_json,'$.idea'),0)=0
    UNION ALL
    SELECT b.id, (SELECT alias FROM board_aliases WHERE item_id=b.id
                   AND alias_kind='legacy_ticket' ORDER BY is_primary DESC, alias LIMIT 1),
           b.status, b.owner, b.created_at, b.completed_at
      FROM board_items b
     WHERE b.project_id=:project AND b.type='ticket'
       AND NOT EXISTS (SELECT 1 FROM action_items WHERE id=b.id)
)
SELECT * FROM tickets t WHERE ref IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM board_links WHERE kind='parent_of' AND to_type='item'
                   AND to_ref=t.id AND state='active')
   AND NOT EXISTS (SELECT 1 FROM board_links WHERE kind='sub_task_of' AND to_type='item'
                   AND from_id=t.id AND state='active')
 ORDER BY opened DESC, id LIMIT :cap
"""


def _ms(value):
    if not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None
    return round(value if value >= 1e11 else value * 1000)


def _build_status(raw):
    status = str(raw).lower()
    if status == "succeeded":
        return "passed"
    if status in ("passed", "failed"):
        return status
    if status in ("cancelled", "canceled", "interrupted", "aborted", "timed_out", "timeout"):
        return "interrupted"
    return "unknown"


def project_statistics(project_id: str, days: int = 7, timezone: str = "UTC") -> dict:
    """Return inspectable measurements for local calendar days through now."""
    if days not in (7, 14):
        raise ValueError("Expected 7 or 14 days")
    try:
        zone = ZoneInfo(timezone)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("Unknown time zone") from exc
    with _read_connection() as conn, _snapshot(conn):
        if not conn.execute("SELECT 1 FROM projects WHERE id=?", (project_id,)).fetchone():
            raise ValueError("Unknown project")
        end = int(time.time() * 1000)
        midnight = datetime.fromtimestamp(end / 1000, zone).replace(hour=0, minute=0, second=0, microsecond=0)
        start = int((midnight - timedelta(days=days - 1)).timestamp() * 1000)

        def in_range(value):
            return value is not None and start <= value <= end

        columns = read_scope_columns(conn, project_id)
        rows = conn.execute(_CANDIDATES, {"project": project_id, "cap": _LIMIT + 1}).fetchall()
        partial = len(rows) > _LIMIT
        refs, dates, tickets, reviews, builds = {}, {}, {}, [], {}
        missing = 0
        for iid, ref, status, owner, created, completed in rows[:_LIMIT]:
            column = columns.get(columns.serve(status))
            if not column or not column.counts or column.kind == "dropped":
                continue
            refs[iid] = ref
            opened = _ms(created)
            closed = _ms(completed) if column.kind == "done" else None
            if column.kind == "done" and closed is None:
                missing += 1
            if in_range(opened) or in_range(closed):
                dates[iid] = (opened, closed if in_range(closed) else None)
                tickets[iid] = dict(ref=ref, opened_ms=opened if in_range(opened) else None,
                                    closed_ms=dates[iid][1], assignee=str(owner or "Unassigned")[:128],
                                    cycle_minutes=None)

        # Reviews can occur in range even when both ticket dates are outside.
        ids = list(refs)
        starts = {}
        for offset in range(0, len(ids), 400):
            batch = ids[offset:offset + 400]
            marks = ",".join("?" for _ in batch)
            updates = conn.execute(f"""
                SELECT item_id, kind, created_at FROM action_item_updates
                 WHERE item_id IN ({marks})
                   AND (kind IN ('started','passed','held')
                        OR (kind='status_change' AND body GLOB '*-> in_progress'))
                 ORDER BY created_at, id
            """, batch)
            for iid, kind, recorded in updates:
                at = _ms(recorded)
                if kind in ("passed", "held"):
                    if in_range(at):
                        if len(reviews) < _LIMIT:
                            reviews.append(dict(ref=refs[iid], at_ms=at, verdict=kind))
                        else:
                            partial = True
                elif iid in dates and at:
                    opened, closed = dates[iid]
                    if opened and closed and opened <= at <= closed:
                        starts[iid] = min(starts.get(iid, at), at)
            links = conn.execute(f"""
                SELECT from_id, to_ref, created_at,
                       coalesce(json_extract(metadata_json,'$.status'), json_extract(metadata_json,'$.state'))
                  FROM board_links
                 WHERE from_id IN ({marks}) AND kind='built_by' AND to_type='build_run'
                   AND state='active' AND length(trim(to_ref)) BETWEEN 1 AND 256
                 ORDER BY created_at, id
            """, batch)
            for iid, run_id, recorded, status in links:
                at = _ms(recorded)
                if not in_range(at):
                    continue
                if run_id not in builds and len(builds) >= _LIMIT:
                    partial = True
                elif run_id not in builds or at > builds[run_id]["at_ms"]:
                    builds[run_id] = dict(ref=refs[iid], run_id=run_id, at_ms=at, status=_build_status(status))

        for iid, at in starts.items():
            tickets[iid]["cycle_minutes"] = (tickets[iid]["closed_ms"] - at) // 60000
        return dict(project_id=project_id, days=days, timezone=timezone, start_ms=start, end_ms=end,
                    total=len(refs), missing=missing, partial=partial, tickets=list(tickets.values()),
                    reviews=reviews, builds=list(builds.values()))
