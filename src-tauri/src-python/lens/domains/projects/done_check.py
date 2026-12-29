"""Atomic builder claims, independent review and merge receipts."""

from __future__ import annotations

import json
import time
from typing import Any

from lens.domains.board import store
from lens.domains.projects.action_column_rules import ColumnsCache
from lens.domains.projects.action_item_associations import (
    attach_item_association_summaries_dicts,
)
from lens.domains.projects.action_item_updates import insert_update, _stage_update_added
from lens.domains.projects.action_items import _write_transaction, _stored_item
from lens.schemas.projects import TicketDoneCheckArgs, TicketNudgeArgs, TicketReviewArgs


def _project_pm(conn, project, actor):
    row = conn.execute(
        "SELECT policy_json FROM project_role_policies WHERE project_id = ?", (project,)
    ).fetchone()
    policy = json.loads(row[0]) if row else {}
    member = (policy.get("members") or {}).get(actor) or {}
    return actor == policy.get("pm") or "pm" in member.get("roles", [])


def _request(conn, body, owner, now_ms):
    previous = store.latest_check(conn, body.item_id, ["ask", "expire", "yes", "no"])
    pending = previous and previous["action"] == "ask" and previous["assignee"] == owner
    if isinstance(body, TicketNudgeArgs):
        operation = body.operation
        if operation == "ask":
            row = conn.execute(
                "SELECT value FROM board_meta WHERE key=?", ("nudge_pause:" + owner,)
            ).fetchone()
            pause = json.loads(row[0]) if row else {}
            if pause.get("paused") and (
                not pause.get("untilMs") or pause["untilMs"] > now_ms
            ):
                raise ValueError("Assignee has paused nudges")
            recent = conn.execute(
                "SELECT created_at FROM board_events WHERE created_at>=? "
                "AND json_extract(payload_json,'$.doneCheck.action')='ask' "
                "AND json_extract(payload_json,'$.doneCheck.assignee')=? ORDER BY created_at DESC LIMIT 6",
                (now_ms / 1000 - 3600, owner),
            ).fetchall()
            if recent and (len(recent) >= 6 or recent[0][0] * 1000 + 20_000 > now_ms):
                raise ValueError("Assignee cooldown or hourly cap")

            if pending:
                raise ValueError("A request is already pending, expire it first")
            if conn.execute(
                "SELECT 1 FROM board_events WHERE item_key=? AND "
                "json_extract(payload_json,'$.doneCheck.requestId')=? LIMIT 1",
                (body.item_id, body.request_id),
            ).fetchone():
                raise ValueError("Request id already used")
            if body.reviewer_id and body.reviewer_id.strip() in ("", owner):
                raise ValueError("Reviewer must be independent")
            return {
                "requestId": body.request_id,
                "reviewerId": body.reviewer_id.strip() if body.reviewer_id else None,
                "allowed": ["yes", "no"],
                "expiresAt": now_ms + 900_000,
                "reason": "Confirm completion",
            }
        attempts = {
            row[0]
            for row in conn.execute(
                "SELECT json_extract(payload_json,'$.doneCheck.action') FROM board_events "
                "WHERE item_key=? AND json_extract(payload_json,'$.doneCheck.requestId')=? "
                "AND json_extract(payload_json,'$.doneCheck.assignee')=?",
                (body.item_id, body.request_id, owner),
            )
        }
        if operation in attempts:
            raise ValueError("Duplicate service receipt")
        if operation == "escalate":
            if "ask" not in attempts or not attempts.intersection(
                {"no", "reject", "expire"}
            ):
                raise ValueError("No eligible request to escalate")
            return {"requestId": body.request_id}
        if not pending or previous["requestId"] != body.request_id:
            raise ValueError("No matching active request")
        if operation == "sent" and now_ms >= previous["expiresAt"]:
            raise ValueError("Request expired")
        if operation == "expire" and now_ms < previous["expiresAt"]:
            raise ValueError("Request has not expired")
    elif (
        not pending
        or previous["expiresAt"] <= now_ms
        or body.request_id
        and previous["requestId"] != body.request_id
    ):
        raise ValueError("No matching unexpired done-check request")
    return {"requestId": previous["requestId"]}


def _is_actor(conn, project_id, actor, stored) -> bool:
    """Whether the caller is the one written down. An id decides; a name only where no id was kept."""
    from lens.domains.projects._agent_identity import (
        is_durable_agent_id,
        resolve_agent_display_name,
    )

    if not stored or stored == actor:
        return bool(stored)
    if is_durable_agent_id(stored) or store.is_person(stored):
        return False
    name = resolve_agent_display_name(conn, actor, project_id=project_id)
    return bool(name) and name.casefold() == stored.casefold()


def _review(conn, body, item, actor) -> tuple[str, str]:
    active = store.project_active_review_conn(conn, body.item_id)
    columns = ColumnsCache(conn)
    in_review_col = columns.get(item.get("egregoreProjectId") or "").kind_of(item["status"]) == "review"
    if not active or active["state"] != "active" or not in_review_col:
        raise ValueError(
            "This ticket is not in review. Put it there first: ticket status <ref> in_review --reviewer <agent>"
        )
    round_ref = body.round_ref or active["roundRef"]
    if active["roundRef"] != round_ref:
        raise ValueError("That review is over. Leave out --round to answer the open one")
    project_id = item.get("egregoreProjectId") or None
    owner_id = str((item.get("assignee") or {}).get("id") or "").strip()
    reviewer_id = str(active.get("reviewerId") or "").strip()
    is_builder = _is_actor(conn, project_id, actor, owner_id)
    is_named_reviewer = _is_actor(conn, project_id, actor, reviewer_id)
    if is_builder or not is_named_reviewer:
        raise ValueError(
            "Only the named, independent reviewer can set the verdict. "
            "To name another one: ticket status <ref> in_review --reviewer <agent>"
        )
    latest = store.latest_check(conn, body.item_id, ["yes", "reject", "pass", "merge"])
    if body.verdict == "merge":
        if (
            active["verdict"] != "PASS"
            or not body.merge_commit
            or body.commit
            or (latest and latest.get("roundRef") == round_ref and latest["action"] != "pass")
        ):
            raise ValueError(
                "Merge confirmation requires a recorded PASS and full commit SHA"
            )
        merge = conn.execute(
            "SELECT 1 FROM board_links WHERE from_id=? AND kind='implemented_in' "
            "AND state='active' AND json_extract(metadata_json,'$.origin')='auto' AND to_type='merge_commit' AND length(to_ref)>=7 "
            "AND substr(?,1,length(to_ref))=to_ref AND rowid > "
            "(SELECT rowid FROM board_links WHERE id=? AND kind='review_round')",
            (body.item_id, body.merge_commit, active["linkId"]),
        ).fetchone()
        if not merge:
            raise ValueError(
                "No matching merge attributed to this ticket during review"
            )
        return "in_review", round_ref
    # A reviewer may find something after a pass. A stop ends the round, the next request opens another.
    second_thoughts = is_named_reviewer and active["verdict"] == "PASS" and body.verdict == "reject"
    if (active["verdict"] and not second_thoughts) or body.merge_commit:
        raise ValueError("Review already decided or unexpected merge receipt")
    pin_row = conn.execute(
        "SELECT COALESCE(to_version, '') FROM board_links WHERE from_id=? AND kind='review_round' "
        "AND to_ref=? AND state='active' LIMIT 1",
        (body.item_id, round_ref),
    ).fetchone()
    round_pin = str(pin_row[0] or "").strip().lower() if pin_row else ""
    has_code_link = bool(round_pin) or conn.execute(
        "SELECT 1 FROM board_links WHERE from_id=? AND state='active' AND kind='implemented_in' LIMIT 1",
        (body.item_id,),
    ).fetchone() is not None
    if has_code_link and not body.commit:
        raise ValueError(
            "Code verdicts require --commit <sha> naming the exact reviewed version"
        )
    if round_pin and body.commit:
        commit_low = body.commit.strip().lower()
        if len(round_pin) in (40, 64):
            matches_pin = commit_low == round_pin
        else:
            matches_pin = len(commit_low) >= len(round_pin) and commit_low.startswith(round_pin)
        if not matches_pin:
            raise ValueError(
                f"Reviewed --commit ({body.commit}) does not match the pinned round version ({round_pin})"
            )
    store.record_review_verdict_conn(
        conn,
        item_id=body.item_id,
        round_ref=round_ref,
        verdict="PASS" if body.verdict == "pass" else "HOLD",
        body=body.note,
        receipt=body.commit,
        actor=actor,
    )
    return ("in_progress" if body.verdict == "reject" else "in_review"), round_ref


async def ticket_command_impl(
    body, app_handle, *, actor: str, name: str, role: str
) -> dict[str, Any]:
    if not actor:
        raise ValueError("A bound agent identity is required")
    iid = body.item_id
    if (
        isinstance(body, TicketDoneCheckArgs)
        and body.answer == "yes"
        and not body.confirm_change_document
    ):
        from lens.domains.board import hooks as board_hooks
        from lens.domains.projects.action_items import _read_connection

        if board_hooks.has_review_request_gate():
            gate_context: dict[str, Any] | None = None
            with _read_connection() as rconn:
                rrow = rconn.execute(
                    "SELECT item_json, ref_number FROM action_items WHERE id=?", (iid,)
                ).fetchone()
                if rrow is not None:
                    ritem = _stored_item(rrow)
                    rowner = str((ritem.get("assignee") or {}).get("id") or "").strip()
                    if (
                        ritem.get("egregoreProjectId", "") == body.expected_project_id
                        and ritem["updatedAt"] == body.expected_updated_at
                        and rowner == actor
                        and ritem.get("status") == "in_progress"
                        and not ritem.get("idea")
                        and not ritem.get("archivedAt")
                        and not (body.reviewer_id and body.reviewer_id.strip() in ("", actor))
                        and (body.reviewer_id or body.expected_project_id)
                    ):
                        attach_item_association_summaries_dicts(rconn, ColumnsCache(rconn), [ritem])
                        if not ritem.get("blocked"):
                            ref_num = rrow[1]
                            item_ref = f"T-{int(ref_num)}" if ref_num is not None else ""
                            gate_context = {
                                "projectId": str(ritem.get("egregoreProjectId") or ""),
                                "itemId": iid,
                                "itemRef": item_ref,
                                "title": str(ritem.get("title") or ""),
                                "actor": actor,
                                "reviewerId": str(body.reviewer_id or ""),
                            }
            if gate_context is not None:
                confirmation = board_hooks.evaluate_review_request_gate(gate_context)
                if confirmation is not None:
                    return {
                        "id": iid,
                        "status": "in_progress",
                        "pending": True,
                        "reviewConfirmation": confirmation,
                    }
    with _write_transaction() as conn:
        store.ensure_board_schema(conn)
        row = conn.execute(
            "SELECT item_json, ref_number FROM action_items WHERE id=?", (iid,)
        ).fetchone()
        if not row:
            raise ValueError("Unknown ticket")
        item = _stored_item(row)
        from lens.domains.projects.ticket_rules import require_shape
        require_shape(item, ticket=True)
        if (
            item.get("egregoreProjectId", "") != body.expected_project_id
            or item["updatedAt"] != body.expected_updated_at
        ):
            raise ValueError("Ticket changed, reload before continuing")
        owner = str((item.get("assignee") or {}).get("id") or "").strip()
        if (not owner and not isinstance(body, TicketReviewArgs)) or item.get("idea") or item.get("archivedAt"):
            raise ValueError("Expected an assigned, unarchived ticket")
        attach_item_association_summaries_dicts(conn, ColumnsCache(conn), [item])
        if (
            item["blocked"]
            and not isinstance(body, TicketReviewArgs)
            and not (isinstance(body, TicketNudgeArgs) and body.operation == "expire")
        ):
            raise ValueError("Ticket is blocked")
        board = store._row_to_item(
            conn, store._ensure_board_item_from_canonical_conn(conn, iid)
        )
        # The board writes a word where the ticket leaves the field empty.
        board_owner = "" if board["owner"] == "unassigned" else board["owner"] or ""
        if board_owner != owner or board["status"] != item["status"]:
            raise ValueError("Ticket and board disagree")
        status = item["status"]
        if (
            not isinstance(body, TicketReviewArgs)
            and status != "in_progress"
            and not (
                isinstance(body, TicketNudgeArgs)
                and body.operation in ("escalate", "expire")
            )
        ):
            raise ValueError("Ticket must be in progress")
        data = {"assignee": owner}
        if isinstance(body, TicketDoneCheckArgs):
            if actor != owner:
                raise ValueError("Only the assignee can answer")
            if body.reviewer_id and (
                body.answer != "yes" or body.reviewer_id.strip() in ("", actor)
            ):
                raise ValueError("Choose an independent reviewer for a yes answer")
            data.update(_request(conn, body, owner, int(time.time() * 1000)))
            action = body.answer
            if action == "yes":
                request = store.latest_check(conn, iid, ["ask"])
                reviewer = body.reviewer_id or request.get("reviewerId")
                if not reviewer and not body.expected_project_id:
                    raise ValueError(
                        "An unscoped ticket requires an independent reviewer"
                    )
                review = store.start_review_round_conn(
                    conn,
                    item_id=iid,
                    actor=actor,
                    reviewer_id=reviewer,
                )
                data["roundRef"] = review["roundRef"]
                status = "in_review"
        elif isinstance(body, TicketReviewArgs):
            status, resolved_round_ref = _review(conn, body, item, actor)
            action = body.verdict
            data["roundRef"] = resolved_round_ref
            latest_yes = store.latest_check(conn, iid, ["yes"])
            if latest_yes and latest_yes.get("roundRef") == resolved_round_ref and latest_yes.get("requestId"):
                data["requestId"] = latest_yes["requestId"]
            if body.merge_commit:
                data["mergeCommit"] = body.merge_commit
        elif isinstance(body, TicketNudgeArgs):
            if role != "service" or body.assignee != owner:
                raise ValueError("Expected the done-check service and current assignee")
            data.update(_request(conn, body, owner, int(time.time() * 1000)))
            action = body.operation
        else:
            raise ValueError("Unsupported command")

        now = max(
            time.time(),
            (item["updatedAt"] + 2) / 1000,
            store.review_seconds(board["updatedAt"]) + 0.002,
        )
        data["action"] = action
        data["note"] = body.note
        text = f"Done-check {action} [{data.get('requestId') or data.get('roundRef')}]"
        if body.note:
            text += " " + " ".join(body.note.split())
        if len(text) > 500:
            raise ValueError(
                "Done-check note plus request header exceeds 500 characters"
            )
        update = insert_update(
            conn,
            item_id=iid,
            kind="note",
            body=text,
            author=actor,
            source="cli",
            now_s=now,
        )
        _stage_update_added(conn, iid, update)
        # Starting a round already increments revision. Verdict links do not.
        conn.execute(
            "UPDATE board_items SET status=?, status_changed_at=CASE WHEN status=? THEN status_changed_at "
            "ELSE ? END, revision=revision+?, updated_at=? WHERE id=?",
            (status, status, now, int(action != "yes"), now, iid),
        )
        store._sync_canonical_action_item_conn(conn, iid, status=status, now=now)
        store._stage_board_event(
            conn,
            event_type="item.updated"
            if status == item["status"]
            else "item.status_changed",
            item_id=iid,
            actor=actor,
            payload={
                "itemId": iid,
                "itemRef": board["ref"],
                "actor": actor,
                "projectId": board["projectId"],
                "title": board["title"],
                "before": {"status": item["status"]},
                "after": {"status": status},
                "doneCheck": data,
            },
        )
    return {"itemId": iid, "status": status, **data}


async def local_command(body, app_handle):
    from lens.domains.projects.ticket_caller import caller

    identity = caller.get()
    if not identity:
        raise ValueError("Missing verified local caller")
    actor, role = identity
    return await ticket_command_impl(
        body, app_handle, actor=actor, name=actor, role=role
    )


def history(conn, item_id):
    """Only command-generated Board events count. Never parse user notes as answers."""
    rows = conn.execute(
        "SELECT created_at,json_extract(payload_json,'$.doneCheck') FROM board_events "
        "WHERE item_key=? AND json_type(payload_json,'$.doneCheck')='object' "
        "ORDER BY rowid DESC LIMIT 100",
        (item_id,),
    ).fetchall()
    commit = conn.execute(
        "SELECT max(timestamp_ms) FROM board_activity_events WHERE item_id=? "
        "AND kind='git.commit' AND exit_code=0",
        (item_id,),
    ).fetchone()[0]
    return {
        "commitAt": commit or 0,
        "events": [
            {**json.loads(data), "at": int(at * 1000)} for at, data in reversed(rows)
        ],
    }
