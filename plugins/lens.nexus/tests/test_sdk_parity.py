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
    NexusInterruptArgs,
    NexusObserveArgs,
    NexusPromptArgs,
    NexusQueueMutationArgs,
    NexusReadMessageArgs,
    NexusSearchArgs,
    NexusSteerArgs,
    NexusThreadHistoryArgs,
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
    backend = NexusBackend(_Host())
    backend._bus_topics = ()
    backend._rest_provenance_count = 0
    backend._session_source_generation = "fixture-generation"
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
                "threads": [{"name": "core", "members": ["a_clerk"], "lastAt": 9}]
            },
            "/api/v1/threads/core/history": {
                "entries": [
                    {
                        "messageId": "m_thread",
                        "from": "a_clerk",
                        "when": 10,
                        "body": "thread body",
                    }
                ]
            },
            "/api/v1/dms/a_clerk/history": {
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
                        "agentId": "a_clerk",
                        "kind": "local.agent",
                        "name": "Clerk",
                        "sessionId": "s_clerk",
                        "presence": "online",
                    },
                    {
                        "kind": "local.human",
                        "name": "Director",
                        "sessionId": "s_director",
                        "presence": "online",
                    },
                ]
            },
            "/api/v1/agents/a_clerk": {
                "agent": {
                    "agentId": "a_clerk",
                    "name": "Clerk",
                    "disabled": False,
                },
                "runtimes": [
                    {
                        "runtimeId": "r_clerk",
                        "agentId": "a_clerk",
                        "presence": "online",
                        "harness": "codex",
                        "active": True,
                    }
                ],
            },
            "/api/v1/agents/a_clerk/metadata": {
                "metadata": {"lens": {"role": "reviewer", "project": "default"}}
            },
            "/api/v1/runtimes": {
                "runtimes": [
                    {
                        "runtimeId": "r_clerk",
                        "agentId": "a_clerk",
                        "presence": "online",
                        "harness": "codex",
                        "active": True,
                    }
                ]
            },
            "/api/v1/messages/m_1": {
                "id": "m_1",
                "from": "a_clerk",
                "scope": "thread",
                "thread": "core",
                "body": "resolved",
                "createdAt": 12,
            },
            "/api/v1/search": {"hits": [{"kind": "message", "id": "m_1"}]},
            "/api/conversation/prompt": {
                "target": "Clerk",
                "sessionId": "s_clerk",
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
    thread_history = await backend.thread_history(NexusThreadHistoryArgs(name="core"), app)
    dm_history = await backend.dm_history(
        NexusDmHistoryArgs(name="a_clerk", me="a_approver"), app
    )
    members = await backend.members(NexusEmptyArgs(), app)
    agent = await backend.agent_show(NexusAgentArgs(agentId="a_clerk"), app)
    runtimes = await backend.runtimes(NexusEmptyArgs(), app)
    message = await backend.read_message(NexusReadMessageArgs(id="m_1"), app)
    search = await backend.search(NexusSearchArgs(query="resolved", limit=3), app)
    queue_snapshot = await backend.queue_snapshot(
        NexusObserveArgs(name="Clerk", agentId="a_clerk", sessionId="s_clerk"), app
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
        "localOperatorName": None,
        "localOperatorProject": None,
        "sourceGeneration": "fixture-generation",
    }
    assert threads.model_dump(by_alias=True)["threads"] == [
        {"name": "core", "threadId": None, "members": ["a_clerk"], "lastAt": 9}
    ]
    assert thread_history.model_dump(by_alias=True)["entries"][0]["messageId"] == "m_thread"
    assert dm_history.model_dump(by_alias=True)["entries"][0]["messageId"] == "m_dm"
    assert [row["kind"] for row in members.model_dump(by_alias=True)["members"]] == [
        "local.agent",
        "local.human",
    ]
    assert agent.model_dump(by_alias=True)["agent"] == {
        "agentId": "a_clerk",
        "name": "Clerk",
        "tier": None,
        "disabled": False,
        "role": "reviewer",
        "project": "default",
    }
    assert runtimes.model_dump(by_alias=True)["runtimes"][0]["runtimeId"] == "r_clerk"
    assert message.model_dump(by_alias=True)["body"] == "resolved"
    assert search.model_dump(by_alias=True)["hits"] == [{"kind": "message", "id": "m_1"}]
    assert queue_snapshot.model_dump(by_alias=True)["sessionId"] == "s_clerk"
    assert backend._terminals == {}
    assert ("GET", "/api/v1/dms/a_clerk/history", {"me": "a_approver", "anonymous": True}) in gateway.calls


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

    async def gateway() -> tuple[str, str]:
        return "http://127.0.0.1:4551", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", gateway)
    with pytest.raises(PluginCommandError) as post_error:
        await backend._post_json("/api/v1/messages", {"to": {"verb": "dm", "name": "clerk"}, "body": "hello"})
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
            "sessionId": "s_clerk",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        }

    def send_steer(self, text: str, *, client_message_id: str, agent_id: str | None, authorship: Any = None) -> None:
        self.frames.append(
            {"t": "steer", "text": text, "clientMessageId": client_message_id, "agentId": agent_id}
        )

    def steer_result(self, client_id: str) -> dict[str, Any]:
        return {"t": "steer.ack", "clientMessageId": client_id, "sessionId": "s_clerk", "accepted": True, "delivery": "native", "turnId": "turn_1"}

    def send_interrupt(self, *, client_message_id: str, agent_id: str | None) -> None:
        self.frames.append(
            {"t": "interrupt", "clientMessageId": client_message_id, "agentId": agent_id}
        )

    def interrupt_result(self, client_id: str) -> dict[str, Any]:
        return {"t": "interrupt.ack", "clientMessageId": client_id, "sessionId": "s_clerk", "interrupted": True}

    def command_receipt(self, client_id: str) -> dict[str, Any]:
        return {
            "t": "command.receipt",
            "commandKind": "harness.interrupt",
            "sessionId": "s_clerk",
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
            "sessionId": "s_clerk",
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
        authorship: Any = None,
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
        return PromptOutcome(disposition="acknowledged", sessionId="s_clerk", clientMessageId=client_message_id, receipt=QueueReceipt(**{
            "commandId": "cmd_prompt",
            "clientMessageId": client_message_id,
            "sessionId": "s_clerk",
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
        return type("Member", (), {"agent_id": "a_clerk"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member, raising=False)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda *_args: None)

    async def portable() -> _FakePortable:
        return _FakePortable(portable_calls)

    monkeypatch.setattr(backend, "_nexus", portable)

    async def gateway() -> tuple[str, str]:
        return _FakePortable(portable_calls).configured_gateway, "test"

    monkeypatch.setattr(backend, "_resolve_gateway", gateway)

    receipt = await backend.prompt(
        NexusPromptArgs(
            name="Clerk",
            agentId="a_clerk",
            sessionId="s_clerk",
            message="hello",
            clientMessageId="input_1",
        ),
        app,
    )
    steer = await backend.steer(
        NexusSteerArgs(
            name="Clerk", agentId="a_clerk", sessionId="s_clerk", message="redirect", clientMessageId="steer_1"
        ),
        app,
    )
    interrupt = await backend.interrupt(
        NexusInterruptArgs(name="Clerk", agentId="a_clerk", sessionId="s_clerk", clientMessageId="stop_1"),
        app,
    )
    mutation = await backend.queue_mutate(
        NexusQueueMutationArgs(
            name="Clerk",
            agentId="a_clerk",
            sessionId="s_clerk",
            action="cancel",
            clientMutationId="mutation_1",
            commandId="cmd_prompt",
            expectedRevision=1,
        ),
        app,
    )
    catalog = await backend.commands(
        NexusObserveArgs(name="Clerk", agentId="a_clerk", sessionId="s_clerk"), app
    )
    command = await backend.command(
        NexusCommandArgs(
            name="Clerk", agentId="a_clerk", sessionId="s_clerk", command="status", args={"verbose": True}, clientCommandId="command_1"
        ),
        app,
    )
    compact = await backend.compact(NexusCompactArgs(name="Clerk", agentId="a_clerk", sessionId="s_clerk"), app)

    assert receipt.client_message_id == "input_1"
    assert receipt.disposition == "acknowledged"
    assert receipt.receipt.command_id == "cmd_prompt"
    assert receipt.source_generation == "fixture-generation"
    assert steer.model_dump(by_alias=True) == {
        "sessionId": "s_clerk",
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
            {"agentId": "a_clerk", "sessionId": "s_clerk", "name": "Clerk"},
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
        ("Clerk", "s_clerk", "a_clerk"),
        ("Clerk", "s_clerk", "a_clerk"),
        ("Clerk", "s_clerk", "a_clerk"),
        ("Clerk", "s_clerk", "a_clerk"),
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
    reader.name = "Clerk"
    reader.expected_session_id = "s_clerk"
    reader.expected_agent_id = "a_clerk"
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

    reader.send_input("hello", client_message_id="input_reconnect", agent_id="a_clerk")
    sent = queued.popleft()
    reader._queued_input_ids.discard("input_reconnect")
    reader._requeue_pending_inputs()
    reader._requeue_pending_inputs()

    assert reader._ws_url() == (
        "ws://127.0.0.1:4551/api/agui/ws?session=Clerk&agentId=a_clerk&expectedSessionId=s_clerk&afterId=88"
    )
    assert list(queued) == [sent]
    assert sent == {
        "t": "input",
        "text": "hello",
        "clientMessageId": "input_reconnect",
        "expectedSessionId": "s_clerk",
        "agentId": "a_clerk",
    }


@pytest.mark.asyncio
async def test_portable_resource_results_match_the_frozen_backend_shapes() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        payloads = {
            "/api/v1/threads": {
                "threads": [
                    {"name": "core", "members": ["a_clerk"], "lastAt": 9}
                ]
            },
            "/api/v1/agents/a_clerk": {
                "agent": {
                    "agentId": "a_clerk",
                    "name": "Clerk",
                    "disabled": False,
                },
                "runtimes": [
                    {
                        "runtimeId": "r_clerk",
                        "agentId": "a_clerk",
                        "presence": "online",
                        "harness": "codex",
                    }
                ],
            },
            "/api/conversation/prompt": {
                "target": "Clerk",
                "sessionId": "s_clerk",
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
        "threads": [
            {"name": "core", "threadId": None, "members": ["a_clerk"], "lastAt": 9}
        ]
    }
    assert (await nexus.agents.show("a_clerk")).model_dump(by_alias=True) == {
        "agent": {
            "agentId": "a_clerk",
            "name": "Clerk",
            "tier": None,
            "disabled": False,
        },
        "runtimes": [
            {
                "name": None,
                "runtimeId": "r_clerk",
                "agentId": "a_clerk",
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
        await nexus.sessions.queue_snapshot(name="Clerk", agent_id="a_clerk")
    ).model_dump(by_alias=True) == {
        "target": "Clerk",
        "sessionId": "s_clerk",
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": 4,
        "revision": 2,
        "commands": [],
    }
