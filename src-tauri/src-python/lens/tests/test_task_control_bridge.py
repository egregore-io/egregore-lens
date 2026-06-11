import logging
import unittest

from egregore.core.appspace.bus import resolve_bus

import lens.bridge  # noqa: F401 — populates the shared shard namespace
import lens.protocol as protocol
from lens.bridge_parts import session_runner


class TaskControlBridgeTests(unittest.TestCase):
    def _install(self, appspace: str, emitted: list) -> None:
        def capture(_app_handle, event, payload):
            emitted.append((event, payload))
            return True

        session_runner._task_control_bus_unsubscribers.pop(appspace, None)
        self._original_emit = getattr(session_runner, "_emit_frontend_event", None)
        self._original_logger = getattr(session_runner, "logger", None)
        session_runner._emit_frontend_event = capture
        session_runner.logger = logging.getLogger(__name__)
        session_runner._ensure_task_control_bus_bridge(object(), appspace)

    def _teardown(self, appspace: str) -> None:
        unsubscribe = session_runner._task_control_bus_unsubscribers.pop(appspace, None)
        if callable(unsubscribe):
            unsubscribe()
        if self._original_emit is not None:
            session_runner._emit_frontend_event = self._original_emit
        if self._original_logger is not None:
            session_runner.logger = self._original_logger

    def test_control_request_forwards_with_kind_and_metadata_session(self):
        appspace = "lens-test-task-control-1"
        bus = resolve_bus(appspace)
        emitted: list = []
        self._install(appspace, emitted)
        try:
            bus.emit(
                protocol.CONTROL_REQUEST_FACT,
                source="system_control",
                payload={
                    "purpose": "task_complete",
                    "request_id": "req-1",
                    "target_id": "task-9",
                    "audience": "user",
                    "status": "active",
                    "metadata": {"session_id": "session-7", "tool_name": "shell"},
                    "allowed_actions": ["read", "acknowledge"],
                    "instructions": "A background task finished.",
                },
            )
        finally:
            self._teardown(appspace)

        self.assertEqual(len(emitted), 1)
        channel, payload = emitted[0]
        self.assertEqual(channel, protocol.CONTROL_REQUEST_CHANNEL)
        self.assertEqual(payload["kind"], protocol.CONTROL_REQUEST_FACT)
        self.assertEqual(payload["request_id"], "req-1")
        self.assertEqual(payload["session_id"], "session-7")
        self.assertEqual(payload["allowed_actions"], ["read", "acknowledge"])

    def test_typed_dataclass_facts_forward_as_flat_dicts(self):
        import dataclasses

        @dataclasses.dataclass
        class TaskOutput:
            task_id: str | None = None
            tool_call_id: str | None = None
            tool_name: str | None = None
            session_id: str | None = None
            stream: str | None = None
            data: str | None = None

        appspace = "lens-test-task-control-typed"
        bus = resolve_bus(appspace)
        emitted: list = []
        self._install(appspace, emitted)
        try:
            bus.emit(
                protocol.TOOL_TASK_OUTPUT_FACT,
                source="tool:shell",
                payload=TaskOutput(
                    task_id="task-7",
                    session_id="session-7",
                    stream="stdout",
                    data="typed\n",
                ),
            )
        finally:
            self._teardown(appspace)

        self.assertEqual(len(emitted), 1)
        channel, payload = emitted[0]
        self.assertEqual(channel, protocol.TASK_OUTPUT_CHANNEL)
        self.assertEqual(payload["task_id"], "task-7")
        self.assertEqual(payload["session_id"], "session-7")
        self.assertEqual(payload["data"], "typed\n")

    def test_task_output_and_lifecycle_route_to_their_channels(self):
        appspace = "lens-test-task-control-2"
        bus = resolve_bus(appspace)
        emitted: list = []
        self._install(appspace, emitted)
        try:
            bus.emit(
                protocol.TOOL_TASK_OUTPUT_FACT,
                source="tool:shell",
                payload={
                    "task_id": "task-1",
                    "session_id": "session-1",
                    "stream": "stdout",
                    "data": "hello\n",
                },
            )
            bus.emit(
                protocol.TOOL_TASK_COMPLETED_FACT,
                source="tool:shell",
                payload={"task_id": "task-1", "session_id": "session-1"},
            )
            # Unrelated kinds must not forward.
            bus.emit(
                "scaffold_state.changed",
                source="file_manager",
                payload={"session_id": "session-1", "scaffold_key": "file_manager"},
            )
        finally:
            self._teardown(appspace)

        self.assertEqual(
            [(channel, payload["kind"]) for channel, payload in emitted],
            [
                (protocol.TASK_OUTPUT_CHANNEL, protocol.TOOL_TASK_OUTPUT_FACT),
                (protocol.TASK_LIFECYCLE_CHANNEL, protocol.TOOL_TASK_COMPLETED_FACT),
            ],
        )

    def test_respond_control_without_agent_reports_cleanly(self):
        import asyncio

        from lens.schemas import RespondControlArgs

        result = asyncio.run(
            session_runner.respond_control(
                RespondControlArgs(
                    request_id="req-missing",
                    action="acknowledge",
                    session_id="no-such-session-task-control",
                ),
                object(),
            )
        )
        self.assertFalse(result["ok"])
        self.assertIn("no active agent", result["error"])


if __name__ == "__main__":
    unittest.main()
