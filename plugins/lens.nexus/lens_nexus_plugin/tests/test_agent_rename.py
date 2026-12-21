"""Contract gates for Nexus admin-owned agent rename from Lens."""

import asyncio

import pytest
from pydantic import ValidationError

from lens_nexus_plugin.backend import NexusBackend, register
from lens_nexus_plugin.bridge_models import NexusRenameAgentArgs


class _Storage:
    def __init__(self, values=None):
        self.values = values or {}

    def get(self, key, default=None):
        return self.values.get(key, default)


class _Host:
    def __init__(self, values=None):
        self.storage = _Storage(values)
        self.commands = []

    def command(self, fn):
        self.commands.append(fn.__name__)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_agent_rename_args_reject_extra_fields():
    with pytest.raises(ValidationError):
        NexusRenameAgentArgs(source="a_drafter", newName="apollo", surprise=True)


def test_agent_rename_is_registered():
    host = _Host()

    register(host)

    assert "rename_agent" in host.commands


def test_agent_rename_uses_admin_command_intent_with_stable_source(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    class _Client:
        async def command(self, kind, request):
            calls.append((kind, request))
            return {
                "agentId": "a_drafter",
                "sessionId": "s_drafter0001",
                "name": "apollo",
                "previous": "drafter",
            }

    monkeypatch.setattr(backend, "_command_intent_client", lambda project: _Client())

    result = _run(
        backend.rename_agent(
            NexusRenameAgentArgs(source="a_drafter", newName="apollo"),
            object(),
        )
    )

    assert calls == [
        ("admin.rename", {"source": "a_drafter", "target": "apollo"})
    ]
    assert result.model_dump(by_alias=True) == {
        "agentId": "a_drafter",
        "sessionId": "s_drafter0001",
        "name": "apollo",
        "previous": "drafter",
    }
