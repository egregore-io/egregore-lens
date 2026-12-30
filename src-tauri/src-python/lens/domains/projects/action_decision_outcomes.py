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


def flush_pending_outcomes(
    *,
    sender: Any = None,
    sender_for_source: Any = None,
    retry_targets: set[str] | None = None,
    waiting: set[str] | None = None,
) -> dict[str, int]:
    """Deliver every eligible pending or failed decision outcome in one pass.

    Stale recipient links are marked ``unknown`` and excluded from future
    passes so they can never block newer answers. Each eligible message is
    routed through its captured Gateway ``source``.
    """
    from lens.domains.comments.threads import _current_link
    from lens.domains.projects import board_lane

    candidates: list[tuple[str, str, str, str, str, str, bool, list[Any] | None, str | None]] = []
    stale = 0
    with _write_transaction() as conn:
        rows = conn.execute(
            """SELECT id, decision_id, recipient_json, body, link_row_id, status
               FROM action_decision_outcomes
               WHERE status IN ('pending', 'failed') AND recipient_json != 'null'
               ORDER BY rowid ASC"""
        ).fetchall()
        for outcome_id, decision_id, recipient_json, body, link_row_id, status in rows:
            try:
                recipient = json.loads(recipient_json)
            except Exception:
                conn.execute(
                    "UPDATE action_decision_outcomes SET status = 'unknown', detail = 'invalid recipient payload' "
                    "WHERE id = ? AND status IN ('pending', 'failed')",
                    (outcome_id,),
                )
                stale += 1
                continue
            if not isinstance(recipient, dict):
                conn.execute(
                    "UPDATE action_decision_outcomes SET status = 'unknown', detail = 'invalid recipient payload' "
                    "WHERE id = ? AND status IN ('pending', 'failed')",
                    (outcome_id,),
                )
                stale += 1
                continue
            kind = str(recipient.get("kind") or "")
            source = str(recipient.get("source") or "").strip()
            target_id = str(recipient.get("target_id") or "")
            is_direct = recipient.get("project_id") == "" and kind.startswith("direct-agent:")
            identity: list[Any] | None = None
            if not is_direct:
                identity = [recipient.get("project_id"), kind, recipient.get("source"), target_id]
                if not link_row_id or _current_link(conn, identity) != link_row_id:
                    conn.execute(
                        "UPDATE action_decision_outcomes SET status = 'unknown', "
                        "detail = 'recipient link is no longer current' "
                        "WHERE id = ? AND status IN ('pending', 'failed')",
                        (outcome_id,),
                    )
                    stale += 1
                    continue
                delivery_target = target_id
            else:
                try:
                    parsed = json.loads(target_id)
                    delivery_target = str(parsed[0]) if isinstance(parsed, list) and parsed else ""
                except Exception:
                    delivery_target = ""
            if not delivery_target:
                conn.execute(
                    "UPDATE action_decision_outcomes SET status = 'unknown', "
                    "detail = 'recipient target is missing' "
                    "WHERE id = ? AND status IN ('pending', 'failed')",
                    (outcome_id,),
                )
                stale += 1
                continue
            if status == "failed" and retry_targets is not None and delivery_target not in retry_targets:
                if waiting is not None:
                    waiting.add(delivery_target)
                continue
            candidates.append(
                (
                    outcome_id,
                    decision_id,
                    source,
                    delivery_target,
                    body,
                    f"lens-decision-outcome:{outcome_id}",
                    is_direct,
                    identity,
                    link_row_id,
                )
            )

    sent = 0
    failed = 0
    for outcome_id, decision_id, source, delivery_target, body, delivery_key, is_direct, identity, link_row_id in candidates:
        # Re-verify row status and link currency right before each send so an unlink
        # that happened while an earlier outcome was in flight never delivers to it.
        skip = False
        with _write_transaction() as conn:
            row = conn.execute(
                "SELECT status FROM action_decision_outcomes WHERE id = ?",
                (outcome_id,),
            ).fetchone()
            if row is None or row[0] not in ("pending", "failed"):
                skip = True
            elif not is_direct and (not link_row_id or identity is None or _current_link(conn, identity) != link_row_id):
                conn.execute(
                    "UPDATE action_decision_outcomes SET status = 'unknown', "
                    "detail = 'recipient link is no longer current' "
                    "WHERE id = ? AND status IN ('pending', 'failed')",
                    (outcome_id,),
                )
                stale += 1
                skip = True
        if skip:
            continue
        try:
            if sender_for_source is not None:
                if not source:
                    raise RuntimeError("decision outcome has no captured recipient source")
                active_sender = sender_for_source(source)
            else:
                active_sender = sender
            if active_sender is None:
                raise RuntimeError("no outcome sender configured")
            message_id = str(
                active_sender(delivery_target, body, priority="normal", idempotency_key=delivery_key) or ""
            ).strip()
            if not message_id:
                raise RuntimeError("empty message id from outcome sender")
        except Exception as exc:
            failed += 1
            if waiting is not None:
                waiting.add(delivery_target)
            with _write_transaction() as conn:
                conn.execute(
                    "UPDATE action_decision_outcomes SET status = 'failed', detail = ? "
                    "WHERE id = ? AND status IN ('pending', 'failed')",
                    (str(exc)[:2000], outcome_id),
                )
            continue

        with _write_transaction() as conn:
            cur = conn.execute(
                "UPDATE action_decision_outcomes SET status = 'accepted_by_bus', provider_id = 'lens.nexus', "
                "message_id = ?, detail = '' WHERE id = ? AND status != 'accepted_by_bus'",
                (message_id, outcome_id),
            )
            if cur.rowcount:
                board_lane.stage(
                    conn,
                    "decision",
                    decision_id,
                    {
                        "kind": "decision",
                        "change": "outcome_receipt",
                        "id": decision_id,
                        "outcomeId": outcome_id,
                        "outcomeStatus": "accepted_by_bus",
                    },
                )
        sent += 1
    return {"sent": sent, "failed": failed, "stale": stale}


def append_system_outcome(conn: Any, decision: Any, text: str, event_id: str, now: float) -> None:
    """Within the answer transaction, before closing. No send and no new thread."""
    from lens.domains.comments.lifecycle import usable
    from lens.stores.comments_moved import discussions_moved, remember_closing
    decision_id, ref = decision.id, decision.ref
    if discussions_moved(conn):
        # The Board answer and the work owed to Nexus commit or roll back together.
        remember_closing(conn, {"id": event_id, "kind": "decision", "key": decision_id, "projectId": decision.project_id,
                                "ref": ref, "state": "decided", "body": f"Decided {ref}: {text}", "at": now})
        return
    if not usable(conn):
        return
    for (thread_id,) in conn.execute("SELECT id FROM comment_threads WHERE subject_kind = 'decision' AND subject_key = ? AND state = 'open'", (decision_id,)).fetchall():
        conn.execute("""INSERT INTO comment_entries
          (id, thread_id, number, kind, author_type, author_id, author_label, source, body, created_at)
          SELECT ?, ?, COALESCE(MAX(number), 0) + 1, 'system', 'user', 'user', 'User', 'local_user', ?, ?
          FROM comment_entries WHERE thread_id = ?""", (uuid.uuid4().hex, thread_id, f"Decided {ref}: {text}", time.time(), thread_id))
