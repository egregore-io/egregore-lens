"""`nexus.dm_agent`: DM one agent by its stable id, as the operator, through
the plugin's real send path (portable client -> `_IntegrationTransport` ->
`_post_json`), for a Lens comment delivery that needs a receipt (C40). Only
the HTTP client is faked. Every outcome is typed: `accepted` carries the
Gateway's message id; `refused` means nothing was sent; `unknown` means it may
have been sent (a retry with the same idempotency key is safe).
"""
from __future__ import annotations

import json

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import NexusDmAgentArgs
from lens_nexus_plugin.tests.test_backend_routes import _backend, _mock_async_client, _run

GATEWAY = "http://localhost:19999"


def _args(**overrides) -> NexusDmAgentArgs:
    values = {
        "agentId": "a_trisha",
        "name": "trisha",
        "message": '{"type":"message-thread","source":"action-board","payload":{"id":"T-1/TH-1","type":"task","seq":0,"content":"Check this"}}',
        "idempotencyKey": "lens-comment:snap1",
        "expectedGatewayUrl": GATEWAY,
    }
    values.update(overrides)
    return NexusDmAgentArgs.model_validate(values)


def test_an_accepted_dm_returns_the_gateway_message_id(monkeypatch):
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        seen.append({
            "method": request.method,
            "path": request.url.raw_path.decode(),
            "auth": request.headers.get("authorization"),
            "body": json.loads(request.content),
        })
        return httpx.Response(201, json={"messageId": "m_42", "fanout": 1})

    _mock_async_client(monkeypatch, handler)
    result = _run(backend.dm_agent(_args(), object()))

    assert result.model_dump() == {"status": "accepted", "messageId": "m_42", "reason": ""}
    assert seen == [{
        "method": "POST",
        "path": "/api/v1/messages",
        "auth": "Bearer tok_routes",
        "body": {
            "to": {"verb": "dm", "agentId": "a_trisha", "name": "trisha"},
            "body": _args().message,
            "idempotencyKey": "lens-comment:snap1",
        },
    }]


def test_a_dm_for_another_gateway_is_refused_before_anything_is_sent(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    _mock_async_client(monkeypatch, lambda request: calls.append(request) or httpx.Response(201))

    result = _run(backend.dm_agent(_args(expectedGatewayUrl="http://localhost:4100"), object()))

    assert result.status == "refused"
    assert "another Gateway" in result.reason and "nothing was sent" in result.reason
    assert result.message_id is None
    assert calls == []


@pytest.mark.parametrize(
    ("respond", "status", "words"),
    [
        (lambda request: httpx.Response(404, json={"error": "unknown agent a_trisha"}), "refused", "unknown agent"),
        (lambda request: httpx.Response(403, text="forbidden"), "refused", "403"),
        (lambda request: httpx.Response(503, text="daemon busy"), "unknown", "may have been sent"),
        (lambda request: httpx.Response(201, json={"ok": True}), "unknown", "no message id"),
    ],
)
def test_gateway_answers_map_to_typed_outcomes(monkeypatch, respond, status, words):
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, respond)

    result = _run(backend.dm_agent(_args(), object()))

    assert result.status == status
    assert words in result.reason
    assert result.message_id is None


def test_an_unreachable_gateway_is_refused_and_a_lost_answer_is_unknown(monkeypatch):
    backend = _backend(monkeypatch)
    mode = {"fail": "connect"}

    def handler(request):
        if mode["fail"] == "connect":
            raise httpx.ConnectError("connection refused", request=request)
        raise httpx.ReadTimeout("timed out", request=request)

    _mock_async_client(monkeypatch, handler)
    unreachable = _run(backend.dm_agent(_args(), object()))
    assert unreachable.status == "refused"
    assert "not reachable" in unreachable.reason and "nothing was sent" in unreachable.reason

    mode["fail"] = "lost"
    lost = _run(backend.dm_agent(_args(), object()))
    assert lost.status == "unknown"
    assert "may have been sent" in lost.reason


def test_dm_agent_arguments_are_bounded_and_need_the_captured_gateway():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        NexusDmAgentArgs.model_validate({"agentId": "a", "message": "x", "idempotencyKey": "k"})
    with pytest.raises(ValidationError):
        _args(message="")
    with pytest.raises(ValidationError):
        _args(message="x" * 20_001)
    with pytest.raises(ValidationError):
        _args(idempotencyKey="has space")
    with pytest.raises(ValidationError):
        _args(agentId="")


def test_dm_agent_is_registered_as_a_plugin_command():
    registered = []

    class _Host:
        storage = None
        storage_dir = None

        def command(self, fn):
            registered.append(fn.__name__)

    host = _Host()
    try:
        backend_module.register(host)
    except Exception:  # noqa: BLE001 - only the registration list matters here
        pass
    assert "dm_agent" in registered


@pytest.mark.asyncio
async def test_reader_forwards_gateway_message_evidence_without_a_dm_pane(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    backend = _backend(monkeypatch)
    monkeypatch.setattr(backend_module, "_local_operator_display_name", lambda: "Operator")
    host_receive = AsyncMock(return_value=True)
    monkeypatch.setattr(backend._host, "receive_project_message", host_receive, raising=False)
    listener = Mock()
    monkeypatch.setattr(backend_module, "TopicEventReader", listener)
    monkeypatch.setattr(backend, "_ensure_fleet_reader",
                        backend_module.NexusBackend._ensure_fleet_reader.__get__(backend))
    app = SimpleNamespace(emit=Mock())
    content = '{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task","seq":1,"content":"Done"}}'
    reads = []

    def gateway(request):
        reads.append(str(request.url))
        if request.url.path == "/api/v1/members":
            return httpx.Response(200, json={"members": []})
        assert request.url.path == "/api/v1/messages/msg"
        return httpx.Response(200, json={"id": "msg", "from": "Display",
                                        "fromAgentId": "a_sender", "body": content})

    _mock_async_client(monkeypatch, gateway)
    await backend.members(backend_module.NexusEmptyArgs(), app)
    gateway_url, _headers, topics, emit = listener.call_args.args
    assert "sys.dm.Operator" in topics
    # The socket's URL is authoritative, including when a frame claims another one.
    event = {"kind": "message", "topic": "sys.dm.Operator", "messageId": "msg",
             "gatewayUrl": "http://foreign", "from": "Display"}
    await emit(event)
    assert reads[-1] == gateway_url + "/api/v1/messages/msg"
    host_receive.assert_awaited_once_with("nexus", kind="nexus-agent", source=GATEWAY,
                                          sender_id="a_sender", message_id="msg", body=content, app_handle=app)
    app.emit.assert_called_with(backend_module.FLEET_EVENT, event)


@pytest.mark.asyncio
async def test_message_without_gateway_agent_id_never_uses_its_name_or_envelope(monkeypatch):
    from unittest.mock import AsyncMock

    backend = _backend(monkeypatch)
    receive = AsyncMock()
    monkeypatch.setattr(backend._host, "receive_project_message", receive, raising=False)
    message = {"id": "msg", "from": "a_spoof", "body": '{"senderAgentId":"a_spoof"}'}
    _mock_async_client(monkeypatch, lambda _request: httpx.Response(200, json=message))
    await backend._receive_project_message(
        {"kind": "message", "topic": "sys.dm.Operator", "messageId": "msg"},
        GATEWAY, backend_module.NexusAuth(bearer="tok_routes", gateway=GATEWAY), object(),
    )
    receive.assert_not_awaited()


@pytest.mark.asyncio
async def test_lane_notification_reads_gateway_history_and_uses_only_message_sender_evidence(monkeypatch):
    from unittest.mock import AsyncMock

    backend = _backend(monkeypatch)
    receive = AsyncMock()
    monkeypatch.setattr(backend._host, "receive_project_message", receive, raising=False)
    body = '{"type":"message-thread","source":"action-board","payload":{"id":"T-2/TH-5","type":"task","content":"Hi"}}'
    requests = []

    def gateway(request):
        requests.append(request.url.path)
        if request.url.path == "/api/v1/dms/Alias/history":
            return httpx.Response(200, json={"entries": [
                {"from": "Alias", "messageId": "m_1", "body": "ordinary"},
                {"from": "Alias", "messageId": "m_2", "body": body},
            ]})
        assert request.url.path == "/api/v1/messages/m_2"
        return httpx.Response(200, json={"id": "m_2", "from": "Alias",
                                        "senderAgentId": "a_stable", "body": body})

    _mock_async_client(monkeypatch, gateway)
    app = object()
    await backend._receive_project_message(
        {"kind": "message", "dm": "Alias", "topic": "sys.dm.Operator"},
        GATEWAY, backend_module.NexusAuth(bearer="tok_routes", gateway=GATEWAY), app,
    )
    assert requests == ["/api/v1/dms/Alias/history", "/api/v1/messages/m_2"]
    receive.assert_awaited_once_with("nexus", kind="nexus-agent", source=GATEWAY, sender_id="a_stable",
                                     message_id="m_2", body=body, app_handle=app)


def test_gateway_move_after_resolving_the_link_never_dispatches_the_dm(monkeypatch, tmp_path):
    from lens_nexus_plugin.tests.test_backend_routes import _thread_fence_backend

    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path)
    args = _args(expectedGatewayUrl=state["gateway"])
    state["on_resolve"][2] = "gateway"
    assert _run(backend.dm_agent(args, object())).status == "refused"
    assert requests == []
