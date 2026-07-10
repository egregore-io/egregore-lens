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
import json
import sqlite3

import pytest
from pydantic import ValidationError

from lens.plugin import PluginCommandError
from lens_nexus import backend as backend_module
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
        return {"sessionId": "s_alpha"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="codex",
                name="alpha",
                role="reviewer",
                initialPrompt="Read the plan.",
                cwd="/repo",
            ),
            object(),
        )
    )

    assert result.model_dump(by_alias=True) == {
        "name": "alpha",
        "sessionId": "s_alpha",
    }
    assert calls == [
        {
            "kind": "codex",
            "name": "alpha",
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


def test_agent_launch_accepts_hermes(monkeypatch):
    """hermes has a headed TUI arm in the daemon (harness_program → "hermes");
    the plugin must not be narrower than the daemon's launchable set."""
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def fake_launch(spawn_request):
        calls.append(spawn_request)
        return {"sessionId": "s_hana"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(kind="hermes", name="hana"), object()
        )
    )

    assert result.model_dump(by_alias=True) == {
        "name": "hana",
        "sessionId": "s_hana",
    }
    assert calls[0]["kind"] == "hermes"


def test_agent_launch_accepts_every_daemon_harness(monkeypatch):
    """Owner protocol: one assertion per launchable harness. The plugin's
    Literal must exactly cover the daemon's launch arms (pi excluded —
    unsupported for now, Owner 2026-07-10)."""
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def fake_launch(spawn_request):
        calls.append(spawn_request)
        return {"sessionId": f"s_{len(calls)}"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    for kind in ("claude", "codex", "opencode", "hermes"):
        _run(
            backend.agent_launch(
                NexusAgentLaunchArgs(kind=kind, name=f"t-{kind}"), object()
            )
        )
    assert [call["kind"] for call in calls] == [
        "claude", "codex", "opencode", "hermes",
    ]


def test_agent_launch_headless_rides_spawn_and_project_rides_metadata(monkeypatch):
    """Nexus has NO first-class projects (Owner 2026-07-10): the spawn always
    carries the CONFIGURED namespace; the user's Project input becomes an
    agent `metadata.set` intent ({"lens":{"project":...}}) after launch."""
    backend = NexusBackend(_Host({"project": "lens"}))
    spawns = []
    metadata_commands = []

    async def fake_launch(spawn_request):
        spawns.append(spawn_request)
        return {"sessionId": "s_x"}

    class _FakeIntentClient:
        async def command(self, kind, request):
            metadata_commands.append((kind, request))
            return {}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)
    monkeypatch.setattr(
        backend, "_command_intent_client", lambda project: _FakeIntentClient()
    )

    _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="hermes", name="hana2", headless=True, project="wires"
            ),
            object(),
        )
    )
    assert spawns[0]["headless"] is True
    assert spawns[0]["project"] == "lens"  # ALWAYS the configured namespace
    assert metadata_commands == [
        (
            "metadata.set",
            {
                "entity": "agent",
                "id": "hana2",
                "metadata": {"lens": {"project": "wires"}},
            },
        )
    ]

    _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(kind="claude", name="rev", role="reviewer"),
            object(),
        )
    )
    # Role is ALSO metadata (Owner) — same bag, same intent.
    assert metadata_commands[1] == (
        "metadata.set",
        {
            "entity": "agent",
            "id": "rev",
            "metadata": {"lens": {"role": "reviewer"}},
        },
    )

    _run(
        backend.agent_launch(NexusAgentLaunchArgs(kind="claude"), object())
    )
    assert spawns[-1]["headless"] is False
    assert spawns[-1]["project"] == "lens"
    assert len(metadata_commands) == 2  # no project/role → no metadata tag


def test_agent_launch_uses_implicit_identity_without_name(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def fake_launch(spawn_request):
        calls.append(spawn_request)
        return {"sessionId": "s_generated", "name": "indigo"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(NexusAgentLaunchArgs(kind="claude"), object())
    )

    assert result.model_dump(by_alias=True) == {
        "name": "indigo",
        "sessionId": "s_generated",
    }
    assert calls[0]["identityPolicy"] == "implicit"
    assert calls[0]["name"] is None
    assert calls[0]["project"] == "lens"
    assert calls[0]["headless"] is False


def test_agent_launch_maps_daemon_errors_loudly(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))

    async def fake_launch(spawn_request):
        raise PluginCommandError("name already taken: alpha", kind="conflict")

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    with pytest.raises(PluginCommandError) as err:
        _run(
            backend.agent_launch(
                NexusAgentLaunchArgs(kind="codex", name="alpha"), object()
            )
        )

    assert err.value.kind == "conflict"
    assert "name already taken" in str(err.value)


def test_command_intent_client_writes_harness_launch_and_polls_result(tmp_path):
    db = tmp_path / "nexus.db"
    with sqlite3.connect(db) as conn:
        conn.execute(
            "CREATE TABLE command_intents ("
            "command_id TEXT PRIMARY KEY, kind TEXT NOT NULL, "
            "status TEXT NOT NULL, project TEXT NOT NULL, "
            "caller_name TEXT NOT NULL, caller_session_id TEXT, "
            "caller_agent_id TEXT, caller_runtime_id TEXT, "
            "caller_client_key TEXT, caller_kind TEXT, caller_tier TEXT, "
            "idempotency_key TEXT, request_json TEXT NOT NULL, "
            "result_json TEXT, error_json TEXT, attempts INTEGER NOT NULL, "
            "created_at INTEGER NOT NULL, claimed_at INTEGER, "
            "lease_until INTEGER, completed_at INTEGER)"
        )

    client = backend_module._CommandIntentClient(
        location=f"file:{db}",
        auth_token=None,
        project="lens",
    )

    async def daemon_worker():
        while True:
            with sqlite3.connect(db) as conn:
                row = conn.execute(
                    "SELECT command_id, kind, project, caller_kind, "
                    "caller_tier, request_json FROM command_intents"
                ).fetchone()
                if row:
                    request = json.loads(row[5])
                    assert row[1] == "harness.launch"
                    assert row[2] == "lens"
                    assert row[3] == "human"
                    assert row[4] == "admin"
                    assert request["kind"] == "codex"
                    assert request["headless"] is False
                    conn.execute(
                        "UPDATE command_intents SET status = 'done', "
                        "result_json = ?2 WHERE command_id = ?1",
                        (row[0], json.dumps({"sessionId": "s_alpha"})),
                    )
                    conn.commit()
                    return
            await asyncio.sleep(0.01)

    async def scenario():
        worker = asyncio.create_task(daemon_worker())
        result = await client.command(
            "harness.launch",
            {
                "kind": "codex",
                "name": "alpha",
                "identityPolicy": "explicitName",
                "cwd": "/repo",
                "project": "lens",
                "role": None,
                "initialPrompt": None,
                "resume": None,
                "harnessArgs": [],
                "headless": False,
                "backend": "pty",
            },
        )
        await worker
        return result

    assert _run(scenario()) == {"sessionId": "s_alpha"}


def test_hrana_pipeline_closes_its_stream(monkeypatch):
    """Every Hrana pipeline must bundle a `close` request. Without it each
    call leaves a dangling open stream (non-null baton); sqld later hands a
    new request a connection abandoned mid-implicit-transaction and its
    cleanup COMMIT fails with "cannot commit - no transaction is active"
    (caught live against the real sqld store, 2026-07-10)."""
    captured: list[dict] = []

    class _Response:
        status_code = 200

        @staticmethod
        def json():
            return {
                "results": [
                    {
                        "type": "ok",
                        "response": {"type": "execute", "result": {"rows": []}},
                    }
                ]
            }

    class _Client:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url, headers=None, json=None):
            captured.append(json)
            return _Response()

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", _Client)
    client = backend_module._CommandIntentClient(
        location="http://127.0.0.1:4141",
        auth_token=None,
        project="lens",
    )
    _run(client._hrana_execute("SELECT 1", []))

    assert len(captured) == 1
    kinds = [request["type"] for request in captured[0]["requests"]]
    assert kinds == ["execute", "close"]


def test_agent_launch_without_name_returns_the_a_handle(monkeypatch):
    """SpawnResponse carries only sessionId; a nameless launch is a staged
    a_<session> identity. The plugin must hand back that ADDRESSABLE handle
    (gateway prompt + daemon AgentRef both resolve a_*), never the bare
    session id the UI can't route."""
    backend = NexusBackend(_Host({"project": "lens"}))

    async def fake_launch(spawn_request):
        return {"sessionId": "s_generated"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(NexusAgentLaunchArgs(kind="claude"), object())
    )

    assert result.model_dump(by_alias=True) == {
        "name": "a_s_generated",
        "sessionId": "s_generated",
    }
