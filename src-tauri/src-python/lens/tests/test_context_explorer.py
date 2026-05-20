import json
import tempfile
import unittest
from pathlib import Path

from lens.commands.context_explorer import _agent_for_session
from lens.context_artifact_reader import (
    _merge_outbound_request_metrics,
    _messages_from_pact,
    _overseer_from_component_projection,
    _scaffolds_from_component_projection,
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
                            "trace_id": "trace-request",
                            "phase": "provider_request",
                            "turn_index": 4,
                            "events": ["provider_request"],
                            "created_at": "2026-05-17T00:00:00.500Z",
                            "request_payload_ref": {"kind": "provider_request", "id": "cnt_request"},
                        },
                        {
                            "trace_id": "trace-final",
                            "phase": "final",
                            "turn_index": 4,
                            "events": ["after_provider_response"],
                            "created_at": "2026-05-17T00:00:01Z",
                            "provider": "openai",
                            "final_pact_ref": {
                                "store_path": "/tmp/session-a/session.pact",
                                "branch_id": "session-a",
                                "revision": 1,
                            },
                        },
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            rewind = list_rewind_snapshots_from_artifacts("session-a", sessions_root=root)

        self.assertEqual([item["id"] for item in rewind], ["trace-final"])
        self.assertEqual(rewind[-1]["message_cycle"], 4)
        self.assertEqual(rewind[-1]["provider_name"], "openai")

    def test_pact_messages_include_worker_visible_internal_thought_components(self):
        pact_tree = {
            "nodeType": "root",
            "children": [
                {
                    "nodeType": "seq",
                    "children": [
                        {
                            "nodeType": "message_turn",
                            "id": "turn-worker",
                            "role": "assistant",
                            "depth": 1,
                            "created_at_ns": 1_000_000,
                            "children": [
                                {
                                    "nodeType": "message_container",
                                    "children": [
                                        {
                                            "nodeType": "text_content",
                                            "id": "text-worker",
                                            "content": "I am still working.",
                                            "created_at_ns": 1_000_001,
                                        },
                                        {
                                            "nodeType": "internal_thoughts",
                                            "id": "thought-worker",
                                            "content": "Run the build before summarizing.",
                                            "created_at_ns": 1_000_002,
                                        },
                                    ],
                                }
                            ],
                        }
                    ],
                }
            ],
        }

        messages = _messages_from_pact(pact_tree)

        self.assertEqual([message["id"] for message in messages], ["turn-worker", "thought-worker"])
        self.assertEqual(messages[1]["role"], "assistant")
        self.assertEqual(messages[1]["render_kind"], "internal_thought")
        self.assertEqual(messages[1]["xml_kind"], "internal_thoughts")
        self.assertIn("<internal_thoughts>", messages[1]["content"])
        self.assertIn("Run the build before summarizing.", messages[1]["content"])

    def test_scaffolds_project_from_pact_component_projection(self):
        projection = {
            "components": [
                {
                    "component_id": "file_manager",
                    "kind": "scaffold:file_manager",
                    "revision": 4,
                    "lifecycle": "active",
                    "state": {"files": [{"path": "README.md"}], "tokens": 42},
                    "projection": {"content": "<file_manager>README.md</file_manager>"},
                    "sizes": {"total": {"token_estimate": 12}},
                    "current_state_ref": {"content_ref": "state_1"},
                    "current_projection_ref": {"content_ref": "projection_1"},
                },
                {
                    "component_id": "overseer",
                    "kind": "auxiliary:overseer",
                    "state": {"awake": True},
                },
            ]
        }

        scaffolds = _scaffolds_from_component_projection(projection)

        self.assertEqual(len(scaffolds), 1)
        self.assertEqual(scaffolds[0]["id"], "file_manager")
        self.assertEqual(scaffolds[0]["type"], "file_manager")
        self.assertEqual(scaffolds[0]["state"]["tokens"], 42)
        self.assertEqual(scaffolds[0]["component"]["revision"], 4)

    def test_overseer_projects_from_auxiliary_component_projection(self):
        projection = {
            "components": [
                {
                    "component_id": "auxiliary:overseer:peer-1",
                    "kind": "auxiliary:overseer",
                    "revision": 7,
                    "lifecycle": "active",
                    "state": {"count": 1},
                    "projection": {
                        "view": "auxiliary_activity",
                        "events": [{"operation": "wake.start"}],
                        "latest": {"operation": "wake.start"},
                    },
                }
            ]
        }

        overseer = _overseer_from_component_projection(projection)

        self.assertIsNotNone(overseer)
        self.assertEqual(overseer["source"], "component_projection")
        self.assertEqual(overseer["events"][0]["operation"], "wake.start")
        self.assertEqual(overseer["component"]["revision"], 7)


if __name__ == "__main__":
    unittest.main()
