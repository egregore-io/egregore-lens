"""Phase 6a: turn control — per-session agent registry + stop_send.

Exercises the runtime_registry cache and that ``stop_send`` cancels the in-flight
task and clears it. No live agent needed.
"""
import asyncio

from lens.domains.sessions.service import SessionsService
from lens.runtime.egregore_adapter import runtime_registry as rr
from lens.schemas import StopSendArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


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
