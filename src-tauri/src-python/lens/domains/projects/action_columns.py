"""Action Board column administration (C37 "Columns").

Column administration is its own door: these verbs, used by the board UI.
Ticket verbs may set a ticket's column; they never add, rename, reorder,
recolour, delete or re-kind columns.

- A scope is a project id (must exist) or ``""`` (tickets with no project).
- A scope with no stored rows reads the seven built-ins; the first write
  stores them and the scope's fallback in the same transaction.
- Every check runs inside the write transaction; any refusal writes nothing
  and emits nothing. Each write stages its change on
  ``lens.action-board/items`` inside its own transaction (T-1170 B3) with
  ``{kind: "column", change, projectScope, columnId?, ...}`` (C38); tickets
  the write rewrote carry the event's seq as their ``last_seq``.
- Deleting a column moves its tickets, atomically, to a validated column of
  the same scope; the fallback cannot be deleted. Re-kinding a column, or
  moving tickets into a column of another kind, applies the completion rule
  (entering done stamps, leaving clears; dropped is not done). The fallback
  is always of kind ``not_started``.
"""
from __future__ import annotations

import time
import uuid
from typing import TYPE_CHECKING, Any

from lens.domains.comments import lifecycle
from lens.domains.projects import board_lane
from lens.stores.comment_lifecycle import TASK_TERMINAL_KINDS
from lens.domains.projects.action_board_rules import single_line_text
from lens.domains.projects.action_column_rules import (
    BUILT_IN_COLUMNS,
    COLUMN_COLOURS,
    COLUMN_KINDS,
    COLUMN_NAME_MAX,
    DEFAULT_FALLBACK,
    MAX_COLUMNS_PER_SCOPE,
    ColumnsCache,
    ScopeColumns,
    completion_after,
    read_scope_columns,
)
from lens.domains.projects.action_items import (
    _patch_stored_item,
    _stored_payload,
    _read_connection,
    _snapshot,
    _write_transaction,
)
from lens.domains.projects.project_scope import resolve_project_scope_in_conn
from lens.trace_context import emit_lens_nexus_event
from lens.schemas import (
    ActionColumn,
    ActionColumnCreateArgs,
    ActionColumnDeleteArgs,
    ActionColumnFallbackArgs,
    ActionColumnsListArgs,
    ActionColumnsReorderArgs,
    ActionColumnsResult,
    ActionColumnUpdateArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle



def _result(scope: ScopeColumns) -> ActionColumnsResult:
    return ActionColumnsResult(
        project_scope=scope.scope,
        columns=[
            ActionColumn(
                id=column.id,
                project_scope=scope.scope,
                name=column.name,
                kind=column.kind,
                colour=column.colour,
                position=index,
                counts_in_metrics=column.counts,
            )
            for index, column in enumerate(scope.columns)
        ],
        fallback_id=scope.fallback_id,
    )


def _scope_arg(conn: Any, value: Any) -> str:
    scope = value.strip() if isinstance(value, str) else ""
    if not scope:
        return ""
    canonical_id, project_name, resolved_by_name = resolve_project_scope_in_conn(conn, scope)
    if canonical_id is None:
        emit_lens_nexus_event(
            component="lens.projects.action_columns",
            event="action_columns.scope_not_found",
            level="warn",
            outcome="refused",
            summary=f"action_columns scope not found: {scope}",
            data={"requested_scope": scope},
        )
        raise RuntimeError(f"project not found: {scope}")
    if resolved_by_name:
        emit_lens_nexus_event(
            component="lens.projects.action_columns",
            event="action_columns.scope_resolved_by_name",
            level="warn",
            outcome="resolved",
            summary=f"Resolved action_columns project_scope name {scope!r} to project id {canonical_id}",
            data={
                "requested_scope": scope,
                "resolved_project_id": canonical_id,
                "project_name": project_name or "",
            },
        )
    return canonical_id


def _name(value: Any) -> str:
    return single_line_text(value, "column name", max_len=COLUMN_NAME_MAX, required=True)


def _kind(value: Any) -> str:
    if value not in COLUMN_KINDS:
        raise RuntimeError(f"invalid column kind {value!r}; choose one of: {', '.join(COLUMN_KINDS)}")
    return str(value)


def _colour(value: Any) -> str:
    if value not in COLUMN_COLOURS:
        raise RuntimeError(f"invalid column colour {value!r}; choose one of: {', '.join(c for c in COLUMN_COLOURS if c)}")
    return str(value)


def _materialise(conn: Any, scope: ScopeColumns, now_s: float) -> None:
    """Store the built-ins (and the fallback) for a scope that has none yet."""
    if scope.stored:
        return
    for index, (column_id, name, kind) in enumerate(BUILT_IN_COLUMNS):
        conn.execute(
            """
            INSERT INTO action_columns (project_scope, id, name, kind, colour, position, created_at, updated_at)
            VALUES (?, ?, ?, ?, '', ?, ?, ?)
            """,
            (scope.scope, column_id, name, kind, index, now_s, now_s),
        )
    conn.execute(
        "INSERT INTO action_column_scopes (project_scope, fallback_id, updated_at) VALUES (?, ?, ?)",
        (scope.scope, DEFAULT_FALLBACK, now_s),
    )


def _require_column(scope: ScopeColumns, column_id: Any) -> str:
    if not isinstance(column_id, str) or scope.get(column_id) is None:
        raise RuntimeError(f"column not found on this board: {column_id!r}")
    return column_id


def _scope_items(conn: Any, scope: str) -> list[Any]:
    return conn.execute(
        "SELECT item_json, id FROM action_items WHERE COALESCE(project_id, '') = ? ORDER BY id",
        (scope,),
    ).fetchall()


def _rewrite_items(conn: Any, before: ScopeColumns, after: ScopeColumns, moves: dict[str, str], now_ms: int,
                   closed: lifecycle.Closed) -> list[str]:
    """Move tickets reading as a key of ``moves`` to its value, and apply the
    completion rule to every ticket whose kind changed. Only the owned fields
    (status, completedAt, updatedAt) and their SQL mirrors are written; every
    other stored byte of the item is kept. A ticket that becomes done or
    dropped has its open discussions closed in the same write (``closed``).
    Returns the ids of the tickets written."""
    written: list[str] = []
    for row in _scope_items(conn, before.scope):
        payload = _stored_payload(row)
        stored = payload.get("status")
        served = before.serve(stored)
        old_kind = before.kind_of(served)
        target = moves.get(served)
        new_kind = after.kind_of(after.serve(target if target is not None else stored))
        if target is None and old_kind == new_kind:
            continue
        fields: dict[str, Any] = {
            "completedAt": completion_after(old_kind, new_kind, payload.get("completedAt"), None, now_ms),
            "updatedAt": now_ms,
        }
        if target is not None:
            fields["status"] = target
            # Its time in status restarts when the column it shows changes.
            if after.serve(target) != served:
                fields["statusChangedAt"] = now_ms
        _patch_stored_item(conn, str(row[1]), payload, fields)
        if old_kind != new_kind:
            was_terminal = old_kind in TASK_TERMINAL_KINDS
            lifecycle.close_for_subject(conn, "task", str(row[1]), was_terminal, closed)
        written.append(str(row[1]))
    return written


def _next_position(conn: Any, scope: str) -> int:
    """After the last column, whatever gaps earlier writes left."""
    (last,) = conn.execute("SELECT MAX(position) FROM action_columns WHERE project_scope = ?", (scope,)).fetchone()
    return 0 if last is None else int(last) + 1


def _compact_positions(conn: Any, scope: str, now_s: float) -> None:
    """Positions 0..n-1 in the current order (after a delete)."""
    rows = conn.execute("SELECT id FROM action_columns WHERE project_scope = ? ORDER BY position, id", (scope,)).fetchall()
    for index, (column_id,) in enumerate(rows):
        conn.execute(
            "UPDATE action_columns SET position = ?, updated_at = ? WHERE project_scope = ? AND id = ? AND position != ?",
            (index, now_s, scope, column_id, index),
        )


def _event(change: str, scope: str, **extra: Any) -> dict[str, Any]:
    return {"kind": "column", "change": change, "projectScope": scope, **extra}


def _stamp_items(conn: Any, seq: int | None, item_ids: list[str]) -> None:
    """Tickets rewritten by a column write carry that write's event seq."""
    if seq is not None and item_ids:
        conn.executemany("UPDATE action_items SET last_seq = ? WHERE id = ?", [(seq, item_id) for item_id in item_ids])


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------

async def action_columns_list_impl(body: ActionColumnsListArgs, app_handle: "AppHandle") -> ActionColumnsResult:
    # The list and its fallback come from one snapshot: a write between the two
    # reads can never serve a fallback missing from the list.
    with _read_connection() as conn, _snapshot(conn):
        scope = _scope_arg(conn, body.project_scope)
        return _result(read_scope_columns(conn, scope))


async def action_column_create_impl(body: ActionColumnCreateArgs, app_handle: "AppHandle") -> ActionColumnsResult:
    """Append a column at the end of its scope's order."""
    name, kind, colour = _name(body.name), _kind(body.kind), _colour(body.colour)
    now_s = time.time()
    column_id = f"col_{uuid.uuid4().hex[:12]}"
    with _write_transaction() as conn:
        scope_id = _scope_arg(conn, body.project_scope)
        scope = read_scope_columns(conn, scope_id)
        if len(scope.columns) >= MAX_COLUMNS_PER_SCOPE:
            raise RuntimeError(f"a board has at most {MAX_COLUMNS_PER_SCOPE} columns")
        _materialise(conn, scope, now_s)
        conn.execute(
            """
            INSERT INTO action_columns (
                project_scope, id, name, kind, colour, position, created_at, updated_at, counts_in_metrics
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                scope_id, column_id, name, kind, colour, _next_position(conn, scope_id), now_s, now_s,
                1 if body.counts_in_metrics else 0,
            ),
        )
        result = _result(read_scope_columns(conn, scope_id))
        board_lane.stage(conn, "column", f"{scope_id}|{column_id}", _event("created", scope_id, columnId=column_id))
    return result


async def action_column_update_impl(body: ActionColumnUpdateArgs, app_handle: "AppHandle") -> ActionColumnsResult:
    """Rename, recolour, re-kind or count/uncount a column (omitted fields unchanged)."""
    name = None if body.name is None else _name(body.name)
    kind = None if body.kind is None else _kind(body.kind)
    colour = None if body.colour is None else _colour(body.colour)
    now_s = time.time()
    with _write_transaction() as conn:
        scope_id = _scope_arg(conn, body.project_scope)
        before = read_scope_columns(conn, scope_id)
        column_id = _require_column(before, body.id)
        if kind is not None and kind != "not_started" and column_id == before.fallback_id:
            raise RuntimeError("the fallback column stays not started; make another column the fallback first")
        _materialise(conn, before, now_s)
        current = before.get(column_id)
        assert current is not None
        conn.execute(
            """
            UPDATE action_columns SET name = ?, kind = ?, colour = ?, counts_in_metrics = ?, updated_at = ?
            WHERE project_scope = ? AND id = ?
            """,
            (
                current.name if name is None else name,
                current.kind if kind is None else kind,
                current.colour if colour is None else colour,
                1 if (current.counts if body.counts_in_metrics is None else body.counts_in_metrics) else 0,
                now_s,
                scope_id,
                column_id,
            ),
        )
        after = read_scope_columns(conn, scope_id)
        closed = lifecycle.Closed()
        rewritten = _rewrite_items(conn, before, after, {}, int(now_s * 1000), closed) if kind not in (None, current.kind) else []
        result = _result(after)
        extra: dict[str, Any] = {"columnId": column_id}
        if body.counts_in_metrics is not None and body.counts_in_metrics != current.counts:
            extra["countsInMetrics"] = body.counts_in_metrics
        if rewritten:
            extra["rewrittenTaskCount"] = len(rewritten)
        _stamp_items(conn, board_lane.stage(conn, "column", f"{scope_id}|{column_id}", _event("updated", scope_id, **extra)), rewritten)
    lifecycle.announce(app_handle, closed)
    return result


async def action_columns_reorder_impl(body: ActionColumnsReorderArgs, app_handle: "AppHandle") -> ActionColumnsResult:
    """Every column of the scope exactly once, in the new order (anything else is refused)."""
    now_s = time.time()
    with _write_transaction() as conn:
        scope_id = _scope_arg(conn, body.project_scope)
        scope = read_scope_columns(conn, scope_id)
        if sorted(body.column_ids) != sorted(scope.ids()) or len(set(body.column_ids)) != len(body.column_ids):
            raise RuntimeError("a reorder names every column of the board exactly once")
        _materialise(conn, scope, now_s)
        for index, column_id in enumerate(body.column_ids):
            conn.execute(
                "UPDATE action_columns SET position = ?, updated_at = ? WHERE project_scope = ? AND id = ?",
                (index, now_s, scope_id, column_id),
            )
        result = _result(read_scope_columns(conn, scope_id))
        # One event for the scope's order; every column of the scope carries its seq.
        seq = board_lane.stage(conn, "column", f"order:{scope_id}",
                               _event("reordered", scope_id, columnIds=list(body.column_ids)))
        if seq is not None:
            conn.execute("UPDATE action_columns SET last_seq = ? WHERE project_scope = ?", (seq, scope_id))
    return result


async def action_column_delete_impl(body: ActionColumnDeleteArgs, app_handle: "AppHandle") -> ActionColumnsResult:
    """Delete a column, moving its tickets to ``destination_id`` in the same scope."""
    now_s = time.time()
    with _write_transaction() as conn:
        scope_id = _scope_arg(conn, body.project_scope)
        before = read_scope_columns(conn, scope_id)
        column_id = _require_column(before, body.id)
        if column_id == before.fallback_id:
            raise RuntimeError("the fallback column cannot be deleted; make another column the fallback first")
        destination = _require_column(before, body.destination_id)
        if destination == column_id:
            raise RuntimeError("a deleted column's tickets go to another column")
        _materialise(conn, before, now_s)
        conn.execute("DELETE FROM action_columns WHERE project_scope = ? AND id = ?", (scope_id, column_id))
        _compact_positions(conn, scope_id, now_s)
        after = read_scope_columns(conn, scope_id)
        closed = lifecycle.Closed()
        moved = _rewrite_items(conn, before, after, {column_id: destination}, int(now_s * 1000), closed)
        result = _result(after)
        seq = board_lane.stage(
            conn, "column", f"{scope_id}|{column_id}",
            _event("deleted", scope_id, columnId=column_id, destinationId=destination, movedTaskCount=len(moved)),
            deleted=True,
        )
        _stamp_items(conn, seq, moved)
    lifecycle.announce(app_handle, closed)
    return result


async def action_column_set_fallback_impl(body: ActionColumnFallbackArgs, app_handle: "AppHandle") -> ActionColumnsResult:
    """New tickets with no column go to this one; it must be of kind not started."""
    now_s = time.time()
    with _write_transaction() as conn:
        scope_id = _scope_arg(conn, body.project_scope)
        scope = read_scope_columns(conn, scope_id)
        column_id = _require_column(scope, body.id)
        if scope.kind_of(column_id) != "not_started":
            raise RuntimeError("the fallback column must be a not started column")
        _materialise(conn, scope, now_s)
        conn.execute(
            "UPDATE action_column_scopes SET fallback_id = ?, updated_at = ? WHERE project_scope = ?",
            (column_id, now_s, scope_id),
        )
        result = _result(read_scope_columns(conn, scope_id))
        board_lane.stage(conn, "column", f"{scope_id}|{column_id}", _event("fallback", scope_id, columnId=column_id))
    return result


__all__ = [
    "ColumnsCache",
    "action_column_create_impl",
    "action_column_delete_impl",
    "action_column_set_fallback_impl",
    "action_column_update_impl",
    "action_columns_list_impl",
    "action_columns_reorder_impl",
]
