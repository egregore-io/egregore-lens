import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from lens.plugin import PluginCommandError
from lens_nexus_plugin import backend as module
from lens_nexus_plugin.bridge_models import NexusTerminalAttachArgs


def test_changed_discovery_during_lookup_is_not_admitted(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    record = tmp_path / "gateway.json"
    record.write_text(json.dumps({"url": "http://localhost:4100"}))
    backend = module.NexusBackend(SimpleNamespace(storage={}))
    async def lookup(_):
        record.write_text(json.dumps({"url": "http://localhost:4101"}))
        return {"agent": {"agentId": "a_fixture", "name": "fixture", "disabled": False},
                "runtimes": [{"agentId": "a_fixture", "runtimeId": "s_fixture",
                              "active": True, "harness": "codex"}]}
    monkeypatch.setattr(module, "read_local_terminal_agent", lookup)
    spawn = AsyncMock(return_value=object())
    monkeypatch.setattr(module.SubprocessTerminalAttach, "spawn", spawn)
    args = NexusTerminalAttachArgs(expectedGatewayUrl="http://localhost:4100",
                                  agentId="a_fixture", sessionId="s_fixture")
    with pytest.raises(PluginCommandError):
        asyncio.run(backend.terminal_attach(args, SimpleNamespace()))
    spawn.assert_not_awaited()


@pytest.mark.parametrize("change", ["home", "gateway"])
@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_every_attach_adapter_rechecks_origin_after_local_lookup(monkeypatch, tmp_path, change, harness):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    record = tmp_path / "gateway.json"
    record.write_text(json.dumps({"url":"http://localhost:4100"}))
    backend = module.NexusBackend(SimpleNamespace(storage={}))
    async def lookup(_):
        if change == "home":
            monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "replacement"))
        else:
            record.write_text(json.dumps({"url":"http://localhost:4101"}))
        return {"agent":{"agentId":"a_fixture", "name":"fixture"},
                "runtimes":[{"agentId":"a_fixture", "runtimeId":"s_fixture", "active":True, "harness":harness}]}
    monkeypatch.setattr(module, "read_local_terminal_agent", lookup)
    spawn = AsyncMock()
    open_socket = AsyncMock()
    monkeypatch.setattr(module.SubprocessTerminalAttach, "spawn", spawn)
    monkeypatch.setattr(module.TerminalAttach, "open", open_socket)
    manifest = lambda _: pytest.fail("replacement source reached terminal manifest lookup")
    monkeypatch.setattr(module, "read_terminal_endpoint_manifest", manifest)
    with pytest.raises(PluginCommandError, match="local Nexus home"):
        asyncio.run(backend.terminal_attach(NexusTerminalAttachArgs(expectedGatewayUrl="http://localhost:4100",
            agentId="a_fixture",sessionId="s_fixture"), SimpleNamespace()))
    spawn.assert_not_awaited()
    open_socket.assert_not_awaited()
