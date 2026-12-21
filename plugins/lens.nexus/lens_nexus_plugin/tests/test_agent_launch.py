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
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend, register
from lens_nexus_plugin.bridge_models import NexusAgentArgs, NexusAgentLaunchArgs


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
        return {"sessionId": "s_analyst"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="codex",
                name="analyst",
                role="reviewer",
                initialPrompt="Read the plan.",
                cwd="/repo",
            ),
            object(),
        )
    )

    assert result.model_dump(by_alias=True) == {
        "name": "analyst",
        "sessionId": "s_analyst",
    }
    assert calls == [
        {
            "kind": "codex",
            "name": "analyst",
            "identityPolicy": "explicitName",
            "cwd": "/repo",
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
        return {"sessionId": "s_herald"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(kind="hermes", name="herald"), object()
        )
    )

    assert result.model_dump(by_alias=True) == {
        "name": "herald",
        "sessionId": "s_herald",
    }
    assert calls[0]["kind"] == "hermes"


def test_agent_launch_accepts_every_daemon_harness(monkeypatch):
    """Operator protocol: one assertion per launchable harness. The plugin's
    Literal must exactly cover the daemon's launch arms (pi excluded —
    unsupported for now)."""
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


def test_agent_launch_project_and_role_ride_gateway_metadata(monkeypatch):
    """Project and display role never enter the transport identity request;
    Lens persists both through its namespaced metadata after launch."""
    backend = NexusBackend(_Host({"project": "lens"}))
    spawns = []
    metadata_requests = []

    async def fake_launch(spawn_request):
        spawns.append(spawn_request)
        return {"sessionId": "s_x"}

    async def patch_json(path, payload):
        metadata_requests.append((path, payload))
        return {}

    async def get_json(path, **_kwargs):
        raise AssertionError(f"unexpected redundant GET during narrow metadata patch: {path}")

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)
    monkeypatch.setattr(backend, "_get", get_json)
    monkeypatch.setattr(backend, "_patch_json", patch_json)

    _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="hermes", name="herald2", project="wires"
            ),
            object(),
        )
    )
    assert spawns[0]["headless"] is False
    assert "project" not in spawns[0]
    assert "role" not in spawns[0]
    assert metadata_requests == [
        (
            "/api/v1/agents/herald2/metadata",
            {
                "metadata": {
                    "lens": {"project": "wires"},
                },
            },
        )
    ]

    _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(kind="claude", name="rev", role="reviewer"),
            object(),
        )
    )
    # Role is ALSO metadata (Operator) — narrow RFC 7396 merge patch preserves siblings server-side.
    assert metadata_requests[1] == (
        "/api/v1/agents/rev/metadata",
        {
            "metadata": {
                "lens": {"role": "reviewer"},
            },
        },
    )

    _run(
        backend.agent_launch(NexusAgentLaunchArgs(kind="claude"), object())
    )
    assert spawns[-1]["headless"] is False
    assert "project" not in spawns[-1]
    assert "role" not in spawns[-1]
    assert len(metadata_requests) == 2  # no project/role → no metadata tag


def test_agent_launch_uses_implicit_identity_without_name(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def fake_launch(spawn_request):
        calls.append(spawn_request)
        return {"sessionId": "s_generated", "name": "interviewer"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    result = _run(
        backend.agent_launch(NexusAgentLaunchArgs(kind="claude"), object())
    )

    assert result.model_dump(by_alias=True) == {
        "name": "interviewer",
        "sessionId": "s_generated",
    }
    assert calls[0]["identityPolicy"] == "implicit"
    assert calls[0]["name"] is None
    assert "project" not in calls[0]
    assert "role" not in calls[0]
    assert calls[0]["headless"] is False


def test_agent_launch_maps_daemon_errors_loudly(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))

    async def fake_launch(spawn_request):
        raise PluginCommandError("name already taken: analyst", kind="conflict")

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    with pytest.raises(PluginCommandError) as err:
        _run(
            backend.agent_launch(
                NexusAgentLaunchArgs(kind="codex", name="analyst"), object()
            )
        )

    assert err.value.kind == "conflict"
    assert "name already taken" in str(err.value)


def test_agent_launch_ingress_uses_selected_authenticated_gateway_not_store(
    monkeypatch,
):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def post_json(path, payload, *, timeout_s=None):
        calls.append((path, payload, timeout_s))
        return {"sessionId": "s_analyst"}

    def forbidden_store(_project):
        raise AssertionError("launch must not write the daemon store directly")

    monkeypatch.setattr(backend, "_post_json", post_json)
    monkeypatch.setattr(backend, "_command_intent_client", forbidden_store)

    result = _run(
        backend._launch_via_cli_parity_ingress(
            {
                "kind": "codex",
                "name": "analyst",
                "identityPolicy": "explicitName",
                "cwd": "/repo",
                "project": "lens",
                "role": "reviewer",
                "initialPrompt": None,
                "resume": None,
                "harnessArgs": [],
                "headless": False,
                "backend": "pty",
            }
        )
    )

    assert result == {"sessionId": "s_analyst"}
    assert calls == [
        (
            "/api/v1/agents",
            {
                "kind": "codex",
                "name": "analyst",
                "cwd": "/repo",
                "headless": False,
            },
            backend_module._LAUNCH_TIMEOUT_S,
        )
    ]


def test_agent_show_accepts_gateway_envelope_and_reads_affordances_from_metadata(
    monkeypatch, tmp_path
):
    # A hermetic Gateway: the documented env override (taken without a health
    # probe) with an explicit bearer, and empty temporary Nexus and Lens config
    # homes, so resolution never reads the real ~/.nexus or ~/.config and no
    # request leaves the stubbed _get.
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "nexus-home"))
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path / "lens-config"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("LENS_NEXUS_BEARER", "tok_test_agent_show")
    backend = NexusBackend(_Host({"project": "lens"}))

    async def get(path, **_kwargs):
        if path.endswith("/metadata"):
            return {
                "entity": "agent",
                "id": "a_analyst",
                "metadata": {
                    "lens": {"project": "workbench", "role": "reviewer"}
                },
            }
        return {
            "agent": {
                "agentId": "a_analyst",
                "name": "analyst",
                "tier": "agent",
                "disabled": False,
            },
            "runtimes": [],
        }

    monkeypatch.setattr(backend, "_get", get)

    result = _run(backend.agent_show(NexusAgentArgs(agentId="a_analyst"), object()))
    assert result.model_dump(by_alias=True) == {
        "agent": {
            "agentId": "a_analyst",
            "name": "analyst",
            "tier": "agent",
            "disabled": False,
            "project": "workbench",
            "role": "reviewer",
        },
        "runtimes": [],
    }


@pytest.mark.parametrize("kind", ["claude", "codex", "opencode", "hermes"])
@pytest.mark.parametrize("headless", [False, True])
@pytest.mark.parametrize("prompt", [None, "  Read <var.cwd>.\nKeep Unicode: λ  "])
def test_agent_launch_options_reach_gateway_unchanged(
    monkeypatch, kind, headless, prompt
):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def post_json(path, payload, *, timeout_s=None):
        calls.append((path, payload, timeout_s))
        return {"sessionId": "s_analyst"}

    monkeypatch.setattr(backend, "_post_json", post_json)
    monkeypatch.setattr(
        backend, "_command_intent_client",
        lambda *_args: pytest.fail("launch must not bypass the Gateway"),
    )
    result = _run(backend.agent_launch(
        NexusAgentLaunchArgs(
            kind=kind, name="analyst", cwd="/repo", headless=headless,
            initialPrompt=prompt,
        ),
        object(),
    ))
    expected: dict = {"kind": kind, "name": "analyst", "cwd": "/repo", "headless": headless}
    if prompt is not None:
        expected["initialPrompt"] = prompt
    if kind == "claude":
        expected["launchConfig"] = {
            "version": 1,
            "settings": {"promptSuggestionEnabled": False},
        }
    assert calls == [("/api/v1/agents", expected, backend_module._LAUNCH_TIMEOUT_S)]
    assert result.name == "analyst"
    assert result.session_id == "s_analyst"


def test_agent_launch_options_do_not_retry_a_gateway_rejection(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []
    rejection = PluginCommandError("headless launch denied", kind="forbidden")

    async def post_json(path, payload, *, timeout_s=None):
        calls.append((path, payload))
        raise rejection

    monkeypatch.setattr(backend, "_post_json", post_json)
    with pytest.raises(PluginCommandError) as err:
        _run(backend.agent_launch(
            NexusAgentLaunchArgs(kind="claude", name="analyst", headless=True,
                                 initialPrompt="Read the plan."), object(),
        ))
    assert err.value is rejection
    assert calls == [(
        "/api/v1/agents",
        {
            "kind": "claude",
            "name": "analyst",
            "headless": True,
            "initialPrompt": "Read the plan.",
            "launchConfig": {
                "version": 1,
                "settings": {"promptSuggestionEnabled": False},
            },
        },
    )]


def test_agent_launch_omitted_options_keep_headed_without_initial_prompt(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def post_json(path, payload, *, timeout_s=None):
        calls.append(payload)
        return {"sessionId": "s_analyst"}

    monkeypatch.setattr(backend, "_post_json", post_json)
    _run(backend.agent_launch(NexusAgentLaunchArgs(kind="codex", name="analyst"), object()))
    assert calls == [{"kind": "codex", "name": "analyst", "headless": False}]


def test_agent_launch_preserves_explicit_empty_prompt(monkeypatch):
    backend = NexusBackend(_Host({"project": "lens"}))
    calls = []

    async def post_json(path, payload, *, timeout_s=None):
        calls.append(payload)
        return {"sessionId": "s_analyst"}

    monkeypatch.setattr(backend, "_post_json", post_json)
    _run(backend.agent_launch(
        NexusAgentLaunchArgs(kind="codex", name="analyst", initialPrompt=""), object(),
    ))
    assert calls == [{"kind": "codex", "name": "analyst", "headless": False,
                      "initialPrompt": ""}]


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
                        (row[0], json.dumps({"sessionId": "s_analyst"})),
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
                "name": "analyst",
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

    assert _run(scenario()) == {"sessionId": "s_analyst"}


def test_hrana_pipeline_closes_its_stream(monkeypatch):
    """Every Hrana pipeline must bundle a `close` request. Without it each
    call leaves a dangling open stream (non-null baton); sqld later hands a
    new request a connection abandoned mid-implicit-transaction and its
    cleanup COMMIT fails with "cannot commit - no transaction is active"
    (caught live against the real sqld store)."""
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


def test_project_launch_keeps_reviewed_gateway_through_metadata_write(monkeypatch):
    backend = NexusBackend(_Host())
    marker = object()
    calls = []

    async def capture(url, **kw):
        assert url == "https://gateway.example"
        assert kw["expected_source_generation"] == "view-1"
        return None, url, marker

    async def submit(path, body, **kw):
        calls.append((path, kw["captured_scope"]))
        assert "expectedGatewayUrl" not in body
        return {"sessionId": "s_analyst"}

    monkeypatch.setattr(backend, "_captured_source", capture)
    monkeypatch.setattr(backend, "_post_json", submit)
    monkeypatch.setattr(backend, "_patch_json", submit)
    result = _run(backend.agent_launch(NexusAgentLaunchArgs(
        kind="codex", name="Analyst", project="Atlas",
        expectedGatewayUrl="https://gateway.example", expectedSourceGeneration="view-1",
    ), object()))
    assert result.session_id == "s_analyst"
    assert calls == [
        ("/api/v1/agents", ("https://gateway.example", marker)),
        ("/api/v1/agents/Analyst/metadata", ("https://gateway.example", marker)),
    ]
