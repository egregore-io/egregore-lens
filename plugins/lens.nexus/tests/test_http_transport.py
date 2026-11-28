from __future__ import annotations

import httpx
import pytest

from lens_nexus.config import NexusAuth
from lens_nexus.errors import NexusAuthError, NexusUpstreamError
from lens_nexus.transport.http import HttpTransport


@pytest.mark.asyncio
async def test_authenticated_read_and_cookie_csrf_write_headers() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"ok": True}, request=request)

    transport = HttpTransport(
        "http://127.0.0.1:4551",
        auth=NexusAuth(
            human_cookie="human",
            csrf_token="csrf",
            gateway="http://127.0.0.1:4551",
        ),
        client_transport=httpx.MockTransport(handler),
    )

    assert await transport.get("/api/v1/whoami") == {"ok": True}
    assert await transport.post("/api/v1/messages", {"body": "hello"}) == {
        "ok": True
    }
    assert requests[0].headers["cookie"] == "nexus_human=human; nexus_csrf=csrf"
    assert requests[1].headers["x-nexus-csrf"] == "csrf"


@pytest.mark.asyncio
async def test_anonymous_read_strips_identity_and_missing_write_auth_fails_closed() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"ok": True}, request=request)

    transport = HttpTransport(
        "http://127.0.0.1:4551",
        auth=NexusAuth(bearer="token", gateway="http://127.0.0.1:4551"),
        client_transport=httpx.MockTransport(handler),
    )
    await transport.get("/api/v1/dms/Bravo/history", anonymous=True)
    assert "authorization" not in requests[0].headers

    unauthenticated = HttpTransport(
        "http://127.0.0.1:4551",
        client_transport=httpx.MockTransport(handler),
    )
    with pytest.raises(NexusAuthError, match="Sign in"):
        await unauthenticated.post("/api/v1/messages", {"body": "hello"})
    assert len(requests) == 1


@pytest.mark.asyncio
async def test_http_status_network_and_json_failures_are_typed() -> None:
    def rejected(request: httpx.Request) -> httpx.Response:
        return httpx.Response(409, text="conflict", request=request)

    transport = HttpTransport(
        "http://127.0.0.1:4551",
        auth=NexusAuth(bearer="token", gateway="http://127.0.0.1:4551"),
        client_transport=httpx.MockTransport(rejected),
    )
    with pytest.raises(NexusUpstreamError) as conflict:
        await transport.post("/api/v1/messages", {"body": "hello"})
    assert conflict.value.status_code == 409
    assert conflict.value.path == "/api/v1/messages"

    def offline(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("offline", request=request)

    transport = HttpTransport(
        "http://127.0.0.1:4551",
        client_transport=httpx.MockTransport(offline),
    )
    with pytest.raises(NexusUpstreamError, match="unreachable"):
        await transport.get("/api/v1/health")

    def invalid_json(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="not-json", request=request)

    transport = HttpTransport(
        "http://127.0.0.1:4551",
        client_transport=httpx.MockTransport(invalid_json),
    )
    with pytest.raises(NexusUpstreamError, match="invalid JSON"):
        await transport.get("/api/v1/health")


@pytest.mark.asyncio
async def test_inline_exact_agent_query_survives_post_and_explicit_read_params() -> None:
    requests = []

    def receive(request):
        requests.append(request)
        return httpx.Response(200, json={"ok": True})

    transport = HttpTransport(
        "http://127.0.0.1:4551", auth=NexusAuth(bearer="fixture", gateway="http://127.0.0.1:4551"),
        client_transport=httpx.MockTransport(receive),
    )
    await transport.post("/api/v1/sessions/s%2Ftarget/acp?agentId=a%2Ftarget", {})
    await transport.get("/api/v1/sessions/s_target/models", params={"agentId": "a_target"})
    assert dict(requests[0].url.params) == {"agentId": "a/target"}
    assert requests[0].url.raw_path == b"/api/v1/sessions/s%2Ftarget/acp?agentId=a%2Ftarget"
    assert dict(requests[1].url.params) == {"agentId": "a_target"}
