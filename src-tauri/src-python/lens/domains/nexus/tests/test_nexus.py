"""Nexus bridge domain: registration, config handling, read mapping,
fail-loud errors. Gateway HTTP is mocked at the httpx transport layer."""

import asyncio
import json

import httpx
import pytest

import lens.domains.nexus.service as service_module
from lens.domains.nexus.service import NexusGatewayError, NexusService
from lens.runtime.command import _REGISTRY
from lens.schemas.nexus import NexusAgentArgs, NexusEmptyArgs, NexusHistoryArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def _mock_gateway(monkeypatch, handler):
    """Route every AsyncClient the service builds through a MockTransport."""
    real_client = httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(service_module.httpx, "AsyncClient", factory)


def _configure(monkeypatch, url="http://gateway.test"):
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", url)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)


def test_registers_under_nexus_namespace():
    NexusService()
    assert {
        "nexus.status",
        "nexus.threads",
        "nexus.thread_history",
        "nexus.members",
        "nexus.agent_show",
        "nexus.agent_runtimes",
        "nexus.runtimes",
        "nexus.search",
    } <= set(_REGISTRY)


def test_status_unconfigured(tmp_path, monkeypatch):
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    res = _run(NexusService().status(body=NexusEmptyArgs(), app_handle=object()))
    assert res.configured is False and res.connected is False
    assert res.error == "gateway not configured"


def test_status_connected(monkeypatch):
    _configure(monkeypatch)

    def handler(request):
        assert request.url.path == "/api/v1/capabilities"
        return httpx.Response(200, json={"version": 1, "routes": []})

    _mock_gateway(monkeypatch, handler)
    res = _run(NexusService().status(body=NexusEmptyArgs(), app_handle=object()))
    assert res.configured and res.connected
    assert res.capabilities_version == 1
    assert res.gateway_url == "http://gateway.test"


def test_status_unreachable_is_first_class(monkeypatch):
    _configure(monkeypatch)

    def handler(request):
        raise httpx.ConnectError("boom")

    _mock_gateway(monkeypatch, handler)
    res = _run(NexusService().status(body=NexusEmptyArgs(), app_handle=object()))
    assert res.configured and not res.connected
    assert "gateway.test" in (res.error or "")


def test_threads_maps_rows(monkeypatch):
    _configure(monkeypatch)
    rows = [{"name": "egregore-integration", "members": ["hugo"], "lastAt": None}]

    def handler(request):
        assert request.url.path == "/api/v1/threads"
        return httpx.Response(200, json={"threads": rows})

    _mock_gateway(monkeypatch, handler)
    res = _run(NexusService().threads(body=NexusEmptyArgs(), app_handle=object()))
    assert [t.name for t in res.threads] == ["egregore-integration"]
    # camelCase survives the round-trip back to the renderer
    assert res.threads[0].model_dump(by_alias=True)["lastAt"] is None


def test_history_passes_limit_and_maps_from(monkeypatch):
    _configure(monkeypatch)

    def handler(request):
        assert request.url.path == "/api/v1/threads/execs/history"
        assert request.url.params["limit"] == "5"
        return httpx.Response(
            200,
            json={"entries": [{"from": "hugo", "when": 1, "summary": None, "body": "hi"}]},
        )

    _mock_gateway(monkeypatch, handler)
    res = _run(
        NexusService().thread_history(
            body=NexusHistoryArgs(name="execs", limit=5), app_handle=object()
        )
    )
    assert res.entries[0].from_ == "hugo"
    assert res.entries[0].model_dump(by_alias=True)["from"] == "hugo"


def test_gateway_http_error_raises_with_path(monkeypatch):
    _configure(monkeypatch)

    def handler(request):
        return httpx.Response(500, text="kaboom")

    _mock_gateway(monkeypatch, handler)
    with pytest.raises(NexusGatewayError) as err:
        _run(
            NexusService().agent_show(
                body=NexusAgentArgs(agentId="a_1"), app_handle=object()
            )
        )
    assert "/api/v1/agents/a_1" in str(err.value)
    assert "500" in str(err.value)


def test_bearer_header_attached(monkeypatch, tmp_path):
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path))
    (tmp_path / "nexus.json").write_text(
        json.dumps({"gatewayUrl": "http://gateway.test", "bearer": "tok123"})
    )
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    seen = {}

    def handler(request):
        seen["auth"] = request.headers.get("Authorization")
        return httpx.Response(200, json={"threads": []})

    _mock_gateway(monkeypatch, handler)
    res = _run(NexusService().threads(body=NexusEmptyArgs(), app_handle=object()))
    assert res.threads == []
    assert seen["auth"] == "Bearer tok123"
