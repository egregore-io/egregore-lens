"""Display aliases (``T-12``, ``TR-3``, ``TH-7``, ``TH-7#4``, ``D-5``) and their lookup.

Every record keeps an immutable opaque primary ``id``. Its readable alias is
for people and agents to type: unique within this Lens data root only,
allocated from a dedicated counter in the insert's transaction
(``lens.stores.ref_counters``), never changed and never recycled after a
delete. Aliases are case-sensitive and matched exactly (no trimming).
"""
from __future__ import annotations

import re
from typing import TYPE_CHECKING

from lens.domains.projects.action_decisions import read_decision_by_ref_number
from lens.domains.projects.action_item_updates import (
    batch_latest_assigned_at,
    batch_update_summaries,
    resolve_assigned_at,
)
from lens.domains.projects.action_items import _read_connection, _snapshot, served_item_from_row
from lens.domains.projects.action_tracks import _TRACK_COLUMNS, _track_from_row
from lens.schemas import RefLookupArgs, RefLookupResult
from lens.stores.blocking import run_blocking

if TYPE_CHECKING:
    from pytauri import AppHandle

_REF_MAX = 64
_NUMBER = r"([1-9][0-9]{0,15})"
_REF = re.compile(rf"(TR|TH|T|D)-{_NUMBER}(?:#{_NUMBER})?")


def _not_found(ref: str) -> RuntimeError:
    return RuntimeError(f"reference not found: {ref}")


def _ref_lookup_sync(ref: str, prefix: str, number: int, comment_number: int | None) -> RefLookupResult:
    # The ticket and the columns that serve its status: one snapshot.
    with _read_connection() as conn, _snapshot(conn):
        if prefix == "TH":
            from lens.domains.comments.threads import read_entry_by_number, read_thread_by_ref_number

            thread = read_thread_by_ref_number(conn, number)
            if thread is None:
                raise _not_found(ref)
            if comment_number is None:
                return RefLookupResult(ref=ref, kind="comment_thread", thread=thread)
            comment = read_entry_by_number(conn, thread, comment_number)
            if comment is None:
                raise _not_found(ref)
            return RefLookupResult(ref=ref, kind="comment", thread=thread, comment=comment)
        if prefix == "D":
            decision = read_decision_by_ref_number(conn, number)
            if decision is None:
                raise _not_found(ref)
            return RefLookupResult(ref=ref, kind="decision", decision=decision)
        if prefix == "TR":
            row = conn.execute(
                f"SELECT {_TRACK_COLUMNS} FROM action_tracks WHERE ref_number = ?",
                (number,),
            ).fetchone()
            if row is None:
                raise _not_found(ref)
            return RefLookupResult(ref=ref, kind="track", track=_track_from_row(row))
        row = conn.execute(
            "SELECT item_json, ref_number FROM action_items WHERE ref_number = ?",
            (number,),
        ).fetchone()
        if row is None:
            raise _not_found(ref)
        task = served_item_from_row(conn, row)
        latest, count = batch_update_summaries(conn, [task.id]).get(task.id, (None, 0))
        assigned_at = resolve_assigned_at(
            task,
            batch_latest_assigned_at(conn, [task.id]).get(task.id),
        )
        updates: dict[str, object] = {}
        if latest is not None or count:
            updates["latestUpdate"] = latest
            updates["updateCount"] = count
        if assigned_at is not None:
            updates["assignedAt"] = assigned_at
        from lens.domains.board import store as board_store
        from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_agent_display_name

        planned, source = board_store.project_planned_reviewer_conn(
            conn, task.id, project_id=task.egregoreProjectId, owner_id=task.assignee.id,
        )
        updates.update(plannedReviewerId=planned, plannedReviewerSource=source)
        active_review = board_store.project_active_review_conn(conn, task.id)
        if active_review is not None:
            last_v = active_review.get("lastVerdict")
            if isinstance(last_v, dict):
                raw_actor = str(last_v.get("actor") or "").strip()
                raw_name = str(last_v.get("actorName") or "").strip()
                if not raw_name or is_durable_agent_id(raw_name):
                    if board_store.is_person(raw_actor):
                        last_v["actorName"] = "You"
                    elif raw_actor and is_durable_agent_id(raw_actor):
                        last_v["actorName"] = resolve_agent_display_name(
                            conn, raw_actor, project_id=task.egregoreProjectId
                        )
                    elif raw_actor:
                        last_v["actorName"] = raw_actor
            updates["activeReview"] = active_review
        if task.canonicalItemId:
            crow = conn.execute(
                "SELECT ref_number FROM action_items WHERE id = ?",
                (task.canonicalItemId,),
            ).fetchone()
            if crow is not None and crow[0] is not None:
                updates["canonicalItemRef"] = f"T-{int(crow[0])}"
        if updates:
            task = task.model_copy(update=updates)
        return RefLookupResult(ref=ref, kind="task", task=task)


async def ref_lookup_impl(body: RefLookupArgs, app_handle: "AppHandle") -> RefLookupResult:
    """Resolve ``T-<n>``, ``TR-<n>``, ``TH-<n>``, ``TH-<n>#<m>`` or ``D-<n>``; refuse anything else."""
    ref = body.ref if isinstance(body.ref, str) else ""
    match = _REF.fullmatch(ref) if len(ref) <= _REF_MAX else None
    if match is None or (match.group(3) is not None and match.group(1) != "TH"):
        raise RuntimeError("invalid reference: expected T-<n>, TR-<n>, TH-<n>, TH-<n>#<m> or D-<n>")
    prefix, number = match.group(1), int(match.group(2))
    comment_number = int(match.group(3)) if match.group(3) is not None else None
    return await run_blocking(_ref_lookup_sync, ref, prefix, number, comment_number)
