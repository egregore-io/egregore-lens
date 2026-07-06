import asyncio
import json
import threading
from collections import deque

import httpx

from lens_nexus import backend as backend_module
from lens_nexus.backend import NexusBackend
from lens_nexus.observe import ObserveReader
from lens_nexus.schemas import (
    NexusAgentLifecycleArgs,
    NexusDeleteThreadArgs,
    NexusThreadMemberArgs,
)


class _Storage:
    def get(self, key, default=None):
        return default


class _Host:
    storage = _Storage()


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _backend(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    return backend


def _mock_async_client(monkeypatch, handler):
    real_client = backend_module.httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)


def _bare_observe_reader():
    reader = object.__new__(ObserveReader)
    reader.name = "osprey"
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._lock = threading.Lock()
    reader.live = True
    return reader


def test_delete_thread_uses_thread_delete_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.delete_thread(
            NexusDeleteThreadArgs(name="smoke thread"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "DELETE",
        "path": "/api/v1/threads/smoke%20thread",
    }


def test_add_thread_member_posts_the_member_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.add_thread_member(
            NexusThreadMemberArgs(name="smoke thread", member="liv"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "POST",
        "path": "/api/v1/threads/smoke%20thread/members",
        "body": {"member": "liv"},
    }


def test_agent_lifecycle_uses_delete_agent_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        seen.append((request.method, request.url.path, request.url.query.decode()))
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    for verb in ("kill_agent", "evict_agent", "delete_agent"):
        result = _run(
            getattr(backend, verb)(
                NexusAgentLifecycleArgs(name="harbor"),
                object(),
            )
        )
        assert result.model_dump()["ok"] is True

    assert seen == [
        ("DELETE", "/api/v1/agents/harbor", "kill=1"),
        ("DELETE", "/api/v1/agents/harbor", "evict=1"),
        ("DELETE", "/api/v1/agents/harbor", "delete=1"),
    ]


def test_observe_reader_keeps_message_content_when_lifecycle_events_share_stream_id():
    reader = _bare_observe_reader()

    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m1",'
        '"role":"assistant","streamEventId":"1685811","timestamp":123}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1",'
        '"delta":"hello","streamEventId":"1685811","timestamp":123}'
    )

    assert reader.tail()[-1]["text"] == "hello"
