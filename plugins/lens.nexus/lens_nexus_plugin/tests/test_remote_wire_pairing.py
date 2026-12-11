"""T-1084 remote Gateway wire pairing (96b94d7a) and write fencing."""

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusCompactArgs,
    NexusCompactStatusArgs,
    NexusSwitchSessionModeArgs,
)


@pytest.mark.parametrize(
    "node,reply_seconds",
    [(None, 0), ("box", 0), ("box", 6)],
    ids=["local-ws", "owner-peer-rest", "owner-peer-rest-ack-after-six-seconds"],
)
def test_compact_uses_the_gateway_route_supported_for_its_lane(monkeypatch, node, reply_seconds):
    gateway = "http://127.0.0.1:4551"
    backend = NexusBackend(SimpleNamespace(storage={
        "gatewayUrl": gateway,
        "bearerGatewayUrl": gateway,
        "bearer": "fixture-operator",
    }))
    name = "claude@box" if node else "claude"
    operations = []

    async def resolve_gateway():
        return gateway, "fixture"

    def http(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert str(request.url) == f"{gateway}/api/conversation/compact"
        assert request.headers["authorization"] == "Bearer fixture-operator"
        body = json.loads(request.content)
        assert body["agentId"] == "a_fixture"
        assert body["expectedSessionId"] == "s_fixture"
        assert body["node"] == "box"
        operations.append("rest")
        # Model a normal accepted reply at six seconds without sleeping or a real peer.
        # The paired Gateway's peer RPC allows 15 seconds. Respect the actual HTTPX
        # read budget carried by the request instead of giving the mock an unlimited wait.
        if reply_seconds:
            read_seconds = request.extensions["timeout"]["read"]
            if read_seconds is not None and read_seconds < reply_seconds:
                raise httpx.ReadTimeout(
                    f"HTTP read budget {read_seconds}s expired before the {reply_seconds}s peer receipt",
                    request=request,
                )
        # conversation.compact.ts: Owner peer POST returns native admission,
        # not a command.done frame or proof the compaction completed.
        return httpx.Response(
            201,
            headers={
                "x-nexus-agent-id": "a_fixture",
                "x-nexus-session-id": "s_fixture",
                "x-nexus-runtime-id": "rt_fixture",
            },
            json={"ok": True, "result": {"started": True, "sessionId": "s_fixture"}},
        )

    real_client = httpx.AsyncClient
    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(
        **{**kwargs, "transport": httpx.MockTransport(http)},
    ))

    class Reader:
        def __init__(self, bound_node):
            self.bound_node = bound_node
            self.result = None

        def send_command(self, command, *, args, client_command_id):
            assert command == "compact"
            operations.append("ws")
            # agui/ws.mjs: gateway-class commands reject every node-bound lane.
            self.result = {"clientCommandId": client_command_id, **(
                {"t": "command.err", "code": "invalid_args",
                 "error": "gateway commands are not supported on remote peer sessions"}
                if self.bound_node else {"t": "command.done", "ok": True}
            )}

        def command_result(self, client_command_id):
            return self.result

    async def session_reader(name, session_id, agent_id, *, expected_gateway_url, expected_node=None):
        assert (agent_id, session_id, expected_gateway_url, expected_node) == (
            "a_fixture", "s_fixture", gateway, node,
        )
        return Reader(expected_node)

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    result = asyncio.run(backend.compact(
        NexusCompactArgs(
            name=name, agentId="a_fixture", sessionId="s_fixture",
            expectedGatewayUrl=gateway, node=node,
        ),
        SimpleNamespace(emit=lambda *_args: None),
    ))

    assert result.ok is True
    assert operations == ["rest" if node else "ws"]


@pytest.mark.parametrize("timeout_source", ["http-read", "gateway-peer"])
def test_remote_compact_reports_an_unconfirmed_dispatch_when_peer_reply_is_lost(
    monkeypatch, timeout_source
):
    gateway = "http://127.0.0.1:4551"
    backend = NexusBackend(SimpleNamespace(storage={
        "gatewayUrl": gateway,
        "bearerGatewayUrl": gateway,
        "bearer": "fixture-operator",
    }))
    posts = []

    async def resolve_gateway():
        return gateway, "fixture"

    def http(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == "/api/conversation/compact"
        posts.append(json.loads(request.content))
        if timeout_source == "http-read":
            raise httpx.ReadTimeout("fixture HTTP receipt expired", request=request)
        # The origin Gateway's 15s peer RPC expires after sending to the peer;
        # it reports the lost acknowledgement as HTTP 504 before Lens's 20s deadline.
        return httpx.Response(504, json={"error": {
            "code": "peer_timeout",
            "message": "peer RPC session.compact timed out on box",
        }})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(
        **{**kwargs, "transport": httpx.MockTransport(http)},
    ))
    with pytest.raises(PluginCommandError) as raised:
        asyncio.run(backend.compact(
            NexusCompactArgs(
                name="claude@box", agentId="a_fixture", sessionId="s_fixture",
                expectedGatewayUrl=gateway, node="box",
            ),
            SimpleNamespace(emit=lambda *_args: None),
        ))

    assert len(posts) == 1, "an unconfirmed compact must not be automatically dispatched again"
    assert "may still have been dispatched" in str(raised.value)


@pytest.mark.parametrize(
    "http_status, payload, expected_status",
    [
        (
            502,
            {"error": "command acknowledgement session mismatch; outcome for the requested session is unconfirmed"},
            "uncertain",
        ),
        (
            409,
            {"error": {"code": "binding_mismatch", "message": "remote home response is missing authoritative binding headers"}},
            "uncertain",
        ),
        (
            403,
            {"error": {"code": "forbidden", "message": "compact is restricted to owner links"}},
            "refused",
        ),
    ],
    ids=["post-submit-result-mismatch", "post-submit-peer-header-mismatch", "pre-submit-owner-refusal"],
)
def test_remote_compact_status_distinguishes_lost_authoritative_receipt_from_refusal(
    monkeypatch, http_status, payload, expected_status
):
    gateway = "http://127.0.0.1:4551"
    backend = NexusBackend(SimpleNamespace(storage={
        "gatewayUrl": gateway,
        "bearerGatewayUrl": gateway,
        "bearer": "fixture-operator",
    }))
    posts = []

    async def resolve_gateway():
        return gateway, "fixture"

    def http(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == "/api/conversation/compact"
        posts.append(json.loads(request.content))
        return httpx.Response(http_status, json=payload)

    real_client = httpx.AsyncClient
    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(
        **{**kwargs, "transport": httpx.MockTransport(http)},
    ))
    args = {
        "name": "claude@box",
        "agentId": "a_fixture",
        "sessionId": "s_fixture",
        "expectedGatewayUrl": gateway,
        "node": "box",
        "clientCommandId": "cc_review_mismatch",
    }
    handle = SimpleNamespace(emit=lambda *_args: None)

    async def compact_and_recover():
        with pytest.raises(PluginCommandError):
            await backend.compact(NexusCompactArgs(**args), handle)
        return await backend.compact_status(NexusCompactStatusArgs(**args), handle)

    recovered = asyncio.run(compact_and_recover())
    assert len(posts) == 1
    assert recovered.client_command_id == args["clientCommandId"]
    assert recovered.status == expected_status


@pytest.mark.parametrize("reply_seconds", [0, 6], ids=["immediate", "within-peer-rpc-budget"])
def test_remote_switch_mode_waits_for_a_valid_peer_receipt(monkeypatch, reply_seconds):
    gateway = "http://127.0.0.1:4551"
    backend = NexusBackend(SimpleNamespace(storage={
        "gatewayUrl": gateway,
        "bearerGatewayUrl": gateway,
        "bearer": "fixture-operator",
    }))
    posts = []

    async def resolve_gateway():
        return gateway, "fixture"

    def http(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == "/api/v1/sessions/s_fixture/switch-mode"
        posts.append(json.loads(request.content))
        # Use the actual request deadline, without sleeping or relying on a real peer.
        read_seconds = request.extensions["timeout"]["read"]
        if read_seconds is not None and read_seconds < reply_seconds:
            raise httpx.ReadTimeout(
                f"HTTP read budget {read_seconds}s expired before a valid {reply_seconds}s mode switch reply",
                request=request,
            )
        return httpx.Response(200, headers={
            "x-nexus-agent-id": "a_fixture",
            "x-nexus-session-id": "s_fixture",
            "x-nexus-runtime-id": "s_fixture",
        }, json={
            "ok": True, "sessionId": "s_fixture", "agentId": "a_fixture",
            "mode": "headless", "transportMode": "acp", "runtimeId": "s_fixture",
        })

    real_client = httpx.AsyncClient
    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(
        **{**kwargs, "transport": httpx.MockTransport(http)},
    ))
    result = asyncio.run(backend.switch_mode(
        NexusSwitchSessionModeArgs(
            name="claude@box", agentId="a_fixture", sessionId="s_fixture",
            expectedGatewayUrl=gateway, node="box", mode="headless",
        ),
        SimpleNamespace(emit=lambda *_args: None),
    ))
    assert result.mode == "headless"
    assert posts == [{"mode": "headless", "agentId": "a_fixture", "node": "box"}]


def test_remote_switch_mode_refuses_before_post_on_same_gateway_source_drift(monkeypatch):
    gateway = "http://127.0.0.1:4551"
    bearer = "fixture-operator"
    backend = NexusBackend(SimpleNamespace(storage={
        "gatewayUrl": gateway,
        "bearerGatewayUrl": gateway,
        "bearer": bearer,
    }))
    generation = backend._session_source_generation
    posts = []

    async def resolve_gateway():
        return gateway, "fixture"

    def http(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == "/api/v1/sessions/s_fixture/switch-mode"
        posts.append(json.loads(request.content))
        return httpx.Response(200, json={
            "ok": True, "sessionId": "s_fixture", "agentId": "a_fixture",
            "mode": "headless", "transportMode": "acp", "runtimeId": "s_fixture",
        })

    async def next_http_client():
        # Source changes while awaiting the outgoing client. Same URL and
        # identical headers are not proof of the captured login incarnation.
        backend._invalidate_session_sources()
        return httpx.AsyncClient(
            base_url=gateway,
            headers={"Authorization": f"Bearer {bearer}"},
            transport=httpx.MockTransport(http),
        ), gateway

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_client", next_http_client)
    with pytest.raises(PluginCommandError, match="(?i)source|operator|sign-in"):
        asyncio.run(backend.switch_mode(
            NexusSwitchSessionModeArgs(
                name="claude@box", agentId="a_fixture", sessionId="s_fixture",
                expectedGatewayUrl=gateway, node="box", mode="headless",
            ),
            SimpleNamespace(emit=lambda *_args: None),
        ))

    assert backend._session_source_generation != generation
    assert posts == [], "rejecting a stale result must not hide an already-dispatched mode switch"
