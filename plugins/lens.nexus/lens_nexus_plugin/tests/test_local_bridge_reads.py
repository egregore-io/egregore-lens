from __future__ import annotations

import asyncio
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusBackend,
    NexusEmptyArgs,
    NexusHarnessModelsArgs,
    NexusRuntimesArgs,
    NexusThreadsArgs,
    PluginCommandError,
)


def _run(coro):
    return asyncio.run(coro)


_GEN_A = "a1b2c3d4e5f6470089abcdef01234567"
_GEN_B = "f7e6d5c4b3a2410089abcdef76543210"


def _make_backend(*, local_bridge: bool = True, remote_override: bool = False) -> NexusBackend:
    backend = object.__new__(NexusBackend)
    backend._local_bridge_mode = local_bridge
    backend._is_remote_gateway_override = lambda: remote_override
    backend._session_source_generation = _GEN_A
    return backend


def test_threads_runtimes_and_harnesses_use_local_daemon_ipc(monkeypatch):
    seen: list[tuple[str, dict]] = []

    async def fake_channels(**kwargs):
        seen.append(("channels.list", kwargs))
        return {"threads": [{"name": "general", "members": ["operator"], "unread": 0}]}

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

    async def fake_avail(**kwargs):
        seen.append(("harness.availability", kwargs))
        return {
            "checkedAtMs": 123,
            "harnesses": [
                {
                    "kind": "claude",
                    "installed": True,
                    "version": None,
                    "launchable": {"headed": True, "headless": True},
                    "signedInState": "unknown",
                }
            ],
        }

    async def fake_models(kind: str, *, refresh: bool = False, **kwargs):
        seen.append(("harness.models", {"kind": kind, "refresh": refresh}))
        return {"kind": kind, "status": "ok", "models": []}

    monkeypatch.setattr(daemon_ipc, "query_channels_list", fake_channels)
    monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", fake_runtimes)
    monkeypatch.setattr(daemon_ipc, "query_harness_availability", fake_avail)
    monkeypatch.setattr(daemon_ipc, "query_harness_models", fake_models)

    backend = _make_backend()
    threads = _run(backend.threads(NexusThreadsArgs(expectedGatewayUrl="bridge://local"), None))
    assert [t.name for t in threads.threads] == ["general"]

    runtimes = _run(backend.runtimes(NexusRuntimesArgs(expectedGatewayUrl="bridge://local"), None))
    assert len(runtimes.runtimes) == 1
    assert runtimes.runtimes[0].runtime_id == "s_1"

    ended = _run(
        backend.runtimes(NexusRuntimesArgs(expectedGatewayUrl="bridge://local", endedForAgent="a_1"), None)
    )
    assert len(ended.runtimes) == 1
    assert ("agent.runtime.list", {"agent_id": "a_1", "include_stopped": True}) in seen

    avail = _run(backend.harness_availability(NexusEmptyArgs(), None))
    assert avail is not None and avail.checked_at_ms == 123

    models = _run(backend.harness_models(NexusHarnessModelsArgs(kind="claude", refresh=True), None))
    assert models is not None and models.kind == "claude"
    assert ("harness.models", {"kind": "claude", "refresh": True}) in seen


def test_bridge_local_threads_and_runtimes_refuse_when_disabled_or_remote_override(monkeypatch):
    async def boom(**kwargs):
        raise AssertionError("must not call daemon_ipc when bridge is inactive")

    monkeypatch.setattr(daemon_ipc, "query_channels_list", boom)
    monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", boom)

    for backend in (
        _make_backend(local_bridge=False, remote_override=False),
        _make_backend(local_bridge=True, remote_override=True),
    ):
        with pytest.raises(PluginCommandError):
            _run(backend.threads(NexusThreadsArgs(expectedGatewayUrl="bridge://local"), None))
        with pytest.raises(PluginCommandError):
            _run(backend.runtimes(NexusRuntimesArgs(expectedGatewayUrl="bridge://local"), None))


def test_bridge_local_reads_refuse_expected_viewer_pin(monkeypatch):
    async def boom(**kwargs):
        raise AssertionError("must not call daemon_ipc for viewer-pinned read")

    monkeypatch.setattr(daemon_ipc, "query_channels_list", boom)
    monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", boom)

    backend = _make_backend()
    viewer = {"localOperatorName": "alice", "localOperatorProject": "main"}
    with pytest.raises(PluginCommandError):
        _run(backend.threads(NexusThreadsArgs(expectedGatewayUrl="bridge://local", expectedViewer=viewer), None))
    with pytest.raises(PluginCommandError):
        _run(backend.runtimes(NexusRuntimesArgs(expectedGatewayUrl="bridge://local", expectedViewer=viewer), None))


def test_bridge_local_reads_discard_stale_results_on_in_flight_switch(monkeypatch):
    for switch in ("mode_off", "remote_override", "generation_bump"):
        backend = _make_backend()

        async def fake_channels(**kwargs):
            if switch == "mode_off":
                backend._local_bridge_mode = False
            elif switch == "remote_override":
                backend._is_remote_gateway_override = lambda: True
            else:
                backend._session_source_generation = _GEN_B
            return {"threads": [{"name": "general", "members": ["operator"], "unread": 0}]}

        async def fake_runtimes(**kwargs):
            if switch == "mode_off":
                backend._local_bridge_mode = False
            elif switch == "remote_override":
                backend._is_remote_gateway_override = lambda: True
            else:
                backend._session_source_generation = _GEN_B
            return {"runtimes": []}

        monkeypatch.setattr(daemon_ipc, "query_channels_list", fake_channels)
        monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", fake_runtimes)

        with pytest.raises(PluginCommandError):
            _run(backend.threads(NexusThreadsArgs(expectedGatewayUrl="bridge://local"), None))

        backend = _make_backend()
        with pytest.raises(PluginCommandError):
            _run(backend.runtimes(NexusRuntimesArgs(expectedGatewayUrl="bridge://local"), None))


def test_bridge_local_reads_reject_malformed_payloads(monkeypatch):
    async def bad_channels(**kwargs):
        return {"threads": "not-a-list"}

    async def bad_runtimes(**kwargs):
        return {}

    monkeypatch.setattr(daemon_ipc, "query_channels_list", bad_channels)
    monkeypatch.setattr(daemon_ipc, "query_agent_runtimes", bad_runtimes)

    backend = _make_backend()
    with pytest.raises(PluginCommandError):
        _run(backend.threads(NexusThreadsArgs(expectedGatewayUrl="bridge://local"), None))
    with pytest.raises(PluginCommandError):
        _run(backend.runtimes(NexusRuntimesArgs(expectedGatewayUrl="bridge://local"), None))
