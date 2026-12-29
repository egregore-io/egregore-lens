from __future__ import annotations

import asyncio
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusAgentArgs,
    NexusAgentRuntimesArgs,
    NexusBackend,
    NexusRenameAgentArgs,
    NexusSetAgentJobRoleArgs,
    PluginCommandError,
)

_GEN_A = "a1b2c3d4e5f6470089abcdef01234567"
_GEN_B = "f7e6d5c4b3a2410089abcdef76543210"


def _run(coro):
    return asyncio.run(coro)


def _make_backend(*, local_bridge: bool = True, remote_override: bool = False) -> NexusBackend:
    backend = object.__new__(NexusBackend)
    backend._local_bridge_mode = local_bridge
    backend._is_remote_gateway_override = lambda: remote_override
    backend._session_source_generation = _GEN_A
    backend._invalidate_affordance_cache = lambda *a, **kw: None
    backend._agent_config_store = lambda: None
    backend._observers = type("Obs", (), {"rename": lambda *a, **kw: None})()
    return backend


def test_agent_runtimes_and_job_role_use_local_daemon_ipc(monkeypatch):
    seen: list[tuple[str, object]] = []

    async def fake_runtimes(**kwargs):
        seen.append(("agent.runtime.list", kwargs))
        return {
            "runtimes": [
                {
                    "runtimeId": "s_1",
                    "agentId": "a_1",
                    "name": "worker",
                    "harness": "codex",
                    "transport": "acp",
                    "presence": "online",
                    "active": True,
                    "startedAt": 1000,
                }
            ]
        }

    async def fake_set_meta(agent_id: str, metadata: dict, **kwargs):
        seen.append(("metadata.set", (agent_id, metadata)))
        return {"metadata": metadata}

    monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", fake_runtimes)
    monkeypatch.setattr(daemon_ipc, "set_agent_metadata", fake_set_meta)

    backend = _make_backend()
    res = _run(
        backend.agent_runtimes(
            NexusAgentRuntimesArgs(agentId="a_1", expectedGatewayUrl="bridge://local"),
            None,
        )
    )
    assert len(res.runtimes) == 1
    assert ("agent.runtime.list", {"agent_id": "a_1"}) in seen

    role_res = _run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(agentRef="a_1", jobRole="reviewer", expectedGatewayUrl="bridge://local"),
            None,
        )
    )
    assert role_res.job_role == "reviewer"
    assert ("metadata.set", ("a_1", {"role": "reviewer"})) in seen

    # Clearing sets metadata.role to None (RFC 7396 merge patch delete).
    _run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(agentRef="a_1", jobRole="  ", expectedGatewayUrl="bridge://local"),
            None,
        )
    )
    assert ("metadata.set", ("a_1", {"role": None})) in seen


def test_rename_agent_uses_local_daemon_ipc_and_maps_errors(monkeypatch):
    endpoint = daemon_ipc.DaemonIpcEndpoint(path="/tmp/fake.sock", token="tok", daemon_boot_id="boot_1")
    monkeypatch.setattr(daemon_ipc, "read_daemon_ipc_endpoint", lambda: endpoint)

    seen: list[tuple[str, dict]] = []

    async def fake_cmd(_ep, *, kind: str, params: dict, idempotency_key: str, **kwargs):
        seen.append((kind, params))
        return {"agentId": "a_1", "sessionId": "s_1", "name": "beta", "previous": "alpha"}

    monkeypatch.setattr(daemon_ipc, "send_daemon_ipc_command", fake_cmd)
    backend = _make_backend()
    renamed = _run(backend.rename_agent(NexusRenameAgentArgs(source="a_1", newName="beta"), None))
    assert renamed.name == "beta"
    assert renamed.previous == "alpha"
    assert seen == [("admin.rename", {"source": "a_1", "target": "beta"})]

    async def fake_refused(*a, **kw):
        raise daemon_ipc.DaemonIpcCommandRefused("name taken")

    monkeypatch.setattr(daemon_ipc, "send_daemon_ipc_command", fake_refused)
    with pytest.raises(PluginCommandError) as exc_info:
        _run(backend.rename_agent(NexusRenameAgentArgs(source="a_1", newName="taken"), None))
    assert exc_info.value.kind == "user"


def test_agent_show_and_runtimes_fence_generation_and_malformed_payloads(monkeypatch):
    backend = _make_backend()

    async def rotating_show(agent_id: str, **kwargs):
        backend._session_source_generation = _GEN_B
        return {
            "agent": {"agentId": agent_id, "name": "w", "harness": "codex", "presence": "online", "remote": False, "disabled": False},
            "runtimes": [],
        }

    monkeypatch.setattr(daemon_ipc, "query_agent_show", rotating_show)
    with pytest.raises(PluginCommandError):
        _run(backend.agent_show(NexusAgentArgs(agentId="a_1"), None))

    backend = _make_backend()

    async def bad_runtimes(**kwargs):
        return {"runtimes": "not-a-list"}

    monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", bad_runtimes)
    with pytest.raises(PluginCommandError):
        _run(backend.agent_runtimes(NexusAgentRuntimesArgs(agentId="a_1", expectedGatewayUrl="bridge://local"), None))

    # Switch occurring during the second await (_lens_agent_affordances) must also reject.
    backend = _make_backend()

    async def ok_show(agent_id: str, **kwargs):
        return {
            "agent": {"agentId": agent_id, "name": "w", "harness": "codex", "presence": "online", "remote": False, "disabled": False},
            "runtimes": [],
        }

    async def rotating_affordances(agent_ref: str, *a, **kw):
        backend._session_source_generation = _GEN_B
        return {"project": "alpha"}

    monkeypatch.setattr(daemon_ipc, "query_agent_show", ok_show)
    backend._lens_agent_affordances = rotating_affordances
    with pytest.raises(PluginCommandError):
        _run(backend.agent_show(NexusAgentArgs(agentId="a_1"), None))

    # Nested DaemonIpcUnavailable and malformed agent/runtime validation map cleanly to PluginCommandError.
    backend = _make_backend()

    async def unavailable_affordances(agent_ref: str, *a, **kw):
        raise daemon_ipc.DaemonIpcUnavailable("ipc gone")

    backend._lens_agent_affordances = unavailable_affordances
    with pytest.raises(PluginCommandError) as exc_unavail:
        _run(backend.agent_show(NexusAgentArgs(agentId="a_1"), None))
    assert exc_unavail.value.kind == "unavailable"

    backend = _make_backend()
    backend._lens_agent_affordances = lambda *a, **kw: asyncio.sleep(0, result={})

    async def bad_nested_show(agent_id: str, **kwargs):
        return {
            "agent": {"agentId": agent_id, "name": "w", "harness": "codex", "presence": "online", "remote": False, "disabled": False},
            "runtimes": [{"bad": "row"}],
        }

    monkeypatch.setattr(daemon_ipc, "query_agent_show", bad_nested_show)
    with pytest.raises(PluginCommandError) as exc_bad:
        _run(backend.agent_show(NexusAgentArgs(agentId="a_1"), None))
    assert exc_bad.value.kind == "upstream"
