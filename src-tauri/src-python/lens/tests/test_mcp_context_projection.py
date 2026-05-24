import tempfile
import time
import unittest
from pathlib import Path

from lens.mcp import server as mcp_server


class LensMcpContextProjectionTests(unittest.TestCase):
    def test_resolve_projection_session_uses_latest_modified_session(self):
        old_sessions_root = mcp_server._sessions_root
        old_session_id = mcp_server._session_id
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = root / "first"
            second = root / "second"
            first.mkdir()
            second.mkdir()
            now = time.time()
            first.touch()
            second.touch()
            first_ts = now - 20
            second_ts = now - 10
            # Directory mtimes are what the MCP resolver uses.
            import os

            os.utime(first, (first_ts, first_ts))
            os.utime(second, (second_ts, second_ts))
            mcp_server._sessions_root = lambda: root
            mcp_server._session_id = "mcp-owned"

            resolved, source = mcp_server._resolve_projection_session_id(None)

        mcp_server._sessions_root = old_sessions_root
        mcp_server._session_id = old_session_id
        self.assertEqual(resolved, "second")
        self.assertEqual(source, "latest_modified_session")

    def test_context_explorer_snapshot_defaults_to_summary(self):
        old_sessions_root = mcp_server._sessions_root
        old_context_reader = None
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "session-a"
            session.mkdir()
            mcp_server._sessions_root = lambda: root

            import lens.context_artifact_reader as reader

            old_context_reader = reader.context_explorer_snapshot_from_artifacts

            def fake_snapshot(session_id, selector, *, sessions_root):
                self.assertEqual(session_id, "session-a")
                self.assertEqual(selector, "current")
                self.assertEqual(sessions_root, root)
                return {
                    "episode": 7,
                    "provider": "openai:gpt-5.5",
                    "messages": [{"id": "m1"}],
                    "tool_calls": [{"id": "t1"}, {"id": "t2"}],
                    "scaffolds": [{"id": "s1"}],
                    "usage": {"total": 42},
                    "context_debug": {
                        "source": "trace_head",
                        "warnings": ["demo"],
                        "provider_request_log": [{"request_index": 0}],
                        "provider_request": {
                            "provider": "openai",
                            "model": "gpt-5.5",
                            "messages": [{"role": "user"}],
                            "tools": [{"name": "shell_execute"}],
                        },
                    },
                }

            reader.context_explorer_snapshot_from_artifacts = fake_snapshot
            out = mcp_server.lens_context_explorer_snapshot("session-a")

        mcp_server._sessions_root = old_sessions_root
        if old_context_reader is not None:
            reader.context_explorer_snapshot_from_artifacts = old_context_reader
        self.assertTrue(out["available"])
        self.assertNotIn("snapshot", out)
        self.assertEqual(out["summary"]["messages"], 1)
        self.assertEqual(out["summary"]["tool_calls"], 2)
        self.assertEqual(out["summary"]["selected_provider_request"]["tools"], 1)

    def test_context_projection_can_return_selected_part(self):
        old_sessions_root = mcp_server._sessions_root
        old_projection_reader = None
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "session-a"
            session.mkdir()
            mcp_server._sessions_root = lambda: root

            import lens.context_artifact_reader as reader

            old_projection_reader = reader.lens_ui_projection_from_artifacts

            def fake_projection(session_id, *, sessions_root):
                self.assertEqual(session_id, "session-a")
                self.assertEqual(sessions_root, root)
                return {
                    "schema": "lens.ui_projection.v1",
                    "session_id": session_id,
                    "branch_id": "branch-a",
                    "cycle": 3,
                    "revision": 9,
                    "chat_rows": [{"row_id": "r1"}],
                    "tool_rows": [{"row_id": "tool-1"}],
                    "surfaces": [],
                    "related_branches": [],
                    "context": {"warnings": []},
                }

            reader.lens_ui_projection_from_artifacts = fake_projection
            out = mcp_server.lens_context_projection("session-a", part="tool_rows")

        mcp_server._sessions_root = old_sessions_root
        if old_projection_reader is not None:
            reader.lens_ui_projection_from_artifacts = old_projection_reader
        self.assertTrue(out["available"])
        self.assertEqual(out["summary"]["chat_rows"], 1)
        self.assertEqual(out["tool_rows"], [{"row_id": "tool-1"}])


if __name__ == "__main__":
    unittest.main()
