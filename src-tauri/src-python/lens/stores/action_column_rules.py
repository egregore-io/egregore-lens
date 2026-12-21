"""Action Board column rules (C37 "Columns"), shared by the item and column writers.

Columns are project data keyed by ``(project_scope, id)``: the scope is a
project id, or ``""`` for tickets with no project. Lens reads a column's KIND
(``not_started``, ``active``, ``waiting``, ``review``, ``done``,
``dropped``), never its name. A scope with no stored rows reads the seven
built-ins below with fallback ``todo``.

A ticket's stored ``status`` is a column id of its scope and is never
rewritten silently: an unknown value, or a legacy alias, is SERVED as its
column (or the scope's fallback) and kept as stored until a write names a
column. Writes accept only the scope's own column ids (refused before any
normalisation, listing that scope's ids).

No imports from the item or column writers: both import this module.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

COLUMN_KINDS = ("not_started", "active", "waiting", "review", "done", "dropped")
# Design tokens the board paints with ("" = the column's default look).
COLUMN_COLOURS = ("", "red", "orange", "amber", "green", "blue", "indigo", "purple", "pink")
COLUMN_NAME_MAX = 64
MAX_COLUMNS_PER_SCOPE = 40

# id, name, kind: the default set, in board order. The kinds are pinned by tests.
BUILT_IN_COLUMNS: tuple[tuple[str, str, str], ...] = (
    ("backlog", "Backlog", "not_started"),
    ("todo", "Todo", "not_started"),
    ("in_progress", "In Progress", "active"),
    ("paused", "Paused", "waiting"),
    ("in_review", "In Review", "review"),
    ("ready", "Ready", "review"),
    ("blocked", "Blocked", "waiting"),
    ("done", "Done", "done"),
    ("cancelled", "Cancelled", "dropped"),
)
DEFAULT_FALLBACK = "todo"

OVERSIGHT_READY = "oversight_ready"

# Values older Lens versions stored; read as their column, never rewritten on read.
LEGACY_ALIASES = {
    "doing": "in_progress",
    "review": "in_review",
    "staged": "todo",
    "executing": "in_progress",
}


@dataclass(frozen=True)
class Column:
    id: str
    name: str
    kind: str
    colour: str
    position: int
    # Counted in metrics (board header, quick pills, scope counts, Overview,
    # reports). Off: its tickets stay on the board, counted nowhere.
    counts: bool = True


@dataclass(frozen=True)
class ScopeColumns:
    scope: str
    columns: tuple[Column, ...]
    fallback_id: str
    # False: the built-ins, read only (nothing stored for this scope yet).
    stored: bool

    def ids(self) -> list[str]:
        return [column.id for column in self.columns]

    def get(self, column_id: str) -> Column | None:
        for column in self.columns:
            if column.id == column_id:
                return column
        return None

    def kind_of(self, column_id: str) -> str:
        column = self.get(column_id)
        if column is None and column_id == OVERSIGHT_READY:
            column = self.get("ready")
        if column is not None:
            return column.kind
        fallback = self.get(self.fallback_id)
        return fallback.kind if fallback is not None else "not_started"

    def serve(self, stored: Any) -> str:
        """The column a stored value reads as: itself, its legacy column, or the fallback."""
        # Exact bytes: a known id or an explicit alias, never a trimmed or case-folded guess.
        raw = stored if isinstance(stored, str) else ""
        if self.get(raw) is not None or (raw == OVERSIGHT_READY and self.get("ready")):
            return raw
        aliased = LEGACY_ALIASES.get(raw)
        if aliased is not None and self.get(aliased) is not None:
            return aliased
        return self.fallback_id

    def resolves(self, stored: Any) -> bool:
        """The stored value reads as one of this scope's columns by itself (exact or legacy alias)."""
        raw = stored if isinstance(stored, str) else ""
        aliased = LEGACY_ALIASES.get(raw)
        if raw == OVERSIGHT_READY:
            return self.get(OVERSIGHT_READY) is not None or self.get("ready") is not None
        return self.get(raw) is not None or (aliased is not None and self.get(aliased) is not None)

    def require(self, requested: Any) -> str:
        """A column id a write names; anything else (unknown, foreign, an alias) is refused."""
        value = requested if isinstance(requested, str) else ""
        if value == OVERSIGHT_READY and self.get("ready"):
            return value
        if value and self.get(value) is not None:
            return value
        shown = repr(requested) if isinstance(requested, str) else "a non-text value"
        raise RuntimeError(
            f"unknown column {shown} for this board; choose one of: {', '.join(self.ids())}"
        )


def item_scope(item: dict[str, Any]) -> str:
    return str(item.get("egregoreProjectId") or "")


def _built_ins(scope: str) -> ScopeColumns:
    columns = tuple(
        Column(id=column_id, name=name, kind=kind, colour="", position=index)
        for index, (column_id, name, kind) in enumerate(BUILT_IN_COLUMNS)
    )
    return ScopeColumns(scope=scope, columns=columns, fallback_id=DEFAULT_FALLBACK, stored=False)


def read_scope_columns(conn: Any, scope: str) -> ScopeColumns:
    rows = conn.execute(
        """
        SELECT id, name, kind, colour, position, counts_in_metrics FROM action_columns
        WHERE project_scope = ? ORDER BY position, id
        """,
        (scope,),
    ).fetchall()
    if not rows:
        return _built_ins(scope)
    columns = tuple(
        Column(
            id=str(r[0]),
            name=str(r[1]),
            kind=str(r[2]), colour=str(r[3] or ""), position=int(r[4]),
            # NULL (every row from before the flag) is counted.
            counts=r[5] is None or bool(r[5]),
        )
        for r in rows
    )
    row = conn.execute(
        "SELECT fallback_id FROM action_column_scopes WHERE project_scope = ?",
        (scope,),
    ).fetchone()
    fallback = str(row[0]) if row is not None else DEFAULT_FALLBACK
    return ScopeColumns(scope=scope, columns=columns, fallback_id=fallback, stored=True)


class ColumnsCache:
    """Columns per scope, read once per connection use (one read or one write)."""

    def __init__(self, conn: Any) -> None:
        self._conn = conn
        self._scopes: dict[str, ScopeColumns] = {}

    def get(self, scope: str) -> ScopeColumns:
        if scope not in self._scopes:
            self._scopes[scope] = read_scope_columns(self._conn, scope)
        return self._scopes[scope]


def completion_after(
    old_kind: str | None,
    new_kind: str,
    previous_completed: Any,
    requested_completed: Any,
    now_ms: int,
) -> int | None:
    """``completedAt`` after a ticket's kind goes from ``old_kind`` to ``new_kind``.

    Entering ``done`` stamps it (a given time wins); staying in ``done``
    (two done columns, or an unrelated edit) keeps it; leaving ``done`` clears
    it. ``dropped`` is not done.
    """
    if new_kind != "done":
        return None
    if old_kind == "done" and isinstance(previous_completed, int):
        return previous_completed
    if isinstance(requested_completed, int) and requested_completed:
        return requested_completed
    return now_ms
