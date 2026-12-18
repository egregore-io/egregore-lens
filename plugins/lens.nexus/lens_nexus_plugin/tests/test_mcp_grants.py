"""T-1156 tests: Nexus-owned MCP Hub grant pass-through commands and admin path fence."""
from __future__ import annotations

import asyncio
from typing import Any

import pytest
from pydantic import ValidationError

from lens.plugin.host import PluginCommandError
from lens_nexus_plugin.backend import NexusBackend, _validate_link_admin_request
from lens_nexus_plugin.bridge_models import (
    NexusMcpGrantsAuditArgs,
    NexusMcpGrantsEffectiveArgs,
    NexusMcpGrantsListArgs,
    NexusMcpGrantsResetArgs,
    NexusMcpGrantsSetArgs,
)


class _StubTransport:
    def __init__(self, responses: dict[tuple[str, str], Any]) -> None:
        self.responses = responses
        self.calls: list[tuple[str, str, Any]] = []

    async def get(self, path: str, *, params: dict[str, Any] | None = None, anonymous: bool = False) -> Any:
        _validate_link_admin_request("GET", path)
        self.calls.append(("GET", path, params))
        return self.responses[("GET", path)]

    async def post(self, path: str, payload: dict[str, Any]) -> Any:
        _validate_link_admin_request("POST", path)
        self.calls.append(("POST", path, payload))
        return self.responses[("POST", path)]


class _StubClient:
    def __init__(self, transport: _StubTransport) -> None:
        self._t = transport

    async def _transport(self) -> _StubTransport:
        return self._t


def _make_backend(
    transport: _StubTransport,
    *,
    gateway_url: str = "http://127.0.0.1:4197",
    source_generation: str = "gen-1",
) -> NexusBackend:
    backend = NexusBackend.__new__(NexusBackend)
    backend._session_source_generation = source_generation
    backend._gateway_override = gateway_url

    async def _fake_link_client(expected_gateway_url: str | None) -> _StubClient:
        if expected_gateway_url is not None and expected_gateway_url.rstrip("/") != gateway_url.rstrip("/"):
            raise PluginCommandError("link gateway no longer matches the captured gateway", kind="user")
        return _StubClient(transport)

    backend._link_client = _fake_link_client  # type: ignore[method-assign]
    return backend


def test_link_admin_transport_allows_only_exact_mcp_grant_routes_and_methods() -> None:
    _validate_link_admin_request("GET", "/api/v1/mcp/grants")
    _validate_link_admin_request("GET", "/api/v1/mcp/grants/effective")
    _validate_link_admin_request("GET", "/api/v1/mcp/grants/audit")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/grant")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/revoke")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/reset")

    for method, bad_path in [
        ("POST", "/api/v1/mcp/grants"),
        ("DELETE", "/api/v1/mcp/grants"),
        ("PUT", "/api/v1/mcp/grants/grant"),
        ("GET", "/api/v1/mcp/grants/grant"),
        ("GET", "/api/v1/mcp/grants/revoke"),
        ("GET", "/api/v1/mcp/grants/reset"),
        ("POST", "/api/v1/mcp/grants/effective"),
        ("POST", "/api/v1/mcp/grants/audit"),
        ("GET", "/api/v1/mcp/grants/unknown"),
        ("GET", "/api/v1/mcp/grants/../secrets"),
        ("GET", "/api/v1/mcp/acl"),
    ]:
        with pytest.raises(PluginCommandError):
            _validate_link_admin_request(method, bad_path)


def test_mcp_grants_six_commands_pass_through_exact_wire_shapes() -> None:
    transport = _StubTransport(
        {
            ("GET", "/api/v1/mcp/grants"): {
                "revision": 7,
                "defaultPolicy": "allow_local",
                "updatedAt": 1797600000,
                "grants": [
                    {
                        "agentId": "a_vector",
                        "agentName": "vector",
                        "target": "playwright/browser_click",
                        "effect": "deny",
                        "updatedAt": 1797600000,
                        "updatedBy": "operator:Lens:owner",
                        "note": "Read-only QA",
                    }
                ],
            },
            ("POST", "/api/v1/mcp/grants/grant"): {
                "revision": 8,
                "changed": True,
                "entry": {
                    "agentId": "a_vector",
                    "agentName": "vector",
                    "target": "playwright",
                    "effect": "allow",
                    "updatedAt": 1797600010,
                    "updatedBy": "operator:Lens:owner",
                    "note": "Approved",
                },
            },
            ("POST", "/api/v1/mcp/grants/revoke"): {
                "revision": 9,
                "changed": True,
                "entry": {
                    "agentId": "a_vector",
                    "agentName": "vector",
                    "target": "playwright/browser_click",
                    "effect": "deny",
                    "updatedAt": 1797600020,
                    "updatedBy": "operator:Lens:owner",
                },
            },
            ("POST", "/api/v1/mcp/grants/reset"): {
                "revision": 10,
                "agentId": "a_vector",
                "agentName": "vector",
                "removedCount": 2,
            },
            ("GET", "/api/v1/mcp/grants/effective"): {
                "revision": 10,
                "agentId": "a_vector",
                "agentName": "vector",
                "origin": "local",
                "defaultPolicy": "allow_local",
                "overrides": [],
                "providers": [
                    {
                        "providerId": "playwright",
                        "displayName": "Playwright",
                        "online": True,
                        "allowed": True,
                        "effect": "allow",
                        "reason": "Allowed by default policy (allow_local)",
                        "matchedTarget": None,
                        "isOverride": False,
                        "tools": [
                            {
                                "toolId": "browser_click",
                                "wireName": "playwright__browser_click",
                                "allowed": True,
                                "effect": "allow",
                                "reason": "Allowed by default policy (allow_local)",
                                "matchedTarget": None,
                                "isOverride": False,
                            }
                        ],
                    }
                ],
            },
            ("GET", "/api/v1/mcp/grants/audit"): {
                "revision": 10,
                "entries": [
                    {
                        "revision": 10,
                        "at": 1797600030,
                        "actor": "operator:Lens:owner",
                        "op": "reset",
                        "agentId": "a_vector",
                        "agentName": "vector",
                        "removedCount": 2,
                    }
                ],
            },
        }
    )
    backend = _make_backend(transport)
    scope = {"expectedGatewayUrl": "http://127.0.0.1:4197", "expectedSourceGeneration": "gen-1"}

    listed = asyncio.run(
        backend.mcp_grants_list(
            NexusMcpGrantsListArgs(**scope, agent="a_vector", provider="playwright"), None  # type: ignore[arg-type]
        )
    )
    assert listed.model_dump(by_alias=True)["defaultPolicy"] == "allow_local"
    assert listed.model_dump(by_alias=True)["grants"][0]["target"] == "playwright/browser_click"

    granted = asyncio.run(
        backend.mcp_grants_grant(
            NexusMcpGrantsSetArgs(**scope, agent="a_vector", target="playwright", note="Approved", expectedRevision=7),
            None,  # type: ignore[arg-type]
        )
    )
    assert granted.model_dump(by_alias=True)["revision"] == 8
    assert granted.model_dump(by_alias=True)["changed"] is True

    revoked = asyncio.run(
        backend.mcp_grants_revoke(
            NexusMcpGrantsSetArgs(**scope, agent="a_vector", target="playwright/browser_click", expectedRevision=8),
            None,  # type: ignore[arg-type]
        )
    )
    assert revoked.model_dump(by_alias=True)["entry"]["effect"] == "deny"

    reset = asyncio.run(
        backend.mcp_grants_reset(
            NexusMcpGrantsResetArgs(**scope, agent="a_vector", expectedRevision=9),
            None,  # type: ignore[arg-type]
        )
    )
    assert reset.model_dump(by_alias=True)["removedCount"] == 2

    eff = asyncio.run(
        backend.mcp_grants_effective(
            NexusMcpGrantsEffectiveArgs(**scope, agent="a_vector"),
            None,  # type: ignore[arg-type]
        )
    )
    assert eff.model_dump(by_alias=True)["providers"][0]["tools"][0]["wireName"] == "playwright__browser_click"

    audit = asyncio.run(
        backend.mcp_grants_audit(
            NexusMcpGrantsAuditArgs(**scope, limit=25),
            None,  # type: ignore[arg-type]
        )
    )
    assert audit.model_dump(by_alias=True)["entries"][0]["op"] == "reset"

    assert transport.calls == [
        ("GET", "/api/v1/mcp/grants", {"agent": "a_vector", "provider": "playwright"}),
        ("POST", "/api/v1/mcp/grants/grant", {"agent": "a_vector", "target": "playwright", "note": "Approved", "expectedRevision": 7}),
        ("POST", "/api/v1/mcp/grants/revoke", {"agent": "a_vector", "target": "playwright/browser_click", "expectedRevision": 8}),
        ("POST", "/api/v1/mcp/grants/reset", {"agent": "a_vector", "expectedRevision": 9}),
        ("GET", "/api/v1/mcp/grants/effective", {"agent": "a_vector"}),
        ("GET", "/api/v1/mcp/grants/audit", {"limit": "25"}),
    ]


def test_mcp_grants_rejects_bad_args_and_mismatched_source_fence() -> None:
    with pytest.raises(ValidationError):
        NexusMcpGrantsAuditArgs(limit=0)
    with pytest.raises(ValidationError):
        NexusMcpGrantsAuditArgs(limit=201)
    with pytest.raises(ValidationError):
        NexusMcpGrantsSetArgs(agent="a_vector", target="playwright", unknownField="x")  # type: ignore[call-arg]

    transport = _StubTransport({})
    backend = _make_backend(transport, gateway_url="http://127.0.0.1:4197", source_generation="gen-2")

    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.mcp_grants_list(
                NexusMcpGrantsListArgs(expectedGatewayUrl="http://127.0.0.1:4197", expectedSourceGeneration="gen-1"),
                None,  # type: ignore[arg-type]
            )
        )
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.mcp_grants_effective(
                NexusMcpGrantsEffectiveArgs(agent="a_vector", expectedGatewayUrl="http://127.0.0.1:9999"),
                None,  # type: ignore[arg-type]
            )
        )
    assert transport.calls == []
