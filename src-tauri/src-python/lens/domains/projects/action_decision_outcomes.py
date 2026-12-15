"""Durable decision outcome messages. Provider delivery uses C35, never a discussion."""
from __future__ import annotations
import json
import time
import uuid
from typing import Any
from lens.domains.projects.action_items import _write_transaction
from lens.schemas import DecisionOutcome, DecisionOutcomePrepareArgs, DecisionOutcomeReceiptArgs

_COLUMNS = "id, decision_id, answer_id, recipient_json, body, status, provider_id, message_id, detail"


def _read(conn: Any, key: str) -> DecisionOutcome:
    row = conn.execute(f"SELECT {_COLUMNS} FROM action_decision_outcomes WHERE id = ?", (key,)).fetchone()
    if row is None:
        raise RuntimeError("decision outcome not found")
    return DecisionOutcome(id=row[0], decision_id=row[1], answer_id=row[2], recipient=json.loads(row[3]),
                           body=row[4], status=row[5], provider_id=row[6], message_id=row[7], detail=row[8],
                           delivery_key=f"lens-decision-outcome:{row[0]}")


def freeze_outcome(conn: Any, decision: Any, *, live_snapshot: Any = None) -> None:
    """Freeze the answer's intended recipient, body and key in the answer transaction."""
    from lens.domains.projects._agent_identity import (
        match_live_agent,
        match_project_runtime_link,
    )

    event = decision.answer
    if event is None:
        raise RuntimeError("an outcome requires a recorded answer")
    recipient = None
    link_id = None
    if decision.asker is not None and decision.asker.kind == "agent":
        rows = conn.execute(
            "SELECT id, project_id, kind, source, target_id FROM project_runtime_links WHERE project_id = ? AND target_id = ?",
            (decision.project_id, decision.asker.id),
        ).fetchall()
        if len(rows) == 1 and rows[0][3]:
            link_id, project_id, kind, source, target_id = rows[0]
            recipient = {"project_id": project_id, "kind": kind, "source": source, "target_id": target_id}
        elif len(rows) == 0:
            live_agents = getattr(live_snapshot, "agents", ()) if live_snapshot is not None else ()
            if live_agents:
                # When live Nexus roster is available, resolve against live members first so
                # a stale/unavailable project link cannot shadow a live (e.g. headed) agent,
                # and ambiguous same-name live agents fail closed.
                live = match_live_agent(decision.asker.id, live_snapshot)
                if live is not None:
                    live_link = (
                        match_project_runtime_link(
                            conn, live.agent_id, project_id=decision.project_id, allow_name_match=False
                        )
                        if decision.project_id
                        else None
                    )
                    if live_link is not None:
                        link_id, project_id, kind, source, target_id = live_link
                        recipient = {"project_id": project_id, "kind": kind, "source": source, "target_id": target_id}
                    elif getattr(live_snapshot, "gateway_url", None):
                        recipient = {
                            "project_id": "",
                            "kind": "direct-agent:lens.nexus",
                            "source": live_snapshot.gateway_url,
                            "target_id": json.dumps([live.agent_id, None], separators=(",", ":")),
                        }
            else:
                # Gateway disconnected/unavailable: resolve legacy name-only askers against
                # this project's linked agents.
                by_link = (
                    match_project_runtime_link(
                        conn, decision.asker.id, project_id=decision.project_id, allow_name_match=True
                    )
                    if decision.project_id
                    else None
                )
                if by_link is not None:
                    link_id, project_id, kind, source, target_id = by_link
                    recipient = {"project_id": project_id, "kind": kind, "source": source, "target_id": target_id}
    elif decision.asker is None and conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'project_manager'").fetchone():
        rows = conn.execute("""SELECT l.id, l.project_id, l.kind, l.source, l.target_id
            FROM project_manager m JOIN project_runtime_links l ON l.id = m.link_row_id
            AND l.project_id = m.project_id AND l.kind = m.link_kind AND l.source = m.link_source AND l.target_id = m.link_target_id
            WHERE m.project_id = ?""", (decision.project_id,)).fetchall()
        if len(rows) == 1 and rows[0][3]:
            link_id, project_id, kind, source, target_id = rows[0]
            recipient = {"project_id": project_id, "kind": kind, "source": source, "target_id": target_id}
    answer = f"({event.option_key}) {event.option_label}" if event.option_key else event.text
    text = f"Decided {decision.ref}: {answer}" + (f". Note: {event.note}" if event.note else "")
    conn.execute("""INSERT INTO action_decision_outcomes
        (id, decision_id, answer_id, recipient_json, body, status, link_row_id, asking_identity_json)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)""",
        (uuid.uuid4().hex, decision.id, event.id, json.dumps(recipient,sort_keys=True,separators=(",", ":")), text, link_id,
         json.dumps(None if decision.asker is None else decision.asker.model_dump(),sort_keys=True,separators=(",", ":"))))


async def prepare_impl(body: DecisionOutcomePrepareArgs, app_handle: Any) -> DecisionOutcome:
    from lens.domains.comments.threads import _current_link
    with _write_transaction() as conn:
        # Revision locates an immutable answer event, including after later answers/reopens.
        event = conn.execute("SELECT id FROM action_decision_events WHERE decision_id = ? AND decision_revision = ? AND action IN ('approve','change')",
                             (body.id, body.expected_revision)).fetchone()
        if event is None or (body.answer_id is not None and event[0] != body.answer_id):
            raise RuntimeError("the recorded answer was not found")
        row = conn.execute("SELECT id, recipient_json, link_row_id FROM action_decision_outcomes WHERE answer_id = ?", (event[0],)).fetchone()
        if row is None:
            raise RuntimeError("this answer predates notification target capture")
        if row[1] == "null":
            raise RuntimeError("no deliverable asking identity was captured for this answer")
        encoded = json.dumps(body.recipient.model_dump(), sort_keys=True, separators=(",", ":"))
        if row[1] != encoded:
            raise RuntimeError("the answer's captured asking identity cannot be changed")
        recipient = body.recipient
        is_direct_agent = recipient.project_id == "" and recipient.kind.startswith("direct-agent:")
        if not is_direct_agent:
            identity = [recipient.project_id, recipient.kind, recipient.source, recipient.target_id]
            if not row[2] or _current_link(conn, identity) != row[2]:
                raise RuntimeError("the captured asking identity is no longer linked to this project")
        return _read(conn, row[0])


async def receipt_impl(body: DecisionOutcomeReceiptArgs, app_handle: Any) -> DecisionOutcome:
    from lens.domains.projects import board_lane

    with _write_transaction() as conn:
        current = _read(conn, body.id)
        if current.recipient is None:
            raise RuntimeError("this answer has no captured notification target")
        if current.status == "accepted_by_bus":
            return current
        if body.status == "accepted_by_bus" and (not body.provider_id or not body.message_id):
            raise RuntimeError("bus acceptance requires a provider and message receipt")
        conn.execute("UPDATE action_decision_outcomes SET status = ?, provider_id = ?, message_id = ?, detail = ? WHERE id = ?",
                     (body.status, body.provider_id, body.message_id, body.detail[:2000], body.id))
        updated = _read(conn, body.id)
        board_lane.stage(
            conn,
            "decision",
            updated.decision_id,
            {
                "kind": "decision",
                "change": "outcome_receipt",
                "id": updated.decision_id,
                "outcomeId": updated.id,
                "outcomeStatus": updated.status,
            },
        )
    return updated


def append_system_outcome(conn: Any, decision_id: str, ref: str, text: str) -> None:
    """Within the answer transaction, before closing. No send and no new thread."""
    from lens.domains.comments.lifecycle import usable
    if not usable(conn):
        return
    for (thread_id,) in conn.execute("SELECT id FROM comment_threads WHERE subject_kind = 'decision' AND subject_key = ? AND state = 'open'", (decision_id,)).fetchall():
        conn.execute("""INSERT INTO comment_entries
          (id, thread_id, number, kind, author_type, author_id, author_label, source, body, created_at)
          SELECT ?, ?, COALESCE(MAX(number), 0) + 1, 'system', 'user', 'user', 'User', 'local_user', ?, ?
          FROM comment_entries WHERE thread_id = ?""", (uuid.uuid4().hex, thread_id, f"Decided {ref}: {text}", time.time(), thread_id))
