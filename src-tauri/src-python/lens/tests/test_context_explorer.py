import json
import tempfile
import unittest
from pathlib import Path

from lens.commands.context_explorer import _agent_for_session
from lens.context_artifact_reader import (
    _merge_outbound_request_metrics,
    list_rewind_snapshots_from_artifacts,
    read_transaction_trace_rows,
)


class FakeRuntime:
    def __init__(self, agent):
        self.agent = agent


class ContextExplorerTests(unittest.TestCase):
    def test_current_session_resolves_selected_runtime(self):
        selected_agent = object()

        def runtime_for_optional(session_id):
            self.assertEqual(session_id, "current-session")
            return FakeRuntime(selected_agent)

        agent, runtime = _agent_for_session(
            "current-session",
            current_session_id="current-session",
            runtime_for_optional=runtime_for_optional,
            get_agent=lambda: object(),
        )

        self.assertIs(agent, selected_agent)
        self.assertIsNotNone(runtime)

    def test_explicit_missing_session_does_not_fall_back_to_global_agent(self):
        fallback_agent = object()

        agent, runtime = _agent_for_session(
            "explicit-session",
            current_session_id="current-session",
            runtime_for_optional=lambda _session_id: None,
            get_agent=lambda: fallback_agent,
        )

        self.assertIsNone(agent)
        self.assertIsNone(runtime)

    def test_no_session_uses_global_draft_agent(self):
        fallback_agent = object()

        agent, runtime = _agent_for_session(
            None,
            current_session_id=None,
            runtime_for_optional=lambda _session_id: None,
            get_agent=lambda: fallback_agent,
        )

        self.assertIs(agent, fallback_agent)
        self.assertIsNone(runtime)

    def test_reads_transaction_traces_from_meta_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            trace_path = root / "traces.jsonl"
            rows = [
                {"phase": "authored", "seq": 1},
                {"phase": "provider_request", "seq": 2},
                {"phase": "final", "seq": 3},
            ]
            trace_path.write_text(
                "\n".join(json.dumps(row) for row in rows) + "\n",
                encoding="utf-8",
            )

            loaded, source = read_transaction_trace_rows(
                "session-a",
                sessions_root=root,
                meta={"traces_path": str(trace_path)},
            )

        self.assertEqual([row["phase"] for row in loaded], ["authored", "provider_request", "final"])
        self.assertEqual(source, trace_path)

    def test_outbound_request_metrics_override_truncated_request_preview(self):
        records = [
            {
                "request_index": 0,
                "provider_request": {
                    "messages": [
                        {"role": "system", "content": "... (770000 chars, truncated)"},
                    ]
                },
                "request_body_chars": 120,
                "request_tokens_estimate": 30,
            }
        ]
        meta = {
            "outbound_ai_request_log": [
                {
                    "count": 1,
                    "request_body_chars": 777052,
                    "request_visible_chars": 777052,
                    "request_tokens_estimate": 194263,
                    "request_message_count": 87,
                    "request_message_metrics": [
                        {
                            "index": 0,
                            "role": "system",
                            "chars": 770000,
                            "tokens_estimate": 192500,
                            "parts": 1,
                        }
                    ],
                }
            ]
        }

        merged = _merge_outbound_request_metrics(records, meta)

        self.assertEqual(merged[0]["request_body_chars"], 777052)
        self.assertEqual(merged[0]["request_tokens_estimate"], 194263)
        self.assertEqual(merged[0]["request_metric_source"], "outbound_http_payload")
        self.assertEqual(merged[0]["request_message_metrics"][0]["chars"], 770000)

    def test_rewind_list_uses_transaction_traces_not_legacy_snapshots(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session_dir = root / "session-a"
            session_dir.mkdir(parents=True)
            (session_dir / "traces.jsonl").write_text(
                "\n".join(
                    json.dumps(row)
                    for row in [
                        {
                            "trace_id": "trace-authored",
                            "phase": "authored",
                            "turn_index": 4,
                            "events": ["authored"],
                            "created_at": "2026-05-17T00:00:00Z",
                        },
                        {
                            "trace_id": "trace-final",
                            "phase": "final",
                            "turn_index": 4,
                            "events": ["after_provider_response"],
                            "created_at": "2026-05-17T00:00:01Z",
                            "provider": "openai",
                        },
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            rewind = list_rewind_snapshots_from_artifacts("session-a", sessions_root=root)

        self.assertEqual([item["id"] for item in rewind], ["trace-authored", "trace-final"])
        self.assertEqual(rewind[-1]["message_cycle"], 4)
        self.assertEqual(rewind[-1]["provider_name"], "openai")


if __name__ == "__main__":
    unittest.main()
