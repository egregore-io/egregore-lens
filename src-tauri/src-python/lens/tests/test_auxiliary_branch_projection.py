import unittest

from lens.context_artifact_reader import tool_calls_from_pact
from lens.rendering import RenderKind, project_auxiliary_message


class AuxiliaryBranchProjectionTests(unittest.TestCase):
    def test_user_introspective_row_is_wake_ingress(self):
        row = project_auxiliary_message({
            "content": '<introspective-thoughts from="wake-context">check</introspective-thoughts>',
            "role": "user",
        })

        self.assertEqual(row["render_kind"], RenderKind.PEER_INGRESS.value)
        self.assertEqual(row["xml_kind"], "introspective_thoughts")

    def test_user_context_blob_with_introspective_tag_is_still_ingress(self):
        row = project_auxiliary_message({
            "content": (
                "<ctx>User row</ctx>\n"
                '<introspective-thoughts from="wake-context">check</introspective-thoughts>'
            ),
            "role": "user",
        })

        self.assertEqual(row["render_kind"], RenderKind.PEER_INGRESS.value)

    def test_assistant_introspective_row_is_overseer_thought(self):
        row = project_auxiliary_message({
            "content": "<introspective-thoughts>thinking</introspective-thoughts>",
            "role": "assistant",
        })

        self.assertEqual(row["render_kind"], RenderKind.PEER_THOUGHT.value)

    def test_internal_thought_projects_to_internal_thought(self):
        row = project_auxiliary_message({
            "content": "<internal_thoughts>remember this</internal_thoughts>",
            "role": "assistant",
        })

        self.assertEqual(row["render_kind"], RenderKind.INTERNAL_THOUGHT.value)

    def test_worker_context_before_auxiliary_boundary_uses_copy_renderer(self):
        row = project_auxiliary_message(
            {
                "content": "I am the worker context copied into the Overseer view.",
                "role": "assistant",
            },
            before_auxiliary_boundary=True,
        )

        self.assertEqual(row["render_kind"], RenderKind.WORKER_CONTEXT_COPY.value)

    def test_auxiliary_pact_tool_request_and_result_stay_tool_rows(self):
        pact_tree = {
            "id": "root",
            "nodeType": "root",
            "children": [
                {
                    "id": "aux-turn-1",
                    "nodeType": "message_turn",
                    "type": "message_turn",
                    "role": "assistant",
                    "children": [
                        {
                            "id": "call-node-1",
                            "nodeType": "tool_call",
                            "type": "tool_call",
                            "tool_call_id": "call_aux_1",
                            "tool_name": "internal_thoughts",
                            "parameters": {
                                "content": "<internal_thoughts>remember</internal_thoughts>"
                            },
                            "created_at_ns": 1_000_000,
                        },
                        {
                            "id": "result-node-1",
                            "nodeType": "tool_result",
                            "type": "tool_result",
                            "tool_call_id": "call_aux_1",
                            "tool_name": "internal_thoughts",
                            "content": '<internal_thoughts sent_to="worker" />',
                            "created_at_ns": 2_000_000,
                        },
                    ],
                }
            ],
        }

        rows = tool_calls_from_pact(pact_tree, row_source="auxiliary_pact")

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["rowSource"], "auxiliary_pact")
        self.assertEqual(rows[0]["name"], "internal_thoughts")
        self.assertEqual(rows[0]["toolCallId"], "call_aux_1")
        self.assertEqual(rows[0]["status"], "done")
        self.assertIn("sent_to", rows[0]["result"])

    def test_shadow_file_manager_scaffold_row_is_hidden_when_specific_read_exists(self):
        pact_tree = {
            "id": "root",
            "nodeType": "root",
            "children": [
                {
                    "id": "turn-1",
                    "nodeType": "message_turn",
                    "type": "message_turn",
                    "role": "assistant",
                    "children": [
                        {
                            "id": "read-call",
                            "nodeType": "tool_call",
                            "type": "tool_call",
                            "tool_call_id": "call_read",
                            "tool_name": "file_manager_read",
                            "parameters": {"path": "src/main.py"},
                            "created_at_ns": 1_000_000,
                        },
                        {
                            "id": "read-result",
                            "nodeType": "tool_result",
                            "type": "tool_result",
                            "tool_call_id": "call_read",
                            "content": "Opened src/main.py",
                            "created_at_ns": 2_000_000,
                        },
                        {
                            "id": "shadow-call",
                            "nodeType": "scaffold_call",
                            "type": "scaffold_call",
                            "scaffold_type": "file_manager",
                            "parameters": {"path": "/repo/src/main.py"},
                            "created_at_ns": 3_000_000,
                        },
                    ],
                }
            ],
        }

        rows = tool_calls_from_pact(pact_tree)

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "file_manager_read")
        self.assertEqual(rows[0]["toolCallId"], "call_read")

    def test_shadow_generic_tool_row_is_hidden_when_specific_tool_exists(self):
        pact_tree = {
            "id": "root",
            "nodeType": "root",
            "children": [
                {
                    "id": "turn-1",
                    "nodeType": "message_turn",
                    "type": "message_turn",
                    "role": "assistant",
                    "children": [
                        {
                            "id": "specific-call",
                            "nodeType": "tool_call",
                            "type": "tool_call",
                            "tool_call_id": "call_note",
                            "tool_name": "internal_notes_append",
                            "parameters": {"content": "Task: Deep dive"},
                            "created_at_ns": 1_000_000,
                        },
                        {
                            "id": "specific-result",
                            "nodeType": "tool_result",
                            "type": "tool_result",
                            "tool_call_id": "call_note",
                            "content": "Added to notes",
                            "created_at_ns": 2_000_000,
                        },
                        {
                            "id": "shadow-generic",
                            "nodeType": "tool_call",
                            "type": "tool_call",
                            "parameters": {"content": "Task: Deep dive"},
                            "created_at_ns": 3_000_000,
                        },
                    ],
                }
            ],
        }

        rows = tool_calls_from_pact(pact_tree)

        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "internal_notes_append")
        self.assertEqual(rows[0]["status"], "done")
