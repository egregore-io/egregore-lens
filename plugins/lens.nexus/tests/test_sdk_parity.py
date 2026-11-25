"""Behavioral baseline for the SDK-shaped Nexus client extraction.

These tests intentionally exercise the current ``NexusBackend``. Later
refactor tasks run the same portable expectations against ``lens_nexus.Nexus``
before the plugin entrypoint moves.
"""

from __future__ import annotations

import asyncio
import ast
import queue
import re
import threading
from collections import deque
from pathlib import Path
from typing import Any

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus import Nexus
from lens_nexus.models import PromptOutcome, QueueReceipt
from lens_nexus_plugin.backend import NexusBackend, resolve_gateway_url
from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry
from lens_nexus_plugin.bridge_models import (
    NexusAgentArgs,
    NexusCommandArgs,
    NexusCompactArgs,
    NexusDmHistoryArgs,
    NexusEmptyArgs,
    NexusHistoryArgs,
    NexusInterruptArgs,
    NexusObserveArgs,
    NexusPromptArgs,
    NexusQueueMutationArgs,
    NexusReadMessageArgs,
    NexusSearchArgs,
    NexusSteerArgs,
)


PORTABLE_MODEL_FILES = (
    Path(__file__).parents[1] / "lens_nexus" / "models" / "sessions.py",
    Path(__file__).parents[1] / "lens_nexus" / "resources" / "sessions.py",
    Path(__file__).parents[1] / "lens_nexus" / "transport" / "websocket.py",
)
PROVIDER_MODEL_LITERAL = re.compile(
    r"^(?:claude|gpt|gemini|o[1-9]|sonnet|opus|haiku)(?:[-:/]|$)",
    re.IGNORECASE,
)


def test_portable_session_model_surface_has_no_harness_or_model_authority() -> None:
    violations: list[str] = []
    forbidden_functions = {"select_model", "apply_model"}
    for path in PORTABLE_MODEL_FILES:
        tree = ast.parse(path.read_text(), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                modules = (
                    [alias.name for alias in node.names]
                    if isinstance(node, ast.Import)
                    else [node.module or ""]
                )
                for module in modules:
                    if "harness" in module or module.startswith(
                        "lens_nexus_plugin"
                    ):
                        violations.append(
                            f"{path}:{node.lineno}: import {module}"
                        )
            if isinstance(
                node, (ast.FunctionDef, ast.AsyncFunctionDef)
            ) and node.name in forbidden_functions:
                violations.append(f"{path}:{node.lineno}: {node.name}")
            if (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and PROVIDER_MODEL_LITERAL.search(node.value)
            ):
                violations.append(
                    f"{path}:{node.lineno}: hardcoded model id"
                )
    assert violations == []


class _Storage:
    def get(self, key: str, default: Any = None) -> Any:
        values = {
            "bearer": "token",
            "bearerGatewayUrl": "http://127.0.0.1:4551",
        }
        return values.get(key, default)


class _Host:
    storage = _Storage()


class _App:
    def emit(self, *_args: Any) -> None:
        return None


def _backend() -> NexusBackend:
    backend = object.__new__(NexusBackend)
    backend._host = _Host()
    backend._terminals = {}
    backend._fleet = None
    backend._bus_topics = ()
    backend._rest_provenance_count = 0
    backend._observers = ObserveRegistry()
    backend._session_source_generation = "fixture-generation"
    backend._portable_scope = None
    backend._portable_clients = {}
    return backend


class _FakeGateway:
    """Portable response fixture: no Lens result classes in expected data."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    async def resolve(self) -> tuple[str, str]:
        return "http://127.0.0.1:4551", "fixture"

    async def get(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        anonymous: bool = False,
        captured_scope=None,
    ) -> Any:
        params = params or {}
        self.calls.append(("GET", path, {**params, "anonymous": anonymous}))
        responses: dict[str, Any] = {
            "/api/v1/health": {"ok": True},
            "/api/v1/capabilities": {"version": 1},
            "/api/v1/threads": {
                "threads": [{"name": "core", "members": ["a_bravo"], "lastAt": 9}]
            },
            "/api/v1/threads/core/history": {
                "entries": [
                    {
                        "messageId": "m_thread",
                        "from": "a_bravo",
                        "when": 10,
                        "body": "thread body",
                    }
                ]
            },
            "/api/v1/dms/a_bravo/history": {
                "entries": [
                    {
                        "messageId": "m_dm",
                        "from": "human",
                        "when": 11,
                        "body": "dm body",
                    }
                ]
            },
            "/api/v1/members": {
                "members": [
                    {
                        "agentId": "a_bravo",
                        "kind": "local.agent",
                        "name": "Bravo",
                        "sessionId": "s_bravo",
                        "presence": "online",
                    },
                    {
                        "kind": "local.human",
                        "name": "Owner",
                        "sessionId": "s_owner",
                        "presence": "online",
                    },
                ]
            },
            "/api/v1/agents/a_bravo": {
                "agent": {
                    "agentId": "a_bravo",
                    "name": "Bravo",
                    "disabled": False,
                },
                "runtimes": [
                    {
                        "runtimeId": "r_bravo",
                        "agentId": "a_bravo",
                        "presence": "online",
                        "harness": "codex",
                        "active": True,
                    }
                ],
            },
            "/api/v1/agents/a_bravo/metadata": {
                "metadata": {"lens": {"role": "reviewer", "project": "default"}}
            },
            "/api/v1/runtimes": {
                "runtimes": [
                    {
                        "runtimeId": "r_bravo",
                        "agentId": "a_bravo",
                        "presence": "online",
                        "harness": "codex",
                        "active": True,
                    }
                ]
            },
            "/api/v1/messages/m_1": {
                "id": "m_1",
                "from": "a_bravo",
                "scope": "thread",
                "thread": "core",
                "body": "resolved",
                "createdAt": 12,
            },
            "/api/v1/search": {"hits": [{"kind": "message", "id": "m_1"}]},
            "/api/conversation/prompt": {
                "target": "Bravo",
                "sessionId": "s_bravo",
                "turnActive": False,
                "steerCapability": "native_steer",
                "seq": 4,
                "revision": 2,
                "commands": [],
            },
        }
        return responses[path]


@pytest.mark.asyncio
async def test_discovery_and_manual_override_precedence_stays_health_gated() -> None:
    probed: list[str] = []

    async def probe(url: str) -> bool:
        probed.append(url)
        return url != "http://127.0.0.1:4000"

    resolved = await resolve_gateway_url(
        env_url=None,
        stored_url="http://127.0.0.1:4000",
        discovery={"url": "http://127.0.0.1:4551", "pid": 10},
        legacy_url="http://127.0.0.1:4999",
        probe=probe,
        pid_alive=lambda pid: pid == 10,
    )

    assert resolved == ("http://127.0.0.1:4551", "discovery")
    assert probed == ["http://127.0.0.1:4000", "http://127.0.0.1:4551"]


@pytest.mark.asyncio
async def test_gateway_read_matrix_returns_portable_values_without_pact_or_terminal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = _backend()
    gateway = _FakeGateway()
    app = _App()
    monkeypatch.setattr(backend, "_resolve_gateway", gateway.resolve)
    monkeypatch.setattr(backend, "_get", gateway.get)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *_args: None)
    monkeypatch.setattr(backend, "_ensure_conversation_topic", lambda *_args: None)

    status = await backend.status(NexusEmptyArgs(), app)
    threads = await backend.threads(NexusEmptyArgs(), app)
    thread_history = await backend.thread_history(NexusHistoryArgs(name="core"), app)
    dm_history = await backend.dm_history(
        NexusDmHistoryArgs(name="a_bravo", me="a_alice"), app
    )
    members = await backend.members(NexusEmptyArgs(), app)
    agent = await backend.agent_show(NexusAgentArgs(agentId="a_bravo"), app)
    runtimes = await backend.runtimes(NexusEmptyArgs(), app)
    message = await backend.read_message(NexusReadMessageArgs(id="m_1"), app)
    search = await backend.search(NexusSearchArgs(query="resolved", limit=3), app)
    queue_snapshot = await backend.queue_snapshot(
        NexusObserveArgs(name="Bravo", agentId="a_bravo", sessionId="s_bravo"), app
    )
    await asyncio.sleep(0)

    assert status.model_dump(by_alias=True) == {
        "configured": True,
        "connected": True,
        "gatewayUrl": "http://127.0.0.1:4551",
        "capabilitiesVersion": 1,
        "error": None,
        "writeAuthenticated": True,
        "recordingMode": "gateway",
    }
    assert threads.model_dump(by_alias=True)["threads"] == [
        {"name": "core", "members": ["a_bravo"], "lastAt": 9}
    ]
    assert thread_history.model_dump(by_alias=True)["entries"][0]["messageId"] == "m_thread"
    assert dm_history.model_dump(by_alias=True)["entries"][0]["messageId"] == "m_dm"
    assert [row["kind"] for row in members.model_dump(by_alias=True)["members"]] == [
        "local.agent",
        "local.human",
    ]
    assert agent.model_dump(by_alias=True)["agent"] == {
        "agentId": "a_bravo",
        "name": "Bravo",
        "tier": None,
        "disabled": False,
        "role": "reviewer",
        "project": "default",
    }
    assert runtimes.model_dump(by_alias=True)["runtimes"][0]["runtimeId"] == "r_bravo"
    assert message.model_dump(by_alias=True)["body"] == "resolved"
    assert search.model_dump(by_alias=True)["hits"] == [{"kind": "message", "id": "m_1"}]
    assert queue_snapshot.model_dump(by_alias=True)["sessionId"] == "s_bravo"
    assert backend._terminals == {}
    assert ("GET", "/api/v1/dms/a_bravo/history", {"me": "a_alice", "anonymous": True}) in gateway.calls


@pytest.mark.asyncio
async def test_authenticated_http_failures_keep_typed_classification(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = _backend()

    async def client_for(handler: httpx.MockTransport) -> tuple[httpx.AsyncClient, str]:
        return (
            httpx.AsyncClient(
                base_url="http://127.0.0.1:4551",
                headers={"Authorization": "Bearer token"},
                transport=handler,
            ),
            "http://127.0.0.1:4551",
        )

    async def rejected_client() -> tuple[httpx.AsyncClient, str]:
        return await client_for(
            httpx.MockTransport(
                lambda request: httpx.Response(401, text="denied", request=request)
            )
        )

    monkeypatch.setattr(backend, "_client", rejected_client)
    with pytest.raises(PluginCommandError) as get_error:
        await backend._get("/api/v1/members")
    assert get_error.value.kind == "upstream"
    assert "401" in str(get_error.value)

    async def conflict_client() -> tuple[httpx.AsyncClient, str]:
        return await client_for(
            httpx.MockTransport(
                lambda request: httpx.Response(409, text="conflict", request=request)
            )
        )

    monkeypatch.setattr(backend, "_client", conflict_client)
    with pytest.raises(PluginCommandError) as post_error:
        await backend._post_json("/api/v1/messages", {"body": "hello"})
    assert post_error.value.kind == "upstream"
    assert "409" in str(post_error.value)

    async def unreachable_client() -> tuple[httpx.AsyncClient, str]:
        def fail(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("offline", request=request)

        return await client_for(httpx.MockTransport(fail))

    monkeypatch.setattr(backend, "_client", unreachable_client)
    with pytest.raises(PluginCommandError) as unreachable:
        await backend._get("/api/v1/members")
    assert unreachable.value.kind == "upstream"
    assert "unreachable" in str(unreachable.value)


class _FakeSessionReader:
    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    def send_input(self, text: str, *, client_message_id: str, agent_id: str | None) -> None:
        self.frames.append(
            {"t": "input", "text": text, "clientMessageId": client_message_id, "agentId": agent_id}
        )

    def input_result(self, client_id: str) -> dict[str, Any]:
        return {
            "commandId": "cmd_prompt",
            "clientMessageId": client_id,
            "sessionId": "s_bravo",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }

    def send_steer(self, text: str, *, client_message_id: str, agent_id: str | None) -> None:
        self.frames.append(
            {"t": "steer", "text": text, "clientMessageId": client_message_id, "agentId": agent_id}
        )

    def steer_result(self, client_id: str) -> dict[str, Any]:
        return {"t": "steer.ack", "clientMessageId": client_id, "sessionId": "s_bravo", "accepted": True, "delivery": "native", "turnId": "turn_1"}

    def send_interrupt(self, *, client_message_id: str, agent_id: str | None) -> None:
        self.frames.append(
            {"t": "interrupt", "clientMessageId": client_message_id, "agentId": agent_id}
        )

    def interrupt_result(self, client_id: str) -> dict[str, Any]:
        return {"t": "interrupt.ack", "clientMessageId": client_id, "sessionId": "s_bravo", "interrupted": True}

    def command_receipt(self, client_id: str) -> dict[str, Any]:
        return {
            "t": "command.receipt",
            "commandKind": "harness.interrupt",
            "sessionId": "s_bravo",
            "commandId": "cmd_interrupt",
            "clientId": client_id,
            "state": "completed",
            "revision":1,"seq":1,"callerId":"s_human","callerKind":"local.human","callerName":"Human","callerSessionId":"s_human",
        }

    def send_queue_mutation(self, action: str, **payload: Any) -> None:
        self.frames.append({"t": f"queue.{action}", **payload})

    def queue_mutation_result(self, mutation_id: str) -> dict[str, Any]:
        return {
            "clientMutationId": mutation_id,
            "commandId": "cmd_prompt",
            "sessionId": "s_bravo",
            "state": "queued",
            "steerCapability": "native_steer",
            "revision": 2,
            "seq": 2,
        }

    def catalog(self) -> dict[str, Any]:
        return {
            "harness": "codex",
            "catalogVersion": "1",
            "commands": [
                {"name": "compact", "class": "harness", "invocation": "structured"}
            ],
        }

    def send_commands_list(self) -> None:
        self.frames.append({"t": "commands.list"})

    def send_command(
        self,
        command: str,
        *,
        args: dict[str, Any] | None,
        client_command_id: str,
    ) -> None:
        self.frames.append(
            {"t": "command", "name": command, "args": args, "clientCommandId": client_command_id}
        )

    def command_result(self, client_id: str) -> dict[str, Any]:
        return {"t": "command.done", "clientCommandId": client_id, "ok": True}


class _FakePortableBoundSession:
    def __init__(self, calls: list[tuple[str, Any]]) -> None:
        self._calls = calls

    async def prompt(
        self,
        text: str,
        *,
        client_message_id: str | None = None,
        model_selection: Any = None,
    ) -> PromptOutcome:
        self._calls.append(
            (
                "prompt",
                {
                    "text": text,
                    "clientMessageId": client_message_id,
                    "modelSelection": model_selection,
                },
            )
        )
        return PromptOutcome(disposition="acknowledged", sessionId="s_bravo", clientMessageId=client_message_id, receipt=QueueReceipt(**{
            "commandId": "cmd_prompt",
            "clientMessageId": client_message_id,
            "sessionId": "s_bravo",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }))


class _FakePortableSessions:
    source_generation = "fixture-generation"
    def __init__(self, calls: list[tuple[str, Any]]) -> None:
        self._calls = calls

    def bind(
        self,
        *,
        agent_id: str,
        session_id: str,
        name: str | None = None,
    ) -> _FakePortableBoundSession:
        self._calls.append(
            (
                "bind",
                {
                    "agentId": agent_id,
                    "sessionId": session_id,
                    "name": name,
                },
            )
        )
        return _FakePortableBoundSession(self._calls)


class _FakePortable:
    def __init__(self, calls: list[tuple[str, Any]]) -> None:
        self.configured_gateway = "http://127.0.0.1:4551"
        self.sessions = _FakePortableSessions(calls)


@pytest.mark.asyncio
async def test_session_command_matrix_preserves_exact_target_and_correlation(
    monkeypatch: pytest.MonkeyPatch, tmp_path,
) -> None:
    backend = _backend()
    backend._host.storage_dir = tmp_path
    reader = _FakeSessionReader()
    app = _App()
    bindings: list[tuple[str, str | None, str | None]] = []
    portable_calls: list[tuple[str, Any]] = []

    async def session_reader(
        name: str,
        expected_session_id: str | None = None,
        expected_agent_id: str | None = None,
    ) -> _FakeSessionReader:
        bindings.append((name, expected_session_id, expected_agent_id))
        return reader

    async def member(_name: str) -> Any:
        return type("Member", (), {"agent_id": "a_bravo"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda *_args: None)

    async def portable() -> _FakePortable:
        return _FakePortable(portable_calls)

    monkeypatch.setattr(backend, "_nexus", portable)

    receipt = await backend.prompt(
        NexusPromptArgs(
            name="Bravo",
            agentId="a_bravo",
            sessionId="s_bravo",
            message="hello",
            clientMessageId="input_1",
        ),
        app,
    )
    steer = await backend.steer(
        NexusSteerArgs(
            name="Bravo", agentId="a_bravo", sessionId="s_bravo", message="redirect", clientMessageId="steer_1"
        ),
        app,
    )
    interrupt = await backend.interrupt(
        NexusInterruptArgs(name="Bravo", agentId="a_bravo", sessionId="s_bravo", clientMessageId="stop_1"),
        app,
    )
    mutation = await backend.queue_mutate(
        NexusQueueMutationArgs(
            name="Bravo",
            agentId="a_bravo",
            sessionId="s_bravo",
            action="cancel",
            clientMutationId="mutation_1",
            commandId="cmd_prompt",
            expectedRevision=1,
        ),
        app,
    )
    catalog = await backend.commands(
        NexusObserveArgs(name="Bravo", agentId="a_bravo", sessionId="s_bravo"), app
    )
    command = await backend.command(
        NexusCommandArgs(
            name="Bravo", agentId="a_bravo", sessionId="s_bravo", command="status", args={"verbose": True}, clientCommandId="command_1"
        ),
        app,
    )
    compact = await backend.compact(NexusCompactArgs(name="Bravo", agentId="a_bravo", sessionId="s_bravo"), app)

    assert receipt.client_message_id == "input_1"
    assert receipt.disposition == "acknowledged"
    assert receipt.receipt.command_id == "cmd_prompt"
    assert receipt.source_generation == "fixture-generation"
    assert steer.model_dump(by_alias=True) == {
        "sessionId": "s_bravo",
        "accepted": True,
        "delivery": "native",
        "turnId": "turn_1",
    }
    assert interrupt.model_dump(by_alias=True)["commandId"] == "cmd_interrupt"
    assert mutation.client_mutation_id == "mutation_1"
    assert catalog.commands[0].name == "compact"
    assert command.ok and compact.ok
    assert portable_calls == [
        (
            "bind",
            {"agentId": "a_bravo", "sessionId": "s_bravo", "name": "Bravo"},
        ),
        (
            "prompt",
            {
                "text": "hello",
                "clientMessageId": "input_1",
                "modelSelection": None,
            },
        ),
    ]
    assert bindings[:4] == [
        ("Bravo", "s_bravo", "a_bravo"),
        ("Bravo", "s_bravo", "a_bravo"),
        ("Bravo", "s_bravo", "a_bravo"),
        ("Bravo", "s_bravo", "a_bravo"),
    ]
    assert {frame.get("clientMessageId") for frame in reader.frames} >= {
        "steer_1",
        "stop_1",
    }
    assert {frame.get("clientCommandId") for frame in reader.frames} >= {
        "command_1"
    }


def test_reconnect_keeps_stable_identity_and_requeues_pending_input_once() -> None:
    reader = object.__new__(ObserveReader)
    reader.name = "Bravo"
    reader.expected_session_id = "s_bravo"
    reader.expected_agent_id = "a_bravo"
    reader._base_url = "http://127.0.0.1:4551"
    reader._last_stream_id = "88"
    reader._stop = threading.Event()
    reader._lock = threading.Lock()
    reader._input_queue = type("Queue", (), {})()
    queued: deque[dict[str, Any]] = deque()
    reader._input_queue.put = queued.append
    reader._input_queue.put_front = queued.appendleft
    reader._input_queue.put_front_many = lambda rows: queued.extendleft(reversed(rows))
    reader._pending_inputs = {}
    reader._queued_input_ids = set()

    reader.send_input("hello", client_message_id="input_reconnect", agent_id="a_bravo")
    sent = queued.popleft()
    reader._queued_input_ids.discard("input_reconnect")
    reader._requeue_pending_inputs()
    reader._requeue_pending_inputs()

    assert reader._ws_url() == (
        "ws://127.0.0.1:4551/api/agui/ws?session=Bravo&agentId=a_bravo&expectedSessionId=s_bravo&afterId=88"
    )
    assert list(queued) == [sent]
    assert sent == {
        "t": "input",
        "text": "hello",
        "clientMessageId": "input_reconnect",
        "expectedSessionId": "s_bravo",
        "agentId": "a_bravo",
    }


@pytest.mark.asyncio
async def test_portable_resource_results_match_the_frozen_backend_shapes() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payloads = {
            "/api/v1/threads": {
                "threads": [
                    {"name": "core", "members": ["a_bravo"], "lastAt": 9}
                ]
            },
            "/api/v1/agents/a_bravo": {
                "agent": {
                    "agentId": "a_bravo",
                    "name": "Bravo",
                    "disabled": False,
                },
                "runtimes": [
                    {
                        "runtimeId": "r_bravo",
                        "agentId": "a_bravo",
                        "presence": "online",
                        "harness": "codex",
                    }
                ],
            },
            "/api/conversation/prompt": {
                "target": "Bravo",
                "sessionId": "s_bravo",
                "turnActive": False,
                "steerCapability": "native_steer",
                "seq": 4,
                "revision": 2,
                "commands": [],
            },
        }
        return httpx.Response(
            200, json=payloads[request.url.path], request=request
        )

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )

    assert (await nexus.threads.list()).model_dump(by_alias=True) == {
        "threads": [{"name": "core", "members": ["a_bravo"], "lastAt": 9}]
    }
    assert (await nexus.agents.show("a_bravo")).model_dump(by_alias=True) == {
        "agent": {
            "agentId": "a_bravo",
            "name": "Bravo",
            "tier": None,
            "disabled": False,
        },
        "runtimes": [
            {
                "name": None,
                "runtimeId": "r_bravo",
                "agentId": "a_bravo",
                "active": None,
                "transport": None,
                "presence": "online",
                "harness": "codex",
                "cwd": None,
                "startedAt": None,
                "lastHeartbeat": None,
                "capabilities": None,
                "model": None,
                "modelReport": None,
            }
        ],
    }
    assert (
        await nexus.sessions.queue_snapshot(name="Bravo", agent_id="a_bravo")
    ).model_dump(by_alias=True) == {
        "target": "Bravo",
        "sessionId": "s_bravo",
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": 4,
        "revision": 2,
        "commands": [],
    }
