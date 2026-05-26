import asyncio

import pytest

from lens.agent_wrapper import LensAgent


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
