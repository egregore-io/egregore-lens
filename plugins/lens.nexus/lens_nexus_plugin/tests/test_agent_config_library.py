"""tests: `agent_config_library`, secret-free custom MCP summaries,
`allowed-tools` missing-MCP warnings (`D-120a`), and per-member project override lifecycle."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.agent_config import (
    AgentConfigStore,
    evaluate_skill_warnings,
    summarize_mcp_server_spec,
)
from lens_nexus_plugin.bridge_models import (
    NexusAgentConfigLibraryArgs,
    NexusAgentConfigReadArgs,
    NexusAgentConfigSetScopeArgs,
)


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage: _MemStorage) -> None:
        self.storage = storage
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any) -> None:
        self.commands[fn.__name__] = fn


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _write_skill(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def test_summarize_mcp_server_spec_strips_all_secrets_and_env() -> None:
    stdio_type, stdio_summary = summarize_mcp_server_spec(
        {
            "type": "stdio",
            "command": "npx",
            "args": ["-y", "@acme/mcp-server", "--api-key=sk-super-secret"],
            "env": {"ACME_TOKEN": "top-secret-token"},
        }
    )
    assert stdio_type == "stdio"
    assert stdio_summary == "npx"
    assert "sk-super-secret" not in stdio_summary
    assert "top-secret-token" not in stdio_summary

    http_type, http_summary = summarize_mcp_server_spec(
        {
            "type": "http",
            "url": "https://user:pass@mcp.example.com:8443/v1/secret-path?token=xyz#frag",
            "headers": {"Authorization": "Bearer secret-jwt"},
        }
    )
    assert http_type == "http"
    assert http_summary == "https://mcp.example.com:8443"
    for forbidden in ("user", "pass", "secret-path", "token=xyz", "frag", "secret-jwt"):
        assert forbidden not in http_summary


def test_skill_warnings_detect_disabled_hub_custom_and_unknown_servers_without_auto_enabling(
    tmp_path: Path,
) -> None:
    storage = _MemStorage()
    store = AgentConfigStore(storage, data_home=tmp_path)
    store.set_project_member("proj-1", "a-auditor", role_id="builder", set_default_project=True)

    # Durable role grants playwright, custom server linear, and enables skills
    _write_json(
        tmp_path / "role-defaults.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {
                "builder": {
                    "skills": ["browser-qa", "linear-triage", "unknown-tool-skill"],
                    "mcpServers": {
                        "linear": {
                            "enabled": True,
                            "spec": {"type": "stdio", "command": "linear-mcp"},
                        }
                    },
                    "hubGrants": {"playwright": "allow"},
                }
            },
        },
    )

    # Agent globally disables linear (custom MCP); hubGrants writes are rejected (Hub-owned).
    with pytest.raises(ValueError, match="Nexus MCP Hub"):
        store.set_scope("agent:a-auditor", hub_grants={"playwright": "deny"})
    store.set_scope(
        "agent:a-auditor",
        mcp_servers={"linear": {"enabled": False}},
    )

    discovered = [
        {
            "name": "browser-qa",
            "description": "QA",
            "source": "project",
            "allowedTools": ["mcp__playwright__browser_click", "mcp__nexus-bus__dm"],
            "requiredMcpServers": ["nexus-bus", "playwright"],
        },
        {
            "name": "linear-triage",
            "description": "Triage",
            "source": "user",
            "allowedTools": ["mcp__linear__list_issues"],
            "requiredMcpServers": ["linear"],
        },
        {
            "name": "unknown-tool-skill",
            "description": "Needs mystery server",
            "source": "user",
            "allowedTools": ["mcp__mystery__ping"],
            "requiredMcpServers": ["mystery"],
        },
    ]

    effective = store.resolve_effective_view(
        harness="claude",
        project="proj-1",
        agent_id="a-auditor",
        discovered_skills=discovered,
    )
    assert effective["hasMemberOverrides"] is False

    # Never auto-enabled silently
    assert effective["provenance"]["mcpServers"]["linear"]["enabled"] is False
    assert "hubGrants" not in (effective["launchConfig"] or {})

    warnings = { (w["skill"], w["server"]): w for w in effective["skillWarnings"] }
    # Locked nexus-bus never triggers a warning
    assert ("browser-qa", "nexus-bus") not in warnings

    lin_warn = warnings[("linear-triage", "linear")]
    assert lin_warn["kind"] == "custom_mcp"
    assert lin_warn["reason"] == "disabled_in_scope"
    assert lin_warn["action"] == {
        "scope": "project:proj-1/agent:a-auditor",
        "field": "mcpServers",
        "target": "linear",
        "value": {"enabled": True},
    }

    unk_warn = warnings[("unknown-tool-skill", "mystery")]
    assert unk_warn["kind"] == "unknown"
    assert unk_warn["reason"] == "not_configured"
    assert unk_warn["action"] is None

    # Applying the one-click Turn on action for custom MCP in project:proj-1/agent:a-worker resolves it
    store.set_scope(
        "project:proj-1/agent:a-auditor",
        mcp_servers={"linear": {"enabled": True}},
    )
    after = store.resolve_effective_view(
        harness="claude",
        project="proj-1",
        agent_id="a-auditor",
        discovered_skills=discovered,
    )
    assert after["hasMemberOverrides"] is True
    assert after["projectDelta"]["addedCount"] == 1
    assert [(w["skill"], w["server"]) for w in after["skillWarnings"]] == [
        ("unknown-tool-skill", "mystery")
    ]

    # Resetting project:proj-1/agent:a-worker clears overrides and restores +0/-0
    store.set_scope("project:proj-1/agent:a-auditor", reset=True)
    reset_view = store.resolve_effective_view(
        harness="claude",
        project="proj-1",
        agent_id="a-auditor",
        discovered_skills=discovered,
    )
    assert reset_view["hasMemberOverrides"] is False
    assert reset_view["projectDelta"]["addedCount"] == 0
    assert reset_view["projectDelta"]["removedCount"] == 0
    assert "project:proj-1/agent:a-auditor" not in store.snapshot()["scopes"]


def test_agent_config_library_merges_skills_hub_providers_and_secret_free_custom_mcp(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    data_home = tmp_path / "lens-data"
    cwd.mkdir()
    monkeypatch.setenv("HOME", str(home))

    _write_skill(
        cwd,
        ".claude/skills/browser-qa/SKILL.md",
        "---\nname: browser-qa\ndescription: Browser verification\nallowed-tools: mcp__playwright__browser_click\n---\n",
    )
    _write_skill(
        cwd,
        ".claude/skills/nexus-bus/SKILL.md",
        "---\nname: nexus-bus\ndescription: Nexus bus messaging\n---\n",
    )
    _write_json(
        data_home / "role-defaults.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {
                "builder": {
                    "skills": ["role-only-skill"],
                    "mcpServers": {
                        "github": {
                            "enabled": True,
                            "spec": {
                                "type": "http",
                                "url": "https://user:pw@api.github.com/mcp?secret=1",
                                "headers": {"Authorization": "Bearer secret"},
                            },
                        }
                    },
                    "hubGrants": {"offline-provider": "allow"},
                }
            },
        },
    )

    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: data_home)

    store = backend._require_agent_config_store()
    store.set_scope(
        "agent:a-auditor",
        mcp_servers={
            "local-db": {
                "enabled": True,
                "spec": {
                    "type": "stdio",
                    "command": "uvx",
                    "args": ["mcp-sqlite", "--token=secret"],
                    "env": {"DB_PASS": "hunter2"},
                },
            }
        },
    )

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/api/mcp":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {
                        "tools": [
                            {"name": "dm", "description": "Send a direct message"},
                            {
                                "name": "playwright__browser_click",
                                "description": "Click an element on the page",
                            },
                            {
                                "name": "memory__search",
                                "description": "Search agent memory",
                            },
                        ]
                    },
                },
            )
        if request.method == "GET" and request.url.path == "/api/mcp/grants/effective":
            return httpx.Response(
                200,
                json={
                    "providers": [
                        {
                            "providerId": "playwright",
                            "displayName": "Playwright Browser",
                            "online": True,
                            "tools": [
                                {"toolId": "browser_click", "wireName": "playwright__browser_click"},
                                {"toolId": "browser_snapshot", "wireName": "playwright__browser_snapshot"},
                            ],
                        }
                    ]
                },
            )
        return httpx.Response(404)

    async def _fake_client():
        return (
            httpx.AsyncClient(transport=httpx.MockTransport(_mock_handler)),
            "http://127.0.0.1:7777",
        )

    monkeypatch.setattr(backend, "_client", _fake_client)

    res = asyncio.run(
        backend.agent_config_library(
            NexusAgentConfigLibraryArgs(
                harness="claude",
                cwd=str(cwd),
                project="proj-1",
                agentId="a-auditor",
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    payload = res.model_dump(by_alias=True)

    # Skills merged cleanly with locked nexus-bus and allowed-tools metadata
    skills_by_name = {s["name"]: s for s in payload["skills"]}
    assert skills_by_name["nexus-bus"]["locked"] is True
    assert skills_by_name["browser-qa"]["requiredMcpServers"] == ["playwright"]
    assert skills_by_name["role-only-skill"]["source"] == "role"

    # Hub providers merged cleanly with tool descriptions and locked nexus-bus first
    assert payload["hubProviders"][0]["id"] == "nexus-bus"
    assert payload["hubProviders"][0]["locked"] is True
    assert payload["hubProviders"][0]["connected"] is True
    assert payload["hubProviders"][0]["tools"] == [
        {"name": "dm", "description": "Send a direct message"}
    ]

    hub_by_id = {p["id"]: p for p in payload["hubProviders"]}
    assert hub_by_id["playwright"]["label"] == "Playwright Browser"
    assert hub_by_id["playwright"]["connected"] is True
    assert hub_by_id["playwright"]["tools"] == [
        {"name": "browser_click", "description": "Click an element on the page"},
        {"name": "browser_snapshot"},
    ]
    assert hub_by_id["memory"]["connected"] is True
    assert hub_by_id["offline-provider"]["connected"] is False

    # Custom MCP servers expose command/host summary + probed tools ONLY (zero secrets)
    custom_by_name = {c["name"]: c for c in payload["customMcpServers"]}
    assert custom_by_name["github"] == {
        "name": "github",
        "type": "http",
        "summary": "https://api.github.com",
        "definedInScopes": ["role:builder"],
        "locked": False,
        "tools": [],
    }
    assert custom_by_name["local-db"] == {
        "name": "local-db",
        "type": "stdio",
        "summary": "uvx",
        "definedInScopes": ["agent:a-auditor"],
        "locked": False,
        "tools": [],
    }

    # Gateway mismatch fails closed on live Hub queries and remote gateway skips local skills
    mismatch = asyncio.run(
        backend.agent_config_library(
            NexusAgentConfigLibraryArgs(
                harness="claude",
                cwd=str(cwd),
                project="proj-1",
                agentId="a-auditor",
                expectedGatewayUrl="https://remote.example.com:8443",
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert [s["name"] for s in mismatch["skills"]] == ["role-only-skill"]
    mismatch_hub = {p["id"]: p for p in mismatch["hubProviders"]}
    assert mismatch_hub["nexus-bus"]["connected"] is False
    assert "playwright" not in mismatch_hub
    assert "memory" not in mismatch_hub


def test_agent_config_read_populates_skill_warnings_and_prunes_empty_member_scope(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    data_home = tmp_path / "lens-data"
    cwd.mkdir()
    monkeypatch.setenv("HOME", str(home))

    _write_skill(
        cwd,
        ".claude/skills/browser-qa/SKILL.md",
        "---\nname: browser-qa\ndescription: QA\nallowed-tools: mcp__playwright__browser_click\n---\n",
    )

    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: data_home)

    asyncio.run(
        backend.agent_config_set_scope(
            NexusAgentConfigSetScopeArgs(
                scope="project:proj-1/agent:a-auditor",
                skills={"browser-qa": {"enabled": True}},
            ),
            None,  # type: ignore[arg-type]
        )
    )

    read_res = asyncio.run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(
                harness="claude",
                project="proj-1",
                agentId="a-auditor",
                cwd=str(cwd),
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)

    assert read_res["effective"]["hasMemberOverrides"] is True
    assert len(read_res["effective"]["skillWarnings"]) == 1
    assert read_res["effective"]["skillWarnings"][0]["server"] == "playwright"
    assert read_res["effective"]["skillWarnings"][0]["action"] is None

    # Clearing the key prunes the empty non-default scope cleanly
    mut = asyncio.run(
        backend.agent_config_set_scope(
            NexusAgentConfigSetScopeArgs(
                scope="project:proj-1/agent:a-auditor",
                skills={"browser-qa": None},
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert "project:proj-1/agent:a-auditor" not in mut["scopes"]


def test_slash_scoped_legacy_hub_grants_never_create_phantom_providers_and_writes_are_rejected(
    tmp_path: Path, monkeypatch
) -> None:
    home = tmp_path / "home"
    cwd = tmp_path / "repo"
    data_home = tmp_path / "lens-data"
    cwd.mkdir()
    monkeypatch.setenv("HOME", str(home))

    _write_skill(
        cwd,
        ".claude/skills/browser-qa/SKILL.md",
        "---\nname: browser-qa\ndescription: QA\nallowed-tools: mcp__playwright__browser_click\n---\n",
    )

    # Seed legacy storage.json with slash-scoped hubGrants to verify read-only tolerance.
    storage = _MemStorage(
        {
            "gatewayUrl": "http://127.0.0.1:7777",
            "agentConfig": {
                "version": 2,
                "multiGroupMode": False,
                "groups": {},
                "agentGroups": {},
                "agentRoles": {},
                "agentProjects": {},
                "projectMembers": {},
                "agentDefaultProject": {},
                "migrations": {},
                "scopes": {
                    "defaults": {},
                    "agent:a-auditor": {
                        "skills": {"browser-qa": {"enabled": True}},
                        "hubGrants": {"playwright/browser_click": "deny"},
                    },
                },
            },
        }
    )
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: data_home)

    async def _offline_client():
        raise RuntimeError("offline")

    monkeypatch.setattr(backend, "_client", _offline_client)

    # 1. Writing hubGrants via agent_config_set_scope is strictly rejected.
    with pytest.raises(Exception, match="Nexus MCP Hub"):
        asyncio.run(
            backend.agent_config_set_scope(
                NexusAgentConfigSetScopeArgs(
                    scope="agent:a-auditor",
                    hubGrants={"playwright/browser_click": "deny"},
                ),
                None,  # type: ignore[arg-type]
            )
        )

    # 2. Legacy slash-scoped hubGrants still never create a phantom provider and never emit hubGrants action.
    lib = asyncio.run(
        backend.agent_config_library(
            NexusAgentConfigLibraryArgs(harness="claude", cwd=str(cwd), agentId="a-auditor"),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    hub_ids = [p["id"] for p in lib["hubProviders"]]
    assert "playwright" in hub_ids
    assert "playwright/browser_click" not in hub_ids

    read_deny = asyncio.run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(harness="claude", agentId="a-auditor", cwd=str(cwd)),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert len(read_deny["effective"]["skillWarnings"]) == 1
    assert read_deny["effective"]["skillWarnings"][0]["server"] == "playwright"
    assert read_deny["effective"]["skillWarnings"][0]["kind"] == "hub_provider"
    assert read_deny["effective"]["skillWarnings"][0]["action"] is None
    assert "hubGrants" not in (read_deny["effective"]["launchConfig"] or {})

