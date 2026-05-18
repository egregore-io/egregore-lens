import unittest

from lens.chat_event_projection import (
    project_chat_rows_from_events,
    project_chat_rows_from_projection,
)


class ChatEventProjectionTests(unittest.TestCase):
    def test_projects_messages_and_terminal_tools_from_one_event_stream(self):
        events = [
            {
                "id": 1,
                "event_id": "ev_user",
                "session_id": "s1",
                "seq": 1,
                "kind": "user_message",
                "timestamp_ms": 1000,
                "payload": {
                    "message": {
                        "id": "m_user",
                        "role": "user",
                        "content": "hello",
                        "timestamp": 1000,
                    }
                },
            },
            {
                "id": 2,
                "event_id": "ev_start",
                "session_id": "s1",
                "seq": 2,
                "kind": "tool_start",
                "turn_id": "turn_1",
                "timestamp_ms": 1100,
                "payload": {
                    "name": "shell_execute",
                    "params": {"command": "pwd"},
                    "tool_call_id": "call_123",
                },
            },
            {
                "id": 3,
                "event_id": "ev_end",
                "session_id": "s1",
                "seq": 3,
                "kind": "tool_end",
                "turn_id": "turn_1",
                "timestamp_ms": 1200,
                "payload": {
                    "name": "shell_execute",
                    "result": "/tmp",
                    "ok": True,
                    "tool_call_id": "call_123",
                },
            },
            {
                "id": 4,
                "event_id": "ev_assistant",
                "session_id": "s1",
                "seq": 4,
                "kind": "assistant_message",
                "timestamp_ms": 1300,
                "payload": {
                    "message": {
                        "id": "m_assistant",
                        "role": "assistant",
                        "content": "done",
                        "timestamp": 1300,
                    }
                },
            },
        ]

        rows = project_chat_rows_from_events(events, session_id="s1")

        self.assertEqual([row["kind"] for row in rows], ["message", "tool_call", "message"])
        tool = rows[1]["payload"]["tool_call"]
        self.assertEqual(tool["id"], "call_123")
        self.assertEqual(tool["name"], "shell_execute")
        self.assertEqual(tool["status"], "done")
        self.assertEqual(tool["params"], {"command": "pwd"})
        self.assertEqual(tool["result"], "/tmp")
        self.assertEqual(tool["anchorMessageCount"], 1)
        self.assertEqual(rows[1]["event_start_id"], 2)
        self.assertEqual(rows[1]["event_end_id"], 3)

    def test_projects_terminal_tool_without_start(self):
        rows = project_chat_rows_from_events(
            [
                {
                    "id": 5,
                    "event_id": "ev_error",
                    "session_id": "s1",
                    "seq": 5,
                    "kind": "tool_error",
                    "timestamp_ms": 2000,
                    "payload": {
                        "name": "file_manager_write",
                        "error": "missing content",
                        "signature": "sig_write",
                    },
                }
            ],
            session_id="s1",
        )

        self.assertEqual(len(rows), 1)
        tool = rows[0]["payload"]["tool_call"]
        self.assertEqual(tool["id"], "sig_write")
        self.assertEqual(tool["status"], "error")
        self.assertEqual(tool["error"], "missing content")

    def test_projects_auxiliary_and_fact_rows_from_same_stream(self):
        rows = project_chat_rows_from_events(
            [
                {
                    "id": 10,
                    "event_id": "ev_aux",
                    "session_id": "s1",
                    "seq": 10,
                    "kind": "auxiliary_wake",
                    "turn_id": "turn_2",
                    "timestamp_ms": 3000,
                    "payload": {
                        "phase": "end",
                        "kind": "periodic_tool_hop_evaluation",
                        "auxiliary_kind": "overseer",
                        "trigger_id": "trigger_1",
                        "reason": "after 3 tool hops",
                        "hop": 3,
                        "tool_count": 2,
                        "duration_ms": 40,
                        "result": {
                            "applied_interventions": 1,
                            "auxiliary_session_id": "aux_s1",
                        },
                    },
                },
                {
                    "id": 11,
                    "event_id": "ev_notification",
                    "session_id": "s1",
                    "seq": 11,
                    "kind": "notification",
                    "timestamp_ms": 3100,
                    "payload": {
                        "source": "file_manager",
                        "message": "file slots full",
                    },
                },
                {
                    "id": 12,
                    "event_id": "ev_mutation",
                    "session_id": "s1",
                    "seq": 12,
                    "kind": "scaffold_mutation",
                    "timestamp_ms": 3200,
                    "payload": {
                        "scaffold": "internal_notes",
                        "op": "append",
                    },
                },
            ],
            session_id="s1",
        )

        self.assertEqual(
            [row["kind"] for row in rows],
            ["auxiliary_wake", "notification", "scaffold_mutation"],
        )
        auxiliary = rows[0]["payload"]["auxiliary"]
        self.assertEqual(auxiliary["auxKind"], "overseer")
        self.assertEqual(auxiliary["status"], "done")
        self.assertEqual(auxiliary["branchSessionId"], "aux_s1")
        self.assertIn("Applied 1 intervention", auxiliary["summary"])
        self.assertEqual(rows[1]["payload"]["notification"]["source"], "file_manager")
        self.assertEqual(rows[2]["payload"]["scaffold_mutation"]["op"], "append")

    def test_projects_pact_projection_messages_tools_and_render_kinds_in_order(self):
        rows = project_chat_rows_from_projection(
            session_id="s1",
            messages=[
                {
                    "id": "m_user",
                    "role": "user",
                    "content": "inspect this",
                    "timestamp": 1000,
                },
                {
                    "id": "m_thought",
                    "role": "assistant",
                    "content": "internal note",
                    "timestamp": 1100,
                    "renderKind": "internal_thought",
                    "xmlKind": "introspective_thoughts",
                },
                {
                    "id": "m_notify",
                    "role": "system",
                    "content": "file slots full",
                    "timestamp": 1300,
                    "renderKind": "notification",
                    "xmlKind": "notification",
                },
            ],
            tool_calls=[
                {
                    "id": "tool_1",
                    "name": "shell_execute",
                    "params": {"command": "pwd"},
                    "result": "/tmp",
                    "status": "done",
                    "timestamp": 1200,
                    "anchorMessageCount": 1,
                }
            ],
        )

        self.assertEqual(
            [row["kind"] for row in rows],
            ["message", "tool_call", "message", "message"],
        )
        self.assertEqual(rows[1]["payload"]["tool_call"]["rowSource"], "pact")
        self.assertEqual(
            rows[2]["payload"]["message"]["renderKind"],
            "internal_thought",
        )
        self.assertEqual(rows[3]["payload"]["message"]["renderKind"], "notification")


if __name__ == "__main__":
    unittest.main()
