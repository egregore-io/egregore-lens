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
        "message": "[lens] Comment on T-1 · Fix it\nTH-1#1 from User:\nCheck this",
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
