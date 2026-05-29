import unittest

from lens.display_shape_projection import (
    build_display_shape_rows,
    build_viewport_selector,
    compute_pact_head_id,
    compute_shape_revision,
    contents_for_node_ids,
    map_row_kind,
    order_key_for,
    pact_revision_of,
    parse_viewport_selector,
    select_node_ids_in_range,
    select_window,
    window_id_for,
)


def fake_projection(session_id: str = "s1") -> dict:
    return {
        "schema": "lens.ui_projection.v1",
        "session_id": session_id,
        "branch_id": session_id,
        "cycle": 4,
        "revision": 7,
        "head": {"pact_path": "/sessions/s1/pact/session.pact", "created_at_ms": 123},
        "chat_rows": [
            {"id": "m_user", "role": "user", "content": "hello there", "timestamp": 1000},
            {
                "id": "m_reasoning",
                "role": "assistant",
                "content": "private chain of thought",
                "timestamp": 1100,
                "renderKind": "provider_reasoning",
            },
            {"id": "m_assistant", "role": "assistant", "content": "the answer", "timestamp": 1200},
        ],
        "tool_rows": [
            {
                "id": "tool_1",
                "name": "shell_execute",
                "params": {"command": "ls"},
                "result": "file.txt",
                "status": "done",
                "timestamp": 1150,
                "anchorMessageCount": 2,
            }
        ],
        "context": {"message_turn_first_seen": {}, "indexes": {}, "warnings": []},
        "related_branches": [],
    }


class OrderKeyTests(unittest.TestCase):
    def test_order_keys_are_fixed_width_and_sort_numerically(self):
        keys = [order_key_for(seq) for seq in (1, 2, 10, 100)]
        self.assertEqual(keys, sorted(keys))
        self.assertTrue(all(len(key) == len(keys[0]) for key in keys))


class RowKindMappingTests(unittest.TestCase):
    def test_tool_call_rows_map_to_tool_call(self):
        row = {"kind": "tool_call", "payload": {"tool_call": {"id": "t1"}}}
        self.assertEqual(map_row_kind(row), "tool_call")

    def test_message_render_kinds_map_to_display_kinds(self):
        cases = {
            "provider_reasoning": "provider_reasoning",
            "provider_reasoning_opaque": "provider_reasoning_opaque",
            "internal_thought": "internal_thought",
            "peer_thought": "internal_thought",
            "notification": "auxiliary_event",
        }
        for render_kind, expected in cases.items():
            row = {"kind": "message", "payload": {"message": {"id": "m", "renderKind": render_kind}}}
            self.assertEqual(map_row_kind(row), expected, render_kind)

    def test_plain_and_auxiliary_messages(self):
        plain = {"kind": "message", "payload": {"message": {"id": "m"}}}
        self.assertEqual(map_row_kind(plain), "message")
        aux = {"kind": "message", "payload": {"message": {"id": "m", "auxiliarySurface": "overseer"}}}
        self.assertEqual(map_row_kind(aux), "auxiliary_event")


class BuildDisplayShapeRowsTests(unittest.TestCase):
    def test_builds_ordered_skeleton_without_content(self):
        rows = build_display_shape_rows(fake_projection(), session_id="s1")

        # tool anchored after the 2nd message lands between reasoning and answer.
        self.assertEqual(
            [row["row_kind"] for row in rows],
            ["message", "provider_reasoning", "tool_call", "message"],
        )
        self.assertEqual(
            [row["order_key"] for row in rows],
            sorted(row["order_key"] for row in rows),
        )
        self.assertEqual(
            [row["pact_node_id"] for row in rows],
            ["m_user", "m_reasoning", "tool_1", "m_assistant"],
        )

        allowed_keys = {
            "row_id",
            "row_kind",
            "pact_node_id",
            "parent_row_id",
            "order_key",
            "depth",
            "collapsed",
            "hidden_by_row_id",
        }
        for row in rows:
            self.assertEqual(set(row.keys()), allowed_keys)
            blob = repr(row)
            # No content leaks into the skeleton.
            self.assertNotIn("the answer", blob)
            self.assertNotIn("private chain of thought", blob)
            self.assertNotIn("file.txt", blob)


class ShapeRevisionTests(unittest.TestCase):
    def test_revision_is_stable_and_content_addressed(self):
        rows_a = build_display_shape_rows(fake_projection(), session_id="s1")
        rows_b = build_display_shape_rows(fake_projection(), session_id="s1")
        self.assertEqual(compute_shape_revision(rows_a), compute_shape_revision(rows_b))

    def test_revision_changes_when_order_changes(self):
        rows = build_display_shape_rows(fake_projection(), session_id="s1")
        reordered = list(reversed(rows))
        # Reordering the skeleton (without touching content) changes the revision.
        self.assertNotEqual(compute_shape_revision(rows), compute_shape_revision(reordered))

    def test_head_id_and_revision_from_projection(self):
        projection = fake_projection()
        self.assertEqual(compute_pact_head_id(projection), "s1|cycle=4|rev=7")
        self.assertEqual(pact_revision_of(projection), "7")

    def test_head_id_falls_back_to_path(self):
        projection = fake_projection()
        projection["cycle"] = None
        projection["revision"] = None
        self.assertEqual(
            compute_pact_head_id(projection),
            "path=/sessions/s1/pact/session.pact",
        )


class SelectWindowTests(unittest.TestCase):
    def _rows(self, n: int) -> list[dict]:
        return [
            {"row_id": f"r{i}", "row_kind": "message", "pact_node_id": f"m{i}", "order_key": order_key_for(i + 1)}
            for i in range(n)
        ]

    def test_empty_rows(self):
        window = select_window([], visible_limit=10)
        self.assertEqual(window["rows"], [])
        self.assertEqual(window["visible_row_count"], 0)
        self.assertFalse(window["has_before"])
        self.assertFalse(window["has_after"])

    def test_before_default_anchors_to_tail(self):
        rows = self._rows(100)
        window = select_window(rows, direction="before", visible_limit=20, overscan_before=10, overscan_after=10)
        # visible tail is rows [80, 100); padded extends 10 before, 0 after (already at end).
        self.assertEqual(window["visible_start_order_key"], order_key_for(81))
        self.assertEqual(window["visible_end_order_key"], order_key_for(100))
        self.assertEqual(window["padded_start_order_key"], order_key_for(71))
        self.assertEqual(window["padded_end_order_key"], order_key_for(100))
        self.assertEqual(window["padded_row_count"], 30)
        self.assertTrue(window["has_before"])
        self.assertFalse(window["has_after"])

    def test_around_anchor_centers_window(self):
        rows = self._rows(100)
        window = select_window(
            rows,
            anchor={"row_id": "r50"},
            direction="around",
            visible_limit=20,
            overscan_before=5,
            overscan_after=5,
        )
        self.assertEqual(window["visible_start_index"], 40)
        self.assertEqual(window["visible_end_index"], 60)
        self.assertEqual(window["padded_start_index"], 35)
        self.assertEqual(window["padded_end_index"], 65)
        self.assertTrue(window["has_before"])
        self.assertTrue(window["has_after"])

    def test_after_anchor(self):
        rows = self._rows(100)
        window = select_window(
            rows,
            anchor={"order_key": order_key_for(10)},
            direction="after",
            visible_limit=5,
            overscan_before=2,
            overscan_after=2,
        )
        self.assertEqual(window["visible_start_index"], 10)
        self.assertEqual(window["visible_end_index"], 15)


class SelectorTests(unittest.TestCase):
    def test_selector_round_trip(self):
        selector = build_viewport_selector(
            session_id="s1",
            pact_head_id="s1|cycle=4|rev=7",
            padded_start_order_key=order_key_for(71),
            padded_end_order_key=order_key_for(100),
        )
        parsed = parse_viewport_selector(selector)
        self.assertEqual(parsed["session_id"], "s1")
        self.assertEqual(parsed["pact_head_id"], "s1|cycle=4|rev=7")
        self.assertEqual(parsed["padded_start_order_key"], order_key_for(71))
        self.assertEqual(parsed["padded_end_order_key"], order_key_for(100))
        self.assertEqual(parsed["surface"], "lens_chat")
        self.assertIn("content", parsed["include"])

    def test_window_id_is_deterministic(self):
        self.assertEqual(
            window_id_for(order_key_for(1), order_key_for(9)),
            f"{order_key_for(1)}..{order_key_for(9)}",
        )


class HydrationHelperTests(unittest.TestCase):
    def test_select_node_ids_in_range(self):
        rows = build_display_shape_rows(fake_projection(), session_id="s1")
        node_ids = select_node_ids_in_range(
            rows,
            start_order_key=rows[0]["order_key"],
            end_order_key=rows[1]["order_key"],
        )
        self.assertEqual(node_ids, ["m_user", "m_reasoning"])

    def test_select_node_ids_empty_range_returns_nothing(self):
        rows = build_display_shape_rows(fake_projection(), session_id="s1")
        # An undefined range must select no nodes, never the whole session.
        self.assertEqual(
            select_node_ids_in_range(rows, start_order_key="", end_order_key=""),
            [],
        )

    def test_contents_for_node_ids_returns_content_for_requested_only(self):
        projection = fake_projection()
        contents = contents_for_node_ids(projection, node_ids=["m_assistant", "tool_1"])
        self.assertEqual(set(contents.keys()), {"m_assistant", "tool_1"})
        self.assertEqual(contents["m_assistant"]["content"], "the answer")
        self.assertEqual(contents["m_assistant"]["type"], "message")
        self.assertEqual(contents["tool_1"]["type"], "tool_call")
        self.assertEqual(contents["tool_1"]["result"], "file.txt")
        self.assertNotIn("m_user", contents)


if __name__ == "__main__":
    unittest.main()
