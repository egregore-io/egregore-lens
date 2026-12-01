"""Contract tests for metadata.lens.jobRole plumbing and set_agent_job_role RPC."""

from __future__ import annotations

import asyncio
import json
import tempfile
from pathlib import Path

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend, PluginCommandError, register
from lens_nexus_plugin.bridge_models import (
    NexusAgentArgs,
    NexusEmptyArgs,
    NexusSetAgentJobRoleArgs,
)


class _Storage:
    def __init__(self, gateway_url: str = "http://localhost:19999"):
        self.gateway_url = gateway_url

    def get(self, key, default=None):
        if key == "bearer":
            return "tok_routes"
        if key == "bearerGatewayUrl":
            return self.gateway_url
        return default


class _Host:
    def __init__(self, gateway_url: str = "http://localhost:19999"):
        self.storage = _Storage(gateway_url)
        self._temporary_storage = tempfile.TemporaryDirectory(prefix="nexus-job-role-")
        self.storage_dir = Path(self._temporary_storage.name)
        self.commands: list[str] = []

    def command(self, fn):
        self.commands.append(fn.__name__)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _mock_async_client(monkeypatch, handler):
    real_async_client = httpx.AsyncClient

    def make_client(*args, **kwargs):
        kwargs.setdefault("transport", httpx.MockTransport(handler))
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", make_client)


def test_set_agent_job_role_command_is_registered():
    host = _Host()
    register(host)
    assert "set_agent_job_role" in host.commands


def test_members_and_agent_show_read_job_role_without_touching_auth_role(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: None)

    def handler(request: httpx.Request):
        if request.url.path == "/api/v1/members":
            return httpx.Response(
                200,
                json=[
                    {
                        "agentId": "a_nel",
                        "name": "nel",
                        "sessionId": "s_nel",
                        "agent": "codex",
                        "kind": "agent",
                        "tier": "agent",
                        "presence": "online",
                        "currentWork": "Building UI",
                    },
                    {
                        "agentId": None,
                        "name": "Earl",
                        "sessionId": "s_earl",
                        "kind": "human",
                        "tier": "admin",
                        "presence": "online",
                    },
                ],
            )
        if request.url.path == "/api/v1/agents/a_nel":
            return httpx.Response(
                200,
                json={
                    "agent": {
                        "agentId": "a_nel",
                        "name": "nel",
                        "tier": "agent",
                        "disabled": False,
                    },
                    "runtimes": [],
                },
            )
        if request.url.path == "/api/v1/agents/a_nel/metadata":
            return httpx.Response(
                200,
                json={
                    "metadata": {
                        "lens": {
                            "project": "egregore-lens",
                            "role": "ui",
                            "jobRole": "  builder-ui  ",
                        }
                    }
                },
            )
        raise AssertionError(f"unexpected path {request.url.path}")

    _mock_async_client(monkeypatch, handler)

    members_result = _run(backend.members(NexusEmptyArgs(), app_handle=object()))
    nel_member = members_result.members[0]
    assert nel_member.job_role == "builder-ui"
    assert nel_member.project == "egregore-lens"
    assert nel_member.tier == "agent"
    assert nel_member.kind == "agent"
    assert nel_member.model_dump(by_alias=True)["jobRole"] == "builder-ui"

    earl_member = members_result.members[1]
    assert earl_member.job_role is None
    assert earl_member.tier == "admin"

    show_result = _run(backend.agent_show(NexusAgentArgs(agentId="a_nel"), app_handle=object()))
    assert show_result.agent.job_role == "builder-ui"
    assert show_result.agent.tier == "agent"
    assert show_result.agent.model_dump(by_alias=True)["jobRole"] == "builder-ui"


def test_set_agent_job_role_sets_and_clears_while_preserving_sibling_metadata(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    stored_metadata = {
        "lens": {
            "project": "egregore-lens",
            "role": "builder",
        },
        "customKey": {"keep": True},
    }
    patch_payloads = []

    def handler(request: httpx.Request):
        if request.url.path == "/api/v1/agents/a_nel/metadata" and request.method == "GET":
            return httpx.Response(200, json={"metadata": stored_metadata})
        if request.url.path == "/api/v1/agents/a_nel/metadata" and request.method == "PATCH":
            body = json.loads(request.content.decode("utf-8"))
            patch_payloads.append(body)
            stored_metadata.clear()
            stored_metadata.update(body["metadata"])
            return httpx.Response(200, json={"metadata": stored_metadata})
        raise AssertionError(f"unexpected {request.method} {request.url.path}")

    _mock_async_client(monkeypatch, handler)

    # Set jobRole.
    res_set = _run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(
                agentRef="a_nel",
                jobRole="builder-ui",
                expectedGatewayUrl="http://localhost:19999",
            ),
            app_handle=object(),
        )
    )
    assert res_set.model_dump(by_alias=True) == {
        "ok": True,
        "agentRef": "a_nel",
        "jobRole": "builder-ui",
    }
    assert stored_metadata == {
        "lens": {
            "project": "egregore-lens",
            "role": "builder",
            "jobRole": "builder-ui",
        },
        "customKey": {"keep": True},
    }

    # Clear jobRole (empty string or None) removes only jobRole and preserves sibling metadata.
    res_clear = _run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(
                agentRef="a_nel",
                jobRole=None,
                expectedGatewayUrl="http://localhost:19999",
            ),
            app_handle=object(),
        )
    )
    assert res_clear.model_dump(by_alias=True) == {
        "ok": True,
        "agentRef": "a_nel",
        "jobRole": None,
    }
    assert stored_metadata == {
        "lens": {
            "project": "egregore-lens",
            "role": "builder",
        },
        "customKey": {"keep": True},
    }
    assert len(patch_payloads) == 2


def test_set_agent_job_role_rejects_stale_gateway_and_empty_agent_ref(monkeypatch):
    backend = NexusBackend(_Host("http://localhost:19999"))

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    called = False

    def handler(request: httpx.Request):
        nonlocal called
        called = True
        return httpx.Response(200, json={})

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError, match="gateway"):
        _run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(
                    agentRef="a_nel",
                    jobRole="reviewer",
                    expectedGatewayUrl="http://localhost:29999",
                ),
                app_handle=object(),
            )
        )
    assert called is False

    with pytest.raises(PluginCommandError, match="agentRef"):
        _run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(
                    agentRef="   ",
                    jobRole="reviewer",
                ),
                app_handle=object(),
            )
        )
    assert called is False


def test_set_agent_job_role_pins_captured_scope_even_without_expected_gateway_url(monkeypatch):
    backend = NexusBackend(_Host("http://127.0.0.1:19999"))
    seen_requests: list[str] = []

    async def resolve_gateway():
        return backend._host.storage.gateway_url, "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    def handler(request: httpx.Request):
        seen_requests.append(f"{request.method}:{request.url}")
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_nel/metadata":
            # Simulate gateway switch mid-flight between GET and PATCH.
            backend._host.storage.gateway_url = "http://127.0.0.1:29999"
            return httpx.Response(200, json={"metadata": {"lens": {"project": "egregore-lens"}}})
        if request.method == "PATCH" and request.url.path == "/api/v1/agents/a_nel/metadata":
            raise AssertionError("PATCH must not dispatch after gateway switched")
        raise AssertionError(f"unexpected {request.method} {request.url}")

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError, match="scope changed"):
        _run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(
                    agentRef="a_nel",
                    jobRole="reviewer",
                    expectedGatewayUrl=None,
                ),
                app_handle=object(),
            )
        )
    assert seen_requests == ["GET:http://127.0.0.1:19999/api/v1/agents/a_nel/metadata"]
