"""TDD for nexus.agent_launch.

Pinned launch ingress from read-only nexus sources:
- cli/commands/lifecycle.rs builds SpawnRequest with camelCase JSON:
  kind, name, identityPolicy, cwd, project, role, initialPrompt, resume,
  harnessArgs, headless, backend.
- cli/store_client.rs serializes that request into command_intents.request_json
  and inserts a pending command row with kind "harness.launch", caller/project
  metadata, optional idempotency_key, then polls the same row until status is
  "done" or "error".
- daemon/dispatch.rs handles the dispatch arm named "launch"; the command worker
  maps the "harness.launch" command kind to that arm. That path calls
  state.launch_agent(...), not the bare agent.launch verb.
"""

import asyncio

import pytest
from pydantic import ValidationError

from lens.plugin import PluginCommandError
from lens_nexus.backend import NexusBackend, register
from lens_nexus.schemas import NexusAgentLaunchArgs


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


def test_agent_launch_args_reject_extra_fields():
    with pytest.raises(ValidationError):
        NexusAgentLaunchArgs(kind="claude", surprise=True)


def test_agent_launch_registered_beside_terminal_verbs():
    host = _Host()

    register(host)

    assert "agent_launch" in host.commands
    assert host.commands.index("agent_launch") < host.commands.index("terminal_attach")


def test_agent_launch_sends_cli_parity_spawn_request(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def fake_launch(spawn_request):
        calls.append(spawn_request)
        return {"sessionId": "s_ada"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="codex",
                name="ada",
                role="reviewer",
                initialPrompt="Read the plan.",
                cwd="/repo",
            ),
            object(),
        )
    )

    assert result.model_dump(by_alias=True) == {
        "name": "ada",
        "sessionId": "s_ada",
    }
    assert calls == [
        {
            "kind": "codex",
            "name": "ada",
            "identityPolicy": "explicitName",
            "cwd": "/repo",
            "project": "lens",
            "role": "reviewer",
            "initialPrompt": "Read the plan.",
            "resume": None,
            "harnessArgs": [],
            "headless": False,
            "backend": "pty",
        }
    ]


def test_agent_launch_uses_implicit_identity_without_name(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def fake_launch(spawn_request):
        calls.append(spawn_request)
        return {"sessionId": "s_generated", "name": "iris"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(NexusAgentLaunchArgs(kind="claude"), object())
    )

    assert result.model_dump(by_alias=True) == {
        "name": "iris",
        "sessionId": "s_generated",
    }
    assert calls[0]["identityPolicy"] == "implicit"
    assert calls[0]["name"] is None
    assert calls[0]["project"] == "lens"
    assert calls[0]["headless"] is False


def test_agent_launch_maps_daemon_errors_loudly(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))

    async def fake_launch(spawn_request):
        raise PluginCommandError("name already taken: ada", kind="conflict")

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    with pytest.raises(PluginCommandError) as err:
        _run(
            backend.agent_launch(
                NexusAgentLaunchArgs(kind="codex", name="ada"), object()
            )
        )

    assert err.value.kind == "conflict"
    assert "name already taken" in str(err.value)
