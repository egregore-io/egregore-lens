"""Canonical project scope resolution and legacy name-in-project_id repair (T-1879).

Callers (older CLI builds, direct IPC/MCP callers, or legacy tickets) can pass
a project display name like ``"Nexus"`` where a canonical ``projects.id`` UUID
is expected. Resolving unambiguous project names to their canonical ``id`` at
read, write, and column-scope boundaries eliminates ``project not found``
errors while rejecting ambiguous or unknown inputs before persisting and
emitting structured telemetry after commit.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass
from typing import Any, Literal

from lens.trace_context import emit_lens_nexus_event

logger = logging.getLogger(__name__)

DEFAULT_REPAIR_BATCH_SIZE = 200

ScopeStatus = Literal["empty", "id", "name", "ambiguous", "not_found", "no_table"]


@dataclass(frozen=True)
class ProjectScopeResolution:
    status: ScopeStatus
    canonical_id: str | None = None
    canonical_name: str | None = None
    candidate_ids: tuple[str, ...] = ()

    @property
    def resolved_by_name(self) -> bool:
        return self.status == "name"


def load_project_scope_maps(conn: Any) -> tuple[set[str], dict[str, tuple[str, str]]]:
    """Return ``(valid_ids, unique_lower_name_to_id_and_name)`` from ``projects``.

    When multiple projects share a case-insensitive name, an unambiguous single
    ``status = 'active'`` project wins; otherwise the name is omitted as ambiguous.
    """
    try:
        rows = conn.execute("SELECT id, name, status FROM projects").fetchall()
    except sqlite3.OperationalError:
        return set(), {}

    valid_ids: set[str] = set()
    by_name: dict[str, list[tuple[str, str, str]]] = {}
    for row in rows:
        pid = str(row[0] or "").strip()
        pname = str(row[1] or "").strip()
        status = str(row[2] or "active").strip().lower()
        if not pid:
            continue
        valid_ids.add(pid)
        if pname:
            by_name.setdefault(pname.lower(), []).append((pid, pname, status))

    unique_by_name: dict[str, tuple[str, str]] = {}
    for key, matches in by_name.items():
        if len(matches) == 1:
            unique_by_name[key] = (matches[0][0], matches[0][1])
            continue
        active = [m for m in matches if m[2] == "active"]
        if len(active) == 1:
            unique_by_name[key] = (active[0][0], active[0][1])
    return valid_ids, unique_by_name


def resolve_project_scope_detailed(conn: Any, raw_value: Any) -> ProjectScopeResolution:
    """Resolve a project scope string against ``projects``, distinguishing
    exact id match, unambiguous name match, ambiguous name, and not found."""
    if not isinstance(raw_value, str):
        return ProjectScopeResolution(status="empty", canonical_id="")
    scope = raw_value.strip()
    if not scope:
        return ProjectScopeResolution(status="empty", canonical_id="")
    try:
        exact = conn.execute(
            "SELECT id, name FROM projects WHERE id = ?",
            (scope,),
        ).fetchone()
    except sqlite3.OperationalError:
        return ProjectScopeResolution(status="no_table")
    if exact is not None:
        return ProjectScopeResolution(
            status="id",
            canonical_id=str(exact[0]),
            canonical_name=str(exact[1] or ""),
        )

    try:
        matches = conn.execute(
            "SELECT id, name, status FROM projects WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))",
            (scope,),
        ).fetchall()
    except sqlite3.OperationalError:
        return ProjectScopeResolution(status="no_table")
    if len(matches) == 1:
        return ProjectScopeResolution(
            status="name",
            canonical_id=str(matches[0][0]),
            canonical_name=str(matches[0][1] or ""),
        )
    if len(matches) > 1:
        active = [r for r in matches if str(r[2] or "active").strip().lower() == "active"]
        if len(active) == 1:
            return ProjectScopeResolution(
                status="name",
                canonical_id=str(active[0][0]),
                canonical_name=str(active[0][1] or ""),
            )
        cand_ids = tuple(str(r[0]) for r in (active if len(active) > 1 else matches))
        return ProjectScopeResolution(status="ambiguous", candidate_ids=cand_ids)
    return ProjectScopeResolution(status="not_found")


def resolve_project_scope_in_conn(
    conn: Any,
    raw_value: Any,
) -> tuple[str | None, str | None, bool]:
    """Resolve a project scope string against ``projects``.

    Returns ``(canonical_id, canonical_name, resolved_by_name)``:
    - ``("", None, False)`` for empty/unscoped input.
    - ``(id, name, False)`` for an exact ``projects.id`` match.
    - ``(id, name, True)`` for an unambiguous case-insensitive ``projects.name`` match.
    - ``(None, None, False)`` when unknown or ambiguous.
    """
    res = resolve_project_scope_detailed(conn, raw_value)
    if res.status == "empty":
        return "", None, False
    if res.status in ("id", "name"):
        return res.canonical_id, res.canonical_name, res.resolved_by_name
    return None, None, False


def _table_columns(conn: Any, table: str) -> set[str]:
    try:
        return {str(r[1]) for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    except sqlite3.OperationalError:
        return set()


def _parse_valid_item_json(raw_json: Any) -> tuple[bool, dict[str, Any] | None]:
    """Return ``(is_valid, parsed_dict_or_none)``.

    Non-empty strings that fail ``json.loads`` or decode to a non-dict are
    reported as ``(False, None)`` so repair preserves corrupt records untouched.
    """
    if raw_json is None or raw_json == "":
        return True, None
    if not isinstance(raw_json, str):
        return False, None
    try:
        parsed = json.loads(raw_json)
    except Exception:
        return False, None
    if not isinstance(parsed, dict):
        return False, None
    return True, parsed


def _rewrite_item_json_project(
    raw_json: Any,
    canonical_id: str,
    canonical_name: str,
) -> tuple[bool, str | None]:
    """Return ``(ok, updated_json_or_none)``.

    ``ok=False`` indicates malformed JSON that must be preserved untouched.
    ``ok=True, updated=None`` means the source was empty/null (no JSON rewrite).
    """
    is_valid, payload = _parse_valid_item_json(raw_json)
    if not is_valid:
        return False, None
    if payload is None:
        return True, None
    updated = dict(payload)
    updated["egregoreProjectId"] = canonical_id
    if canonical_name:
        updated["project"] = canonical_name
    return True, json.dumps(updated, separators=(",", ":"), sort_keys=True)


def repair_named_project_ids_in_conn(
    conn: Any,
    *,
    batch_size: int = DEFAULT_REPAIR_BATCH_SIZE,
) -> dict[str, int]:
    """Repair legacy rows in ``action_items`` and ``board_items`` whose
    ``project_id`` stores an unambiguous project display name instead of a
    canonical ``projects.id`` (T-1879).

    Properties:
    - Scans candidates in bounded ``batch_size`` pages filtered in SQL to only
      unmatched named ``project_id`` values (never reads valid rows under lock).
    - When ``conn`` is not already in a transaction, candidate discovery runs
      OUTSIDE ``BEGIN IMMEDIATE``; each small dirty batch revalidates and writes
      inside a short transaction, updating valid ``action_items`` and
      ``board_items`` mirrors (both ``project_id`` and ``item_json``) together.
    - Preserves malformed JSON records untouched and logs them after commit.
    - Stages ``board_lane`` canonical item updates (including ``last_seq``)
      inside each write transaction and calls ``board_lane.committed()`` plus
      structured telemetry strictly AFTER ``COMMIT`` (never before commit or
      on rollback).
    """
    from lens.domains.projects import board_lane

    cap = max(1, int(batch_size))
    valid_ids, name_map = load_project_scope_maps(conn)
    if not name_map:
        return {"action_items": 0, "board_items": 0, "malformed_skipped": 0}

    outer_tx = bool(getattr(conn, "in_transaction", False))
    action_cols = _table_columns(conn, "action_items")
    board_cols = _table_columns(conn, "board_items")
    has_action = "id" in action_cols and "project_id" in action_cols
    has_action_json = "item_json" in action_cols
    has_board = "id" in board_cols and "project_id" in board_cols
    has_board_json = "item_json" in board_cols

    name_keys = sorted(name_map.keys())
    placeholders = ", ".join("?" for _ in name_keys)

    repaired_action = 0
    repaired_board = 0
    malformed_records: list[dict[str, str]] = []
    repaired_names: set[str] = set()
    repaired_item_ids: set[str] = set()

    def _commit_write_batch(fn: Any) -> tuple[int, int, list[str]]:
        if outer_tx:
            return fn()
        conn.execute("BEGIN IMMEDIATE")
        try:
            a_cnt, b_cnt, staged_ids = fn()
            conn.commit()
        except BaseException:
            if getattr(conn, "in_transaction", False):
                conn.rollback()
            board_lane.discard()
            raise
        if staged_ids:
            board_lane.committed()
        return a_cnt, b_cnt, staged_ids

    # 1. Scan & repair action_items in bounded batches, updating matching valid board_items mirrors together.
    if has_action:
        last_rowid: int | None = None
        select_action_json = "a.item_json" if has_action_json else "NULL"
        while True:
            try:
                rows = conn.execute(
                    f"""
                    SELECT a.rowid, a.id, a.project_id, {select_action_json}
                    FROM action_items a
                    WHERE (? IS NULL OR a.rowid > ?)
                      AND a.project_id IS NOT NULL
                      AND a.project_id != ''
                      AND a.project_id NOT IN (SELECT id FROM projects)
                      AND LOWER(TRIM(a.project_id)) IN ({placeholders})
                    ORDER BY a.rowid ASC
                    LIMIT ?
                    """,
                    (last_rowid, last_rowid, *name_keys, cap),
                ).fetchall()
            except sqlite3.OperationalError:
                break
            if not rows:
                break
            last_rowid = int(rows[-1][0])

            # Prepare valid updates outside the write lock; preserve malformed rows untouched.
            batch_items: list[tuple[Any, str, str, str, Any, str | None]] = []
            for _rid, raw_id, raw_pid_val, raw_json in rows:
                raw_pid = str(raw_pid_val or "").strip()
                if not raw_pid or raw_pid in valid_ids:
                    continue
                matched = name_map.get(raw_pid.lower())
                if matched is None:
                    continue
                canonical_id, canonical_name = matched
                ok_json, new_json = _rewrite_item_json_project(raw_json, canonical_id, canonical_name)
                if not ok_json:
                    malformed_records.append({"table": "action_items", "id": str(raw_id), "raw_project_id": raw_pid})
                    continue
                batch_items.append((raw_id, raw_pid, canonical_id, canonical_name, raw_json, new_json))

            if not batch_items:
                continue

            def _apply_action_batch(
                _batch: list[tuple[Any, str, str, str, Any, str | None]] = batch_items,
            ) -> tuple[int, int, list[str]]:
                a_applied = 0
                b_applied = 0
                staged: list[str] = []
                # Revalidate project name -> canonical ID mapping UNDER the write lock
                # so a project created/renamed/made ambiguous since the scan is skipped.
                tx_valid_ids, tx_name_map = load_project_scope_maps(conn)
                for raw_id, raw_pid, canonical_id, canonical_name, orig_json, new_json in _batch:
                    if raw_pid in tx_valid_ids or tx_name_map.get(raw_pid.lower()) != (canonical_id, canonical_name):
                        continue
                    # Revalidate inside the write transaction before mutating.
                    cur_row = conn.execute(
                        f"SELECT project_id, {'item_json' if has_action_json else 'NULL'} FROM action_items WHERE id = ?",
                        (raw_id,),
                    ).fetchone()
                    if cur_row is None or str(cur_row[0] or "").strip() != raw_pid:
                        continue
                    if has_action_json and cur_row[1] != orig_json:
                        ok2, new_json = _rewrite_item_json_project(cur_row[1], canonical_id, canonical_name)
                        if not ok2:
                            malformed_records.append({"table": "action_items", "id": str(raw_id), "raw_project_id": raw_pid})
                            continue
                    if has_action_json and new_json is not None:
                        cur = conn.execute(
                            "UPDATE action_items SET project_id = ?, item_json = ? WHERE id = ? AND project_id = ?",
                            (canonical_id, new_json, raw_id, cur_row[0]),
                        )
                    else:
                        cur = conn.execute(
                            "UPDATE action_items SET project_id = ? WHERE id = ? AND project_id = ?",
                            (canonical_id, raw_id, cur_row[0]),
                        )
                    if cur.rowcount > 0:
                        a_applied += 1
                        repaired_names.add(raw_pid)
                        repaired_item_ids.add(str(raw_id))
                        # Update matching board_items mirror atomically in the same transaction.
                        if has_board:
                            b_row = conn.execute(
                                f"SELECT project_id, {'item_json' if has_board_json else 'NULL'} FROM board_items WHERE id = ?",
                                (raw_id,),
                            ).fetchone()
                            if b_row is not None:
                                b_pid = str(b_row[0] or "").strip()
                                b_needs = b_pid == raw_pid or b_pid != canonical_id
                                b_ok, b_new_json = (
                                    _rewrite_item_json_project(b_row[1], canonical_id, canonical_name)
                                    if has_board_json
                                    else (True, None)
                                )
                                if not b_ok:
                                    malformed_records.append({"table": "board_items", "id": str(raw_id), "raw_project_id": b_pid})
                                elif b_needs or (b_new_json is not None and b_new_json != b_row[1]):
                                    if has_board_json and b_new_json is not None:
                                        bcur = conn.execute(
                                            "UPDATE board_items SET project_id = ?, item_json = ? WHERE id = ?",
                                            (canonical_id, b_new_json, raw_id),
                                        )
                                    else:
                                        bcur = conn.execute(
                                            "UPDATE board_items SET project_id = ? WHERE id = ?",
                                            (canonical_id, raw_id),
                                        )
                                    if bcur.rowcount > 0:
                                        b_applied += 1
                        board_lane.stage(
                            conn,
                            "item",
                            str(raw_id),
                            {"id": str(raw_id), "updated": True},
                        )
                        staged.append(str(raw_id))
                return a_applied, b_applied, staged

            a_cnt, b_cnt, _staged = _commit_write_batch(_apply_action_batch)
            repaired_action += a_cnt
            repaired_board += b_cnt

    # 2. Scan & repair any remaining board_items rows (e.g. board-only rows or where action_items row was malformed).
    if has_board:
        last_rowid = None
        select_board_json = "b.item_json" if has_board_json else "NULL"
        while True:
            try:
                rows = conn.execute(
                    f"""
                    SELECT b.rowid, b.id, b.project_id, {select_board_json}
                    FROM board_items b
                    WHERE (? IS NULL OR b.rowid > ?)
                      AND b.project_id IS NOT NULL
                      AND b.project_id != ''
                      AND b.project_id NOT IN (SELECT id FROM projects)
                      AND LOWER(TRIM(b.project_id)) IN ({placeholders})
                    ORDER BY b.rowid ASC
                    LIMIT ?
                    """,
                    (last_rowid, last_rowid, *name_keys, cap),
                ).fetchall()
            except sqlite3.OperationalError:
                break
            if not rows:
                break
            last_rowid = int(rows[-1][0])

            board_batch: list[tuple[Any, str, str, str, Any, str | None]] = []
            for _rid, raw_id, raw_pid_val, raw_json in rows:
                raw_pid = str(raw_pid_val or "").strip()
                if not raw_pid or raw_pid in valid_ids:
                    continue
                matched = name_map.get(raw_pid.lower())
                if matched is None:
                    continue
                canonical_id, canonical_name = matched
                ok_json, new_json = (
                    _rewrite_item_json_project(raw_json, canonical_id, canonical_name)
                    if has_board_json
                    else (True, None)
                )
                if not ok_json:
                    malformed_records.append({"table": "board_items", "id": str(raw_id), "raw_project_id": raw_pid})
                    continue
                board_batch.append((raw_id, raw_pid, canonical_id, canonical_name, raw_json, new_json))

            if not board_batch:
                continue

            def _apply_board_batch(
                _batch: list[tuple[Any, str, str, str, Any, str | None]] = board_batch,
            ) -> tuple[int, int, list[str]]:
                b_applied = 0
                staged: list[str] = []
                tx_valid_ids, tx_name_map = load_project_scope_maps(conn)
                for raw_id, raw_pid, canonical_id, canonical_name, orig_json, new_json in _batch:
                    if raw_pid in tx_valid_ids or tx_name_map.get(raw_pid.lower()) != (canonical_id, canonical_name):
                        continue
                    cur_row = conn.execute(
                        f"SELECT project_id, {'item_json' if has_board_json else 'NULL'} FROM board_items WHERE id = ?",
                        (raw_id,),
                    ).fetchone()
                    if cur_row is None or str(cur_row[0] or "").strip() != raw_pid:
                        continue
                    if has_board_json and cur_row[1] != orig_json:
                        ok2, new_json = _rewrite_item_json_project(cur_row[1], canonical_id, canonical_name)
                        if not ok2:
                            malformed_records.append({"table": "board_items", "id": str(raw_id), "raw_project_id": raw_pid})
                            continue
                    if has_board_json and new_json is not None:
                        cur = conn.execute(
                            "UPDATE board_items SET project_id = ?, item_json = ? WHERE id = ? AND project_id = ?",
                            (canonical_id, new_json, raw_id, cur_row[0]),
                        )
                    else:
                        cur = conn.execute(
                            "UPDATE board_items SET project_id = ? WHERE id = ? AND project_id = ?",
                            (canonical_id, raw_id, cur_row[0]),
                        )
                    if cur.rowcount > 0:
                        b_applied += 1
                        repaired_names.add(raw_pid)
                        if str(raw_id) not in repaired_item_ids:
                            repaired_item_ids.add(str(raw_id))
                            board_lane.stage(
                                conn,
                                "item",
                                str(raw_id),
                                {"id": str(raw_id), "updated": True},
                            )
                            staged.append(str(raw_id))
                return 0, b_applied, staged

            _a_cnt, b_cnt, _staged = _commit_write_batch(_apply_board_batch)
            repaired_board += b_cnt

    # Emit structured logs strictly AFTER commit (never inside an uncommitted outer tx).
    if not outer_tx:
        if malformed_records:
            emit_lens_nexus_event(
                component="lens.projects.action_items",
                event="action_items.named_project_id_malformed_json",
                level="warn",
                outcome="skipped",
                summary=f"Preserved {len(malformed_records)} malformed JSON row(s) during project_id repair",
                data={"count": len(malformed_records), "records": malformed_records[:25]},
            )
        if repaired_action or repaired_board:
            emit_lens_nexus_event(
                component="lens.projects.action_items",
                event="action_items.named_project_ids_repaired",
                level="info",
                outcome="ok",
                summary=(
                    f"Repaired named project_id values to canonical project IDs "
                    f"(action_items={repaired_action}, board_items={repaired_board})"
                ),
                data={
                    "action_items_repaired": repaired_action,
                    "board_items_repaired": repaired_board,
                    "malformed_skipped": len(malformed_records),
                    "repaired_names": sorted(repaired_names),
                },
            )
    return {
        "action_items": repaired_action,
        "board_items": repaired_board,
        "malformed_skipped": len(malformed_records),
    }
