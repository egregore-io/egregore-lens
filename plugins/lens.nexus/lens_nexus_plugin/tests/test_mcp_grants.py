"""tests: Nexus-owned MCP Hub grant pass-through commands and admin path fence."""
from __future__ import annotations

import asyncio
from typing import Any

import pytest
from pydantic import ValidationError

from lens.plugin.host import PluginCommandError
from lens_nexus_plugin.backend import NexusBackend, _validate_link_admin_request
from lens_nexus_plugin.bridge_models import (
    NexusAgentToolRequirementsArgs,
    NexusMcpGrantsAuditArgs,
    NexusMcpGrantsEffectiveArgs,
    NexusMcpGrantsGlobalArgs,
    NexusMcpGrantsListArgs,
    NexusMcpGrantsResetArgs,
    NexusMcpGrantsSetArgs,
    NexusMcpGrantsSetGlobalArgs,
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
    _validate_link_admin_request("GET", "/api/v1/mcp/grants/global")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/grant")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/revoke")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/reset")
    _validate_link_admin_request("POST", "/api/v1/mcp/grants/global")

    for method, bad_path in [
        ("POST", "/api/v1/mcp/grants"),
        ("DELETE", "/api/v1/mcp/grants"),
        ("DELETE", "/api/v1/mcp/grants/global"),
        ("PUT", "/api/v1/mcp/grants/global"),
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
                        "agentId": "a_auditor",
                        "agentName": "auditor",
                        "target": "playwright/browser_click",
                        "effect": "deny",
                        "updatedAt": 1797600000,
                        "updatedBy": "operator:Lens:overseer",
                        "note": "Read-only QA",
                    }
                ],
            },
            ("POST", "/api/v1/mcp/grants/grant"): {
                "revision": 8,
                "changed": True,
                "entry": {
                    "agentId": "a_auditor",
                    "agentName": "auditor",
                    "target": "playwright",
                    "effect": "allow",
                    "updatedAt": 1797600010,
                    "updatedBy": "operator:Lens:overseer",
                    "note": "Approved",
                },
            },
            ("POST", "/api/v1/mcp/grants/revoke"): {
                "revision": 9,
                "changed": True,
                "entry": {
                    "agentId": "a_auditor",
                    "agentName": "auditor",
                    "target": "playwright/browser_click",
                    "effect": "deny",
                    "updatedAt": 1797600020,
                    "updatedBy": "operator:Lens:overseer",
                },
            },
            ("POST", "/api/v1/mcp/grants/reset"): {
                "revision": 10,
                "agentId": "a_auditor",
                "agentName": "auditor",
                "removedCount": 2,
            },
            ("GET", "/api/v1/mcp/grants/effective"): {
                "revision": 10,
                "agentId": "a_auditor",
                "agentName": "auditor",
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
                        "actor": "operator:Lens:overseer",
                        "op": "reset",
                        "agentId": "a_auditor",
                        "agentName": "auditor",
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
            NexusMcpGrantsListArgs(**scope, agent="a_auditor", provider="playwright"), None  # type: ignore[arg-type]
        )
    )
    assert listed.model_dump(by_alias=True)["defaultPolicy"] == "allow_local"
    assert listed.model_dump(by_alias=True)["grants"][0]["target"] == "playwright/browser_click"

    granted = asyncio.run(
        backend.mcp_grants_grant(
            NexusMcpGrantsSetArgs(**scope, agent="a_auditor", target="playwright", note="Approved", expectedRevision=7),
            None,  # type: ignore[arg-type]
        )
    )
    assert granted.model_dump(by_alias=True)["revision"] == 8
    assert granted.model_dump(by_alias=True)["changed"] is True

    revoked = asyncio.run(
        backend.mcp_grants_revoke(
            NexusMcpGrantsSetArgs(**scope, agent="a_auditor", target="playwright/browser_click", expectedRevision=8),
            None,  # type: ignore[arg-type]
        )
    )
    assert revoked.model_dump(by_alias=True)["entry"]["effect"] == "deny"

    reset = asyncio.run(
        backend.mcp_grants_reset(
            NexusMcpGrantsResetArgs(**scope, agent="a_auditor", expectedRevision=9),
            None,  # type: ignore[arg-type]
        )
    )
    assert reset.model_dump(by_alias=True)["removedCount"] == 2

    eff = asyncio.run(
        backend.mcp_grants_effective(
            NexusMcpGrantsEffectiveArgs(**scope, agent="a_auditor"),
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
        ("GET", "/api/v1/mcp/grants", {"agent": "a_auditor", "provider": "playwright"}),
        ("POST", "/api/v1/mcp/grants/grant", {"agent": "a_auditor", "target": "playwright", "note": "Approved", "expectedRevision": 7}),
        ("POST", "/api/v1/mcp/grants/revoke", {"agent": "a_auditor", "target": "playwright/browser_click", "expectedRevision": 8}),
        ("POST", "/api/v1/mcp/grants/reset", {"agent": "a_auditor", "expectedRevision": 9}),
        ("GET", "/api/v1/mcp/grants/effective", {"agent": "a_auditor"}),
        ("GET", "/api/v1/mcp/grants/audit", {"limit": "25"}),
    ]


def test_mcp_grants_rejects_bad_args_and_mismatched_source_fence() -> None:
    with pytest.raises(ValidationError):
        NexusMcpGrantsAuditArgs(limit=0)
    with pytest.raises(ValidationError):
        NexusMcpGrantsAuditArgs(limit=201)
    with pytest.raises(ValidationError):
        NexusMcpGrantsSetArgs(agent="a_auditor", target="playwright", unknownField="x")  # type: ignore[call-arg]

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
                NexusMcpGrantsEffectiveArgs(agent="a_auditor", expectedGatewayUrl="http://127.0.0.1:9999"),
                None,  # type: ignore[arg-type]
            )
        )
    assert transport.calls == []


def test_mcp_grants_global_and_set_global_wire_shapes_and_effective_blocking_fields() -> None:
    transport = _StubTransport(
        {
            ("GET", "/api/v1/mcp/grants/global"): {
                "revision": 12,
                "defaultPolicy": "deny_all",
                "migrationVersion": 1,
                "enforceDenyAll": True,
                "disabledProviders": ["chrome"],
                "disabledTools": ["playwright/browser_click"],
                "providers": [
                    {
                        "providerId": "playwright",
                        "displayName": "Playwright",
                        "online": True,
                        "enabled": True,
                        "source": "plugin",
                        "pluginId": "mcp.playwright",
                        "pluginDisplayName": "Playwright Plugin",
                        "tools": [
                            {
                                "toolId": "browser_click",
                                "wireName": "playwright__browser_click",
                                "enabled": False,
                            }
                        ],
                    }
                ],
            },
            ("POST", "/api/v1/mcp/grants/global"): {
                "revision": 13,
                "target": "playwright/browser_click",
                "enabled": True,
                "changed": True,
                "notifiedSessions": 4,
            },
            ("GET", "/api/v1/mcp/grants/effective"): {
                "revision": 13,
                "agentId": "a_auditor",
                "agentName": "auditor",
                "origin": "local",
                "defaultPolicy": "deny_all",
                "overrides": [],
                "providers": [
                    {
                        "providerId": "chrome",
                        "displayName": "Chrome",
                        "online": True,
                        "allowed": False,
                        "effect": "deny",
                        "reason": "Disabled globally",
                        "matchedTarget": "chrome",
                        "isOverride": False,
                        "globalEnabled": False,
                        "blockedBy": "global_provider",
                        "canGrantForAgent": False,
                        "tools": [
                            {
                                "toolId": "navigate",
                                "wireName": "chrome__navigate",
                                "allowed": False,
                                "effect": "deny",
                                "reason": "Disabled globally",
                                "matchedTarget": "chrome",
                                "isOverride": False,
                                "globalEnabled": False,
                                "blockedBy": "global_provider",
                                "canGrantForAgent": False,
                            }
                        ],
                    }
                ],
            },
        }
    )
    backend = _make_backend(transport)
    scope = {"expectedGatewayUrl": "http://127.0.0.1:4197", "expectedSourceGeneration": "gen-1"}

    glob = asyncio.run(
        backend.mcp_grants_global(NexusMcpGrantsGlobalArgs(**scope), None)  # type: ignore[arg-type]
    ).model_dump(by_alias=True)
    assert glob["revision"] == 12
    assert glob["enforceDenyAll"] is True
    assert glob["disabledProviders"] == ["chrome"]
    assert glob["providers"][0]["tools"][0]["enabled"] is False

    mut = asyncio.run(
        backend.mcp_grants_set_global(
            NexusMcpGrantsSetGlobalArgs(
                **scope,
                target="playwright/browser_click",
                enabled=True,
                note="Re-enable click",
                expectedRevision=12,
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert mut == {
        "revision": 13,
        "target": "playwright/browser_click",
        "enabled": True,
        "changed": True,
        "notifiedSessions": 4,
    }

    # Wildcard '*' is strictly forbidden on global switches.
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.mcp_grants_set_global(
                NexusMcpGrantsSetGlobalArgs(**scope, target="*", enabled=False),
                None,  # type: ignore[arg-type]
            )
        )

    eff = asyncio.run(
        backend.mcp_grants_effective(
            NexusMcpGrantsEffectiveArgs(**scope, agent="a_auditor"),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    prov = eff["providers"][0]
    assert prov["globalEnabled"] is False
    assert prov["blockedBy"] == "global_provider"
    assert prov["canGrantForAgent"] is False
    assert prov["tools"][0]["canGrantForAgent"] is False

    assert transport.calls == [
        ("GET", "/api/v1/mcp/grants/global", None),
        (
            "POST",
            "/api/v1/mcp/grants/global",
            {
                "target": "playwright/browser_click",
                "enabled": True,
                "note": "Re-enable click",
                "expectedRevision": 12,
            },
        ),
        ("GET", "/api/v1/mcp/grants/effective", {"agent": "a_auditor"}),
    ]


def test_agent_tool_requirements_aggregates_roles_and_skills_readonly(tmp_path) -> None:
    import json
    from lens_nexus_plugin import backend as backend_module

    class _MemStorage:
        def __init__(self) -> None:
            self._data: dict[str, Any] = {}
            self.writes = 0

        def get(self, key: str, default: Any = None) -> Any:
            return self._data.get(key, default)

        def set(self, key: str, value: Any) -> None:
            self.writes += 1
            self._data[key] = value

    class _FakeHost:
        def __init__(self, storage: _MemStorage) -> None:
            self.storage = storage

        def command(self, fn: Any) -> None:
            pass

    data_home = tmp_path / "lens-data"
    (data_home / "projects" / "proj-1").mkdir(parents=True, exist_ok=True)
    (data_home / "role-defaults.json").write_text(
        json.dumps(
            {
                "version": 1,
                "revision": 1,
                "roles": {
                    "qa": {
                        "skills": ["browser-qa"],
                        "hubGrants": {"playwright": "allow", "memory": "deny"},
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    (data_home / "projects" / "proj-1" / "roles.json").write_text(
        json.dumps(
            {
                "version": 1,
                "revision": 1,
                "customRoles": [{"id": "qa", "label": "QA Engineer"}],
                "roles": {"qa": {"skills": ["browser-qa"]}},
            }
        ),
        encoding="utf-8",
    )

    storage = _MemStorage()
    backend = backend_module.NexusBackend(_FakeHost(storage))
    backend._standing_instructions_data_home = lambda: data_home  # type: ignore[method-assign]
    store = backend._require_agent_config_store()
    store.set_project_member("proj-1", "a_tester", role_id="qa", set_default_project=True)
    writes_before = storage.writes

    res = store.compute_agent_tool_requirements(
        agent_id="a_tester",
        project_id="proj-1",
        harness="claude",
        discovered_skills=[
            {
                "name": "browser-qa",
                "description": "QA",
                "source": "project",
                "allowedTools": [
                    "mcp__playwright__browser_snapshot",
                    "mcp__nexus-bus__dm",
                ],
                "requiredMcpServers": ["playwright", "nexus-bus"],
            }
        ],
    )
    assert storage.writes == writes_before
    assert res["agentId"] == "a_tester"
    by_target = {r["target"]: r for r in res["requirements"]}
    assert "memory" not in by_target
    assert "nexus-bus" not in by_target
    assert by_target["playwright"] == {
        "target": "playwright",
        "providerId": "playwright",
        "sources": [
            {"kind": "role", "id": "qa", "label": "QA Engineer"},
            {"kind": "skill", "id": "browser-qa", "label": "browser-qa"},
        ],
    }
    assert by_target["playwright/browser_snapshot"] == {
        "target": "playwright/browser_snapshot",
        "providerId": "playwright",
        "toolId": "browser_snapshot",
        "sources": [
            {"kind": "skill", "id": "browser-qa", "label": "browser-qa"},
        ],
    }
    # Verify backend command wrapper validates args & returns exact schema.
    cmd_res = asyncio.run(
        backend.agent_tool_requirements(
            NexusAgentToolRequirementsArgs(agentId="a_tester", projectId="proj-1"),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert cmd_res["agentId"] == "a_tester"
    assert any(r["target"] == "playwright" for r in cmd_res["requirements"])


def test_observe_member_event_keys_include_mcp_hub_keys() -> None:
    from lens_nexus_plugin.projections.observe import MEMBER_EVENT_KEYS

    assert "mcp-grants" in MEMBER_EVENT_KEYS
    assert "mcp-tools" in MEMBER_EVENT_KEYS
