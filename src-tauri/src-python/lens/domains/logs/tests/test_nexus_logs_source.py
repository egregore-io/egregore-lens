from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from lens.domains.logs.nexus.source import (
    facets_nexus_logs_db,
    query_nexus_logs_db,
)
from lens.schemas import LogColumnFilters
from lens.trace_context import (
    current_trace_id,
    emit_lens_nexus_event,
    inject_trace_header,
    reset_trace_id,
    scrub_secrets,
    set_trace_id,
)


def _create_sample_logs_db(path: Path) -> None:
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE log_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            v INTEGER NOT NULL DEFAULT 1,
            ts_ms INTEGER NOT NULL,
            ts TEXT NOT NULL,
            level TEXT NOT NULL,
            level_rank INTEGER NOT NULL DEFAULT 20,
            component TEXT NOT NULL,
            event TEXT NOT NULL,
            summary TEXT NOT NULL,
            outcome TEXT,
            trace_id TEXT,
            node TEXT NOT NULL,
            agent TEXT,
            session_id TEXT,
            client_message_id TEXT,
            duration_ms INTEGER,
            error_json TEXT,
            data_json TEXT
        );
        """
    )
    conn.execute(
        """
        INSERT INTO log_events (
            v, ts_ms, ts, level, level_rank, component, event, summary,
            outcome, trace_id, node, agent, session_id, client_message_id,
            duration_ms, error_json, data_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            1,
            1_797_329_000_000,
            "2026-12-15T10:00:00.000Z",
            "error",
            40,
            "gateway",
            "recording.child.exit",
            "hook runner exited",
            "fail",
            "tr_e2e_1",
            "node-a",
            "validator",
            "s_1",
            "cm_1",
            42,
            json.dumps({"kind": "child_exit", "code": "recording_hook_child_exit", "exit_code": 1, "message": "boom"}),
            json.dumps({"pid": 1234}),
        ),
    )
    conn.execute(
        """
        INSERT INTO log_events (
            v, ts_ms, ts, level, level_rank, component, event, summary,
            outcome, trace_id, node, agent, session_id, client_message_id,
            duration_ms, error_json, data_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            1,
            1_797_329_005_000,
            "2026-12-15T10:00:05.000Z",
            "info",
            20,
            "daemon",
            "daemon.boot.ready",
            "daemon started",
            "ok",
            "tr_e2e_2",
            "node-a",
            "triager",
            "s_2",
            None,
            12,
            None,
            None,
        ),
    )
    conn.commit()
    conn.close()


class NexusLogsSourceTest(unittest.TestCase):
    def test_trace_context_headers_and_secret_scrubbing(self) -> None:
        token = set_trace_id("tr_unit_test_42")
        try:
            self.assertEqual(current_trace_id(), "tr_unit_test_42")
            hdrs = inject_trace_header({"Authorization": "Bearer x"})
            self.assertEqual(hdrs["X-Nexus-Trace-Id"], "tr_unit_test_42")
            self.assertEqual(hdrs["Authorization"], "Bearer x")
        finally:
            reset_trace_id(token)
        self.assertIsNone(current_trace_id())

        scrubbed = scrub_secrets("Authorization: Bearer super_secret_token_999 NEXUS_CLIENT_KEY=abc123")
        self.assertNotIn("super_secret_token_999", scrubbed)
        self.assertNotIn("abc123", scrubbed)

        with tempfile.TemporaryDirectory() as tmp:
            rec = emit_lens_nexus_event(
                event="lens.bridge.invoke_slow",
                level="warn",
                summary="slow with Bearer hidden_tok_888888",
                outcome="ok",
                trace_id="tr_emit_1",
                logs_root=Path(tmp),
            )
            self.assertNotIn("hidden_tok_888888", rec["summary"])
            lines = (Path(tmp) / "lens-nexus.jsonl").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 1)
            parsed = json.loads(lines[0])
            self.assertEqual(parsed["event"], "lens.bridge.invoke_slow")
            self.assertEqual(parsed["trace_id"], "tr_emit_1")

    def test_query_and_facets_against_nexus_logs_db(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "logs.db"
            _create_sample_logs_db(db_path)

            res = query_nexus_logs_db(
                scope="all",
                filters=LogColumnFilters(
                    agents=["validator"],
                    events=["recording.*"],
                    levels=["ERROR"],
                    trace_id="tr_e2e_1",
                    outcomes=["fail"],
                ),
                db_path=db_path,
            )
            self.assertIsNone(res.error)
            self.assertEqual(len(res.lines), 1)
            line = res.lines[0]
            self.assertEqual(line.source_id, "nexus")
            self.assertEqual(line.event, "recording.child.exit")
            self.assertEqual(line.trace_id, "tr_e2e_1")
            self.assertEqual(line.outcome, "fail")
            self.assertEqual(line.agent_id, "validator")
            self.assertIn("exit=1", line.message)

            facets = facets_nexus_logs_db(scope="all", db_path=db_path)
            self.assertIn("validator", facets.agents)
            self.assertIn("recording.child.exit", facets.events)
            self.assertIn("ERROR", facets.levels)
            self.assertIn("fail", facets.outcomes)


if __name__ == "__main__":
    unittest.main()
