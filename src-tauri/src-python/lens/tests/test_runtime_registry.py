import unittest

from lens.runtime_registry import _runtime_for


class FakeRunner:
    def __init__(self, session_id):
        self.session_id = session_id
        self.profile_id = None
        self.active_task = None
        self.active_task_id = None
        self.active_turn_id = None
        self.stopped_task_ids = set()
        self.event_sequence = 0
        self.hydration_state = "cold"
        self.lock = object()

    @property
    def is_running(self):
        return self.active_task is not None and not self.active_task.done()

    def next_sequence(self):
        self.event_sequence += 1
        return self.event_sequence

    def attach_agent(self, agent):
        self.agent = agent


class FakeTask:
    def __init__(self, done=False):
        self._done = done

    def done(self):
        return self._done


class FakeSession:
    def __init__(self, runner):
        self._runner = runner


class FakeAgent:
    def __init__(self):
        self.runners = {}

    def session(self, session_id):
        runner = self.runners.setdefault(session_id, FakeRunner(session_id))
        return FakeSession(runner)


class FakeWrapper:
    def __init__(self):
        self._agent = FakeAgent()


class RuntimeRegistryTests(unittest.TestCase):
    def test_runtime_delegates_task_state_to_egregore_runner(self):
        runtime = _runtime_for("runtime-delegate-a")
        wrapper = FakeWrapper()

        runtime.agent = wrapper
        runtime.active_task = FakeTask()
        runtime.active_task_id = "task-a"
        runtime.active_turn_id = "turn-a"

        runner = wrapper._agent.runners["runtime-delegate-a"]
        self.assertIs(runtime.runner, runner)
        self.assertIs(runtime.active_task, runner.active_task)
        self.assertEqual(runner.active_task_id, "task-a")
        self.assertEqual(runner.active_turn_id, "turn-a")
        self.assertTrue(runtime.is_running)

    def test_session_runtime_state_does_not_bleed_between_sessions(self):
        wrapper = FakeWrapper()
        runtime_a = _runtime_for("runtime-isolated-a")
        runtime_b = _runtime_for("runtime-isolated-b")

        runtime_a.agent = wrapper
        runtime_b.agent = wrapper
        runtime_a.active_task = FakeTask()
        runtime_a.active_task_id = "task-a"

        self.assertIsNot(runtime_a.runner, runtime_b.runner)
        self.assertTrue(runtime_a.is_running)
        self.assertFalse(runtime_b.is_running)
        self.assertIsNone(runtime_b.active_task_id)


if __name__ == "__main__":
    unittest.main()
