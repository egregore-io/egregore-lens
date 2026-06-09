import logging
import unittest

from egregore.core.appspace.bus import resolve_bus

from lens.bridge_parts import session_runner


class ScaffoldStateBridgeTests(unittest.TestCase):
    def test_scaffold_state_bus_bridge_forwards_wakeup_payload(self):
        appspace = "lens-test-scaffold-state-bridge"
        bus = resolve_bus(appspace)
        emitted = []
        original_emit = getattr(session_runner, "_emit_frontend_event", None)
        original_logger = getattr(session_runner, "logger", None)

        def capture(_app_handle, event, payload):
            emitted.append((event, payload))
            return True

        session_runner._scaffold_state_bus_unsubscribers.pop(appspace, None)
        session_runner._emit_frontend_event = capture
        session_runner.logger = logging.getLogger(__name__)
        try:
            session_runner._ensure_scaffold_state_bus_bridge(object(), appspace)
            bus.emit(
                "scaffold_state.changed",
                source="file_manager",
                payload={
                    "session_id": "session-1",
                    "appspace": appspace,
                    "scaffold_key": "file_manager",
                    "agent_id": "agent-1",
                    "changed_fields": ["files"],
                    "revision": 3,
                },
            )
        finally:
            unsubscribe = session_runner._scaffold_state_bus_unsubscribers.pop(
                appspace,
                None,
            )
            if callable(unsubscribe):
                unsubscribe()
            if original_emit is not None:
                session_runner._emit_frontend_event = original_emit
            if original_logger is not None:
                session_runner.logger = original_logger

        self.assertEqual(
            emitted,
            [
                (
                    "lens:scaffold_state.changed",
                    {
                        "session_id": "session-1",
                        "appspace": appspace,
                        "scaffold_key": "file_manager",
                        "agent_id": "agent-1",
                        "changed_fields": ["files"],
                        "revision": 3,
                    },
                )
            ],
        )


if __name__ == "__main__":
    unittest.main()
