"""admin_memory_usage (T-1526) and admin_secrets_list (T-1530): Gateway shape, refusals read as unavailable."""
from __future__ import annotations

import pytest

from lens_nexus.errors import NexusUpstreamError
from lens_nexus_plugin.admin_reads_commands import AdminMemoryArgs, AdminReadCommands


class _Transport:
    def __init__(self, reply=None, status: int | None = None) -> None:
        self.reply, self.status, self.calls = reply, status, []

    async def get(self, path: str, *, params=None):
        self.calls.append((path, params))
        if self.status is not None:
            raise NexusUpstreamError("refused", status_code=self.status, path=path)
        return self.reply


def _commands(transport: _Transport) -> AdminReadCommands:
    class _Nexus:
        async def _transport(self):
            return transport

    async def get_nexus():
        return _Nexus()

    return AdminReadCommands(get_nexus)


GB = 1024**3
MEMORY = {
    "machine": {"currentBytes": 6 * GB, "peakBytes": 7 * GB, "limitBytes": None,
                "history": [{"at": "2026-12-16T00:00:00Z", "bytes": 5 * GB}]},
    "agents": [{"agentId": "a_timber", "name": "Timber", "state": "running",
                "currentBytes": 2 * GB, "peakBytes": 3 * GB, "limitBytes": 6 * GB}],
    "restarts": [{"agentId": "a_timber", "at": "2026-12-16T09:18:00Z", "trigger": "manual", "reason": "user", "actor": "Owner"}],
}


@pytest.mark.asyncio
async def test_admin_memory_usage_keeps_the_gateway_shape_and_refusals_are_unavailable():
    transport = _Transport(MEMORY)
    got = await _commands(transport).admin_memory_usage(AdminMemoryArgs(agentId="a_timber"))
    assert transport.calls == [("/api/v1/admin/memory", {"windowHours": 24, "agentId": "a_timber"})]
    assert got == {"available": True, **MEMORY}
    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).admin_memory_usage(AdminMemoryArgs()) == {"available": False}
    bad = {**MEMORY, "machine": {**MEMORY["machine"], "currentBytes": -1}}
    assert await _commands(_Transport(bad)).admin_memory_usage(AdminMemoryArgs()) == {"available": False}
    with pytest.raises(NexusUpstreamError):
        await _commands(_Transport(status=500)).admin_memory_usage(AdminMemoryArgs())


@pytest.mark.asyncio
async def test_admin_secrets_list_passes_references_only_and_refusals_are_unavailable():
    row = {"ref": "secret://workspace_tools", "label": "Workspace tools", "linked": True,
           "usedBy": [{"kind": "transport", "label": "Transport"}],
           "agents": [{"agentId": "a_timber", "name": "Timber", "project": "Lens"}], "value": "never"}
    transport = _Transport({"secrets": [row]})
    got = await _commands(transport).admin_secrets_list()
    assert transport.calls == [("/api/v1/admin/secrets", None)]
    assert got == {"available": True, "secrets": [{
        "ref": "secret://workspace_tools", "label": "Workspace tools", "linked": True,
        "usedBy": [{"kind": "transport", "label": "Transport"}],
        "agents": [{"agentId": "a_timber", "name": "Timber", "project": "Lens"}],
    }]}
    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).admin_secrets_list() == {"available": False}
    assert await _commands(_Transport({"secrets": [{"ref": "plain"}]})).admin_secrets_list() == {"available": False}


ACTIVITY = {
    "windowHours": 24, "bucket": "30m", "start": "2026-12-16T00:00:00Z", "end": "2026-12-17T00:00:00Z",
    "proxyStatus": "active", "requestsTotal": 1284, "errorsTotal": 3,
    "points": [{"start": "2026-12-16T00:00:00Z", "count": 12, "errors": 1}],
    "routes": [{"sessionId": "s_timber", "agentId": "a_timber", "agentName": "Timber", "harness": "codex",
                "accountRef": "acc_studio", "active": True, "witnessed": True, "startedAt": "2026-12-16T09:24:00Z",
                "lastRequestAt": "2026-12-16T10:00:00Z", "requestCount": 900, "errorCount": 2}],
}
POLICY = {
    "mode": "auto", "fallbackMode": "direct", "proxyConfigured": True, "configuredProtocols": ["anthropic"],
    "workspaceTools": {"mode": "local", "summary": "Handled locally"},
    "accountRouting": {"mode": "launch", "summary": "Bound at launch", "immutablePerSession": True},
    "secretRedaction": {"enabled": True, "bodyFreeTelemetry": True},
    "harnesses": [{"harness": "codex", "mode": "auto"}],
    "rules": [{"id": "r1", "title": "Session account", "summary": "Routing follows the launch account.", "readOnly": True}],
}


@pytest.mark.asyncio
async def test_admin_proxy_activity_keeps_the_gateway_shape_and_refusals_are_unavailable():
    from lens_nexus_plugin.admin_reads_commands import ProxyActivityArgs

    transport = _Transport(ACTIVITY)
    got = await _commands(transport).admin_proxy_activity(ProxyActivityArgs())
    assert transport.calls == [("/api/v1/admin/proxy/activity", {"windowHours": 24, "bucket": "30m"})]
    assert got == {"available": True, **ACTIVITY}
    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).admin_proxy_activity(ProxyActivityArgs()) == {"available": False}
    assert await _commands(_Transport({**ACTIVITY, "points": "x"})).admin_proxy_activity(ProxyActivityArgs()) == {"available": False}


@pytest.mark.asyncio
async def test_admin_proxy_activity_keeps_totals_with_mixed_agent_and_unassigned_routes():
    """T-1620: a route with a null agentId never costs the totals, points or other routes."""
    from lens_nexus_plugin.admin_reads_commands import ProxyActivityArgs

    unassigned = {**ACTIVITY["routes"][0], "sessionId": "s_9f3c2a71", "agentId": None, "agentName": None,
                  "accountRef": None, "active": False}
    reply = {**ACTIVITY, "routes": [ACTIVITY["routes"][0], unassigned, "junk"]}
    got = await _commands(_Transport(reply)).admin_proxy_activity(ProxyActivityArgs())
    assert got["available"] is True
    assert (got["requestsTotal"], got["errorsTotal"], got["points"]) == (1284, 3, ACTIVITY["points"])
    assert [(r["sessionId"], r["agentId"], r["agentName"]) for r in got["routes"]] == [
        ("s_timber", "a_timber", "Timber"), ("s_9f3c2a71", None, None)]


@pytest.mark.asyncio
async def test_admin_proxy_policy_keeps_the_gateway_shape_and_refusals_are_unavailable():
    transport = _Transport(POLICY)
    got = await _commands(transport).admin_proxy_policy()
    assert transport.calls == [("/api/v1/admin/proxy/policy", None)]
    assert got == {"available": True, **POLICY}
    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).admin_proxy_policy() == {"available": False}
    assert await _commands(_Transport({"mode": "auto"})).admin_proxy_policy() == {"available": False}
