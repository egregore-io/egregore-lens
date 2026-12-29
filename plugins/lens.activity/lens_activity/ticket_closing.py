"""Ticket closing and reopening tied to change review verdicts.

Rules:
- Only the ticket a branch is for (branch name first; worktree folder only when
  the branch name has no ticket) — plus its direct child tickets — is closed on
  a pass. Manually linked tickets, commit-message-only refs, and board relations
  are never touched.
- A ticket or child that still has another unpassed change standing in Review,
  Tests, or In progress on the Changes page (never Older branches, and never
  branches with no commit for 7 days, which are only named) stays open until
  its last change passes.
- A note on the ticket starting with "Still to do:" keeps the ticket open
  until a later note starts with "Nothing left to do".
- Stopping returns only the branch's ticket to In progress, and only when it
  currently stands in review or done. If the same reviewer previously passed and
  closed tickets, those are reopened first before moving the branch's ticket.
- Taking a pass back reopens only the exact tickets that pass closed, into the
  state each had before, without overwriting anything changed meanwhile. While
  another pass still stands on the change, nothing is reopened and ownership of
  what was closed transfers to that remaining pass.
- Passing while another reviewer's stop still stands closes nothing.
- Every status change runs through Action Board's ``action_item_update_impl``
  with the reviewer as the author. Planning or board failures are logged and
  never break the page or the verdict.
"""
from __future__ import annotations

import json
import logging
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from lens_activity.attribution_read import AttributionIndex, load_project_attribution
from lens_activity.changes_service import (
    _linked_repos,
    _parse_change_key,
    change_review_participants,
    classify_branch_stage,
    format_change_link,
    is_merge_historical,
)
from lens_activity.changes_store import (
    has_blocking_stop,
    is_review_passed,
    note_to_wire,
    verdict_counts_for_review,
)

logger = logging.getLogger(__name__)

_BRANCH_TICKET_RE = re.compile(r"(?:^|[/_-])t-?([1-9][0-9]{0,15})(?=[/_-]|$)", re.IGNORECASE)
_TICKET_REF_EXACT_RE = re.compile(r"^T-([1-9][0-9]{0,15})$")
_MERGE_BRANCH_SUBJECT_RE = re.compile(
    r"^Merge (?:remote-tracking )?branch ['\"](?:origin/)?([^'\"]+)['\"]",
    re.IGNORECASE,
)
STALE_BRANCH_MS = 7 * 24 * 60 * 60 * 1000
_STILL_TO_DO_PREFIX = "still to do:"
_NOTHING_LEFT_PREFIX = "nothing left to do"


@dataclass(frozen=True)
class _TicketRow:
    item_id: str
    ref: str
    title: str
    status: str
    updated_at: int
    archived: bool
    project_id: str = ""


def extract_ticket_refs(text: str | None) -> list[str]:
    """Extract distinct ``T-<n>`` references from a branch or worktree folder name."""
    if not text:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for match in _BRANCH_TICKET_RE.finditer(text.strip()):
        ref = f"T-{int(match.group(1))}"
        if ref not in seen:
            seen.add(ref)
            out.append(ref)
    return out


def extract_merge_branch_name(subject: str | None) -> str | None:
    """Return the merged branch name from a standard git merge subject, or None."""
    if not subject:
        return None
    m = _MERGE_BRANCH_SUBJECT_RE.match(subject.strip())
    return m.group(1).strip() if m else None


def _merge_branch_from_board_links(conn: Any, oid: str | None) -> str | None:
    if not oid:
        return None
    has_links = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_links'"
    ).fetchone()
    if has_links is None:
        return None
    clean_oid = oid.strip().lower()
    rows = conn.execute(
        """
        SELECT to_version, metadata_json
        FROM board_links
        WHERE state = 'active'
          AND kind = 'implemented_in'
          AND to_type = 'merge_commit'
          AND lower(to_ref) = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 4
        """,
        (clean_oid,),
    ).fetchall()
    for to_version, meta_json in rows:
        meta: dict[str, Any] = {}
        if meta_json:
            try:
                parsed = json.loads(meta_json)
                if isinstance(parsed, dict):
                    meta = parsed
            except (ValueError, TypeError):
                pass
        for candidate in (meta.get("mergedRef"), meta.get("branch"), to_version):
            if isinstance(candidate, str) and candidate.strip():
                return candidate.strip()
    return None


def _parse_ticket_row(row: tuple[Any, ...]) -> _TicketRow:
    item_id, ref_num, title, status, item_json = row[:5]
    row_project_id = str(row[5] or "") if len(row) > 5 else ""
    updated_at = 0
    archived = False
    if item_json:
        try:
            payload = json.loads(item_json)
            if isinstance(payload, dict):
                raw_u = payload.get("updatedAt")
                if isinstance(raw_u, int) and not isinstance(raw_u, bool):
                    updated_at = raw_u
                archived = bool(payload.get("archivedAt"))
        except (ValueError, TypeError):
            pass
    return _TicketRow(
        item_id=str(item_id),
        ref=f"T-{int(ref_num)}",
        title=str(title or ""),
        status=str(status or ""),
        updated_at=updated_at,
        archived=archived,
        project_id=row_project_id,
    )


def _lookup_ticket_by_ref(conn: Any, project_id: str, ref: str) -> _TicketRow | None:
    m = re.fullmatch(r"T-([1-9][0-9]{0,15})", ref)
    if not m:
        return None
    row = conn.execute(
        """
        SELECT id, ref_number, title, status, item_json, COALESCE(project_id, '')
        FROM action_items
        WHERE (COALESCE(project_id, '') = ? OR COALESCE(project_id, '') = '')
          AND ref_number = ?
        ORDER BY CASE WHEN COALESCE(project_id, '') = ? THEN 0 ELSE 1 END
        LIMIT 1
        """,
        (project_id, int(m.group(1)), project_id),
    ).fetchone()
    return _parse_ticket_row(row) if row is not None else None


def _lookup_ticket_by_id(conn: Any, item_id: str) -> _TicketRow | None:
    row = conn.execute(
        """
        SELECT id, ref_number, title, status, item_json, COALESCE(project_id, '')
        FROM action_items
        WHERE id = ? AND ref_number IS NOT NULL
        LIMIT 1
        """,
        (item_id,),
    ).fetchone()
    return _parse_ticket_row(row) if row is not None else None


def _lookup_children(conn: Any, project_id: str, parent_id: str) -> list[_TicketRow]:
    rows = conn.execute(
        """
        SELECT id, ref_number, title, status, item_json, COALESCE(project_id, '')
        FROM action_items
        WHERE COALESCE(project_id, '') = ?
          AND parent_id = ?
          AND ref_number IS NOT NULL
        ORDER BY ref_number ASC, id ASC
        """,
        (project_id, parent_id),
    ).fetchall()
    return [_parse_ticket_row(row) for row in rows]


def _done_column_id(scope_cols: Any) -> str | None:
    for col in scope_cols.columns:
        if col.id == "done" and col.kind == "done":
            return col.id
    for col in scope_cols.columns:
        if col.kind == "done":
            return col.id
    return None


def _active_column_id(scope_cols: Any) -> str | None:
    for col in scope_cols.columns:
        if col.id == "in_progress" and col.kind == "active":
            return col.id
    for col in scope_cols.columns:
        if col.kind == "active":
            return col.id
    return None


def _participants_for_raw(
    raw_item: Mapping[str, Any],
    *,
    attribution: AttributionIndex,
    note_rec: Any,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> tuple[str | None, str | None, list[str], list[str]]:
    extra = note_rec.extra_tickets if note_rec else ()
    attr = attribution.resolve(
        oid=raw_item.get("oid"),
        tip_oid=raw_item.get("branchTipOid"),
        commit_oids=raw_item.get("commitOids") or (),
        own_oids=raw_item.get("ownCommitOids"),
        branch=raw_item.get("branch"),
        subject=raw_item.get("subject"),
        extra_refs=extra,
    )
    return change_review_participants(attr, note_rec, live_agents=live_agents)


def _change_stands_passed(
    change_key: str,
    raw_item: Mapping[str, Any],
    *,
    attribution: AttributionIndex,
    verdicts_by_change: Mapping[str, list[Any]],
    notes: Mapping[str, Any],
    live_agents: Mapping[str, tuple[str, str]] | None = None,
    expected_tip_oid: str | None = None,
    allow_gate_event_fallback: bool = True,
    require_tip_match: bool = False,
) -> bool:
    note_rec = notes.get(change_key)
    rev_id, rev_name, builder_ids, builder_names = _participants_for_raw(
        raw_item, attribution=attribution, note_rec=note_rec, live_agents=live_agents
    )
    gate_events = getattr(note_rec, "gate_events", None) if note_rec is not None else None
    note_wire = note_to_wire(note_rec) if note_rec is not None else None
    return is_review_passed(
        verdicts_by_change.get(change_key, ()),
        gate_events=gate_events,
        reviewer_id=rev_id,
        reviewer_name=rev_name,
        builder_ids=builder_ids,
        builder_names=builder_names,
        live_agents=live_agents,
        expected_tip_oid=expected_tip_oid,
        allow_gate_event_fallback=allow_gate_event_fallback,
        require_tip_match=require_tip_match,
        changes_architecture=(note_wire["changesArchitecture"] if note_wire is not None else None),
        architecture_approval=(note_wire["architectureApproval"] if note_wire is not None else None),
        expected_plan_revision=(note_wire["planRevision"] if note_wire is not None else 0),
    )


def _change_has_other_stop(
    change_key: str,
    raw_item: Mapping[str, Any],
    *,
    attribution: AttributionIndex,
    verdicts_by_change: Mapping[str, list[Any]],
    notes: Mapping[str, Any],
    excluding_actor_id: str | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> bool:
    note_rec = notes.get(change_key)
    if note_rec is not None and getattr(note_rec, "changes_architecture", None) is True:
        note_wire = note_to_wire(note_rec)
        arch_app = note_wire.get("architectureApproval")
        if isinstance(arch_app, Mapping) and arch_app.get("decision") == "rejected":
            return True
    rev_id, rev_name, builder_ids, builder_names = _participants_for_raw(
        raw_item, attribution=attribution, note_rec=note_rec, live_agents=live_agents
    )
    return has_blocking_stop(
        verdicts_by_change.get(change_key, ()),
        excluding_actor_id=excluding_actor_id,
        reviewer_id=rev_id,
        reviewer_name=rev_name,
        builder_ids=builder_ids,
        builder_names=builder_names,
        live_agents=live_agents,
    )


def _core_refs_for_branch(branch: str | None, worktree_basename: str | None) -> list[str]:
    """The branch name decides; the worktree folder counts only when the branch name has no ticket."""
    branch_refs = extract_ticket_refs(branch)
    if branch_refs:
        return branch_refs
    return extract_ticket_refs(worktree_basename)


def resolve_core_ticket_refs(
    service: Any,
    project_id: str,
    change_key: str,
    *,
    raw_detail: Mapping[str, Any],
    repo_real: str | None,
    conn: Any,
    strict_worktree: bool = False,
) -> tuple[str, list[str]]:
    """Return ``(status, refs)`` where status is ``'clear'``, ``'none'``, or ``'ambiguous'``."""
    kind = str(raw_detail.get("kind") or "")
    branch = raw_detail.get("branch") if isinstance(raw_detail.get("branch"), str) else None

    refs: list[str] = []
    if kind == "branch" or branch:
        worktree_base: str | None = None
        if branch and repo_real:
            wt_map = service.reader.branch_worktree_map(repo_real, strict=strict_worktree)
            worktree_base = wt_map.get(branch)
        refs = _core_refs_for_branch(branch, worktree_base)
    elif kind == "merge":
        merge_branch = _merge_branch_from_board_links(conn, raw_detail.get("oid")) or extract_merge_branch_name(
            raw_detail.get("subject")
        )
        refs = extract_ticket_refs(merge_branch)

    if not refs:
        return "none", []
    if len(refs) > 1:
        return "ambiguous", refs
    return "clear", refs


def _timestamp_to_ms(value: Any) -> float:
    if value is None or isinstance(value, bool):
        return 0.0
    try:
        num = float(value)
    except (TypeError, ValueError):
        return 0.0
    if num <= 0:
        return 0.0
    return num * 1000.0 if num < 1e11 else num


def _still_to_do_note_for_ticket(conn: Any, item_id: str) -> str | None:
    """Return the active 'Still to do:' note text if no later 'Nothing left to do' note clears it."""
    if not item_id:
        return None
    events: list[tuple[float, int, int, str]] = []
    has_updates = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_item_updates'"
    ).fetchone()
    if has_updates is not None:
        rows = conn.execute(
            """
            SELECT created_at, rowid, body
            FROM action_item_updates
            WHERE item_id = ?
            ORDER BY created_at ASC, rowid ASC
            """,
            (item_id,),
        ).fetchall()
        for created_at, rowid, body in rows:
            if isinstance(body, str) and body.strip():
                events.append((_timestamp_to_ms(created_at), 0, int(rowid), body))
    has_threads = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'comment_threads'"
    ).fetchone()
    has_entries = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'comment_entries'"
    ).fetchone()
    if has_threads is not None and has_entries is not None:
        rows = conn.execute(
            """
            SELECT ce.created_at, ce.rowid, ce.body
            FROM comment_entries ce
            JOIN comment_threads ct ON ct.id = ce.thread_id
            WHERE ct.subject_kind = 'task' AND ct.subject_key = ?
            ORDER BY ce.created_at ASC, ce.rowid ASC
            """,
            (item_id,),
        ).fetchall()
        for created_at, rowid, body in rows:
            if isinstance(body, str) and body.strip():
                events.append((_timestamp_to_ms(created_at), 1, int(rowid), body))
    events.sort(key=lambda item: (item[0], item[1], item[2]))
    active_note: str | None = None
    for _, _, _, body in events:
        stripped = body.lstrip()
        lowered = stripped.casefold()
        if lowered.startswith(_STILL_TO_DO_PREFIX):
            first_line = stripped.splitlines()[0].strip()
            active_note = first_line[:120]
        elif lowered.startswith(_NOTHING_LEFT_PREFIX):
            active_note = None
    return active_note


def _inspect_other_changes(
    service: Any,
    project_id: str,
    current_change_key: str,
    target_refs: set[str],
    *,
    enabled_at: int,
    attribution: AttributionIndex,
    verdicts_by_change: Mapping[str, list[Any]],
    notes: Mapping[str, Any],
    needs_you_by_change: Mapping[str, list[dict[str, Any]]],
    live_agents: Mapping[str, tuple[str, str]] | None = None,
    now_ms: int | None = None,
    strict_open_branches: bool = False,
) -> dict[str, dict[str, Any]]:
    """Inspect sibling changes per ticket: unpassed active, already passed, and stale (>7d) branches."""
    from lens.domains.projects.action_items import _read_connection

    result: dict[str, dict[str, Any]] = {
        ref: {"unpassed": 0, "passed": 0, "staleBranches": []} for ref in target_refs
    }
    if not target_refs:
        return result
    current_now_ms = int(now_ms if now_ms is not None else service.store.now_ms())
    config = service.store.ensure_config(project_id)
    repos = _linked_repos(project_id)
    seen_keys: set[str] = {current_change_key}

    linked_refs_by_target: dict[str, tuple[set[str], set[str]]] = {}
    if strict_open_branches:
        for ref in target_refs:
            ticket = attribution.tickets_by_ref.get(ref)
            linked_refs_by_target[ref] = attribution.refs_for_ticket(
                ticket.item_id if ticket is not None else "",
                ref,
            )

    with _read_connection() as conn:
        for repo in repos:
            label = repo.label or os.path.basename(repo.real)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
            line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
            try:
                former_refs = tuple(
                    str(x).strip()
                    for x in (line_cfg.get("formerRefs") or ())
                    if isinstance(x, str) and str(x).strip()
                ) if isinstance(line_cfg, dict) else ()
                listed = service.reader.list_repo_changes(
                    repo.id,
                    label,
                    repo.real,
                    limit=1,
                    include_unmerged=True,
                    line_ref=line_ref,
                    line_oid=line_oid,
                    former_refs=former_refs,
                )
                wt_map = service.reader.branch_worktree_map(
                    repo.real, strict=strict_open_branches
                )
            except (ValueError, RuntimeError, OSError):
                if strict_open_branches:
                    raise
                continue

            # 1. Unmerged branches standing in Review or In progress (never Older branches).
            #    Branches merged another way, marked merged, marked not needed, or stale (> 7 days)
            #    no longer hold a ticket open.
            line_oid_val = (listed.get("repo") or {}).get("lineOid")
            for item in listed.get("unmerged") or ():
                other_key = str(item.get("changeKey") or "")
                if not other_key or other_key in seen_keys:
                    continue
                other_note = notes.get(other_key)
                other_tip = str(item.get("branchTipOid") or item.get("oid") or "").strip().lower() or None
                from lens_activity.changes_store import effective_manual_resolution

                if effective_manual_resolution(other_note, other_tip) in ("merged", "not_needed"):
                    seen_keys.add(other_key)
                    continue
                other_branch = item.get("branch") if isinstance(item.get("branch"), str) else None
                other_refs = _core_refs_for_branch(other_branch, wt_map.get(other_branch) if other_branch else None)
                if strict_open_branches:
                    matched_set: set[str] = {ref for ref in other_refs if ref in result}
                    extra_refs = tuple(other_note.extra_tickets) if other_note is not None else ()
                    for raw_extra in extra_refs:
                        clean_extra = str(raw_extra or "").strip().upper()
                        if clean_extra in result:
                            matched_set.add(clean_extra)
                    attr = attribution.resolve(
                        oid=item.get("oid"),
                        tip_oid=other_tip,
                        commit_oids=item.get("commitOids") or (),
                        own_oids=item.get("ownCommitOids"),
                        branch=other_branch,
                        subject=item.get("subject"),
                        extra_refs=extra_refs,
                    )
                    for linked_ticket in attr.get("tickets") or ():
                        t_ref = str(linked_ticket.get("ref") or "").strip().upper()
                        if t_ref in result:
                            matched_set.add(t_ref)
                    for ref in target_refs:
                        if ref in matched_set:
                            continue
                        linked_shas, linked_branches = linked_refs_by_target.get(ref, (set(), set()))
                        if other_branch and other_branch in linked_branches:
                            matched_set.add(ref)
                            continue
                        if linked_shas and other_tip and service.reader.branch_contains_any_sha(
                            repo.real,
                            tip_oid=other_tip,
                            line_oid=str(line_oid_val) if line_oid_val else None,
                            shas=linked_shas,
                        ):
                            matched_set.add(ref)
                    if not matched_set:
                        continue
                    seen_keys.add(other_key)
                    for ref in matched_set:
                        result[ref]["unpassed"] += 1
                    continue
                if len(other_refs) != 1:
                    continue
                only_ref = other_refs[0]
                if only_ref not in result:
                    continue
                seen_keys.add(other_key)
                if (
                    line_oid_val
                    and other_branch
                    and item.get("oid")
                    and service.resolve_branch_merged_another_way(
                        project_id,
                        repo.id,
                        label,
                        repo.real,
                        branch=other_branch,
                        tip_oid=str(item["oid"]),
                        line_oid=str(line_oid_val),
                        former_line_oids=listed["repo"].get("formerLineOids") or (),
                    )
                    is not None
                ):
                    result[only_ref]["passed"] += 1
                    continue
                stage = classify_branch_stage(
                    item,
                    enabled_at=enabled_at,
                    attribution=attribution,
                    note_rec=other_note,
                    verdicts=list(verdicts_by_change.get(other_key, ())),
                    needs_you=list(needs_you_by_change.get(other_key, ())),
                )
                if stage not in ("review", "in_progress"):
                    continue
                other_verdicts = list(verdicts_by_change.get(other_key, ()))
                other_note = notes.get(other_key)
                other_needs = list(needs_you_by_change.get(other_key, ()))
                has_activity = bool(other_verdicts or (other_note and other_note.gate_events) or other_needs)
                started_at = int(item.get("startedAt") or 0)
                if enabled_at > 0 and started_at > 0 and started_at < enabled_at and not has_activity:
                    continue
                current_tip = str(item.get("branchTipOid") or item.get("oid") or "").strip().lower() or None
                stands_passed = _change_stands_passed(
                    other_key,
                    item,
                    attribution=attribution,
                    verdicts_by_change=verdicts_by_change,
                    notes=notes,
                    live_agents=live_agents,
                    expected_tip_oid=current_tip,
                )
                if stands_passed:
                    result[only_ref]["passed"] += 1
                    continue
                if started_at > 0 and current_now_ms - started_at > STALE_BRANCH_MS:
                    if other_branch and other_branch not in result[only_ref]["staleBranches"]:
                        result[only_ref]["staleBranches"].append(other_branch)
                    continue
                result[only_ref]["unpassed"] += 1

            # 2. Active merges for each target ticket (not historical) that are stopped or still in Review.
            for ref in target_refs:
                m_ref = _TICKET_REF_EXACT_RE.match(ref)
                if not m_ref:
                    continue
                ref_num = int(m_ref.group(1))
                ticket = attribution.tickets_by_ref.get(ref)
                linked_shas, linked_branches = (
                    attribution.refs_for_ticket(ticket.item_id, ref)
                    if ticket is not None
                    else (set(), set())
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
                except (ValueError, RuntimeError, OSError):
                    if strict_open_branches:
                        raise
                    continue
                for merge_item in found.get("merges") or ():
                    other_key = str(merge_item.get("changeKey") or "")
                    if not other_key or other_key in seen_keys:
                        continue
                    merge_branch = _merge_branch_from_board_links(
                        conn, merge_item.get("oid")
                    ) or extract_merge_branch_name(merge_item.get("subject"))
                    other_refs = extract_ticket_refs(merge_branch)
                    if len(other_refs) != 1 or other_refs[0] != ref:
                        continue
                    seen_keys.add(other_key)
                    if is_merge_historical(
                        merge_item,
                        enabled_at=enabled_at,
                        note_rec=notes.get(other_key),
                        verdicts=list(verdicts_by_change.get(other_key, ())),
                        needs_you=list(needs_you_by_change.get(other_key, ())),
                    ):
                        continue
                    other_note = notes.get(other_key)
                    other_effects = getattr(other_note, "merge_close_effects", None) if other_note is not None else None
                    merge_has_stop = _change_has_other_stop(
                        other_key,
                        merge_item,
                        attribution=attribution,
                        verdicts_by_change=verdicts_by_change,
                        notes=notes,
                        live_agents=live_agents,
                    )
                    if not merge_has_stop and isinstance(other_effects, dict) and other_effects.get("stopped"):
                        if not _change_stands_passed(
                            other_key,
                            merge_item,
                            attribution=attribution,
                            verdicts_by_change=verdicts_by_change,
                            notes=notes,
                            live_agents=live_agents,
                        ):
                            merge_has_stop = True
                    if not merge_has_stop and merge_branch:
                        branch_key = f"{repo.id}:branch:{merge_branch}"
                        if branch_key != current_change_key and branch_key in verdicts_by_change:
                            branch_stub = {"kind": "branch", "changeKey": branch_key, "branch": merge_branch}
                            if _change_has_other_stop(
                                branch_key,
                                branch_stub,
                                attribution=attribution,
                                verdicts_by_change=verdicts_by_change,
                                notes=notes,
                                live_agents=live_agents,
                            ) and not _change_stands_passed(
                                other_key,
                                merge_item,
                                attribution=attribution,
                                verdicts_by_change=verdicts_by_change,
                                notes=notes,
                                live_agents=live_agents,
                            ):
                                merge_has_stop = True
                    if merge_has_stop:
                        result[ref]["unpassed"] += 1
                    else:
                        merge_tip_oid = str(merge_item.get("branchTipOid") or "").strip().lower() or None
                        merge_passed = _change_stands_passed(
                            other_key,
                            merge_item,
                            attribution=attribution,
                            verdicts_by_change=verdicts_by_change,
                            notes=notes,
                            live_agents=live_agents,
                        )
                        if not merge_passed and merge_branch:
                            branch_key = f"{repo.id}:branch:{merge_branch}"
                            if branch_key not in seen_keys and branch_key in verdicts_by_change:
                                branch_stub = {
                                    "kind": "branch",
                                    "changeKey": branch_key,
                                    "branch": merge_branch,
                                    "branchTipOid": merge_tip_oid,
                                }
                                if _change_stands_passed(
                                    branch_key,
                                    branch_stub,
                                    attribution=attribution,
                                    verdicts_by_change=verdicts_by_change,
                                    notes=notes,
                                    live_agents=live_agents,
                                    expected_tip_oid=merge_tip_oid,
                                ):
                                    merge_passed = True
                                    seen_keys.add(branch_key)
                        if merge_passed:
                            result[ref]["passed"] += 1
    return result


def _count_other_unpassed_changes(
    service: Any,
    project_id: str,
    current_change_key: str,
    target_refs: set[str],
    *,
    enabled_at: int,
    attribution: AttributionIndex,
    verdicts_by_change: Mapping[str, list[Any]],
    notes: Mapping[str, Any],
    needs_you_by_change: Mapping[str, list[dict[str, Any]]],
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, int]:
    """Count other unpassed changes (branches AND merges) that keep a ticket open."""
    inspected = _inspect_other_changes(
        service,
        project_id,
        current_change_key,
        target_refs,
        enabled_at=enabled_at,
        attribution=attribution,
        verdicts_by_change=verdicts_by_change,
        notes=notes,
        needs_you_by_change=needs_you_by_change,
        live_agents=live_agents,
    )
    return {ref: int(info["unpassed"]) for ref, info in inspected.items()}


def _stale_branches_clause(stale_branches: list[str]) -> str:
    if not stale_branches:
        return ""
    noun = "stale branch" if len(stale_branches) == 1 else "stale branches"
    return f" ({noun} older than 7 days, not holding it: {', '.join(stale_branches)})"


def _stays_open_line(
    ref: str,
    count: int,
    *,
    passed_count: int = 1,
    still_to_do: str | None = None,
    stale_branches: list[str] | None = None,
) -> str:
    stale = list(stale_branches or ())
    if count > 0:
        total = passed_count + count
        base = f"{ref} stays open ({passed_count} of {total} changes passed)"
        if still_to_do:
            base += f' and note "{still_to_do}"'
        return base + _stale_branches_clause(stale)
    if still_to_do:
        return f'{ref} stays open because of note "{still_to_do}"' + _stale_branches_clause(stale)
    return f"{ref} stays open" + _stale_branches_clause(stale)


def _pass_button_label(core_ref: str | None, *, closes_core: bool, closed_children: int) -> str:
    if closes_core and core_ref:
        if closed_children <= 0:
            return f"Pass and close {core_ref}"
        noun = "child ticket" if closed_children == 1 else "child tickets"
        return f"Pass and close {core_ref} and {closed_children} {noun}"
    if closed_children > 0:
        noun = "child ticket" if closed_children == 1 else "child tickets"
        return f"Pass and close {closed_children} {noun}"
    return "Pass it"


def _merge_closed_entries(
    existing: list[dict[str, Any]],
    added: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in (*existing, *added):
        item_id = str(entry.get("itemId") or "")
        if item_id and item_id in seen:
            continue
        if item_id:
            seen.add(item_id)
        out.append(dict(entry))
    return out


def plan_pass_ticket_closing(
    service: Any,
    project_id: str,
    change_key: str,
    *,
    raw_detail: Mapping[str, Any],
    repo_real: str | None,
    enabled_at: int,
    attribution: AttributionIndex,
    verdicts_by_change: Mapping[str, list[Any]],
    notes: Mapping[str, Any],
    needs_you_by_change: Mapping[str, list[dict[str, Any]]],
    for_actor_id: str | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
    auto_close: bool = False,
    confirmed_merge: bool = False,
) -> dict[str, Any]:
    """Compute which tickets a pass would close, and the exact button label and plain-word notes."""
    from lens.domains.projects.action_column_rules import read_scope_columns
    from lens.domains.projects.action_items import _read_connection

    if _change_has_other_stop(
        change_key,
        raw_detail,
        attribution=attribution,
        verdicts_by_change=verdicts_by_change,
        notes=notes,
        excluding_actor_id=for_actor_id,
        live_agents=live_agents,
    ):
        return {
            "coreStatus": "clear",
            "coreTicket": None,
            "ambiguousRefs": [],
            "willClose": [],
            "keptOpen": [],
            "buttonLabel": "Pass it",
            "note": "This change is still stopped, so no ticket closes.",
        }

    with _read_connection() as conn:
        status_kind, refs = resolve_core_ticket_refs(
            service,
            project_id,
            change_key,
            raw_detail=raw_detail,
            repo_real=repo_real,
            conn=conn,
            strict_worktree=auto_close,
        )
        if status_kind == "ambiguous":
            joined = ", ".join(refs)
            return {
                "coreStatus": "ambiguous",
                "coreTicket": None,
                "ambiguousRefs": refs,
                "willClose": [],
                "keptOpen": [],
                "buttonLabel": "Pass it",
                "note": f"Not clear which ticket this is for ({joined}), so none closes.",
            }
        if status_kind == "none":
            return {
                "coreStatus": "none",
                "coreTicket": None,
                "ambiguousRefs": [],
                "willClose": [],
                "keptOpen": [],
                "buttonLabel": "Pass it",
                "note": "No ticket belongs to this branch, so none closes.",
            }

        core_ref = refs[0]
        core = _lookup_ticket_by_ref(conn, project_id, core_ref)
        if core is None or core.archived:
            return {
                "coreStatus": "none",
                "coreTicket": None,
                "ambiguousRefs": [],
                "willClose": [],
                "keptOpen": [],
                "buttonLabel": "Pass it",
                "note": f"{core_ref} is not on this board, so none closes.",
            }

        scope_cols = read_scope_columns(conn, core.project_id)
        done_col = _done_column_id(scope_cols)
        children = _lookup_children(conn, core.project_id, core.item_id)
        open_children_rows = [
            child
            for child in children
            if not child.archived and scope_cols.kind_of(scope_cols.serve(child.status)) not in ("done", "dropped")
        ]
        still_to_do_by_id: dict[str, str | None] = {
            core.item_id: _still_to_do_note_for_ticket(conn, core.item_id)
        }
        for child in open_children_rows:
            still_to_do_by_id[child.item_id] = _still_to_do_note_for_ticket(conn, child.item_id)

    core_wire = {
        "itemId": core.item_id,
        "ref": core.ref,
        "title": core.title,
        "status": scope_cols.serve(core.status),
        "updatedAt": core.updated_at,
    }
    if not done_col:
        return {
            "coreStatus": "clear",
            "coreTicket": core_wire,
            "ambiguousRefs": [],
            "willClose": [],
            "keptOpen": [],
            "buttonLabel": "Pass it",
            "note": "This board has no Done column, so no ticket closes.",
        }

    open_children = open_children_rows
    core_served_status = scope_cols.serve(core.status)
    core_kind = scope_cols.kind_of(core_served_status)
    if auto_close and core_kind not in ("active", "review", "done", "dropped"):
        return {
            "coreStatus": "clear",
            "coreTicket": core_wire,
            "ambiguousRefs": [],
            "willClose": [],
            "keptOpen": [],
            "buttonLabel": "Pass it",
            "note": f"{core.ref} is not in progress or review, so it does not close automatically.",
        }
    core_open = core_kind not in ("done", "dropped")

    check_refs = {core.ref, *(c.ref for c in open_children)}
    other_info = _inspect_other_changes(
        service,
        project_id,
        change_key,
        check_refs,
        enabled_at=enabled_at,
        attribution=attribution,
        verdicts_by_change=verdicts_by_change,
        notes=notes,
        needs_you_by_change=needs_you_by_change,
        live_agents=live_agents,
        strict_open_branches=auto_close,
    )

    will_close: list[dict[str, Any]] = []
    kept_open: list[dict[str, Any]] = []

    core_info = other_info.get(core.ref) or {"unpassed": 0, "passed": 0, "staleBranches": []}
    core_other = int(core_info["unpassed"])
    core_passed = 1 + int(core_info["passed"])
    core_stale = list(core_info["staleBranches"])
    core_still_to_do = still_to_do_by_id.get(core.item_id)
    if core_other > 0 or core_still_to_do:
        kept_open.append(
            {
                "ref": core.ref,
                "otherCount": core_other,
                "passedCount": core_passed,
                "totalCount": core_passed + core_other,
                "stillToDo": core_still_to_do,
                "staleBranches": core_stale,
                "message": _stays_open_line(
                    core.ref,
                    core_other,
                    passed_count=core_passed,
                    still_to_do=core_still_to_do,
                    stale_branches=core_stale,
                ),
            }
        )
        return {
            "coreStatus": "clear",
            "coreTicket": core_wire,
            "ambiguousRefs": [],
            "willClose": [],
            "keptOpen": kept_open,
            "buttonLabel": "Pass it",
            "note": kept_open[0]["message"],
        }

    if core_open:
        will_close.append(
            {
                "itemId": core.item_id,
                "ref": core.ref,
                "projectId": core.project_id,
                "previousStatus": scope_cols.serve(core.status),
                "updatedAt": core.updated_at,
                "isChild": False,
            }
        )
    for child in open_children:
        child_served_status = scope_cols.serve(child.status)
        if auto_close and scope_cols.kind_of(child_served_status) not in ("active", "review"):
            continue
        child_info = other_info.get(child.ref) or {"unpassed": 0, "passed": 0, "staleBranches": []}
        child_other = int(child_info["unpassed"])
        child_passed = 1 + int(child_info["passed"])
        child_stale = list(child_info["staleBranches"])
        child_still_to_do = still_to_do_by_id.get(child.item_id)
        if child_other > 0 or child_still_to_do:
            kept_open.append(
                {
                    "ref": child.ref,
                    "otherCount": child_other,
                    "passedCount": child_passed,
                    "totalCount": child_passed + child_other,
                    "stillToDo": child_still_to_do,
                    "staleBranches": child_stale,
                    "message": _stays_open_line(
                        child.ref,
                        child_other,
                        passed_count=child_passed,
                        still_to_do=child_still_to_do,
                        stale_branches=child_stale,
                    ),
                }
            )
        else:
            will_close.append(
                {
                    "itemId": child.item_id,
                    "ref": child.ref,
                    "projectId": child.project_id,
                    "previousStatus": child_served_status,
                    "updatedAt": child.updated_at,
                    "isChild": True,
                }
            )

    # The preview and the board write must agree. A verdict alone is not merge
    # evidence, including when the branch detail could not be read.
    if will_close and not (auto_close or confirmed_merge or raw_detail.get("merged")):
        return {
            "coreStatus": "clear",
            "coreTicket": core_wire,
            "ambiguousRefs": [],
            "willClose": [],
            "keptOpen": kept_open,
            "buttonLabel": "Pass it",
            "note": (
                kept_open[0]["message"] if kept_open
                else f"{core.ref} stays open until merge{_stale_branches_clause(core_stale)}."
            ),
        }

    closes_core = any(not entry["isChild"] for entry in will_close)
    closed_children = sum(1 for entry in will_close if entry["isChild"])
    stale_note = (
        kept_open[0]["message"]
        if kept_open
        else (
            f"{core.ref} closed{_stale_branches_clause(core_stale)}"
            if core_stale
            else None
        )
    )
    return {
        "coreStatus": "clear",
        "coreTicket": core_wire,
        "ambiguousRefs": [],
        "willClose": will_close,
        "keptOpen": kept_open,
        "buttonLabel": _pass_button_label(core.ref, closes_core=closes_core, closed_children=closed_children),
        "note": stale_note,
    }


def _read_raw_for_change_key(service: Any, project_id: str, change_key: str) -> tuple[dict[str, Any], str | None]:
    repo_id, kind, target = _parse_change_key(change_key)
    try:
        repo = service._find_repo(project_id, repo_id)
        config = service.store.ensure_config(project_id)
        line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
        label = repo.label or os.path.basename(repo.real)
        raw = service.reader.read_change_detail(
            repo.id,
            label,
            repo.real,
            oid=target if kind in ("merge", "commit") else None,
            branch=target if kind == "branch" else None,
            line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
            line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
        )
        return raw, repo.real
    except ValueError:
        return (
            {
                "kind": kind,
                "changeKey": change_key,
                "oid": target if kind in ("merge", "commit") else None,
                "branch": target if kind == "branch" else None,
                "subject": "",
            },
            None,
        )


def _board_author(actor_id: str, actor_name: str) -> str:
    if actor_id == "operator":
        return "user"
    clean_name = (actor_name or "").strip()
    if clean_name and clean_name != "An agent":
        return clean_name
    return actor_id.strip() or "user"


def _previous_closed_list(previous_verdict: Any) -> list[dict[str, Any]]:
    if previous_verdict is None or getattr(previous_verdict, "verdict", None) != "pass":
        return []
    prev_effects = getattr(previous_verdict, "ticket_effects", None)
    if not isinstance(prev_effects, dict):
        return []
    return [dict(item) for item in (prev_effects.get("closed") or ()) if isinstance(item, dict)]


async def _reopen_closed_entries(
    app_handle: Any,
    *,
    project_id: str,
    entries: list[dict[str, Any]],
    author: str,
    source: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Reopen tickets closed by an earlier pass, skipping anything changed meanwhile."""
    from lens.domains.projects.action_column_rules import read_scope_columns
    from lens.domains.projects.action_items import _read_connection, action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    from lens.stores.blocking import run_blocking

    reopened: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    refused: list[dict[str, Any]] = []

    for entry in entries:
        item_id = str(entry.get("itemId") or "")
        ref = str(entry.get("ref") or "")
        prev_status = str(entry.get("previousStatus") or "")
        closed_status = str(entry.get("closedStatus") or "")
        closed_updated_at = entry.get("closedUpdatedAt")
        if not item_id or not prev_status:
            continue

        def _check_current(iid: str = item_id) -> tuple[_TicketRow | None, str]:
            with _read_connection() as conn:
                row = _lookup_ticket_by_id(conn, iid)
                if row is None:
                    return None, ""
                scope_cols = read_scope_columns(conn, row.project_id)
                return row, scope_cols.serve(row.status)

        try:
            current_row, current_served_status = await run_blocking(_check_current)
        except Exception as exc:
            logger.warning("Could not read %s before reopening: %s", ref, exc)
            refused.append({"ref": ref, "message": f"{ref} was not reopened. The board could not be read."})
            continue
        if current_row is None or current_row.archived:
            skipped.append({"ref": ref, "reason": f"{ref} is no longer on the board and was left as it is."})
            continue
        if (
            current_served_status != closed_status
            or (isinstance(closed_updated_at, int) and current_row.updated_at != closed_updated_at)
        ):
            skipped.append({"ref": ref, "reason": f"{ref} changed since it was passed and was left as it is."})
            continue
        try:
            served = await action_item_update_impl(
                ActionItemUpdateArgs(
                    id=item_id,
                    patch={"status": prev_status},
                    expected_project_id=current_row.project_id,
                    expected_updated_at=current_row.updated_at,
                    update_author=author,
                    update_source=source,
                ),
                app_handle,
            )
            reopened.append(
                {
                    "itemId": item_id,
                    "ref": ref,
                    "previousStatus": closed_status,
                    "newStatus": served.status,
                }
            )
        except Exception as exc:
            logger.warning("Action Board refused reopening %s: %s", ref, exc)
            refused.append({"ref": ref, "message": f"{ref} was not reopened. The board refused it."})
    return reopened, skipped, refused


async def _save_effects_safely(
    service: Any,
    project_id: str,
    change_key: str,
    actor_id: str,
    effects: dict[str, Any],
) -> None:
    from lens.stores.blocking import run_blocking

    try:
        await run_blocking(service.store.set_verdict_ticket_effects, project_id, change_key, actor_id, effects)
    except Exception as exc:
        logger.warning("Could not store ticket effects for %s (%s): %s", change_key, actor_id, exc)


def _extract_comment_reason(
    thread_page: Mapping[str, Any] | None,
    *,
    actor_id: str,
    actor_name: str = "",
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> str:
    """Return the stopping reviewer's own comment body from the cited thread (never another author's reply)."""
    from lens.domains.projects._agent_identity import same_agent_identity

    if not isinstance(thread_page, Mapping):
        return ""
    entries = thread_page.get("entries")
    if not isinstance(entries, list):
        return ""
    clean_actor_id = (actor_id or "").strip()
    for entry in reversed(entries):
        if not isinstance(entry, Mapping):
            continue
        body = str(entry.get("body") or "").strip()
        if not body:
            continue
        author = entry.get("author") if isinstance(entry.get("author"), Mapping) else {}
        author_type = str(author.get("type") or "").strip().lower()
        author_id = str(author.get("id") or "").strip()
        author_name = str(author.get("label") or author.get("name") or "").strip()
        if clean_actor_id == "operator":
            if author_type == "user" and str(entry.get("source") or "").strip() == "local_user":
                return body
            continue
        if same_agent_identity(
            clean_actor_id,
            author_id,
            left_name=actor_name,
            right_name=author_name,
            live_agents=live_agents,
        ):
            return body
    return ""


def _resolve_change_builder_id(
    attr: Mapping[str, Any],
    note_rec: Any,
) -> str | None:
    manual_builder = str(getattr(note_rec, "builder_id", "") or "").strip() if note_rec is not None else ""
    if manual_builder:
        return manual_builder
    for agent in attr.get("agents") or ():
        aid = str(agent.get("id") or "").strip()
        if aid:
            return aid
    note_by = str(getattr(note_rec, "builder_note_by", "") or "").strip() if note_rec is not None else ""
    return note_by or None


def sync_verdict_to_ticket_round(
    service: Any,
    *,
    project_id: str,
    change_key: str,
    verdict: str,
    actor_id: str,
    actor_name: str,
    previous_verdict: Any = None,
    reason: str | None = None,
    thread_page: Mapping[str, Any] | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any] | None:
    """Mirror a change verdict onto the core ticket's open review round (or open one first)."""
    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import _write_transaction

    normalized = "withdrawn" if verdict == "withdraw" else verdict
    try:
        raw, repo_real = _read_raw_for_change_key(service, project_id, change_key)
        note_rec = service.store.get_note(project_id, change_key)
        attribution = load_project_attribution(project_id, live_agents=live_agents)
        extra = note_rec.extra_tickets if note_rec else ()
        attr = attribution.resolve(
            oid=raw.get("oid"),
            tip_oid=raw.get("branchTipOid"),
            commit_oids=raw.get("commitOids") or (),
            own_oids=raw.get("ownCommitOids"),
            branch=raw.get("branch"),
            subject=raw.get("subject"),
            extra_refs=extra,
        )
        change_builder_id = _resolve_change_builder_id(attr, note_rec)
        head_oid = str(raw.get("headOid") or raw.get("oid") or "").strip() or None
        try:
            change_link = format_change_link(project_id, change_key)
        except ValueError:
            change_link = None

        clean_reason = (reason or "").strip()
        comment_reason = (
            _extract_comment_reason(
                thread_page, actor_id=actor_id, actor_name=actor_name, live_agents=live_agents
            )
            if normalized == "stop"
            else ""
        )
        if clean_reason and comment_reason and comment_reason not in clean_reason:
            verdict_body = f"{clean_reason}\n{comment_reason}"
        else:
            verdict_body = clean_reason or comment_reason

        prev_effects = (
            getattr(previous_verdict, "ticket_effects", None)
            if previous_verdict is not None
            else None
        )
        originating_round = (
            str(prev_effects.get("ticketRoundRef") or "").strip() or None
            if isinstance(prev_effects, dict)
            else None
        )

        with _write_transaction() as conn:
            board_store.ensure_board_schema(conn)
            status_kind, refs = resolve_core_ticket_refs(
                service,
                project_id,
                change_key,
                raw_detail=raw,
                repo_real=repo_real,
                conn=conn,
            )
            if status_kind != "clear":
                return None
            core = _lookup_ticket_by_ref(conn, project_id, refs[0])
            if core is None or core.archived:
                return None
            row = board_store._ensure_board_item_from_canonical_conn(conn, core.item_id)
            if row is None:
                return None
            board_item = board_store._row_to_item(conn, row)

            if normalized == "withdrawn":
                return board_store.withdraw_review_verdict_conn(
                    conn,
                    item_id=core.item_id,
                    round_ref=originating_round,
                    actor=actor_id,
                    change_key=change_key,
                )

            active = board_store.project_active_review_conn(conn, core.item_id)
            if active is None or active.get("state") != "active":
                started = board_store.start_review_round_conn(
                    conn,
                    item_id=core.item_id,
                    reviewer_id=actor_id,
                    pin=head_oid,
                    actor=actor_id,
                    status=board_item["status"],
                    extra_metadata={
                        "autoOpenedForVerdict": True,
                        "autoOpenedForChangeKey": change_key,
                    },
                )
                round_ref = str(started["roundRef"])
            else:
                round_ref = str(active["roundRef"])

            return board_store.record_review_verdict_conn(
                conn,
                item_id=core.item_id,
                round_ref=round_ref,
                verdict="PASS" if normalized == "pass" else "HOLD",
                body=verdict_body,
                actor=actor_id,
                actor_name=actor_name,
                change_link=change_link,
                change_builder_id=change_builder_id,
                change_key=change_key,
            )
    except Exception as exc:
        logger.warning("Could not mirror verdict onto ticket review round for %s: %s", change_key, exc)
        return None


async def apply_verdict_ticket_effects(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    change_key: str,
    verdict: str,
    actor_id: str,
    actor_name: str,
    previous_verdict: Any = None,
    reason: str | None = None,
    thread_page: Mapping[str, Any] | None = None,
    source: str = "ui",
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """Apply Action Board status updates and review-round verdict mirror for pass, stop, or withdraw."""
    from lens.stores.blocking import run_blocking

    effects = await _apply_verdict_ticket_status_updates(
        service,
        app_handle,
        project_id=project_id,
        change_key=change_key,
        verdict=verdict,
        actor_id=actor_id,
        actor_name=actor_name,
        previous_verdict=previous_verdict,
        reason=reason,
        source=source,
        live_agents=live_agents,
    )
    round_sync = await run_blocking(
        lambda: sync_verdict_to_ticket_round(
            service,
            project_id=project_id,
            change_key=change_key,
            verdict=verdict,
            actor_id=actor_id,
            actor_name=actor_name,
            previous_verdict=previous_verdict,
            reason=reason,
            thread_page=thread_page,
            live_agents=live_agents,
        )
    )
    if (
        isinstance(round_sync, dict)
        and verdict in ("pass", "stop")
        and round_sync.get("roundRef")
    ):
        effects = {**effects, "ticketRoundRef": str(round_sync["roundRef"])}
        await _save_effects_safely(service, project_id, change_key, actor_id, effects)
    return effects


async def _apply_verdict_ticket_status_updates(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    change_key: str,
    verdict: str,
    actor_id: str,
    actor_name: str,
    previous_verdict: Any = None,
    reason: str | None = None,
    source: str = "ui",
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    from lens.domains.projects.action_column_rules import read_scope_columns
    from lens.domains.projects.action_items import _read_connection, action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    from lens.stores.blocking import run_blocking

    normalized = "withdrawn" if verdict == "withdraw" else verdict
    author = _board_author(actor_id, actor_name)
    prev_closed = _previous_closed_list(previous_verdict)

    if normalized == "pass":
        try:
            def _build_plan() -> tuple[dict[str, Any], str | None, bool, bool]:
                config = service.store.ensure_config(project_id)
                enabled_at = int(config.enabled_at or 0)
                raw, repo_real = _read_raw_for_change_key(service, project_id, change_key)
                notes = service.store.list_notes(project_id)
                verdicts_by_change = service.store.list_verdicts(project_id)
                attribution = load_project_attribution(project_id, live_agents=live_agents)
                needs_you_by_change = service._open_needs_you_by_change(project_id, live_agents=live_agents)
                current_tip = (
                    (str(raw.get("branchTipOid") or raw.get("oid") or "").strip().lower() or None)
                    if raw.get("kind") == "branch"
                    else None
                )
                passed_now = _change_stands_passed(
                    change_key,
                    raw,
                    attribution=attribution,
                    verdicts_by_change=verdicts_by_change,
                    notes=notes,
                    live_agents=live_agents,
                    expected_tip_oid=current_tip,
                )
                tip_stale = False
                if not passed_now and current_tip:
                    tip_stale = _change_stands_passed(
                        change_key,
                        raw,
                        attribution=attribution,
                        verdicts_by_change=verdicts_by_change,
                        notes=notes,
                        live_agents=live_agents,
                        expected_tip_oid=None,
                    )
                plan = plan_pass_ticket_closing(
                    service,
                    project_id,
                    change_key,
                    raw_detail=raw,
                    repo_real=repo_real,
                    enabled_at=enabled_at,
                    attribution=attribution,
                    verdicts_by_change=verdicts_by_change,
                    notes=notes,
                    needs_you_by_change=needs_you_by_change,
                    for_actor_id=actor_id,
                    live_agents=live_agents,
                )
                with _read_connection() as conn:
                    ticket_scope = (
                        plan["willClose"][0]["projectId"]
                        if plan["willClose"]
                        else project_id
                    )
                    done_col = _done_column_id(read_scope_columns(conn, ticket_scope))
                return plan, done_col, passed_now, tip_stale

            plan, done_col, passed_now, tip_stale = await run_blocking(_build_plan)
        except Exception as exc:
            logger.warning("Could not plan ticket closing on pass for %s: %s", change_key, exc)
            effects = {
                "action": "pass",
                "closed": list(prev_closed),
                "keptOpen": [],
                "refused": [],
                "note": "No ticket was closed. The board could not be read.",
            }
            await _save_effects_safely(service, project_id, change_key, actor_id, effects)
            return effects

        newly_closed: list[dict[str, Any]] = []
        refused: list[dict[str, Any]] = []
        if passed_now and done_col:
            for entry in plan["willClose"]:
                try:
                    served = await action_item_update_impl(
                        ActionItemUpdateArgs(
                            id=entry["itemId"],
                            patch={"status": done_col},
                            expected_project_id=entry.get("projectId", project_id),
                            expected_updated_at=entry["updatedAt"],
                            update_author=author,
                            update_source=source,
                        ),
                        app_handle,
                    )
                    newly_closed.append(
                        {
                            "itemId": entry["itemId"],
                            "ref": entry["ref"],
                            "isChild": bool(entry["isChild"]),
                            "previousStatus": entry["previousStatus"],
                            "closedStatus": served.status,
                            "closedUpdatedAt": int(served.updatedAt),
                        }
                    )
                except Exception as exc:
                    logger.warning("Action Board refused closing %s on pass: %s", entry["ref"], exc)
                    refused.append(
                        {
                            "ref": entry["ref"],
                            "message": f"{entry['ref']} was not closed. The board refused it.",
                        }
                    )

        if passed_now and plan["keptOpen"]:
            held_moved, held_refused = await _move_kept_open_tickets_to_in_progress(
                app_handle,
                project_id=project_id,
                plan=plan,
                author=author,
                source=source,
            )
            refused.extend(held_refused)
        all_closed = _merge_closed_entries(prev_closed, newly_closed)
        note = plan["note"]
        if not passed_now:
            note = (
                "New commits were pushed after your pass, so no ticket closes."
                if tip_stale
                else (note or "This change is still stopped, so no ticket closes.")
            )
        effects = {
            "action": "pass",
            "coreStatus": plan["coreStatus"],
            "coreRef": plan["coreTicket"]["ref"] if plan["coreTicket"] else None,
            "closed": all_closed,
            "keptOpen": list(plan["keptOpen"]),
            "refused": refused,
            "note": note,
        }
        await _save_effects_safely(service, project_id, change_key, actor_id, effects)
        return effects

    if normalized == "stop":
        # If this reviewer previously passed and closed tickets, give those back first.
        reopened_from_pass: list[dict[str, Any]] = []
        skipped_from_pass: list[dict[str, Any]] = []
        refused: list[dict[str, Any]] = []
        if prev_closed:
            reopened_from_pass, skipped_from_pass, refused = await _reopen_closed_entries(
                app_handle,
                project_id=project_id,
                entries=prev_closed,
                author=author,
                source=source,
            )

        try:
            def _find_stop_target() -> tuple[str, _TicketRow | None, str | None, str | None]:
                raw, repo_real = _read_raw_for_change_key(service, project_id, change_key)
                with _read_connection() as conn:
                    status_kind, refs = resolve_core_ticket_refs(
                        service,
                        project_id,
                        change_key,
                        raw_detail=raw,
                        repo_real=repo_real,
                        conn=conn,
                    )
                    if status_kind != "clear":
                        return status_kind, None, None, None
                    core = _lookup_ticket_by_ref(conn, project_id, refs[0])
                    if core is None or core.archived:
                        return "none", None, None, None
                    scope_cols = read_scope_columns(conn, core.project_id)
                    active_col = _active_column_id(scope_cols)
                    served_status = scope_cols.serve(core.status)
                    if scope_cols.kind_of(served_status) not in ("review", "done"):
                        return "clear", core, served_status, None
                    return "clear", core, served_status, active_col

            status_kind, core, current_status, active_col = await run_blocking(_find_stop_target)
        except Exception as exc:
            logger.warning("Could not read board on stop for %s: %s", change_key, exc)
            effects = {
                "action": "stop",
                "reopened": reopened_from_pass,
                "skipped": skipped_from_pass,
                "refused": refused,
                "note": "No ticket was moved. The board could not be read.",
            }
            await _save_effects_safely(service, project_id, change_key, actor_id, effects)
            return effects

        moved: list[dict[str, Any]] = []
        if core is not None and active_col and current_status != active_col:
            try:
                served = await action_item_update_impl(
                    ActionItemUpdateArgs(
                        id=core.item_id,
                        patch={"status": active_col},
                        expected_project_id=core.project_id,
                        expected_updated_at=core.updated_at,
                        update_author=author,
                        update_source=source,
                    ),
                    app_handle,
                )
                moved.append(
                    {
                        "itemId": core.item_id,
                        "ref": core.ref,
                        "previousStatus": current_status,
                        "newStatus": served.status,
                    }
                )
            except Exception as exc:
                logger.warning("Action Board refused moving %s to In progress on stop: %s", core.ref, exc)
                refused.append(
                    {
                        "ref": core.ref,
                        "message": f"{core.ref} was not moved. The board refused it.",
                    }
                )

        effects = {
            "action": "stop",
            "coreStatus": status_kind,
            "coreRef": core.ref if core else None,
            "reopened": moved,
            "restoredFromPass": reopened_from_pass,
            "skipped": skipped_from_pass,
            "refused": refused,
        }
        await _save_effects_safely(service, project_id, change_key, actor_id, effects)
        return effects

    # Withdraw: if another standing pass still holds (and no standing stop), keep tickets closed
    # and transfer ownership of what was closed onto that remaining pass.
    if prev_closed:
        try:
            def _find_remaining_pass() -> Any:
                raw, _repo_real = _read_raw_for_change_key(service, project_id, change_key)
                notes = service.store.list_notes(project_id)
                verdicts_by_change = service.store.list_verdicts(project_id, change_key)
                attribution = load_project_attribution(project_id, live_agents=live_agents)
                if _change_has_other_stop(
                    change_key,
                    raw,
                    attribution=attribution,
                    verdicts_by_change=verdicts_by_change,
                    notes=notes,
                    live_agents=live_agents,
                ):
                    return None
                rev_id, rev_name, builder_ids, builder_names = _participants_for_raw(
                    raw, attribution=attribution, note_rec=notes.get(change_key), live_agents=live_agents
                )
                for v in verdicts_by_change.get(change_key, ()):
                    if getattr(v, "verdict", None) != "pass" or getattr(v, "actor_id", None) == actor_id:
                        continue
                    if verdict_counts_for_review(
                        v,
                        reviewer_id=rev_id,
                        reviewer_name=rev_name,
                        builder_ids=builder_ids,
                        builder_names=builder_names,
                        live_agents=live_agents,
                    ):
                        return v
                return None

            remaining_pass = await run_blocking(_find_remaining_pass)
            if remaining_pass is not None:
                existing_effects = dict(getattr(remaining_pass, "ticket_effects", None) or {})
                existing_closed = [
                    dict(item)
                    for item in (existing_effects.get("closed") or ())
                    if isinstance(item, dict)
                ]
                existing_effects["action"] = "pass"
                existing_effects["closed"] = _merge_closed_entries(existing_closed, prev_closed)
                await _save_effects_safely(
                    service, project_id, change_key, remaining_pass.actor_id, existing_effects
                )
                effects = {
                    "action": "withdraw",
                    "reopened": [],
                    "skipped": [],
                    "refused": [],
                }
                await _save_effects_safely(service, project_id, change_key, actor_id, effects)
                return effects
        except Exception as exc:
            logger.warning("Could not check other verdicts on withdraw for %s: %s", change_key, exc)
            effects = {
                "action": "withdraw",
                "reopened": [],
                "skipped": [],
                "refused": [],
                "note": "No ticket was reopened. The board could not be read.",
            }
            await _save_effects_safely(service, project_id, change_key, actor_id, effects)
            return effects

    reopened, skipped, refused = await _reopen_closed_entries(
        app_handle,
        project_id=project_id,
        entries=prev_closed,
        author=author,
        source=source,
    )
    effects = {
        "action": "withdraw",
        "reopened": reopened,
        "skipped": skipped,
        "refused": refused,
    }
    await _save_effects_safely(service, project_id, change_key, actor_id, effects)
    return effects


def _resolve_assign_target(
    agent_id: str | None,
    *,
    role: str,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> tuple[str | None, str | None]:
    """Look up the target agent strictly from live agents (or person for reviewer); never trust caller names."""
    from lens.domains.board import store as board_store
    from lens.domains.projects._agent_identity import resolve_unique_live_agent

    if agent_id is None:
        return None, None
    raw = str(agent_id).strip()
    if not raw:
        return None, None
    if role == "reviewer" and board_store.is_person(raw):
        return "operator", "You"
    return resolve_unique_live_agent(raw, live_agents)


def _is_project_pm_conn(
    conn: Any,
    project_id: str,
    *,
    caller_id: str,
    caller_name: str = "",
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> bool:
    """Return True when ``caller_id`` holds the project PM role."""
    from lens.domains.projects import role_policies
    from lens.domains.projects._agent_identity import same_agent_identity

    policy = role_policies.read_policy_conn(conn, project_id)
    if not isinstance(policy, dict):
        return False
    if same_agent_identity(
        caller_id,
        policy.get("pm"),
        left_name=caller_name,
        live_agents=live_agents,
        conn=conn,
        project_id=project_id,
    ):
        return True
    members = policy.get("members") if isinstance(policy.get("members"), dict) else {}
    for mid, mcfg in members.items():
        roles = mcfg.get("roles") if isinstance(mcfg, dict) else []
        if "pm" in [str(r).strip().lower() for r in roles] and same_agent_identity(
            caller_id,
            mid,
            left_name=caller_name,
            live_agents=live_agents,
            conn=conn,
            project_id=project_id,
        ):
            return True
    return False


async def approve_architecture_plan(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    change_key: str,
    decision: str,
    note: str | None = None,
    expected_plan_revision: int | None = None,
    caller_id: str,
    caller_name: str = "",
    caller_is_person: bool = False,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """Approve, reject, or clear PM approval on an architecture-changing plan."""
    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import _read_connection
    from lens.stores.blocking import run_blocking
    from lens_activity.changes_store import note_to_wire

    _parse_change_key(change_key)

    def _apply() -> dict[str, Any]:
        if not caller_is_person and not board_store.is_person(caller_id):
            if not caller_id or caller_id == "local-cli":
                raise PermissionError(
                    "Only a person or the project PM can approve or reject an architecture plan."
                )
            with _read_connection() as conn:
                if not _is_project_pm_conn(
                    conn,
                    project_id,
                    caller_id=caller_id,
                    caller_name=caller_name,
                    live_agents=live_agents,
                ):
                    raise PermissionError(
                        "Only a person or the project PM can approve or reject an architecture plan."
                    )
        record = service.store.set_architecture_approval(
            project_id,
            change_key,
            decision=decision,
            by=caller_id,
            by_name=caller_name,
            note=note,
            expected_plan_revision=expected_plan_revision,
        )
        return {"note": note_to_wire(record)}

    return await run_blocking(_apply)


async def assign_change_role(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    change_key: str,
    role: str,
    agent_id: str | None,
    caller_id: str,
    caller_name: str = "",
    caller_is_person: bool = False,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """Assign or clear builder/reviewer on a change, then sync the core ticket and send one notice if needed."""
    import time
    import uuid
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import store as board_store
    from lens.domains.projects import board_lane, role_policies
    from lens.domains.projects._agent_identity import same_agent_identity
    from lens.domains.projects.action_items import _read_connection, _write_transaction
    from lens.stores.blocking import run_blocking
    from lens_activity.changes_store import note_to_wire

    clean_role = (role or "").strip().lower()
    if clean_role not in ("builder", "reviewer"):
        raise ValueError("role must be builder or reviewer")
    _parse_change_key(change_key)

    def _check_and_apply() -> dict[str, Any]:
        raw, repo_real = _read_raw_for_change_key(service, project_id, change_key)
        note_before = service.store.get_note(project_id, change_key)
        attribution = load_project_attribution(project_id, live_agents=live_agents)
        extra = note_before.extra_tickets if note_before else ()
        attr = attribution.resolve(
            oid=raw.get("oid"),
            tip_oid=raw.get("branchTipOid"),
            commit_oids=raw.get("commitOids") or (),
            own_oids=raw.get("ownCommitOids"),
            branch=raw.get("branch"),
            subject=raw.get("subject"),
            extra_refs=extra,
        )
        prev_rev_id, prev_rev_name, prev_builder_ids, prev_builder_names = change_review_participants(
            attr, note_before, live_agents=live_agents
        )
        prev_builder_id = _resolve_change_builder_id(attr, note_before)

        # 1. Read core ticket and check authorization (read-only).
        core: _TicketRow | None = None
        core_ref: str | None = None
        core_title: str = ""
        with _read_connection() as conn:
            status_kind, refs = resolve_core_ticket_refs(
                service,
                project_id,
                change_key,
                raw_detail=raw,
                repo_real=repo_real,
                conn=conn,
            )
            core_owner = ""
            if status_kind == "clear":
                cand = _lookup_ticket_by_ref(conn, project_id, refs[0])
                if cand is not None and not cand.archived:
                    core = cand
                    core_ref = cand.ref
                    core_title = cand.title
                    has_board = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_items'"
                    ).fetchone()
                    if has_board is not None:
                        brow = conn.execute(
                            "SELECT owner FROM board_items WHERE id = ?",
                            (cand.item_id,),
                        ).fetchone()
                        if brow and brow[0]:
                            raw_owner = str(brow[0]).strip()
                            if raw_owner and raw_owner.casefold() != "unassigned":
                                core_owner = raw_owner
                    if not core_owner:
                        arow = conn.execute(
                            "SELECT assignee_json FROM action_items WHERE id = ?",
                            (cand.item_id,),
                        ).fetchone()
                        if arow and arow[0]:
                            try:
                                aobj = json.loads(arow[0])
                                if isinstance(aobj, dict):
                                    core_owner = str(aobj.get("id") or "").strip()
                            except ValueError:
                                pass

            if not caller_is_person and not board_store.is_person(caller_id):
                if not caller_id or caller_id == "local-cli":
                    raise PermissionError(
                        "Only a person, the project PM, or the ticket owner can assign builder or reviewer."
                    )
                is_pm = _is_project_pm_conn(
                    conn,
                    project_id,
                    caller_id=caller_id,
                    caller_name=caller_name,
                    live_agents=live_agents,
                )
                is_ticket_owner = bool(
                    core is not None
                    and same_agent_identity(
                        caller_id,
                        core_owner,
                        left_name=caller_name,
                        live_agents=live_agents,
                        conn=conn,
                        project_id=project_id,
                    )
                )
                if not (is_pm or is_ticket_owner):
                    raise PermissionError(
                        "Only a person, the project PM, or the ticket owner can assign builder or reviewer."
                    )

        # 2. Resolve target agent strictly from live agents (never trust caller names).
        resolved_id, resolved_name = _resolve_assign_target(
            agent_id, role=clean_role, live_agents=live_agents
        )

        # 3. Validate the final (builder, reviewer) pair against derived & stored roles (ID-only).
        final_rev_id = resolved_id if clean_role == "reviewer" else prev_rev_id
        final_rev_name = resolved_name if clean_role == "reviewer" else prev_rev_name
        if clean_role == "builder" and resolved_id is not None:
            final_builder_ids = [resolved_id]
            final_builder_names: list[str] = []
        else:
            final_builder_ids = list(prev_builder_ids)
            final_builder_names = list(prev_builder_names)

        if resolved_id is not None and (final_rev_id or final_rev_name):
            pair_collides = any(
                same_agent_identity(
                    final_rev_id,
                    bid,
                    left_name=final_rev_name,
                    live_agents=live_agents,
                )
                for bid in final_builder_ids
            ) or any(
                same_agent_identity(
                    final_rev_id,
                    "",
                    left_name=final_rev_name,
                    right_name=bname,
                    live_agents=live_agents,
                )
                for bname in final_builder_names
            )
            if pair_collides:
                if clean_role == "reviewer":
                    raise ValueError("The builder cannot be assigned as the reviewer of their own change.")
                raise ValueError(
                    "Cannot assign the current reviewer as the builder; change or clear the reviewer first."
                )

        # 4. Write the choice in ONE place first: the changes store (the truth).
        #    set_assignment also checks the final (builder_id, reviewer_id) pair inside its own
        #    SQLite transaction so concurrent calls cannot give one ID both roles.
        stored_note = service.store.set_assignment(
            project_id,
            change_key,
            role=clean_role,
            agent_id=resolved_id,
            agent_name=resolved_name,
            live_agents=live_agents,
        )

        # 5. Core ticket takes it over. If that fails, re-check the stored role first:
        #    if superseded by a newer assignment, suppress both warning and fallback notice;
        #    otherwise the choice stays on the change and we return a plain warning.
        staged_review_request = False
        stale_assignment = False
        ticket_sync_warning: str | None = None
        if core is not None:
            try:
                staged_in_tx = False
                with _write_transaction() as conn:
                    current_note = service.store.get_note(project_id, change_key)
                    current_role_id = (
                        (current_note.builder_id if clean_role == "builder" else current_note.reviewer_id)
                        if current_note is not None
                        else None
                    )
                    if current_role_id != resolved_id:
                        stale_assignment = True
                    else:
                        board_store.ensure_board_schema(conn)
                        row = board_store._ensure_board_item_from_canonical_conn(conn, core.item_id)
                        if row is not None:
                            board_item = board_store._row_to_item(conn, row)
                            now = max(time.time(), board_store.review_seconds(board_item["updatedAt"]) + 0.001)
                            if clean_role == "builder" and resolved_id is not None:
                                conn.execute(
                                    "UPDATE board_items SET owner = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
                                    (resolved_id, now, core.item_id),
                                )
                                board_store._sync_canonical_action_item_conn(
                                    conn,
                                    core.item_id,
                                    status=board_item["status"],
                                    agent_id=resolved_id,
                                    now=now,
                                )
                                board_lane.stage(
                                    conn,
                                    "item",
                                    core.item_id,
                                    {"kind": "item", "id": core.item_id, "updated": True},
                                )
                            elif clean_role == "reviewer":
                                active = board_store.project_active_review_conn(conn, core.item_id)
                                active_rev = str((active or {}).get("reviewerId") or "").strip()
                                if resolved_id is not None:
                                    if (
                                        active is None
                                        or active.get("state") != "active"
                                        or not same_agent_identity(
                                            active_rev, resolved_id, right_name=resolved_name, live_agents=live_agents
                                        )
                                        or active.get("verdict")
                                    ):
                                        head_oid = str(raw.get("headOid") or raw.get("oid") or "").strip() or None
                                        board_store.start_review_round_conn(
                                            conn,
                                            item_id=core.item_id,
                                            reviewer_id=resolved_id,
                                            pin=head_oid or (active or {}).get("pin"),
                                            actor=caller_id,
                                            status=board_item["status"],
                                        )
                                        staged_in_tx = not board_store.is_person(resolved_id)
                                else:
                                    if active is not None and active.get("state") == "active" and active_rev and not active.get("verdict"):
                                        board_store.start_review_round_conn(
                                            conn,
                                            item_id=core.item_id,
                                            reviewer_id=None,
                                            pin=(active or {}).get("pin"),
                                            actor=caller_id,
                                            status=board_item["status"],
                                        )
                # Count the staged review request ONLY after the ticket transaction actually committed.
                staged_review_request = staged_in_tx
            except Exception as exc:
                current_note = service.store.get_note(project_id, change_key)
                current_role_id = (
                    (current_note.builder_id if clean_role == "builder" else current_note.reviewer_id)
                    if current_note is not None
                    else None
                )
                if current_role_id != resolved_id:
                    stale_assignment = True
                    ticket_sync_warning = None
                else:
                    logger.warning(
                        "Core ticket %s could not take over %s assignment for %s: %s",
                        core_ref,
                        clean_role,
                        change_key,
                        exc,
                    )
                    detail_msg = " ".join(str(exc).split())[:160]
                    ticket_sync_warning = (
                        f"Assigned here. The ticket could not take it over: {detail_msg}"
                        if detail_msg
                        else "Assigned here. The ticket could not take it over."
                    )
        else:
            current_note = service.store.get_note(project_id, change_key)
            current_role_id = (
                (current_note.builder_id if clean_role == "builder" else current_note.reviewer_id)
                if current_note is not None
                else None
            )
            if current_role_id != resolved_id:
                stale_assignment = True

        # Check for an open Stop verdict on this change (for builder notice).
        verdicts = service.store.list_verdicts(project_id, change_key).get(change_key, ())
        _, _, new_builder_ids, new_builder_names = change_review_participants(
            attr, stored_note, live_agents=live_agents
        )
        new_rev_id, new_rev_name, _, _ = change_review_participants(
            attr, stored_note, live_agents=live_agents
        )
        open_stop_reason: str | None = None
        for v in sorted(verdicts, key=lambda item: item.updated_ms, reverse=True):
            if v.verdict != "stop":
                continue
            if verdict_counts_for_review(
                v,
                reviewer_id=new_rev_id,
                reviewer_name=new_rev_name,
                builder_ids=new_builder_ids,
                builder_names=new_builder_names,
                live_agents=live_agents,
            ):
                open_stop_reason = (v.reason or "").strip() or "Review held."
                break

        return {
            "note": stored_note,
            "raw": raw,
            "resolvedId": resolved_id,
            "resolvedName": resolved_name,
            "coreRef": core_ref,
            "coreTitle": core_title,
            "prevBuilderId": prev_builder_id,
            "prevReviewerId": prev_rev_id,
            "stagedReviewRequest": staged_review_request,
            "staleAssignment": stale_assignment,
            "ticketSyncWarning": ticket_sync_warning,
            "openStopReason": open_stop_reason,
        }

    outcome = await run_blocking(_check_and_apply)
    stored_note = outcome["note"]
    raw = outcome["raw"]
    resolved_id = outcome["resolvedId"]
    resolved_name = outcome["resolvedName"]
    core_ref = outcome["coreRef"]
    core_title = outcome["coreTitle"]
    staged_review_request = outcome["stagedReviewRequest"]
    stale_assignment = outcome["staleAssignment"]
    ticket_sync_warning = outcome["ticketSyncWarning"]
    open_stop_reason = outcome["openStopReason"]
    notified = bool(staged_review_request)

    try:
        change_link = format_change_link(project_id, change_key)
    except ValueError:
        change_link = ""

    # 6. Send one message to the newly chosen agent when applicable (skip if superseded):
    #    - Reviewer: review request (already staged by board hook when core ticket opened a round;
    #      otherwise deliver directly when no core ticket exists or ticket sync failed).
    #    - Builder: the open Stop if there is one; otherwise nothing.
    is_same_as_caller = bool(
        resolved_id
        and caller_id
        and same_agent_identity(
            resolved_id,
            caller_id,
            left_name=resolved_name,
            right_name=caller_name,
            live_agents=live_agents,
        )
    )
    if not stale_assignment and resolved_id and not board_store.is_person(resolved_id) and not is_same_as_caller:
        # Final guard before sending any direct notice: skip if superseded meanwhile.
        latest_note = await run_blocking(service.store.get_note, project_id, change_key)
        latest_role_id = (
            (latest_note.builder_id if clean_role == "builder" else latest_note.reviewer_id)
            if latest_note is not None
            else None
        )
        if latest_role_id != resolved_id:
            stale_assignment = True
    if not stale_assignment and resolved_id and not board_store.is_person(resolved_id) and not is_same_as_caller:
        if (
            clean_role == "reviewer"
            and not same_agent_identity(
                resolved_id, outcome["prevReviewerId"], left_name=resolved_name, live_agents=live_agents
            )
            and not staged_review_request
        ):
            where = (
                f"branch {raw['branch']}"
                if raw.get("branch")
                else f"commit {raw.get('shortOid') or str(raw.get('oid') or '')[:8]}"
            )
            note_title = stored_note.title if stored_note is not None else None
            label = f"{core_ref} ({core_title})" if core_ref else (note_title or raw.get("subject") or where)
            notice = (
                f"Ready for review: {label}\n"
                f"Change ({where}): {change_link} (changeKey: {change_key}, projectId: {project_id})\n"
                "Check the builder's change document against what was really built "
                "(1. Right way / existing code and rules? 2. As planned? 3. Does it hold? 4. Proof? 5. Side effects?). "
                "Edit the document with activity__change_explain if anything needs correction, then record pass or stop "
                "with activity__change_verdict (pass requires title, summary, before, now, importance, and tags; "
                "wrong way or unclear document is a hold with a comment or reason)."
            )
            try:
                await board_delivery.deliver_via_lens_nexus_async(
                    app_handle,
                    resolved_id,
                    notice,
                    priority="normal",
                    idempotency_key=f"change-assign-reviewer-{change_key}-{resolved_id}-{uuid.uuid4().hex[:8]}",
                )
                notified = True
            except Exception as exc:
                logger.warning("Could not deliver review request to %s for %s: %s", resolved_id, change_key, exc)
        elif (
            clean_role == "builder"
            and not same_agent_identity(
                resolved_id, outcome["prevBuilderId"], left_name=resolved_name, live_agents=live_agents
            )
            and open_stop_reason
        ):
            note_title = stored_note.title if stored_note is not None else None
            where = f"{core_ref} ({core_title})" if core_ref else (note_title or raw.get("subject") or change_key)
            notice = f"[URGENT] HOLD on {where}: {open_stop_reason}"
            if change_link:
                notice += f"\nChange: {change_link}"
            try:
                await board_delivery.deliver_via_lens_nexus_async(
                    app_handle,
                    resolved_id,
                    notice,
                    priority="urgent",
                    idempotency_key=f"change-assign-builder-stop-{change_key}-{resolved_id}-{uuid.uuid4().hex[:8]}",
                )
                notified = True
            except Exception as exc:
                logger.warning("Could not deliver open stop notice to %s for %s: %s", resolved_id, change_key, exc)

    return {
        "note": note_to_wire(stored_note),
        "role": clean_role,
        "agentId": resolved_id,
        "agentName": resolved_name,
        "builderChosen": bool(stored_note and stored_note.builder_id),
        "reviewerChosen": bool(stored_note and stored_note.reviewer_id),
        "coreTicketRef": core_ref,
        "notified": notified,
        "ticketSyncWarning": ticket_sync_warning,
    }


_IN_FLIGHT_MERGE_CLOSES: set[tuple[str, str]] = set()


async def _move_kept_open_tickets_to_in_progress(
    app_handle: Any,
    *,
    project_id: str,
    plan: Mapping[str, Any],
    author: str,
    source: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Move any kept-open ticket currently standing in Review back to In progress."""
    from lens.domains.projects.action_column_rules import read_scope_columns
    from lens.domains.projects.action_items import _read_connection, action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    from lens.stores.blocking import run_blocking

    moved: list[dict[str, Any]] = []
    refused: list[dict[str, Any]] = []
    for entry in plan.get("keptOpen") or ():
        ref = str(entry.get("ref") or "").strip()
        if not ref:
            continue

        def _load_target(ticket_ref: str = ref) -> tuple[_TicketRow | None, str | None, str | None]:
            with _read_connection() as conn:
                row = _lookup_ticket_by_ref(conn, project_id, ticket_ref)
                if row is None or row.archived:
                    return None, None, None
                scope_cols = read_scope_columns(conn, row.project_id)
                served = scope_cols.serve(row.status)
                if scope_cols.kind_of(served) != "review":
                    return row, served, None
                active_col = _active_column_id(scope_cols)
                if not active_col or served == active_col:
                    return row, served, None
                return row, served, active_col

        try:
            row, current_status, active_col = await run_blocking(_load_target)
            if row is None or not active_col:
                continue
            served = await action_item_update_impl(
                ActionItemUpdateArgs(
                    id=row.item_id,
                    patch={"status": active_col},
                    expected_project_id=row.project_id,
                    expected_updated_at=row.updated_at,
                    update_author=author,
                    update_source=source,
                ),
                app_handle,
            )
            moved.append(
                {
                    "itemId": row.item_id,
                    "ref": row.ref,
                    "previousStatus": current_status,
                    "newStatus": served.status,
                }
            )
        except Exception as exc:
            logger.warning("Action Board refused moving %s to In progress while held open: %s", ref, exc)
            refused.append({"ref": ref, "message": f"{ref} was not moved. The board refused it."})
    return moved, refused


async def _close_planned_tickets(
    app_handle: Any,
    *,
    plan: Mapping[str, Any],
    author: str,
    source: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Close every ticket in ``plan['willClose']`` via Action Board's update command."""
    from lens.domains.projects.action_column_rules import read_scope_columns
    from lens.domains.projects.action_items import _read_connection, action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs
    from lens.stores.blocking import run_blocking

    closed: list[dict[str, Any]] = []
    refused: list[dict[str, Any]] = []
    for target in plan.get("willClose") or ():
        item_id = str(target["itemId"])
        ref = str(target["ref"])
        target_project_id = str(target.get("projectId") or "")

        def _check_target(iid: str = item_id, pid: str = target_project_id) -> tuple[str | None, bool]:
            with _read_connection() as conn:
                scope_cols = read_scope_columns(conn, pid)
                done = _done_column_id(scope_cols)
                if source == "git_merge":
                    row = _lookup_ticket_by_id(conn, iid)
                    if row is None or row.archived:
                        return done, False
                    if scope_cols.kind_of(scope_cols.serve(row.status)) not in ("active", "review"):
                        return done, False
                return done, True

        try:
            done_col, eligible = await run_blocking(_check_target)
            if not eligible:
                continue
            if not done_col:
                refused.append({"ref": ref, "message": f"{ref} was not closed. The board has no Done column."})
                continue
            served = await action_item_update_impl(
                ActionItemUpdateArgs(
                    id=item_id,
                    patch={"status": done_col},
                    expected_project_id=target_project_id,
                    expected_updated_at=target.get("updatedAt"),
                    update_author=author,
                    update_source=source,
                ),
                app_handle,
            )
            closed.append(
                {
                    "itemId": item_id,
                    "ref": ref,
                    "isChild": bool(target.get("isChild")),
                    "previousStatus": target.get("previousStatus"),
                    "closedStatus": served.status,
                    "closedUpdatedAt": served.updatedAt,
                }
            )
        except Exception as exc:
            logger.warning("Action Board refused closing %s on merge: %s", ref, exc)
            refused.append({"ref": ref, "message": f"{ref} was not closed. The board refused it."})
    return closed, refused


def seed_project_merge_close_tips(
    service: Any,
    project_id: str,
    *,
    only_missing: bool = False,
) -> dict[str, str]:
    """Record each linked repo's current strict target-line tip so only subsequent arrivals auto-close."""
    if not project_id:
        return {}
    config = service.store.ensure_config(project_id)
    repos = _linked_repos(project_id)
    tips: dict[str, str] = {}
    for repo in repos:
        label = repo.label or os.path.basename(repo.real)
        line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
        line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
        line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
        try:
            line_key, current_tip = service.reader.resolve_merge_line_tip(
                repo.id, label, repo.real, line_ref=line_ref, line_oid=line_oid
            )
        except ValueError:
            continue
        if current_tip:
            tips[f"{repo.id}:{line_key}"] = current_tip
    if tips:
        service.store.set_merge_close_tips(project_id, tips, only_missing=only_missing)
    return tips


async def reconcile_merged_ticket_closing(
    service: Any,
    app_handle: Any,
    project_id: str,
    *,
    raw_detail: Mapping[str, Any] | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Close core + child tickets once for first-parent arrivals on each repo's target merge line.

    Tracks the observed first-parent tip per ``(repo_id, line_key)``:
    - First observation seeds the current tip and closes nothing (including preexisting future-dated merges).
    - Missing configured target lines fail closed (never fall back to the default branch).
    - Subsequent observations walk ALL first-parent arrivals strictly in ``prev_tip..current_tip``
      (paging past 200 and catching same-second merges regardless of commit timestamps).
    """
    from lens.domains.projects.action_items import _read_connection
    from lens.stores.blocking import run_blocking

    if not project_id:
        return []

    def _collect_candidates() -> dict[str, Any]:
        config = service.store.ensure_config(project_id)
        enabled_at = int(config.enabled_at or 0)
        repos = _linked_repos(project_id)
        if not repos:
            return {"candidates": [], "tipsToAdvance": {}}
        known_tips = dict(config.merge_close_tips or {})
        tips_to_seed: dict[str, str] = {}
        moved_repos: list[tuple[Any, str, str | None, str | None, str, str, str]] = []

        # Fast path: check each repo's current line tip first before loading attribution/notes/verdicts.
        for repo in repos:
            label = repo.label or os.path.basename(repo.real)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            line_ref = line_cfg.get("ref") if isinstance(line_cfg, dict) else None
            line_oid = line_cfg.get("oid") if isinstance(line_cfg, dict) else None
            try:
                line_key, current_tip = service.reader.resolve_merge_line_tip(
                    repo.id, label, repo.real, line_ref=line_ref, line_oid=line_oid
                )
            except (ValueError, RuntimeError, OSError) as exc:
                logger.warning("Could not resolve merge line tip for %s: %s", repo.id, exc)
                continue
            # Configured target missing or unborn repo -> fail closed; never fall back to main.
            if not current_tip:
                continue
            tip_key = f"{repo.id}:{line_key}"
            prev_tip = str(known_tips.get(tip_key) or "").strip()
            if not prev_tip:
                # First time observing this repo/line: record tip and close nothing preexisting.
                tips_to_seed[tip_key] = current_tip
                continue
            if prev_tip == current_tip:
                continue
            moved_repos.append((repo, label, line_ref, line_oid, tip_key, prev_tip, current_tip))

        if tips_to_seed:
            service.store.set_merge_close_tips(project_id, tips_to_seed, only_missing=True)
        if not moved_repos:
            return {"candidates": [], "tipsToAdvance": {}}

        notes = service.store.list_notes(project_id)
        verdicts_by_change = service.store.list_verdicts(project_id)
        def _merge_effects_already_handled(
            note_rec: Any,
            *,
            kind: str,
            head_oid: str | None = None,
        ) -> bool:
            if note_rec is None or not isinstance(note_rec.merge_close_effects, dict):
                return False
            if not note_rec.merge_close_effects.get("handled"):
                return False
            if kind != "branch":
                return True
            clean_head = (head_oid or "").strip().lower()
            recorded_head = str(note_rec.merge_close_effects.get("headOid") or "").strip().lower()
            if not recorded_head:
                return True
            return bool(clean_head) and recorded_head == clean_head

        tracked_branches_by_repo: dict[str, list[tuple[str, str]]] = {}
        for bkey in sorted({ck for ck in (*notes.keys(), *verdicts_by_change.keys()) if ":branch:" in ck}):
            try:
                rid, kind, target = _parse_change_key(bkey)
            except ValueError:
                continue
            if kind == "branch":
                tracked_branches_by_repo.setdefault(rid, []).append((bkey, target))

        candidates: list[tuple[dict[str, Any], str, str]] = []
        seen_keys: set[str] = set()
        tips_to_advance: dict[str, str] = {}

        def _maybe_add(raw_item: dict[str, Any], repo_real: str, tip_key: str) -> None:
            ck = str(raw_item.get("changeKey") or "")
            if not ck or ck in seen_keys or not raw_item.get("merged"):
                return
            note_rec = notes.get(ck)
            item_kind = str(raw_item.get("kind") or ("branch" if ":branch:" in ck else "merge"))
            item_head = str(raw_item.get("headOid") or raw_item.get("oid") or "")
            if _merge_effects_already_handled(note_rec, kind=item_kind, head_oid=item_head):
                return
            seen_keys.add(ck)
            candidates.append((dict(raw_item), repo_real, tip_key))

        for repo, label, line_ref, line_oid, tip_key, prev_tip, current_tip in moved_repos:
            try:
                arriving_merges, direct_oids = service.reader.list_first_parent_arrivals(
                    repo.id,
                    label,
                    repo.real,
                    prev_tip=prev_tip,
                    current_tip=current_tip,
                )
            except (ValueError, RuntimeError, OSError) as exc:
                # Preserve previous tip on any incomplete/failed git read so a later read retries.
                logger.warning("Incomplete arrival read for %s (%s); keeping previous tip: %s", repo.id, tip_key, exc)
                continue
            direct_read_incomplete = False
            for merge_item in arriving_merges:
                _maybe_add(merge_item, repo.real, tip_key)

            # Fast-forward arrivals: only tracked branches whose tip landed directly on the
            # newly arrived first-parent spine (never inner branches brought inside a merge).
            if direct_oids:
                for bkey, target in tracked_branches_by_repo.get(repo.id, ()):
                    if bkey in seen_keys:
                        continue
                    try:
                        br_detail = service.reader.read_change_detail(
                            repo.id,
                            label,
                            repo.real,
                            branch=target,
                            line_ref=line_ref,
                            line_oid=line_oid,
                            include_files=False,
                        )
                    except ValueError:
                        continue
                    except (RuntimeError, OSError) as exc:
                        logger.warning("Incomplete branch read for %s; keeping previous tip: %s", bkey, exc)
                        direct_read_incomplete = True
                        break
                    tip_oid = str(br_detail.get("oid") or "")
                    if br_detail.get("merged") and tip_oid in direct_oids:
                        _maybe_add(br_detail, repo.real, tip_key)

            if not direct_read_incomplete:
                tips_to_advance[tip_key] = current_tip

        return {
            "enabledAt": enabled_at,
            "candidates": candidates,
            "tipsToAdvance": tips_to_advance,
        }

    collected = await run_blocking(_collect_candidates)
    candidates = collected.get("candidates") or []
    tips_to_advance: dict[str, str] = dict(collected.get("tipsToAdvance") or {})
    if not candidates:
        if tips_to_advance:
            await run_blocking(service.store.set_merge_close_tips, project_id, tips_to_advance)
        return []

    enabled_at = int(collected["enabledAt"])
    results: list[dict[str, Any]] = []
    incomplete_tip_keys: set[str] = set()

    for raw_item, repo_real, tip_key in candidates:
        ck = str(raw_item["changeKey"])
        flight_key = (project_id, ck)
        if flight_key in _IN_FLIGHT_MERGE_CLOSES:
            incomplete_tip_keys.add(tip_key)
            continue
        _IN_FLIGHT_MERGE_CLOSES.add(flight_key)
        try:
            # Re-check note inside lock guard so concurrent callers never double-close,
            # scoped to the current branch tip when handling a branch change.
            fresh_note = await run_blocking(service.store.get_note, project_id, ck)
            item_kind = str(raw_item.get("kind") or ("branch" if ":branch:" in ck else "merge"))
            item_head = str(raw_item.get("headOid") or raw_item.get("oid") or "").strip().lower()
            if (
                fresh_note is not None
                and isinstance(fresh_note.merge_close_effects, dict)
                and fresh_note.merge_close_effects.get("handled")
            ):
                if item_kind != "branch":
                    continue
                recorded_head = str(fresh_note.merge_close_effects.get("headOid") or "").strip().lower()
                if not recorded_head or (item_head and recorded_head == item_head):
                    continue

            def _check_stop_and_plan() -> dict[str, Any]:
                current_repos = _linked_repos(project_id)
                fresh_notes = service.store.list_notes(project_id)
                fresh_verdicts = service.store.list_verdicts(project_id)
                fresh_needs_you = service._open_needs_you_by_change(project_id, live_agents=live_agents)
                fresh_attribution = service._load_attribution(
                    project_id, current_repos, live_agents=live_agents
                )
                merge_branch: str | None = None
                branch_key: str | None = None
                branch_stub: dict[str, Any] | None = None
                merge_tip_oid = (
                    str(raw_item.get("branchTipOid") or raw_item.get("oid") or "").strip().lower() or None
                )
                if raw_item.get("kind") == "merge":
                    with _read_connection() as conn:
                        merge_branch = _merge_branch_from_board_links(
                            conn, raw_item.get("oid")
                        ) or extract_merge_branch_name(raw_item.get("subject"))
                    if merge_branch:
                        branch_key = f"{raw_item['repoId']}:branch:{merge_branch}"
                        branch_stub = {
                            "kind": "branch",
                            "changeKey": branch_key,
                            "branch": merge_branch,
                            "branchTipOid": merge_tip_oid,
                            "oid": merge_tip_oid,
                            "commitOids": raw_item.get("commitOids") or (),
                            "ownCommitOids": raw_item.get("ownCommitOids"),
                        }

                own_expected_tip = (
                    merge_tip_oid
                    if raw_item.get("kind") == "branch"
                    else (str(raw_item.get("oid") or "").strip().lower() or None)
                )

                def _evaluate_verdicts(
                    v_map: Mapping[str, list[Any]],
                    n_map: Mapping[str, Any],
                    attr_idx: AttributionIndex,
                ) -> tuple[bool, bool]:
                    is_stopped = _change_has_other_stop(
                        ck,
                        raw_item,
                        attribution=attr_idx,
                        verdicts_by_change=v_map,
                        notes=n_map,
                        live_agents=live_agents,
                    )
                    if not is_stopped and branch_key and branch_stub is not None and branch_key in v_map:
                        if _change_has_other_stop(
                            branch_key,
                            branch_stub,
                            attribution=attr_idx,
                            verdicts_by_change=v_map,
                            notes=n_map,
                            live_agents=live_agents,
                        ):
                            is_stopped = True
                    if is_stopped:
                        return True, False

                    is_passed = _change_stands_passed(
                        ck,
                        raw_item,
                        attribution=attr_idx,
                        verdicts_by_change=v_map,
                        notes=n_map,
                        live_agents=live_agents,
                        expected_tip_oid=own_expected_tip,
                        allow_gate_event_fallback=False,
                        require_tip_match=True,
                    )
                    if not is_passed and branch_key and branch_stub is not None and branch_key in v_map:
                        is_passed = _change_stands_passed(
                            branch_key,
                            branch_stub,
                            attribution=attr_idx,
                            verdicts_by_change=v_map,
                            notes=n_map,
                            live_agents=live_agents,
                            expected_tip_oid=merge_tip_oid,
                            allow_gate_event_fallback=False,
                            require_tip_match=True,
                        )
                    return False, is_passed

                stopped, passed = _evaluate_verdicts(fresh_verdicts, fresh_notes, fresh_attribution)
                if stopped:
                    return {"stopped": True, "unpassed": False, "plan": None}
                if not passed:
                    return {"stopped": False, "unpassed": True, "plan": None}

                plan = plan_pass_ticket_closing(
                    service,
                    project_id,
                    ck,
                    raw_detail=raw_item,
                    repo_real=repo_real,
                    enabled_at=enabled_at,
                    attribution=fresh_attribution,
                    verdicts_by_change=fresh_verdicts,
                    notes=fresh_notes,
                    needs_you_by_change=fresh_needs_you,
                    for_actor_id=None,
                    live_agents=live_agents,
                    auto_close=True,
                )

                # Recheck verdicts after planning and right before any board write so a concurrent
                # STOP or withdrawn PASS never closes a ticket.
                post_notes = service.store.list_notes(project_id)
                post_verdicts = service.store.list_verdicts(project_id)
                post_stopped, post_passed = _evaluate_verdicts(
                    post_verdicts, post_notes, fresh_attribution
                )
                if post_stopped:
                    return {"stopped": True, "unpassed": False, "plan": None}
                if not post_passed:
                    return {"stopped": False, "unpassed": True, "plan": None}
                return {"stopped": False, "unpassed": False, "plan": plan}

            checked = await run_blocking(_check_stop_and_plan)
            now_ms = service.store.now_ms()
            if checked["stopped"]:
                effects: dict[str, Any] = {
                    "handled": True,
                    "action": "merge",
                    "headOid": raw_item.get("headOid") or raw_item.get("oid"),
                    "stopped": True,
                    "at": now_ms,
                    "closed": [],
                    "keptOpen": [],
                    "refused": [],
                    "note": "This change was merged while stopped, so no ticket was closed.",
                }
            elif checked["unpassed"]:
                effects = {
                    "handled": True,
                    "action": "merge",
                    "headOid": raw_item.get("headOid") or raw_item.get("oid"),
                    "stopped": False,
                    "unpassed": True,
                    "at": now_ms,
                    "closed": [],
                    "keptOpen": [],
                    "refused": [],
                    "note": "This change was merged without a reviewer pass, so no ticket was closed.",
                }
            else:
                plan = checked["plan"]
                closed, refused = await _close_planned_tickets(
                    app_handle,
                    plan=plan,
                    author="git",
                    source="git_merge",
                )
                if plan.get("keptOpen"):
                    _, held_refused = await _move_kept_open_tickets_to_in_progress(
                        app_handle,
                        project_id=project_id,
                        plan=plan,
                        author="git",
                        source="git_merge",
                    )
                    refused.extend(held_refused)
                effects = {
                    "handled": True,
                    "action": "merge",
                    "headOid": raw_item.get("headOid") or raw_item.get("oid"),
                    "stopped": False,
                    "at": now_ms,
                    "coreStatus": plan.get("coreStatus"),
                    "coreRef": (plan.get("coreTicket") or {}).get("ref") if plan.get("coreTicket") else None,
                    "closed": closed,
                    "keptOpen": plan.get("keptOpen") or [],
                    "refused": refused,
                    "note": plan.get("note")
                    if (plan.get("keptOpen") or refused or (plan.get("coreStatus") == "clear" and plan.get("note")))
                    else None,
                }

            await run_blocking(
                lambda eff=effects, item=raw_item, key=ck: service.store.set_merge_close_effects(
                    project_id,
                    key,
                    eff,
                    repo_id=str(item.get("repoId") or ""),
                    oid=item.get("oid"),
                    branch=item.get("branch"),
                    publish=bool(eff.get("closed") or eff.get("stopped")),
                )
            )
            results.append({"changeKey": ck, "effects": effects})
        except Exception as exc:
            incomplete_tip_keys.add(tip_key)
            logger.warning("Could not reconcile merge ticket closing for %s: %s", ck, exc)
        finally:
            _IN_FLIGHT_MERGE_CLOSES.discard(flight_key)

    completed_tips = {k: v for k, v in tips_to_advance.items() if k not in incomplete_tip_keys}
    if completed_tips:
        await run_blocking(service.store.set_merge_close_tips, project_id, completed_tips)

    return results


async def apply_resolution_ticket_effects(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    change_key: str,
    resolution: str | None,
    previous_note: Any,
    actor_id: str,
    actor_name: str,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any] | None:
    """Apply ticket-closing or safe-reopening effects when a branch is marked merged or taken back."""
    from lens.stores.blocking import run_blocking

    clean_res = (resolution or "").strip().lower() or None
    if clean_res == "clear":
        clean_res = None

    if clean_res == "merged":
        def _prepare() -> dict[str, Any] | None:
            try:
                repo_id, kind, target = _parse_change_key(change_key)
            except ValueError:
                return None
            try:
                repo = service._find_repo(project_id, repo_id)
            except ValueError:
                return None
            config = service.store.ensure_config(project_id)
            enabled_at = int(config.enabled_at or 0)
            line_cfg = config.lines.get(repo.id, {}) if isinstance(config.lines, dict) else {}
            label = repo.label or os.path.basename(repo.real)
            try:
                raw_item = service.reader.read_change_detail(
                    repo.id,
                    label,
                    repo.real,
                    oid=target if kind in ("merge", "commit") else None,
                    branch=target if kind == "branch" else None,
                    line_ref=line_cfg.get("ref") if isinstance(line_cfg, dict) else None,
                    line_oid=line_cfg.get("oid") if isinstance(line_cfg, dict) else None,
                    include_files=False,
                )
            except ValueError:
                raw_item = {
                    "kind": kind,
                    "changeKey": change_key,
                    "repoId": repo.id,
                    "branch": target if kind == "branch" else None,
                    "oid": target if kind in ("merge", "commit") else None,
                    "merged": True,
                }
            notes = service.store.list_notes(project_id)
            verdicts_by_change = service.store.list_verdicts(project_id)
            needs_you_by_change = service._open_needs_you_by_change(project_id, live_agents=live_agents)
            attribution = service._load_attribution(project_id, (repo,), live_agents=live_agents)
            stopped = _change_has_other_stop(
                change_key,
                raw_item,
                attribution=attribution,
                verdicts_by_change=verdicts_by_change,
                notes=notes,
                live_agents=live_agents,
            )
            if stopped:
                return {"stopped": True, "plan": None, "raw": raw_item}
            plan = plan_pass_ticket_closing(
                service,
                project_id,
                change_key,
                raw_detail=raw_item,
                repo_real=repo.real,
                enabled_at=enabled_at,
                attribution=attribution,
                verdicts_by_change=verdicts_by_change,
                notes=notes,
                needs_you_by_change=needs_you_by_change,
                for_actor_id=None,
                confirmed_merge=True,
                live_agents=live_agents,
            )
            return {"stopped": False, "plan": plan, "raw": raw_item}

        prepared = await run_blocking(_prepare)
        if prepared is None:
            return None
        now_ms = service.store.now_ms()
        raw_item = prepared["raw"]
        current_head = str(raw_item.get("headOid") or raw_item.get("oid") or "").strip().lower()
        prev_effects = (
            getattr(previous_note, "merge_close_effects", None)
            if previous_note is not None and getattr(previous_note, "resolution", None) == "merged"
            else None
        )
        prev_head = (
            str(
                getattr(previous_note, "resolution_head_oid", None)
                or (prev_effects.get("headOid") if isinstance(prev_effects, dict) else "")
                or ""
            )
            .strip()
            .lower()
        )
        same_tip_retry = (
            isinstance(prev_effects, dict)
            and bool(prev_effects.get("handled"))
            and bool(prev_effects.get("manualResolution"))
            and (not prev_head or not current_head or prev_head == current_head)
        )
        author = actor_name or actor_id or "operator"
        if prepared["stopped"]:
            if same_tip_retry:
                return dict(prev_effects)
            effects: dict[str, Any] = {
                "handled": True,
                "action": "merge",
                "manualResolution": True,
                "headOid": raw_item.get("headOid") or raw_item.get("oid"),
                "stopped": True,
                "at": now_ms,
                "closed": [],
                "keptOpen": [],
                "refused": [],
                "note": "This change was merged while stopped, so no ticket was closed.",
            }
        else:
            plan = prepared["plan"]
            closed, refused = await _close_planned_tickets(
                app_handle,
                plan=plan,
                author=author,
                source="manual_merge",
            )
            if plan.get("keptOpen"):
                _, held_refused = await _move_kept_open_tickets_to_in_progress(
                    app_handle,
                    project_id=project_id,
                    plan=plan,
                    author=author,
                    source="manual_merge",
                )
                refused.extend(held_refused)
            if same_tip_retry:
                # Retain untouched close receipts from earlier marks on this tip, while replacing
                # any re-closed item's receipt with its newest actual closure so taking the mark
                # back still matches the latest closedUpdatedAt.
                if not closed and not refused:
                    return dict(prev_effects)
                by_item: dict[str, dict[str, Any]] = {}
                order: list[str] = []
                for entry in list(prev_effects.get("closed") or ()):
                    eid = str(entry.get("itemId") or "")
                    if eid:
                        if eid not in by_item:
                            order.append(eid)
                        by_item[eid] = entry
                for entry in closed:
                    eid = str(entry.get("itemId") or "")
                    if eid:
                        if eid not in by_item:
                            order.append(eid)
                        by_item[eid] = entry
                closed = [by_item[eid] for eid in order]
            effects = {
                "handled": True,
                "action": "merge",
                "manualResolution": True,
                "headOid": raw_item.get("headOid") or raw_item.get("oid"),
                "stopped": False,
                "at": now_ms,
                "coreStatus": plan.get("coreStatus"),
                "coreRef": (plan.get("coreTicket") or {}).get("ref") if plan.get("coreTicket") else None,
                "closed": closed,
                "keptOpen": plan.get("keptOpen") or [],
                "refused": refused,
                "note": plan.get("note")
                if (plan.get("keptOpen") or refused or (plan.get("coreStatus") == "clear" and plan.get("note")))
                else None,
            }
        await run_blocking(
            lambda: service.store.set_merge_close_effects(
                project_id,
                change_key,
                effects,
                repo_id=str(raw_item.get("repoId") or ""),
                oid=raw_item.get("oid"),
                branch=raw_item.get("branch"),
                publish=True,
            )
        )
        return effects

    if clean_res is None and previous_note is not None and getattr(previous_note, "resolution", None) == "merged":
        prev_effects = getattr(previous_note, "merge_close_effects", None)
        if isinstance(prev_effects, dict) and prev_effects.get("manualResolution"):
            closed_entries = list(prev_effects.get("closed") or ())
            reopened: list[dict[str, Any]] = []
            skipped: list[dict[str, Any]] = []
            refused: list[dict[str, Any]] = []
            if closed_entries:
                reopened, skipped, refused = await _reopen_closed_entries(
                    app_handle,
                    project_id=project_id,
                    entries=closed_entries,
                    author=actor_name or actor_id or "operator",
                    source="manual_merge_clear",
                )
            await run_blocking(service.store.clear_merge_close_effects, project_id, change_key)
            return {
                "action": "withdraw",
                "reopened": reopened,
                "skipped": skipped,
                "refused": refused,
            }
    return None


async def apply_manual_gate_event(
    service: Any,
    app_handle: Any,
    *,
    project_id: str,
    change_key: str,
    gate_id: str,
    undo: bool = False,
    note: str | None = None,
    repo_id: str | None = None,
    oid: str | None = None,
    live_agents: Mapping[str, tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """Record or take back a manual stage move by the operator (Tests or Merge; Review stays Pass/Stop)."""
    from lens.stores.blocking import run_blocking
    from lens_activity.changes_store import _clean_line, note_to_wire

    clean_gate_id = (gate_id or "").strip().lower()
    gates = await run_blocking(service.store.get_gates, project_id)
    gate_idx = next((idx for idx, g in enumerate(gates) if g["id"] == clean_gate_id), None)
    if gate_idx is None:
        raise ValueError(f"Unknown stage {gate_id}")
    gate = gates[gate_idx]
    kind = gate["kind"]
    if kind == "review":
        raise ValueError("Review uses Pass and Stop.")
    if kind == "done" and not oid:
        raise ValueError("Released follows Merge.")

    parsed_repo_id, key_kind, key_target = _parse_change_key(change_key)
    if repo_id is not None and repo_id.strip() != parsed_repo_id:
        raise ValueError("repoId does not match changeKey.")
    effective_repo_id = parsed_repo_id

    # Validate note and oid up front BEFORE any board or store write.
    clean_note = _clean_line(note, name="note", limit=200) if note is not None else None
    clean_oid: str | None = None
    if oid is not None:
        cand = oid.strip().lower()
        if not re.fullmatch(r"[0-9a-f]{7,64}", cand):
            raise ValueError("commit identifier is not valid")
        clean_oid = cand

    if undo:
        existing_note = await run_blocking(service.store.get_note, project_id, change_key)
        existing_event = (
            existing_note.gate_events.get(clean_gate_id)
            if existing_note is not None and isinstance(existing_note.gate_events, dict)
            else None
        )
        if not isinstance(existing_event, dict):
            raise ValueError(f"{gate['name']} was not marked by hand.")
        later_marked = [
            later["name"]
            for later in gates[gate_idx + 1 :]
            if existing_note is not None
            and isinstance(existing_note.gate_events, dict)
            and isinstance(existing_note.gate_events.get(later["id"]), dict)
        ]
        if later_marked:
            raise ValueError(f"Take back {later_marked[-1]} before taking back {gate['name']}.")
        if kind in ("install", "tests"):
            try:
                raw, _ = await run_blocking(_read_raw_for_change_key, service, project_id, change_key)
                if raw.get("merged"):
                    raise ValueError("Git already merged this change into the target line.")
            except ValueError as exc:
                if "already merged" in str(exc):
                    raise
        if kind == "install":
            prev_effects = existing_event.get("ticketEffects")
            prev_closed = (
                [dict(e) for e in (prev_effects.get("closed") or ()) if isinstance(e, dict)]
                if isinstance(prev_effects, dict)
                else []
            )
            if prev_closed:
                reopened, skipped, refused = await _reopen_closed_entries(
                    app_handle,
                    project_id=project_id,
                    entries=prev_closed,
                    author="user",
                    source="ui",
                )
                if refused:
                    # Keep the gate event and preserve only the un-reopened entries so Undo can be retried.
                    refused_refs = {str(item.get("ref") or "") for item in refused}
                    remaining_closed = [
                        entry for entry in prev_closed if str(entry.get("ref") or "") in refused_refs
                    ] or list(prev_closed)
                    preserved_effects = dict(prev_effects) if isinstance(prev_effects, dict) else {}
                    preserved_effects["closed"] = remaining_closed
                    preserved_effects["refused"] = refused
                    preserved_effects["note"] = " ".join(
                        str(item.get("message") or "") for item in refused if item.get("message")
                    ) or "Some closed tickets could not be reopened."
                    try:
                        await run_blocking(
                            lambda: service.store.set_gate_event_ticket_effects(
                                project_id,
                                change_key,
                                clean_gate_id,
                                preserved_effects,
                                repo_id=effective_repo_id,
                                publish=True,
                            )
                        )
                    except Exception as save_exc:
                        logger.warning(
                            "Could not update remaining ticket effects after reopen failure on %s: %s",
                            change_key,
                            save_exc,
                        )
                    raise ValueError(preserved_effects["note"])
                undo_effects = {
                    "action": "withdraw",
                    "reopened": reopened,
                    "skipped": skipped,
                    "refused": refused,
                }
                await run_blocking(
                    lambda: service.store.set_merge_close_effects(
                        project_id, change_key, undo_effects, publish=False
                    )
                )
        updated = await run_blocking(service.store.clear_gate_event, project_id, change_key, clean_gate_id)
        return {"note": note_to_wire(updated)}

    # Recording a manual stage move (when not pinning a repository line via explicit oid).
    plan: dict[str, Any] | None = None
    if clean_oid is None:
        detail = await run_blocking(
            lambda: service.read_detail(
                project_id,
                effective_repo_id,
                oid=key_target if key_kind in ("merge", "commit") else None,
                branch=key_target if key_kind == "branch" else None,
                live_agents=live_agents,
            )
        )
        current_gate = detail.get("gate")
        if current_gate is None:
            raise ValueError("This change is not waiting at a stage yet.")
        if current_gate.get("gateId") != clean_gate_id:
            if current_gate.get("stopped"):
                raise ValueError("Resolve the stop before moving this change forward.")
            raise ValueError(f"Only the next stage ({current_gate.get('gateName')}) can be marked by hand.")

        if kind == "install":
            def _plan_manual_merge() -> dict[str, Any]:
                config = service.store.ensure_config(project_id)
                enabled_at = int(config.enabled_at or 0)
                attribution = load_project_attribution(project_id, live_agents=live_agents)
                notes = service.store.list_notes(project_id)
                verdicts_by_change = service.store.list_verdicts(project_id)
                needs_you_by_change = service._open_needs_you_by_change(project_id, live_agents=live_agents)
                raw, repo_real = _read_raw_for_change_key(service, project_id, change_key)
                return plan_pass_ticket_closing(
                    service,
                    project_id,
                    change_key,
                    raw_detail=raw,
                    repo_real=repo_real,
                    enabled_at=enabled_at,
                    attribution=attribution,
                    verdicts_by_change=verdicts_by_change,
                    notes=notes,
                    needs_you_by_change=needs_you_by_change,
                    for_actor_id="operator",
                    confirmed_merge=True,
                    live_agents=live_agents,
                )

            try:
                plan = await run_blocking(_plan_manual_merge)
            except Exception as exc:
                logger.warning("Could not plan ticket closing on manual merge mark for %s: %s", change_key, exc)
                raise ValueError("Could not check tickets to close. Try marking Merge again.") from exc

    # Persist the gate event BEFORE closing tickets so a save/validation error never orphans closed tickets.
    # For manual marks (oid is None), require_absent=True rejects concurrent duplicate marks under the store lock.
    will_close_tickets = clean_oid is None and kind == "install" and plan is not None
    record = await run_blocking(
        lambda: service.store.record_gate_event(
            project_id,
            change_key,
            clean_gate_id,
            by="operator",
            by_name="You",
            note=clean_note,
            repo_id=effective_repo_id,
            oid=clean_oid,
            manual=clean_oid is None,
            publish=not will_close_tickets,
            require_absent=clean_oid is None,
        )
    )
    if will_close_tickets and plan is not None:
        closed: list[dict[str, Any]] = []
        try:
            closed, refused = await _close_planned_tickets(
                app_handle,
                plan=plan,
                author="user",
                source="ui",
            )
            ticket_effects = {
                "handled": True,
                "action": "merge",
                "stopped": False,
                "at": service.store.now_ms(),
                "coreStatus": plan.get("coreStatus"),
                "coreRef": (plan.get("coreTicket") or {}).get("ref") if plan.get("coreTicket") else None,
                "closed": closed,
                "keptOpen": plan.get("keptOpen") or [],
                "refused": refused,
                "note": plan.get("note") if (plan.get("keptOpen") or refused) else None,
            }
            record = await run_blocking(
                lambda: service.store.set_gate_event_ticket_effects(
                    project_id,
                    change_key,
                    clean_gate_id,
                    ticket_effects,
                    repo_id=effective_repo_id,
                    publish=True,
                )
            )
        except Exception as exc:
            logger.warning(
                "Saving manual merge ticket effects failed for %s; rolling back stage and reopening tickets: %s",
                change_key,
                exc,
            )
            if closed:
                try:
                    await _reopen_closed_entries(
                        app_handle,
                        project_id=project_id,
                        entries=closed,
                        author="user",
                        source="ui",
                    )
                except Exception as reopen_exc:
                    logger.warning("Could not reopen closed tickets after save failure on %s: %s", change_key, reopen_exc)
            try:
                await run_blocking(service.store.clear_gate_event, project_id, change_key, clean_gate_id)
            except Exception as clear_exc:
                logger.warning("Could not clear manual gate event after save failure on %s: %s", change_key, clear_exc)
            raise
    return {"note": note_to_wire(record)}
