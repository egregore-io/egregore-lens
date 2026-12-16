"""Mechanical duplicate ticket sweep, pausable weekly schedule (PAUSED by default),
batched Decision cards, and transactional outcome executor (T-1335).

Zero LLM calls: clustering, canonical selection, and evidence generation are
100% deterministic. The weekly schedule ships paused by default until explicitly
resumed; manual runs work anytime via UI button, CLI, or IPC. No ticket is ever
modified by a sweep until Owner answers the Decision card; answering executes the
chosen action atomically inside the Decision answer transaction.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
import uuid
from typing import Any, TYPE_CHECKING

from lens.domains.projects import board_lane
from lens.domains.projects.action_dedupe import (
    TicketRecord,
    _anchor_overlap,
    _append_audit_update_in_tx,
    _combine_scores,
    _cosine_similarity,
    _lexical_similarity,
    archive_item_in_tx,
    load_ticket_records,
    sync_derived_index,
)
from lens.domains.projects.action_item_associations import add_item_link_in_tx
from lens.schemas import (
    ActionDedupeSweepArgs,
    ActionDedupeSweepCluster,
    ActionDedupeSweepResult,
    ActionDedupeSweepSchedule,
    ActionDedupeSweepScheduleSetArgs,
)
from lens.stores.ref_counters import allocate_ref_number

if TYPE_CHECKING:
    from pytauri import AppHandle

SWEEP_AREA = "dedupe"
DEFAULT_MAX_OPEN_DECISIONS = 5
MAX_CLUSTER_SIZE = 5
WEEKLY_SWEEP_INTERVAL_SECS = 7 * 24 * 3600
SWEEP_SCHEDULE_META_KEY = "dedupe_sweep_schedule"

_SUPERSEDE_HINT_RE = re.compile(r"\b(?:supersede[sd]?|replace[sd]?|replaces|replacement|v2)\b", re.IGNORECASE)
_STAGE_WEIGHT: dict[str, int] = {
    "review": 4,
    "active": 3,
    "waiting": 2,
    "not_started": 1,
    "done": 0,
    "dropped": 0,
}


def _cluster_hash(item_ids: list[str]) -> str:
    joined = "|".join(sorted(item_ids))
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()[:24]


def _canonical_rank(rec: TicketRecord) -> tuple[int, int, int, int]:
    stage = _STAGE_WEIGHT.get(rec.status_kind, 1)
    has_owner = 1 if rec.assignee_id else 0
    activity = rec.update_count + rec.comment_count + rec.link_count
    # Higher tuple wins; lower ref_number wins ties so older canonical tickets stay canonical.
    ref_tie = -(rec.ref_number if rec.ref_number is not None else 10**9)
    return (stage, has_owner, activity, ref_tie)


def _pair_score(
    a: TicketRecord,
    b: TicketRecord,
    mode: str,
    vectors_by_id: dict[str, tuple[float, ...]],
) -> tuple[float, float, float, float, list[str]]:
    lex = max(
        _lexical_similarity(a.title, a.title_tokens, a.all_tokens, b),
        _lexical_similarity(b.title, b.title_tokens, b.all_tokens, a),
    )
    dense: float | None = None
    if mode == "hybrid" and a.item_id in vectors_by_id and b.item_id in vectors_by_id:
        dense = _cosine_similarity(vectors_by_id[a.item_id], vectors_by_id[b.item_id])
    anchor_bonus, shared_anchors = _anchor_overlap(
        a.strong_anchors, a.path_anchors, b.strong_anchors, b.path_anchors
    )
    total = _combine_scores(dense, lex, anchor_bonus)
    return total, (dense or 0.0), lex, anchor_bonus, shared_anchors


def _classify_cluster(
    members: list[TicketRecord],
    max_score: float,
    shared_anchors: list[str],
) -> tuple[str, TicketRecord, list[TicketRecord]]:
    """Deterministically pick (action_kind, canonical_ticket, other_tickets)."""
    ranked = sorted(members, key=_canonical_rank, reverse=True)
    canonical = ranked[0]
    others = ranked[1:]

    # Check deterministic superseded heuristic: newest ticket explicitly mentions
    # superseding/replacing or cites an older member's ref with substantially broader scope.
    by_age = sorted(members, key=lambda r: (r.ref_number if r.ref_number is not None else 10**9, r.created_at_ms))
    oldest, newest = by_age[0], by_age[-1]
    if oldest.item_id != newest.item_id:
        cites_older = bool(oldest.ref and oldest.ref.upper() in newest.combined_text.upper())
        has_hint = bool(_SUPERSEDE_HINT_RE.search(newest.title + "\n" + newest.description))
        broader = len(newest.description) >= max(80, int(len(oldest.description) * 1.35))
        if (has_hint and (cites_older or broader)) or (cites_older and broader):
            return "superseded", newest, [m for m in members if m.item_id != newest.item_id]

    if max_score >= 0.78 or (max_score >= 0.72 and bool(shared_anchors)):
        return "duplicate", canonical, others
    return "related", canonical, others


def _format_evidence(
    members: list[TicketRecord],
    canonical: TicketRecord,
    action_kind: str,
    max_score: float,
    max_dense: float,
    max_lex: float,
    max_anchor: float,
    shared_anchors: list[str],
) -> str:
    score_line = (
        f"Match score {max_score:.2f} (dense {max_dense:.2f}, lexical {max_lex:.2f}, "
        f"anchor +{max_anchor:.2f}); proposed action: {action_kind}."
    )
    anchor_line = (
        f"Shared anchors: {', '.join(shared_anchors)}."
        if shared_anchors
        else "Shared anchors: none (semantic/lexical match)."
    )
    member_bits = []
    for m in members:
        tag = " [proposed canonical]" if m.item_id == canonical.item_id else ""
        owner = m.assignee_id or "unassigned"
        member_bits.append(
            f"{m.ref or m.item_id}{tag}: {m.title} ({m.status}, {owner}, "
            f"{m.update_count} updates, {m.comment_count} comments)"
        )
    return "\n".join([score_line, anchor_line, "Tickets:", *[f"- {b}" for b in member_bits]])


def _create_dedupe_decision_in_tx(
    conn: sqlite3.Connection,
    *,
    project_id: str,
    action_kind: str,
    canonical: TicketRecord,
    duplicates: list[TicketRecord],
    evidence: str,
    actor: str,
) -> tuple[str, str]:
    """Insert one open dedupe Decision card in ``action_decisions`` inside caller's tx."""
    from lens.domains.projects.action_decisions import _DECISION_COLUMNS, _change_event, _decision_from_row, _read_row

    all_members = [canonical, *duplicates]
    newest = sorted(
        all_members,
        key=lambda r: (r.ref_number if r.ref_number is not None else -1, r.created_at_ms),
    )[-1]
    canon_ref = canonical.ref or canonical.item_id
    newest_ref = newest.ref or newest.item_id
    dup_refs = ", ".join(d.ref or d.item_id for d in duplicates)
    older_refs = ", ".join(m.ref or m.item_id for m in all_members if m.item_id != newest.item_id)

    title = f"Possible duplicate tickets: {canon_ref} and {dup_refs}"[:180]
    options = [
        {
            "key": "a",
            "label": f"Archive {dup_refs} as duplicate of {canon_ref}",
            "description": f"Archive {dup_refs} non-destructively (preserving all history and comments) and link as duplicates of {canon_ref}.",
        },
        {
            "key": "b",
            "label": f"Archive {older_refs} as superseded by {newest_ref}",
            "description": f"Archive {older_refs} non-destructively and record {newest_ref} as superseding them.",
        },
        {
            "key": "c",
            "label": "Link as related and keep all open",
            "description": f"Add relates_to links between {canon_ref} and {dup_refs} without archiving any ticket.",
        },
        {
            "key": "d",
            "label": "Keep separate (do not propose again)",
            "description": "Leave all tickets open and remember this decision so future sweeps skip this cluster unless tickets change.",
        },
    ]
    rec_key = {"duplicate": "a", "superseded": "b", "related": "c"}.get(action_kind, "a")
    recommendation = (
        f"Mechanical sweep proposes option ({rec_key}) based on ticket similarity, workflow progress, "
        f"and shared anchors. No tickets change until you answer."
    )
    decision_id = uuid.uuid4().hex
    ref_num = allocate_ref_number(conn, "decision")
    now = time.time()
    asked_by = json.dumps({"type": "user", "id": actor or "dedupe-sweep", "label": actor or "Dedupe sweep"}, separators=(",", ":"))
    conn.execute(
        f"INSERT INTO action_decisions ({', '.join(_DECISION_COLUMNS)})"
        " VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'open', 'local_user', ?, NULL, 1, ?, ?, NULL, NULL, ?)",
        (
            decision_id,
            ref_num,
            project_id or None,
            title,
            evidence[:4000],
            SWEEP_AREA,
            json.dumps(options, ensure_ascii=False, separators=(",", ":")),
            rec_key,
            recommendation,
            asked_by,
            now,
            now,
            canonical.item_id,
        ),
    )
    decision = _decision_from_row(_read_row(conn, decision_id))
    board_lane.stage(conn, "decision", decision_id, _change_event("created", decision))
    return decision_id, decision.ref


def execute_dedupe_decision_in_tx(
    conn: sqlite3.Connection,
    decision: Any,
) -> bool:
    """Execute a decided ``area == 'dedupe'`` proposal atomically inside ``_transition``'s tx.

    Returns ``True`` if a sweep row was executed, ``False`` otherwise.
    """
    if getattr(decision, "area", "") != SWEEP_AREA or getattr(decision, "state", "") != "decided":
        return False
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_dedupe_sweep_decisions'"
    ).fetchone() is None:
        return False

    row = conn.execute(
        """
        SELECT cluster_hash, canonical_item_id, duplicate_item_ids_json, executed_at
        FROM action_dedupe_sweep_decisions
        WHERE decision_id = ?
        """,
        (decision.id,),
    ).fetchone()
    if row is None or row[3] is not None:
        return False

    cluster_hash = str(row[0])
    canonical_id = str(row[1] or "")
    try:
        duplicate_ids = [str(x) for x in json.loads(str(row[2] or "[]")) if str(x)]
    except Exception:
        duplicate_ids = []

    answer = getattr(decision, "answer", None)
    option_key = getattr(answer, "option_key", None) if answer is not None else None
    note = getattr(answer, "note", "") if answer is not None else ""
    now = time.time()
    actor = f"decision:{decision.ref}"
    suffix = f" ({note})" if note else ""

    resolution = "custom"
    if option_key == "a" and canonical_id:
        resolution = "archive_duplicate"
        for dup_id in duplicate_ids:
            if dup_id == canonical_id:
                continue
            exists = conn.execute(
                "SELECT archived_at FROM action_items WHERE id = ?", (dup_id,)
            ).fetchone()
            if exists is None or exists[0] is not None:
                continue
            archive_item_in_tx(
                conn,
                item_id=dup_id,
                reason=f"Duplicate of canonical ticket per {decision.ref}{suffix}",
                actor=actor,
                canonical_item_id=canonical_id,
                link_kind="duplicates",
            )
    elif option_key == "b":
        resolution = "archive_superseded"
        all_ids = [x for x in [canonical_id, *duplicate_ids] if x]
        existing_rows = []
        for iid in all_ids:
            r = conn.execute(
                "SELECT id, ref_number, created_at, archived_at FROM action_items WHERE id = ?",
                (iid,),
            ).fetchone()
            if r is not None:
                existing_rows.append(r)
        if len(existing_rows) >= 2:
            existing_rows.sort(key=lambda r: (int(r[1] or -1), float(r[2] or 0.0)))
            newest_id = str(existing_rows[-1][0])
            for r in existing_rows[:-1]:
                older_id = str(r[0])
                if r[3] is not None or older_id == newest_id:
                    continue
                archive_item_in_tx(
                    conn,
                    item_id=older_id,
                    reason=f"Superseded per {decision.ref}{suffix}",
                    actor=actor,
                    canonical_item_id=newest_id,
                    link_kind="supersedes",
                )
    elif option_key == "c" and canonical_id:
        resolution = "link_related"
        for dup_id in duplicate_ids:
            if dup_id == canonical_id:
                continue
            if conn.execute("SELECT 1 FROM action_items WHERE id = ?", (dup_id,)).fetchone() is None:
                continue
            add_item_link_in_tx(conn, canonical_id, dup_id, "relates_to", actor, allow_existing=True)
            _append_audit_update_in_tx(
                conn,
                dup_id,
                f"Linked as related per {decision.ref}{suffix}",
                actor,
            )
    elif option_key == "d":
        resolution = "keep_separate"

    conn.execute(
        """
        UPDATE action_dedupe_sweep_decisions
        SET resolution = ?, decided_at = ?, executed_at = ?, updated_at = ?
        WHERE cluster_hash = ?
        """,
        (resolution, now, now, now, cluster_hash),
    )
    return True


def _run_dedupe_sweep_sync(
    body: ActionDedupeSweepArgs,
    *,
    now_ms: int | None = None,
) -> ActionDedupeSweepResult:
    from lens.domains.projects.action_items import _read_connection, _snapshot, _write_transaction

    min_score = max(0.50, min(0.95, float(body.min_score)))
    max_open = max(1, min(20, int(body.max_open)))
    run_now_ms = now_ms if now_ms is not None else int(time.time() * 1000)

    with _read_connection() as conn, _snapshot(conn):
        all_records = load_ticket_records(
            conn,
            project_id=body.project_id,
            include_archived=False,
        )
        open_tickets = [
            r for r in all_records
            if not r.idea
            and r.kind == "ticket"
            and r.archived_at_ms is None
            and r.status_kind not in ("done", "dropped")
        ]
        if open_tickets:
            mode, _model_id, vectors_by_id, _qvec, _fts = sync_derived_index(conn, open_tickets)
        else:
            mode, vectors_by_id = "lexical_fallback", {}

    if not open_tickets:
        if not body.dry_run:
            with _write_transaction() as wconn:
                _record_last_sweep_run_in_tx(wconn, now_ms=run_now_ms)
        return ActionDedupeSweepResult(scanned_count=0)

    # Group open tickets by project_id so clustering never mixes unrelated projects.
    by_project: dict[str, list[TicketRecord]] = {}
    for rec in open_tickets:
        by_project.setdefault(rec.project_id, []).append(rec)

    raw_proposals: list[tuple[str, str, TicketRecord, list[TicketRecord], float, list[str], str, dict[str, str]]] = []
    for proj_id, group in sorted(by_project.items()):
        n = len(group)
        if n < 2:
            continue
        parent = list(range(n))

        def find(x: int) -> int:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        pair_stats: dict[tuple[int, int], tuple[float, float, float, float, list[str]]] = {}
        anchor_floor = max(0.65, min_score - 0.07)
        for i in range(n):
            for j in range(i + 1, n):
                total, dense, lex, abonus, anchors = _pair_score(
                    group[i], group[j], mode, vectors_by_id
                )
                if total >= min_score or (total >= anchor_floor and bool(anchors)):
                    pair_stats[(i, j)] = (total, dense, lex, abonus, anchors)
                    ri, rj = find(i), find(j)
                    if ri != rj:
                        parent[rj] = ri

        comps: dict[int, list[int]] = {}
        for i in range(n):
            comps.setdefault(find(i), []).append(i)

        for idxs in comps.values():
            if len(idxs) < 2:
                continue
            if len(idxs) > MAX_CLUSTER_SIZE:
                # Keep the most strongly connected members inside MAX_CLUSTER_SIZE.
                degree = {
                    i: sum(
                        pair_stats[(min(i, j), max(i, j))][0]
                        for j in idxs
                        if j != i and (min(i, j), max(i, j)) in pair_stats
                    )
                    for i in idxs
                }
                idxs = sorted(idxs, key=lambda i: (-degree[i], group[i].ref_number or 10**9))[:MAX_CLUSTER_SIZE]
            members = [group[i] for i in idxs]
            idx_set = set(idxs)
            relevant_edges = [
                v for (a, b), v in pair_stats.items() if a in idx_set and b in idx_set
            ]
            if not relevant_edges:
                continue
            max_score = max(e[0] for e in relevant_edges)
            max_dense = max(e[1] for e in relevant_edges)
            max_lex = max(e[2] for e in relevant_edges)
            max_anchor = max(e[3] for e in relevant_edges)
            anchors_merged: list[str] = []
            for e in relevant_edges:
                for anc in e[4]:
                    if anc not in anchors_merged:
                        anchors_merged.append(anc)
            action_kind, canonical, others = _classify_cluster(members, max_score, anchors_merged)
            evidence = _format_evidence(
                members, canonical, action_kind, max_score, max_dense, max_lex, max_anchor, anchors_merged
            )
            chash = _cluster_hash([m.item_id for m in members])
            thashes = {m.item_id: m.content_hash for m in members}
            raw_proposals.append(
                (proj_id, chash, canonical, others, max_score, anchors_merged[:6], evidence, thashes)
            )

    # Sort strongest clusters first across projects.
    raw_proposals.sort(key=lambda p: (-p[4], p[1]))

    clusters_out: list[ActionDedupeSweepCluster] = []
    decisions_created = 0
    skipped_decided = 0
    skipped_open = 0
    skipped_cap = 0
    total_open_dedupe = 0

    if body.dry_run:
        with _read_connection() as conn, _snapshot(conn):
            open_by_proj: dict[str, int] = {}
            for proj_col, cnt in conn.execute(
                "SELECT COALESCE(project_id, ''), COUNT(*) FROM action_decisions "
                "WHERE area = ? AND state = 'open' GROUP BY COALESCE(project_id, '')",
                (SWEEP_AREA,),
            ).fetchall():
                open_by_proj[str(proj_col)] = int(cnt)
            total_open_dedupe = sum(open_by_proj.values())
            for proj_id, chash, canonical, others, max_score, anchors, evidence, thashes in raw_proposals:
                prev = conn.execute(
                    "SELECT decision_id, resolution, ticket_hashes_json FROM action_dedupe_sweep_decisions WHERE cluster_hash = ?",
                    (chash,),
                ).fetchone()
                skip_reason: str | None = None
                if prev is not None:
                    prev_dec_id, prev_res, prev_hashes_raw = prev
                    if prev_res is not None:
                        try:
                            prev_hashes = json.loads(str(prev_hashes_raw or "{}"))
                        except Exception:
                            prev_hashes = {}
                        if prev_hashes == thashes:
                            skip_reason = "already_decided"
                            skipped_decided += 1
                    elif prev_dec_id:
                        st_row = conn.execute(
                            "SELECT state FROM action_decisions WHERE id = ?", (prev_dec_id,)
                        ).fetchone()
                        if st_row is not None and str(st_row[0]) == "open":
                            skip_reason = "decision_already_open"
                            skipped_open += 1
                action_kind, _, _ = _classify_cluster([canonical, *others], max_score, anchors)
                clusters_out.append(
                    ActionDedupeSweepCluster(
                        cluster_hash=chash,
                        project_id=proj_id,
                        action_kind=action_kind,  # type: ignore[arg-type]
                        canonical_item_id=canonical.item_id,
                        canonical_ref=canonical.ref,
                        duplicate_item_ids=[o.item_id for o in others],
                        duplicate_refs=[o.ref or o.item_id for o in others],
                        max_score=round(max_score, 4),
                        shared_anchors=anchors,
                        evidence=evidence,
                        skipped_reason=skip_reason,
                    )
                )
        return ActionDedupeSweepResult(
            mode=mode,  # type: ignore[arg-type]
            scanned_count=len(open_tickets),
            clusters_found=len(raw_proposals),
            decisions_created=0,
            open_dedupe_decisions=total_open_dedupe,
            skipped_decided=skipped_decided,
            skipped_open=skipped_open,
            skipped_cap=0,
            clusters=clusters_out,
        )

    with _write_transaction() as conn:
        open_by_proj: dict[str, int] = {}
        for proj_col, cnt in conn.execute(
            "SELECT COALESCE(project_id, ''), COUNT(*) FROM action_decisions "
            "WHERE area = ? AND state = 'open' GROUP BY COALESCE(project_id, '')",
            (SWEEP_AREA,),
        ).fetchall():
            open_by_proj[str(proj_col)] = int(cnt)

        now = time.time()
        for proj_id, chash, canonical, others, max_score, anchors, evidence, thashes in raw_proposals:
            action_kind, _, _ = _classify_cluster([canonical, *others], max_score, anchors)
            prev = conn.execute(
                "SELECT decision_id, resolution, ticket_hashes_json FROM action_dedupe_sweep_decisions WHERE cluster_hash = ?",
                (chash,),
            ).fetchone()
            skip_reason = None
            existing_dec_id: str | None = None
            if prev is not None:
                prev_dec_id, prev_res, prev_hashes_raw = prev
                if prev_res is not None:
                    try:
                        prev_hashes = json.loads(str(prev_hashes_raw or "{}"))
                    except Exception:
                        prev_hashes = {}
                    if prev_hashes == thashes:
                        skip_reason = "already_decided"
                        skipped_decided += 1
                elif prev_dec_id:
                    st_row = conn.execute(
                        "SELECT state FROM action_decisions WHERE id = ?", (prev_dec_id,)
                    ).fetchone()
                    if st_row is not None and str(st_row[0]) == "open":
                        skip_reason = "decision_already_open"
                        existing_dec_id = str(prev_dec_id)
                        skipped_open += 1

            dec_id: str | None = existing_dec_id
            dec_ref: str | None = None
            if skip_reason is None:
                if open_by_proj.get(proj_id, 0) >= max_open:
                    skip_reason = "max_open_cap"
                    skipped_cap += 1
                else:
                    dec_id, dec_ref = _create_dedupe_decision_in_tx(
                        conn,
                        project_id=proj_id,
                        action_kind=action_kind,
                        canonical=canonical,
                        duplicates=others,
                        evidence=evidence,
                        actor=body.actor,
                    )
                    conn.execute(
                        """
                        INSERT INTO action_dedupe_sweep_decisions
                            (cluster_hash, project_id, decision_id, action_kind, canonical_item_id,
                             duplicate_item_ids_json, evidence_json, resolution, decided_at,
                             executed_at, ticket_hashes_json, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
                        ON CONFLICT(cluster_hash) DO UPDATE SET
                            decision_id = excluded.decision_id,
                            action_kind = excluded.action_kind,
                            canonical_item_id = excluded.canonical_item_id,
                            duplicate_item_ids_json = excluded.duplicate_item_ids_json,
                            evidence_json = excluded.evidence_json,
                            resolution = NULL,
                            decided_at = NULL,
                            executed_at = NULL,
                            ticket_hashes_json = excluded.ticket_hashes_json,
                            updated_at = excluded.updated_at
                        """,
                        (
                            chash,
                            proj_id or None,
                            dec_id,
                            action_kind,
                            canonical.item_id,
                            json.dumps([o.item_id for o in others], separators=(",", ":")),
                            json.dumps({"evidence": evidence, "max_score": max_score, "anchors": anchors}, ensure_ascii=False),
                            json.dumps(thashes, sort_keys=True, separators=(",", ":")),
                            now,
                            now,
                        ),
                    )
                    open_by_proj[proj_id] = open_by_proj.get(proj_id, 0) + 1
                    decisions_created += 1

            clusters_out.append(
                ActionDedupeSweepCluster(
                    cluster_hash=chash,
                    project_id=proj_id,
                    action_kind=action_kind,  # type: ignore[arg-type]
                    canonical_item_id=canonical.item_id,
                    canonical_ref=canonical.ref,
                    duplicate_item_ids=[o.item_id for o in others],
                    duplicate_refs=[o.ref or o.item_id for o in others],
                    max_score=round(max_score, 4),
                    shared_anchors=anchors,
                    evidence=evidence,
                    decision_id=dec_id,
                    decision_ref=dec_ref,
                    skipped_reason=skip_reason,
                )
            )
        total_open_dedupe = sum(open_by_proj.values())
        _record_last_sweep_run_in_tx(conn, now_ms=run_now_ms)

    return ActionDedupeSweepResult(
        mode=mode,  # type: ignore[arg-type]
        scanned_count=len(open_tickets),
        clusters_found=len(raw_proposals),
        decisions_created=decisions_created,
        open_dedupe_decisions=total_open_dedupe,
        skipped_decided=skipped_decided,
        skipped_open=skipped_open,
        skipped_cap=skipped_cap,
        clusters=clusters_out,
    )


def _read_schedule_row(conn: sqlite3.Connection) -> ActionDedupeSweepSchedule:
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_meta'").fetchone() is None:
        return ActionDedupeSweepSchedule()
    row = conn.execute(
        "SELECT value FROM board_meta WHERE key = ?",
        (SWEEP_SCHEDULE_META_KEY,),
    ).fetchone()
    if row is None or not row[0]:
        return ActionDedupeSweepSchedule()
    try:
        raw = json.loads(str(row[0]))
        if isinstance(raw, dict):
            return ActionDedupeSweepSchedule(
                paused=bool(raw.get("paused", True)),
                interval_secs=max(3600, int(raw.get("interval_secs") or WEEKLY_SWEEP_INTERVAL_SECS)),
                max_open=max(1, min(20, int(raw.get("max_open") or DEFAULT_MAX_OPEN_DECISIONS))),
                last_run_at_ms=int(raw["last_run_at_ms"]) if isinstance(raw.get("last_run_at_ms"), int) else None,
                next_run_at_ms=int(raw["next_run_at_ms"]) if isinstance(raw.get("next_run_at_ms"), int) else None,
                updated_by=str(raw.get("updated_by") or "default"),
                updated_at_ms=int(raw["updated_at_ms"]) if isinstance(raw.get("updated_at_ms"), int) else None,
            )
    except Exception:
        pass
    return ActionDedupeSweepSchedule()


def _write_schedule_in_tx(conn: sqlite3.Connection, sched: ActionDedupeSweepSchedule, now_s: float) -> None:
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_meta'").fetchone() is None:
        return
    conn.execute(
        """
        INSERT INTO board_meta (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at
        """,
        (SWEEP_SCHEDULE_META_KEY, json.dumps(sched.model_dump(), separators=(",", ":")), now_s),
    )


def _record_last_sweep_run_in_tx(conn: sqlite3.Connection, *, now_ms: int) -> None:
    sched = _read_schedule_row(conn)
    next_ms = None if sched.paused else now_ms + sched.interval_secs * 1000
    updated = sched.model_copy(update={"last_run_at_ms": now_ms, "next_run_at_ms": next_ms})
    _write_schedule_in_tx(conn, updated, float(now_ms) / 1000.0)


def get_dedupe_sweep_schedule_sync() -> ActionDedupeSweepSchedule:
    from lens.domains.projects.action_items import _read_connection, _snapshot

    with _read_connection() as conn, _snapshot(conn):
        return _read_schedule_row(conn)


def set_dedupe_sweep_schedule_sync(
    body: ActionDedupeSweepScheduleSetArgs,
    *,
    now_ms: int | None = None,
) -> ActionDedupeSweepSchedule:
    from lens.domains.projects.action_items import _write_transaction

    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    with _write_transaction() as conn:
        current = _read_schedule_row(conn)
        interval_secs = (
            max(3600, int(body.interval_secs))
            if body.interval_secs is not None
            else current.interval_secs
        )
        max_open = (
            max(1, min(20, int(body.max_open)))
            if body.max_open is not None
            else current.max_open
        )
        if body.paused:
            next_run = None
        else:
            if current.last_run_at_ms is not None:
                next_run = max(ts_ms + 60_000, current.last_run_at_ms + interval_secs * 1000)
            else:
                next_run = ts_ms + interval_secs * 1000
        updated = ActionDedupeSweepSchedule(
            paused=bool(body.paused),
            interval_secs=interval_secs,
            max_open=max_open,
            last_run_at_ms=current.last_run_at_ms,
            next_run_at_ms=next_run,
            updated_by=str(body.actor or "user").strip()[:120] or "user",
            updated_at_ms=ts_ms,
        )
        _write_schedule_in_tx(conn, updated, float(ts_ms) / 1000.0)
        return updated


def maybe_run_scheduled_dedupe_sweep(*, now_ms: int | None = None) -> dict[str, Any]:
    """Scheduler hook for the weekly duplicate sweep; no-op while paused (default)."""
    ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    sched = get_dedupe_sweep_schedule_sync()
    if sched.paused:
        return {"ran": False, "reason": "paused"}
    if sched.next_run_at_ms is not None and ts_ms < sched.next_run_at_ms:
        return {"ran": False, "reason": "not_due", "nextRunAtMs": sched.next_run_at_ms}
    result = _run_dedupe_sweep_sync(
        ActionDedupeSweepArgs(
            project_id=None,
            dry_run=False,
            max_open=sched.max_open,
            actor="weekly-dedupe-sweep",
        ),
        now_ms=ts_ms,
    )
    return {
        "ran": True,
        "scanned": result.scanned_count,
        "clustersFound": result.clusters_found,
        "decisionsCreated": result.decisions_created,
    }


async def action_dedupe_sweep_impl(
    body: ActionDedupeSweepArgs,
    app_handle: "AppHandle",
) -> ActionDedupeSweepResult:
    from lens.stores.blocking import run_blocking

    return await run_blocking(_run_dedupe_sweep_sync, body)


async def action_dedupe_sweep_schedule_get_impl(
    app_handle: "AppHandle",
) -> ActionDedupeSweepSchedule:
    from lens.stores.blocking import run_blocking

    return await run_blocking(get_dedupe_sweep_schedule_sync)


async def action_dedupe_sweep_schedule_set_impl(
    body: ActionDedupeSweepScheduleSetArgs,
    app_handle: "AppHandle",
) -> ActionDedupeSweepSchedule:
    from lens.stores.blocking import run_blocking

    return await run_blocking(set_dedupe_sweep_schedule_sync, body)
