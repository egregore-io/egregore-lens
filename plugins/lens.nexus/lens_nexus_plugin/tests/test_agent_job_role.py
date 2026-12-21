"""Contract tests for neutral metadata.role plumbing and set_agent_job_role RPC."""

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
                        "agentId": "a_mentor",
                        "name": "mentor",
                        "sessionId": "s_mentor",
                        "agent": "codex",
                        "kind": "agent",
                        "tier": "agent",
                        "presence": "online",
                        "currentWork": "Building UI",
                    },
                    {
                        "agentId": None,
                        "name": "Overseer",
                        "sessionId": "s_overseer",
                        "kind": "human",
                        "tier": "admin",
                        "presence": "online",
                    },
                ],
            )
        if request.url.path == "/api/v1/agents/a_mentor":
            return httpx.Response(
                200,
                json={
                    "agent": {
                        "agentId": "a_mentor",
                        "name": "mentor",
                        "tier": "agent",
                        "disabled": False,
                    },
                    "runtimes": [],
                },
            )
        if request.url.path == "/api/v1/agents/a_mentor/metadata":
            return httpx.Response(
                200,
                json={
                    "metadata": {
                        "role": "  builder-ui  ",
                        "lens": {
                            "project": "egregore-lens",
                            "role": "ui",
                            "jobRole": "legacy-ignored",
                        },
                    }
                },
            )
        raise AssertionError(f"unexpected path {request.url.path}")

    _mock_async_client(monkeypatch, handler)

    members_result = _run(backend.members(NexusEmptyArgs(), app_handle=object()))
    mentor_member = members_result.members[0]
    assert mentor_member.job_role == "builder-ui"
    assert mentor_member.project == "egregore-lens"
    assert mentor_member.tier == "agent"
    assert mentor_member.kind == "agent"
    assert mentor_member.model_dump(by_alias=True)["jobRole"] == "builder-ui"

    operator_member = members_result.members[1]
    assert operator_member.job_role is None
    assert operator_member.tier == "admin"

    show_result = _run(backend.agent_show(NexusAgentArgs(agentId="a_mentor"), app_handle=object()))
    assert show_result.agent.job_role == "builder-ui"
    assert show_result.agent.tier == "agent"
    assert show_result.agent.model_dump(by_alias=True)["jobRole"] == "builder-ui"


def test_agent_role_reads_neutral_metadata_role_without_lens_subobject(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    def handler(request: httpx.Request):
        if request.url.path == "/api/v1/agents/a_courier":
            return httpx.Response(
                200,
                json={
                    "agent": {
                        "agentId": "a_courier",
                        "name": "courier",
                        "tier": "agent",
                        "disabled": False,
                    },
                    "runtimes": [],
                },
            )
        if request.url.path == "/api/v1/agents/a_courier/metadata":
            return httpx.Response(200, json={"metadata": {"role": "reviewer"}})
        raise AssertionError(f"unexpected path {request.url.path}")

    _mock_async_client(monkeypatch, handler)
    show_result = _run(backend.agent_show(NexusAgentArgs(agentId="a_courier"), app_handle=object()))
    assert show_result.agent.job_role == "reviewer"
    assert show_result.agent.project is None
    assert show_result.agent.role is None


def _apply_rfc7396_merge_patch(target: dict, patch: dict) -> dict:
    out = dict(target)
    for key, value in patch.items():
        if value is None:
            out.pop(key, None)
        elif isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _apply_rfc7396_merge_patch(out[key], value)
        else:
            out[key] = value
    return out


def test_set_agent_job_role_sets_and_clears_via_narrow_merge_patch_preserving_concurrent_siblings(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    stored_metadata = {
        "lens": {
            "project": "lens",
            "role": "builder",
        },
        "other": {"revision": 1},
    }
    seen_methods: list[str] = []
    patch_payloads: list[dict] = []

    def handler(request: httpx.Request):
        seen_methods.append(request.method)
        if request.url.path == "/api/v1/agents/a_mentor/metadata" and request.method == "PATCH":
            body = json.loads(request.content.decode("utf-8"))
            patch_payloads.append(body)
            # Simulate concurrent sibling write on first PATCH before it lands on server.
            if len(patch_payloads) == 1:
                stored_metadata["other"] = {"revision": 2}
            merged = _apply_rfc7396_merge_patch(stored_metadata, body["metadata"])
            stored_metadata.clear()
            stored_metadata.update(merged)
            return httpx.Response(200, json={"metadata": stored_metadata})
        raise AssertionError(f"unexpected {request.method} {request.url.path}")

    _mock_async_client(monkeypatch, handler)

    # Set jobRole: sends ONLY ONE narrow PATCH, ZERO GETs.
    res_set = _run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(
                agentRef="a_mentor",
                jobRole="builder-ui",
                expectedGatewayUrl="http://localhost:19999",
            ),
            app_handle=object(),
        )
    )
    assert res_set.model_dump(by_alias=True) == {
        "ok": True,
        "agentRef": "a_mentor",
        "jobRole": "builder-ui",
    }
    assert seen_methods == ["PATCH"]
    assert patch_payloads[0] == {"metadata": {"role": "builder-ui"}}
    assert stored_metadata == {
        "role": "builder-ui",
        "lens": {
            "project": "lens",
            "role": "builder",
        },
        "other": {"revision": 2},
    }

    # Simulate another concurrent sibling update before clearing jobRole.
    stored_metadata["other"] = {"revision": 3}

    # Clear jobRole (None): sends ONLY ONE narrow PATCH with null, ZERO GETs.
    res_clear = _run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(
                agentRef="a_mentor",
                jobRole=None,
                expectedGatewayUrl="http://localhost:19999",
            ),
            app_handle=object(),
        )
    )
    assert res_clear.model_dump(by_alias=True) == {
        "ok": True,
        "agentRef": "a_mentor",
        "jobRole": None,
    }
    assert seen_methods == ["PATCH", "PATCH"]
    assert patch_payloads[1] == {"metadata": {"role": None}}
    assert stored_metadata == {
        "lens": {
            "project": "lens",
            "role": "builder",
        },
        "other": {"revision": 3},
    }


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
                    agentRef="a_mentor",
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
    resolve_count = 0

    async def resolve_gateway():
        nonlocal resolve_count
        resolve_count += 1
        if resolve_count == 1:
            # First call captures Gateway A in _source_client; switch storage before _patch_json dispatches.
            backend._host.storage.gateway_url = "http://127.0.0.1:29999"
            return "http://127.0.0.1:19999", "test"
        return backend._host.storage.gateway_url, "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    def handler(request: httpx.Request):
        seen_requests.append(f"{request.method}:{request.url}")
        raise AssertionError("PATCH must not dispatch after gateway switched")

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError, match="scope changed"):
        _run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(
                    agentRef="a_mentor",
                    jobRole="reviewer",
                    expectedGatewayUrl=None,
                ),
                app_handle=object(),
            )
        )
    assert seen_requests == []
