import unittest

from lens.chat_event_projection import (
    project_chat_rows_from_projection,
)


class ChatEventProjectionTests(unittest.TestCase):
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
