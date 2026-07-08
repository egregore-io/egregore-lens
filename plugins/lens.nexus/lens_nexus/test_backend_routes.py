import asyncio
import json
import threading
from collections import deque

import httpx

from lens_nexus import backend as backend_module
from lens_nexus import observe as observe_module
from lens_nexus.backend import NexusBackend
from lens_nexus.observe import ObserveReader
from lens_nexus.schemas import (
    NexusCompactArgs,
    NexusAgentLifecycleArgs,
    NexusDeleteThreadArgs,
    NexusPromptArgs,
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


def _mock_sync_client(monkeypatch, handler):
    real_client = backend_module.httpx.Client

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "Client", factory)


def _bare_observe_reader():
    reader = object.__new__(ObserveReader)
    reader.name = "otto"
    reader._base_url = "http://localhost:19999"
    reader._headers = {}
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._lock = threading.Lock()
    reader.live = True
    return reader


def test_observe_reader_connects_to_agui_ws_with_cookie_and_after_id(monkeypatch):
    reader = _bare_observe_reader()
    reader._base_url = "http://localhost:19999/root"
    reader._headers = {
        "Authorization": "Bearer token",
        "Cookie": "nexus_human=h_cookie",
    }
    reader._last_stream_id = "1685811"
    seen = {}

    class _WebSocket:
        async def send_json(self, payload):
            seen.setdefault("sent", []).append(payload)

        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

    class _Connect:
        async def __aenter__(self):
            return _WebSocket()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _Session:
        def __init__(self, **kwargs):
            seen["session_headers"] = kwargs.get("headers")

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def ws_connect(self, url, **kwargs):
            seen["url"] = str(url)
            seen["heartbeat"] = kwargs.get("heartbeat")
            return _Connect()

    monkeypatch.setattr(observe_module.aiohttp, "ClientSession", _Session)

    asyncio.run(reader._run_ws_once())

    assert seen == {
        "session_headers": {
            "Authorization": "Bearer token",
            "Cookie": "nexus_human=h_cookie",
        },
        "url": "ws://localhost:19999/api/agui/ws?session=otto&afterId=1685811",
        "heartbeat": 15,
    }


def test_prompt_sends_input_over_active_observe_ws(monkeypatch):
    class _PromptStorage:
        def get(self, key, default=None):
            if key == "humanCookie":
                return "h_cookie"
            return default

    class _PromptHost:
        storage = _PromptStorage()

    backend = NexusBackend(_PromptHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    sent = {}

    class _Reader:
        live = True

        def tail(self):
            return []

        def send_input(self, text, client_message_id=None, agent_id=None):
            sent["payload"] = {
                "text": text,
                "clientMessageId": client_message_id,
                "agentId": agent_id,
            }

    def ensure(base_url, headers, name):
        sent["ensure"] = {
            "base_url": base_url,
            "headers": headers,
            "name": name,
        }
        return _Reader()

    monkeypatch.setattr(backend._observers, "ensure", ensure)

    result = _run(
        backend.prompt(
            NexusPromptArgs(
                name="otto",
                agentId="a_otto",
                message="status?",
                clientMessageId="lens:otto:m1",
            ),
            object(),
        )
    )

    assert result.model_dump()["ok"] is True
    assert sent == {
        "ensure": {
            "base_url": "http://localhost:19999",
            "headers": {"Cookie": "nexus_human=h_cookie"},
            "name": "otto",
        },
        "payload": {
            "text": "status?",
            "clientMessageId": "lens:otto:m1",
            "agentId": "a_otto",
        },
    }


def test_compact_stays_on_rest_route(monkeypatch):
    class _CompactStorage:
        def get(self, key, default=None):
            if key == "humanCookie":
                return "h_cookie"
            return default

    class _CompactHost:
        storage = _CompactStorage()

    backend = NexusBackend(_CompactHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"ok": True})

    _mock_sync_client(monkeypatch, handler)
    result = _run(backend.compact(NexusCompactArgs(name="otto"), object()))

    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "POST",
        "path": "/api/conversation/compact",
        "body": {"name": "otto"},
    }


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


def test_remove_thread_member_deletes_the_member_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.remove_thread_member(
            NexusThreadMemberArgs(name="smoke thread", member="liv"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "DELETE",
        "path": "/api/v1/threads/smoke%20thread/members/liv",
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
                NexusAgentLifecycleArgs(name="hugo"),
                object(),
            )
        )
        assert result.model_dump()["ok"] is True

    assert seen == [
        ("DELETE", "/api/v1/agents/hugo", "kill=1"),
        ("DELETE", "/api/v1/agents/hugo", "evict=1"),
        ("DELETE", "/api/v1/agents/hugo", "delete=1"),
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


def test_observe_reader_exposes_stable_message_and_stream_ids():
    reader = _bare_observe_reader()

    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m1",'
        '"role":"assistant","streamEventId":"1685811","timestamp":123}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1",'
        '"delta":"hello","streamEventId":"1685811","timestamp":123}'
    )

    row = reader.tail()[-1]
    assert row["id"] == "m1"
    assert row["messageId"] == "m1"
    assert row["streamEventId"] == "1685811"
    assert row["text"] == "hello"


def test_observe_reader_exposes_stable_tool_and_stream_ids():
    reader = _bare_observe_reader()

    reader._consume_line(
        'data: {"type":"TOOL_CALL_START","toolCallId":"tc1",'
        '"toolCallName":"nexus","streamEventId":"1685812","timestamp":124}'
    )
    reader._consume_line(
        'data: {"type":"TOOL_CALL_RESULT","toolCallId":"tc1",'
        '"content":"ok","streamEventId":"1685813","timestamp":125}'
    )

    row = reader.tail()[-1]
    assert row["id"] == "tool:tc1"
    assert row["streamEventId"] == "1685812"
    assert row["tool"]["id"] == "tc1"
    assert row["tool"]["result"] == "ok"


def test_observe_reader_preserves_distinct_rows_when_complete_message_arrives():
    reader = _bare_observe_reader()

    fragments = [
        ("m_partial_1", "Yes. The running instance is `main @ 29", 101),
        ("m_partial_2", "d4f4d`,", 102),
        ("m_partial_3", "which includes the updated Nexus Python bridge.", 103),
    ]
    for message_id, text, stream_id in fragments:
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{stream_id}","timestamp":1000}}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{stream_id}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{stream_id}","timestamp":1000}}'
        )

    complete = (
        "Yes. The running instance is `main @ 29d4f4d`, which includes the "
        "updated Nexus Python bridge."
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m_final",'
        '"role":"assistant","streamEventId":"99","timestamp":1002}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m_final",'
        f'"delta":{json.dumps(complete)},"streamEventId":"99","timestamp":1002}}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_END","messageId":"m_final",'
        '"streamEventId":"99","timestamp":1002}'
    )

    assert [row["text"] for row in reader.tail()] == [
        "Yes. The running instance is `main @ 29",
        "d4f4d`,",
        "which includes the updated Nexus Python bridge.",
        complete,
    ]


def test_observe_reader_preserves_distinct_live_message_fragments():
    reader = _bare_observe_reader()

    fragments = [
        ("m_chunk_1", "The fresh dev instance is up on V"),
        ("m_chunk_2", "ite `"),
        ("m_chunk_3", "146"),
        ("m_chunk_4", "4` and CDP `9297`."),
        ("m_chunk_5", " I’m doing an ocular check now."),
    ]
    for index, (message_id, text) in enumerate(fragments, start=1):
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{200 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{200 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{200 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "The fresh dev instance is up on V",
        "ite `",
        "146",
        "4` and CDP `9297`.",
        " I’m doing an ocular check now.",
    ]


def test_observe_reader_keeps_separate_complete_messages():
    reader = _bare_observe_reader()

    for index, text in enumerate(["First complete.", "Second complete."], start=1):
        message_id = f"m_complete_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{300 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{300 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{300 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "First complete.",
        "Second complete.",
    ]


def test_observe_reader_keeps_similar_complete_messages():
    reader = _bare_observe_reader()

    for index, text in enumerate(
        ["I can do that safely.", "I can do that safely now."],
        start=1,
    ):
        message_id = f"m_similar_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{400 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{400 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{400 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "I can do that safely.",
        "I can do that safely now.",
    ]


def test_observe_reader_keeps_identical_complete_messages_with_distinct_ids():
    reader = _bare_observe_reader()

    for index in range(1, 3):
        message_id = f"m_repeat_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{450 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            '"delta":"Noted.","streamEventId":"'
            f'{450 + index}","timestamp":1000}}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{450 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == ["Noted.", "Noted."]


def test_observe_reader_does_not_merge_distinct_agent_messages():
    reader = _bare_observe_reader()

    for index, text in enumerate(
        ["This is a real first sentence.", "this is a separate second sentence."],
        start=1,
    ):
        message_id = f"m_distinct_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{500 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{500 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{500 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "This is a real first sentence.",
        "this is a separate second sentence.",
    ]
