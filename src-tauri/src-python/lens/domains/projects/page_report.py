"""An on-demand project report from the existing activity feed and Board."""
from __future__ import annotations

from collections import Counter
from datetime import datetime
import html
import re

from lens.domains.projects.action_column_rules import read_scope_columns
from lens.domains.projects.action_items import _read_connection, _snapshot
from lens.domains.projects.project_activity import MAX_LIMIT, query_project_activity


def _label(text: str) -> str:
    # Board titles and agent names are data, never page markup.
    value = html.escape(" ".join(text.split())[:160], quote=False)
    return re.sub(r"([\[\]{}*_\x60~|\\])", lambda m: f"&#{ord(m[1])};", value)


def _rows(items: list[str], *, cap: int = 30) -> str:
    if not items:
        return "None recorded."
    note = f"\n\nShowing {cap} of {len(items)} entries." if len(items) > cap else ""
    return "\n".join("- " + text for text in items[:cap]) + note


def report_snapshot(project_id: str, when: datetime, span: str, template: str) -> str:
    """Snapshot the last 24 hours, disclosing coverage and distinguishing current state."""
    end = int(when.timestamp() * 1000)
    start = end - 86_400_000
    counts = Counter()
    changed = set()
    history = []
    open_items = {"active": [], "review": [], "waiting": [], "done": []}
    cursor = None
    with _read_connection() as conn, _snapshot(conn):
        for _ in range(8):
            batch = query_project_activity(conn, project_id=project_id, limit=MAX_LIMIT, before_cursor=cursor)
            for row in batch.items:
                if start < row.created_at <= end:
                    history.append(row)
                    if row.ticket_ref:
                        changed.add(row.ticket_ref)
                    if not row.auto:
                        counts[row.actor] += 1
            cursor = batch.next_cursor
            if not cursor or not batch.items or batch.items[-1].created_at <= start:
                cursor = None
                break
        columns = read_scope_columns(conn, project_id)
        tickets = conn.execute("""
            SELECT ref_number, title, status, completed_at
              FROM action_items WHERE project_id=? AND coalesce(json_extract(item_json, '$.idea'), 0)=0
              AND (completed_at IS NULL OR (completed_at>? AND completed_at<=?))
              ORDER BY updated_at DESC, id ASC LIMIT 1001
        """, (project_id, start/1000, end/1000)).fetchall()
        for number, title, status, completed in tickets[:1000]:
            kind = columns.kind_of(columns.serve(status))
            if kind not in open_items or (kind == "done" and completed is None):
                continue
            ref = f"T-{number}" if number else ""
            open_items[kind].append(f"{ref} {_label(title)}" + (" · updated" if ref in changed and kind != "done" else ""))
        decisions = conn.execute("""
            SELECT ref_number, title FROM action_decisions WHERE project_id=? AND state='open'
            ORDER BY updated_at DESC, id ASC LIMIT 101
        """, (project_id,)).fetchall()
        pending = [f"D-{number} {_label(title)}" for number, title in decisions[:100]]
    summary = (f"{len(open_items['done'])} completed · {len(open_items['active'])} ongoing · "
               f"{len(open_items['waiting'])} waiting · {len(pending)} open decisions")
    limits = ["This report covers recorded Board activity. Open items and decisions show their state at generation."]
    if cursor:
        limits.append("Only the newest activity was available within the scan limit.")
    if len(tickets) > 1000 or len(decisions) > 100:
        limits.append("Counts cover up to 1,000 tickets and 100 decisions.")
    sections = {
        "Completed": _rows(open_items["done"]),
        "Ongoing": _rows(open_items["active"]),
        "Reviews": _rows(open_items["review"]),
        "Holds": _rows(open_items["waiting"]),
        "Decisions": _rows(pending),
        "Actions": _rows([f"Review {s}" for s in open_items["review"]] +
                         [f"Check the hold on {s}" for s in open_items["waiting"]] +
                         [f"Decide {s}" for s in pending]),
        "Contributions": _rows([f"{_label(actor)} · {total} recorded" for actor, total in counts.most_common()]) +
                         "\n\n" + " ".join(limits),
        "Usage": "No project-scoped proxy measurements are available for this window. Token usage and cost are unknown.",
    }
    text = template.replace("---\n", f"---\nbottom_line: {summary}\n", 1)
    # The header keeps the machine-readable interval for indexing and retrieval.
    start_label, end_label = (datetime.fromisoformat(t).strftime("%d %b %Y, %H:%M") for t in span.split(" / "))
    display_range = f"{start_label} – {end_label} ({when.tzname()})"
    text = text.replace("<BottomLine />", f"{display_range}\n\n<BottomLine />", 1)
    return "\n".join(f"{line}\n\n{sections[line[3:]]}" if line.startswith("## ") and line[3:] in sections
                     else line for line in text.splitlines()) + "\n"
