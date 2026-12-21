"""Legacy watches project live frames without dispatching automatic answers."""
import asyncio
import time
from threading import Event

from lens_nexus.config import NexusAuth
from lens_nexus.models.hook_requests import HookWatch
from lens_nexus.transport.hook_requests import HookStream
from lens_nexus.transport.websocket import SessionTarget
from lens_nexus_plugin.hook_watches import HookWatchRegistry


def test_legacy_watch_projects_only_and_retires_on_reconnect(monkeypatch):
    gateway = "http://127.0.0.1:2"
    auth = NexusAuth(gateway=gateway, bearer="fixture")
    target = SessionTarget(gateway, "journalist", "session")
    other = SessionTarget(gateway, "other", "other-session")
    registry = HookWatchRegistry()
    ready = Event()
    publish, events = {}, []

    async def run(stream, emit):
        stream._owner = asyncio.current_task()
        publish[stream.target.agent_id] = emit
        if len(publish) == 2:
            ready.set()
        await asyncio.Event().wait()


    monkeypatch.setattr(HookStream, "run", run)

    def frame(lane, rid, incarnation="one", *, snapshot=False, overrides=None):
        item = dict(agentId=lane.agent_id, sessionId=lane.session_id, runtimeId="runtime",
                    requestId=rid, method="session/request_permission", createdAtMs=int(time.time() * 1000), params={"options": [
                        {"optionId": "deny", "kind": "reject_once"},
                        {"optionId": "allow", "kind": "allow_once"},
                    ]})
        item.update(overrides or {})
        data = dict(item, t="acp.request", streamIncarnation=incarnation, seq=1)
        if snapshot:
            data.update(t="acp.requests.snapshot", seq=0, items=[item])
        publish[lane.agent_id]({"kind": "frame", "frame": data})

    try:
        for lane in (target, other):
            watch = HookWatch(watchId=lane.agent_id, gatewayUrl=gateway,
                              agentId=lane.agent_id, sessionId=lane.session_id)
            registry.start(watch, gateway, auth, events.append)
        assert ready.wait(2)
        frame(target, "manual", snapshot=True)
        frame(other, "other", snapshot=True)
        frame(target, "form", overrides={"method": "elicitation/create"})
        frame(target, "expired", overrides={"deadlineAtMs": 1})
        frame(target, "only-permanent", overrides={"params": {
            "options": [{"optionId": "always", "kind": "allow_always"}],
        }})
        frame(target, "eligible")
        frame(target, "eligible", "two", snapshot=True)

        # Renewal retires the old stream; only new events reach the UI.
        renewed = NexusAuth(gateway=gateway, bearer="renewed")
        registry.invalidate_all(renewal=(auth, renewed))
        count = len(events)
        frame(target, "old-watch")
        assert len(events) == count
        ready.clear()
        publish.pop(target.agent_id)
        watch = HookWatch(watchId="renewed", gatewayUrl=gateway,
                          agentId=target.agent_id, sessionId=target.session_id)
        registry.start(watch, gateway, renewed, events.append)
        assert ready.wait(2)
        frame(target, "eligible", "renewed", snapshot=True)
        frame(target, "new-offer", "renewed")
        assert events[-1]["frame"]["requestId"] == "new-offer"
        assert not hasattr(registry, "set_auto_approve")
    finally:
        registry.invalidate_all()
        if registry._loop is not None:
            asyncio.run_coroutine_threadsafe(asyncio.sleep(0), registry._loop).result(2)
            registry._loop.call_soon_threadsafe(registry._loop.stop)
            registry._loop_thread.join(2)
            registry._loop.close()
