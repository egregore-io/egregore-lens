from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path

from lens.domains.logs.nexus.source import facets_nexus_logs_db, query_nexus_logs_db
from lens.schemas import LogColumnFilters


class AgentNameResolutionTest(unittest.TestCase):
    def test_filters_and_facets_resolve_agent_display_names_via_sibling_dbs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            nexus_home = Path(tmp)
            logs_dir = nexus_home / "logs"
            logs_dir.mkdir(parents=True, exist_ok=True)
            logs_db = logs_dir / "logs.db"

            # Populate logs.db with a raw agent_id row AND a display-name row.
            con = sqlite3.connect(logs_db)
            con.executescript(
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
            con.execute(
                """
                INSERT INTO log_events (
                    v, ts_ms, ts, level, level_rank, component, event, summary,
                    outcome, trace_id, node, agent, session_id
                ) VALUES (1, 1797470000000, '2026-12-17T01:00:00Z', 'info', 20,
                          'daemon', 'delivery.accepted', 'codex delivery',
                          'ok', 'tr_1', 'node-a', 'a_s_9e69df3a', 's_bea62bf8')
                """
            )
            con.execute(
                """
                INSERT INTO log_events (
                    v, ts_ms, ts, level, level_rank, component, event, summary,
                    outcome, trace_id, node, agent, session_id
                ) VALUES (1, 1797470005000, '2026-12-17T01:00:05Z', 'warn', 30,
                          'daemon', 'nexus_agent.harness', 'harness stderr',
                          NULL, NULL, 'node-a', 'Timber', 's_bea62bf8')
                """
            )
            con.commit()
            con.close()

            # Sibling nexus.db mapping a_s_9e69df3a -> Timber
            nexus_db = nexus_home / "nexus.db"
            ncon = sqlite3.connect(nexus_db)
            ncon.execute("CREATE TABLE agents (agent_id TEXT PRIMARY KEY, name TEXT NOT NULL)")
            ncon.execute("INSERT INTO agents (agent_id, name) VALUES ('a_s_9e69df3a', 'Timber')")
            ncon.commit()
            ncon.close()

            # Filtering by display name ("Timber" or case-insensitive "timber") returns BOTH rows.
            by_name = query_nexus_logs_db(
                scope="all",
                filters=LogColumnFilters(agents=["Timber"]),
                db_path=logs_db,
            )
            self.assertIsNone(by_name.error)
            self.assertEqual(len(by_name.lines), 2)

            by_lower = query_nexus_logs_db(
                scope="all",
                filters=LogColumnFilters(agents=["timber"]),
                db_path=logs_db,
            )
            self.assertEqual(len(by_lower.lines), 2)

            # Filtering by raw agent_id also returns BOTH rows.
            by_id = query_nexus_logs_db(
                scope="all",
                filters=LogColumnFilters(agents=["a_s_9e69df3a"]),
                db_path=logs_db,
            )
            self.assertEqual(len(by_id.lines), 2)

            # Facets surface both display name and raw id.
            facets = facets_nexus_logs_db(scope="all", db_path=logs_db)
            self.assertIn("Timber", facets.agents)
            self.assertIn("a_s_9e69df3a", facets.agents)


if __name__ == "__main__":
    unittest.main()
