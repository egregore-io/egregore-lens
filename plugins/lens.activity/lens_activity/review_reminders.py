"""Short, one-time reminders to a reviewer who has an open unreviewed change.

Two triggers only — no escalation steps, no messages to other roles, no settings table:
1. Immediate: when a reviewer passes a ticket while one or more of its open changes
   still lack a counting verdict. Never blocks or refuses the ticket pass.
2. Scheduled (via the Jobs page switch): once after 1 hour for a change waiting on
   its named reviewer, only while that reviewer is verified not working.
"""
from __future__ import annotations

import logging
import os
import re
from collections.abc import Mapping
from typing import Any

from lens_activity.attribution_read import load_project_attribution
from lens_activity.changes_service import (
    _active_project_ids,
    _linked_repos,
    change_review_participants,
    classify_branch_stage,
    format_change_link,
    is_merge_historical,
)
from lens_activity.changes_store import (
    evaluate_gate,
    is_review_passed,
    matches_named_reviewer,
    note_to_wire,
    verdict_to_wire,
)
from lens_activity.ticket_closing import (
    _change_has_other_stop,
    _change_stands_passed,
    _core_refs_for_branch,
    _merge_branch_from_board_links,
    extract_merge_branch_name,
    extract_ticket_refs,
)

logger = logging.getLogger(__name__)

WAITING_REMINDER_AFTER_MS = 60 * 60 * 1000  # 1 hour
_TICKET_REF_RE = re.compile(r"^T-([1-9]\d{0,15})$")


def _find_open_unpassed_changes_for_ticket(
    service: Any,
    *,
    project_id: str,
    item_id: str,
    item_ref: str,
    ref_num: int,
    fallback_reviewer_id: str | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Return open unmerged branches (and stopped active merges) for ``item_ref`` lacking a counting pass."""
    from lens.domains.projects.action_items import _read_connection

    candidate_projects = [project_id] if project_id else _active_project_ids()
    found_changes: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    with _read_connection() as conn:
        for cand_pid in candidate_projects:
            repos = _linked_repos(cand_pid)
            if not repos:
                continue
            config = service.store.ensure_config(cand_pid)
            enabled_at = int(config.enabled_at or 0)
            attribution = load_project_attribution(cand_pid, live_agents=live_agents)
            notes = service.store.list_notes(cand_pid)
            verdicts_by_change = service.store.list_verdicts(cand_pid)
            needs_you_by_change = service._open_needs_you_by_change(cand_pid, live_agents=live_agents)
            linked_shas, linked_branches = attribution.refs_for_ticket(item_id, item_ref)
            linked_low = {sha.strip().lower() for sha in linked_shas if len(sha.strip()) >= 7}

            def _matches_sha(oid: str) -> bool:
                low = oid.lower()
                return any(low == s or low.startswith(s) or s.startswith(low) for s in linked_low)

            for repo in repos:
                label = repo.label or os.path.basename(repo.real)
                line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
                line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
                line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
                try:
                    listed = service.reader.list_repo_changes(
                        repo.id,
                        label,
                        repo.real,
                        limit=1,
                        include_unmerged=True,
                        line_ref=line_ref,
                        line_oid=line_oid,
                    )
                    wt_map = service.reader.branch_worktree_map(repo.real)
                except ValueError:
                    continue

                for item in listed.get("unmerged") or ():
                    ck = str(item.get("changeKey") or "")
                    branch = item.get("branch") if isinstance(item.get("branch"), str) else ""
                    if not ck or not branch or ck in seen_keys:
                        continue
                    note_rec = notes.get(ck)
                    core_refs = _core_refs_for_branch(branch, wt_map.get(branch))
                    extra = note_rec.extra_tickets if note_rec else ()
                    attr = attribution.resolve(oid=item.get("oid"), branch=branch, extra_refs=extra)
                    ticket_refs = {str(t.get("ref") or "") for t in attr["tickets"] if t.get("ref")}
                    tip = str(item.get("oid") or "")
                    if core_refs:
                        belongs = item_ref in core_refs
                    else:
                        belongs = (
                            item_ref in ticket_refs
                            or branch in linked_branches
                            or (bool(tip) and _matches_sha(tip))
                        )
                    if not belongs:
                        continue
                    seen_keys.add(ck)
                    eff_rev_id, eff_rev_name, b_ids, _b_names = change_review_participants(
                        attr, note_rec, live_agents=live_agents
                    )
                    if fallback_reviewer_id:
                        if any(
                            matches_named_reviewer(
                                fallback_reviewer_id, None, reviewer_id=bid, live_agents=live_agents
                            )
                            for bid in b_ids
                        ):
                            continue
                        if (eff_rev_id or eff_rev_name) and not matches_named_reviewer(
                            fallback_reviewer_id,
                            None,
                            reviewer_id=eff_rev_id,
                            reviewer_name=eff_rev_name,
                            live_agents=live_agents,
                        ):
                            continue
                    expected_tip = (tip or "").strip().lower() or None
                    if _change_stands_passed(
                        ck,
                        item,
                        attribution=attribution,
                        verdicts_by_change=verdicts_by_change,
                        notes=notes,
                        live_agents=live_agents,
                        expected_tip_oid=expected_tip,
                    ):
                        continue
                    # Also check with fallback reviewer when a worktree-only branch had no explicit reviewer.
                    note_wire = note_to_wire(note_rec) if note_rec is not None else None
                    if fallback_reviewer_id and not (eff_rev_id or eff_rev_name) and is_review_passed(
                        verdicts_by_change.get(ck, ()),
                        gate_events=getattr(note_rec, "gate_events", None) if note_rec else None,
                        reviewer_id=fallback_reviewer_id,
                        live_agents=live_agents,
                        expected_tip_oid=expected_tip,
                        changes_architecture=(note_wire["changesArchitecture"] if note_wire is not None else None),
                        architecture_approval=(note_wire["architectureApproval"] if note_wire is not None else None),
                        expected_plan_revision=(note_wire["planRevision"] if note_wire is not None else 0),
                    ):
                        continue
                    try:
                        link = format_change_link(cand_pid, ck)
                    except ValueError:
                        link = ""
                    found_changes.append(
                        {
                            "projectId": cand_pid,
                            "changeKey": ck,
                            "label": branch,
                            "headOid": tip,
                            "link": link,
                        }
                    )

                try:
                    found = service.reader.find_ticket_changes(
                        repo.id,
                        label,
                        repo.real,
                        ref_number=ref_num,
                        linked_shas=linked_shas,
                        linked_branches=linked_branches,
                        line_ref=line_ref,
                        line_oid=line_oid,
                    )
                except ValueError:
                    continue
                for merge_item in found.get("merges") or ():
                    ck = str(merge_item.get("changeKey") or "")
                    if not ck or ck in seen_keys:
                        continue
                    merge_branch = _merge_branch_from_board_links(
                        conn, merge_item.get("oid")
                    ) or extract_merge_branch_name(merge_item.get("subject"))
                    merge_refs = extract_ticket_refs(merge_branch)
                    if len(merge_refs) != 1 or merge_refs[0] != item_ref:
                        continue
                    seen_keys.add(ck)
                    if is_merge_historical(
                        merge_item,
                        enabled_at=enabled_at,
                        note_rec=notes.get(ck),
                        verdicts=list(verdicts_by_change.get(ck, ())),
                        needs_you=list(needs_you_by_change.get(ck, ())),
                    ):
                        continue
                    other_note = notes.get(ck)
                    merge_extra = other_note.extra_tickets if other_note else ()
                    merge_attr = attribution.resolve(
                        oid=merge_item.get("oid"),
                        branch=merge_branch,
                        extra_refs=merge_extra,
                    )
                    m_rev_id, m_rev_name, mb_ids, _mb_names = change_review_participants(
                        merge_attr, other_note, live_agents=live_agents
                    )
                    if fallback_reviewer_id:
                        if any(
                            matches_named_reviewer(
                                fallback_reviewer_id, None, reviewer_id=bid, live_agents=live_agents
                            )
                            for bid in mb_ids
                        ):
                            continue
                        if (m_rev_id or m_rev_name) and not matches_named_reviewer(
                            fallback_reviewer_id,
                            None,
                            reviewer_id=m_rev_id,
                            reviewer_name=m_rev_name,
                            live_agents=live_agents,
                        ):
                            continue
                    other_effects = getattr(other_note, "merge_close_effects", None) if other_note is not None else None
                    merge_stopped = _change_has_other_stop(
                        ck,
                        merge_item,
                        attribution=attribution,
                        verdicts_by_change=verdicts_by_change,
                        notes=notes,
                        live_agents=live_agents,
                    )
                    if not merge_stopped and isinstance(other_effects, dict) and other_effects.get("stopped"):
                        if not _change_stands_passed(
                            ck,
                            merge_item,
                            attribution=attribution,
                            verdicts_by_change=verdicts_by_change,
                            notes=notes,
                            live_agents=live_agents,
                        ):
                            merge_stopped = True
                    if merge_stopped:
                        try:
                            link = format_change_link(cand_pid, ck)
                        except ValueError:
                            link = ""
                        found_changes.append(
                            {
                                "projectId": cand_pid,
                                "changeKey": ck,
                                "label": merge_branch or str(merge_item.get("shortOid") or ck),
                                "headOid": str(merge_item.get("oid") or ""),
                                "link": link,
                            }
                        )

    found_changes.sort(key=lambda item: (item["label"], item["changeKey"]))
    return found_changes


async def remind_reviewer_for_ticket_pass(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    item_id: str,
    reviewer_id: str,
    round_ref: str = "",
    item_ref: str = "",
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """Send one immediate short message to a reviewer who passed a ticket while its change stays open."""
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import _read_connection
    from lens.stores.blocking import run_blocking

    if not board_hooks.is_review_reminder_enabled():
        return {"reminded": 0, "skipped": "disabled"}

    clean_reviewer = (reviewer_id or "").strip()
    if not clean_reviewer or board_store.is_person(clean_reviewer):
        return {"reminded": 0, "skipped": "not_agent"}

    def _collect() -> tuple[str, list[dict[str, Any]]]:
        resolved_ref = (item_ref or "").strip().upper()
        ref_num: int | None = None
        m = _TICKET_REF_RE.match(resolved_ref)
        if m:
            ref_num = int(m.group(1))
        elif item_id:
            with _read_connection() as conn:
                row = conn.execute(
                    "SELECT ref_number FROM action_items WHERE id = ?",
                    (item_id,),
                ).fetchone()
            if row and row[0] is not None:
                ref_num = int(row[0])
                resolved_ref = f"T-{ref_num}"
        if ref_num is None:
            return resolved_ref, []
        changes = _find_open_unpassed_changes_for_ticket(
            service,
            project_id=project_id,
            item_id=item_id,
            item_ref=resolved_ref,
            ref_num=ref_num,
            fallback_reviewer_id=clean_reviewer,
            live_agents=live_agents,
        )
        token = round_ref or item_id or resolved_ref
        fresh = [
            ch
            for ch in changes
            if not service.store.has_reminder(
                ch["projectId"],
                ch["changeKey"],
                clean_reviewer,
                trigger="ticket_pass",
                token=token,
            )
        ]
        return resolved_ref, fresh

    resolved_ref, open_changes = await run_blocking(_collect)
    if not open_changes:
        return {"reminded": 0, "changes": []}

    token = round_ref or item_id or resolved_ref
    if len(open_changes) == 1:
        only = open_changes[0]
        body = f"You passed {resolved_ref}, but the change is still open: please give your verdict there."
        if only["link"]:
            body += f"\nChange ({only['label']}): {only['link']}"
        else:
            body += f"\nChange: {only['label']}"
    else:
        lines = [
            f"You passed {resolved_ref}, but {len(open_changes)} changes are still open: please give your verdict there."
        ]
        for ch in open_changes:
            if ch["link"]:
                lines.append(f"- {ch['label']}: {ch['link']}")
            else:
                lines.append(f"- {ch['label']}")
        body = "\n".join(lines)

    idem_key = f"review-reminder:ticket_pass:{item_id or resolved_ref}:{clean_reviewer}:{token}"
    try:
        await board_delivery.deliver_via_lens_nexus_async(
            app_handle,
            clean_reviewer,
            body,
            priority="normal",
            idempotency_key=idem_key,
        )
    except Exception as exc:
        logger.warning("Could not deliver ticket-pass change reminder to %s for %s: %s", clean_reviewer, resolved_ref, exc)
        return {"reminded": 0, "error": str(exc)}

    def _record_all() -> None:
        for ch in open_changes:
            service.store.record_reminder(
                ch["projectId"],
                ch["changeKey"],
                clean_reviewer,
                trigger="ticket_pass",
                token=token,
                head_oid=ch["headOid"],
            )

    await run_blocking(_record_all)
    return {"reminded": len(open_changes), "changes": [ch["changeKey"] for ch in open_changes]}


async def check_waiting_review_reminders(
    service: Any,
    app_handle: Any,
    *,
    project_id: str | None = None,
    now_ms: int | None = None,
    waiting_after_ms: int = WAITING_REMINDER_AFTER_MS,
    runtime_facts: Mapping[str, dict[str, Any]] | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """Remind a reviewer ONCE after 1 hour for a waiting change, only while the reviewer is not working."""
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board import store as board_store
    from lens.stores.blocking import run_blocking

    if not board_hooks.is_review_reminder_enabled():
        return {"reminded": 0, "checked": 0, "skipped": "disabled"}

    ts_ms = int(now_ms) if now_ms is not None else service.store.now_ms()
    facts_map: Mapping[str, dict[str, Any]]
    if runtime_facts is not None:
        facts_map = runtime_facts
    else:
        try:
            facts_map = await board_delivery.collect_nexus_runtime_facts_async(app_handle)
        except Exception as exc:
            logger.warning("Review reminder check failed closed (runtime facts unavailable): %s", exc)
            return {"reminded": 0, "checked": 0, "skipped": "runtime_facts_unavailable"}

    def _scan_waiting() -> tuple[int, list[dict[str, Any]]]:
        project_ids = [project_id] if project_id else _active_project_ids()
        checked = 0
        due: list[dict[str, Any]] = []
        for pid in project_ids:
            repos = _linked_repos(pid)
            if not repos:
                continue
            config = service.store.ensure_config(pid)
            enabled_at = int(config.enabled_at or 0)
            gates = service.store.get_gates(pid)
            attribution = load_project_attribution(pid, live_agents=live_agents)
            notes = service.store.list_notes(pid)
            verdicts_by_change = service.store.list_verdicts(pid)
            needs_you_by_change = service._open_needs_you_by_change(pid, live_agents=live_agents)

            for repo in repos:
                label = repo.label or os.path.basename(repo.real)
                line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
                line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
                line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
                try:
                    listed = service.reader.list_repo_changes(
                        repo.id,
                        label,
                        repo.real,
                        limit=1,
                        include_unmerged=True,
                        line_ref=line_ref,
                        line_oid=line_oid,
                    )
                except ValueError:
                    continue

                for item in listed.get("unmerged") or ():
                    ck = str(item.get("changeKey") or "")
                    branch = item.get("branch") if isinstance(item.get("branch"), str) else ""
                    head_oid = str(item.get("oid") or "")
                    if not ck or not branch or not head_oid:
                        continue
                    note_rec = notes.get(ck)
                    verdict_recs = verdicts_by_change.get(ck, [])
                    needs_you_items = needs_you_by_change.get(ck, [])
                    stage = classify_branch_stage(
                        item,
                        enabled_at=enabled_at,
                        attribution=attribution,
                        note_rec=note_rec,
                        verdicts=verdict_recs,
                        needs_you=needs_you_items,
                    )
                    if stage != "review":
                        continue

                    checked += 1
                    extra = note_rec.extra_tickets if note_rec else ()
                    attr = attribution.resolve(oid=head_oid, branch=branch, extra_refs=extra)
                    from lens_activity.changes_service import effective_agents_and_makers

                    rev_id, rev_name, builder_ids, builder_names = change_review_participants(
                        attr, note_rec, live_agents=live_agents
                    )
                    if not rev_id or board_store.is_person(rev_id):
                        continue

                    _agents, makers = effective_agents_and_makers(attr, note_rec, live_agents=live_agents)
                    note_wire = note_to_wire(note_rec)
                    expected_tip = (
                        str(item.get("branchTipOid") or item.get("oid") or "").strip().lower() or None
                    )
                    gate = evaluate_gate(
                        gates,
                        verdicts=[verdict_to_wire(v) for v in verdict_recs],
                        builds=[],
                        proofs=note_wire["proofs"],
                        gate_events=note_wire["gateEvents"],
                        makers=makers,
                        merged=False,
                        reviewer_id=rev_id,
                        reviewer_name=rev_name,
                        needs_you=needs_you_items,
                        builder_ids=builder_ids,
                        builder_names=builder_names,
                        live_agents=live_agents,
                        expected_tip_oid=expected_tip,
                    )
                    if gate.get("gateId") != "review" or gate.get("stopped") or gate.get("waitingForAnswer"):
                        continue

                    # Verify reviewer is NOT working right now (fail closed if missing/stale/busy).
                    if not board_hooks._is_verified_idle(facts_map.get(rev_id)):
                        continue

                    # Determine when this change started waiting for this reviewer on the current revision.
                    assigned_ms = 0
                    ticket_ref = ""
                    for ticket in attr["tickets"]:
                        t_ref = str(ticket.get("ref") or "")
                        t_summary = attribution.tickets_by_ref.get(t_ref)
                        if t_summary and t_summary.status.lower() in ("in_review", "review") and t_summary.review_started_ms > 0:
                            assigned_ms = max(assigned_ms, int(t_summary.review_started_ms))
                            if not ticket_ref:
                                ticket_ref = t_ref
                    if not ticket_ref and attr["tickets"]:
                        ticket_ref = str(attr["tickets"][0].get("ref") or "")
                    if assigned_ms <= 0 and note_rec is not None and int(note_rec.updated_ms or 0) > 0:
                        assigned_ms = int(note_rec.updated_ms)
                    tip_ms = int(item.get("startedAt") or 0)
                    waiting_since_ms = max(assigned_ms, tip_ms) if assigned_ms > 0 else tip_ms
                    if waiting_since_ms <= 0 or (ts_ms - waiting_since_ms) < waiting_after_ms:
                        continue

                    # Strictly once per (change, reviewer, head_oid) — also skip if ticket_pass already reminded.
                    if service.store.has_reminder(
                        pid,
                        ck,
                        rev_id,
                        trigger="waiting_review",
                        token=head_oid,
                        head_oid=head_oid,
                    ):
                        continue

                    try:
                        link = format_change_link(pid, ck)
                    except ValueError:
                        link = ""
                    due.append(
                        {
                            "projectId": pid,
                            "changeKey": ck,
                            "reviewerId": rev_id,
                            "branch": branch,
                            "headOid": head_oid,
                            "ticketRef": ticket_ref,
                            "link": link,
                        }
                    )
        return checked, due

    checked_count, due_items = await run_blocking(_scan_waiting)
    sent: list[dict[str, str]] = []
    for entry in due_items:
        if not board_hooks.is_review_reminder_enabled():
            break
        rev_id = entry["reviewerId"]
        prefix = f"{entry['ticketRef']} ({entry['branch']})" if entry["ticketRef"] else f"Change {entry['branch']}"
        body = f"{prefix} has been waiting for your review for over an hour: please give your verdict there."
        if entry["link"]:
            body += f"\nChange: {entry['link']}"
        idem_key = f"review-reminder:waiting:{entry['changeKey']}:{rev_id}:{entry['headOid']}"
        try:
            await board_delivery.deliver_via_lens_nexus_async(
                app_handle,
                rev_id,
                body,
                priority="normal",
                idempotency_key=idem_key,
            )
        except Exception as exc:
            logger.warning("Could not deliver waiting review reminder to %s for %s: %s", rev_id, entry["changeKey"], exc)
            continue
        await run_blocking(
            lambda item=entry: service.store.record_reminder(
                item["projectId"],
                item["changeKey"],
                item["reviewerId"],
                trigger="waiting_review",
                token=item["headOid"],
                head_oid=item["headOid"],
                sent_ms=ts_ms,
            )
        )
        sent.append({"changeKey": entry["changeKey"], "reviewerId": rev_id})

    return {"reminded": len(sent), "checked": checked_count, "sent": sent}
