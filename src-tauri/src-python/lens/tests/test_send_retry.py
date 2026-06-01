import asyncio
from types import SimpleNamespace

import pytest

from lens.agent_wrapper import LensAgent
from lens.schemas import StopSendArgs


class _SessionContext:
    def __init__(self, session):
        self.session = session

    async def __aenter__(self):
        return self.session

    async def __aexit__(self, exc_type, exc, tb):
        return False


def _agent_error_event(message: str):
    event_type = type(
        "Error",
        (),
        {
            "__module__": "egregore.core.agent.events.agent",
            "__init__": lambda self, value: setattr(self, "message", value),
        },
    )
    return event_type(message)


def _agent_done_event(*, interrupted: bool):
    event_type = type(
        "Done",
        (),
        {
            "__module__": "egregore.core.agent.events.agent",
            "__init__": lambda self: setattr(self, "interrupted", interrupted),
        },
    )
    return event_type()


def _make_wrapper(fake_agent):
    wrapper = LensAgent.__new__(LensAgent)
    wrapper._agent = fake_agent
    wrapper._tool_event_cb = None
    wrapper._snapshot_cb = None
    wrapper._overseer_event_cb = None
    wrapper._overseer_step_choice_cb = None
    wrapper._active_provider_turn_id = None
    wrapper._provider_request_count = 0
    wrapper._provider_request_counts_by_turn = {}
    wrapper._outbound_ai_request_count = 0
    wrapper._outbound_ai_request_counts_by_turn = {}
    wrapper._outbound_ai_request_log = []

    async def refresh():
        return None

    wrapper._refresh_oauth_provider_token = refresh
    return wrapper


def test_usage_summary_uses_pending_counts_during_unpaired_tool_projection():
    class FailingThread:
        @property
        def current(self):
            cause = ValueError(
                '{"reason":"1 tool call(s) unpaired; provider projection refuses to emit"}'
            )
            raise RuntimeError("Readonly ProviderThread render failed") from cause

    class FakeState:
        store = {
            "pending_input_tokens": {"cycle-1": 10, "cycle-2": 5},
            "pending_output_tokens": {"cycle-1": 3},
        }

    class FakeAgent:
        thread = FailingThread()
        state = FakeState()

    wrapper = _make_wrapper(FakeAgent())
    wrapper._provider_request_count = 2
    wrapper._outbound_ai_request_count = 1

    usage = wrapper._usage_summary()

    assert usage == {
        "input": 15,
        "output": 3,
        "total": 18,
        "last_input": 0,
        "last_output": 0,
        "loaded": 18,
        "provider_requests": 2,
        "outbound_ai_requests": 1,
    }


@pytest.mark.asyncio
async def test_send_does_not_retry_after_agent_accepts_turn_event():
    class FakeSession:
        def __init__(self):
            self.calls = 0

        def send(self, *args, **kwargs):
            self.calls += 1

            async def events():
                yield _agent_error_event("AnyLLM error for opencodego: Request timed out.")

            return events()

    fake_session = FakeSession()

    class FakeAgent:
        def session(self, **kwargs):
            return _SessionContext(fake_session)

    wrapper = _make_wrapper(FakeAgent())

    with pytest.raises(RuntimeError, match="Request timed out"):
        await wrapper.send("Hello", session_id="s1", turn_id="t1")

    assert fake_session.calls == 1


@pytest.mark.asyncio
async def test_send_does_not_retry_after_provider_request_starts():
    class FakeSession:
        def __init__(self, wrapper):
            self.wrapper = wrapper
            self.calls = 0

        def send(self, *args, **kwargs):
            self.calls += 1

            async def events():
                self.wrapper._provider_request_count += 1
                raise RuntimeError("AnyLLM error for opencodego: Request timed out.")
                yield None

            return events()

    class FakeAgent:
        def __init__(self):
            self.fake_session = None

        def session(self, **kwargs):
            return _SessionContext(self.fake_session)

    fake_agent = FakeAgent()
    wrapper = _make_wrapper(fake_agent)
    fake_agent.fake_session = FakeSession(wrapper)

    with pytest.raises(RuntimeError, match="Request timed out"):
        await wrapper.send("Hello", session_id="s1", turn_id="t1")

    assert fake_agent.fake_session.calls == 1


@pytest.mark.asyncio
async def test_send_treats_interrupted_done_as_cancelled():
    class FakeSession:
        def __init__(self):
            self.calls = 0

        def send(self, *args, **kwargs):
            self.calls += 1

            async def events():
                yield _agent_done_event(interrupted=True)

            return events()

    fake_session = FakeSession()

    class FakeAgent:
        def session(self, **kwargs):
            return _SessionContext(fake_session)

    wrapper = _make_wrapper(FakeAgent())

    with pytest.raises(asyncio.CancelledError):
        await wrapper.send("Hello", session_id="s1", turn_id="t1")

    assert fake_session.calls == 1


@pytest.mark.asyncio
async def test_stop_send_hard_cancels_before_slow_runner_cleanup(monkeypatch):
    import lens.bridge as bridge_session_runner

    class FakeTask:
        def __init__(self):
            self.cancelled = False

        def done(self):
            return False

        def cancel(self):
            self.cancelled = True

    class SlowRunner:
        def __init__(self):
            self.started = asyncio.Event()
            self.release = asyncio.Event()

        async def cancel(self):
            self.started.set()
            await self.release.wait()

    task = FakeTask()
    runner = SlowRunner()
    runtime = SimpleNamespace(
        active_task=task,
        active_task_id="task-slow-cancel",
        active_turn_id="turn-slow-cancel",
        stopped_task_ids=set(),
        runner=runner,
        agent=None,
        hydration_state="ready",
    )

    monkeypatch.setattr(bridge_session_runner, "asyncio", asyncio, raising=False)
    monkeypatch.setattr(
        bridge_session_runner,
        "logger",
        SimpleNamespace(info=lambda *_, **__: None, exception=lambda *_, **__: None),
        raising=False,
    )
    monkeypatch.setattr(
        bridge_session_runner,
        "_runtime_for_optional",
        lambda session_id: runtime,
        raising=False,
    )
    monkeypatch.setattr(bridge_session_runner, "_current_session_id", "session-stop", raising=False)
    monkeypatch.setattr(bridge_session_runner, "_stopped_task_ids", set(), raising=False)
    monkeypatch.setattr(bridge_session_runner, "_hydration_cache", {}, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_draft_agent", None, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_active_send_task", None, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_active_send_task_id", None, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_emit_change", lambda *_, **__: None, raising=False)
    monkeypatch.setattr(
        bridge_session_runner,
        "_emit_frontend_event",
        lambda *_, **__: None,
        raising=False,
    )
    monkeypatch.setattr(
        bridge_session_runner,
        "_make_runtime_event",
        lambda _runtime, kind, payload, task_id=None: {
            "kind": kind,
            "payload": payload,
            "task_id": task_id,
        },
        raising=False,
    )

    result = await asyncio.wait_for(
        bridge_session_runner.stop_send(StopSendArgs(session_id="session-stop"), object()),
        timeout=0.1,
    )

    assert result.stopped is True
    assert result.task_id == "task-slow-cancel"
    assert task.cancelled is True
    assert runtime.active_task is None
    assert runtime.hydration_state == "cold"

    await asyncio.wait_for(runner.started.wait(), timeout=0.1)
    runner.release.set()
    await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_stop_send_prefers_lens_turn_id_when_runner_has_inner_task(monkeypatch):
    import lens.bridge as bridge_session_runner

    class FakeTask:
        def __init__(self):
            self.cancelled = False

        def done(self):
            return False

        def cancel(self):
            self.cancelled = True

    class FakeRuntime:
        def __init__(self):
            self.lens_task = FakeTask()
            self.lens_task_id = "lens-turn-task"
            self.active_task = FakeTask()
            self.active_task_id = "runner-inner-task"
            self.active_turn_id = "turn-a"
            self.stopped_task_ids = set()
            self.runner = None
            self.agent = None
            self.hydration_state = "ready"
            self.cleared_task_id = None

        def clear_lens_task_state(self, task_id=None):
            self.cleared_task_id = task_id
            self.lens_task = None
            self.lens_task_id = None

    runtime = FakeRuntime()

    monkeypatch.setattr(bridge_session_runner, "asyncio", asyncio, raising=False)
    monkeypatch.setattr(
        bridge_session_runner,
        "logger",
        SimpleNamespace(info=lambda *_, **__: None, exception=lambda *_, **__: None),
        raising=False,
    )
    monkeypatch.setattr(
        bridge_session_runner,
        "_runtime_for_optional",
        lambda session_id: runtime,
        raising=False,
    )
    monkeypatch.setattr(bridge_session_runner, "_current_session_id", "session-stop", raising=False)
    stopped_ids = set()
    monkeypatch.setattr(bridge_session_runner, "_stopped_task_ids", stopped_ids, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_hydration_cache", {}, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_draft_agent", None, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_active_send_task", None, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_active_send_task_id", None, raising=False)
    monkeypatch.setattr(bridge_session_runner, "_emit_change", lambda *_, **__: None, raising=False)
    monkeypatch.setattr(
        bridge_session_runner,
        "_emit_frontend_event",
        lambda *_, **__: None,
        raising=False,
    )
    monkeypatch.setattr(
        bridge_session_runner,
        "_make_runtime_event",
        lambda _runtime, kind, payload, task_id=None: {
            "kind": kind,
            "payload": payload,
            "task_id": task_id,
        },
        raising=False,
    )

    lens_task = runtime.lens_task
    runner_task = runtime.active_task
    result = await bridge_session_runner.stop_send(
        StopSendArgs(session_id="session-stop"),
        object(),
    )

    assert result.stopped is True
    assert result.task_id == "lens-turn-task"
    assert lens_task.cancelled is True
    assert runner_task.cancelled is True
    assert runtime.cleared_task_id == "lens-turn-task"
    assert "lens-turn-task" in stopped_ids
    assert "runner-inner-task" in stopped_ids


def test_cancel_agent_context_supports_no_arg_cancel():
    import lens.bridge as bridge_session_runner

    class NoArgContext:
        def __init__(self):
            self.called = False

        def cancel(self):
            self.called = True
            return "cancelled"

    context = NoArgContext()
    agent = SimpleNamespace(
        _agent=SimpleNamespace(
            context=SimpleNamespace(_context=context),
        ),
    )

    assert (
        bridge_session_runner._cancel_agent_context(
            agent,
            reason="user_stop",
            source="test",
        )
        == "cancelled"
    )
    assert context.called is True


def test_reasoning_segments_commit_stable_stream_row_for_hydration():
    import lens.bridge as bridge_session_runner

    segments = {}

    bridge_session_runner._remember_reasoning_segment(
        segments,
        session_id="session-a",
        turn_id="turn-a",
        delta="Thinking through",
        visibility=None,
        display_ref="egregore:assistant:turn-a:reasoning",
        pending_ref=None,
        timestamp_ms=1234,
    )
    bridge_session_runner._remember_reasoning_segment(
        segments,
        session_id="session-a",
        turn_id="turn-a",
        delta=" through the plan.",
        visibility=None,
        display_ref="egregore:assistant:turn-a:reasoning",
        pending_ref=None,
        timestamp_ms=1235,
    )

    messages = bridge_session_runner._reasoning_segment_messages(segments)

    assert [message["id"] for message in messages] == [
        "response-segment:egregore:assistant:turn-a:reasoning"
    ]
    assert messages[0]["content"] == "Thinking through the plan."
    assert messages[0]["renderKind"] == "provider_reasoning"
    assert messages[0]["timestamp"] == 1234
    assert (
        messages[0]["metadata"]["chunk_msg_id"]
        == "egregore:assistant:turn-a:reasoning"
    )
    assert messages[0]["metadata"]["source"] == "turn_complete_reasoning"


def test_reasoning_segments_use_live_delta_fallback_ref_without_provider_id():
    import lens.bridge as bridge_session_runner

    segments = {}

    bridge_session_runner._remember_reasoning_segment(
        segments,
        session_id="session-a",
        turn_id="turn-a",
        delta="Fallback row",
        visibility=None,
        display_ref=None,
        pending_ref=None,
        timestamp_ms=1234,
    )

    messages = bridge_session_runner._reasoning_segment_messages(segments)

    assert (
        messages[0]["id"]
        == "response-segment:assistant-delta:session-a:turn-a:reasoning"
    )
    assert (
        messages[0]["metadata"]["display_ref"]
        == "assistant-delta:session-a:turn-a:reasoning"
    )


def test_opaque_reasoning_segments_hydrate_as_opaque_rows():
    import lens.bridge as bridge_session_runner

    segments = {}

    bridge_session_runner._remember_reasoning_segment(
        segments,
        session_id="session-a",
        turn_id="turn-a",
        delta="hidden provider payload",
        visibility="opaque",
        display_ref="opaque-reasoning",
        pending_ref=None,
        timestamp_ms=1234,
    )

    messages = bridge_session_runner._reasoning_segment_messages(segments)

    assert messages[0]["content"] == "opaque"
    assert messages[0]["renderKind"] == "provider_reasoning_opaque"
    assert messages[0]["metadata"]["visibility"] == "opaque"


@pytest.mark.asyncio
async def test_wait_for_stopping_runtime_idle_waits_until_runner_clears(monkeypatch):
    import lens.bridge as bridge_session_runner

    runtime = SimpleNamespace(is_running=True)

    async def clear_runtime():
        await asyncio.sleep(0.01)
        runtime.is_running = False

    monkeypatch.setattr(
        bridge_session_runner,
        "logger",
        SimpleNamespace(info=lambda *_, **__: None),
        raising=False,
    )

    cleanup = asyncio.create_task(clear_runtime())
    await bridge_session_runner._wait_for_stopping_runtime_idle(
        runtime,
        session_id="session-stop",
        timeout_seconds=1.0,
    )
    await cleanup
