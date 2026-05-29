import tempfile
import unittest
from pathlib import Path

from lens.display_shape_store import (
    SHAPE_ROW_COLUMNS,
    DisplayShapeStore,
)


def sample_rows() -> list[dict]:
    return [
        {
            "row_id": "chat:message:m_user",
            "row_kind": "message",
            "pact_node_id": "m_user",
            "parent_row_id": None,
            "order_key": "000000000001",
            "depth": 0,
            "collapsed": 0,
            "hidden_by_row_id": None,
        },
        {
            "row_id": "chat:tool_call:tool_1",
            "row_kind": "tool_call",
            "pact_node_id": "tool_1",
            "parent_row_id": None,
            "order_key": "000000000002",
            "depth": 0,
            "collapsed": 0,
            "hidden_by_row_id": None,
        },
        {
            "row_id": "chat:message:m_assistant",
            "row_kind": "message",
            "pact_node_id": "m_assistant",
            "parent_row_id": None,
            "order_key": "000000000003",
            "depth": 0,
            "collapsed": 0,
            "hidden_by_row_id": None,
        },
    ]


class DisplayShapeStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.store = DisplayShapeStore(Path(self._tmp.name) / "display-shape.sqlite3")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_migration_creates_all_broker_tables(self):
        with self.store.connect() as conn:
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                ).fetchall()
            }
        for table in (
            "display_shape_revision",
            "display_shape_rows",
            "display_shape_windows",
            "display_layout_memory",
            "schema_meta",
        ):
            self.assertIn(table, tables)

    def test_shape_rows_table_stores_ids_order_kinds_only(self):
        with self.store.connect() as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(display_shape_rows)")}
        # No content columns — only the skeleton columns the broker is allowed.
        self.assertEqual(columns, set(SHAPE_ROW_COLUMNS))
        for forbidden in ("payload_json", "content", "params", "result", "text", "markdown"):
            self.assertNotIn(forbidden, columns)

    def test_index_shape_is_idempotent_for_same_revision(self):
        rows = sample_rows()
        first = self.store.index_shape(
            session_id="s1",
            shape_revision="shape:abc",
            pact_head_id="s1|cycle=1|rev=1",
            rows=rows,
            pact_revision="1",
        )
        self.assertFalse(first["reused"])
        self.assertEqual(first["row_count"], 3)

        second = self.store.index_shape(
            session_id="s1",
            shape_revision="shape:abc",
            pact_head_id="s1|cycle=1|rev=1",
            rows=rows,
            pact_revision="1",
        )
        self.assertTrue(second["reused"])
        # No duplicate rows after re-indexing the same revision.
        self.assertEqual(self.store.count_rows("s1", "shape:abc"), 3)

    def test_index_shape_is_atomic_on_mid_write_failure(self):
        # A good revision exists first.
        self.store.index_shape(
            session_id="s1",
            shape_revision="shape:good",
            pact_head_id="head",
            rows=sample_rows(),
        )
        # Two rows share a primary key (row_id) -> executemany fails on the 2nd
        # row, after the revision INSERT + DELETE already ran in the same block.
        duplicate = sample_rows()[0]
        bad_rows = [duplicate, dict(duplicate)]
        with self.assertRaises(Exception):
            self.store.index_shape(
                session_id="s1",
                shape_revision="shape:bad",
                pact_head_id="head",
                rows=bad_rows,
            )
        # The failed write rolled back entirely: no partial revision, no rows.
        self.assertIsNone(self.store.get_revision("s1", "shape:bad"))
        self.assertEqual(self.store.count_rows("s1", "shape:bad"), 0)
        # The pre-existing good revision is untouched.
        self.assertEqual(self.store.count_rows("s1", "shape:good"), 3)

    def test_force_reindex_rewrites_rows(self):
        self.store.index_shape(
            session_id="s1",
            shape_revision="shape:abc",
            pact_head_id="head",
            rows=sample_rows(),
        )
        forced = self.store.index_shape(
            session_id="s1",
            shape_revision="shape:abc",
            pact_head_id="head",
            rows=sample_rows()[:2],
            force=True,
        )
        self.assertFalse(forced["reused"])
        self.assertEqual(self.store.count_rows("s1", "shape:abc"), 2)

    def test_list_rows_ordered_by_order_key(self):
        self.store.index_shape(
            session_id="s1",
            shape_revision="shape:abc",
            pact_head_id="head",
            rows=list(reversed(sample_rows())),
        )
        rows = self.store.list_rows("s1", "shape:abc")
        self.assertEqual(
            [row["order_key"] for row in rows],
            ["000000000001", "000000000002", "000000000003"],
        )

    def test_row_exists_for_node(self):
        self.store.index_shape(
            session_id="s1",
            shape_revision="shape:abc",
            pact_head_id="head",
            rows=sample_rows(),
        )
        self.assertTrue(self.store.row_exists_for_node("s1", "shape:abc", "tool_1"))
        self.assertFalse(self.store.row_exists_for_node("s1", "shape:abc", "missing"))

    def test_latest_revision_returns_most_recent(self):
        self.store.index_shape(
            session_id="s1",
            shape_revision="shape:old",
            pact_head_id="head1",
            rows=sample_rows(),
            indexed_at_ms=1000,
        )
        self.store.index_shape(
            session_id="s1",
            shape_revision="shape:new",
            pact_head_id="head2",
            rows=sample_rows(),
            indexed_at_ms=2000,
        )
        latest = self.store.latest_revision("s1")
        self.assertIsNotNone(latest)
        self.assertEqual(latest["shape_revision"], "shape:new")

    def test_revision_pruning_keeps_recent(self):
        for i in range(5):
            self.store.index_shape(
                session_id="s1",
                shape_revision=f"shape:{i}",
                pact_head_id="head",
                rows=sample_rows(),
                indexed_at_ms=1000 + i,
                retain_revisions=2,
            )
        with self.store.connect() as conn:
            count = conn.execute(
                "SELECT COUNT(*) FROM display_shape_revision WHERE session_id = 's1'"
            ).fetchone()[0]
        self.assertEqual(count, 2)
        # Pruned revisions also drop their rows.
        self.assertEqual(self.store.count_rows("s1", "shape:0"), 0)
        self.assertEqual(self.store.count_rows("s1", "shape:4"), 3)

    def test_window_upsert_and_get(self):
        self.store.upsert_window(
            session_id="s1",
            shape_revision="shape:abc",
            window_id="w1",
            start_order_key="000000000001",
            end_order_key="000000000003",
            padded_start_order_key="000000000001",
            padded_end_order_key="000000000003",
            pact_viewport_selector="lens-broker://session/s1/head/h?range=a..b",
            row_count=3,
            padded_row_count=3,
        )
        window = self.store.get_window("s1", "shape:abc", "w1")
        self.assertIsNotNone(window)
        self.assertEqual(window["padded_row_count"], 3)
        self.assertTrue(window["pact_viewport_selector"].startswith("lens-broker://"))

    def test_layout_measurements_upsert_and_query(self):
        recorded = self.store.record_layout_measurements(
            session_id="s1",
            layout_context_key="w:768|density:comfy",
            measurements=[
                {"row_id": "r1", "row_kind": "message", "measured_width": 700, "measured_height": 40},
                {"row_id": "r2", "row_kind": "tool_call", "measured_width": 700, "measured_height": 120},
            ],
            measured_at_ms=1000,
        )
        self.assertEqual(recorded, 2)

        # Upsert same row in same context updates rather than duplicates.
        self.store.record_layout_measurements(
            session_id="s1",
            layout_context_key="w:768|density:comfy",
            measurements=[
                {"row_id": "r1", "row_kind": "message", "measured_width": 700, "measured_height": 80},
            ],
            measured_at_ms=2000,
        )
        measurements = self.store.get_layout_measurements("s1", "w:768|density:comfy")
        self.assertEqual(measurements["r1"]["measured_height"], 80)
        self.assertEqual(len(measurements), 2)

        subset = self.store.get_layout_measurements("s1", "w:768|density:comfy", row_ids=["r2"])
        self.assertEqual(set(subset.keys()), {"r2"})

    def test_layout_context_pruning(self):
        for i in range(5):
            self.store.record_layout_measurements(
                session_id="s1",
                layout_context_key=f"ctx-{i}",
                measurements=[
                    {"row_id": "r1", "row_kind": "message", "measured_width": 1, "measured_height": 1},
                ],
                measured_at_ms=1000 + i,
                retain_contexts=2,
            )
        with self.store.connect() as conn:
            contexts = {
                row[0]
                for row in conn.execute(
                    "SELECT DISTINCT layout_context_key FROM display_layout_memory WHERE session_id = 's1'"
                ).fetchall()
            }
        self.assertEqual(contexts, {"ctx-3", "ctx-4"})


if __name__ == "__main__":
    unittest.main()
