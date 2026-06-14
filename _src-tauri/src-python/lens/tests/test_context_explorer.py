import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from lens.commands.context_explorer import _agent_for_session
from lens.context_artifact_reader import (
    _merge_outbound_request_metrics,
    _messages_from_pact,
    _overseer_from_component_projection,
    _scaffolds_from_component_projection,
    latest_assistant_message_from_artifacts,
    latest_assistant_text_from_artifacts,
    lens_ui_projection_from_artifacts,
    list_rewind_snapshots_from_artifacts,
    pact_stream_from_artifacts,
    read_transaction_trace_rows,
    trace_tool_rows_from_pact_file,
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

    def test_trace_tool_rows_project_managed_result_only_pairs(self):
        trace_rows = [
            {
                "aux": {
                    "events": [
                        {
                            "produced_refs": [
                                {"node_id": "call-node"},
                                {"node_id": "old-result-node"},
                                {"node_id": "retained-result-node"},
                            ]
                        }
                    ]
                }
            }
        ]
        nodes = {
            "call-node": {
                "id": "call-node",
                "nodeType": "tool_call",
                "tool_call_id": "tool-retained",
                "tool_name": "shell_execute",
                "parameters": {"command": "pwd"},
                "created_at_ns": 3_000_000,
            },
            "old-result-node": {
                "id": "old-result-node",
                "nodeType": "tool_result",
                "tool_call_id": "tool-old",
                "tool_name": "shell_execute",
                "content": "<shell><current_input>ls -la</current_input></shell>",
                "success": True,
                "created_at_ns": 1_000_000,
            },
            "retained-result-node": {
                "id": "retained-result-node",
                "nodeType": "tool_result",
                "tool_call_id": "tool-retained",
                "tool_name": "shell_execute",
                "content": "<shell><current_input>pwd</current_input></shell>",
                "success": True,
                "created_at_ns": 4_000_000,
            },
        }

        with patch("lens.context_artifact_reader._trace_rows_from_pact_file", return_value=trace_rows), patch(
            "lens.context_artifact_reader._pact_node_by_id",
            side_effect=lambda _path, node_id: nodes.get(node_id),
        ):
            rows = trace_tool_rows_from_pact_file(Path("session.pact"))

        self.assertEqual([row["toolCallId"] for row in rows], ["tool-old", "tool-retained"])
        self.assertEqual(rows[0]["id"], "old-result-node")
        self.assertEqual(rows[0]["params"], {"command": "ls -la"})
        self.assertEqual(rows[1]["id"], "call-node")
        self.assertEqual(rows[1]["result"], "<shell><current_input>pwd</current_input></shell>")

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

    def test_projection_uses_python_fallback_when_lens_ext_mod_is_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "session-a"
            pact_dir = session / "pact"
            pact_dir.mkdir(parents=True)
            pact_path = pact_dir / "session.pact"
            pact_path.write_text("placeholder", encoding="utf-8")
            (session / "head.json").write_text(
                json.dumps({"current_pact_path": str(pact_path), "pact_ref": {"revision": 7}}),
                encoding="utf-8",
            )

            def missing_ext():
                raise ModuleNotFoundError("No module named 'lens.ext_mod'", name="lens.ext_mod")

            fallback_projection = {
                "schema": "lens.ui_projection.v1",
                "session_id": "session-a",
                "branch_id": "session-a",
                "cycle": 1,
                "revision": 7,
                "chat_rows": [],
                "tool_rows": [{"row_id": "tool-1"}],
                "surfaces": [],
                "context": {"warnings": []},
                "related_branches": [],
            }

            with patch("lens.context_artifact_reader._load_ext_mod", missing_ext), patch(
                "lens.context_artifact_reader._python_lens_ui_projection_from_file",
                return_value=fallback_projection,
            ):
                projection = lens_ui_projection_from_artifacts("session-a", sessions_root=root)

        self.assertEqual(projection["tool_rows"], [{"row_id": "tool-1"}])

    def test_projection_window_uses_python_stream_fallback_when_lens_ext_mod_is_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / "session-a"
            pact_dir = session / "pact"
            pact_dir.mkdir(parents=True)
            pact_path = pact_dir / "session.pact"
            pact_path.write_text("placeholder", encoding="utf-8")
            (session / "head.json").write_text(
                json.dumps({"current_pact_path": str(pact_path), "pact_ref": {"revision": 7}}),
                encoding="utf-8",
            )

            def missing_ext():
                raise ModuleNotFoundError("No module named 'lens.ext_mod'", name="lens.ext_mod")

            fallback_projection = {
                "schema": "lens.ui_projection.v1",
                "session_id": "session-a",
                "branch_id": "session-a",
                "cycle": 1,
                "revision": 7,
                "chat_rows": [{"row_id": "chat-1", "kind": "message", "content": "hello"}],
                "tool_rows": [],
                "surfaces": [],
                "context": {"warnings": []},
                "related_branches": [],
            }

            with patch("lens.context_artifact_reader._load_ext_mod", missing_ext), patch(
                "lens.context_artifact_reader._python_lens_ui_projection_from_file",
                return_value=fallback_projection,
            ):
                window = pact_stream_from_artifacts("session-a", sessions_root=root, limit=20)

        self.assertEqual(window["schema"], "pact.stream.v1")
        self.assertEqual(window["position"]["total_rows"], 1)

    def test_latest_assistant_text_reads_newest_committed_assistant_row(self):
        projection = {
            "chat_rows": [
                {"role": "user", "content": "Hello"},
                {"role": "assistant", "content": "First answer"},
                {"role": "assistant", "content": "Final answer"},
            ]
        }
        with patch(
            "lens.context_artifact_reader.lens_ui_projection_from_artifacts",
            return_value=projection,
        ):
            text = latest_assistant_text_from_artifacts(
                "session-a",
                sessions_root=Path("/tmp/unused"),
            )

        self.assertEqual(text, "Final answer")

    def test_latest_assistant_message_preserves_committed_message_id(self):
        projection = {
            "chat_rows": [
                {"id": "user-1", "role": "user", "content": "Hello"},
                {"id": "assistant-1", "role": "assistant", "content": "Final answer"},
            ]
        }
        with patch(
            "lens.context_artifact_reader.lens_ui_projection_from_artifacts",
            return_value=projection,
        ):
            message = latest_assistant_message_from_artifacts(
                "session-a",
                sessions_root=Path("/tmp/unused"),
            )

        self.assertEqual(message["id"], "assistant-1")
        self.assertEqual(message["content"], "Final answer")

    def test_latest_assistant_text_does_not_invent_missing_content(self):
        projection = {
            "chat_rows": [
                {"role": "user", "content": "Hello"},
                {"role": "assistant", "content": ""},
            ]
        }
        with patch(
            "lens.context_artifact_reader.lens_ui_projection_from_artifacts",
            return_value=projection,
        ):
            text = latest_assistant_text_from_artifacts(
                "session-a",
                sessions_root=Path("/tmp/unused"),
            )

        self.assertIsNone(text)

    def test_pact_messages_hide_internal_thought_components_by_default(self):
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

        self.assertEqual([message["id"] for message in messages], ["turn-worker"])

    def test_pact_messages_project_reasoning_content_without_text_leak(self):
        pact_tree = {
            "nodeType": "root",
            "children": [
                {
                    "nodeType": "seq",
                    "children": [
                        {
                            "nodeType": "message_turn",
                            "id": "turn-reasoning",
                            "role": "assistant",
                            "depth": 1,
                            "created_at_ns": 1_000_000,
                            "children": [
                                {
                                    "nodeType": "message_container",
                                    "children": [
                                        {
                                            "nodeType": "reasoning_content",
                                            "id": "reasoning-deepseek",
                                            "content": "hidden deepseek reasoning",
                                            "created_at_ns": 1_000_001,
                                        },
                                        {
                                            "nodeType": "text_content",
                                            "id": "text-answer",
                                            "content": "Visible answer.",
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

        self.assertEqual(len(messages), 2)
        self.assertEqual(messages[0]["id"], "reasoning-deepseek")
        self.assertEqual(messages[0]["content"], "hidden deepseek reasoning")
        self.assertEqual(messages[0]["render_kind"], "provider_reasoning")
        self.assertEqual(messages[1]["id"], "turn-reasoning")
        self.assertEqual(messages[1]["content"], "Visible answer.")
        self.assertNotIn("hidden deepseek reasoning", messages[1]["content"])

    def test_pact_messages_project_surface_display_ref_metadata(self):
        pact_tree = {
            "nodeType": "root",
            "children": [
                {
                    "nodeType": "message_turn",
                    "id": "turn-surface",
                    "role": "assistant",
                    "created_at_ns": 1_000_000,
                    "surface": {
                        "display_ref": "egregore:provider-response:r1:content",
                        "pending_ref": "egregore:provider-response:r1:content",
                    },
                    "children": [
                        {
                            "nodeType": "text_content",
                            "id": "text-surface",
                            "content": "Visible answer.",
                            "created_at_ns": 1_000_001,
                        }
                    ],
                }
            ],
        }

        messages = _messages_from_pact(pact_tree)

        self.assertEqual(messages[0]["id"], "turn-surface")
        self.assertEqual(
            messages[0]["metadata"]["display_ref"],
            "egregore:provider-response:r1:content",
        )
        self.assertEqual(
            messages[0]["metadata"]["pending_ref"],
            "egregore:provider-response:r1:content",
        )

    def test_pact_messages_can_debug_project_internal_thought_components(self):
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

        with patch.dict("os.environ", {"LENS_SHOW_AUXILIARY_DEBUG_SURFACES": "1"}):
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
