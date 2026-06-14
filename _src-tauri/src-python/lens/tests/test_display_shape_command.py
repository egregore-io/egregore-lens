import asyncio
import tempfile
import unittest
from pathlib import Path

try:
    from lens.bridge_parts import display_shape

    BRIDGE_IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover - environment dependent
    display_shape = None
    BRIDGE_IMPORT_ERROR = exc

from lens.display_shape_store import DisplayShapeStore
from lens.schemas import (
    GetDisplayWindowArgs,
    HydratePactViewportArgs,
    IndexDisplayShapeArgs,
    RecordLayoutMeasurementInput,
    RecordLayoutMeasurementsArgs,
)
from lens.tests.test_display_shape_projection import fake_projection


class _Handle:
    pass


@unittest.skipIf(display_shape is None, f"lens.display_shape unavailable: {BRIDGE_IMPORT_ERROR}")
class DisplayShapeCommandTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._store = DisplayShapeStore(Path(self._tmp.name) / "display-shape.sqlite3")
        self._events: list = []
        self._saved = {
            "store": getattr(display_shape, "DISPLAY_SHAPE_STORE", None),
            "projection": getattr(display_shape, "lens_ui_projection_from_artifacts", None),
            "log": getattr(display_shape, "install_frontend_log_handler", None),
            "emit": getattr(display_shape, "_emit_change", None),
        }
        display_shape.DISPLAY_SHAPE_STORE = self._store
        display_shape.lens_ui_projection_from_artifacts = lambda session_id, **_kw: fake_projection(session_id)
        display_shape.install_frontend_log_handler = lambda *_a, **_k: None
        display_shape._emit_change = lambda _h, channel, payload=None: self._events.append((channel, payload))

    def tearDown(self) -> None:
        display_shape.DISPLAY_SHAPE_STORE = self._saved["store"]
        display_shape.lens_ui_projection_from_artifacts = self._saved["projection"]
        display_shape.install_frontend_log_handler = self._saved["log"]
        display_shape._emit_change = self._saved["emit"]
        self._tmp.cleanup()

    def test_index_then_window_then_hydrate(self) -> None:
        index = asyncio.run(
            display_shape.index_display_shape(IndexDisplayShapeArgs(session_id="s1"), _Handle())
        )
        self.assertEqual(index.row_count, 4)
        self.assertEqual(index.pact_head_id, "s1|cycle=4|rev=7")
        self.assertEqual(index.pact_revision, "7")
        self.assertFalse(index.reused)
        self.assertTrue(any(channel == "display_shape_updated" for channel, _ in self._events))

        # Re-indexing the same head is idempotent.
        again = asyncio.run(
            display_shape.index_display_shape(IndexDisplayShapeArgs(session_id="s1"), _Handle())
        )
        self.assertTrue(again.reused)
        self.assertEqual(again.shape_revision, index.shape_revision)

        window = asyncio.run(
            display_shape.get_display_window(
                GetDisplayWindowArgs(
                    session_id="s1",
                    direction="before",
                    visible_limit=2,
                    overscan_before=1,
                    overscan_after=1,
                    layout_context_key="w:768",
                ),
                _Handle(),
            )
        )
        self.assertEqual(window.shape_revision, index.shape_revision)
        self.assertEqual(window.total_rows, 4)
        self.assertGreater(len(window.rows), 0)
        self.assertTrue(window.pact_viewport_selector.startswith("lens-broker://"))

        # The window was persisted with one viewport selector.
        window_id = f"{window.padded_start_order_key}..{window.padded_end_order_key}"
        persisted = self._store.get_window("s1", index.shape_revision, window_id)
        self.assertIsNotNone(persisted)

        contents = asyncio.run(
            display_shape.hydrate_pact_viewport(
                HydratePactViewportArgs(session_id="s1", selector=window.pact_viewport_selector),
                _Handle(),
            )
        )
        self.assertTrue(contents.contents_by_node_id)
        self.assertEqual(contents.pact_head_id, "s1|cycle=4|rev=7")

        # Content lives only in hydration output, never in the SQLite skeleton.
        skeleton_blob = repr(self._store.list_rows("s1", index.shape_revision))
        self.assertNotIn("the answer", skeleton_blob)
        self.assertNotIn("file.txt", skeleton_blob)

    def test_get_display_window_lazy_indexes(self) -> None:
        window = asyncio.run(
            display_shape.get_display_window(
                GetDisplayWindowArgs(session_id="s2", layout_context_key="w:768"),
                _Handle(),
            )
        )
        self.assertNotEqual(window.shape_revision, "")
        self.assertEqual(window.total_rows, 4)

    def test_layout_measurements_round_trip_into_window(self) -> None:
        asyncio.run(display_shape.index_display_shape(IndexDisplayShapeArgs(session_id="s1"), _Handle()))
        window = asyncio.run(
            display_shape.get_display_window(
                GetDisplayWindowArgs(session_id="s1", layout_context_key="w:768"),
                _Handle(),
            )
        )
        target_row = window.rows[0].row_id

        recorded = asyncio.run(
            display_shape.record_layout_measurements(
                RecordLayoutMeasurementsArgs(
                    session_id="s1",
                    layout_context_key="w:768",
                    measurements=[
                        RecordLayoutMeasurementInput(
                            row_id=target_row,
                            row_kind="message",
                            measured_width=700,
                            measured_height=44,
                        )
                    ],
                ),
                _Handle(),
            )
        )
        self.assertEqual(recorded.recorded, 1)

        window2 = asyncio.run(
            display_shape.get_display_window(
                GetDisplayWindowArgs(session_id="s1", layout_context_key="w:768"),
                _Handle(),
            )
        )
        self.assertIn(target_row, window2.layout_measurements)
        self.assertEqual(window2.layout_measurements[target_row].measured_height, 44)


if __name__ == "__main__":
    unittest.main()
