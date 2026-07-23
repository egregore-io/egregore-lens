import asyncio
import json
import threading
from collections import deque

import httpx
import pytest

from lens_nexus.models import QueueReceipt, SessionModelCatalog
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import bridge_models as bridge_models_module
from lens_nexus_plugin.projections import observe as observe_module
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.bridge_models import (
    NexusCommandArgs,
    NexusCompactArgs,
    NexusAgentLifecycleArgs,
    NexusDeleteThreadArgs,
    NexusEmptyArgs,
    NexusHistoryArgs,
    NexusInterruptArgs,
    NexusObserveArgs,
    NexusPromptArgs,
    NexusQueueMutationArgs,
    NexusRenameAgentArgs,
    NexusSteerArgs,
    NexusSessionTranscriptArgs,
    NexusThreadMemberArgs,
)


class _Storage:
    # Default route-test identity: a local-operator bearer SCOPED to the
    # resolve stub's gateway — writes refuse unscoped/no-auth credentials
    # before transport, and these tests exercise routes, not auth.
    def get(self, key, default=None):
        if key == "bearer":
            return "tok_routes"
        if key == "bearerGatewayUrl":
            return "http://localhost:19999"
        return default


class _Host:
    storage = _Storage()


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _terminal_receipt(
    command_kind: str,
    client_id: str,
    *,
    result: object | None = None,
) -> dict:
    receipt = {
        "t": "command.receipt",
        "commandKind": command_kind,
        "commandId": f"cmd:{client_id}",
        "clientId": client_id,
        "sessionId": "s_osprey",
        "state": "completed",
        "revision": 1,
        "seq": 1,
        "callerId": "s_human",
        "callerKind": "local.human",
        "callerName": "Operator",
        "callerSessionId": "s_human",
    }
    if result is not None:
        receipt["result"] = result
    return receipt


def _backend(monkeypatch):
    backend = NexusBackend(_Host())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: None)
    return backend


def _mock_async_client(monkeypatch, handler):
    real_client = backend_module.httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)


def _mock_sync_client(monkeypatch, handler):
    real_client = backend_module.httpx.Client

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "Client", factory)


def test_conversation_topics_subscribe_on_lane_mount_and_accumulate(monkeypatch):
    backend = _backend(monkeypatch)
    subscriptions = []
    monkeypatch.setattr(
        backend,
        "_ensure_fleet_reader",
        lambda url, app_handle, topics=None: subscriptions.append((url, topics)),
    )

    _run(
        backend._ensure_conversation_topic(
            "sys.message.thread.core-leads", object()
        )
    )
    _run(backend._ensure_conversation_topic("sys.dm.Operator", object()))

    assert subscriptions[-1] == (
        "http://localhost:19999",
        (
            "sys.fleet.status",
            "sys.message.thread.core-leads",
            "sys.dm.Operator",
        ),
    )


def _bare_observe_reader():
    reader = object.__new__(ObserveReader)
    reader.name = "osprey"
    reader._base_url = "http://localhost:19999"
    reader._headers = {}
    reader._protocols = ()
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._open_message_chunks = {}
    reader._open_message_chars = {}
    reader._open_tool_arg_chunks = {}
    reader._open_tool_arg_chars = {}
    reader._pending_record_rows = {}
    reader._pending_record_turns = deque()
    reader._recording_stalled = False
    reader._recorder = None
    reader._input_queue = observe_module._InputDeque()
    reader._pending_inputs = {}
    reader._queued_input_ids = set()
    reader._lock = threading.Lock()
    reader._stop = threading.Event()
    reader.live = True
    return reader


def test_thread_history_preserves_canonical_message_id(monkeypatch):
    backend = _backend(monkeypatch)

    async def ensure_topic(*_args, **_kwargs):
        return None

    async def get_history(path, **_kwargs):
        assert path == "/api/v1/threads/core-leads/history"
        return {
            "entries": [
                {
                    "messageId": "m_gateway_1",
                    "from": "harbor",
                    "when": 1,
                    "summary": "Status",
                    "body": "Ready",
                }
            ]
        }

    monkeypatch.setattr(backend, "_ensure_conversation_topic", ensure_topic)
    monkeypatch.setattr(backend, "_get", get_history)

    result = _run(
        backend.thread_history(NexusHistoryArgs(name="core-leads"), object())
    )

    assert result.model_dump(by_alias=True)["entries"] == [
        {
            "messageId": "m_gateway_1",
            "from": "harbor",
            "when": 1,
            "summary": "Status",
            "body": "Ready",
        }
    ]


def test_observe_reader_connects_to_agui_ws_with_cookie_and_after_id(monkeypatch):
    reader = _bare_observe_reader()
    reader._base_url = "http://localhost:19999/root"
    reader._headers = {
        "Authorization": "Bearer token",
        "Cookie": "nexus_human=h_cookie",
    }
    reader._last_stream_id = "1685811"
    seen = {}

    class _WebSocket:
        async def send_json(self, payload):
            seen.setdefault("sent", []).append(payload)

        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

    class _Connect:
        async def __aenter__(self):
            return _WebSocket()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _Session:
        def __init__(self, **kwargs):
            seen["session_headers"] = kwargs.get("headers")

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def ws_connect(self, url, **kwargs):
            seen["url"] = str(url)
            seen["heartbeat"] = kwargs.get("heartbeat")
            return _Connect()

    monkeypatch.setattr(observe_module.aiohttp, "ClientSession", _Session)

    with pytest.raises(RuntimeError, match="observe websocket ended"):
        asyncio.run(reader._run_ws_once())

    assert seen == {
        "session_headers": {
            "Authorization": "Bearer token",
            "Cookie": "nexus_human=h_cookie",
        },
        "url": "ws://localhost:19999/api/agui/ws?session=osprey&afterId=1685811",
        "heartbeat": 15,
    }


def test_prompt_sends_input_over_active_observe_ws(monkeypatch):
    class _PromptStorage:
        def get(self, key, default=None):
            if key == "humanCookie":
                return "h_cookie"
            if key == "csrfToken":
                return "c_token"
            if key == "authGatewayUrl":
                return "http://localhost:19999"
            return default

    class _PromptHost:
        storage = _PromptStorage()

    backend = NexusBackend(_PromptHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    calls = []

    class _BoundSession:
        async def prompt(
            self,
            text,
            *,
            client_message_id=None,
            model_selection=None,
        ):
            calls.append(
                (
                    "prompt",
                    text,
                    client_message_id,
                    model_selection.model_dump(
                        by_alias=True,
                        exclude_defaults=True,
                    ),
                )
            )
            return QueueReceipt(
                commandId="cmd_1",
                clientMessageId=client_message_id,
                sessionId="s_osprey",
                state="queued",
                revision=1,
                seq=7,
            )

    class _Sessions:
        def bind(self, *, agent_id, session_id, name=None):
            calls.append(("bind", agent_id, session_id, name))
            return _BoundSession()

    class _Portable:
        configured_gateway = "http://localhost:19999"
        sessions = _Sessions()

    async def portable():
        return _Portable()

    monkeypatch.setattr(backend, "_nexus", portable)
    monkeypatch.setattr(
        backend, "_bind_session_stream_emitter", lambda *_args: None
    )

    result = _run(
        backend.prompt(
            NexusPromptArgs(
                name="osprey",
                agentId="a_osprey",
                sessionId="s_osprey",
                message="status?",
                clientMessageId="lens:osprey:m1",
                modelSelection={
                    "catalogRevision": "rev-1",
                    "modelId": "target-model",
                    "options": {"effort": "high"},
                    "expectedSessionId": "s_osprey",
                    "expectedRuntimeId": "rt-osprey",
                    "expectedAdapterGeneration": "gen-1",
                },
            ),
            object(),
        )
    )

    assert result.model_dump(by_alias=True) == {
        "commandId": "cmd_1",
        "clientMessageId": "lens:osprey:m1",
        "sessionId": "s_osprey",
        "state": "queued",
        "revision": 1,
        "seq": 7,
    }
    assert "appliedModel" not in result.model_dump(by_alias=True)
    assert calls == [
        ("bind", "a_osprey", "s_osprey", "osprey"),
        (
            "prompt",
            "status?",
            "lens:osprey:m1",
            {
                "catalogRevision": "rev-1",
                "modelId": "target-model",
                "options": {"effort": "high"},
                "expectedSessionId": "s_osprey",
                "expectedRuntimeId": "rt-osprey",
                "expectedAdapterGeneration": "gen-1",
            },
        ),
    ]


def test_models_delegates_to_one_exact_portable_bound_session(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    catalog = {
        "agentId": "a_osprey",
        "sessionId": "s_osprey",
        "runtimeId": "rt-osprey",
        "adapterGeneration": "gen-1",
        "catalogRevision": "rev-1",
        "availability": "selectable",
        "models": [
            {
                "id": "target-model",
                "displayName": "Target Model",
                "options": [],
            }
        ],
        "active": None,
        "reason": None,
    }

    class _BoundSession:
        async def models(self):
            calls.append(("models",))
            return SessionModelCatalog.model_validate(catalog)

    class _Sessions:
        def bind(self, *, agent_id, session_id, name=None):
            calls.append(("bind", agent_id, session_id, name))
            return _BoundSession()

    class _Portable:
        configured_gateway = "http://localhost:19999"
        sessions = _Sessions()

    async def portable():
        return _Portable()

    monkeypatch.setattr(backend, "_nexus", portable)
    args = bridge_models_module.NexusSessionModelsArgs(
        agentId="a_osprey",
        sessionId="s_osprey",
        name="stale display hint",
    )

    result = _run(backend.models(args, object()))

    assert result.model_dump(by_alias=True) == catalog
    assert calls == [
        ("bind", "a_osprey", "s_osprey", "stale display hint"),
        ("models",),
    ]


def test_catalog_bridge_preserves_omitted_and_explicit_empty_models():
    base = {
        "agentId": "a_osprey",
        "sessionId": "s_osprey",
        "runtimeId": "rt-osprey",
        "adapterGeneration": "gen-1",
        "catalogRevision": "rev-1",
        "availability": "unsupported",
    }

    omitted = bridge_models_module.NexusSessionModelCatalogResult.model_validate(
        base
    ).model_dump(by_alias=True)
    explicit = bridge_models_module.NexusSessionModelCatalogResult.model_validate(
        {**base, "models": []}
    ).model_dump(by_alias=True)

    assert omitted == base
    assert explicit == {**base, "models": []}


def test_configured_prompt_rejects_foreign_selection_before_portable_call(
    monkeypatch,
):
    backend = _backend(monkeypatch)
    calls = []

    class _BoundSession:
        async def prompt(self, *_args, **_kwargs):
            calls.append("prompt")
            raise AssertionError("foreign selection reached portable prompt")

    class _Sessions:
        def bind(self, **_kwargs):
            calls.append("bind")
            return _BoundSession()

    class _Portable:
        configured_gateway = "http://localhost:19999"
        sessions = _Sessions()

    async def portable():
        return _Portable()

    monkeypatch.setattr(backend, "_nexus", portable)
    monkeypatch.setattr(
        backend, "_bind_session_stream_emitter", lambda *_args: None
    )
    with pytest.raises(Exception, match="different runtime session"):
        _run(
            backend.prompt(
                NexusPromptArgs(
                    name="osprey",
                    agentId="a_osprey",
                    sessionId="s_osprey",
                    message="status?",
                    clientMessageId="lens:osprey:m2",
                    modelSelection={
                        "catalogRevision": "rev-1",
                        "modelId": "target-model",
                        "expectedSessionId": "s_rebound",
                        "expectedRuntimeId": "rt-old",
                        "expectedAdapterGeneration": "gen-old",
                    },
                ),
                object(),
            )
        )

    assert calls == []


def test_bridge_models_keep_queue_acceptance_separate_from_native_result():
    applied = bridge_models_module.NexusAppliedSessionModel(
        catalogRevision="rev-1",
        modelId="target-model",
        runtimeId="rt-osprey",
        adapterGeneration="gen-1",
        nativeAckId="ack-1",
    )
    completed = bridge_models_module.NexusConfiguredTurnResult(
        delivered=True,
        appliedModel=applied,
    )
    failed = bridge_models_module.NexusConfiguredTurnError(
        code=-32001,
        message="model application failed",
    )
    queued = bridge_models_module.NexusQueueReceipt(
        commandId="cmd-1",
        clientMessageId="cm-1",
        sessionId="s_osprey",
        state="queued",
        revision=1,
        seq=1,
    )

    assert completed.model_dump(by_alias=True)["appliedModel"]["nativeAckId"] == (
        "ack-1"
    )
    assert failed.model_dump(by_alias=True) == {
        "code": -32001,
        "message": "model application failed",
    }
    assert "appliedModel" not in queued.model_dump(by_alias=True)


@pytest.mark.parametrize(
    "payload",
    [
        {"sessionId": "s_osprey", "message": "hello"},
        {"agentId": "a_osprey", "message": "hello"},
        {
            "agentId": "a_osprey",
            "sessionId": "s_osprey",
            "message": "hello",
            "modelSelection": None,
        },
    ],
)
def test_prompt_bridge_requires_exact_binding_and_non_null_selection(payload):
    with pytest.raises(Exception):
        NexusPromptArgs.model_validate(payload)


def test_register_exposes_catalog_and_prompt_without_separate_apply():
    import inspect

    source = inspect.getsource(backend_module.register)

    assert "host.command(backend.models)" in source
    assert "host.command(backend.prompt)" in source
    assert "select_model" not in source
    assert "apply_model" not in source


def test_steer_uses_daemon_adapter_with_stable_client_message_id(monkeypatch):
    backend = NexusBackend(_CookieHost())
    sent = {}

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None):
            sent.update(
                text=text,
                clientMessageId=client_message_id,
                agentId=agent_id,
            )

        def steer_result(self, client_message_id):
            return {
                "t": "steer.ack",
                "clientMessageId": client_message_id,
                "accepted": True,
                "delivery": "interrupt_and_send",
                "turnId": "turn_9",
            }

        def command_receipt(self, client_id):
            return None

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        sent["sessionId"] = expected_session_id
        sent["expectedAgentId"] = expected_agent_id
        return _Reader()

    async def member_for_agent(_name):
        return type("Member", (), {"agent_id": "a_osprey"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member_for_agent)

    result = _run(
        backend.steer(
            NexusSteerArgs(
                name="osprey",
                sessionId="s_osprey",
                message="redirect now",
                clientMessageId="redirect-stable",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "accepted": True,
        "delivery": "interrupt_and_send",
        "turnId": "turn_9",
    }
    assert sent == {
        "text": "redirect now",
        "clientMessageId": "redirect-stable",
        "agentId": "a_osprey",
        "sessionId": "s_osprey",
        "expectedAgentId": "a_osprey",
    }


def test_steer_timeout_defers_to_exact_completed_durable_receipt(monkeypatch):
    """A route deadline is not a durable command failure.

    The host Gateway can time out its daemon IPC wait while the already
    accepted steer continues and later publishes its caller-bound receipt.
    Lens must not show a false failure for that completed command.
    """
    backend = NexusBackend(_CookieHost())
    sent = {"frames": 0}

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None):
            sent["frames"] += 1
            sent["clientMessageId"] = client_message_id

        def steer_result(self, client_message_id):
            return {
                "t": "steer.err",
                "clientMessageId": client_message_id,
                "status": 503,
                "error": "daemon IPC request timed out after 10000ms: rpc_1",
            }

        def command_receipt(self, client_id):
            receipt = _terminal_receipt(
                "harness.steer",
                client_id,
                result={"accepted": True, "delivery": "steered"},
            )
            receipt["commandId"] = "cmd_steer_1"
            return receipt

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        return _Reader()

    async def member_for_agent(_name):
        return type("Member", (), {"agent_id": "a_osprey"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member_for_agent)

    result = _run(
        backend.steer(
            NexusSteerArgs(
                name="osprey",
                message="redirect now",
                clientMessageId="redirect-timeout",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "accepted": True,
        "delivery": "durable_receipt",
        "turnId": None,
    }
    assert sent == {
        "frames": 1,
        "clientMessageId": "redirect-timeout",
    }


def test_steer_typed_rejection_remains_terminal(monkeypatch):
    backend = NexusBackend(_CookieHost())

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None):
            pass

        def steer_result(self, client_message_id):
            return {
                "t": "steer.err",
                "clientMessageId": client_message_id,
                "status": 409,
                "error": "no active turn",
            }

        def command_receipt(self, client_id):
            return None

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        return _Reader()

    async def member_for_agent(_name):
        return type("Member", (), {"agent_id": "a_osprey"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member_for_agent)

    with pytest.raises(backend_module.PluginCommandError, match="no active turn"):
        _run(
            backend.steer(
                NexusSteerArgs(name="osprey", message="redirect now"),
                object(),
            )
        )


def test_interrupt_requires_ack_and_completed_receipt_with_one_frame(monkeypatch):
    # LP11 (Prism m_50144b46 / Bravo m_f4fe3621): one visible Stop -> EXACTLY one
    # interrupt frame with clientMessageId -> ack + completed caller-bound
    # command.receipt, in either arrival order. Here the receipt lands before
    # the ack (the durable projection and route completion race).
    backend = NexusBackend(_CookieHost())
    sent = {"frames": 0}

    class _Reader:
        def __init__(self):
            self.ack_polls = 0

        def send_interrupt(self, *, client_message_id, agent_id=None):
            sent["frames"] += 1
            sent["clientMessageId"] = client_message_id
            sent["agentId"] = agent_id

        def interrupt_result(self, client_message_id):
            self.ack_polls += 1
            if self.ack_polls < 2:
                return None
            return {
                "t": "interrupt.ack",
                "clientMessageId": client_message_id,
                "interrupted": True,
            }

        def command_receipt(self, client_id):
            receipt = _terminal_receipt("harness.interrupt", client_id)
            receipt["commandId"] = "cmd_9"
            return receipt

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        sent["sessionId"] = expected_session_id
        return _Reader()

    async def member_for_agent(_name):
        return type("Member", (), {"agent_id": "a_osprey"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member_for_agent)

    result = _run(
        backend.interrupt(
            NexusInterruptArgs(
                name="osprey",
                sessionId="s_osprey",
                clientMessageId="int-stable",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "interrupted": True,
        "commandId": "cmd_9",
        "state": "completed",
    }
    assert sent["frames"] == 1
    assert sent["clientMessageId"] == "int-stable"
    assert sent["agentId"] == "a_osprey"
    assert sent["sessionId"] == "s_osprey"


def test_interrupt_waits_until_completed_receipt_is_available(monkeypatch):
    # ObserveReader exposes only canonical terminal receipts. The route must
    # keep waiting while the durable receipt has not arrived.
    backend = NexusBackend(_CookieHost())

    class _Reader:
        def __init__(self):
            self.receipt_polls = 0

        def send_interrupt(self, *, client_message_id, agent_id=None):
            pass

        def interrupt_result(self, client_message_id):
            return {
                "t": "interrupt.ack",
                "clientMessageId": client_message_id,
                "interrupted": True,
            }

        def command_receipt(self, client_id):
            self.receipt_polls += 1
            if self.receipt_polls < 3:
                return None
            receipt = _terminal_receipt("harness.interrupt", client_id)
            receipt["commandId"] = "cmd_9"
            return receipt

    holder = {}

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        holder["reader"] = _Reader()
        return holder["reader"]

    async def member_for_agent(_name):
        return type("Member", (), {"agent_id": "a_osprey"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member_for_agent)

    result = _run(
        backend.interrupt(NexusInterruptArgs(name="osprey"), object())
    )

    assert result.state == "completed"
    assert holder["reader"].receipt_polls >= 3


def test_interrupt_err_raises_typed(monkeypatch):
    backend = NexusBackend(_CookieHost())

    class _Reader:
        def send_interrupt(self, *, client_message_id, agent_id=None):
            pass

        def interrupt_result(self, client_message_id):
            return {
                "t": "interrupt.err",
                "clientMessageId": client_message_id,
                "status": 409,
                "error": "no active turn",
            }

        def command_receipt(self, client_id):
            return None

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        return _Reader()

    async def member_for_agent(_name):
        return type("Member", (), {"agent_id": "a_osprey"})()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    monkeypatch.setattr(backend, "_member_for_agent", member_for_agent)

    with pytest.raises(backend_module.PluginCommandError) as excinfo:
        _run(backend.interrupt(NexusInterruptArgs(name="osprey"), object()))
    assert excinfo.value.kind == "unsupported"
    assert "no active turn" in str(excinfo.value)


def test_queue_mutation_waits_for_correlated_durable_ack(monkeypatch):
    backend = NexusBackend(_CookieHost())
    sent = {}

    class _Reader:
        def send_queue_mutation(self, action, **kwargs):
            sent.update(action=action, **kwargs)

        def queue_mutation_result(self, client_mutation_id):
            return {
                "t": "queue.mutation.ack",
                "action": "edit",
                "clientMutationId": client_mutation_id,
                "commandId": "cmd_1",
                "sessionId": "s_osprey",
                "state": "queued",
                "steerCapability": "native_steer",
                "revision": 3,
                "seq": 11,
            }

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        sent["sessionId"] = expected_session_id
        return _Reader()

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    result = _run(
        backend.queue_mutate(
            NexusQueueMutationArgs(
                name="osprey",
                sessionId="s_osprey",
                action="edit",
                clientMutationId="mutation-stable",
                commandId="cmd_1",
                expectedRevision=2,
                text="revised",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "clientMutationId": "mutation-stable",
        "commandId": "cmd_1",
        "sessionId": "s_osprey",
        "state": "queued",
        "steerCapability": "native_steer",
        "revision": 3,
        "seq": 11,
    }
    assert sent == {
        "action": "edit",
        "client_mutation_id": "mutation-stable",
        "agent_id": None,
        "command_id": "cmd_1",
        "expected_revision": 2,
        "text": "revised",
        "command_ids": [],
        "expected_revisions": [],
        "sessionId": "s_osprey",
    }


def test_queue_snapshot_reads_current_daemon_truth_for_stable_agent(monkeypatch):
    backend = NexusBackend(_CookieHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/conversation/prompt"
        assert request.url.params.get("name") == "osprey"
        assert request.url.params.get("agentId") == "a_osprey"
        return httpx.Response(
            200,
            json={
                "target": "osprey",
                "sessionId": "s_current",
                "turnActive": False,
                "steerCapability": "native_steer",
                "seq": 12,
                "revision": 12,
                "commands": [],
            },
        )

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.queue_snapshot(
            NexusObserveArgs(
                name="osprey", agentId="a_osprey", sessionId="s_previous"
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "target": "osprey",
        "sessionId": "s_current",
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": 12,
        "revision": 12,
        "commands": [],
    }


def test_observe_tail_accepts_numeric_stream_event_ids(monkeypatch):
    backend = _backend(monkeypatch)
    monkeypatch.setattr(backend, "_bind_recorder_emitter", lambda _app: None)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda _app: None)

    class _Reader:
        live = True
        turn_active = False

        def tail(self):
            return [
                {
                    "id": "event-191",
                    "streamEventId": 191,
                    "role": "agent",
                    "when": 1_784_520_000_000,
                    "text": "numeric cursor",
                }
            ]

        def queue_snapshot(self):
            return None

    captured = {}

    def ensure(
        _url,
        _headers,
        _name,
        expected_session_id=None,
        protocols=(),
        expected_agent_id=None,
    ):
        captured.update(
            sessionId=expected_session_id,
            agentId=expected_agent_id,
        )
        return _Reader()

    monkeypatch.setattr(
        backend._observers,
        "ensure",
        ensure,
    )

    result = _run(
        backend.observe_tail(
            NexusObserveArgs(name="osprey", agentId="a_osprey", sessionId="s_osprey"),
            app_handle=object(),
        )
    )

    assert result.events[0].stream_event_id == 191
    assert result.model_dump()["events"][0]["streamEventId"] == 191
    assert captured == {"sessionId": "s_osprey", "agentId": "a_osprey"}


def test_observe_stop_propagates_exact_gateway_agent_and_session(monkeypatch):
    backend = _backend(monkeypatch)
    stopped = []
    monkeypatch.setattr(
        backend._observers,
        "stop",
        lambda name,
        session_id=None,
        expected_agent_id=None,
        base_url=None: stopped.append(
            (name, session_id, expected_agent_id, base_url)
        ),
    )

    result = _run(
        backend.observe_stop(
            NexusObserveArgs(
                name="worker",
                agentId="a_shared",
                sessionId="s_old",
                gateway="http://gateway-old",
            ),
            object(),
        )
    )

    assert result.ok is True
    assert stopped == [
        ("worker", "s_old", "a_shared", "http://gateway-old")
    ]


def test_rename_agent_retargets_only_the_stable_observer(monkeypatch):
    backend = _backend(monkeypatch)
    renamed = []

    class _CommandClient:
        async def command(self, kind, payload):
            assert kind == "admin.rename"
            assert payload == {"source": "a_left", "target": "renamed"}
            return {
                "agentId": "a_left",
                "sessionId": "s_left",
                "name": "renamed",
                "previous": "worker",
            }

    monkeypatch.setattr(
        backend,
        "_command_intent_client",
        lambda _project: _CommandClient(),
    )
    monkeypatch.setattr(
        backend._observers,
        "rename",
        lambda previous, current, expected_agent_id=None: renamed.append(
            (previous, current, expected_agent_id)
        ),
    )

    result = _run(
        backend.rename_agent(
            NexusRenameAgentArgs(source="a_left", newName="renamed"),
            object(),
        )
    )

    assert result.agent_id == "a_left"
    assert renamed == [("worker", "renamed", "a_left")]


class _CookieStorage:
    def get(self, key, default=None):
        if key == "humanCookie":
            return "h_cookie"
        if key == "csrfToken":
            return "c_token"
        if key == "authGatewayUrl":
            return "http://localhost:19999"
        return default


class _CookieHost:
    storage = _CookieStorage()


class _CommandReader:
    """Fake reader for the structured command surface: records the envelope
    and answers with a scripted terminal frame."""

    live = True

    def __init__(self, result=None, catalog=None):
        self.sent = []
        self.listed = 0
        self._result = result
        self._catalog = catalog

    def send_command(self, command, *, args=None, client_command_id):
        self.sent.append(
            {"command": command, "args": args, "clientCommandId": client_command_id}
        )

    def send_commands_list(self):
        self.listed += 1

    def command_result(self, client_command_id):
        result = self._result
        if result is None:
            return None
        return {**result, "clientCommandId": client_command_id}

    def catalog(self):
        return self._catalog


def _command_backend(monkeypatch, reader):
    backend = NexusBackend(_CookieHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(
        backend._observers,
        "ensure",
        lambda base_url, headers, name, expected_session_id=None, protocols=(): (
            reader
        ),
    )
    return backend


def test_command_sends_envelope_and_returns_on_done(monkeypatch):
    reader = _CommandReader(result={"t": "command.done", "ok": True})
    backend = _command_backend(monkeypatch, reader)

    result = _run(
        backend.command(
            NexusCommandArgs(
                name="osprey",
                command="model",
                args={"model": "opus-4-8"},
                clientCommandId="cc_test",
            ),
            object(),
        )
    )

    assert result.model_dump()["ok"] is True
    assert reader.sent == [
        {
            "command": "model",
            "args": {"model": "opus-4-8"},
            "clientCommandId": "cc_test",
        }
    ]


def test_command_maps_err_frames_to_plugin_errors(monkeypatch):
    reader = _CommandReader(
        result={"t": "command.err", "error": "unknown command: warp",
                "code": "unknown_command"},
    )
    backend = _command_backend(monkeypatch, reader)

    try:
        _run(
            backend.command(
                NexusCommandArgs(name="osprey", command="warp"), object()
            )
        )
    except backend_module.PluginCommandError as err:
        assert "unknown command: warp" in str(err)
    else:
        raise AssertionError("command.err must raise PluginCommandError")


def test_compact_rides_the_command_envelope(monkeypatch):
    reader = _CommandReader(result={"t": "command.done", "ok": True})
    backend = _command_backend(monkeypatch, reader)

    result = _run(backend.compact(NexusCompactArgs(name="osprey"), object()))

    assert result.model_dump()["ok"] is True
    assert len(reader.sent) == 1
    assert reader.sent[0]["command"] == "compact"
    assert reader.sent[0]["args"] is None


def test_commands_returns_the_session_catalog(monkeypatch):
    catalog = {
        "t": "commands.catalog",
        "target": "osprey",
        "harness": "claude",
        "catalogVersion": "v1",
        "commands": [
            {
                "name": "compact", "class": "gateway", "title": "Compact context",
                "invocation": "structured", "needsTurn": True, "args": [],
            },
            {
                "name": "model", "class": "harness", "title": "Set model",
                "invocation": "structured", "needsTurn": False,
                "args": [{"name": "model", "type": "string", "required": True,
                          "enum": None}],
            },
        ],
    }
    reader = _CommandReader(catalog=catalog)
    backend = _command_backend(monkeypatch, reader)

    result = _run(backend.commands(NexusObserveArgs(name="osprey"), object()))

    dumped = result.model_dump()
    assert dumped["harness"] == "claude"
    assert dumped["catalogVersion"] == "v1"
    assert [c["name"] for c in dumped["commands"]] == ["compact", "model"]
    assert dumped["commands"][0]["class"] == "gateway"
    assert dumped["commands"][1]["args"][0]["required"] is True
    # Cached catalog short-circuits: no re-request needed.
    assert reader.listed == 0


def test_observe_reader_captures_command_frames_off_the_row_pipeline():
    reader = _bare_observe_reader()
    reader._catalog = None
    reader._command_results = {}

    reader._consume_message(json.dumps({
        "t": "commands.catalog", "target": "osprey", "harness": "claude",
        "catalogVersion": "v1", "commands": [],
    }))
    reader._consume_message(json.dumps({
        "t": "command.ack", "clientCommandId": "cc_1",
    }))
    reader._consume_message(json.dumps({
        "t": "command.done", "clientCommandId": "cc_1", "ok": True,
    }))
    reader._consume_message(json.dumps({
        "t": "command.err", "clientCommandId": "cc_2",
        "error": "invalid", "code": "invalid_args",
    }))

    assert reader.catalog()["catalogVersion"] == "v1"
    assert reader.command_result("cc_1")["ok"] is True
    assert reader.command_result("cc_2")["code"] == "invalid_args"
    # None of the control frames become chat rows.
    assert reader.tail() == []


def test_delete_thread_uses_thread_delete_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.delete_thread(
            NexusDeleteThreadArgs(name="smoke thread"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "DELETE",
        "path": "/api/v1/threads/smoke%20thread",
    }


def test_add_thread_member_posts_the_member_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.add_thread_member(
            NexusThreadMemberArgs(name="smoke thread", member="liv"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "POST",
        "path": "/api/v1/threads/smoke%20thread/members",
        "body": {"member": "liv"},
    }


def test_remove_thread_member_deletes_the_member_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.remove_thread_member(
            NexusThreadMemberArgs(name="smoke thread", member="liv"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "DELETE",
        "path": "/api/v1/threads/smoke%20thread/members/liv",
    }


def test_agent_lifecycle_uses_delete_agent_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        seen.append((request.method, request.url.path, request.url.query.decode()))
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    for verb in ("kill_agent", "evict_agent", "delete_agent"):
        result = _run(
            getattr(backend, verb)(
                NexusAgentLifecycleArgs(name="harbor"),
                object(),
            )
        )
        assert result.model_dump()["ok"] is True

    assert seen == [
        ("DELETE", "/api/v1/agents/harbor", "kill=1"),
        ("DELETE", "/api/v1/agents/harbor", "evict=1"),
        ("DELETE", "/api/v1/agents/harbor", "delete=1"),
    ]


def test_observe_reader_keeps_message_content_when_lifecycle_events_share_stream_id():
    reader = _bare_observe_reader()

    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m1",'
        '"role":"assistant","streamEventId":"1685811","timestamp":123}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1",'
        '"delta":"hello","streamEventId":"1685811","timestamp":123}'
    )

    assert reader.tail()[-1]["text"] == "hello"


def test_observe_reader_exposes_stable_message_and_stream_ids():
    reader = _bare_observe_reader()

    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m1",'
        '"role":"assistant","streamEventId":"1685811","timestamp":123}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1",'
        '"delta":"hello","streamEventId":"1685811","timestamp":123}'
    )

    row = reader.tail()[-1]
    assert row["id"] == "m1"
    assert row["messageId"] == "m1"
    assert row["streamEventId"] == "1685811"
    assert row["text"] == "hello"


def test_observe_reader_exposes_stable_tool_and_stream_ids():
    reader = _bare_observe_reader()

    reader._consume_line(
        'data: {"type":"TOOL_CALL_START","toolCallId":"tc1",'
        '"toolCallName":"nexus","streamEventId":"1685812","timestamp":124}'
    )
    reader._consume_line(
        'data: {"type":"TOOL_CALL_RESULT","toolCallId":"tc1",'
        '"content":"ok","streamEventId":"1685813","timestamp":125}'
    )

    row = reader.tail()[-1]
    assert row["id"] == "tool:tc1"
    assert row["streamEventId"] == "1685812"
    assert row["tool"]["id"] == "tc1"
    assert row["tool"]["result"] == "ok"


def test_observe_reader_preserves_distinct_rows_when_complete_message_arrives():
    reader = _bare_observe_reader()

    fragments = [
        ("m_partial_1", "Yes. The running instance is `main @ 29", 101),
        ("m_partial_2", "d4f4d`,", 102),
        ("m_partial_3", "which includes the updated Nexus Python bridge.", 103),
    ]
    for message_id, text, stream_id in fragments:
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{stream_id}","timestamp":1000}}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{stream_id}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{stream_id}","timestamp":1000}}'
        )

    complete = (
        "Yes. The running instance is `main @ 29d4f4d`, which includes the "
        "updated Nexus Python bridge."
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m_final",'
        '"role":"assistant","streamEventId":"99","timestamp":1002}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m_final",'
        f'"delta":{json.dumps(complete)},"streamEventId":"99","timestamp":1002}}'
    )
    reader._consume_line(
        'data: {"type":"TEXT_MESSAGE_END","messageId":"m_final",'
        '"streamEventId":"99","timestamp":1002}'
    )

    assert [row["text"] for row in reader.tail()] == [
        "Yes. The running instance is `main @ 29",
        "d4f4d`,",
        "which includes the updated Nexus Python bridge.",
        complete,
    ]


def test_observe_reader_preserves_distinct_live_message_fragments():
    reader = _bare_observe_reader()

    fragments = [
        ("m_chunk_1", "The fresh dev instance is up on V"),
        ("m_chunk_2", "ite `"),
        ("m_chunk_3", "146"),
        ("m_chunk_4", "4` and CDP `9297`."),
        ("m_chunk_5", " I’m doing an ocular check now."),
    ]
    for index, (message_id, text) in enumerate(fragments, start=1):
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{200 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{200 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{200 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "The fresh dev instance is up on V",
        "ite `",
        "146",
        "4` and CDP `9297`.",
        " I’m doing an ocular check now.",
    ]


def test_observe_reader_keeps_separate_complete_messages():
    reader = _bare_observe_reader()

    for index, text in enumerate(["First complete.", "Second complete."], start=1):
        message_id = f"m_complete_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{300 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{300 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{300 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "First complete.",
        "Second complete.",
    ]


def test_observe_reader_keeps_similar_complete_messages():
    reader = _bare_observe_reader()

    for index, text in enumerate(
        ["I can do that safely.", "I can do that safely now."],
        start=1,
    ):
        message_id = f"m_similar_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{400 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{400 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{400 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "I can do that safely.",
        "I can do that safely now.",
    ]


def test_observe_reader_keeps_identical_complete_messages_with_distinct_ids():
    reader = _bare_observe_reader()

    for index in range(1, 3):
        message_id = f"m_repeat_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{450 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            '"delta":"Noted.","streamEventId":"'
            f'{450 + index}","timestamp":1000}}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{450 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == ["Noted.", "Noted."]


def test_observe_reader_does_not_merge_distinct_agent_messages():
    reader = _bare_observe_reader()

    for index, text in enumerate(
        ["This is a real first sentence.", "this is a separate second sentence."],
        start=1,
    ):
        message_id = f"m_distinct_{index}"
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_START","messageId":"{message_id}",'
            f'"role":"assistant","streamEventId":"{500 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_CONTENT","messageId":"{message_id}",'
            f'"delta":{json.dumps(text)},"streamEventId":"{500 + index}",'
            '"timestamp":1000}'
        )
        reader._consume_line(
            f'data: {{"type":"TEXT_MESSAGE_END","messageId":"{message_id}",'
            f'"streamEventId":"{500 + index}","timestamp":1000}}'
        )

    assert [row["text"] for row in reader.tail()] == [
        "This is a real first sentence.",
        "this is a separate second sentence.",
    ]


def _member_row(name, kind, presence="online", agent="claude"):
    row = {"name": name, "sessionId": f"s_{name}", "kind": kind, "tier": kind, "presence": presence}
    if kind == "agent":
        row["agent"] = agent
    return row


class _FakeObservers:
    def __init__(self):
        self.ensured = []

    def ensure(
        self,
        url,
        headers,
        name,
        expected_session_id=None,
        protocols=(),
        expected_agent_id=None,
    ):
        self.ensured.append((name, headers.get("Cookie")))
        return object()


def _cookie_backend(monkeypatch, tmp_path):
    import pactree
    import pactree.components
    import pactree.context.base

    class _AttachStorage:
        def get(self, key, default=None):
            if key == "humanCookie":
                return "h_cookie"
            if key == "csrfToken":
                return "c_token"
            if key == "authGatewayUrl":
                return "http://localhost:19999"
            return default

    class _AttachHost:
        storage = _AttachStorage()
        pact = pactree

        def space(self, slug):
            path = tmp_path / "spaces" / slug
            path.mkdir(parents=True, exist_ok=True)
            return path

    backend = NexusBackend(_AttachHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda url, app_handle: None)
    backend._observers = _FakeObservers()
    return backend


def test_members_auto_attaches_recorder_observers_to_every_wired_agent(monkeypatch, tmp_path):
    """Recording must not depend on someone clicking into a session: the
    roster read itself attaches an observe reader (recorder included) for
    every agent — online or not (offline agents reconnect via backoff)."""
    backend = _cookie_backend(monkeypatch, tmp_path)

    def handler(request):
        if request.url.path == "/api/v1/members":
            return httpx.Response(
                200,
                json=[
                    _member_row("aesop", "agent"),
                    _member_row("Owner", "human"),
                    _member_row("cody", "agent", presence="offline", agent="opencode"),
                ],
            )
        if request.url.path == "/api/v1/agents/aesop/metadata":
            return httpx.Response(200, json={
                "metadata": {"lens": {"project": "runtime", "role": "reviewer"}}
            })
        if request.url.path == "/api/v1/agents/cody/metadata":
            return httpx.Response(200, json={"metadata": {}})
        raise AssertionError(request.url.path)

    _mock_async_client(monkeypatch, handler)

    async def scenario():
        result = await backend.members(NexusEmptyArgs(), app_handle=object())
        await asyncio.sleep(0.05)  # attach rides a background task now
        return result

    result = _run(scenario())

    assert [m.name for m in result.members] == ["aesop", "Owner", "cody"]
    assert result.members[0].project == "runtime"
    assert result.members[0].role == "reviewer"
    assert result.members[1].project is None
    assert result.members[1].role is None
    ensured = backend._observers.ensured
    assert [name for name, _ in ensured] == ["aesop", "cody"]
    assert all(
        cookie == "nexus_human=h_cookie; nexus_csrf=c_token"
        for _, cookie in ensured
    )


def test_members_treats_dotted_local_agent_as_an_agent(monkeypatch, tmp_path):
    backend = _cookie_backend(monkeypatch, tmp_path)

    def handler(request):
        if request.url.path == "/api/v1/members":
            return httpx.Response(
                200,
                json=[
                    {
                        **_member_row("bravo", "local.agent"),
                        "agentId": "a_bravo",
                    }
                ],
            )
        if request.url.path == "/api/v1/agents/a_bravo/metadata":
            return httpx.Response(
                200,
                json={
                    "metadata": {
                        "lens": {"project": "runtime", "role": "reviewer"}
                    }
                },
            )
        raise AssertionError(request.url.path)

    _mock_async_client(monkeypatch, handler)

    async def scenario():
        result = await backend.members(NexusEmptyArgs(), app_handle=object())
        await asyncio.sleep(0.05)
        return result

    result = _run(scenario())

    assert result.members[0].agent == "other"
    assert result.members[0].project == "runtime"
    assert result.members[0].role == "reviewer"
    assert backend._observers.ensured == [
        ("bravo", "nexus_human=h_cookie; nexus_csrf=c_token")
    ]


def test_members_skips_auto_attach_without_cookie(monkeypatch):
    backend = _backend(monkeypatch)  # _Host has no cookie
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda url, app_handle: None)
    backend._observers = _FakeObservers()

    def handler(request):
        if request.url.path == "/api/v1/members":
            return httpx.Response(200, json=[_member_row("aesop", "agent")])
        return httpx.Response(200, json={"metadata": {}})

    _mock_async_client(monkeypatch, handler)

    async def scenario():
        result = await backend.members(NexusEmptyArgs(), app_handle=object())
        await asyncio.sleep(0.05)
        return result

    result = _run(scenario())

    assert [m.name for m in result.members] == ["aesop"]
    assert backend._observers.ensured == []


def test_session_artifacts_reads_the_plugin_space_with_the_pact_engine(tmp_path):
    """C23 space + `uses: pact` provision end to end: a REAL recorded .pact
    projects to artifact groups with no kernel involvement."""
    import pactree
    import pactree.components
    import pactree.context.base

    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.bridge_models import NexusSessionArtifactsArgs

    space = tmp_path / "spaces" / "sessions"
    space.mkdir(parents=True)
    recorder = PactRecorder(sessions_root=space, engine=pactree)
    try:
        recorder.record(
            "cody",
            {
                "id": "tool:c1",
                "role": "tool",
                "when": 1_700_000_111_000,
                "text": "",
                "tool": {
                    "id": "c1",
                    "name": "write",
                    "status": "done",
                    "args": '{"filePath": "/tmp/x.md", "content": "hi"}',
                    "result": "ok",
                },
            },
            cursor="9",
        )
        recorder.flush()
    finally:
        recorder.stop()

    class _SpaceHost:
        storage = _Storage()
        pact = pactree

        def space(self, slug):
            assert slug == "sessions"
            return space

    backend = NexusBackend(_SpaceHost())
    result = _run(
        backend.session_artifacts(
            NexusSessionArtifactsArgs(name="cody"), app_handle=object()
        )
    )
    assert result["session_id"] == "cody"
    assert result["total"] == 1
    group = result["groups"][0]
    assert group["label"] == "LATEST"
    assert group["artifacts"][0]["name"] == "x.md"
    assert group["artifacts"][0]["created_at_ms"] == 1_700_000_111_000


def test_session_transcript_reads_canonical_pact_in_an_isolated_child(tmp_path):
    import os

    from lens_nexus_plugin.pact.artifact_reader import (
        session_transcript_rows_isolated_with_pid,
    )
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder

    space = tmp_path / "spaces" / "sessions"
    space.mkdir(parents=True)
    recorder = PactRecorder(sessions_root=space)
    try:
        recorder.record_batch(
            "cody",
            [
                {
                    "id": "message-1",
                    "messageId": "message-1",
                    "streamEventId": "stream-1",
                    "sourceSeq": "1",
                    "role": "agent",
                    "when": 1_700_000_111_000,
                    "text": "persisted answer",
                }
            ],
            cursor="1",
        )
        recorder.flush()
    finally:
        recorder.stop()

    child_pid, direct = _run(
        session_transcript_rows_isolated_with_pid(space, "cody")
    )
    assert child_pid != os.getpid()
    assert direct["events"][0]["messageId"] == "message-1"

    class _SpaceHost:
        storage = _Storage()

        def space(self, slug):
            assert slug == "sessions"
            return space

    backend = NexusBackend(_SpaceHost())
    result = _run(
        backend.session_transcript(
            NexusSessionTranscriptArgs(name="cody"), app_handle=object()
        )
    )
    assert result["total"] == 1
    assert result["events"][0]["text"] == "persisted answer"


def test_blocking_artifact_projection_cannot_delay_transcript_hydration(
    tmp_path, monkeypatch
):
    import time
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "cody" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN1fixture")
    artifact_executor = ThreadPoolExecutor(max_workers=1)
    transcript_executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_artifact_process_executor", artifact_executor)
    monkeypatch.setattr(reader, "_transcript_process_executor", transcript_executor)

    def slow_artifacts(*_args):
        time.sleep(0.25)
        return 101, {"session_id": "cody", "total": 0, "groups": []}

    def fast_transcript(*_args):
        return 202, {
            "session_id": "cody",
            "total": 1,
            "events": [{"messageId": "m1", "text": "ready"}],
        }

    monkeypatch.setattr(reader, "_read_artifacts_worker", slow_artifacts)
    monkeypatch.setattr(reader, "_read_transcript_worker", fast_transcript)

    async def scenario():
        artifacts = asyncio.create_task(
            reader.session_artifact_groups_streamed(space, "cody")
        )
        await asyncio.sleep(0.02)
        transcript = await asyncio.wait_for(
            reader.session_transcript_rows_streamed(space, "cody"), timeout=0.1
        )
        return transcript, await artifacts

    transcript, artifacts = _run(scenario())
    assert transcript["events"][0]["text"] == "ready"
    assert artifacts["groups"] == []
    artifact_executor.shutdown()
    transcript_executor.shutdown()


def test_oversized_pact_transcript_fails_before_spawning_native_reader(
    tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "Bravo" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    with pact.open("wb") as handle:
        handle.truncate(8 * 1024 * 1024 + 1)

    executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_transcript_process_executor", executor)
    calls = 0

    def transcript(*_args):
        nonlocal calls
        calls += 1
        return 202, {"session_id": "Bravo", "total": 0, "events": []}

    monkeypatch.setattr(reader, "_read_transcript_worker", transcript)

    with pytest.raises(RuntimeError, match="temporary PACT safety limit"):
        _run(reader.session_transcript_rows_streamed(space, "Bravo"))

    assert calls == 0
    executor.shutdown()


def test_oversized_pact_artifacts_fail_before_spawning_native_reader(
    tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "Bravo" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    with pact.open("wb") as handle:
        handle.truncate(8 * 1024 * 1024 + 1)

    executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_artifact_process_executor", executor)
    calls = 0

    def artifacts(*_args):
        nonlocal calls
        calls += 1
        return 202, {"session_id": "Bravo", "total": 0, "groups": []}

    monkeypatch.setattr(reader, "_read_artifacts_worker", artifacts)

    with pytest.raises(RuntimeError, match="temporary PACT safety limit"):
        _run(reader.session_artifact_groups_streamed(space, "Bravo"))

    assert calls == 0
    executor.shutdown()


def test_artifact_projection_cache_survives_remount_until_pact_invalidation(
    tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "cody" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN1fixture")
    executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_artifact_process_executor", executor)
    calls = 0

    def artifacts(*_args):
        nonlocal calls
        calls += 1
        return 100 + calls, {
            "session_id": "cody",
            "total": 1,
            "groups": [{"id": "latest", "artifacts": [{"id": str(calls)}]}],
        }

    monkeypatch.setattr(reader, "_read_artifacts_worker", artifacts)

    first = _run(reader.session_artifact_groups_streamed(space, "cody"))
    second = _run(reader.session_artifact_groups_streamed(space, "cody"))
    assert first == second
    assert calls == 1

    reader.invalidate_session_projection(space, "cody")
    third = _run(reader.session_artifact_groups_streamed(space, "cody"))
    assert third != second
    assert calls == 2
    executor.shutdown()


def test_session_artifact_reader_reaps_its_heavy_process_after_each_read(tmp_path):
    import os

    from lens_nexus_plugin.pact.artifact_reader import (
        session_artifact_groups_isolated_with_pid,
    )
    from lens_nexus_plugin.pact.pact_recorder import PactRecorder

    space = tmp_path / "spaces" / "sessions"
    space.mkdir(parents=True)
    recorder = PactRecorder(sessions_root=space)
    try:
        recorder.record(
            "cody",
            {
                "id": "tool:c1",
                "role": "tool",
                "when": 1_700_000_111_000,
                "text": "",
                "tool": {
                    "id": "c1",
                    "name": "write",
                    "status": "done",
                    "args": '{"filePath": "/work/proof.md"}',
                    "result": "ok",
                },
            },
            cursor="9",
        )
        recorder.flush()
    finally:
        recorder.stop()

    first_pid, first = _run(
        session_artifact_groups_isolated_with_pid(space, "cody")
    )
    second_pid, second = _run(
        session_artifact_groups_isolated_with_pid(space, "cody")
    )

    assert first_pid != os.getpid()
    assert second_pid != os.getpid()
    assert second_pid != first_pid
    assert first == second
    assert first["groups"][0]["artifacts"][0]["path"] == "/work/proof.md"


def test_session_artifact_reader_fails_loud_without_mutating_unreadable_pact(tmp_path):
    from lens_nexus_plugin.pact.artifact_reader import (
        session_artifact_groups_isolated_with_pid,
    )

    space = tmp_path / "spaces" / "sessions"
    pact = space / "cody" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN2unsupported")

    with pytest.raises(RuntimeError, match="artifact projection failed"):
        _run(session_artifact_groups_isolated_with_pid(space, "cody"))
    assert pact.read_bytes() == b"PACTBIN2unsupported"


# ---------------------------------------------------------------------------
# CSRF slice (v01-one-spine): login persists the nexus_human + nexus_csrf
# pair; cookie-authenticated HTTP mutations send the matching x-nexus-csrf
# header, and the writable agent-session WS carries the proof as the
# "nexus-csrf.<token>" subprotocol (browsers can't set custom WS headers).
# A stored human cookie without its CSRF twin fails loud (typed) — unless a
# bearer is present, in which case the stale cookie is stripped and the
# request rides the local-operator lane instead of the browser-cookie lane.
# ---------------------------------------------------------------------------


class _PairStorage:
    def __init__(self, **values):
        self.values = dict(values)

    def get(self, key, default=None):
        return self.values.get(key, default)

    def set(self, key, value):
        self.values[key] = value


def _csrf_backend(monkeypatch, storage):
    class _CsrfHost:
        pass

    host = _CsrfHost()
    host.storage = storage
    backend = NexusBackend(host)

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    return backend


def test_login_persists_csrf_cookie_alongside_human_cookie(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)

    def handler(request):
        return httpx.Response(
            200,
            headers=[
                ("set-cookie", "nexus_human=h1; Path=/"),
                ("set-cookie", "nexus_csrf=c1; Path=/"),
            ],
            json={"ok": True},
        )

    _mock_async_client(monkeypatch, handler)

    _run(backend.login(NexusLoginArgs(name="owner", password="pw"), object()))

    assert storage.get("humanCookie") == "h1"
    assert storage.get("csrfToken") == "c1"


def test_login_replaces_csrf_pair_atomically_no_stale_twin_window(monkeypatch):
    """Bravo blocker 1: every successful login must replace the cookie pair
    atomically — at NO observable point may the NEW nexus_human cookie sit
    in storage alongside the STALE csrf twin. Fail-closed (csrf None) is the
    only legal intermediate state."""
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    class _SnapshotStorage(_PairStorage):
        def __init__(self, **values):
            super().__init__(**values)
            self.snapshots = []

        def set(self, key, value):
            super().set(key, value)
            self.snapshots.append(
                (self.values.get("humanCookie"), self.values.get("csrfToken"))
            )

    storage = _SnapshotStorage(humanCookie="h_old", csrfToken="c_stale")
    backend = _csrf_backend(monkeypatch, storage)

    def handler(request):
        return httpx.Response(
            200,
            headers=[
                ("set-cookie", "nexus_human=h_new; Path=/"),
                ("set-cookie", "nexus_csrf=c_new; Path=/"),
            ],
            json={"ok": True},
        )

    _mock_async_client(monkeypatch, handler)
    _run(backend.login(NexusLoginArgs(name="owner", password="pw"), object()))

    assert storage.get("humanCookie") == "h_new"
    assert storage.get("csrfToken") == "c_new"
    for human, csrf in storage.snapshots:
        if human == "h_new":
            assert csrf in (None, "c_new"), (
                f"torn state: new human cookie paired with stale csrf {csrf!r}"
            )


def test_login_with_no_minted_twin_never_pairs_new_cookie_with_stale_twin(monkeypatch):
    """Same atomicity when the gateway mints no twin: the stale csrf must be
    gone before or with the new cookie install — never after."""
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    class _SnapshotStorage(_PairStorage):
        def __init__(self, **values):
            super().__init__(**values)
            self.snapshots = []

        def set(self, key, value):
            super().set(key, value)
            self.snapshots.append(
                (self.values.get("humanCookie"), self.values.get("csrfToken"))
            )

    storage = _SnapshotStorage(humanCookie="h_old", csrfToken="c_stale")
    backend = _csrf_backend(monkeypatch, storage)

    def handler(request):
        return httpx.Response(
            200,
            headers=[("set-cookie", "nexus_human=h_new; Path=/")],
            json={"ok": True},
        )

    _mock_async_client(monkeypatch, handler)
    _run(backend.login(NexusLoginArgs(name="owner", password="pw"), object()))

    assert storage.get("humanCookie") == "h_new"
    assert storage.get("csrfToken") is None
    for human, csrf in storage.snapshots:
        if human == "h_new":
            assert csrf is None, (
                f"torn state: new human cookie paired with stale csrf {csrf!r}"
            )


def test_client_sends_matching_csrf_pair_when_signed_in(monkeypatch):
    storage = _PairStorage(
        humanCookie="h_cookie",
        csrfToken="c_token",
        authGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)

    async def scenario():
        client, _url = await backend._client()
        async with client:
            return dict(client.headers)

    headers = _run(scenario())

    assert headers["cookie"] == "nexus_human=h_cookie; nexus_csrf=c_token"
    assert headers["x-nexus-csrf"] == "c_token"


def test_cookie_authed_mutation_without_csrf_is_typed_failure(monkeypatch):
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(
        humanCookie="h_cookie", authGatewayUrl="http://localhost:19999"
    )
    backend = _csrf_backend(monkeypatch, storage)

    def handler(request):  # must never be reached
        raise AssertionError("mutation must fail before hitting the gateway")

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError) as err:
        _run(backend._post_json("/api/v1/register", {"name": "owner"}))

    assert getattr(err.value, "kind", None) == "user"
    assert "csrf" in str(err.value).lower()


def test_session_reader_sends_matching_csrf_pair(monkeypatch):
    storage = _PairStorage(
        humanCookie="h_cookie",
        csrfToken="c_token",
        authGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)

    captured = {}

    class _HeaderObservers:
        def ensure(
            self, url, headers, name, expected_session_id=None, protocols=()
        ):
            captured["headers"] = dict(headers)
            captured["protocols"] = protocols
            return object()

    backend._observers = _HeaderObservers()

    _run(backend._session_reader("aesop"))

    headers = captured["headers"]
    assert headers["Cookie"] == "nexus_human=h_cookie; nexus_csrf=c_token"
    # WS proof rides the subprotocol, not a custom header (browsers can't
    # set WS headers — the gateway contract keys on Sec-WebSocket-Protocol).
    assert "x-nexus-csrf" not in headers
    assert captured["protocols"] == ("nexus-csrf.c_token",)


def test_session_reader_without_csrf_is_typed_failure(monkeypatch):
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(
        humanCookie="h_cookie", authGatewayUrl="http://localhost:19999"
    )
    backend = _csrf_backend(monkeypatch, storage)

    with pytest.raises(PluginCommandError) as err:
        _run(backend._session_reader("aesop"))

    assert getattr(err.value, "kind", None) == "user"
    assert "csrf" in str(err.value).lower()


def test_bearer_with_stale_cookie_rides_local_operator_lane(monkeypatch):
    # A stale nexus_human without its CSRF twin + a bearer: the cookie is
    # STRIPPED (it must never select the browser-cookie lane server-side)
    # and the mutation proceeds bearer-authed instead of tripping the CSRF
    # guard (Prism, thread:lens-live-blockers).
    storage = _PairStorage(
        humanCookie="h_stale",
        bearer="tok_local",
        bearerGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)

    seen = {}

    def handler(request):
        seen["cookie"] = request.headers.get("cookie")
        seen["auth"] = request.headers.get("authorization")
        seen["csrf"] = request.headers.get("x-nexus-csrf")
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)

    _run(backend._post_json("/api/v1/register", {"name": "owner"}))

    assert seen["auth"] == "Bearer tok_local"
    assert seen["cookie"] is None
    assert seen["csrf"] is None


def test_session_reader_bearer_ignores_stale_cookie(monkeypatch):
    storage = _PairStorage(
        humanCookie="h_stale",
        bearer="tok_local",
        bearerGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)

    captured = {}

    class _HeaderObservers:
        def ensure(
            self, url, headers, name, expected_session_id=None, protocols=()
        ):
            captured["headers"] = dict(headers)
            captured["protocols"] = protocols
            return object()

    backend._observers = _HeaderObservers()

    _run(backend._session_reader("aesop"))

    headers = captured["headers"]
    assert headers["Authorization"] == "Bearer tok_local"
    assert "Cookie" not in headers
    assert captured["protocols"] == ()


def test_login_without_csrf_cookie_clears_stale_token(monkeypatch):
    # A successful login is a full credential rotation: if the response mints
    # no nexus_csrf twin, a token from the PREVIOUS session must not survive
    # next to the new cookie. The pair is replaced atomically; mutations then
    # fail with the typed missing-token error instead of sending a stale twin.
    from lens_nexus_plugin.bridge_models import NexusLoginArgs
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(humanCookie="h_old", csrfToken="c_stale")
    backend = _csrf_backend(monkeypatch, storage)

    def handler(request):
        return httpx.Response(
            200,
            headers=[("set-cookie", "nexus_human=h2; Path=/")],
            json={"ok": True},
        )

    _mock_async_client(monkeypatch, handler)

    _run(backend.login(NexusLoginArgs(name="owner", password="pw"), object()))

    assert storage.get("humanCookie") == "h2"
    assert not storage.get("csrfToken"), "stale csrfToken must not outlive login"

    with pytest.raises(PluginCommandError, match="csrf"):
        backend._require_csrf_for_cookie_writes("http://localhost:19999")


# ---------------------------------------------------------------------------
# NexusRuntime wire schema: reported model must survive Python round-trips.
# Bravo's e94fcfce blocker: runtime.model was silently dropped by the wire.
# ---------------------------------------------------------------------------


def test_runtime_model_survives_wire_round_trip():
    from lens_nexus_plugin.bridge_models import NexusRuntime

    # Real live row shape (re-pinned 2026-07-05): runtimeId/agentId/active,
    # no name, plus a reported model.
    row = NexusRuntime.model_validate(
        {
            "runtimeId": "r_active",
            "agentId": "a_1",
            "active": True,
            "transport": "ws",
            "presence": "online",
            "harness": "claude",
            "model": "claude-opus-4.8",
        }
    )
    assert row.model == "claude-opus-4.8"
    # Round-trip by alias keeps the field on the wire for the TS side.
    dumped = row.model_dump(by_alias=True, exclude_none=True)
    assert dumped["model"] == "claude-opus-4.8"
    assert dumped["runtimeId"] == "r_active"


def test_runtime_without_model_stays_unreported():
    from lens_nexus_plugin.bridge_models import NexusRuntime

    row = NexusRuntime.model_validate(
        {"presence": "online", "harness": "claude"}
    )
    # Absent model is honest None — nothing downstream may fabricate one,
    # and the dump must not invent the key.
    assert row.model is None
    assert "model" not in row.model_dump(by_alias=True, exclude_none=True)


# ---------------------------------------------------------------------------
# Manual gateway affordance (operator request): probe BEFORE persist; null
# clears to auto-detect; malformed schemes refused; failed probe saves nothing.
# ---------------------------------------------------------------------------


def _gateway_backend(monkeypatch, storage, probe_ok):
    backend = _csrf_backend(monkeypatch, storage)
    import lens_nexus_plugin.backend as backend_mod

    async def fake_probe(url):
        return probe_ok

    monkeypatch.setattr(backend_mod, "_probe_gateway_health", fake_probe)
    return backend


def test_set_gateway_url_probes_before_persisting(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs

    storage = _PairStorage()
    backend = _gateway_backend(monkeypatch, storage, probe_ok=True)
    result = _run(
        backend.set_gateway_url(
            NexusSetGatewayUrlArgs(url="http://10.0.0.1:4100"), object()
        )
    )
    assert result == {"ok": True, "url": "http://10.0.0.1:4100", "source": "storage"}
    assert storage.get("gatewayUrl") == "http://10.0.0.1:4100"


def test_set_gateway_url_failed_probe_saves_nothing(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs
    from lens.plugin import PluginCommandError

    storage = _PairStorage(gatewayUrl="http://old:4100")
    backend = _gateway_backend(monkeypatch, storage, probe_ok=False)
    with pytest.raises(PluginCommandError, match="not saved"):
        _run(
            backend.set_gateway_url(
                NexusSetGatewayUrlArgs(url="http://dead:1"), object()
            )
        )
    assert storage.get("gatewayUrl") == "http://old:4100"


def test_set_gateway_url_null_clears_to_auto(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs

    storage = _PairStorage(gatewayUrl="http://manual:4100")
    backend = _gateway_backend(monkeypatch, storage, probe_ok=True)
    result = _run(backend.set_gateway_url(NexusSetGatewayUrlArgs(url=None), object()))
    assert result == {"ok": True, "url": None, "source": "auto"}
    assert storage.get("gatewayUrl") is None


def test_set_gateway_url_refuses_bad_scheme(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs
    from lens.plugin import PluginCommandError

    storage = _PairStorage()
    backend = _gateway_backend(monkeypatch, storage, probe_ok=True)
    with pytest.raises(PluginCommandError, match="http"):
        _run(
            backend.set_gateway_url(
                NexusSetGatewayUrlArgs(url="ftp://nope"), object()
            )
        )
    assert storage.get("gatewayUrl") is None


def test_manual_stored_url_outranks_healthy_discovery():
    from lens_nexus_plugin.backend import resolve_gateway_url

    async def probe(url):
        return True

    url, source = _run(
        resolve_gateway_url(
            env_url=None,
            stored_url="http://127.0.0.1:4551",
            discovery={"url": "http://127.0.0.1:4100", "pid": 1},
            legacy_url=None,
            probe=probe,
            pid_alive=lambda pid: True,
        )
    )
    assert (url, source) == ("http://127.0.0.1:4551", "storage")


def test_unhealthy_manual_url_falls_back_to_discovery():
    from lens_nexus_plugin.backend import resolve_gateway_url

    async def probe(url):
        return url != "http://dead:1"

    url, source = _run(
        resolve_gateway_url(
            env_url=None,
            stored_url="http://dead:1",
            discovery={"url": "http://127.0.0.1:4100", "pid": 1},
            legacy_url=None,
            probe=probe,
            pid_alive=lambda pid: True,
        )
    )
    assert (url, source) == ("http://127.0.0.1:4100", "discovery")


def test_gateway_discovery_path_follows_nexus_home(monkeypatch, tmp_path):
    from lens_nexus_plugin.backend import _gateway_discovery_path

    nexus_home = tmp_path / "v016-nexus-home"
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))

    assert _gateway_discovery_path() == nexus_home / "gateway.json"


# -- write-auth readiness (Prism, dm m_e31be9af / m_6284e5cc) -----------------
# Connected != send-ready. The composer's writable WS needs (cookie+csrf) or
# a bearer; status must surface that pair-presence so the UI can offer
# sign-in instead of letting a visible send die at the socket.


def _capabilities_handler(request):
    # Models the real gateway: public health 200 (defines connected, LP1)
    # plus an authed-OK capabilities.
    if request.url.path == "/api/v1/health":
        return httpx.Response(200, json={"ok": True})
    if request.url.path == "/api/v1/capabilities":
        return httpx.Response(200, json={"version": 3})
    return httpx.Response(404, json={})


def test_status_write_authenticated_with_cookie_csrf_pair(monkeypatch):
    storage = _PairStorage(
        humanCookie="h_cookie",
        csrfToken="c_token",
        authGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.connected is True
    assert result.write_authenticated is True


def test_status_write_authenticated_with_bearer_only(monkeypatch):
    storage = _PairStorage(
        bearer="tok_local", bearerGatewayUrl="http://localhost:19999"
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is True


def test_status_stale_cookie_without_csrf_is_not_write_authenticated(
    monkeypatch,
):
    # A nexus_human without its CSRF twin cannot author cookie-authed writes
    # — status must NOT report send-ready off the half-pair.
    storage = _PairStorage(
        humanCookie="h_stale", authGatewayUrl="http://localhost:19999"
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.connected is True
    assert result.write_authenticated is False


def test_status_unauthenticated_is_not_write_authenticated(monkeypatch):
    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.connected is True
    assert result.write_authenticated is False


def test_status_health200_capabilities401_is_connected_not_authed(monkeypatch):
    # LP1 causal regression (Prism m_2442cf8e): public /api/v1/health defines
    # connected; a 401 on protected /api/v1/capabilities is an AUTH signal,
    # not a reachability signal. Treating it as disconnected suppressed the
    # visible Sign in affordance. Required: connected=true,
    # writeAuthenticated=false, Gateway URL retained.
    def handler(request):
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if request.url.path == "/api/v1/capabilities":
            return httpx.Response(401, json={"error": "unauthorized"})
        return httpx.Response(404, json={})

    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, handler)

    result = _run(backend.status(None, None))

    assert result.connected is True
    assert result.write_authenticated is False
    assert result.gateway_url is not None
    assert result.error is None


def test_status_health_unreachable_is_disconnected(monkeypatch):
    # The inverse guard: connected must still mean the gateway ANSWERS —
    # health failing at the network level stays disconnected.
    def handler(request):
        raise httpx.ConnectError("refused")

    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, handler)

    result = _run(backend.status(None, None))

    assert result.connected is False
    assert result.error is not None


def test_session_reader_bearer_only_writes_without_cookie(monkeypatch):
    # The documented cookie-free local-operator lane: a bearer with NO stored
    # human cookie must still get a writable reader (Authorization only, no
    # Cookie header, no csrf subprotocol) instead of the sign-in refusal.
    storage = _PairStorage(
        bearer="tok_local", bearerGatewayUrl="http://localhost:19999"
    )
    backend = _csrf_backend(monkeypatch, storage)

    captured = {}

    class _HeaderObservers:
        def ensure(
            self, url, headers, name, expected_session_id=None, protocols=()
        ):
            captured["headers"] = dict(headers)
            captured["protocols"] = protocols
            return object()

    backend._observers = _HeaderObservers()

    _run(backend._session_reader("aesop"))

    headers = captured["headers"]
    assert headers["Authorization"] == "Bearer tok_local"
    assert "Cookie" not in headers
    assert captured["protocols"] == ()


def test_session_reader_no_auth_at_all_is_typed_sign_in_failure(monkeypatch):
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)

    with pytest.raises(PluginCommandError) as err:
        _run(backend._session_reader("aesop"))

    assert getattr(err.value, "kind", None) == "user"
    assert "sign in" in str(err.value).lower()


# -- gateway-scoped credentials (Prism, dm m_27b928a2 / m_3d674045) -----------
# The nexus_human/nexus_csrf pair is minted by ONE gateway's login. After an
# A->B switch the A pair must not report ready for B, and no request/WS may
# present the A pair to B — enforced in the plugin, not just the UI.


def test_login_records_the_minting_gateway_url(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)

    def handler(request):
        return httpx.Response(
            200,
            json={"ok": True, "name": "owner"},
            headers=[
                ("set-cookie", "nexus_human=h_new; Path=/"),
                ("set-cookie", "nexus_csrf=c_new; Path=/"),
            ],
        )

    _mock_async_client(monkeypatch, handler)

    _run(backend.login(NexusLoginArgs(name="owner", password="pw"), None))

    assert storage.values["authGatewayUrl"] == "http://localhost:19999"


def test_pair_minted_for_other_gateway_is_not_write_authenticated(monkeypatch):
    storage = _PairStorage(
        humanCookie="h_a",
        csrfToken="c_a",
        authGatewayUrl="http://a:1",
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.connected is True
    # resolved gateway is http://localhost:19999, pair was minted by http://a:1
    assert result.write_authenticated is False


def test_pair_minted_for_current_gateway_is_write_authenticated(monkeypatch):
    storage = _PairStorage(
        humanCookie="h_cur",
        csrfToken="c_cur",
        authGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is True


def test_session_reader_refuses_foreign_gateway_pair(monkeypatch):
    # Server-side plugin enforcement: even if a stale composer races the
    # switch, the A pair must never ride a WS handshake to B — zero ensure.
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(
        humanCookie="h_a",
        csrfToken="c_a",
        authGatewayUrl="http://a:1",
    )
    backend = _csrf_backend(monkeypatch, storage)

    ensured = []

    class _Observers:
        def ensure(self, *args, **kwargs):
            ensured.append(args)
            return object()

    backend._observers = _Observers()

    with pytest.raises(PluginCommandError) as err:
        _run(backend._session_reader("aesop"))

    assert ensured == []
    assert getattr(err.value, "kind", None) == "user"
    assert "sign in" in str(err.value).lower()


def test_mutation_refuses_foreign_gateway_pair_zero_requests(monkeypatch):
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(
        humanCookie="h_a",
        csrfToken="c_a",
        authGatewayUrl="http://a:1",
    )
    backend = _csrf_backend(monkeypatch, storage)

    hits = []

    def handler(request):
        hits.append(request.url.path)
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError):
        _run(backend._post_json("/api/v1/register", {"name": "owner"}))

    assert hits == []


def test_legacy_pair_without_recorded_gateway_is_not_write_authenticated(
    monkeypatch,
):
    # A pre-scoping pair cannot PROVE which gateway minted it — accepting it
    # recreates the foreign-pair bug on discovery/env changes. Fail closed:
    # one re-login stamps the gateway and re-arms it (Prism, dm m_92fba26d).
    storage = _PairStorage(humanCookie="h_old", csrfToken="c_old")
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is False


def test_manual_to_auto_switch_drops_readiness(monkeypatch):
    # set_gateway_url(null) can flip the EFFECTIVE url from manual B back to
    # discovery A with no credential write — the B-minted pair must stop
    # reporting ready the moment the effective url changes.
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs

    storage = _PairStorage(
        gatewayUrl="http://b:1",
        humanCookie="h_b",
        csrfToken="c_b",
        authGatewayUrl="http://b:1",
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    _run(backend.set_gateway_url(NexusSetGatewayUrlArgs(url=None), None))
    # discovery now resolves A (the _csrf_backend stub: http://localhost:19999)
    result = _run(backend.status(None, None))

    assert result.write_authenticated is False


def test_unhealthy_stored_fallthrough_to_discovery_drops_readiness(
    monkeypatch,
):
    # An unhealthy stored B silently falls through to discovery A inside
    # resolution — the effective url changes with ZERO storage writes, so
    # readiness must key off the RESOLVED url, never off gatewayUrl.
    storage = _PairStorage(
        gatewayUrl="http://b:1",  # still stored; resolution fell through
        humanCookie="h_b",
        csrfToken="c_b",
        authGatewayUrl="http://b:1",
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.gateway_url == "http://localhost:19999"
    assert result.write_authenticated is False


# -- gateway-scoped bearer (Prism, dm m_d893c97e / m_53ad2fed) ----------------
# Bearer presence alone is not proof after a URL change. Provenance rules:
# env bearer only for the env-configured gateway; stored bearer only for its
# stored bearerGatewayUrl; legacy bearer only for the legacy gatewayUrl.
# Unbound bearers fail closed — zero HTTP, zero WS ensure.


def test_stored_bearer_wrong_gateway_is_not_write_authenticated(monkeypatch):
    storage = _PairStorage(bearer="tok_b", bearerGatewayUrl="http://b:1")
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is False


def test_stored_bearer_matching_gateway_is_write_authenticated(monkeypatch):
    storage = _PairStorage(
        bearer="tok_cur", bearerGatewayUrl="http://localhost:19999"
    )
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is True


def test_session_reader_wrong_gateway_bearer_zero_ensure(monkeypatch):
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(bearer="tok_b", bearerGatewayUrl="http://b:1")
    backend = _csrf_backend(monkeypatch, storage)

    ensured = []

    class _Observers:
        def ensure(self, *args, **kwargs):
            ensured.append(args)
            return object()

    backend._observers = _Observers()

    with pytest.raises(PluginCommandError):
        _run(backend._session_reader("aesop"))

    assert ensured == []


def test_unbound_stored_bearer_fails_closed(monkeypatch):
    # A stored bearer with NO recorded gateway cannot prove where it belongs.
    storage = _PairStorage(bearer="tok_unbound")
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is False


def test_env_bearer_scoped_to_env_gateway(monkeypatch):
    monkeypatch.setenv("LENS_NEXUS_BEARER", "tok_env")
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "http://localhost:19999")
    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))

    assert result.write_authenticated is True

    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "http://other:1")
    result = _run(backend.status(None, None))
    assert result.write_authenticated is False


def test_legacy_bearer_scoped_to_legacy_gateway(monkeypatch, tmp_path):
    legacy_dir = tmp_path / "egregore-lens"
    legacy_dir.mkdir()
    monkeypatch.setenv("LENS_CONFIG_DIR", str(legacy_dir))
    (legacy_dir / "nexus.json").write_text(
        '{"bearer": "tok_legacy", "gatewayUrl": "http://localhost:19999"}'
    )
    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)
    _mock_async_client(monkeypatch, _capabilities_handler)

    result = _run(backend.status(None, None))
    assert result.write_authenticated is True

    (legacy_dir / "nexus.json").write_text(
        '{"bearer": "tok_legacy", "gatewayUrl": "http://other:1"}'
    )
    result = _run(backend.status(None, None))
    assert result.write_authenticated is False


def test_mutation_refuses_foreign_gateway_bearer_zero_requests(monkeypatch):
    # Wrong/unbound bearer with no cookie must NOT fall through to an
    # unauthenticated mutation — writes reject any unscoped credential
    # BEFORE transport (Prism, dm m_2df3aeb6).
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(bearer="tok_b", bearerGatewayUrl="http://b:1")
    backend = _csrf_backend(monkeypatch, storage)

    hits = []

    def handler(request):
        hits.append(request.url.path)
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError):
        _run(backend._post_json("/api/v1/register", {"name": "owner"}))

    assert hits == []


def test_mutation_refuses_no_auth_at_all_zero_requests(monkeypatch):
    # Reads may stay unauthenticated; WRITES may not.
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage()
    backend = _csrf_backend(monkeypatch, storage)

    hits = []

    def handler(request):
        hits.append(request.url.path)
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError) as err:
        _run(backend._post_json("/api/v1/threads", {"name": "t"}))

    assert hits == []
    assert getattr(err.value, "kind", None) == "user"
