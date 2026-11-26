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


async def prepare_impl(body: DecisionOutcomePrepareArgs, app_handle: Any) -> DecisionOutcome:
    from lens.domains.projects.action_decisions import _read_row, _decision_from_row
    from lens.domains.comments.threads import _current_link
    recipient = body.recipient
    with _write_transaction() as conn:
        row = _read_row(conn, body.id)
        if row is None:
            raise RuntimeError("decision not found")
        decision = _decision_from_row(row)
        if decision.state != "decided" or decision.answer is None:
            raise RuntimeError("record the decision before notifying its asker")
        if decision.answer.decision_revision != body.expected_revision:
            raise RuntimeError("the recorded answer changed")
        if decision.project_id != recipient.project_id:
            raise RuntimeError("asking identity belongs to another project")
        if decision.asker is not None and (decision.asker.kind != "agent" or decision.asker.id != recipient.target_id):
            raise RuntimeError("notify the recorded asking identity")
        identity = [recipient.project_id, recipient.kind, recipient.source, recipient.target_id]
        if not _current_link(conn, identity):
            raise RuntimeError("asking identity is no longer linked to this project")
        encoded = json.dumps(recipient.model_dump(), sort_keys=True, separators=(",", ":"))
        existing = conn.execute("SELECT id, recipient_json FROM action_decision_outcomes WHERE answer_id = ?", (decision.answer.id,)).fetchone()
        if existing:
            if existing[1] != encoded:
                raise RuntimeError("the recorded asking identity cannot be changed on retry")
            return _read(conn, existing[0])
        event = decision.answer
        answer = f"({event.option_key}) {event.option_label}" if event.option_key else event.text
        text = f"Decided {decision.ref}: {answer}" + (f". Note: {event.note}" if event.note else "")
        key = uuid.uuid4().hex
        conn.execute("INSERT INTO action_decision_outcomes (id, decision_id, answer_id, recipient_json, body, status) VALUES (?, ?, ?, ?, ?, 'pending')",
                     (key, decision.id, event.id, encoded, text))
        return _read(conn, key)


async def receipt_impl(body: DecisionOutcomeReceiptArgs, app_handle: Any) -> DecisionOutcome:
    with _write_transaction() as conn:
        current = _read(conn, body.id)
        if current.status == "accepted_by_bus":
            return current
        if body.status == "accepted_by_bus" and (not body.provider_id or not body.message_id):
            raise RuntimeError("bus acceptance requires a provider and message receipt")
        conn.execute("UPDATE action_decision_outcomes SET status = ?, provider_id = ?, message_id = ?, detail = ? WHERE id = ?",
                     (body.status, body.provider_id, body.message_id, body.detail[:2000], body.id))
        return _read(conn, body.id)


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
