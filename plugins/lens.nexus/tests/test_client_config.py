from __future__ import annotations

import json

import httpx
import pytest

from lens_nexus import Nexus
from lens_nexus.config import NexusAuth, resolve_gateway
from lens_nexus.errors import NexusConfigError


@pytest.mark.asyncio
async def test_discovery_uses_live_canonical_record_after_dead_manual_candidate(
    tmp_path,
) -> None:
    (tmp_path / "gateway.json").write_text(
        json.dumps({"url": "http://127.0.0.1:4551", "pid": 42})
    )
    probed: list[str] = []

    async def probe(url: str) -> bool:
        probed.append(url)
        return url == "http://127.0.0.1:4551"

    resolved = await resolve_gateway(
        env_url=None,
        manual_url="http://127.0.0.1:4000",
        nexus_home=tmp_path,
        legacy_url=None,
        probe=probe,
        pid_alive=lambda pid: pid == 42,
    )

    assert resolved.url == "http://127.0.0.1:4551"
    assert resolved.source == "discovery"
    assert probed == ["http://127.0.0.1:4000", "http://127.0.0.1:4551"]


@pytest.mark.asyncio
async def test_explicit_gateway_is_loopback_validated_without_discovery() -> None:
    nexus = Nexus(gateway="http://localhost:4551", bearer="token")

    assert nexus.configured_gateway == "http://localhost:4551"
    assert nexus.auth == NexusAuth(bearer="token", gateway="http://localhost:4551")

    with pytest.raises(NexusConfigError, match="not loopback"):
        Nexus(gateway="https://example.com", bearer="token")


@pytest.mark.asyncio
async def test_unconfigured_discovery_fails_loud_with_canonical_hint(tmp_path) -> None:
    with pytest.raises(NexusConfigError, match="nexus gateway not configured"):
        await resolve_gateway(
            env_url=None,
            manual_url=None,
            nexus_home=tmp_path,
            legacy_url=None,
            probe=lambda _url: None,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("features, available", [({}, False), ({"sendNow": True}, True), ({"sendNow": "true"}, False)])
async def test_nexus_status_uses_public_health_and_authenticated_capabilities(features, available) -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        payload = {"ok": True} if request.url.path.endswith("/health") else {"version": 7, "features": features}
        return httpx.Response(200, json=payload, request=request)

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )
    status = await nexus.status()

    assert status.send_now_available is available
    assert status.model_dump(by_alias=True) == {
        **({"sendNowAvailable": True} if available else {}),
        "configured": True,
        "connected": True,
        "gatewayUrl": "http://127.0.0.1:4551",
        "capabilitiesVersion": 7,
        "error": None,
        "writeAuthenticated": True,
    }
    assert [request.url.path for request in requests] == [
        "/api/v1/health",
        "/api/v1/capabilities",
    ]
    assert requests[1].headers["authorization"] == "Bearer token"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "features, available",
    [({}, False), ({"agentAvatar": True}, True), ({"agentAvatar": False}, False), ({"agentAvatar": "true"}, False)],
)
async def test_nexus_status_reads_agent_avatar_capability(features, available) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payload = {"ok": True} if request.url.path.endswith("/health") else {"version": 7, "features": features}
        return httpx.Response(200, json=payload, request=request)

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )
    status = await nexus.status()

    assert status.agent_avatar_available is available
    dumped = status.model_dump(by_alias=True)
    if available:
        assert dumped["agentAvatarAvailable"] is True
    else:
        assert "agentAvatarAvailable" not in dumped


@pytest.mark.asyncio
@pytest.mark.parametrize("models, available", [
    (None, False), ({"version": 1}, False), ({"launchModelEffort": "true"}, False), ({"launchModelEffort": True}, True),
])
async def test_nexus_status_says_whether_a_launch_takes_a_model(models, available) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payload = {"ok": True} if request.url.path.endswith("/health") else {"version": 7, "protocol": {"surfaces": {"harnessModels": models}}}
        return httpx.Response(200, json=payload, request=request)

    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(handler))
    status = await nexus.status()
    assert status.launch_model_available is available
    assert ("launchModelAvailable" in status.model_dump(by_alias=True)) is available


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "features, available",
    [
        ({}, False),
        ({"returnWhenStarting": True}, True),
        ({"returnWhenStarting": False}, False),
        ({"returnWhenStarting": "true"}, False),
    ],
)
async def test_nexus_status_reads_return_when_starting_capability(
    features, available
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payload = (
            {"ok": True}
            if request.url.path.endswith("/health")
            else {"version": 7, "features": features}
        )
        return httpx.Response(200, json=payload, request=request)

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )
    status = await nexus.status()

    assert status.return_when_starting_available is available
    dumped = status.model_dump(by_alias=True)
    if available:
        assert dumped["returnWhenStartingAvailable"] is True
    else:
        assert "returnWhenStartingAvailable" not in dumped


@pytest.mark.asyncio
async def test_nexus_status_does_not_hide_transport_programming_errors() -> None:
    class BrokenTransport:
        gateway = "http://127.0.0.1:4551"
        write_authenticated = False

        async def get(self, _path: str):
            raise ValueError("adapter bug")

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        http_transport=BrokenTransport(),  # type: ignore[arg-type]
    )

    with pytest.raises(ValueError, match="adapter bug"):
        await nexus.status()


@pytest.mark.asyncio
async def test_health_probe_uses_public_health_and_rejects_401(monkeypatch) -> None:
    from lens_nexus import config as nexus_config
    from lens_nexus_plugin import backend as backend_module

    seen_paths: list[str] = []

    def handler_401(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        return httpx.Response(401, json={"error": "unauthorized"}, request=request)

    def handler_200(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        return httpx.Response(200, json={"ok": True}, request=request)

    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        nexus_config.httpx,
        "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(handler_401), **kw),
    )
    monkeypatch.setattr(
        backend_module.httpx,
        "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(handler_401), **kw),
    )
    backend_module._health_cache.clear()
    assert await nexus_config.probe_gateway("http://127.0.0.1:4551") is False
    assert await backend_module._run_gateway_health_probe("http://127.0.0.1:4551") is False
    assert seen_paths == ["/api/v1/health", "/api/v1/health"]

    seen_paths.clear()
    monkeypatch.setattr(
        nexus_config.httpx,
        "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(handler_200), **kw),
    )
    monkeypatch.setattr(
        backend_module.httpx,
        "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(handler_200), **kw),
    )
    backend_module._health_cache.clear()
    assert await nexus_config.probe_gateway("http://127.0.0.1:4551") is True
    assert await backend_module._run_gateway_health_probe("http://127.0.0.1:4551") is True
    assert seen_paths == ["/api/v1/health", "/api/v1/health"]


@pytest.mark.asyncio
async def test_read_message_returns_none_on_404(monkeypatch) -> None:
    from lens_nexus.errors import NexusUpstreamError
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusReadMessageArgs

    class _MissingMessages:
        async def read(self, _message_id: str):
            raise NexusUpstreamError("not found", status_code=404)

    class _FakeClient:
        messages = _MissingMessages()

    backend = NexusBackend.__new__(NexusBackend)
    backend._session_source_generation = None

    async def _fake_nexus():
        return _FakeClient()

    monkeypatch.setattr(backend, "_nexus", _fake_nexus)
    result = await backend.read_message(NexusReadMessageArgs(id="m_missing_404"), None)
    assert result is None
