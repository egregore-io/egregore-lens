"""Action Board decisions (contract C43): a question, its options and its answers.

Non-rebuildable product data in the Lens store (tables created by
``lens.stores.action_board_schema``), separate from action items: decisions
never appear in task lists, counts, progress, tickets or the status digest.

Rules:

- Create is INSERT-ONLY. The host assigns the id, the ``D-<n>`` alias (its
  own ``decision`` counter, allocated in the insert's transaction, never
  reused), the option keys (``a``..``h`` by position) and the asker: always
  the local user, with origin ``local_user``. No argument can set an id,
  alias, state, revision, origin, asker or answer, and nothing here imports
  records or acts for an agent (``import`` and ``agent_door`` are reserved
  names in the table CHECKs only).
- The question is frozen: title, context, area, options, recommended key
  and recommendation have no edit verb. Decisions and their history have no
  delete verb; history rows are append-only (store triggers refuse UPDATE
  and DELETE).
- States: open -> decided (answer), open -> withdrawn, decided -> open and
  withdrawn -> open (reopen). A decided decision must be reopened before it
  is answered again; reopen clears the current answer and decided time and
  keeps the history.
- Answer, reopen and withdraw run in ONE ``BEGIN IMMEDIATE`` transaction:
  the expected revision, the legal state and the option are checked against
  the STORED row; the revision bump, the immutable history row and the
  current-answer pointer commit together. ``approve`` selects the stored
  recommended option, never one the caller names. A stale revision is a
  ``conflict`` carrying the current row, with no write and no event.
- Every write stages one ``lens.action-board/items`` event with ``kind:
  "decision"`` inside its own transaction (B3), delivered after
  commit; refusals and conflicts queue nothing. Answering sends nothing to
  anyone and writes no comment or system entry.
- Reads are bounded pages in a stable order with cursors; counts are true
  totals computed in SQL in the same snapshot as the page.
"""
from __future__ import annotations

import json
import re
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from lens.domains.comments import lifecycle
from lens.domains.projects import board_lane
from lens.domains.projects._helpers import _project_ms, _validate_project_id
from lens.domains.projects.action_board_rules import (
    entity_id,
    has_control_character,
    multiline_text,
    single_line_text,
)
from lens.domains.projects.action_items import _read_connection, _write_transaction
from lens.domains.projects.action_tracks import _require_project
from lens.schemas import (
    ActionDecision,
    ActionDecisionActor,
    ActionDecisionAsker,
    ActionDecisionMetadataUpdateArgs,
    ActionDecisionAnswerArgs,
    ActionDecisionCounts,
    ActionDecisionCreateArgs,
    ActionDecisionEvent,
    ActionDecisionEventsListArgs,
    ActionDecisionEventsListResult,
    ActionDecisionOption,
    ActionDecisionOptionInput,
    ActionDecisionReopenArgs,
    ActionDecisionGetArgs,
    ActionDecisionsGetArgs,
    ActionDecisionsGetResult,
    ActionDecisionsListArgs,
    ActionDecisionsListResult,
    ActionDecisionWithdrawArgs,
    ActionDecisionWriteResult,
)
from lens.stores.ref_counters import allocate_ref_number

if TYPE_CHECKING:
    from pytauri import AppHandle

# ---------------------------------------------------------------------------
# Bounds (C43). Text lengths count Unicode code points.
# ---------------------------------------------------------------------------

TITLE_MAX = 200
CONTEXT_MAX = 8000
AREA_MAX = 60
OPTIONS_MAX = 8
OPTION_LABEL_MAX = 300
OPTION_DESCRIPTION_MAX = 2000
RECOMMENDATION_MAX = 2000
ANSWER_TEXT_MAX = 4000
NOTE_MAX = 4000
#: ``expected_revision``: the JavaScript safe-integer range.
REVISION_MAX = 2**53 - 1
PAGE_LIMIT_DEFAULT = 50
PAGE_LIMIT_MAX = 100
#: A page stops before its rows' text (``decision_text_bytes`` or
#: ``event_text_bytes``) would pass this many UTF-8 bytes; a page always holds
#: at least one row when one remains.
PAGE_BYTES_MAX = 1_048_576
#: Worst case of ``event_text_bytes``: 4 UTF-8 bytes per code point.
EVENT_TEXT_BYTES_MAX = 4 * (OPTION_LABEL_MAX + ANSWER_TEXT_MAX + NOTE_MAX)
#: Worst case of ``decision_text_bytes`` (its current answer included).
DECISION_TEXT_BYTES_MAX = (
    4 * (
        TITLE_MAX + CONTEXT_MAX + AREA_MAX + RECOMMENDATION_MAX
        + OPTIONS_MAX * (OPTION_LABEL_MAX + OPTION_DESCRIPTION_MAX)
    )
    + EVENT_TEXT_BYTES_MAX
)

_OPTION_KEYS = "abcdefgh"
_OPTION_KEY_INPUT_MAX = 8
_CURSOR = re.compile(r"[1-9][0-9]{0,15}")
_STATES = ("open", "decided", "withdrawn")
_COUNTER = "decision"

#: The only asker and answerer any code here records.
_LOCAL_USER = {"type": "user", "id": "user", "label": "User"}
_LOCAL_USER_JSON = json.dumps(_LOCAL_USER, sort_keys=True, separators=(",", ":"))

#: Invalid transitions, by (verb, stored state). Each text is stable.
_TRANSITION_REFUSALS = {
    ("answer", "decided"): "{ref} is decided; reopen it before answering again",
    ("answer", "withdrawn"): "{ref} is withdrawn; reopen it before answering",
    ("withdraw", "decided"): "{ref} is decided; reopen it before withdrawing",
    ("withdraw", "withdrawn"): "{ref} is already withdrawn",
    ("reopen", "open"): "{ref} is already open",
}

_DECISION_COLUMNS = (
    "id", "ref_number", "project_id", "track_id", "title", "context", "area", "options_json",
    "recommended_key", "recommendation", "state", "origin", "asked_by_json", "current_answer_id",
    "revision", "created_at", "updated_at", "decided_at", "asker_json", "linked_ticket_id",
)
_EVENT_COLUMNS = (
    "id", "decision_id", "number", "action", "option_key", "option_label", "text", "note",
    "by_json", "source", "decision_revision", "created_at",
)
_SELECT_DECISIONS = (
    "SELECT "
    + ", ".join(f"d.{column}" for column in _DECISION_COLUMNS)
    + ", "
    + ", ".join(f"e.{column}" for column in _EVENT_COLUMNS)
    + " FROM action_decisions AS d"
    " LEFT JOIN action_decision_events AS e ON e.id = d.current_answer_id"
)
_SELECT_EVENTS = "SELECT " + ", ".join(_EVENT_COLUMNS) + " FROM action_decision_events"


def decision_ref(ref_number: Any) -> str:
    return f"D-{int(ref_number)}"


def _new_id() -> str:
    return uuid.uuid4().hex


# ---------------------------------------------------------------------------
# Rows -> wire models
# ---------------------------------------------------------------------------

def _event_from_values(values: tuple[Any, ...]) -> ActionDecisionEvent:
    (event_id, decision_id, number, action, option_key, option_label, text, note,
     by_json, source, decision_revision, created_at) = values
    return ActionDecisionEvent(
        id=str(event_id),
        decision_id=str(decision_id),
        number=int(number),
        action=str(action),
        option_key=None if option_key is None else str(option_key),
        option_label=None if option_label is None else str(option_label),
        text=None if text is None else str(text),
        note=str(note or ""),
        by=ActionDecisionActor(**json.loads(str(by_json))),
        source=str(source),
        decision_revision=int(decision_revision),
        created_at=_project_ms(created_at),
    )


def _decision_from_row(row: tuple[Any, ...]) -> ActionDecision:
    """``row`` is one ``_SELECT_DECISIONS`` row (the decision, then its answer)."""
    values = row[: len(_DECISION_COLUMNS)]
    answer = row[len(_DECISION_COLUMNS):]
    (decision_id, ref_number, project_id, track_id, title, context, area, options_json,
     recommended_key, recommendation, state, origin, asked_by_json, _current_answer_id,
     revision, created_at, updated_at, decided_at, asker_json, linked_ticket_id) = values
    return ActionDecision(
        id=str(decision_id),
        ref=decision_ref(ref_number),
        project_id=None if project_id is None else str(project_id),
        track_id=None if track_id is None else str(track_id),
        title=str(title),
        context=str(context or ""),
        area=str(area or ""),
        options=[ActionDecisionOption(**option) for option in json.loads(str(options_json or "[]"))],
        recommended_key=None if recommended_key is None else str(recommended_key),
        recommendation=str(recommendation or ""),
        state=str(state),
        origin=str(origin),
        asked_by=ActionDecisionActor(**json.loads(str(asked_by_json))),
        asker=None if asker_json is None else ActionDecisionAsker(**json.loads(str(asker_json))),
        linked_ticket_id=linked_ticket_id,
        answer=None if answer[0] is None else _event_from_values(answer),
        revision=int(revision),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        decided_at=None if decided_at is None else _project_ms(decided_at),
    )


def _read_row(conn: Any, decision_id: str) -> tuple[Any, ...] | None:
    return conn.execute(f"{_SELECT_DECISIONS} WHERE d.id = ?", (decision_id,)).fetchone()


def read_decision_by_ref_number(conn: Any, ref_number: int) -> ActionDecision | None:
    """The decision whose alias is ``D-<ref_number>``, or ``None``."""
    row = conn.execute(f"{_SELECT_DECISIONS} WHERE d.ref_number = ?", (ref_number,)).fetchone()
    return None if row is None else _decision_from_row(row)


def _utf8_bytes(text: str | None) -> int:
    return len(text.encode("utf-8")) if text else 0


def event_text_bytes(event: ActionDecisionEvent) -> int:
    """UTF-8 bytes of a history row's text: option label copy, text, note."""
    return _utf8_bytes(event.option_label) + _utf8_bytes(event.text) + _utf8_bytes(event.note)


def decision_text_bytes(decision: ActionDecision) -> int:
    """UTF-8 bytes of a served decision's text: title, context, area, every
    option label and description, recommendation and its current answer."""
    size = sum(
        _utf8_bytes(text)
        for text in (decision.title, decision.context, decision.area, decision.recommendation)
    )
    size += sum(_utf8_bytes(option.label) + _utf8_bytes(option.description) for option in decision.options)
    return size + (event_text_bytes(decision.answer) if decision.answer is not None else 0)


# ---------------------------------------------------------------------------
# Validated input
# ---------------------------------------------------------------------------

def _decision_id(value: Any) -> str:
    return entity_id(value, "decision id")


def _expected_revision(value: Any) -> int:
    if type(value) is not int or not 1 <= value <= REVISION_MAX:
        raise RuntimeError("invalid expected_revision")
    return value


def _note(value: Any) -> str:
    return multiline_text(value, "decision note", max_len=NOTE_MAX)


def _answer_text(value: Any) -> str:
    text = multiline_text(value, "answer text", max_len=ANSWER_TEXT_MAX)
    if not text.strip():
        raise RuntimeError("answer text cannot be empty")
    return text


def _option_key(value: Any) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > _OPTION_KEY_INPUT_MAX
        or has_control_character(value)
    ):
        raise RuntimeError("invalid option_key")
    return value


def _options(values: list[ActionDecisionOptionInput]) -> list[ActionDecisionOption]:
    if len(values) > OPTIONS_MAX:
        raise RuntimeError(f"decision options exceed {OPTIONS_MAX}")
    options: list[ActionDecisionOption] = []
    for index, value in enumerate(values):
        label = single_line_text(value.label, "decision option label", max_len=OPTION_LABEL_MAX, required=True)
        description = multiline_text(
            value.description, "decision option description", max_len=OPTION_DESCRIPTION_MAX
        )
        if any(option.label == label for option in options):
            raise RuntimeError("decision option labels must be unique")
        options.append(ActionDecisionOption(key=_OPTION_KEYS[index], label=label, description=description))
    return options


def _limit(value: int | None) -> int:
    if value is None:
        return PAGE_LIMIT_DEFAULT
    if type(value) is not int or not 1 <= value <= PAGE_LIMIT_MAX:
        raise RuntimeError(f"limit must be 1-{PAGE_LIMIT_MAX}")
    return value


def _after(cursor: str | None) -> int:
    """The position a cursor names (0: from the start)."""
    if cursor is None:
        return 0
    if not isinstance(cursor, str) or _CURSOR.fullmatch(cursor) is None:
        raise RuntimeError("invalid cursor")
    return int(cursor)


def _state_filter(value: str | None) -> str | None:
    if value is None:
        return None
    if value not in _STATES:
        raise RuntimeError("invalid decision state: must be open, decided or withdrawn")
    return value


def _require_track_of(conn: Any, track_id: str, project_id: str) -> None:
    row = conn.execute("SELECT project_id FROM action_tracks WHERE id = ?", (track_id,)).fetchone()
    if row is None:
        raise RuntimeError(f"action track not found: {track_id}")
    if str(row[0]) != project_id:
        raise RuntimeError(f"action track {track_id} belongs to another project")


def _page(items: list[Any], limit: int, size_of: Callable[[Any], int]) -> tuple[list[Any], bool]:
    """At most ``limit`` items (``items`` holds up to ``limit + 1``) within the
    page byte budget, and whether any item remains after them."""
    page: list[Any] = []
    used = 0
    for item in items[:limit]:
        size = size_of(item)
        if page and used + size > PAGE_BYTES_MAX:
            break
        page.append(item)
        used += size
    return page, len(page) < len(items)


def _change_event(change: str, decision: ActionDecision) -> dict[str, Any]:
    return {
        "kind": "decision",
        "change": change,
        "decisionId": decision.id,
        "ref": decision.ref,
        "projectId": decision.project_id,
        "revision": decision.revision,
        "decision": decision.model_dump(mode="json"),
    }


# ---------------------------------------------------------------------------
# The one transition writer
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class _Change:
    """What a legal transition writes: one history row and the new state."""

    action: str
    state: str
    change: str
    note: str
    option_key: str | None = None
    option_label: str | None = None
    text: str | None = None


class _Conflict(Exception):
    def __init__(self, decision: ActionDecision) -> None:
        super().__init__("stale expected_revision")
        self.decision = decision


def _transition(
    app_handle: Any,
    decision_id: str,
    expected: int,
    decide: Callable[[ActionDecision], _Change],
    *,
    live_snapshot: Any = None,
) -> ActionDecisionWriteResult:
    """Check and write in one ``BEGIN IMMEDIATE`` transaction with its board event.

    Order: missing record (refusal), stale revision (conflict, rolled back),
    then ``decide`` checks the legal state and the option against the stored
    row (refusal). A committed change bumps the revision by one, appends one
    history row and sets or clears the current-answer pointer together.
    """
    try:
        with _write_transaction() as conn:
            now = time.time()  # under the write lock: times follow commit order
            row = _read_row(conn, decision_id)
            if row is None:
                raise RuntimeError(f"action decision not found: {decision_id}")
            current = _decision_from_row(row)
            if current.revision != expected:
                raise _Conflict(current)
            change = decide(current)
            was_terminal = lifecycle.is_terminal(conn, "decision", decision_id)
            revision = current.revision + 1
            (number,) = conn.execute(
                "SELECT COALESCE(MAX(number), 0) + 1 FROM action_decision_events WHERE decision_id = ?",
                (decision_id,),
            ).fetchone()
            event_id = _new_id()
            conn.execute(
                f"INSERT INTO action_decision_events ({', '.join(_EVENT_COLUMNS)})"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'local_user', ?, ?)",
                (
                    event_id, decision_id, int(number), change.action, change.option_key,
                    change.option_label, change.text, change.note, _LOCAL_USER_JSON, revision, now,
                ),
            )
            decided = change.state == "decided"
            updated_rows = conn.execute(
                """
                UPDATE action_decisions
                SET state = ?, current_answer_id = ?, revision = ?, updated_at = ?, decided_at = ?
                WHERE id = ? AND revision = ?
                """,
                (
                    change.state, event_id if decided else None, revision, now,
                    now if decided else None, decision_id, current.revision,
                ),
            ).rowcount
            if updated_rows != 1:
                raise RuntimeError(f"action decision changed during its write: {decision_id}")
            updated = _decision_from_row(_read_row(conn, decision_id))
            if decided:
                from lens.domains.projects.action_decision_outcomes import append_system_outcome, freeze_outcome
                from lens.domains.projects.action_dedupe_sweep import execute_dedupe_decision_in_tx
                freeze_outcome(conn, updated, live_snapshot=live_snapshot)
                words = f"({change.option_key}) {change.option_label}" if change.option_key else change.text or ""
                append_system_outcome(conn, updated, words + (f". Note: {change.note}" if change.note else ""), event_id, now)
                execute_dedupe_decision_in_tx(conn, updated)
            # Decided or withdrawn closes the decision's open discussions in this write.
            closed = lifecycle.Closed()
            lifecycle.close_for_subject(conn, "decision", decision_id, was_terminal, closed)
            board_lane.stage(conn, "decision", decision_id, _change_event(change.change, updated))
    except _Conflict as conflict:
        return ActionDecisionWriteResult(status="conflict", decision=conflict.decision)
    lifecycle.announce(app_handle, closed)
    from lens.domains.projects.needs_you import notify_decision_needs_you_change
    notify_decision_needs_you_change(updated, app_handle, change=change.change)
    return ActionDecisionWriteResult(status="ok", decision=updated)


def _refuse_transition(verb: str, decision: ActionDecision) -> None:
    refusal = _TRANSITION_REFUSALS.get((verb, decision.state))
    if refusal is not None:
        raise RuntimeError(refusal.format(ref=decision.ref))


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------

async def action_decision_get_impl(
    body: ActionDecisionGetArgs,
    app_handle: "AppHandle",
) -> ActionDecision:
    """Read a decision and its current answer by immutable ID."""
    decision_id = _decision_id(body.id)
    with _read_connection() as conn:
        row = _read_row(conn, decision_id)
        if row is None:
            raise RuntimeError(f"action decision not found: {decision_id}")
        return _decision_from_row(row)


_BATCH_DECISION_LIMIT = 200


async def action_decisions_get_impl(
    body: ActionDecisionsGetArgs,
    app_handle: "AppHandle",
) -> ActionDecisionsGetResult:
    """Read multiple decisions by ID and/or ``D-<n>`` ref in one snapshot."""
    raw_ids = [s.strip() for s in (body.ids or []) if isinstance(s, str) and s.strip()]
    raw_refs = [s.strip().upper() for s in (body.refs or []) if isinstance(s, str) and s.strip()]
    if len(raw_ids) + len(raw_refs) > _BATCH_DECISION_LIMIT:
        raise ValueError(
            f"too many decisions requested ({len(raw_ids) + len(raw_refs)} > {_BATCH_DECISION_LIMIT})"
        )
    ref_nums: list[int] = []
    for ref in raw_refs:
        if ref.startswith("D-") and ref[2:].isdigit():
            num = int(ref[2:])
            if num > 0:
                ref_nums.append(num)
    if not raw_ids and not ref_nums:
        return ActionDecisionsGetResult(decisions=[])

    found_by_id: dict[str, ActionDecision] = {}
    found_by_ref: dict[str, ActionDecision] = {}
    with _read_connection() as conn:
        conn.execute("BEGIN")
        try:
            if raw_ids:
                unique_ids = list(dict.fromkeys(raw_ids))
                placeholders = ",".join("?" for _ in unique_ids)
                for row in conn.execute(
                    f"{_SELECT_DECISIONS} WHERE d.id IN ({placeholders})",
                    unique_ids,
                ).fetchall():
                    dec = _decision_from_row(row)
                    found_by_id[dec.id] = dec
                    found_by_ref[dec.ref.upper()] = dec
            if ref_nums:
                unique_nums = list(dict.fromkeys(ref_nums))
                placeholders = ",".join("?" for _ in unique_nums)
                for row in conn.execute(
                    f"{_SELECT_DECISIONS} WHERE d.ref_number IN ({placeholders})",
                    unique_nums,
                ).fetchall():
                    dec = _decision_from_row(row)
                    found_by_id[dec.id] = dec
                    found_by_ref[dec.ref.upper()] = dec
        finally:
            conn.rollback()

    ordered: list[ActionDecision] = []
    seen: set[str] = set()
    for did in raw_ids:
        dec = found_by_id.get(did)
        if dec is not None and dec.id not in seen:
            seen.add(dec.id)
            ordered.append(dec)
    for ref in raw_refs:
        dec = found_by_ref.get(ref)
        if dec is not None and dec.id not in seen:
            seen.add(dec.id)
            ordered.append(dec)
    return ActionDecisionsGetResult(decisions=ordered)


async def action_decisions_list_impl(
    body: ActionDecisionsListArgs,
    app_handle: "AppHandle",
) -> ActionDecisionsListResult:
    """One page of decisions in ``D-<n>`` order, with true totals per state."""
    project_id = None if body.project_id is None else _validate_project_id(body.project_id)
    state = _state_filter(body.state)
    limit = _limit(body.limit)
    after = _after(body.cursor)
    scope = "" if project_id is None else " WHERE project_id = ?"
    scope_params: tuple[Any, ...] = () if project_id is None else (project_id,)
    conditions = ["d.ref_number > ?"]
    params: list[Any] = [after]
    if project_id is not None:
        conditions.append("d.project_id = ?")
        params.append(project_id)
    if state is not None:
        conditions.append("d.state = ?")
        params.append(state)
    with _read_connection() as conn:
        conn.execute("BEGIN")  # the page and the counts come from one snapshot
        try:
            rows = conn.execute(
                f"{_SELECT_DECISIONS} WHERE {' AND '.join(conditions)} ORDER BY d.ref_number LIMIT ?",
                (*params, limit + 1),
            ).fetchall()
            totals = conn.execute(
                f"SELECT state, COUNT(*) FROM action_decisions{scope} GROUP BY state",
                scope_params,
            ).fetchall()
        finally:
            conn.rollback()
    decisions, has_more = _page([_decision_from_row(row) for row in rows], limit, decision_text_bytes)
    counts = {name: 0 for name in _STATES}
    for name, count in totals:
        counts[str(name)] = int(count)
    return ActionDecisionsListResult(
        decisions=decisions,
        counts=ActionDecisionCounts(**counts),
        has_more=has_more,
        next_cursor=decisions[-1].ref.split("-", 1)[1] if has_more else None,
    )


def _asking_json(identity: ActionDecisionAsker | None) -> str | None:
    if identity is None:
        return None
    clean = single_line_text(identity.id, "asking identity", max_len=256, required=True)
    if clean != identity.id:
        raise RuntimeError("asking identity must not have surrounding whitespace")
    return json.dumps(identity.model_dump(), ensure_ascii=False, separators=(",", ":"))


def _require_linked_ticket(conn: Any, ticket_id: str | None, project_id: str | None) -> None:
    if ticket_id is None:
        return
    entity_id(ticket_id, "linked ticket id")
    row = conn.execute("SELECT project_id FROM action_items WHERE id = ?", (ticket_id,)).fetchone()
    if row is None or (row[0] or None) != project_id:
        raise RuntimeError("linked ticket must exist in the decision's project")


async def action_decision_metadata_update_impl(
    body: ActionDecisionMetadataUpdateArgs, app_handle: "AppHandle",
) -> ActionDecisionWriteResult:
    from lens.domains.projects._agent_identity import (
        fetch_live_nexus_agents,
        is_durable_agent_id,
        resolve_stored_agent_id,
    )

    decision_id = _decision_id(body.id)
    expected = _expected_revision(body.expected_revision)
    fields = body.model_fields_set & {"asker", "linked_ticket_id"}
    if not fields:
        raise RuntimeError("provide asking identity or linked ticket metadata")
    asking = _asking_json(body.asker)
    live_snapshot = None
    if (
        "asker" in fields
        and body.asker is not None
        and body.asker.kind == "agent"
        and not is_durable_agent_id(body.asker.id)
    ):
        live_snapshot = await fetch_live_nexus_agents(app_handle)
    with _write_transaction() as conn:
        row = _read_row(conn, decision_id)
        if row is None:
            raise RuntimeError(f"action decision not found: {decision_id}")
        current = _decision_from_row(row)
        if current.revision != expected:
            return ActionDecisionWriteResult(status="conflict", decision=current)
        if "linked_ticket_id" in fields:
            _require_linked_ticket(conn, body.linked_ticket_id, current.project_id)
        if "asker" in fields and body.asker is not None and body.asker.kind == "agent":
            resolved_id = resolve_stored_agent_id(
                conn, body.asker.id, project_id=current.project_id, snapshot=live_snapshot
            )
            asking = _asking_json(ActionDecisionAsker(kind="agent", id=resolved_id))
        patches = {"asker_json": asking} if "asker" in fields else {}
        if "linked_ticket_id" in fields:
            patches["linked_ticket_id"] = body.linked_ticket_id
        conn.execute("UPDATE action_decisions SET " + ", ".join(f"{key} = ?" for key in patches) +
                     ", revision = revision + 1, updated_at = ? WHERE id = ?",
                     (*patches.values(), time.time(), decision_id))
        updated = _decision_from_row(_read_row(conn, decision_id))
        board_lane.stage(conn, "decision", decision_id, _change_event("metadata", updated))
    return ActionDecisionWriteResult(status="ok", decision=updated)


async def action_decision_create_impl(
    body: ActionDecisionCreateArgs,
    app_handle: "AppHandle",
) -> ActionDecision:
    """Insert one open decision asked by the local user. Never an upsert."""
    from lens.domains.projects._agent_identity import (
        fetch_live_nexus_agents,
        is_durable_agent_id,
        resolve_stored_agent_id,
    )

    from lens.project_document_rules import check_decision_links

    title = single_line_text(body.title, "decision title", max_len=TITLE_MAX, required=True)
    context = multiline_text(body.context, "decision context", max_len=CONTEXT_MAX)
    area = single_line_text(body.area, "decision area", max_len=AREA_MAX, required=False)
    options = _options(body.options)
    recommended_key = body.recommended_key
    if recommended_key is not None and all(option.key != recommended_key for option in options):
        raise RuntimeError("recommended_key must be one of the option keys")
    recommendation = multiline_text(body.recommendation, "decision recommendation", max_len=RECOMMENDATION_MAX)
    for field_text in (context, recommendation):
        link_error = check_decision_links(field_text)
        if link_error:
            raise RuntimeError(link_error)
    project_id = None if body.project_id is None else _validate_project_id(body.project_id)
    track_id = None if body.track_id is None else entity_id(body.track_id, "track id")
    if track_id is not None and project_id is None:
        raise RuntimeError("a decision needs a project to have a track")
    asking = _asking_json(body.asker)
    live_snapshot = None
    if body.asker is not None and body.asker.kind == "agent" and not is_durable_agent_id(body.asker.id):
        live_snapshot = await fetch_live_nexus_agents(app_handle)
    options_json = json.dumps(
        [option.model_dump() for option in options], ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    with _write_transaction() as conn:
        now = time.time()  # under the write lock: times follow D-<n> order
        if project_id is not None:
            _require_project(conn, project_id)
            if track_id is not None:
                _require_track_of(conn, track_id, project_id)
        _require_linked_ticket(conn, body.linked_ticket_id, project_id)
        if body.asker is not None and body.asker.kind == "agent":
            resolved_id = resolve_stored_agent_id(
                conn, body.asker.id, project_id=project_id, snapshot=live_snapshot
            )
            asking = _asking_json(ActionDecisionAsker(kind="agent", id=resolved_id))
        decision_id = _new_id()
        conn.execute(
            f"INSERT INTO action_decisions ({', '.join(_DECISION_COLUMNS)})"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'local_user', ?, NULL, 1, ?, ?, NULL, ?, ?)",
            (
                decision_id, allocate_ref_number(conn, _COUNTER), project_id, track_id, title, context,
                area, options_json, recommended_key, recommendation, _LOCAL_USER_JSON, now, now, asking, body.linked_ticket_id,
            ),
        )
        decision = _decision_from_row(_read_row(conn, decision_id))
        board_lane.stage(conn, "decision", decision_id, _change_event("created", decision))
    from lens.domains.projects.needs_you import notify_decision_needs_you_change
    notify_decision_needs_you_change(decision, app_handle, change="created")
    return decision


async def action_decision_answer_impl(
    body: ActionDecisionAnswerArgs,
    app_handle: "AppHandle",
) -> ActionDecisionWriteResult:
    """Answer an open decision: ``approve`` (the stored recommendation) or
    ``change`` (one stored option, or written text)."""
    decision_id = _decision_id(body.id)
    expected = _expected_revision(body.expected_revision)
    via = body.via
    if via not in ("approve", "change"):
        raise RuntimeError("via must be approve or change")
    note = _note(body.note)
    option_key: str | None = None
    text: str | None = None
    if via == "approve":
        if body.option_key is not None or body.text is not None:
            raise RuntimeError("approve takes no option_key or text; it selects the stored recommendation")
    else:
        if (body.option_key is None) == (body.text is None):
            raise RuntimeError("change takes exactly one of option_key or text")
        option_key = None if body.option_key is None else _option_key(body.option_key)
        text = None if body.text is None else _answer_text(body.text)

    def decide(decision: ActionDecision) -> _Change:
        _refuse_transition("answer", decision)
        key = option_key
        if via == "approve":
            if decision.recommended_key is None:
                raise RuntimeError(f"{decision.ref} has no recommended option to approve")
            key = decision.recommended_key
        label: str | None = None
        if key is not None:
            option = next((option for option in decision.options if option.key == key), None)
            if option is None:
                raise RuntimeError(f"{decision.ref} has no option {key}")
            label = option.label
        return _Change(
            action=via, state="decided", change="answered", note=note,
            option_key=key, option_label=label, text=text,
        )

    from lens.domains.projects._agent_identity import fetch_live_nexus_agents

    live_snapshot = await fetch_live_nexus_agents(app_handle)
    return _transition(app_handle, decision_id, expected, decide, live_snapshot=live_snapshot)


async def action_decision_reopen_impl(
    body: ActionDecisionReopenArgs,
    app_handle: "AppHandle",
) -> ActionDecisionWriteResult:
    """Reopen a decided or withdrawn decision; the current answer is cleared."""
    decision_id = _decision_id(body.id)
    expected = _expected_revision(body.expected_revision)
    note = _note(body.note)

    def decide(decision: ActionDecision) -> _Change:
        _refuse_transition("reopen", decision)
        return _Change(action="reopen", state="open", change="reopened", note=note)

    return _transition(app_handle, decision_id, expected, decide)


async def action_decision_withdraw_impl(
    body: ActionDecisionWithdrawArgs,
    app_handle: "AppHandle",
) -> ActionDecisionWriteResult:
    """Withdraw an open decision (it no longer needs an answer)."""
    decision_id = _decision_id(body.id)
    expected = _expected_revision(body.expected_revision)
    note = _note(body.note)

    def decide(decision: ActionDecision) -> _Change:
        _refuse_transition("withdraw", decision)
        return _Change(action="withdraw", state="withdrawn", change="withdrawn", note=note)

    return _transition(app_handle, decision_id, expected, decide)


async def action_decision_events_list_impl(
    body: ActionDecisionEventsListArgs,
    app_handle: "AppHandle",
) -> ActionDecisionEventsListResult:
    """One page of a decision's history in ``number`` order, with its true total."""
    decision_id = _decision_id(body.id)
    limit = _limit(body.limit)
    after = _after(body.cursor)
    with _read_connection() as conn:
        conn.execute("BEGIN")  # the page and the total come from one snapshot
        try:
            if conn.execute("SELECT 1 FROM action_decisions WHERE id = ?", (decision_id,)).fetchone() is None:
                raise RuntimeError(f"action decision not found: {decision_id}")
            rows = conn.execute(
                f"{_SELECT_EVENTS} WHERE decision_id = ? AND number > ? ORDER BY number LIMIT ?",
                (decision_id, after, limit + 1),
            ).fetchall()
            (total,) = conn.execute(
                "SELECT COUNT(*) FROM action_decision_events WHERE decision_id = ?", (decision_id,)
            ).fetchone()
        finally:
            conn.rollback()
    events, has_more = _page([_event_from_values(row) for row in rows], limit, event_text_bytes)
    return ActionDecisionEventsListResult(
        decision_id=decision_id,
        events=events,
        total=int(total),
        has_more=has_more,
        next_cursor=str(events[-1].number) if has_more else None,
    )
