"""SQLite-backed display-shape broker.

PACT owns content and semantic truth. This store owns only the *display
skeleton* needed for fast, stable UI virtualization: row identity, row order,
row kind, hierarchy/collapse state, projection revision bookkeeping,
viewport/window selectors, and layout measurements keyed by layout context.

It must never store message text, tool arguments/results, markdown payloads,
reasoning text, scaffold content, or full projected row JSON. Mirror the boring
append/query discipline of `SessionEventStore`: persist the skeleton, query the
skeleton, never infer content here.
"""

from __future__ import annotations

import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any, Sequence


SCHEMA_VERSION = 1

# Bound how much layout memory we retain per session. App resize and density
# changes invalidate exact heights, so old contexts are pruned opportunistically.
DEFAULT_LAYOUT_CONTEXT_RETENTION = 12
DEFAULT_REVISION_RETENTION = 8

# Columns that may never hold content payloads. Used by tests to prove the
# broker stores ids/order/kinds only.
SHAPE_ROW_COLUMNS = (
    "session_id",
    "shape_revision",
    "row_id",
    "row_kind",
    "pact_node_id",
    "parent_row_id",
    "order_key",
    "depth",
    "collapsed",
    "hidden_by_row_id",
)


class DisplayShapeStore:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path

    def connect(self) -> sqlite3.Connection:
        from lens.plugin.data import open_relational_handle

        handle = open_relational_handle(
            owner_plugin="core",
            slug="display-shape",
            tables=("schema_meta", "display_shape_revision"),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            path_override=Path(self.db_path),
        )
        conn = handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level="",
            synchronous="NORMAL",
            journal_mode="WAL",
        )
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys=ON")
            self._migrate(conn)
        except BaseException:
            conn.close()
            raise
        return conn

    def _migrate(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS display_shape_revision (
                session_id TEXT NOT NULL,
                shape_revision TEXT NOT NULL,
                pact_head_id TEXT NOT NULL,
                pact_revision TEXT,
                indexed_at_ms INTEGER NOT NULL,
                row_count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, shape_revision)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_display_shape_revision_recent
            ON display_shape_revision (session_id, indexed_at_ms)
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS display_shape_rows (
                session_id TEXT NOT NULL,
                shape_revision TEXT NOT NULL,
                row_id TEXT NOT NULL,
                row_kind TEXT NOT NULL,
                pact_node_id TEXT,
                parent_row_id TEXT,
                order_key TEXT NOT NULL,
                depth INTEGER NOT NULL DEFAULT 0,
                collapsed INTEGER NOT NULL DEFAULT 0,
                hidden_by_row_id TEXT,
                PRIMARY KEY (session_id, shape_revision, row_id)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_display_shape_rows_order
            ON display_shape_rows (session_id, shape_revision, order_key)
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_display_shape_rows_node
            ON display_shape_rows (session_id, shape_revision, pact_node_id)
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS display_shape_windows (
                session_id TEXT NOT NULL,
                shape_revision TEXT NOT NULL,
                window_id TEXT NOT NULL,
                start_order_key TEXT NOT NULL,
                end_order_key TEXT NOT NULL,
                padded_start_order_key TEXT NOT NULL,
                padded_end_order_key TEXT NOT NULL,
                pact_viewport_selector TEXT NOT NULL,
                row_count INTEGER NOT NULL DEFAULT 0,
                padded_row_count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, shape_revision, window_id)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_display_shape_windows_bounds
            ON display_shape_windows (session_id, shape_revision, start_order_key, end_order_key)
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS display_layout_memory (
                session_id TEXT NOT NULL,
                row_id TEXT NOT NULL,
                row_kind TEXT NOT NULL,
                layout_context_key TEXT NOT NULL,
                measured_width INTEGER NOT NULL,
                measured_height INTEGER NOT NULL,
                measured_at_ms INTEGER NOT NULL,
                PRIMARY KEY (session_id, row_id, layout_context_key)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_display_layout_memory_session
            ON display_layout_memory (session_id, layout_context_key)
            """
        )
        conn.execute(
            """
            INSERT INTO schema_meta (key, value)
            VALUES ('display_shape_schema_version', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (str(SCHEMA_VERSION),),
        )

    # -- shape indexing -----------------------------------------------------

    def index_shape(
        self,
        *,
        session_id: str,
        shape_revision: str,
        pact_head_id: str,
        rows: Sequence[dict[str, Any]],
        pact_revision: str | None = None,
        indexed_at_ms: int | None = None,
        force: bool = False,
        retain_revisions: int = DEFAULT_REVISION_RETENTION,
    ) -> dict[str, Any]:
        """Write the display skeleton for a revision. Idempotent by revision.

        `shape_revision` is content-addressed, so an unchanged PACT head
        re-indexes to the same revision; that case is a cheap no-op unless
        `force` is set.
        """

        if not session_id:
            raise ValueError("session_id is required")
        if not shape_revision:
            raise ValueError("shape_revision is required")
        ts = indexed_at_ms or int(time.time() * 1000)
        row_count = len(rows)

        with closing(self.connect()) as conn, conn:
            existing = conn.execute(
                """
                SELECT row_count FROM display_shape_revision
                WHERE session_id = ? AND shape_revision = ?
                """,
                (session_id, shape_revision),
            ).fetchone()
            reused = existing is not None and not force

            if reused:
                self._prune_revisions(conn, session_id, retain_revisions)
                return {
                    "session_id": session_id,
                    "shape_revision": shape_revision,
                    "pact_head_id": pact_head_id,
                    "pact_revision": pact_revision,
                    "row_count": int(existing["row_count"] or 0),
                    "indexed_at_ms": ts,
                    "reused": True,
                }

            conn.execute(
                """
                INSERT INTO display_shape_revision (
                    session_id, shape_revision, pact_head_id, pact_revision,
                    indexed_at_ms, row_count
                )
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id, shape_revision) DO UPDATE SET
                    pact_head_id = excluded.pact_head_id,
                    pact_revision = excluded.pact_revision,
                    indexed_at_ms = excluded.indexed_at_ms,
                    row_count = excluded.row_count
                """,
                (session_id, shape_revision, pact_head_id, pact_revision, ts, row_count),
            )
            conn.execute(
                "DELETE FROM display_shape_rows WHERE session_id = ? AND shape_revision = ?",
                (session_id, shape_revision),
            )
            conn.executemany(
                """
                INSERT INTO display_shape_rows (
                    session_id, shape_revision, row_id, row_kind, pact_node_id,
                    parent_row_id, order_key, depth, collapsed, hidden_by_row_id
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        session_id,
                        shape_revision,
                        str(row.get("row_id")),
                        str(row.get("row_kind")),
                        row.get("pact_node_id"),
                        row.get("parent_row_id"),
                        str(row.get("order_key")),
                        int(row.get("depth") or 0),
                        int(row.get("collapsed") or 0),
                        row.get("hidden_by_row_id"),
                    )
                    for row in rows
                ],
            )
            self._prune_revisions(conn, session_id, retain_revisions)

        return {
            "session_id": session_id,
            "shape_revision": shape_revision,
            "pact_head_id": pact_head_id,
            "pact_revision": pact_revision,
            "row_count": row_count,
            "indexed_at_ms": ts,
            "reused": False,
        }

    def _prune_revisions(
        self,
        conn: sqlite3.Connection,
        session_id: str,
        retain: int,
    ) -> None:
        if retain <= 0:
            return
        stale = conn.execute(
            """
            SELECT shape_revision FROM display_shape_revision
            WHERE session_id = ?
            ORDER BY indexed_at_ms DESC, shape_revision DESC
            LIMIT -1 OFFSET ?
            """,
            (session_id, retain),
        ).fetchall()
        for row in stale:
            revision = row["shape_revision"]
            conn.execute(
                "DELETE FROM display_shape_rows WHERE session_id = ? AND shape_revision = ?",
                (session_id, revision),
            )
            conn.execute(
                "DELETE FROM display_shape_windows WHERE session_id = ? AND shape_revision = ?",
                (session_id, revision),
            )
            conn.execute(
                "DELETE FROM display_shape_revision WHERE session_id = ? AND shape_revision = ?",
                (session_id, revision),
            )

    # -- revision queries ---------------------------------------------------

    def get_revision(
        self,
        session_id: str,
        shape_revision: str | None = None,
    ) -> dict[str, Any] | None:
        with closing(self.connect()) as conn, conn:
            if shape_revision is None:
                row = conn.execute(
                    """
                    SELECT * FROM display_shape_revision
                    WHERE session_id = ?
                    ORDER BY indexed_at_ms DESC, shape_revision DESC
                    LIMIT 1
                    """,
                    (session_id,),
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT * FROM display_shape_revision
                    WHERE session_id = ? AND shape_revision = ?
                    """,
                    (session_id, shape_revision),
                ).fetchone()
        return self._revision_to_dict(row) if row is not None else None

    def latest_revision(self, session_id: str) -> dict[str, Any] | None:
        return self.get_revision(session_id, None)

    # -- row queries --------------------------------------------------------

    def list_rows(self, session_id: str, shape_revision: str) -> list[dict[str, Any]]:
        with closing(self.connect()) as conn, conn:
            rows = conn.execute(
                """
                SELECT * FROM display_shape_rows
                WHERE session_id = ? AND shape_revision = ?
                ORDER BY order_key ASC
                """,
                (session_id, shape_revision),
            ).fetchall()
        return [self._row_to_dict(row) for row in rows]

    def list_rows_in_range(
        self,
        session_id: str,
        shape_revision: str,
        *,
        start_order_key: str,
        end_order_key: str,
    ) -> list[dict[str, Any]]:
        with closing(self.connect()) as conn, conn:
            rows = conn.execute(
                """
                SELECT * FROM display_shape_rows
                WHERE session_id = ? AND shape_revision = ?
                  AND order_key >= ? AND order_key <= ?
                ORDER BY order_key ASC
                """,
                (session_id, shape_revision, str(start_order_key), str(end_order_key)),
            ).fetchall()
        return [self._row_to_dict(row) for row in rows]

    def count_rows(self, session_id: str, shape_revision: str) -> int:
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                """
                SELECT COUNT(*) AS count FROM display_shape_rows
                WHERE session_id = ? AND shape_revision = ?
                """,
                (session_id, shape_revision),
            ).fetchone()
        return int(row["count"] or 0) if row is not None else 0

    def row_exists_for_node(
        self,
        session_id: str,
        shape_revision: str,
        pact_node_id: str,
    ) -> bool:
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                """
                SELECT 1 FROM display_shape_rows
                WHERE session_id = ? AND shape_revision = ? AND pact_node_id = ?
                LIMIT 1
                """,
                (session_id, shape_revision, pact_node_id),
            ).fetchone()
        return row is not None

    # -- window persistence -------------------------------------------------

    def upsert_window(
        self,
        *,
        session_id: str,
        shape_revision: str,
        window_id: str,
        start_order_key: str,
        end_order_key: str,
        padded_start_order_key: str,
        padded_end_order_key: str,
        pact_viewport_selector: str,
        row_count: int,
        padded_row_count: int,
    ) -> None:
        with closing(self.connect()) as conn, conn:
            conn.execute(
                """
                INSERT INTO display_shape_windows (
                    session_id, shape_revision, window_id,
                    start_order_key, end_order_key,
                    padded_start_order_key, padded_end_order_key,
                    pact_viewport_selector, row_count, padded_row_count
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id, shape_revision, window_id) DO UPDATE SET
                    start_order_key = excluded.start_order_key,
                    end_order_key = excluded.end_order_key,
                    padded_start_order_key = excluded.padded_start_order_key,
                    padded_end_order_key = excluded.padded_end_order_key,
                    pact_viewport_selector = excluded.pact_viewport_selector,
                    row_count = excluded.row_count,
                    padded_row_count = excluded.padded_row_count
                """,
                (
                    session_id,
                    shape_revision,
                    window_id,
                    start_order_key,
                    end_order_key,
                    padded_start_order_key,
                    padded_end_order_key,
                    pact_viewport_selector,
                    int(row_count),
                    int(padded_row_count),
                ),
            )

    def get_window(
        self,
        session_id: str,
        shape_revision: str,
        window_id: str,
    ) -> dict[str, Any] | None:
        with closing(self.connect()) as conn, conn:
            row = conn.execute(
                """
                SELECT * FROM display_shape_windows
                WHERE session_id = ? AND shape_revision = ? AND window_id = ?
                """,
                (session_id, shape_revision, window_id),
            ).fetchone()
        return dict(row) if row is not None else None

    # -- layout memory ------------------------------------------------------

    def record_layout_measurements(
        self,
        *,
        session_id: str,
        layout_context_key: str,
        measurements: Sequence[dict[str, Any]],
        measured_at_ms: int | None = None,
        retain_contexts: int = DEFAULT_LAYOUT_CONTEXT_RETENTION,
    ) -> int:
        if not session_id:
            raise ValueError("session_id is required")
        if not layout_context_key:
            raise ValueError("layout_context_key is required")
        ts = measured_at_ms or int(time.time() * 1000)
        recorded = 0
        with closing(self.connect()) as conn, conn:
            for measurement in measurements:
                row_id = measurement.get("row_id")
                if not row_id:
                    continue
                conn.execute(
                    """
                    INSERT INTO display_layout_memory (
                        session_id, row_id, row_kind, layout_context_key,
                        measured_width, measured_height, measured_at_ms
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id, row_id, layout_context_key) DO UPDATE SET
                        row_kind = excluded.row_kind,
                        measured_width = excluded.measured_width,
                        measured_height = excluded.measured_height,
                        measured_at_ms = excluded.measured_at_ms
                    """,
                    (
                        session_id,
                        str(row_id),
                        str(measurement.get("row_kind") or ""),
                        layout_context_key,
                        int(measurement.get("measured_width") or 0),
                        int(measurement.get("measured_height") or 0),
                        ts,
                    ),
                )
                recorded += 1
            self._prune_layout_contexts(conn, session_id, retain_contexts)
        return recorded

    def get_layout_measurements(
        self,
        session_id: str,
        layout_context_key: str,
        *,
        row_ids: Sequence[str] | None = None,
    ) -> dict[str, dict[str, Any]]:
        with closing(self.connect()) as conn, conn:
            if row_ids:
                placeholders = ",".join("?" for _ in row_ids)
                rows = conn.execute(
                    f"""
                    SELECT * FROM display_layout_memory
                    WHERE session_id = ? AND layout_context_key = ?
                      AND row_id IN ({placeholders})
                    """,
                    (session_id, layout_context_key, *row_ids),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM display_layout_memory
                    WHERE session_id = ? AND layout_context_key = ?
                    """,
                    (session_id, layout_context_key),
                ).fetchall()
        result: dict[str, dict[str, Any]] = {}
        for row in rows:
            result[str(row["row_id"])] = {
                "row_id": str(row["row_id"]),
                "row_kind": str(row["row_kind"]),
                "layout_context_key": str(row["layout_context_key"]),
                "measured_width": int(row["measured_width"]),
                "measured_height": int(row["measured_height"]),
                "measured_at_ms": int(row["measured_at_ms"]),
            }
        return result

    def _prune_layout_contexts(
        self,
        conn: sqlite3.Connection,
        session_id: str,
        retain: int,
    ) -> None:
        if retain <= 0:
            return
        stale = conn.execute(
            """
            SELECT layout_context_key
            FROM display_layout_memory
            WHERE session_id = ?
            GROUP BY layout_context_key
            ORDER BY MAX(measured_at_ms) DESC
            LIMIT -1 OFFSET ?
            """,
            (session_id, retain),
        ).fetchall()
        for row in stale:
            conn.execute(
                """
                DELETE FROM display_layout_memory
                WHERE session_id = ? AND layout_context_key = ?
                """,
                (session_id, row["layout_context_key"]),
            )

    # -- row mappers --------------------------------------------------------

    @staticmethod
    def _revision_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "session_id": str(row["session_id"]),
            "shape_revision": str(row["shape_revision"]),
            "pact_head_id": str(row["pact_head_id"]),
            "pact_revision": row["pact_revision"],
            "indexed_at_ms": int(row["indexed_at_ms"]),
            "row_count": int(row["row_count"] or 0),
        }

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "row_id": str(row["row_id"]),
            "row_kind": str(row["row_kind"]),
            "pact_node_id": row["pact_node_id"],
            "parent_row_id": row["parent_row_id"],
            "order_key": str(row["order_key"]),
            "depth": int(row["depth"] or 0),
            "collapsed": int(row["collapsed"] or 0),
            "hidden_by_row_id": row["hidden_by_row_id"],
        }
