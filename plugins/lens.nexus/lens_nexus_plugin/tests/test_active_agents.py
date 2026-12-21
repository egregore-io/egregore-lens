"""Read-only active-agent listing by harness provider via the connected Gateway."""
from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as module
from lens_nexus_plugin.tests.test_backend_routes import _backend, _mock_async_client, _run


def _row(
    name: str,
    agent_id: str | None,
    harness: str | None = "claude",
    *,
    session_id: str = "s_1",
    presence: str = "online",
    kind: str = "agent",
) -> dict:
    return {
        "name": name,
        "agentId": agent_id,
        "sessionId": session_id,
        "agent": harness,
        "kind": kind,
        "presence": presence,
    }


def test_register_exposes_list_active_agents_and_inventory_seat() -> None:
    registered: list[str] = []
    inventory_callbacks: list[object] = []

    class _Host:
        def command(self, fn) -> None:
            registered.append(fn.__name__)

        def register_active_agent_inventory(self, fn) -> None:
            inventory_callbacks.append(fn)

    module.register(_Host())
    assert "list_active_agents" in registered
    assert len(inventory_callbacks) == 1
    assert callable(inventory_callbacks[0])


def test_list_active_agents_filters_provider_non_offline_agents_sorted(monkeypatch) -> None:
    backend = _backend(monkeypatch)

    def gateway(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/api/v1/members"
        assert req.method == "GET"
        assert dict(req.url.params) == {"includeOffline": "true"}
        return httpx.Response(
            200,
            json={
                "members": [
                    _row("sentinel", "a_sentinel", "claude", session_id="s_sentinel", presence="busy", kind="local.agent"),
                    _row("quartermaster", "a_quartermaster", "claude", session_id="s_quartermaster", presence="online", kind="agent"),
                    _row("asleep", "a_sleep", "claude", session_id="s_sleep", presence="offline", kind="agent"),
                    _row("director", "u_director", "claude", session_id="s_director", presence="online", kind="human"),
                    _row("codex-bot", "a_codex", "codex", session_id="s_codex", presence="online", kind="agent"),
                    _row("agy-bot", "a_agy", "agy", session_id="s_agy", presence="online", kind="agent"),
                ]
            },
        )

    _mock_async_client(monkeypatch, gateway)
    args = module.NexusActiveAgentsArgs(provider="claude")
    result = _run(backend.list_active_agents(args, object()))
    payload = result.model_dump()
    assert payload == {
        "status": "available",
        "reason": None,
        "agents": [
            {
                "name": "quartermaster",
                "agentId": "a_quartermaster",
                "sessionId": "s_quartermaster",
                "presence": "online",
                "project": "",
            },
            {
                "name": "sentinel",
                "agentId": "a_sentinel",
                "sessionId": "s_sentinel",
                "presence": "busy",
                "project": "",
            },
        ],
    }


def test_list_active_agents_deduplicates_and_normalizes_presence(monkeypatch) -> None:
    backend = _backend(monkeypatch)
    members = [
        SimpleNamespace(name="quartermaster", agent_id="a_quartermaster", session_id="s_q1", agent="claude", kind="agent", presence=" ONLINE "),
        SimpleNamespace(name="quartermaster", agent_id="a_quartermaster", session_id="s_q2", agent="claude", kind="agent", presence="busy"),
        SimpleNamespace(name="setup-bot", agent_id="a_setup", session_id="s_setup", agent="claude", kind="agent", presence="Needs_Setup"),
        SimpleNamespace(name="hung-bot", agent_id="a_hung", session_id="s_hung", agent="claude", kind="agent", presence="not_responding"),
        SimpleNamespace(name="empty-presence", agent_id="a_empty", session_id="s_e", agent="claude", kind="agent", presence=""),
        SimpleNamespace(name="none-presence", agent_id="a_none", session_id="s_n", agent="claude", kind="agent", presence=None),
        SimpleNamespace(name="stopped-bot", agent_id="a_stop", session_id="s_st", agent="claude", kind="agent", presence="stopped"),
        SimpleNamespace(name="unknown-bot", agent_id="a_unk", session_id="s_u", agent="claude", kind="agent", presence="unknown"),
        SimpleNamespace(name="dup-no-id", agent_id=None, session_id="s_dup", agent="claude", kind="agent", presence="online"),
        SimpleNamespace(name="dup-no-id", agent_id=None, session_id="s_dup", agent="claude", kind="agent", presence="busy"),
    ]

    class _FakeMembers:
        async def list(self):
            return SimpleNamespace(members=members)

    async def fake_resolve():
        return "http://localhost:19999", "test"

    async def fake_captured(gateway):
        return SimpleNamespace(members=_FakeMembers()), gateway, None

    monkeypatch.setattr(backend, "_resolve_gateway", fake_resolve)
    monkeypatch.setattr(backend, "_captured_source", fake_captured)

    result = _run(backend.list_active_agents(module.NexusActiveAgentsArgs(provider="claude"), object()))
    assert result.model_dump() == {
        "status": "available",
        "reason": None,
        "agents": [
            {"name": "dup-no-id", "agentId": "", "sessionId": "s_dup", "presence": "online", "project": ""},
            {"name": "hung-bot", "agentId": "a_hung", "sessionId": "s_hung", "presence": "not_responding", "project": ""},
            {"name": "quartermaster", "agentId": "a_quartermaster", "sessionId": "s_q1", "presence": "online", "project": ""},
            {"name": "setup-bot", "agentId": "a_setup", "sessionId": "s_setup", "presence": "needs_setup", "project": ""},
        ],
    }


@pytest.mark.parametrize("provider", ["glm", "opencode-go"])
def test_list_active_agents_maps_opencode_providers(monkeypatch, provider: str) -> None:
    backend = _backend(monkeypatch)

    def gateway(req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "members": [
                    _row("oc-worker", "a_oc", "opencode", session_id="s_oc", presence="online"),
                    _row("claude-worker", "a_cl", "claude", session_id="s_cl", presence="online"),
                ]
            },
        )

    _mock_async_client(monkeypatch, gateway)
    result = _run(backend.list_active_agents(module.NexusActiveAgentsArgs(provider=provider), object()))
    assert [a["name"] for a in result.model_dump()["agents"]] == ["oc-worker"]


@pytest.mark.parametrize("payload", [{}, {"members": {}}, {"members": ""}, {"members": None}, "", None])
def test_malformed_gateway_roster_is_not_verified_empty(monkeypatch, payload) -> None:
    backend = _backend(monkeypatch)

    def gateway(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/api/v1/members"
        return httpx.Response(200, json=payload)

    _mock_async_client(monkeypatch, gateway)
    result = _run(backend.list_active_agents(module.NexusActiveAgentsArgs(provider="claude"), object()))
    assert result.status == "unavailable"


@pytest.mark.parametrize("payload", [{"members": []}, []])
def test_verified_empty_and_legacy_array_rosters_are_available(monkeypatch, payload) -> None:
    backend = _backend(monkeypatch)

    def gateway(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/api/v1/members"
        return httpx.Response(200, json=payload)

    _mock_async_client(monkeypatch, gateway)
    result = _run(backend.list_active_agents(module.NexusActiveAgentsArgs(provider="claude"), object()))
    assert result.model_dump() == {"status": "available", "reason": None, "agents": []}


def test_list_active_agents_returns_unavailable_when_gateway_unavailable(monkeypatch) -> None:
    backend = _backend(monkeypatch)

    async def broken_gateway():
        raise module.PluginCommandError("gateway offline", kind="config")

    monkeypatch.setattr(backend, "_resolve_gateway", broken_gateway)
    args = module.NexusActiveAgentsArgs(provider="claude")
    result = _run(backend.list_active_agents(args, object()))
    assert result.model_dump() == {
        "status": "unavailable",
        "reason": "gateway_unavailable",
        "agents": [],
    }
