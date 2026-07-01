"""Phase 6a: turn control — per-session agent registry + stop_send.

Exercises the runtime_registry cache and that ``stop_send`` cancels the in-flight
task and clears it. No live agent needed.
"""
import asyncio

from lens.domains.sessions.service import SessionsService
from lens.runtime.egregore_adapter import agent_factory
from lens.runtime.egregore_adapter import runtime_registry as rr
from lens.schemas import InjectMessageArgs, StopSendArgs


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_registry_agent_cache():
    rr.reset()
    assert rr.agent_for("s1") is None
    sentinel = object()
    rr.bind_agent("s1", sentinel)
    assert rr.agent_for("s1") is sentinel
    rr.evict_agent("s1")
    assert rr.agent_for("s1") is None


def test_registry_draft_promotion():
    rr.reset()
    draft = object()
    rr.bind_agent(None, draft)          # draft lane
    assert rr.agent_for(None) is draft
    rr.rebind_draft_as("minted-1")
    assert rr.agent_for("minted-1") is draft
    assert rr.agent_for(None) is None


def test_registry_active_task_ignores_done():
    rr.reset()

    async def _scenario():
        async def _quick():
            return 1
        task = asyncio.create_task(_quick())
        await task
        rr.set_active_task("s1", task)
        return rr.active_task("s1")

    assert _run(_scenario()) is None  # a finished task is not "active"


def test_stop_send_cancels_and_clears(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None
    )
    rr.reset()
    svc = SessionsService()

    async def _scenario():
        task = asyncio.create_task(asyncio.sleep(30))
        rr.set_active_task("s1", task)
        res = await svc.stop_send(
            StopSendArgs(session_id="s1", discard_started_turn=True), object()
        )
        await asyncio.sleep(0)  # let the cancellation propagate
        return res, task

    res, task = _run(_scenario())
    assert res.stopped is True
    assert rr.active_task("s1") is None
    if not task.done():
        task.cancel()


def test_stop_send_noop_when_idle(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None
    )
    rr.reset()
    svc = SessionsService()
    res = _run(svc.stop_send(StopSendArgs(session_id="idle", discard_started_turn=True), object()))
    assert res.stopped is False


def test_inject_message_now_routes_to_runtime_impose_when_idle(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None
    )
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda _sid: None)
    ensured = []
    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, _store: ensured.append(session_id) or object(),
    )
    calls = []

    async def _enqueue(session_id: str, text: str, priority: str) -> bool:
        calls.append((session_id, text, priority))
        return True

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.enqueue_runtime_message",
        _enqueue,
        raising=False,
    )

    svc = SessionsService()
    res = _run(
        svc.inject_message(
            InjectMessageArgs(session_id="s1", text="wake up", priority="now"),
            object(),
        )
    )

    assert res.queued is True
    assert res.in_flight is False
    assert res.priority == "now"
    assert ensured == ["s1"]
    assert calls == [("s1", "wake up", "now")]


def test_inject_message_later_routes_to_runtime_dispatch(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None
    )
    in_flight = object()
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.active_task", lambda _sid: in_flight
    )
    ensured = []
    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, _store: ensured.append(session_id) or object(),
    )
    calls = []

    async def _enqueue(session_id: str, text: str, priority: str) -> bool:
        calls.append((session_id, text, priority))
        return True

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.enqueue_runtime_message",
        _enqueue,
        raising=False,
    )

    svc = SessionsService()
    res = _run(
        svc.inject_message(
            InjectMessageArgs(session_id="s2", text="after this", priority="later"),
            object(),
        )
    )

    assert res.queued is True
    assert res.in_flight is True
    assert res.priority == "later"
    assert ensured == ["s2"]
    assert calls == [("s2", "after this", "later")]


def test_enqueue_runtime_message_now_calls_impose(monkeypatch):
    calls = []

    class _Session:
        async def impose(self, text):
            calls.append(("impose", text))

        async def dispatch(self, text):
            calls.append(("dispatch", text))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s1"
            return _Session()

    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )

    assert _run(agent_factory.enqueue_runtime_message("s1", "now", "now")) is True
    assert calls == [("impose", "now")]


def test_enqueue_runtime_message_later_calls_dispatch(monkeypatch):
    calls = []

    class _Session:
        async def impose(self, text):
            calls.append(("impose", text))

        async def dispatch(self, text):
            calls.append(("dispatch", text))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s2"
            return _Session()

    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )

    assert _run(agent_factory.enqueue_runtime_message("s2", "later", "later")) is True
    assert calls == [("dispatch", "later")]


def test_enqueue_runtime_message_materializes_runtime_session_from_cached_agent(monkeypatch):
    calls = []

    class _Session:
        async def impose(self, text):
            calls.append(("impose", text))

        async def dispatch(self, text):
            calls.append(("dispatch", text))

    class _Sessions:
        def __init__(self):
            self.created = []

        def get(self, session_id):
            assert session_id == "s3"
            return None

        def get_or_create(self, *, session_id, agent, storage_root=None):
            self.created.append((session_id, agent, storage_root))
            return _Session()

    class _LensAgent:
        _agent = object()

    sessions = _Sessions()
    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: sessions,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda session_id: _LensAgent() if session_id == "s3" else None,
    )
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", None)

    assert _run(agent_factory.enqueue_runtime_message("s3", "wake", "now")) is True
    assert calls == [("impose", "wake")]
    assert len(sessions.created) == 1
    assert sessions.created[0][0] == "s3"
    assert sessions.created[0][1] is _LensAgent._agent


def test_notify_runtime_session_calls_egregore_notify(monkeypatch):
    calls = []

    class _Session:
        def notify(self, message, *, source, level):
            calls.append((message, source, level))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s4"
            return _Session()

    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )

    assert agent_factory.notify_runtime_session(
        "s4",
        "comment",
        source="lens.project_plan_comments",
        level="info",
    ) is True
    assert calls == [("comment", "lens.project_plan_comments", "info")]


def test_notify_runtime_session_materializes_runtime_session_from_cached_agent(monkeypatch):
    calls = []

    class _Session:
        def notify(self, message, *, source, level):
            calls.append((message, source, level))

    class _Sessions:
        def __init__(self):
            self.created = []

        def get(self, session_id):
            assert session_id == "s5"
            return None

        def get_or_create(self, *, session_id, agent, storage_root=None):
            self.created.append((session_id, agent, storage_root))
            return _Session()

    class _LensAgent:
        _agent = object()

    sessions = _Sessions()
    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: sessions,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda session_id: _LensAgent() if session_id == "s5" else None,
    )
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", None)

    assert agent_factory.notify_runtime_session(
        "s5",
        "comment",
        source="lens.project_plan_comments",
        level="info",
    ) is True
    assert calls == [("comment", "lens.project_plan_comments", "info")]
    assert len(sessions.created) == 1
    assert sessions.created[0][0] == "s5"
    assert sessions.created[0][1] is _LensAgent._agent
