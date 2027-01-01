import asyncio
import json
import threading
import time
import tempfile
from pathlib import Path
from types import SimpleNamespace
from collections import deque

import httpx
import pytest

from lens_nexus.models import PromptOutcome, QueueReceipt, SessionModelCatalog
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import bridge_models as bridge_models_module
from lens_nexus_plugin.projections import observe as observe_module
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.bridge_models import (
    NexusCommandArgs,
    NexusCompactArgs,
    NexusCompactStatusArgs,
    NexusSendNowArgs,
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

    def __init__(self):
        self._temporary_storage = tempfile.TemporaryDirectory(prefix="nexus-backend-test-")
        self.storage_dir = Path(self._temporary_storage.name)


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
        "sessionId": "s_organizer",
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


def _harness_read(monkeypatch, status, payload):
    backend = _backend(monkeypatch)
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status, json=payload)

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(
        transport=httpx.MockTransport(respond), **kwargs
    ))
    try:
        return _run(backend.harness_availability(NexusEmptyArgs(), None))
    finally:
        assert len(calls) == 1
        request = calls[0]
        assert request.method == "GET"
        assert str(request.url) == "http://localhost:19999/api/v1/harnesses/availability"
        assert request.headers["authorization"] == "Bearer tok_routes"


def _availability_row(**changes):
    return {
        "kind": "codex", "installed": True, "version": "1.2.3",
        "launchable": {"headed": True, "headless": False}, "signedInState": "unknown",
        **changes,
    }


def test_harness_availability_reads_only_public_fields(monkeypatch):
    rows = [
        _availability_row(signedInState="signed_in"),
        _availability_row(kind="claude", signedInState="signed_out"),
        _availability_row(kind="agy", installed=False, version=None, launchable={"headed": False, "headless": False}),
        _availability_row(kind="opencode"),
        _availability_row(kind="hermes"),
    ]
    result = _harness_read(monkeypatch, 200, {
        "checkedAtMs": 123456, "harnesses": [dict(row, signedIn=False) for row in rows],
    })
    assert result.model_dump() == {"checkedAtMs": 123456, "harnesses": rows}


def test_harness_install_ignores_future_programs_without_hiding_known_ones(monkeypatch):
    future = {"kind": "future"}
    result = _harness_read(monkeypatch, 200, {
        "checkedAtMs": 123456, "harnesses": [future, _availability_row()],
    })
    assert [row.kind for row in result.harnesses] == ["codex"]
    jobs = backend_module.NexusHarnessInstallationsResult.model_validate({
        "harnesses": [future, {"kind": "claude", "supported": True}], "jobs": [future],
    })
    assert [row.kind for row in jobs.harnesses] == ["claude"]
    assert jobs.jobs == []


def test_harness_availability_missing_route_on_older_gateway(monkeypatch):
    assert _harness_read(monkeypatch, 404, {"error": "not found"}) is None


def test_harness_availability_does_not_hide_an_auth_route_404(monkeypatch):
    backend = _backend(monkeypatch)

    async def unavailable_auth(*args):
        raise backend_module._gateway_http_error("/api/v1/whoami", httpx.Response(404, text="Not found"))

    monkeypatch.setattr(backend, "_ensure_local_operator_auth", unavailable_auth)
    with pytest.raises(backend_module.PluginCommandError, match="whoami"):
        _run(backend.harness_availability(NexusEmptyArgs(), None))


@pytest.mark.parametrize("status", [401, 403, 500])
def test_harness_availability_propagates_failures(monkeypatch, status):
    with pytest.raises(backend_module.PluginCommandError):
        _harness_read(monkeypatch, status, {"error": "unavailable"})


@pytest.mark.parametrize("payload", [
    {},
    {"checkedAtMs": 1, "harnesses": [_availability_row(installed="true")]},
    {"checkedAtMs": 1, "harnesses": [_availability_row(signedInState=False)]},
    {"checkedAtMs": 1, "harnesses": [_availability_row(launchable={"headed": True})]},
    {"checkedAtMs": 1, "harnesses": [dict(
        {k: v for k, v in _availability_row().items() if k != "signedInState"}, signedIn=True,
    )]},
])
def test_harness_availability_rejects_malformed_success(monkeypatch, payload):
    with pytest.raises(backend_module.PluginCommandError):
        _harness_read(monkeypatch, 200, payload)


def _models_read(monkeypatch, status, payload, **args):
    backend = _backend(monkeypatch)
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status, json=payload)

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(
        transport=httpx.MockTransport(respond), **kwargs
    ))
    result = _run(backend.harness_models(backend_module.NexusHarnessModelsArgs(kind="opencode", **args), None))
    return result, [str(call.url) for call in calls]


def test_harness_models_reads_the_list_before_any_agent_runs(monkeypatch):
    model = {"id": "opencode/big-pickle", "name": "Big Pickle", "provider": "opencode", "free": True,
             "requiresSignIn": False, "efforts": [], "defaultEffort": None}
    result, urls = _models_read(monkeypatch, 200, {
        "kind": "opencode", "version": "2.6.7", "status": "ok", "refreshing": False, "checkedAtMs": 1, "cachedAtMs": 1,
        "defaultModel": None, "suggestedModel": model["id"], "models": [dict(model, contextWindow=1)],
    })
    assert urls == ["http://localhost:19999/api/v1/harnesses/opencode/models"]
    assert result.model_dump() == {
        "kind": "opencode", "status": "ok", "refreshing": False,
        "defaultModel": None, "defaultEffort": None, "suggestedModel": model["id"], "models": [model],
    }


def test_harness_models_passes_on_what_to_start_with_after_connecting(monkeypatch):
    result, _ = _models_read(monkeypatch, 200, {
        "kind": "opencode", "status": "ok", "suggestedByProvider": {"openai": "openai/one"}, "models": [],
    })
    assert result.model_dump()["suggestedByProvider"] == {"openai": "openai/one"}


def test_harness_models_asks_for_a_fresh_list_and_tolerates_an_older_gateway(monkeypatch):
    result, urls = _models_read(monkeypatch, 404, {"error": "not found"}, refresh=True)
    assert result is None
    assert urls == ["http://localhost:19999/api/v1/harnesses/opencode/models?refresh=1"]


@pytest.mark.parametrize("payload", [{}, {"kind": "opencode", "status": "new"}, {"kind": "opencode", "status": "ok", "models": [{"id": ""}]}])
def test_harness_models_rejects_a_malformed_list(monkeypatch, payload):
    with pytest.raises(backend_module.PluginCommandError):
        _models_read(monkeypatch, 200, payload)


def _installation_backend(monkeypatch, *, status=200, change=None, **job_changes):
    backend = _backend(monkeypatch)
    calls = []
    scope = dict(expectedGatewayUrl="http://localhost:19999",
                 expectedSourceGeneration=backend._session_source_generation)
    job = {
        "jobId": "j1", "kind": "codex", "revision": 4, "state": "signing_in",
        "doneBytes": 12, "totalBytes": None,
        "signIn": {"url": "https://example.org/login", "code": "private-code"}, **job_changes,
    }

    def respond(request):
        calls.append(request)
        if change:
            change(backend)
        data = job if request.method == "POST" else {
            "harnesses": [{"kind": "codex", "supported": True}], "jobs": [job],
        }
        return httpx.Response(status, json=data)

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(
        transport=httpx.MockTransport(respond), **kwargs
    ))
    monkeypatch.setattr(backend, "_is_local_operator_control_authorized", lambda *a, **kw: True)
    return backend, calls, scope


@pytest.mark.parametrize("action,body", [
    ("start", {}), ("cancel", {"jobId": "j1"}), ("retry", {"jobId": "j1"}),
    ("code", {"jobId": "j1", "code": "input-code"}),
])
def test_harness_install_action(monkeypatch, action, body):
    backend, calls, scope = _installation_backend(monkeypatch)
    args = bridge_models_module.NexusHarnessInstallActionArgs(**scope, kind="codex", action=action, **body)
    job = _run(backend.harness_install_action(args, None))
    assert job.model_dump()["signIn"]["code"] == "private-code"
    assert "private-code" not in repr(job) and "input-code" not in repr(args)
    request, = calls
    assert request.method == "POST"
    assert request.url.path == f"/api/v1/harnesses/installations/codex/{action}"
    assert json.loads(request.content) == body


@pytest.mark.parametrize("status", [200, 404, 401, 403, 500])
def test_harness_installations_read(monkeypatch, status):
    backend, calls, scope = _installation_backend(monkeypatch, status=status)
    args = bridge_models_module.NexusHarnessInstallationsArgs(**scope)
    if status == 200:
        result = _run(backend.harness_installations(args, None))
        assert result.harnesses[0].supported
        assert result.jobs[0].model_dump()["jobId"] == "j1"
        assert result.jobs[0].model_dump()["totalBytes"] is None
    elif status == 404:
        assert _run(backend.harness_installations(args, None)) is None
    else:
        with pytest.raises(backend_module.PluginCommandError) as error:
            _run(backend.harness_installations(args, None))
        assert "private-code" not in str(error.value)
    request, = calls
    assert request.method == "GET"
    assert request.url.path == "/api/v1/harnesses/installations"


def test_harness_installations_rejects_unrelated_404(monkeypatch):
    backend, calls, scope = _installation_backend(monkeypatch)

    async def missing_auth(*args, **kwargs):
        raise backend_module._gateway_http_error("/api/v1/whoami", httpx.Response(404, text="missing"))

    monkeypatch.setattr(backend, "_get", missing_auth)
    with pytest.raises(backend_module.PluginCommandError):
        _run(backend.harness_installations(bridge_models_module.NexusHarnessInstallationsArgs(**scope), None))
    assert not calls


@pytest.mark.parametrize("body", [
    {"action": "retry"}, {"action": "start", "jobId": "j1"},
    {"action": "code", "jobId": "j1"}, {"action": "cancel", "jobId": "j1", "code": "private-code"},
])
def test_harness_install_rejects_invalid_action_body(monkeypatch, body):
    _, calls, scope = _installation_backend(monkeypatch)
    with pytest.raises(ValueError) as error:
        bridge_models_module.NexusHarnessInstallActionArgs(**scope, kind="codex", **body)
    assert "private-code" not in str(error.value)
    assert not calls


@pytest.mark.parametrize("changes", [
    {"status": 500}, {"kind": "claude"}, {"jobId": "changed"}, {"revision": "1"},
    {"change": lambda backend: setattr(backend, "_session_source_generation", "new")},
    {"change": lambda backend: setattr(backend, "_login_in_progress", 1)},
    {"change": lambda backend: setattr(backend, "_is_local_operator_control_authorized", lambda *a, **kw: False)},
])
def test_harness_install_drops_stale_or_invalid_result_without_replay(monkeypatch, changes):
    backend, calls, scope = _installation_backend(monkeypatch, **changes)
    args = bridge_models_module.NexusHarnessInstallActionArgs(
        **scope, kind="codex", action="code", jobId="j1", code="input-code",
    )
    with pytest.raises(backend_module.PluginCommandError) as error:
        _run(backend.harness_install_action(args, None))
    assert "private-code" not in str(error.value) and "input-code" not in str(error.value)
    assert len(calls) == 1


@pytest.mark.parametrize("condition", ["login", "stale", "unauthorized"])
def test_harness_install_refuses_before_dispatch(monkeypatch, condition):
    backend, calls, scope = _installation_backend(monkeypatch)
    if condition == "login":
        backend._login_in_progress = 1
    elif condition == "stale":
        scope["expectedSourceGeneration"] = "old"
    else:
        monkeypatch.setattr(backend, "_is_local_operator_control_authorized", lambda *a, **kw: False)
    args = bridge_models_module.NexusHarnessInstallActionArgs(**scope, kind="codex", action="start")
    with pytest.raises(backend_module.PluginCommandError):
        _run(backend.harness_install_action(args, None))
    assert not calls


@pytest.mark.parametrize("terminal_branch", ["terminal_uncertain", "completed_before_ack", "failed_before_ack"])
@pytest.mark.parametrize("ordering", ["lost_ack", "terminal_before_ack", "ack_before_terminal"])
def test_real_backend_bound_stream_lost_ack_retains_original_disposition(monkeypatch, terminal_branch, ordering):
    import aiohttp
    from lens_nexus.resources.sessions import BoundSession, SessionsResource
    from lens_nexus.transport.websocket import SessionStream
    backend = _backend(monkeypatch)
    bound_sessions = []
    bind = SessionsResource.bind
    def capture_bind(self, **kwargs):
        bound = bind(self, **kwargs)
        bound_sessions.append(bound)
        return bound
    monkeypatch.setattr(SessionsResource, "bind", capture_bind)
    wait = BoundSession._wait
    async def short_wait(getter, key, _timeout):
        return await wait(getter, key, 0.03 if ordering == "lost_ack" else 1)
    monkeypatch.setattr(BoundSession, "_wait", staticmethod(short_wait))
    class _ScriptedSocket:
        def __init__(self):
            self.sent = []
            self.sent_event = asyncio.Event()
            self.connected_event = asyncio.Event()
            self.incoming = asyncio.Queue()
        async def send_json(self, frame):
            self.sent.append(frame)
            self.sent_event.set()
        def __aiter__(self): return self
        async def __anext__(self):
            value = await self.incoming.get()
            if isinstance(value, Exception): raise value
            return SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(value))
        async def __aenter__(self):
            self.connected_event.set()
            return self
        async def __aexit__(self, *_args): return None
    async def exercise():
        socket = _ScriptedSocket()
        replacement = _ScriptedSocket()
        after_terminal = _ScriptedSocket()
        sockets = [socket, replacement, after_terminal]
        opened = []
        class _FakeClientSession:
            async def __aenter__(self): return self
            async def __aexit__(self, *_args): return None
            def ws_connect(self, *args, **kwargs):
                next_socket = sockets.pop(0)
                opened.append(next_socket)
                return next_socket
        monkeypatch.setattr("lens_nexus.transport.websocket.aiohttp.ClientSession", lambda **kwargs: _FakeClientSession())
        socket.incoming.put_nowait({"t":"session.bound","agentId":"a_organizer","sessionId":"s_organizer"})
        pending = asyncio.create_task(backend.prompt(NexusPromptArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer", expectedGatewayUrl="http://localhost:19999", message="original", clientMessageId="cm_original"), SimpleNamespace(emit=lambda *_args: None)))
        try:
            await asyncio.wait_for(socket.sent_event.wait(), 1)
            assert isinstance(bound_sessions[0].stream, SessionStream)
            from pathlib import Path
            fixtures = json.loads((Path(__file__).parents[2] / "tests/fixtures/prompt_dispositions.json").read_text())
            expected = fixtures[terminal_branch]
            terminal = expected["terminal"]
            if ordering != "lost_ack":
                ack = {"t":"input.ack", "commandId":terminal["commandId"], "clientMessageId":"cm_original", "sessionId":"s_organizer", "state":"queued", "revision":1, "seq":1}
                if ordering == "ack_before_terminal":
                    socket.incoming.put_nowait(ack)
                    admitted = await pending
                    assert admitted.disposition == "acknowledged"
                    assert admitted.receipt.command_id == terminal["commandId"]
                socket.incoming.put_nowait({"t":"command.transition", "commandKind":"harness.prompt", "commandId":terminal["commandId"], "clientMessageId":"cm_original", "sessionId":"s_organizer", "state":terminal["state"], "seq":2, "revision":2, "correlationOwned":True})
                socket.incoming.put_nowait(terminal)
                stream = bound_sessions[0].stream
                for _ in range(100):
                    if stream.command_receipt("cm_original"): break
                    await asyncio.sleep(0.001)
                if ordering == "terminal_before_ack":
                    outcome = await pending
                    assert outcome.model_dump(by_alias=True, exclude_none=True) == {**expected, "sourceGeneration":backend._session_source_generation}
                    stream.feed_frame(ack)
                stream.feed_frame({"t":"input.err", "sessionId":"s_organizer", "clientMessageId":"cm_original", "status":400, "error":"late weaker response"})
                assert stream.prompt_outcome("cm_original").model_dump(by_alias=True, exclude_none=True) == expected
                stream.requeue_pending()
                assert stream.pending_ids == ()
                assert stream.outbound_size == 0
                assert len(socket.sent) == 1
                return
            outcome = await pending
            assert outcome.model_dump(by_alias=True, exclude_none=True) == {"disposition":"ack_pending_uncertain","sessionId":"s_organizer","clientMessageId":"cm_original", "sourceGeneration": backend._session_source_generation}
            assert bound_sessions[0].stream.pending_ids == ("cm_original",)
            assert len(socket.sent) == 1
            replacement.incoming.put_nowait({"t":"session.bound","agentId":"a_organizer","sessionId":"s_organizer"})
            socket.incoming.put_nowait(OSError("lost ACK connection"))
            await asyncio.wait_for(replacement.connected_event.wait(), 2)
            assert replacement.sent == []
            # Real Gateway ordering: owned exact transition, then full receipt.
            replacement.incoming.put_nowait({"t":"command.transition", "commandKind":"harness.prompt", "commandId":terminal["commandId"], "clientMessageId":"cm_original", "sessionId":"s_organizer", "state":terminal["state"], "seq":2, "revision":2, "correlationOwned":True})
            replacement.incoming.put_nowait(terminal)
            stream = bound_sessions[0].stream
            for _ in range(100):
                if not stream.pending_ids: break
                await asyncio.sleep(0.001)
            assert stream.pending_ids == ()
            assert stream.prompt_outcome("cm_original").model_dump(by_alias=True, exclude_none=True) == expected
            replacement.incoming.put_nowait({"t":"input.err", "sessionId":"s_organizer", "clientMessageId":"cm_original", "status":400, "error":"late weaker response"})
            after_terminal.incoming.put_nowait({"t":"session.bound","agentId":"a_organizer","sessionId":"s_organizer"})
            replacement.incoming.put_nowait(OSError("reconnect after terminal"))
            await asyncio.wait_for(after_terminal.connected_event.wait(), 3)
            assert after_terminal in opened
            unrelated = stream.enqueue_input("deliberate unrelated work", client_message_id="unrelated")
            await asyncio.wait_for(after_terminal.sent_event.wait(), 1)
            assert after_terminal.sent == [unrelated]
            assert stream.pending_ids == ("unrelated",)
            assert stream.prompt_outcome("cm_original").disposition == expected["disposition"]
        finally:
            for bound in bound_sessions: await bound.close()
            if not pending.done(): pending.cancel()
    _run(exercise())


def test_auth_rotation_invalidates_existing_streams_and_captured_http_read(monkeypatch):
    backend = _backend(monkeypatch)
    bearer = ["A"]
    monkeypatch.setattr(backend,"_scoped_bearer",lambda _url: bearer[0])
    async def exercise():
        old = await backend._nexus()
        bound = old.sessions.bind(agent_id="a_organizer",session_id="s_organizer")
        bound.stream.enqueue_input("original",client_message_id="same")
        entered, release = asyncio.Event(), asyncio.Event()
        async def read(*args, **kwargs):
            entered.set()
            await release.wait()
            return {"target":"organizer","sessionId":"s_organizer","commands":[{"commandId":"cmd","clientMessageId":"same","sessionId":"s_organizer","state":"failed","errorCode":-32011,"correlationOwned":True}]}
        monkeypatch.setattr(backend,"_get",read)
        pending = asyncio.create_task(backend.queue_snapshot(NexusObserveArgs(name="organizer",agentId="a_organizer",sessionId="s_organizer",gateway="http://localhost:19999"),object()))
        await entered.wait()
        bearer[0] = "B"
        current = await backend._nexus()
        release.set()
        with pytest.raises(backend_module.PluginCommandError, match="source"):
            await pending
        assert bound.stream._closed
        assert bound.stream.pending_ids == ("same",)
        assert current is not old
    _run(exercise())


@pytest.mark.parametrize("operation", ["steer", "interrupt", "command", "compact", "send_now"])
def test_session_control_uses_captured_pair_without_first_match_roster_lookup(monkeypatch, operation):
    backend = _backend(monkeypatch)
    captured = []
    async def forbidden_roster(_name):
        raise AssertionError("display-name roster lookup must not authorize a control")
    class Reader:
        gateway = "http://localhost:19999"

        def send_steer(self, *args, **kwargs): pass
        def send_interrupt(self, *args, **kwargs): pass
        def send_command(self, *args, **kwargs): pass
        def steer_result(self, cid):
            return {"t": "steer.ack", "clientMessageId": cid, "sessionId": "s_captured", "accepted": True, "delivery": "steered"}
        def interrupt_result(self, cid):
            return {"t": "interrupt.ack", "clientMessageId": cid, "sessionId": "s_captured", "interrupted": True}
        def command_receipt(self, cid):
            return {**_terminal_receipt("harness.interrupt", cid), "sessionId": "s_captured"}
        def command_result(self, cid):
            return {"t": "command.done", "clientCommandId": cid, "ok": True}
    async def reader(name, session_id=None, agent_id=None):
        captured.append((name, session_id, agent_id))
        return Reader()
    monkeypatch.setattr(backend, "_local_members", forbidden_roster)
    monkeypatch.setattr(backend, "_session_reader", reader)
    body = SimpleNamespace(name="duplicate", agent_id="a_captured", session_id="s_captured", expected_gateway_url=None, message="draft", command="compact", args=None, client_message_id="stable", client_command_id="stable")
    if operation == "steer":
        body = NexusSteerArgs(name="duplicate", agentId="a_captured", sessionId="s_captured", message="draft", clientMessageId="stable")
    _run(getattr(backend, operation)(body, object()))
    assert captured == [("duplicate", "s_captured", "a_captured")]


@pytest.mark.parametrize("model,fields", [
    (NexusSteerArgs, {"message": "draft"}), (NexusInterruptArgs, {}),
    (NexusCommandArgs, {"command": "compact"}), (NexusCompactArgs, {}), (NexusSendNowArgs, {}),
    (NexusQueueMutationArgs, {"action": "cancel", "clientMutationId": "stable"}),
])
def test_mutation_bridge_args_require_complete_exact_authority(model, fields):
    for identity in ({}, {"agentId": "a"}, {"sessionId": "s"}, {"agentId": "a", "sessionId": None}, {"agentId": "a", "sessionId": " "}):
        with pytest.raises(ValueError):
            model.model_validate({"name": "duplicate", **fields, **identity})


@pytest.mark.parametrize("selector", [None, "", 3, " "])
def test_explicit_gateway_selector_must_not_degrade_to_omission(selector):
    with pytest.raises(ValueError):
        NexusPromptArgs.model_validate({"agentId": "a", "sessionId": "s", "message": "draft", "expectedGatewayUrl": selector})


def test_reader_rejects_old_gateway_against_single_resolved_destination(monkeypatch):
    backend = _backend(monkeypatch)
    ensured = []
    monkeypatch.setattr(backend._observers, "ensure", lambda *args, **kwargs: ensured.append((args, kwargs)))
    with pytest.raises(Exception, match="gateway"):
        _run(backend._session_reader("organizer", "s_organizer", "a_organizer", expected_gateway_url="http://old"))
    assert ensured == []


def test_reader_accepts_matching_captured_gateway_and_pair(monkeypatch):
    backend = _backend(monkeypatch)
    reader = object()
    ensured = []

    def ensure(*args, **kwargs):
        ensured.append((args, kwargs))
        return reader

    monkeypatch.setattr(backend._observers, "ensure", ensure)
    assert _run(backend._session_reader(
        "organizer", "s_organizer", "a_organizer",
        expected_gateway_url="http://localhost:19999",
    )) is reader
    assert len(ensured) == 1
    args, kwargs = ensured[0]
    assert args == ("http://localhost:19999", {"Authorization": "Bearer tok_routes"}, "organizer", "s_organizer")
    assert kwargs["expected_agent_id"] == "a_organizer"


@pytest.mark.asyncio
async def test_delayed_gateway_resolution_checks_captured_selector_before_ensure(monkeypatch):
    backend = _backend(monkeypatch)
    entered = asyncio.Event()
    release = asyncio.Event()
    configured = "http://old"
    resolves = 0
    ensured = []
    async def resolve():
        nonlocal resolves
        resolves += 1
        entered.set()
        await release.wait()
        return configured, "test"
    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    monkeypatch.setattr(backend._observers, "ensure", lambda *args, **kwargs: ensured.append((args, kwargs)))
    task = asyncio.create_task(backend._session_reader("organizer", "s_organizer", "a_organizer", expected_gateway_url="http://old"))
    await entered.wait()
    configured = "http://new"
    release.set()
    with pytest.raises(Exception, match="gateway"):
        await task
    assert resolves == 1
    assert ensured == []


@pytest.mark.parametrize("operation", ["steer", "interrupt", "queue_mutate"])
@pytest.mark.parametrize("session_id", [None, "s_foreign"])
def test_backend_refuses_foreign_or_missing_actual_control_ack(monkeypatch, operation, session_id):
    backend = _backend(monkeypatch)
    class Reader:
        def send_steer(self, *args, **kwargs): pass
        def send_interrupt(self, *args, **kwargs): pass
        def send_queue_mutation(self, *args, **kwargs): pass
        def steer_result(self, cid):
            return {"t": "steer.ack", "clientMessageId": cid, "sessionId": session_id, "accepted": True, "delivery": "steered"}
        def interrupt_result(self, cid):
            return {"t": "interrupt.ack", "clientMessageId": cid, "sessionId": session_id, "interrupted": True}
        def queue_mutation_result(self, cid):
            return {"t": "queue.mutation.ack", "clientMutationId": cid, "sessionId": session_id, "state": "queued", "steerCapability": "none", "seq": 1}
        def command_receipt(self, cid):
            return _terminal_receipt("harness.interrupt", cid)
    async def reader(*args, **kwargs): return Reader()
    monkeypatch.setattr(backend, "_session_reader", reader)
    model = {"steer": NexusSteerArgs, "interrupt": NexusInterruptArgs, "queue_mutate": NexusQueueMutationArgs}[operation]
    body = model.model_validate({"name": "organizer", "agentId": "a_organizer", "sessionId": "s_organizer", "message": "draft", "clientMessageId": "stable", "action": "cancel", "clientMutationId": "stable"})
    if operation == "steer":
        noted = []
        monkeypatch.setattr(backend, "_note_message_for_questions", lambda *args, **kwargs: noted.append(args))
        result = _run(backend.steer(body, object()))
        assert result.disposition == "ack_pending_uncertain"
        assert result.client_message_id == "stable"
        # Nobody knows whether it arrived, so it answers no question.
        assert noted == []
    else:
        with pytest.raises(Exception, match="acknowledgement|session"):
            _run(getattr(backend, operation)(body, object()))


def test_prompt_gateway_check_occurs_after_client_capture_before_enqueue(monkeypatch):
    backend = _backend(monkeypatch)
    bindings = []
    class Sessions:
        def bind(self, **kwargs):
            bindings.append(kwargs)
            raise AssertionError("foreign gateway must not bind")
    async def portable():
        await asyncio.sleep(0)
        return SimpleNamespace(configured_gateway="http://new", sessions=Sessions())
    monkeypatch.setattr(backend, "_nexus", portable)
    body = NexusPromptArgs(agentId="a_organizer", sessionId="s_organizer", expectedGatewayUrl="http://old", message="draft")
    result = _run(backend.prompt(body, object()))
    assert result.disposition == "rejected_before_submission"
    assert "gateway" in result.error
    assert bindings == []


@pytest.mark.parametrize("receipt_identity", [{"sessionId": "s_other", "clientMessageId": "stable"}, {"sessionId": "s_organizer", "clientMessageId": "other"}])
def test_backend_prompt_requires_actual_captured_session_and_client_receipt(monkeypatch, receipt_identity):
    backend = _backend(monkeypatch)
    class Bound:
        async def prompt(self, *args, **kwargs):
            return {"commandId": "cmd", "state": "queued", "revision": 1, "seq": 1, **receipt_identity}
    async def portable():
        return SimpleNamespace(configured_gateway="http://localhost:19999", sessions=SimpleNamespace(source_generation=backend._session_source_generation, bind=lambda **kwargs: Bound()))
    monkeypatch.setattr(backend, "_nexus", portable)
    body = NexusPromptArgs(agentId="a_organizer", sessionId="s_organizer", message="draft", clientMessageId="stable")
    outcome = _run(backend.prompt(body, object()))
    assert outcome.disposition == "ack_pending_uncertain"
    assert outcome.session_id == "s_organizer"
    assert outcome.client_message_id == "stable"
    assert outcome.receipt is None


@pytest.mark.parametrize("disposition, state, arrived", [
    ("acknowledged", "queued", True),
    ("acknowledged", "failed", False),
    ("ack_pending_uncertain", None, False),
])
def test_only_a_prompt_that_arrived_is_noted_for_open_questions(monkeypatch, disposition, state, arrived):
    backend = _backend(monkeypatch)
    class Bound:
        async def prompt(self, *args, **kwargs):
            ids = {"sessionId": "s_organizer", "clientMessageId": "stable"}
            receipt = {"receipt": QueueReceipt(commandId="cmd", state=state, revision=1, seq=1, **ids)} if state else {}
            return PromptOutcome(disposition=disposition, **ids, **receipt)
    async def portable():
        return SimpleNamespace(configured_gateway="http://localhost:19999", sessions=SimpleNamespace(source_generation=backend._session_source_generation, bind=lambda **kwargs: Bound()))
    monkeypatch.setattr(backend, "_nexus", portable)
    noted = []
    monkeypatch.setattr(backend, "_note_message_for_questions", lambda _app, message, **where: noted.append((message, where["gateway"], where["session_id"])))
    _run(backend.prompt(NexusPromptArgs(agentId="a_organizer", sessionId="s_organizer", message="The north one", clientMessageId="stable"), object()))
    assert noted == ([("The north one", "http://localhost:19999", "s_organizer")] if arrived else [])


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
    _run(backend._ensure_conversation_topic("sys.dm.Overseer One", object()))

    assert subscriptions[-1] == (
        "http://localhost:19999",
        (
            *backend_module._BUS_TOPICS,
            "sys.message.thread.core-leads",
            "sys.dm.Overseer One",
        ),
    )


def _bare_observe_reader():
    reader = object.__new__(ObserveReader)
    reader.name = "organizer"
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
                    "from": "integrator",
                    "when": 1,
                    "summary": "Status",
                    "body": "Ready",
                }
            ]
        }

    monkeypatch.setattr(backend, "_ensure_conversation_topic", ensure_topic)
    monkeypatch.setattr(backend, "_get", get_history)

    result = _run(
        backend.thread_history(
            bridge_models_module.NexusThreadHistoryArgs(name="core-leads"), object()
        )
    )

    assert result.model_dump(by_alias=True)["entries"] == [
        {
            "messageId": "m_gateway_1",
            "from": "integrator",
            "when": 1,
            "summary": "Status",
            "body": "Ready",
        }
    ]


def test_observe_reader_connects_to_agui_ws_with_cookie_and_after_id(monkeypatch):
    # Exercise the initialized reader without starting its background reconnect loop.
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999/root",
        {"Authorization": "Bearer token", "Cookie": "nexus_human=h_cookie"},
        "organizer",
    )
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
        "url": "ws://localhost:19999/api/agui/ws?session=organizer&afterId=1685811",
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

    class _PromptHost(_Host):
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
            authorship=None,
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
            return PromptOutcome(disposition="acknowledged", sessionId="s_organizer", clientMessageId=client_message_id, receipt=QueueReceipt(
                commandId="cmd_1",
                clientMessageId=client_message_id,
                sessionId="s_organizer",
                state="queued",
                revision=1,
                seq=7,
            ))

    class _Sessions:
        source_generation = backend._session_source_generation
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
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                message="status?",
                clientMessageId="lens:organizer:m1",
                modelSelection={
                    "catalogRevision": "rev-1",
                    "modelId": "target-model",
                    "options": {"effort": "high"},
                    "expectedSessionId": "s_organizer",
                    "expectedRuntimeId": "rt-organizer",
                    "expectedAdapterGeneration": "gen-1",
                },
            ),
            object(),
        )
    )

    assert result.model_dump(by_alias=True) == {
        "disposition": "acknowledged",
        "sourceGeneration": backend._session_source_generation,
        "clientMessageId": "lens:organizer:m1",
        "sessionId": "s_organizer",
        "receipt": {"commandId": "cmd_1", "clientMessageId": "lens:organizer:m1", "sessionId": "s_organizer",
        "state": "queued",
        "revision": 1,
        "seq": 7},
    }
    assert "appliedModel" not in result.model_dump(by_alias=True)
    assert calls == [
        ("bind", "a_organizer", "s_organizer", "organizer"),
        (
            "prompt",
            "status?",
            "lens:organizer:m1",
            {
                "catalogRevision": "rev-1",
                "modelId": "target-model",
                "options": {"effort": "high"},
                "expectedSessionId": "s_organizer",
                "expectedRuntimeId": "rt-organizer",
                "expectedAdapterGeneration": "gen-1",
            },
        ),
    ]


def test_models_delegates_to_one_exact_portable_bound_session(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    catalog = {
        "agentId": "a_organizer",
        "sessionId": "s_organizer",
        "runtimeId": "rt-organizer",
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
        agentId="a_organizer",
        sessionId="s_organizer",
        name="stale display hint",
    )

    result = _run(backend.models(args, object()))

    assert result.model_dump(by_alias=True) == catalog
    assert calls == [
        ("bind", "a_organizer", "s_organizer", "stale display hint"),
        ("models",),
    ]


@pytest.mark.parametrize("optional_fields", [{}, {"models": None}])
def test_models_forwards_the_native_config_projection_to_the_renderer(monkeypatch, optional_fields):
    from lens.json_safety import to_jsonable

    backend = _backend(monkeypatch)
    fixture = Path(__file__).resolve().parents[2] / "tests/fixtures/session-model-catalog-acp.json"
    catalog = {**json.loads(fixture.read_text()), **optional_fields}
    gateway = "http://localhost:19999"

    def receive(request):
        assert request.method == "GET"
        assert str(request.url) == gateway + "/api/v1/sessions/s_target/models?agentId=a_target"
        return httpx.Response(200, json={**catalog, "futureField": True})

    _mock_async_client(monkeypatch, receive)
    args = bridge_models_module.NexusSessionModelsArgs(
        name="target", agentId="a_target", sessionId="s_target", expectedGatewayUrl=gateway,
    )
    assert to_jsonable(_run(backend.models(args, object()))) == catalog


def _session_read_fence_backend(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    catalog = {
        "agentId": "a_organizer", "sessionId": "s_organizer", "runtimeId": "rt-organizer",
        "adapterGeneration": "gen-1", "catalogRevision": "rev-1",
        "availability": "selectable",
        "models": [{"id": "target-model", "displayName": "Target Model"}],
    }

    def record(name, result):
        def call(*args, **kwargs):
            calls.append((name, args, kwargs))
            return result
        return call

    async def models():
        calls.append(("models", (), {}))
        return catalog

    reader = SimpleNamespace(
        live=True, turn_active=False,
        tail=record("tail", []), queue_snapshot=record("queue_snapshot", None),
        catalog=record("catalog", {"catalogVersion": "v1", "commands": []}),
        send_commands_list=record("send_commands_list", None),
    )
    sessions = SimpleNamespace(
        source_generation=backend._session_source_generation,
        bind=record("bind", SimpleNamespace(models=models)),
    )
    monkeypatch.setattr(backend._observers, "ensure", record("ensure", reader))
    monkeypatch.setattr(backend, "_scoped_bearer", record("bearer", "operator"))
    monkeypatch.setattr(backend, "_scoped_pair", record("pair", (None, None)))
    return backend, sessions, calls


def _session_read_args(route, **selectors):
    model = (
        bridge_models_module.NexusSessionModelsArgs
        if route == "models" else NexusObserveArgs
    )
    return model(name="organizer", agentId="a_organizer", sessionId="s_organizer", **selectors)


@pytest.mark.parametrize("route", ["models", "commands", "observe_tail"])
def test_session_reads_reject_foreign_gateway_before_downstream_work(monkeypatch, route):
    backend, sessions, calls = _session_read_fence_backend(monkeypatch)
    resolves = []

    async def portable():
        resolves.append(True)
        return SimpleNamespace(configured_gateway="http://localhost:20000", sessions=sessions)

    monkeypatch.setattr(backend, "_nexus", portable)
    with pytest.raises(backend_module.PluginCommandError, match="gateway"):
        _run(getattr(backend, route)(
            _session_read_args(route, expectedGatewayUrl="http://localhost:19999"),
            SimpleNamespace(emit=lambda *_args: None),
        ))
    assert resolves == [True]
    assert calls == []


@pytest.mark.parametrize("route", ["models", "commands", "observe_tail"])
@pytest.mark.parametrize("selector", [None, "http://localhost:19999", "http://localhost:19999///"])
def test_session_reads_accept_matching_or_omitted_gateway_once(monkeypatch, route, selector):
    backend, sessions, calls = _session_read_fence_backend(monkeypatch)
    resolves = []

    async def portable():
        resolves.append(True)
        return SimpleNamespace(configured_gateway="http://localhost:19999", sessions=sessions)

    monkeypatch.setattr(backend, "_nexus", portable)
    result = _run(getattr(backend, route)(
        _session_read_args(route, **({"expectedGatewayUrl": selector} if selector is not None else {})),
        SimpleNamespace(emit=lambda *_args: None),
    ))
    assert resolves == [True]
    if route == "models":
        assert result.model_dump()["agentId"] == "a_organizer"
        assert [call[0] for call in calls] == ["bind", "models"]
        assert calls[0][2] == {"agent_id": "a_organizer", "session_id": "s_organizer", "name": "organizer"}
    else:
        assert [call[0] for call in calls] == [
            "bearer", "pair", "ensure",
            *(["catalog"] if route == "commands" else ["tail", "queue_snapshot"]),
        ]
        assert calls[2][1] == (
            "http://localhost:19999", {"Authorization": "Bearer operator"}, "organizer", "s_organizer",
        )
        assert calls[2][2] == {"protocols": (), "expected_agent_id": "a_organizer"}


@pytest.mark.parametrize("route", ["models", "commands", "observe_tail"])
@pytest.mark.parametrize("selector", [None, "", " \t", 3, False, {}])
def test_session_read_gateway_selector_rejects_malformed_values(route, selector):
    with pytest.raises(ValueError):
        _session_read_args(route, expectedGatewayUrl=selector)


@pytest.mark.parametrize("route", ["models", "commands", "observe_tail"])
def test_session_reads_reject_gateway_changed_during_single_resolution(monkeypatch, route):
    backend, sessions, calls = _session_read_fence_backend(monkeypatch)

    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        selected_gateway = "http://localhost:19999"
        resolves = []

        async def portable():
            resolves.append(True)
            entered.set()
            await release.wait()
            return SimpleNamespace(configured_gateway=selected_gateway, sessions=sessions)

        monkeypatch.setattr(backend, "_nexus", portable)
        pending = asyncio.create_task(getattr(backend, route)(
            _session_read_args(route, expectedGatewayUrl=selected_gateway),
            SimpleNamespace(emit=lambda *_args: None),
        ))
        await asyncio.wait_for(entered.wait(), 1)
        selected_gateway = "http://localhost:20000"
        release.set()
        with pytest.raises(backend_module.PluginCommandError, match="gateway"):
            await asyncio.wait_for(pending, 1)
        assert resolves == [True]
        assert calls == []

    _run(scenario())


def test_thread_load_review_cached_history_must_retire_with_viewer_during_offload(monkeypatch):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    auth = backend_module.NexusAuth(bearer="tok_routes", gateway=gateway)
    original_generation = backend._session_source_generation

    async def captured(_expected):
        backend._portable_scope = (gateway, auth.bearer, None, None)
        return None, gateway, auth

    def viewer(_gateway):
        return "approver" if backend._session_source_generation == original_generation else "courier"

    async def read_then_change(_reader, *args, **kwargs):
        backend._session_source_generation = "successor-login"
        return [{"from": "someone", "when": 1, "body": "old viewer's cache"}]

    monkeypatch.setattr(backend, "_captured_source", captured)
    monkeypatch.setattr(backend, "_channel_history_viewer", viewer)
    monkeypatch.setattr(backend_module.asyncio, "to_thread", read_then_change)
    try:
        result = _run(backend.thread_history_cached(bridge_models_module.NexusThreadHistoryCachedArgs(
            name="ops", expectedGatewayUrl=gateway,
        ), None))
    except backend_module.PluginCommandError as err:
        assert "source" in str(err).lower()
    else:
        assert result.entries == []


def test_thread_load_read_message_refuses_a_previous_login_generation_on_the_same_gateway(monkeypatch):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    message_id = "m_" + "1" * 32
    before = backend._session_source_generation
    backend._session_source_generation = "successor-login"
    requests = []

    def response(request):
        requests.append(request.url.path)
        return httpx.Response(200, json={"id": message_id, "scope": "thread", "thread": "ops", "body": "new viewer body"})

    _mock_async_client(monkeypatch, response)
    body = bridge_models_module.NexusReadMessageArgs.model_validate({
        "id": message_id,
        "expectedGatewayUrl": gateway,
        "expectedSourceGeneration": before,
    })
    with pytest.raises(backend_module.PluginCommandError, match="source"):
        _run(backend.read_message(body, None))
    assert requests == []


def test_thread_load_read_message_rechecks_generation_after_capture_before_http(monkeypatch):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    message_id = "m_" + "2" * 32
    before = backend._session_source_generation
    original_capture = backend._captured_source
    requests = []

    def response(request):
        requests.append(request.url.path)
        return httpx.Response(200, json={"id": message_id, "scope": "thread", "thread": "ops", "body": "not for the retired request"})

    _mock_async_client(monkeypatch, response)
    async def changed_during_capture(expected_gateway, **kwargs):
        backend._session_source_generation = "successor-login"
        return await original_capture(expected_gateway, **kwargs)
    monkeypatch.setattr(backend, "_captured_source", changed_during_capture)
    body = bridge_models_module.NexusReadMessageArgs.model_validate({
        "id": message_id, "expectedGatewayUrl": gateway, "expectedSourceGeneration": before,
    })
    with pytest.raises(backend_module.PluginCommandError, match="source"):
        _run(backend.read_message(body, None))
    assert requests == []


def test_thread_load_read_message_rechecks_generation_at_http_dispatch_boundary(monkeypatch):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    message_id = "m_" + "3" * 32
    before = backend._session_source_generation
    original_client = backend._client
    requests = []

    def response(request):
        requests.append(request.url.path)
        return httpx.Response(200, json={"id": message_id, "scope": "thread", "thread": "ops", "body": "stale dispatch body"})

    _mock_async_client(monkeypatch, response)

    async def changed_during_client_resolution():
        client, url = await original_client()
        backend._session_source_generation = "successor-login"
        return client, url

    monkeypatch.setattr(backend, "_client", changed_during_client_resolution)
    body = bridge_models_module.NexusReadMessageArgs.model_validate({
        "id": message_id,
        "expectedGatewayUrl": gateway,
        "expectedSourceGeneration": before,
    })
    with pytest.raises(backend_module.PluginCommandError, match="source"):
        _run(backend.read_message(body, None))
    assert requests == []


def test_thread_load_read_message_rechecks_generation_after_pooled_client_before_http(monkeypatch):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    message_id = "m_" + "4" * 32
    before = backend._session_source_generation
    original_pooled_client = backend._pooled_client
    dispatched = []

    async def changed_during_pooled_client():
        client, url = await original_pooled_client()

        async def fail_send(*_args, **_kwargs):
            dispatched.append(True)
            raise AssertionError("stale generation dispatched pooled HTTP request")

        monkeypatch.setattr(client, "send", fail_send)
        monkeypatch.setattr(client, "get", fail_send)
        backend._session_source_generation = "successor-login"
        return client, url

    monkeypatch.setattr(backend, "_pooled_client", changed_during_pooled_client)
    body = bridge_models_module.NexusReadMessageArgs.model_validate({
        "id": message_id,
        "expectedGatewayUrl": gateway,
        "expectedSourceGeneration": before,
    })
    try:
        with pytest.raises(backend_module.PluginCommandError, match="source"):
            _run(backend.read_message(body, None))
        assert dispatched == []
    finally:
        for client in list(backend._http_pool.values()):
            _run(client.aclose())


def test_thread_load_review_pool_key_matches_built_client_across_gateway_change(monkeypatch):
    backend = _backend(monkeypatch)
    a, b = "http://localhost:19999", "http://localhost:20000"
    states = deque([a, b, a])

    async def resolve():
        return (states.popleft() if states else a), "test"

    async def no_local_auth(_scope):
        return None

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    monkeypatch.setattr(backend, "_ensure_local_operator_auth", no_local_auth)

    async def verify():
        clients = []
        try:
            for _ in range(2):
                client, gateway = await backend._pooled_client()
                clients.append(client)
                assert str(client.base_url).rstrip("/") == gateway
        finally:
            for client in set(clients):
                await client.aclose()

    _run(verify())


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed", [None, "gateway", "auth"])
def test_models_checks_real_http_request_against_captured_portable_scope(monkeypatch, tmp_path, auth_kind, changed):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    credentials = (
        {"bearer": "test-only", "bearerGatewayUrl": gateway}
        if auth_kind == "bearer" else
        {"humanCookie": "human", "csrfToken": "csrf", "authGatewayUrl": gateway}
    )
    backend._host.storage = SimpleNamespace(get=credentials.get)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    resolutions = []

    async def resolve_gateway():
        resolutions.append(True)
        if len(resolutions) > 1:
            if changed == "gateway":
                return "http://localhost:20000", "test"
            if changed == "auth":
                credentials["bearer" if auth_kind == "bearer" else "csrfToken"] = "replacement"
        return gateway, "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    requests = []

    def receive(request):
        requests.append(request)
        return httpx.Response(200, json={
            "agentId": "a_organizer", "sessionId": "s_organizer", "runtimeId": "rt-organizer",
            "adapterGeneration": "gen-1", "catalogRevision": "rev-1",
            "availability": "selectable",
            "models": [{"id": "target-model", "displayName": "Target Model"}],
        })

    _mock_async_client(monkeypatch, receive)
    pending = backend.models(_session_read_args("models", expectedGatewayUrl=gateway), object())
    if changed:
        with pytest.raises(backend_module.PluginCommandError, match="scope"):
            _run(pending)
        assert requests == []
    else:
        result = _run(pending)
        assert result.model_dump()["catalogRevision"] == "rev-1"
        assert len(requests) == 1
        assert str(requests[0].url) == gateway + "/api/v1/sessions/s_organizer/models?agentId=a_organizer"
        if auth_kind == "bearer":
            assert requests[0].headers["authorization"] == "Bearer test-only"
            assert "cookie" not in requests[0].headers
        else:
            assert requests[0].headers["cookie"] == "nexus_human=human; nexus_csrf=csrf"
            assert requests[0].headers["x-nexus-csrf"] == "csrf"
            assert "authorization" not in requests[0].headers
    assert backend._portable_scope[0] == gateway
    assert len(resolutions) == 2


@pytest.mark.parametrize("path,params,captured", [
    ("/api/v1/sessions/s_organizer/models", {"agentId": "a_organizer"}, True),
    ("/api/v1/sessions/s%2Forganizer/models", {"agentId": "a_organizer"}, True),
    ("/api/v1/sessions//models", None, False),
    ("/api/v1/sessions/s_organizer/nested/models", None, False),
    ("/api/v1/sessions/s_organizer/models/extra", None, False),
    ("/api/v1/health", None, False),
    ("/api/v1/threads/models", None, False),
    ("/api/conversation/prompt", {"name": "organizer"}, False),
    ("/api/conversation/prompt", {"expectedSessionId": "s_organizer"}, True),
    ("/api/conversation/prompt", {"eventsAfter": 1}, True),
])
def test_model_transport_capture_preserves_other_read_route_policies(monkeypatch, path, params, captured):
    backend = _backend(monkeypatch)
    gateway = "http://localhost:19999"
    auth = backend_module.NexusAuth(bearer="test-only", gateway=gateway)
    transport = backend_module._IntegrationTransport(backend, gateway, auth)
    calls = []

    async def get(path, **kwargs):
        calls.append((path, kwargs))
        return {"result": "unchanged"}

    monkeypatch.setattr(backend, "_get", get)
    assert _run(transport.get(path, params=params)) == {"result": "unchanged"}
    assert calls == [(path, {
        "params": params, "anonymous": False,
        **({"captured_scope": (gateway, auth)} if captured else {}),
    })]


def test_catalog_bridge_preserves_omitted_and_explicit_empty_models():
    base = {
        "agentId": "a_organizer",
        "sessionId": "s_organizer",
        "runtimeId": "rt-organizer",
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
    result = _run(
            backend.prompt(
                NexusPromptArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    message="status?",
                    clientMessageId="lens:organizer:m2",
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
    assert result.disposition == "rejected_before_submission"
    assert "different runtime session" in result.error
    assert calls == []


def test_bridge_models_keep_queue_acceptance_separate_from_native_result():
    applied = bridge_models_module.NexusAppliedSessionModel(
        catalogRevision="rev-1",
        modelId="target-model",
        runtimeId="rt-organizer",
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
        sessionId="s_organizer",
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
        {"sessionId": "s_organizer", "message": "hello"},
        {"agentId": "a_organizer", "message": "hello"},
        {
            "agentId": "a_organizer",
            "sessionId": "s_organizer",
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
    backend = _backend(monkeypatch)
    sent = {}

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None, authorship=None):
            sent.update(
                text=text,
                clientMessageId=client_message_id,
                agentId=agent_id,
            )

        def steer_result(self, client_message_id):
            return {
                "t": "steer.ack",
                "sessionId": "s_organizer",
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

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    result = _run(
        backend.steer(
            NexusSteerArgs(
                name="organizer", agentId="a_organizer",
                sessionId="s_organizer",
                message="redirect now",
                clientMessageId="redirect-stable",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "accepted": True,
        "sessionId": "s_organizer",
        "delivery": "interrupt_and_send",
        "turnId": "turn_9",
    }
    assert sent == {
        "text": "redirect now",
        "clientMessageId": "redirect-stable",
        "agentId": "a_organizer",
        "sessionId": "s_organizer",
        "expectedAgentId": "a_organizer",
    }


@pytest.mark.parametrize("include_result_session", [False, True])
def test_steer_timeout_defers_to_exact_completed_durable_receipt(
    monkeypatch, include_result_session,
):
    """A route deadline is not a durable command failure.

    The host Gateway can time out its daemon IPC wait while the already
    accepted steer continues and later publishes its caller-bound receipt.
    Lens must not show a false failure for that completed command.
    """
    backend = _backend(monkeypatch)
    sent = {"frames": 0}

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None, authorship=None):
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
                result={
                    "accepted": True,
                    "delivery": "steered",
                    **({"sessionId": "s_organizer"} if include_result_session else {}),
                },
            )
            receipt["commandId"] = "cmd_steer_1"
            return receipt

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        return _Reader()

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    result = _run(
        backend.steer(
            NexusSteerArgs(
                name="organizer", agentId="a_organizer", sessionId="s_organizer",
                message="redirect now",
                clientMessageId="redirect-timeout",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "accepted": True,
        "sessionId": "s_organizer",
        "delivery": "durable_receipt",
        "turnId": None,
    }
    assert sent == {
        "frames": 1,
        "clientMessageId": "redirect-timeout",
    }


def test_steer_post_attempt_error_requires_durable_inspection(monkeypatch):
    backend = _backend(monkeypatch)

    class _Reader:
        def send_steer(self, text, *, client_message_id, agent_id=None, authorship=None):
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

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    result = _run(
            backend.steer(
                NexusSteerArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer", message="redirect now"),
                object(),
            )
        )
    assert result.disposition == "ack_pending_uncertain"


def test_interrupt_requires_ack_and_completed_receipt_with_one_frame(monkeypatch):
    # LP11 (Maintainer m_50144b46 / Reviewer m_f4fe3621): one visible Stop -> EXACTLY one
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
                "sessionId": "s_organizer",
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

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    result = _run(
        backend.interrupt(
            NexusInterruptArgs(
                name="organizer", agentId="a_organizer",
                sessionId="s_organizer",
                clientMessageId="int-stable",
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "interrupted": True,
        "sessionId": "s_organizer",
        "commandId": "cmd_9",
        "state": "completed",
    }
    assert sent["frames"] == 1
    assert sent["clientMessageId"] == "int-stable"
    assert sent["agentId"] == "a_organizer"
    assert sent["sessionId"] == "s_organizer"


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
                "sessionId": "s_organizer",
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

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    result = _run(
        backend.interrupt(NexusInterruptArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object())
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

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    with pytest.raises(backend_module.PluginCommandError) as excinfo:
        _run(backend.interrupt(NexusInterruptArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))
    assert excinfo.value.kind == "unsupported"
    assert "no active turn" in str(excinfo.value)


def test_interrupt_wakes_immediately_on_ack_and_receipt(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    # Set poll interval far longer than the test wait so any poll sleep would fail.
    monkeypatch.setattr(backend_module, "_COMMAND_POLL_INTERVAL_S", 5.0)
    monkeypatch.setattr(backend_module, "_STEER_TIMEOUT_S", 5.0)
    backend = NexusBackend(_CookieHost())
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    poll_counts = {"ack": 0, "receipt": 0}
    real_interrupt_result = reader.interrupt_result
    real_command_receipt = reader.command_receipt

    def counted_interrupt_result(cid):
        poll_counts["ack"] += 1
        return real_interrupt_result(cid)

    def counted_command_receipt(cid):
        poll_counts["receipt"] += 1
        return real_command_receipt(cid)

    monkeypatch.setattr(reader, "interrupt_result", counted_interrupt_result)
    monkeypatch.setattr(reader, "command_receipt", counted_command_receipt)

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        return reader

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    async def scenario():
        async def feed_when_registered():
            while "int-fast-1" not in reader._interrupt_waiters:
                await asyncio.sleep(0)
            reader._consume_message(
                json.dumps(
                    {
                        "t": "interrupt.ack",
                        "sessionId": "s_organizer",
                        "clientMessageId": "int-fast-1",
                        "interrupted": True,
                    }
                )
            )
            receipt = _terminal_receipt("harness.interrupt", "int-fast-1")
            receipt["commandId"] = "cmd_fast"
            reader._consume_message(json.dumps(receipt))

        feeder = asyncio.create_task(feed_when_registered())
        try:
            result = await asyncio.wait_for(
                backend.interrupt(
                    NexusInterruptArgs(
                        name="organizer",
                        agentId="a_organizer",
                        sessionId="s_organizer",
                        clientMessageId="int-fast-1",
                    ),
                    object(),
                ),
                timeout=1.0,
            )
        finally:
            await feeder
        return result

    result = _run(scenario())
    assert poll_counts["ack"] <= 3
    assert poll_counts["receipt"] <= 3
    assert result.model_dump() == {
        "interrupted": True,
        "sessionId": "s_organizer",
        "commandId": "cmd_fast",
        "state": "completed",
    }


def test_interrupt_local_session_still_rejects_ack_without_receipt(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    monkeypatch.setattr(backend_module, "_STEER_TIMEOUT_S", 0.04)
    backend = NexusBackend(_CookieHost())
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    async def session_reader(
        _name, expected_session_id=None, expected_agent_id=None
    ):
        return reader

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    async def scenario():
        async def feed_ack_only():
            await asyncio.sleep(0.003)
            reader._consume_message(
                json.dumps(
                    {
                        "t": "interrupt.ack",
                        "sessionId": "s_organizer",
                        "clientMessageId": "int-ack-only",
                        "interrupted": True,
                    }
                )
            )

        feeder = asyncio.create_task(feed_ack_only())
        try:
            with pytest.raises(backend_module.PluginCommandError, match="did not confirm"):
                await backend.interrupt(
                    NexusInterruptArgs(
                        name="organizer",
                        agentId="a_organizer",
                        sessionId="s_organizer",
                        clientMessageId="int-ack-only",
                    ),
                    object(),
                )
        finally:
            await feeder

    _run(scenario())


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
                "sessionId": "s_organizer",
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
                name="organizer", agentId="a_organizer",
                sessionId="s_organizer",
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
        "sessionId": "s_organizer",
        "state": "queued",
        "steerCapability": "native_steer",
        "revision": 3,
        "seq": 11,
    }
    assert sent == {
        "action": "edit",
        "client_mutation_id": "mutation-stable",
        "agent_id": "a_organizer",
        "command_id": "cmd_1",
        "expected_revision": 2,
        "text": "revised",
        "command_ids": [],
        "expected_revisions": [],
        "sessionId": "s_organizer",
    }


@pytest.mark.parametrize("original_id", [None, "cm_original"])
def test_queue_snapshot_reads_current_daemon_truth_for_stable_agent(monkeypatch, original_id):
    backend = NexusBackend(_CookieHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/conversation/prompt"
        assert request.url.params.get("name") == "organizer"
        assert request.url.params.get("agentId") == "a_organizer"
        assert request.url.params.get("expectedSessionId") == "s_previous"
        assert request.url.params.get("clientMessageId") == original_id
        return httpx.Response(
            200,
            json={
                "target": "organizer",
                "sessionId": "s_previous",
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
                name="organizer", agentId="a_organizer", sessionId="s_previous",
                **({"clientMessageId": original_id} if original_id else {}),
            ),
            object(),
        )
    )

    assert result.model_dump() == {
        "target": "organizer",
        "sessionId": "s_previous",
        "sourceGeneration": backend._session_source_generation,
        "turnActive": False,
        "steerCapability": "native_steer",
        "seq": 12,
        "revision": 12,
        "commands": [],
    }

@pytest.mark.parametrize("changed", ["url", "auth"])
def test_queue_read_checks_actual_httpx_scope_after_client_construction(monkeypatch, changed):
    backend = _backend(monkeypatch)
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"target":"organizer", "sessionId":"s_organizer", "commands":[]})
    async def swapped_client():
        # Ambient configuration can already be A again while the constructed client is B.
        return httpx.AsyncClient(
            base_url="http://localhost:29999" if changed == "url" else "http://localhost:19999",
            headers={"Authorization": "Bearer other-user" if changed == "auth" else "Bearer tok_routes"},
            transport=httpx.MockTransport(handler),
        ), "http://localhost:19999"
    monkeypatch.setattr(backend, "_client", swapped_client)
    with pytest.raises(Exception, match="scope"):
        _run(backend.queue_snapshot(NexusObserveArgs(name="organizer",agentId="a_organizer",sessionId="s_organizer",gateway="http://localhost:19999"), object()))
    assert requests == []


@pytest.mark.parametrize("cookie,csrf,bearer", [
    ("human", "csrf", None),
    ("stale-human", None, "operator"),
])
@pytest.mark.parametrize("selector_present", [False, True])
def test_observe_tail_preserves_existing_authenticated_reader(monkeypatch, cookie, csrf, bearer, selector_present):
    """Opening history must not replace the recorder/command reader's buffer."""
    backend = _backend(monkeypatch)
    registry = observe_module.ObserveRegistry()
    backend._observers = registry
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    monkeypatch.setattr(backend, "_scoped_pair", lambda _url: (cookie, csrf))
    monkeypatch.setattr(backend, "_scoped_bearer", lambda _url: bearer)

    async def portable():
        return SimpleNamespace(
            configured_gateway="http://localhost:19999",
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    monkeypatch.setattr(backend, "_nexus", portable)

    async def scenario():
        original = await backend._session_reader("organizer", "s_organizer", "a_organizer")
        original._events.append({
            "id": "current-output", "role": "agent", "when": 1,
            "text": "new output after the durable checkpoint",
        })
        original.live = True
        result = await backend.observe_tail(
            NexusObserveArgs(
                name="organizer", agentId="a_organizer", sessionId="s_organizer",
                **({"expectedGatewayUrl": "http://localhost:19999"} if selector_present else {}),
            ),
            SimpleNamespace(emit=lambda *_args: None),
        )
        assert registry.lookup("http://localhost:19999", "a_organizer", "s_organizer") is original
        assert not original._stop.is_set()
        assert [row.text for row in result.events] == ["new output after the durable checkpoint"]
        assert result.live is True
        assert await backend._session_reader("organizer", "s_organizer", "a_organizer") is original

    try:
        _run(scenario())
    finally:
        registry.stop_all()


def test_review_visible_idle_observe_tail_is_not_evicted_by_another_lane(monkeypatch):
    from lens.plugin import PluginCommandError

    backend = _backend(monkeypatch)
    registry = observe_module.ObserveRegistry(max_readers=1)
    backend._observers = registry
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda _app: None)
    url = "http://localhost:19999"

    async def portable():
        return SimpleNamespace(
            configured_gateway=url,
            sessions=SimpleNamespace(source_generation=registry.source_generation),
        )

    monkeypatch.setattr(backend, "_nexus", portable)

    async def scenario():
        async def tail(name):
            return await backend.observe_tail(
                NexusObserveArgs(name=name, agentId=f"a_{name}", sessionId=f"s_{name}"),
                object(),
            )

        # The mounted renderer's production bootstrap/poll entry point.
        await tail("organizer")
        reader = registry.lookup(url, "a_organizer", "s_organizer")
        assert reader is not None
        reader.live = True
        assert not reader.turn_active
        reader._events.append({
            "id": "mounted-live-tail", "role": "agent", "when": 1, "text": "keep this live tail",
        })
        # An additional exact pane/peek opens while the first remains mounted.
        try:
            await tail("aesop")
        except PluginCommandError:
            pass  # Backpressure can refuse the new lane, not silently stop the first.
        assert registry.lookup(url, "a_organizer", "s_organizer") is reader
        assert not reader._stop.is_set()
        assert [row.text for row in (await tail("organizer")).events] == ["keep this live tail"]

    try:
        _run(scenario())
    finally:
        registry.stop_all()


def test_observe_tail_accepts_numeric_stream_event_ids(monkeypatch):
    backend = _backend(monkeypatch)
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
            NexusObserveArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            app_handle=object(),
        )
    )

    assert result.events[0].stream_event_id == 191
    assert result.model_dump()["events"][0]["streamEventId"] == 191
    assert captured == {"sessionId": "s_organizer", "agentId": "a_organizer"}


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


def test_observe_stop_name_only_does_not_stop_exact_bound_replacement_reader(monkeypatch):
    backend = _backend(monkeypatch)
    replacement = ObserveReader("http://g", {}, "integrator", expected_session_id="s_integrator_new", expected_agent_id="a_integrator_new")
    stopped = []
    replacement.stop = lambda: stopped.append("stopped")
    key = backend._observers._key_for_reader(replacement)
    backend._observers._readers[key] = replacement

    # Bare name-only observe_stop must not match an exact-bound reader.
    _run(backend.observe_stop(NexusObserveArgs(name="integrator"), object()))
    assert stopped == []
    assert key in backend._observers._readers

    # Old agent/session observe_stop must not match the replacement reader either.
    _run(
        backend.observe_stop(
            NexusObserveArgs(
                name="integrator",
                agentId="a_integrator",
                sessionId="s_integrator",
                gateway="http://g",
            ),
            object(),
        )
    )
    assert stopped == []
    assert key in backend._observers._readers


def test_rename_agent_retargets_only_the_stable_observer(monkeypatch):
    backend = _backend(monkeypatch)
    renamed = []

    async def rename(source, target):
        assert (source, target) == ("a_left", "renamed")
        return {
            "agentId": "a_left",
            "sessionId": "s_left",
            "name": "renamed",
            "previous": "worker",
        }

    monkeypatch.setattr(backend_module._daemon_ipc, "rename_agent", rename)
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
    gateway = "http://localhost:19999"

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
        lambda base_url, headers, name, expected_session_id=None, protocols=(), expected_agent_id=None: (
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
                name="organizer", agentId="a_organizer", sessionId="s_organizer",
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
                NexusCommandArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer", command="warp"), object()
            )
        )
    except backend_module.PluginCommandError as err:
        assert "unknown command: warp" in str(err)
    else:
        raise AssertionError("command.err must raise PluginCommandError")


def test_compact_rides_the_command_envelope(monkeypatch):
    reader = _CommandReader(result={"t": "command.done", "ok": True})
    backend = _command_backend(monkeypatch, reader)

    result = _run(backend.compact(NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))

    assert result.model_dump()["ok"] is True
    assert len(reader.sent) == 1
    assert reader.sent[0]["command"] == "compact"
    assert reader.sent[0]["args"] is None


def test_send_now_rides_the_command_envelope_for_the_exact_session(monkeypatch):
    reader = _CommandReader(result={"t": "command.done", "ok": True})
    backend = _command_backend(monkeypatch, reader)
    opened = []

    async def session_reader(name, session_id=None, agent_id=None, **kwargs):
        opened.append((name, session_id, agent_id, kwargs))
        return reader

    monkeypatch.setattr(backend, "_session_reader", session_reader)
    result = _run(backend.send_now(NexusSendNowArgs(
        name="organizer", agentId="a_organizer", sessionId="s_organizer",
        expectedGatewayUrl="http://localhost:19999"), object()))

    assert result.model_dump()["ok"] is True
    assert opened == [("organizer", "s_organizer", "a_organizer", {"expected_gateway_url": "http://localhost:19999"})]
    assert len(reader.sent) == 1
    assert reader.sent[0]["command"] == "send_now"
    assert reader.sent[0]["args"] is None


def test_send_now_surfaces_a_gateway_refusal(monkeypatch):
    reader = _CommandReader(result={"t": "command.err", "error": "unknown command: send_now",
                                    "code": "unknown_command"})
    backend = _command_backend(monkeypatch, reader)
    with pytest.raises(backend_module.PluginCommandError, match="send_now"):
        _run(backend.send_now(NexusSendNowArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))


@pytest.mark.parametrize(("second_selector", "frame_count", "close_first"), [
    pytest.param({"name": "renamed"}, 1, False, id="same-lane"),
    pytest.param({}, 1, True, id="first-seat-closes"),
    pytest.param({"agentId": "a_other"}, 2, False, id="different-agent"),
    pytest.param({"sessionId": "s_other"}, 2, False, id="different-session"),
    pytest.param({"expectedGatewayUrl": "http://localhost:19998"}, 2, False, id="different-gateway"),
])
def test_send_now_concurrent_seats_share_only_the_same_lane(monkeypatch, second_selector, frame_count, close_first):
    backend = _backend(monkeypatch)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    async def exercise():
        frames = []
        readers = {}
        writers = []
        first_sent = asyncio.Event()
        second_entered = asyncio.Event()
        second_sent = asyncio.Event()
        release = asyncio.Event()

        async def session_reader(name, session_id, agent_id, *, expected_gateway_url):
            lane = (expected_gateway_url, agent_id, session_id)
            if readers:
                second_entered.set()
            if lane not in readers:
                reader = readers[lane] = ObserveReader(
                    expected_gateway_url, {}, name,
                    expected_session_id=session_id, expected_agent_id=agent_id,
                )

                async def send_json(frame):
                    frames.append((reader.gateway, frame))
                    first_sent.set()
                    if len(frames) == 2:
                        second_sent.set()
                    await release.wait()
                    reader._consume_message(json.dumps({
                        "t": "command.done", "ok": True, "sessionId": session_id,
                        "clientCommandId": frame["clientCommandId"],
                    }))

                socket = SimpleNamespace(send_json=send_json)
                writers.append(asyncio.create_task(reader._send_inputs(socket)))
            return readers[lane]

        monkeypatch.setattr(backend, "_session_reader", session_reader)
        selectors = {
            "name": "organizer", "agentId": "a_organizer", "sessionId": "s_organizer",
            "expectedGatewayUrl": "http://localhost:19999",
        }
        first = asyncio.create_task(backend.send_now(NexusSendNowArgs(**selectors), object()))
        try:
            await asyncio.wait_for(first_sent.wait(), 1)
            if close_first:
                first.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await first
            second = asyncio.create_task(backend.send_now(
                NexusSendNowArgs(**{**selectors, **second_selector}), object(),
            ))
            await asyncio.wait_for(second_entered.wait(), 1)
            if frame_count == 2:
                await asyncio.wait_for(second_sent.wait(), 1)
            release.set()
            waiters = [second] if close_first else [first, second]
            results = await asyncio.wait_for(asyncio.gather(*waiters), 1)

            assert all(result.ok for result in results)
            assert len(frames) == frame_count
            assert all(frame["t"] == "command" and frame["name"] == "send_now" for _, frame in frames)
            assert {
                (gateway, frame["agentId"], frame["expectedSessionId"])
                for gateway, frame in frames
            } == set(readers)
            if frame_count == 1 and not close_first:
                assert results[0] is results[1]
        finally:
            release.set()
            for reader in readers.values():
                reader.stop()
            await asyncio.gather(*writers)

    asyncio.run(exercise())


@pytest.mark.parametrize("second_gateway", ["http://localhost:19999", None], ids=["captured", "ambient"])
def test_send_now_joins_after_slow_reader_acquisition(monkeypatch, second_gateway):
    reader = _CommandReader()
    backend = _command_backend(monkeypatch, reader)

    async def exercise():
        frame_sent = asyncio.Event()
        acquiring = asyncio.Event()
        release_reader = asyncio.Event()
        send_command = reader.send_command

        def record_frame(*args, **kwargs):
            send_command(*args, **kwargs)
            frame_sent.set()

        async def session_reader(name, *_args, **_kwargs):
            if name == "second-seat":
                acquiring.set()
                await release_reader.wait()
            return reader

        monkeypatch.setattr(reader, "send_command", record_frame)
        monkeypatch.setattr(backend, "_session_reader", session_reader)
        lane = {"agentId": "a_organizer", "sessionId": "s_organizer"}
        first = asyncio.create_task(backend.send_now(NexusSendNowArgs(
            name="organizer", expectedGatewayUrl=reader.gateway, **lane,
        ), object()))
        await asyncio.wait_for(frame_sent.wait(), 1)
        second = asyncio.create_task(backend.send_now(NexusSendNowArgs(
            name="second-seat", **lane,
            **({"expectedGatewayUrl": second_gateway} if second_gateway else {}),
        ), object()))
        await asyncio.wait_for(acquiring.wait(), 1)
        reader._result = {"t": "command.done", "ok": True}
        first_result = await asyncio.wait_for(first, 1)
        release_reader.set()

        assert await asyncio.wait_for(second, 1) is first_result
        assert len(reader.sent) == 1

    asyncio.run(exercise())


def test_send_now_does_not_share_a_receipt_after_operator_replacement(monkeypatch):
    reader_a, reader_b = _CommandReader(), _CommandReader()
    backend = _command_backend(monkeypatch, reader_a)

    async def exercise():
        sent, joined = asyncio.Event(), asyncio.Event()
        generation_a = backend._session_source_generation
        original_send = reader_a.send_command

        def send_a(*args, **kwargs):
            original_send(*args, **kwargs)
            sent.set()

        async def exact_authenticated_reader(*args, **kwargs):
            if backend._session_source_generation == generation_a:
                return reader_a
            joined.set()
            return reader_b

        monkeypatch.setattr(reader_a, "send_command", send_a)
        monkeypatch.setattr(backend, "_session_reader", exact_authenticated_reader)
        args = NexusSendNowArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer",
                               expectedGatewayUrl="http://localhost:19999")
        first = asyncio.create_task(backend.send_now(args, object()))
        await asyncio.wait_for(sent.wait(), 1)
        # Same exact wire lane; a replacement credentials source and observer.
        backend._invalidate_session_sources()
        second = asyncio.create_task(backend.send_now(args, object()))
        await asyncio.wait_for(joined.wait(), 1)
        reader_b._result = {"t": "command.done", "ok": True}
        reader_a._result = {"t": "command.err", "code": "invalid_args", "error": "A-only command result"}
        results = await asyncio.wait_for(asyncio.gather(first, second, return_exceptions=True), 1)
        assert "A-only command result" not in str(results[1])
        assert not (getattr(results[1], "ok", False) and not reader_b.sent)

    asyncio.run(exercise())


@pytest.mark.parametrize("gateway", ["http://localhost:19999", None], ids=["captured", "ambient"])
def test_send_now_retired_before_reader_acquisition_does_not_dispatch(monkeypatch, gateway):
    reader_b = _CommandReader(result={"t": "command.done", "ok": True})
    backend = _command_backend(monkeypatch, reader_b)

    async def exercise():
        acquiring, release = asyncio.Event(), asyncio.Event()
        old_generation = backend._session_source_generation

        async def exact_authenticated_reader(*_args, **_kwargs):
            acquiring.set()
            await release.wait()
            assert backend._session_source_generation != old_generation
            return reader_b

        monkeypatch.setattr(backend, "_session_reader", exact_authenticated_reader)
        args = NexusSendNowArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer",
                               **({"expectedGatewayUrl": gateway} if gateway else {}))
        request_a = asyncio.create_task(backend.send_now(args, object()))
        await asyncio.wait_for(acquiring.wait(), 1)
        backend._invalidate_session_sources()
        release.set()
        results = await asyncio.wait_for(asyncio.gather(request_a, return_exceptions=True), 1)
        assert reader_b.sent == []
        assert isinstance(results[0], backend_module.PluginCommandError)

    asyncio.run(exercise())


@pytest.mark.parametrize("ok", [True, False], ids=["late_ack", "late_error"])
def test_send_now_no_old_completion_in_replacement_view(monkeypatch, ok):
    reader = _CommandReader()
    backend = _command_backend(monkeypatch, reader)

    async def exercise():
        sent, joining = asyncio.Event(), asyncio.Event()
        original_send = reader.send_command

        def on_send(*args, **kwargs):
            original_send(*args, **kwargs)
            sent.set()

        async def exact_reader(name, *_args, **_kwargs):
            if name == "second-seat":
                joining.set()
            return reader

        monkeypatch.setattr(reader, "send_command", on_send)
        monkeypatch.setattr(backend, "_session_reader", exact_reader)
        lane = {"agentId": "a_organizer", "sessionId": "s_organizer", "expectedGatewayUrl": reader.gateway}
        first = asyncio.create_task(backend.send_now(NexusSendNowArgs(name="organizer", **lane), object()))
        await asyncio.wait_for(sent.wait(), 1)
        second = asyncio.create_task(backend.send_now(NexusSendNowArgs(name="second-seat", **lane), object()))
        await asyncio.wait_for(joining.wait(), 1)
        assert not first.done() and not second.done()
        backend._invalidate_session_sources()
        reader._result = ({"t": "command.done", "ok": True} if ok else
                          {"t": "command.err", "code": "invalid_args", "error": "A-only command result"})
        results = await asyncio.wait_for(asyncio.gather(first, second, return_exceptions=True), 1)
        assert len(reader.sent) == 1
        assert [getattr(r, "kind", None) for r in results] == ["stale", "stale"]
        assert all("A-only command result" not in str(r) for r in results)

    asyncio.run(exercise())


def test_commands_returns_the_session_catalog(monkeypatch):
    catalog = {
        "t": "commands.catalog",
        "target": "organizer",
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

    result = _run(backend.commands(NexusObserveArgs(name="organizer"), object()))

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
    reader._pending_command_ids = {"cc_1", "cc_2"}

    reader._consume_message(json.dumps({
        "t": "commands.catalog", "target": "organizer", "harness": "claude",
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


def test_compact_outlasts_gateway_120s_timeout_while_ordinary_commands_keep_15s(monkeypatch):
    clock = [1000.0]
    deliver_after = 121.0
    dispatched_at = 1000.0

    class _TimedReader(_CommandReader):
        def __init__(self, *, acked=False):
            super().__init__(result=None)
            self._acked = acked

        def command_acked(self, client_command_id):
            return self._acked

        def command_result(self, client_command_id):
            if clock[0] - dispatched_at >= deliver_after:
                return {"t": "command.done", "clientCommandId": client_command_id, "ok": True}
            return None

    async def fast_sleep(_delay):
        clock[0] += 1.0

    # Other loops and observer threads must not advance the simulated
    # delivery clock or see its reset between the two commands.
    monkeypatch.setattr(backend_module, "time", SimpleNamespace(**{**vars(time), "monotonic": lambda: clock[0]}))
    monkeypatch.setattr(backend_module, "asyncio", SimpleNamespace(**{**vars(asyncio), "sleep": fast_sleep}))

    # Compact returns immediately as pending and outlasts Gateway's 120s timeout
    # via non-blocking compact_status polls (125s budget).
    compact_reader = _TimedReader(acked=True)
    backend = _command_backend(monkeypatch, compact_reader)
    compact_args = NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer")
    submit = _run(backend.compact(compact_args, object()))
    assert submit.ok is True
    assert submit.status == "pending"
    assert submit.timeout_ms == 125_000
    assert submit.client_command_id

    poll_args = NexusCompactStatusArgs(
        name="organizer", agentId="a_organizer", sessionId="s_organizer", clientCommandId=submit.client_command_id
    )
    clock[0] = 1120.0  # 120s elapsed: still pending
    mid = _run(backend.compact_status(poll_args, object()))
    assert mid.status == "pending"

    clock[0] = 1121.0  # 121s elapsed: Gateway succeeds
    res = _run(backend.compact_status(poll_args, object()))
    assert res.ok is True
    assert res.status == "done"

    # Non-compact command still uses 15s, so a 121s delay times out at 15s without
    # claiming the gateway predates commands when command.ack arrived.
    clock[0] = dispatched_at
    model_reader = _TimedReader(acked=True)
    backend = _command_backend(monkeypatch, model_reader)
    with pytest.raises(backend_module.PluginCommandError) as err_info:
        _run(
            backend.command(
                NexusCommandArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer", command="model"),
                object(),
            )
        )
    assert "timed out after 15s" in str(err_info.value)
    assert "predate" not in str(err_info.value)


def test_compact_timeout_error_does_not_claim_gateway_predates_commands(monkeypatch):
    clock = [500.0]
    monkeypatch.setattr(backend_module.time, "monotonic", lambda: clock[0])

    reader = _CommandReader(result=None)
    backend = _command_backend(monkeypatch, reader)
    submit = _run(backend.compact(NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))
    assert submit.status == "pending"
    poll_args = NexusCompactStatusArgs(
        name="organizer", agentId="a_organizer", sessionId="s_organizer", clientCommandId=submit.client_command_id
    )
    assert _run(backend.compact_status(poll_args, object())).status == "pending"

    clock[0] = 625.0
    timed_out = _run(backend.compact_status(poll_args, object()))
    assert timed_out.ok is False
    assert timed_out.status == "uncertain"
    assert timed_out.client_command_id == submit.client_command_id
    assert timed_out.error is not None
    assert "timed out after 125s" in timed_out.error
    assert "predate" not in timed_out.error


def test_compact_late_scheduling_anchors_budget_to_actual_ws_dispatch_and_checks_live_ws(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(backend_module.time, "monotonic", lambda: clock[0])

    # 1. Refuses to dispatch when observe WS is not live/writable.
    offline_reader = _bare_observe_reader()
    offline_reader.live = False
    offline_reader._pending_command_ids = set()
    offline_reader._command_results = {}
    offline_reader._command_acks = {}
    offline_reader._command_dispatched_at = {}
    backend = _command_backend(monkeypatch, offline_reader)
    with pytest.raises(backend_module.PluginCommandError, match="not writable"):
        _run(backend.compact(NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))
    assert offline_reader._pending_command_ids == set()

    # 2. Anchors the 125s Gateway window to actual WS dispatch, not invoke/queue time.
    dispatched_at: dict[str, float] = {}
    settled: dict[str, dict[str, Any]] = {}

    class _WsDispatchReader(_CommandReader):
        def __init__(self):
            super().__init__(result=None)
            self.live = True
            self.cleared: list[str] = []

        def command_dispatched_at(self, client_command_id):
            return dispatched_at.get(client_command_id)

        def command_result(self, client_command_id):
            return settled.get(client_command_id)

        def clear_pending_command(self, client_command_id):
            self.cleared.append(client_command_id)

    ws_reader = _WsDispatchReader()
    backend = _command_backend(monkeypatch, ws_reader)
    submit = _run(backend.compact(NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))
    cid = submit.client_command_id
    poll_args = NexusCompactStatusArgs(
        name="organizer", agentId="a_organizer", sessionId="s_organizer", clientCommandId=cid
    )

    # Delayed 10s before actual WS send: timer has not started yet.
    clock[0] = 1010.0
    assert _run(backend.compact_status(poll_args, object())).status == "pending"
    dispatched_at[cid] = 1010.0

    # 121s after actual WS dispatch (131s since submit!): still within 125s budget.
    clock[0] = 1131.0
    assert _run(backend.compact_status(poll_args, object())).status == "pending"

    # Gateway finishes at 1132.0 (122s after WS dispatch): succeeds cleanly.
    clock[0] = 1132.0
    settled[cid] = {"t": "command.done", "clientCommandId": cid, "ok": True}
    done = _run(backend.compact_status(poll_args, object()))
    assert done.status == "done"

    # If Gateway still never answers by dispatched_at + 125s, clears pending & times out.
    clock[0] = 2000.0
    submit2 = _run(backend.compact(NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))
    cid2 = submit2.client_command_id
    dispatched_at[cid2] = 2005.0
    clock[0] = 2129.0  # 124s after dispatch -> still pending
    poll2 = NexusCompactStatusArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer", clientCommandId=cid2)
    assert _run(backend.compact_status(poll2, object())).status == "pending"
    clock[0] = 2130.0  # 125s after dispatch -> unconfirmed lost reply (never a clean rejection)
    timed_out2 = _run(backend.compact_status(poll2, object()))
    assert timed_out2.ok is False
    assert timed_out2.status == "uncertain"
    assert timed_out2.client_command_id == cid2
    assert timed_out2.error is not None
    assert "timed out after 125s" in timed_out2.error
    assert cid2 in ws_reader.cleared


def test_compact_surfaces_verbatim_daemon_error_from_command_done_and_negative_ack(monkeypatch):
    daemon_error = "headed_pre_entry_deferred: waiting for prompt confirmation"
    reader = _CommandReader(
        result={
            "t": "command.done",
            "ok": False,
            "error": daemon_error,
            "code": "upstream_error",
        }
    )
    backend = _command_backend(monkeypatch, reader)
    with pytest.raises(backend_module.PluginCommandError) as err_info:
        _run(backend.compact(NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"), object()))
    assert daemon_error in str(err_info.value)

    observe_reader = _bare_observe_reader()
    observe_reader._catalog = None
    observe_reader._command_results = {}
    observe_reader._command_acks = {}
    observe_reader._command_dispatched_at = {}
    observe_reader._pending_command_ids = {"cc_ack_ok", "cc_ack_fail"}
    observe_reader._consume_message(
        json.dumps(
            {
                "t": "command.ack",
                "clientCommandId": "cc_ack_ok",
                "ok": True,
                "message": "accepted",
                "detail": "queued",
            }
        )
    )
    assert observe_reader.command_acked("cc_ack_ok") is True
    assert observe_reader.command_result("cc_ack_ok") is None

    observe_reader._consume_message(
        json.dumps(
            {
                "t": "command.ack",
                "clientCommandId": "cc_ack_fail",
                "ok": False,
                "error": daemon_error,
            }
        )
    )
    assert observe_reader.command_result("cc_ack_fail")["error"] == daemon_error


def test_compact_10_held_lanes_zero_invoke_scheduler_starvation(monkeypatch):
    from lens import electron_bridge

    backend = NexusBackend(_CookieHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)

    readers: dict[str, Any] = {}
    for index in range(10):
        agent_id = f"a_lane_{index}"
        session_id = f"s_lane_{index}"
        reader = _bare_observe_reader()
        reader.name = f"lane-{index}"
        reader.expected_agent_id = agent_id
        reader.expected_session_id = session_id
        reader._catalog = None
        reader._command_acks = {}
        reader._command_results = {}
        reader._command_dispatched_at = {}
        reader._pending_command_ids = set()
        readers[session_id] = reader

    def ensure_reader(base_url, headers, name, expected_session_id=None, protocols=(), expected_agent_id=None):
        return readers[expected_session_id]

    monkeypatch.setattr(backend._observers, "ensure", ensure_reader)

    responses: list[dict[str, Any]] = []
    monkeypatch.setattr(electron_bridge, "write_line", responses.append)
    app_handle = electron_bridge.ElectronAppHandle()

    async def handler(message, app):
        command = message["command"]
        args = message["args"]
        if command == "nexus.compact":
            res = await backend.compact(NexusCompactArgs.model_validate(args), app)
            return {"type": "response", "id": message["id"], "ok": True, "result": res.model_dump(by_alias=True)}
        if command == "nexus.compact_status":
            res = await backend.compact_status(NexusCompactStatusArgs.model_validate(args), app)
            return {"type": "response", "id": message["id"], "ok": True, "result": res.model_dump(by_alias=True)}
        if command == "test.ordinary_ipc":
            return {"type": "response", "id": message["id"], "ok": True, "result": {"fast": True}}
        raise AssertionError(f"unexpected command {command}")

    async def exercise():
        scheduler = electron_bridge.InvokeScheduler(
            app_handle,
            max_concurrency=8,
            max_queue=64,
            timeout_seconds=1.0,
            handler=handler,
        )
        scheduler.start()
        try:
            # Submit 10 concurrent compacts (> max_concurrency=8) across 10 real ObserveReaders.
            for index in range(10):
                assert scheduler.submit({
                    "id": f"compact-{index}",
                    "command": "nexus.compact",
                    "args": {
                        "name": f"lane-{index}",
                        "agentId": f"a_lane_{index}",
                        "sessionId": f"s_lane_{index}",
                    },
                })
            # Ordinary IPC submitted behind 10 pending compacts completes immediately without starvation.
            assert scheduler.submit({"id": "ordinary-1", "command": "test.ordinary_ipc", "args": {}})
            deadline = asyncio.get_running_loop().time() + 1.0
            while len(responses) < 11 and asyncio.get_running_loop().time() < deadline:
                await asyncio.sleep(0.005)
            assert len(responses) == 11

            by_id = {r["id"]: r for r in responses}
            assert by_id["ordinary-1"]["ok"] is True
            assert by_id["ordinary-1"]["result"] == {"fast": True}

            # Feed provisional command.ack with benign metadata to all 10 ObserveReaders.
            cids: list[str] = []
            for index in range(10):
                res = by_id[f"compact-{index}"]["result"]
                assert res["status"] == "pending"
                cid = res["clientCommandId"]
                cids.append(cid)
                readers[f"s_lane_{index}"]._consume_message(
                    json.dumps({
                        "t": "command.ack",
                        "clientCommandId": cid,
                        "ok": True,
                        "message": "accepted",
                        "detail": "queued",
                    })
                )

            # Polling status while provisional ack is held returns pending without blocking workers.
            for index, cid in enumerate(cids):
                assert scheduler.submit({
                    "id": f"poll-pending-{index}",
                    "command": "nexus.compact_status",
                    "args": {
                        "name": f"lane-{index}",
                        "agentId": f"a_lane_{index}",
                        "sessionId": f"s_lane_{index}",
                        "clientCommandId": cid,
                    },
                })
            deadline = asyncio.get_running_loop().time() + 1.0
            while len(responses) < 21 and asyncio.get_running_loop().time() < deadline:
                await asyncio.sleep(0.005)
            by_id = {r["id"]: r for r in responses}
            for index in range(10):
                assert by_id[f"poll-pending-{index}"]["result"]["status"] == "pending"

            # Settle all 10 lanes with command.done and confirm completion.
            for index, cid in enumerate(cids):
                readers[f"s_lane_{index}"]._consume_message(
                    json.dumps({"t": "command.done", "clientCommandId": cid, "ok": True})
                )
                assert scheduler.submit({
                    "id": f"poll-done-{index}",
                    "command": "nexus.compact_status",
                    "args": {
                        "name": f"lane-{index}",
                        "agentId": f"a_lane_{index}",
                        "sessionId": f"s_lane_{index}",
                        "clientCommandId": cid,
                    },
                })
            deadline = asyncio.get_running_loop().time() + 1.0
            while len(responses) < 31 and asyncio.get_running_loop().time() < deadline:
                await asyncio.sleep(0.005)
            by_id = {r["id"]: r for r in responses}
            for index in range(10):
                assert by_id[f"poll-done-{index}"]["ok"] is True
                assert by_id[f"poll-done-{index}"]["result"]["status"] == "done"
        finally:
            await scheduler.close()

    _run(exercise())


def test_compact_pre_dispatch_cancel_and_reconnect_zero_late_writes(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    backend = _command_backend(monkeypatch, reader)

    async def exercise():
        sent: list[dict[str, Any]] = []

        class _Ws:
            async def send_json(self, payload):
                sent.append(payload)

        reader.live = True
        reader._ws_binding_ready = asyncio.Event()
        sender1 = asyncio.create_task(reader._send_inputs(_Ws(), require_binding=True))

        submit1 = await backend.compact(
            NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            object(),
        )
        cid1 = submit1.client_command_id
        assert submit1.status == "pending"
        await asyncio.sleep(0.02)
        assert sent == []

        # Pre-dispatch disconnect before any write attempt -> typed retriable refusal (never throws).
        reader.live = False
        sender1.cancel()
        await asyncio.gather(sender1, return_exceptions=True)
        pre_cancel_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer", agentId="a_organizer", sessionId="s_organizer", clientCommandId=cid1
            ),
            object(),
        )
        assert pre_cancel_res.ok is False
        assert pre_cancel_res.status == "refused"
        assert pre_cancel_res.client_command_id == cid1
        assert "disconnected" in (pre_cancel_res.error or "")
        assert cid1 not in reader._pending_command_ids
        assert cid1 in reader._cancelled_command_ids

        # Reconnect and retry with a fresh cid2 -> zero late writes of cid1.
        reader._requeue_pending_inputs()
        reader.live = True
        reader._consume_message(
            json.dumps({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"})
        )
        reader._ws_binding_ready.set()
        submit2 = await backend.compact(
            NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            object(),
        )
        cid2 = submit2.client_command_id
        assert cid2 != cid1
        reader._input_queue.put(None)
        await reader._send_inputs(_Ws(), require_binding=True)
        assert [frame["clientCommandId"] for frame in sent] == [cid2]

    _run(exercise())


def test_compact_attempted_write_lost_reply_returns_uncertain_with_original_correlation(monkeypatch):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    backend = _command_backend(monkeypatch, reader)

    async def exercise():
        class _FailSendWs:
            async def send_json(self, payload):
                raise RuntimeError("broken pipe during write")

        reader.live = True
        submit = await backend.compact(
            NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            object(),
        )
        cid = submit.client_command_id
        with pytest.raises(RuntimeError, match="broken pipe"):
            await reader._send_inputs(_FailSendWs(), require_binding=False)

        assert reader.command_write_attempted(cid) is True
        reader.live = False
        res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer", agentId="a_organizer", sessionId="s_organizer", clientCommandId=cid
            ),
            object(),
        )
        assert res.ok is False
        assert res.status == "uncertain"
        assert res.client_command_id == cid
        assert res.error is not None
        assert "disconnected" in res.error

    _run(exercise())


def test_compact_abandoned_ui_poll_backend_bounded_cleanup_and_weakref_release(monkeypatch):
    import gc
    import weakref

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    holder: dict[str, Any] = {}
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader.live = True
    holder["reader"] = reader
    reader_weak = weakref.ref(reader)

    backend = NexusBackend(_CookieHost())
    backend._compact_pending_expiry_s = 0.02

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(
        backend._observers,
        "ensure",
        lambda *_args, **_kwargs: holder["reader"],
    )

    async def exercise():
        submit = await backend.compact(
            NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            object(),
        )
        cid = submit.client_command_id
        assert cid in backend._compact_pending
        assert cid in reader._pending_command_ids

        # Abandon polling completely (zero compact_status calls!) -> backend expiry cleans up.
        await asyncio.sleep(0.06)
        assert cid not in backend._compact_pending
        assert cid not in reader._pending_command_ids
        assert cid in reader._cancelled_command_ids

        # Also prove _compact_pending does NOT pin ObserveReader even before expiry.
        submit2 = await backend.compact(
            NexusCompactArgs(name="organizer", agentId="a_organizer", sessionId="s_organizer"),
            object(),
        )
        assert submit2.client_command_id in backend._compact_pending

    _run(exercise())
    del reader
    holder.clear()
    gc.collect()
    assert reader_weak() is None
    backend.close()
    assert backend._compact_pending == {}


def test_compact_status_post_await_session_generation_check_rejects_prior_result_as_stale(monkeypatch):
    reader = _CommandReader(result={"t": "command.done", "ok": True})
    backend = _command_backend(monkeypatch, reader)

    async def exercise():
        entered = asyncio.Event()
        release = asyncio.Event()

        async def suspended_session_reader(*_args, **_kwargs):
            entered.set()
            await release.wait()
            return reader

        monkeypatch.setattr(backend, "_session_reader", suspended_session_reader)
        poll_task = asyncio.create_task(
            backend.compact_status(
                NexusCompactStatusArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    clientCommandId="prior-cid",
                ),
                object(),
            )
        )
        await entered.wait()
        # Mutate operator/session source generation while _session_reader is suspended.
        backend._session_source_generation = "replacement-generation"
        release.set()

        with pytest.raises(backend_module.PluginCommandError) as err_info:
            await poll_task
        assert err_info.value.kind == "stale"

        # Also verify pending entry path rejects as stale if mutated while suspended.
        backend._record_compact_pending(
            "pending-cid",
            reader=reader,
            submitted_at=time.monotonic(),
            agent_id="a_organizer",
            session_id="s_organizer",
            generation=backend._session_source_generation,
        )
        entered2 = asyncio.Event()
        release2 = asyncio.Event()

        async def suspended_session_reader2(*_args, **_kwargs):
            entered2.set()
            await release2.wait()
            return reader

        monkeypatch.setattr(backend, "_session_reader", suspended_session_reader2)
        poll_task2 = asyncio.create_task(
            backend.compact_status(
                NexusCompactStatusArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    clientCommandId="pending-cid",
                ),
                object(),
            )
        )
        await entered2.wait()
        backend._session_source_generation = "replacement-generation-2"
        release2.set()
        with pytest.raises(backend_module.PluginCommandError) as err_info2:
            await poll_task2
        assert err_info2.value.kind == "stale"

    _run(exercise())


@pytest.mark.parametrize(
    "reply_payload",
    [
        {
            "t": "command.done",
            "ok": False,
            "error": "command intent timed out after 120000ms",
            "code": "upstream_error",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "daemon IPC request timed out after 120000ms: req-1",
            "code": "upstream_error",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "gateway waiter exceeded budget",
            "code": "gateway_timeout",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "504 Gateway Timeout",
            "code": "upstream_error",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "upstream failure",
            "code": "upstream_error",
        },
    ],
)
def test_compact_gateway_120s_waiter_timeout_returns_uncertain_not_retriable(
    monkeypatch, reply_payload
):
    settled: dict[str, dict[str, Any]] = {}

    class _PollResultReader(_CommandReader):
        def command_result(self, client_command_id):
            row = settled.get(client_command_id)
            return dict(row) if row is not None else None

    reader = _PollResultReader(result=None)
    backend = _command_backend(monkeypatch, reader)
    submit = _run(
        backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-gw-timeout",
            ),
            object(),
        )
    )
    assert submit.status == "pending"
    assert submit.client_command_id == "cid-gw-timeout"

    settled["cid-gw-timeout"] = {
        **reply_payload,
        "clientCommandId": "cid-gw-timeout",
    }
    res = _run(
        backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-gw-timeout",
            ),
            object(),
        )
    )
    assert res.ok is False
    assert res.status == "uncertain"
    assert res.client_command_id == "cid-gw-timeout"
    assert reply_payload["error"] in (res.error or "")

    # Even after pending is popped, subsequent recovery polls stay uncertain, never retriable.
    res_again = _run(
        backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-gw-timeout",
            ),
            object(),
        )
    )
    assert res_again.status == "uncertain"
    assert res_again.client_command_id == "cid-gw-timeout"


@pytest.mark.parametrize(
    "refusal_payload",
    [
        {
            "t": "command.done",
            "ok": False,
            "error": "headed_pre_entry_deferred: waiting for prompt confirmation",
            "code": "upstream_error",
        },
        {
            "t": "command.err",
            "error": "unknown command: compact",
            "code": "unknown_command",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "invalid arguments",
            "code": "invalid_args",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "unauthorized",
            "code": "unauthorized",
        },
        {
            "t": "command.done",
            "ok": False,
            "error": "session_not_found: s_organizer",
            "code": "upstream_error",
        },
    ],
)
def test_compact_affirmative_terminal_refusal_returns_refused_on_recovery_poll(
    monkeypatch, refusal_payload
):
    reader = _CommandReader(result=refusal_payload)
    backend = _command_backend(monkeypatch, reader)
    with pytest.raises(backend_module.PluginCommandError) as err_info:
        _run(
            backend.compact(
                NexusCompactArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    clientCommandId="cid-refusal",
                ),
                object(),
            )
        )
    assert refusal_payload["error"] in str(err_info.value)

    recovery = _run(
        backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-refusal",
            ),
            object(),
        )
    )
    assert recovery.ok is False
    assert recovery.status == "refused"
    assert recovery.client_command_id == "cid-refusal"


def test_compact_external_disposition_survives_release_buffers_replacement_and_expiry_while_missing_fails_closed(
    monkeypatch,
):
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader1 = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader1.live = True
    reader2 = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )
    reader2.live = True
    holder: dict[str, Any] = {"reader": reader1}

    backend = NexusBackend(_CookieHost())
    backend._compact_pending_expiry_s = 0.02

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(
        backend._observers,
        "ensure",
        lambda *_args, **_kwargs: holder["reader"],
    )

    async def exercise():
        class _AcceptWs:
            async def send_json(self, _payload):
                pass

        # 1. Write attempted via real _send_inputs -> external disposition becomes "attempted".
        submit_attempted = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-write-released",
            ),
            object(),
        )
        assert submit_attempted.status == "pending"
        reader1._input_queue.put(None)
        await reader1._send_inputs(_AcceptWs(), require_binding=False)
        assert backend._compact_dispositions["cid-write-released"]["state"] == "attempted"

        # Clear reader-internal buffers, replace reader, and expire backend pending before polling!
        reader1.release_buffers()
        holder["reader"] = reader2
        await asyncio.sleep(0.05)
        assert "cid-write-released" not in backend._compact_pending
        assert backend._compact_dispositions["cid-write-released"]["state"] == "uncertain"

        res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-write-released",
            ),
            object(),
        )
        assert res.ok is False
        assert res.status == "uncertain"
        assert res.client_command_id == "cid-write-released"

        # 2. Missing / evicted clientCommandId with zero disposition fails closed as uncertain.
        missing = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-evicted-missing",
            ),
            object(),
        )
        assert missing.ok is False
        assert missing.status == "uncertain"
        assert missing.client_command_id == "cid-evicted-missing"

        # 3. Contrast: pre-dispatch expiry (zero write attempted, cleanly cancelled from _input_queue)
        # records "unsubmitted" -> safely retriable ("refused").
        submit_pre = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-pre-expire",
            ),
            object(),
        )
        assert submit_pre.status == "pending"
        await asyncio.sleep(0.05)
        assert "cid-pre-expire" not in backend._compact_pending
        assert backend._compact_dispositions["cid-pre-expire"]["state"] == "unsubmitted"

        pre_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                clientCommandId="cid-pre-expire",
            ),
            object(),
        )
        assert pre_res.ok is False
        assert pre_res.status == "refused"
        assert pre_res.client_command_id == "cid-pre-expire"

    _run(exercise())
    backend.close()


def test_compact_terminal_persisted_across_reader_eviction_before_first_status_and_node_verified(
    monkeypatch,
):
    import gc

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    def _make_reader(node: str | None = None) -> ObserveReader:
        r = ObserveReader(
            "http://localhost:19999",
            {},
            "organizer",
            expected_agent_id="a_organizer",
            expected_session_id="s_organizer",
        )
        r.live = True
        if node is not None:
            r.expected_node = node
        return r

    # Local ObserveReader sessions use node=None (non-empty peer nodes route via
    # remote HTTP POST /api/conversation/compact, covered in test_remote_agent_lifecycle.py).
    # Cross-scope polls with node="node-b" still assert expected_node verification.
    active_reader = [_make_reader()]
    backend = _command_backend(monkeypatch, active_reader[0])

    async def _dynamic_session_reader(*args, **kwargs):
        return active_reader[0]

    monkeypatch.setattr(backend, "_session_reader", _dynamic_session_reader)

    async def exercise():
        # 1. command.done(ok=True) received on ObserveReader -> reader evicted & GC'd
        #    BEFORE the first compact_status poll -> persisted terminal returns status="done".
        submit_done = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-evict-done",
            ),
            object(),
        )
        assert submit_done.status == "pending"
        active_reader[0]._consume_message(
            json.dumps(
                {
                    "t": "command.done",
                    "ok": True,
                    "sessionId": "s_organizer",
                    "clientCommandId": "cid-evict-done",
                }
            )
        )
        # Evict and drop the reader completely before any status poll runs.
        evicted_reader = active_reader[0]
        evicted_reader.live = False
        evicted_reader.release_buffers()
        active_reader[0] = _make_reader()
        del evicted_reader
        gc.collect()

        # Mismatched expected node MUST be refused before returning saved terminal result.
        with pytest.raises(backend_module.PluginCommandError, match="switched operator"):
            await backend.compact_status(
                NexusCompactStatusArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    expectedGatewayUrl="http://localhost:19999",
                    node="node-b",
                    clientCommandId="cid-evict-done",
                ),
                object(),
            )
        with pytest.raises(backend_module.PluginCommandError, match="switched operator"):
            await backend.compact_status(
                NexusCompactStatusArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    expectedGatewayUrl="http://localhost:29999",
                    clientCommandId="cid-evict-done",
                ),
                object(),
            )

        # Matching node recovers the exact correlated terminal "done" despite eviction.
        done_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-evict-done",
            ),
            object(),
        )
        assert done_res.ok is True
        assert done_res.status == "done"
        assert done_res.client_command_id == "cid-evict-done"

        # 2. Affirmative refusal command.done(ok=False) -> reader evicted -> returns status="refused".
        submit_ref = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-evict-refused",
            ),
            object(),
        )
        assert submit_ref.status == "pending"
        active_reader[0]._consume_message(
            json.dumps(
                {
                    "t": "command.done",
                    "ok": False,
                    "sessionId": "s_organizer",
                    "clientCommandId": "cid-evict-refused",
                    "error": "unsupported slash command /compact",
                }
            )
        )
        evicted2 = active_reader[0]
        evicted2.live = False
        evicted2.release_buffers()
        active_reader[0] = _make_reader()
        del evicted2
        gc.collect()

        ref_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-evict-refused",
            ),
            object(),
        )
        assert ref_res.ok is False
        assert ref_res.status == "refused"
        assert "unsupported slash command /compact" in (ref_res.error or "")

        # 3. Pending entry refuses mismatched node WITHOUT removing the real owner's pending entry or timer.
        submit_pending = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-pending-node",
            ),
            object(),
        )
        assert submit_pending.status == "pending"
        pending_entry_before = backend._compact_pending.get("cid-pending-node")
        assert pending_entry_before is not None
        timer_before = pending_entry_before.get("timer")
        with pytest.raises(backend_module.PluginCommandError, match="switched operator"):
            await backend.compact_status(
                NexusCompactStatusArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    expectedGatewayUrl="http://localhost:19999",
                    node="node-b",
                    clientCommandId="cid-pending-node",
                ),
                object(),
            )
        # Real owner's pending entry and expiry timer must remain intact after wrong-node poll.
        assert backend._compact_pending.get("cid-pending-node") is pending_entry_before
        if timer_before is not None:
            assert not timer_before.cancelled()
        owner_pending_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-pending-node",
            ),
            object(),
        )
        assert owner_pending_res.ok is True
        assert owner_pending_res.status == "pending"

        # 3b. In-flight terminal publication keeps reader non-evictable until backend persists result.
        import threading

        active_reader[0] = _make_reader()
        entered_publish = threading.Event()
        release_publish = threading.Event()
        orig_record_terminal = backend._record_compact_terminal_result

        def _slow_record_terminal(cid, ev, **kwargs):
            if cid == "cid-inflight-publish":
                entered_publish.set()
                release_publish.wait(timeout=2.0)
            return orig_record_terminal(cid, ev, **kwargs)

        monkeypatch.setattr(backend, "_record_compact_terminal_result", _slow_record_terminal)
        submit_pub = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-inflight-publish",
            ),
            object(),
        )
        assert submit_pub.status == "pending"
        pub_reader = active_reader[0]
        pub_reader._parked = True
        pub_reader.turn_active = False
        consumer = threading.Thread(
            target=pub_reader._consume_message,
            args=(
                json.dumps(
                    {
                        "t": "command.done",
                        "ok": True,
                        "sessionId": "s_organizer",
                        "clientCommandId": "cid-inflight-publish",
                    }
                ),
            ),
        )
        consumer.start()
        assert entered_publish.wait(timeout=2.0)
        # While publication to backend is still in flight, reader MUST stay pinned (not evictable).
        assert pub_reader.has_pending_work() is True
        assert pub_reader.is_evictable() is False
        release_publish.set()
        consumer.join(timeout=2.0)
        assert not consumer.is_alive()
        # Once publication finishes, reader becomes evictable AND first status poll after eviction recovers "done".
        assert pub_reader.has_pending_work() is False
        assert pub_reader.is_evictable() is True
        pub_reader.live = False
        pub_reader.release_buffers()
        active_reader[0] = _make_reader()
        del pub_reader
        gc.collect()
        pub_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-inflight-publish",
            ),
            object(),
        )
        assert pub_res.ok is True
        assert pub_res.status == "done"
        monkeypatch.setattr(backend, "_record_compact_terminal_result", orig_record_terminal)

        # 3c. Same-generation credential rotation while terminal publish callback is held:
        #     invalidate_source() stops the reader and calls release_buffers(), yet
        #     compact_status polling BEFORE the callback returns MUST still recover the
        #     exact terminal result instead of degrading to "uncertain", and cleanup runs
        #     once the callback finishes.
        rot_reader = _make_reader()
        active_reader[0] = rot_reader
        backend._observers._readers[("http://localhost:19999", "a_organizer", "s_organizer")] = rot_reader
        backend._control_scope = ("http://localhost:19999", "local")
        rot_entered = threading.Event()
        rot_release = threading.Event()

        def _hold_rot_publish(*args, **kwargs):
            rot_entered.set()
            assert rot_release.wait(timeout=3.0)
            return orig_record_terminal(*args, **kwargs)

        monkeypatch.setattr(backend, "_record_compact_terminal_result", _hold_rot_publish)
        submit_rot = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-cred-rotate-publish",
            ),
            object(),
        )
        assert submit_rot.status == "pending"
        rot_consumer = threading.Thread(
            target=rot_reader._consume_message,
            args=(
                json.dumps(
                    {
                        "t": "command.done",
                        "ok": True,
                        "sessionId": "s_organizer",
                        "clientCommandId": "cid-cred-rotate-publish",
                    }
                ),
            ),
        )
        rot_consumer.start()
        assert rot_entered.wait(timeout=2.0)

        # Rotate same-generation credentials BEFORE callback finishes:
        # _invalidate_session_sources(retire_control=False) keeps generation intact
        # while calling _observers.invalidate_source(...) -> stop() + release_buffers().
        gen_before_rotate = backend._session_source_generation
        backend._invalidate_session_sources(retire_control=False)
        assert backend._session_source_generation == gen_before_rotate
        assert getattr(rot_reader, "_buffers_released", False) is True
        # Fresh replacement reader is active for the rotated token.
        active_reader[0] = _make_reader()

        # Poll BEFORE callback returns: must still recover exact "done" (NOT "uncertain").
        rot_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-cred-rotate-publish",
            ),
            object(),
        )
        assert rot_res.ok is True
        assert rot_res.status == "done"

        # Release callback and verify zero retained result / publishing state.
        rot_release.set()
        rot_consumer.join(timeout=2.0)
        assert not rot_consumer.is_alive()
        assert rot_reader.command_result("cid-cred-rotate-publish") is None
        assert rot_reader.has_pending_work() is False
        monkeypatch.setattr(backend, "_record_compact_terminal_result", orig_record_terminal)

        # 3d. Post-expiry callback barrier race (both done and refused controls):
        #     after pending expires (`pending is None`), if the terminal callback saves
        #     done/refused into `_compact_dispositions` and removes the old reader's
        #     command_result BETWEEN the initial saved-disposition lookup and the
        #     `disp_reader.command_result(cid)` read, `compact_status` MUST recheck the
        #     scoped terminal disposition and return "done"/"refused" (never "uncertain"),
        #     while still rejecting cross-scope polls as stale.
        for race_cid, wire_frame, expected_ok, expected_status in (
            (
                "cid-post-expiry-race-done",
                {
                    "t": "command.done",
                    "ok": True,
                    "sessionId": "s_organizer",
                    "clientCommandId": "cid-post-expiry-race-done",
                },
                True,
                "done",
            ),
            (
                "cid-post-expiry-race-refused",
                {
                    "t": "command.err",
                    "error": "agent refused /compact",
                    "sessionId": "s_organizer",
                    "clientCommandId": "cid-post-expiry-race-refused",
                },
                False,
                "refused",
            ),
        ):
            race_reader = _make_reader()
            active_reader[0] = race_reader
            race_entered = threading.Event()
            race_release = threading.Event()

            def _hold_race_publish(*args, **kwargs):
                race_entered.set()
                assert race_release.wait(timeout=3.0)
                return orig_record_terminal(*args, **kwargs)

            monkeypatch.setattr(backend, "_record_compact_terminal_result", _hold_race_publish)
            submit_race = await backend.compact(
                NexusCompactArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    expectedGatewayUrl="http://localhost:19999",
                    clientCommandId=race_cid,
                ),
                object(),
            )
            assert submit_race.status == "pending"
            race_consumer = threading.Thread(
                target=race_reader._consume_message,
                args=(json.dumps(wire_frame),),
            )
            race_consumer.start()
            assert race_entered.wait(timeout=2.0)

            # Expire pending and release buffers while the callback is still held,
            # and switch active_reader to a fresh replacement reader so `pending is None`
            # and `reader.command_result(race_cid)` is None.
            backend._pop_compact_pending(race_cid)
            race_reader.release_buffers()
            active_reader[0] = _make_reader()

            # Trigger the exact race window: AFTER the initial `_saved_disposition_result()`
            # saw non-terminal state, release the callback right before `disp_reader.command_result`
            # reads so the callback writes done/refused AND pops `race_cid` from `race_reader`.
            orig_cmd_result = race_reader.command_result

            def _raced_command_result(cid: str):
                if cid == race_cid:
                    race_release.set()
                    race_consumer.join(timeout=2.0)
                    assert not race_consumer.is_alive()
                return orig_cmd_result(cid)

            monkeypatch.setattr(race_reader, "command_result", _raced_command_result)
            race_res = await backend.compact_status(
                NexusCompactStatusArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    expectedGatewayUrl="http://localhost:19999",
                    clientCommandId=race_cid,
                ),
                object(),
            )
            assert race_res.ok is expected_ok
            assert race_res.status == expected_status
            assert orig_cmd_result(race_cid) is None
            # Cross-scope poll against the persisted terminal disposition still fails stale.
            with pytest.raises(backend_module.PluginCommandError) as wrong_scope_err:
                await backend.compact_status(
                    NexusCompactStatusArgs(
                        name="organizer",
                        agentId="a_organizer",
                        sessionId="s_organizer",
                        expectedGatewayUrl="http://localhost:19999",
                        node="node-b",
                        clientCommandId=race_cid,
                    ),
                    object(),
                )
            assert wrong_scope_err.value.kind == "stale"
            monkeypatch.setattr(backend, "_record_compact_terminal_result", orig_record_terminal)

        # 4. Pre-dispatch queue timeout returns typed status="refused" (never throws).
        monkeypatch.setattr(backend_module, "_SESSION_COMMAND_TIMEOUT_S", 0.01)
        active_reader[0]._ws_binding_ready = asyncio.Event()
        submit_qto = await backend.compact(
            NexusCompactArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-pre-queue-timeout",
            ),
            object(),
        )
        assert submit_qto.status == "pending"
        await asyncio.sleep(0.03)
        qto_res = await backend.compact_status(
            NexusCompactStatusArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_organizer",
                expectedGatewayUrl="http://localhost:19999",
                clientCommandId="cid-pre-queue-timeout",
            ),
            object(),
        )
        assert qto_res.ok is False
        assert qto_res.status == "refused"
        assert "could not be dispatched" in (qto_res.error or "")

    _run(exercise())
    backend.close()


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


def test_delete_thread_forwards_expected_thread_id_query_param(monkeypatch):
    backend = _backend(monkeypatch)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.raw_path.decode()
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.delete_thread(
            NexusDeleteThreadArgs(name="smoke thread", expectedThreadId="th_abc_123"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "DELETE",
        "path": "/api/v1/threads/smoke%20thread?expectedThreadId=th_abc_123",
    }


def test_threads_exposes_durable_thread_id(monkeypatch):
    backend = _backend(monkeypatch)

    def handler(request):
        assert request.url.path == "/api/v1/threads"
        return httpx.Response(
            200,
            json={
                "threads": [
                    {
                        "name": "sprint-sync",
                        "threadId": "th_sprint_1",
                        "members": ["aide"],
                        "lastAt": 1000,
                    }
                ]
            },
        )

    _mock_async_client(monkeypatch, handler)
    result = _run(backend.threads(NexusEmptyArgs(), object()))
    dumped = result.model_dump(by_alias=True)
    assert dumped["threads"] == [
        {
            "name": "sprint-sync",
            "threadId": "th_sprint_1",
            "members": ["aide"],
            "lastAt": 1000,
        }
    ]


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
            NexusThreadMemberArgs(name="smoke thread", member="lookout"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "POST",
        "path": "/api/v1/threads/smoke%20thread/members",
        "body": {"member": "lookout"},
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
            NexusThreadMemberArgs(name="smoke thread", member="lookout"),
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen == {
        "method": "DELETE",
        "path": "/api/v1/threads/smoke%20thread/members/lookout",
    }


def test_agent_lifecycle_uses_delete_agent_route(monkeypatch):
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        seen.append((request.method, request.url.path, request.url.query.decode()))
        status = {"kill=1": "removed", "evict=1": "evicted", "delete=1": "deleted"}
        return httpx.Response(200, json={"name": "integrator", "status": status[request.url.query.decode()]})

    _mock_async_client(monkeypatch, handler)
    for verb in ("kill_agent", "evict_agent", "delete_agent"):
        result = _run(
            getattr(backend, verb)(
                NexusAgentLifecycleArgs(name="integrator"),
                object(),
            )
        )
        assert result.model_dump()["ok"] is True

    assert seen == [
        ("DELETE", "/api/v1/agents/integrator", "kill=1"),
        ("DELETE", "/api/v1/agents/integrator", "evict=1"),
        ("DELETE", "/api/v1/agents/integrator", "delete=1"),
    ]

@pytest.mark.parametrize("action", ["kill_agent", "evict_agent", "delete_agent"])
@pytest.mark.parametrize("http_status,payload,kind,message", [
    (200, {"status": "not_found"}, "user", "That agent no longer exists"),
    (404, {"error": "agent absent"}, "user", "That agent no longer exists"),
    (403, {"error": "scope required"}, "upstream", "scope required"),
    (503, {"error": "daemon unavailable"}, "upstream", "daemon unavailable"),
    (200, {"status": "unknown"}, "upstream", "invalid agent lifecycle result"),
    (200, {"status": []}, "upstream", "invalid agent lifecycle result"),
    (200, {"ok": True}, "upstream", "invalid agent lifecycle result"),
    (200, None, "upstream", "invalid agent lifecycle result"),
])
def test_agent_lifecycle_refuses_unsuccessful_result_once(monkeypatch, action, http_status, payload, kind, message):
    backend = _backend(monkeypatch)
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(http_status, json=payload)

    _mock_async_client(monkeypatch, handler)
    with pytest.raises(backend_module.PluginCommandError, match=message) as excinfo:
        _run(getattr(backend, action)(NexusAgentLifecycleArgs(name="a_missing"), object()))
    assert excinfo.value.kind == kind
    assert len(requests) == 1


def test_delete_missing_gateway_route_is_not_an_agent_absence(monkeypatch):
    backend = _backend(monkeypatch)

    def handler(request):
        return httpx.Response(
            404,
            json={"error": {"code": "not_found", "message": f"no route for DELETE {request.url.path}"}},
        )

    _mock_async_client(monkeypatch, handler)
    with pytest.raises(backend_module.PluginCommandError) as error:
        _run(backend.delete_agent(NexusAgentLifecycleArgs(name="a_integrator"), object()))
    assert "no route" in str(error.value)
    assert str(error.value) != "That agent no longer exists"


def test_delete_agent_refuses_gateway_and_operator_fence_mismatch_before_http(monkeypatch):
    backend = _backend(monkeypatch)
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"status": "deleted"})

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(backend_module.PluginCommandError, match="captured gateway"):
        _run(
            backend.delete_agent(
                NexusAgentLifecycleArgs(
                    name="a_integrator",
                    expectedGatewayUrl="http://other-gateway:19999",
                ),
                object(),
            )
        )
    assert requests == []

    monkeypatch.setattr(backend, "_channel_history_identity", lambda _gw: ("courier", "default"))
    with pytest.raises(backend_module.PluginCommandError, match="operator changed"):
        _run(
            backend.delete_agent(
                NexusAgentLifecycleArgs(
                    name="a_integrator",
                    expectedGatewayUrl="http://localhost:19999",
                    expectedOperator={"localOperatorName": "overseer", "localOperatorProject": "default"},
                ),
                object(),
            )
        )
    assert requests == []

    monkeypatch.setattr(backend, "_channel_history_identity", lambda _gw: ("overseer", "default"))
    result = _run(
        backend.delete_agent(
            NexusAgentLifecycleArgs(
                name="a_integrator",
                expectedGatewayUrl="http://localhost:19999",
                expectedOperator={"localOperatorName": "overseer", "localOperatorProject": "default"},
            ),
            object(),
        )
    )
    assert result.ok is True
    assert len(requests) == 1


def test_delete_agent_rejects_stale_source_generation_during_and_after_same_gateway_login(monkeypatch):
    from pydantic import ValidationError
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    with pytest.raises(ValidationError, match="expectedGatewayUrl"):
        NexusAgentLifecycleArgs(name="a_integrator", expectedSourceGeneration="gen-1")

    storage = _PairStorage(
        humanCookie="old_cookie",
        csrfToken="old_csrf",
        authGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)
    delete_requests = []

    async def exercise():
        whoami_entered = asyncio.Event()
        release_whoami = asyncio.Event()

        def handler(request):
            if request.url.path == "/api/v1/health":
                return httpx.Response(200, json={"ok": True})
            if request.url.path == "/api/v1/capabilities":
                return httpx.Response(200, json={"version": 3})
            if request.url.path == "/api/login":
                return httpx.Response(
                    200,
                    headers=[
                        ("set-cookie", "nexus_human=new_cookie; Path=/"),
                        ("set-cookie", "nexus_csrf=new_csrf; Path=/"),
                    ],
                    json={"ok": True},
                )
            if request.url.path == "/api/v1/whoami":
                if "nexus_human=new_cookie" in request.headers.get("cookie", ""):
                    whoami_entered.set()
                return httpx.Response(200, json={"name": "new-human"})
            if request.method == "DELETE" and request.url.path == "/api/v1/agents/a_integrator":
                delete_requests.append(request)
                return httpx.Response(200, json={"status": "deleted"})
            return httpx.Response(404, json={})

        _mock_async_client(monkeypatch, handler)

        before_status = await backend.status(NexusEmptyArgs(), object())
        old_generation = before_status.source_generation
        assert old_generation

        # Wrap backend._get so we can pause right after cookie install inside login(),
        # while /api/v1/whoami is still pending.
        original_get = backend._get

        async def gated_get(path, *args, **kwargs):
            if path == "/api/v1/whoami":
                whoami_entered.set()
                await release_whoami.wait()
            return await original_get(path, *args, **kwargs)

        monkeypatch.setattr(backend, "_get", gated_get)

        login_task = asyncio.create_task(
            backend.login(NexusLoginArgs(name="new-human", password="pw"), object())
        )
        await whoami_entered.wait()
        assert storage.get("humanCookie") == "new_cookie"
        assert storage.get("csrfToken") == "new_csrf"

        with pytest.raises(backend_module.PluginCommandError):
            await backend.delete_agent(
                NexusAgentLifecycleArgs(
                    name="a_integrator",
                    expectedGatewayUrl="http://localhost:19999",
                    expectedSourceGeneration=old_generation,
                ),
                object(),
            )
        assert delete_requests == []

        release_whoami.set()
        login_result = await login_task
        assert login_result.source_generation != old_generation

        with pytest.raises(backend_module.PluginCommandError, match="scope changed"):
            await backend.delete_agent(
                NexusAgentLifecycleArgs(
                    name="a_integrator",
                    expectedGatewayUrl="http://localhost:19999",
                    expectedSourceGeneration=old_generation,
                ),
                object(),
            )
        assert delete_requests == []

        after_status = await backend.status(NexusEmptyArgs(), object())
        assert after_status.source_generation == login_result.source_generation
        result = await backend.delete_agent(
            NexusAgentLifecycleArgs(
                name="a_integrator",
                expectedGatewayUrl="http://localhost:19999",
                expectedSourceGeneration=after_status.source_generation,
            ),
            object(),
        )
        assert result.ok is True
        assert len(delete_requests) == 1
        assert delete_requests[0].headers["x-nexus-csrf"] == "new_csrf"

    _run(exercise())


def test_delete_agent_rechecks_lifecycle_generation_and_login_at_http_dispatch_boundary(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusLoginArgs

    storage = _PairStorage(
        humanCookie="old_cookie",
        csrfToken="old_csrf",
        authGatewayUrl="http://localhost:19999",
    )
    backend = _csrf_backend(monkeypatch, storage)
    delete_requests = []

    async def exercise():
        login_post_entered = asyncio.Event()
        release_login_post = asyncio.Event()

        def handler(request):
            if request.url.path == "/api/v1/health":
                return httpx.Response(200, json={"ok": True})
            if request.url.path == "/api/v1/capabilities":
                return httpx.Response(200, json={"version": 3})
            if request.url.path == "/api/login":
                return httpx.Response(
                    200,
                    headers=[
                        ("set-cookie", "nexus_human=new_cookie; Path=/"),
                        ("set-cookie", "nexus_csrf=new_csrf; Path=/"),
                    ],
                    json={"ok": True},
                )
            if request.url.path == "/api/v1/whoami":
                return httpx.Response(200, json={"name": "new-human"})
            if request.method == "DELETE" and request.url.path == "/api/v1/agents/a_integrator":
                delete_requests.append(request)
                return httpx.Response(200, json={"status": "deleted"})
            return httpx.Response(404, json={})

        real_async_client = backend_module.httpx.AsyncClient

        class _AsyncTransport(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                if request.url.path == "/api/login":
                    login_post_entered.set()
                    await release_login_post.wait()
                return handler(request)

        def factory(**kwargs):
            kwargs["transport"] = _AsyncTransport()
            return real_async_client(**kwargs)

        monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)

        before_status = await backend.status(NexusEmptyArgs(), object())
        old_generation = before_status.source_generation
        assert old_generation

        original_client = backend._client
        client_calls = 0
        login_task = None

        async def racing_client():
            nonlocal client_calls, login_task
            client_calls += 1
            client, url = await original_client()
            # Trigger login during _delete_json's await _client() — AFTER
            # _agent_lifecycle's pre-check and _captured_source passed, and
            # BEFORE replacement cookies/CSRF are installed in storage.
            if client_calls == 1:
                login_task = asyncio.create_task(
                    backend.login(NexusLoginArgs(name="new-human", password="pw"), object())
                )
                await login_post_entered.wait()
            return client, url

        monkeypatch.setattr(backend, "_client", racing_client)

        with pytest.raises(backend_module.PluginCommandError, match="Sign-in is in progress"):
            await backend.delete_agent(
                NexusAgentLifecycleArgs(
                    name="a_integrator",
                    expectedGatewayUrl="http://localhost:19999",
                    expectedSourceGeneration=old_generation,
                ),
                object(),
            )
        # Headers/cookies were still unchanged at the time login began, yet
        # zero HTTP DELETE was dispatched.
        assert storage.get("humanCookie") == "old_cookie"
        assert storage.get("csrfToken") == "old_csrf"
        assert delete_requests == []

        release_login_post.set()
        assert login_task is not None
        login_result = await login_task
        assert login_result.source_generation != old_generation

        # Even if a same-Gateway login completes while _delete_json awaits _client(),
        # the dispatch-boundary guard rejects the rotated sourceGeneration before DELETE.
        monkeypatch.setattr(backend, "_client", original_client)
        with pytest.raises(backend_module.PluginCommandError, match="scope changed"):
            await backend.delete_agent(
                NexusAgentLifecycleArgs(
                    name="a_integrator",
                    expectedGatewayUrl="http://localhost:19999",
                    expectedSourceGeneration=old_generation,
                ),
                object(),
            )
        assert delete_requests == []

    _run(exercise())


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
        def space(self, slug):
            raise AssertionError("Nexus must not access a local recording space")

        @property
        def pact(self):
            raise AssertionError("Nexus must not acquire a local PACT engine")

    backend = NexusBackend(_AttachHost())

    async def resolve_gateway():
        return "http://localhost:19999", "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda url, app_handle: None)
    backend._observers = _FakeObservers()
    return backend


def test_members_does_not_autoattach_local_recording_observers(monkeypatch, tmp_path):
    """Gateway owns recording independently of Lens roster reads."""
    backend = _cookie_backend(monkeypatch, tmp_path)

    def handler(request):
        if request.url.path == "/api/v1/members":
            return httpx.Response(
                200,
                json=[
                    _member_row("aesop", "agent"),
                    _member_row("Overseer", "human"),
                    _member_row("cashier", "agent", presence="offline", agent="opencode"),
                ],
            )
        if request.url.path == "/api/v1/agents/aesop/metadata":
            return httpx.Response(200, json={
                "metadata": {"lens": {"project": "runtime", "role": "reviewer"}}
            })
        if request.url.path == "/api/v1/agents/cashier/metadata":
            return httpx.Response(200, json={"metadata": {}})
        raise AssertionError(request.url.path)

    _mock_async_client(monkeypatch, handler)

    async def scenario():
        result = await backend.members(NexusEmptyArgs(), app_handle=object())
        await asyncio.sleep(0.05)  # expose any unintended background attachment
        return result

    result = _run(scenario())

    assert [m.name for m in result.members] == ["aesop", "Overseer", "cashier"]
    assert result.members[0].project == "runtime"
    assert result.members[0].role == "reviewer"
    assert result.members[1].project is None
    assert result.members[1].role is None
    assert backend._observers.ensured == []


def test_members_treats_dotted_local_agent_as_an_agent(monkeypatch, tmp_path):
    backend = _cookie_backend(monkeypatch, tmp_path)

    def handler(request):
        if request.url.path == "/api/v1/members":
            return httpx.Response(
                200,
                json=[
                    {
                        **_member_row("courier", "local.agent"),
                        "agentId": "a_courier",
                    }
                ],
            )
        if request.url.path == "/api/v1/agents/a_courier/metadata":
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
    assert backend._observers.ensured == []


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


def test_standalone_archived_artifact_reader_reads_an_explicit_fixture(tmp_path):
    """Archived helper coverage, not a Lens backend recording path."""
    import pactree
    import pactree.components
    import pactree.context.base

    from lens_nexus_plugin.pact.pact_recorder import PactRecorder
    from lens_nexus_plugin.pact.artifact_reader import session_artifact_groups_streamed

    space = tmp_path / "spaces" / "sessions"
    space.mkdir(parents=True)
    recorder = PactRecorder(sessions_root=space, engine=pactree)
    try:
        recorder.record(
            "cashier",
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

    result = _run(session_artifact_groups_streamed(space, "cashier"))
    assert result["session_id"] == "cashier"
    assert result["total"] == 1
    group = result["groups"][0]
    assert group["label"] == "LATEST"
    assert group["artifacts"][0]["name"] == "x.md"
    assert group["artifacts"][0]["created_at_ms"] == 1_700_000_111_000


@pytest.mark.parametrize("failure", ["Nexus recording continuity unavailable: stale_cursor", None])
def test_session_transcript_returns_gateway_page_with_independent_recording_warning(monkeypatch, tmp_path, failure):
    from lens_nexus_plugin import gateway_recording

    backend = _backend(monkeypatch)
    async def recording_credentials(_scope, is_current):
        assert await is_current()
        return SimpleNamespace(access_token="isolated-read-token")
    monkeypatch.setattr(backend._recording_auth, "acquire", recording_credentials)
    page = {"events": [{"id": "saved-1", "text": "already committed"}],
            "total": 1, "has_before": True,
            "cursors": {"before": {"row_id": "saved-1", "seq": 7}}}
    reads = []

    async def read(binding, bearer, **options):
        reads.append((binding, bearer, options))
        return {**page, "recording_warning": failure}

    monkeypatch.setattr(gateway_recording, "read_history", read)
    result = _run(backend.session_transcript(NexusSessionTranscriptArgs(
        name="Courier", direction="after", anchor_row_id="previous", anchor_seq=6, limit=2,
        agentId="a_courier", sessionId="s_courier", expectedGatewayUrl="http://localhost:19999",
    ), object()))
    assert result == {
        **page,
        "cursors": {**page["cursors"], "after": None},
        "recording_warning": failure,
    }
    assert "recording_warning" not in page
    assert "after" not in page["cursors"]
    assert reads == [({"gateway": "http://localhost:19999", "agentId": "a_courier", "sessionId": "s_courier"}, "isolated-read-token", {
        "direction": "after", "cursor": "previous", "limit": 2,
    })]


def test_session_transcript_gateway_read_failure_is_not_hidden(monkeypatch, tmp_path):
    from lens_nexus_plugin import gateway_recording

    backend = _backend(monkeypatch)
    async def recording_credentials(_scope, is_current):
        assert await is_current()
        return SimpleNamespace(access_token="isolated-read-token")
    monkeypatch.setattr(backend._recording_auth, "acquire", recording_credentials)

    async def read(*args, **kwargs):
        raise RuntimeError("canonical PACT page is corrupt")

    monkeypatch.setattr(gateway_recording, "read_history", read)
    with pytest.raises(Exception, match="canonical PACT page is corrupt"):
        _run(backend.session_transcript(NexusSessionTranscriptArgs(name="Courier",
            agentId="a_courier", sessionId="s_courier", expectedGatewayUrl="http://localhost:19999"), object()))


def test_standalone_archived_transcript_reader_uses_an_isolated_child(tmp_path):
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
            "cashier",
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
        session_transcript_rows_isolated_with_pid(space, "cashier")
    )
    assert child_pid != os.getpid()
    assert direct["events"][0]["messageId"] == "message-1"

    assert direct["total"] == 1
    assert direct["events"][0]["text"] == "persisted answer"


def test_blocking_artifact_projection_cannot_delay_transcript_hydration(
    tmp_path, monkeypatch
):
    import time
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "cashier" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN2fixture")
    artifact_executor = ThreadPoolExecutor(max_workers=1)
    transcript_executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_artifact_process_executor", artifact_executor)
    monkeypatch.setattr(reader, "_transcript_process_executor", transcript_executor)

    def slow_artifacts(*_args):
        time.sleep(0.25)
        return 101, {"session_id": "cashier", "total": 0, "groups": []}

    def fast_transcript(*_args):
        return 202, {
            "session_id": "cashier",
            "total": 1,
            "events": [{"messageId": "m1", "text": "ready"}],
        }

    monkeypatch.setattr(reader, "_read_artifacts_worker", slow_artifacts)
    monkeypatch.setattr(reader, "_read_transcript_worker", fast_transcript)

    async def scenario():
        artifacts = asyncio.create_task(
            reader.session_artifact_groups_streamed(space, "cashier")
        )
        await asyncio.sleep(0.02)
        transcript = await asyncio.wait_for(
            reader.session_transcript_rows_streamed(space, "cashier"), timeout=0.1
        )
        return transcript, await artifacts

    transcript, artifacts = _run(scenario())
    assert transcript["events"][0]["text"] == "ready"
    assert artifacts["groups"] == []
    artifact_executor.shutdown()
    transcript_executor.shutdown()


def test_oversized_invalid_transcript_fails_before_spawning_native_reader(
    tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "Courier" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    with pact.open("wb") as handle:
        handle.truncate(8 * 1024 * 1024 + 1)

    executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_transcript_process_executor", executor)
    calls = 0

    def transcript(*_args):
        nonlocal calls
        calls += 1
        return 202, {"session_id": "Courier", "total": 0, "events": []}

    monkeypatch.setattr(reader, "_read_transcript_worker", transcript)

    with pytest.raises(RuntimeError, match="requires PACTBIN2"):
        _run(reader.session_transcript_rows_streamed(space, "Courier"))

    assert calls == 0
    executor.shutdown()


def test_oversized_invalid_pact_artifacts_fail_before_spawning_native_reader(
    tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "Courier" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    with pact.open("wb") as handle:
        handle.truncate(8 * 1024 * 1024 + 1)

    executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_artifact_process_executor", executor)
    calls = 0

    def artifacts(*_args):
        nonlocal calls
        calls += 1
        return 202, {"session_id": "Courier", "total": 0, "groups": []}

    monkeypatch.setattr(reader, "_read_artifacts_worker", artifacts)

    with pytest.raises(RuntimeError, match="unsupported or invalid header"):
        _run(reader.session_artifact_groups_streamed(space, "Courier"))

    assert calls == 0
    executor.shutdown()


def test_artifact_projection_cache_survives_remount_until_pact_invalidation(
    tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor

    import lens_nexus_plugin.pact.artifact_reader as reader

    space = tmp_path / "spaces" / "sessions"
    pact = space / "cashier" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN2fixture")
    executor = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(reader, "_artifact_process_executor", executor)
    calls = 0

    def artifacts(*_args):
        nonlocal calls
        calls += 1
        return 100 + calls, {
            "session_id": "cashier",
            "total": 1,
            "groups": [{"id": "latest", "artifacts": [{"id": str(calls)}]}],
        }

    monkeypatch.setattr(reader, "_read_artifacts_worker", artifacts)

    first = _run(reader.session_artifact_groups_streamed(space, "cashier"))
    second = _run(reader.session_artifact_groups_streamed(space, "cashier"))
    assert first == second
    assert calls == 1

    reader.invalidate_session_projection(space, "cashier")
    third = _run(reader.session_artifact_groups_streamed(space, "cashier"))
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
            "cashier",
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
        session_artifact_groups_isolated_with_pid(space, "cashier")
    )
    second_pid, second = _run(
        session_artifact_groups_isolated_with_pid(space, "cashier")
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
    pact = space / "cashier" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN2unsupported")

    with pytest.raises(RuntimeError, match="artifact projection failed"):
        _run(session_artifact_groups_isolated_with_pid(space, "cashier"))
    assert pact.read_bytes() == b"PACTBIN2unsupported"


# ---------------------------------------------------------------------------
# CSRF slice (shared session): login persists the nexus_human + nexus_csrf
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

    _run(backend.login(NexusLoginArgs(name="overseer", password="pw"), object()))

    assert storage.get("humanCookie") == "h1"
    assert storage.get("csrfToken") == "c1"


def test_login_replaces_csrf_pair_atomically_no_stale_twin_window(monkeypatch):
    """Reviewer blocker 1: every successful login must replace the cookie pair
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
    _run(backend.login(NexusLoginArgs(name="overseer", password="pw"), object()))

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
    _run(backend.login(NexusLoginArgs(name="overseer", password="pw"), object()))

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
        _run(backend._post_json("/api/v1/register", {"name": "overseer"}))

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
    # guard (Maintainer, thread:lens-live-blockers).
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

    _run(backend._post_json("/api/v1/register", {"name": "overseer"}))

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

    _run(backend.login(NexusLoginArgs(name="overseer", password="pw"), object()))

    assert storage.get("humanCookie") == "h2"
    assert not storage.get("csrfToken"), "stale csrfToken must not outlive login"

    with pytest.raises(PluginCommandError, match="csrf"):
        backend._require_csrf_for_cookie_writes("http://localhost:19999")


# ---------------------------------------------------------------------------
# NexusRuntime wire schema: reported model must survive Python round-trips.
# Reviewer's e94fcfce blocker: runtime.model was silently dropped by the wire.
# ---------------------------------------------------------------------------


def test_runtime_model_survives_wire_round_trip():
    from lens_nexus_plugin.bridge_models import NexusRuntime

    # Real live row shape (re-pinned): runtimeId/agentId/active,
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
    from lens.plugin import PluginCommandError

    storage = _PairStorage()
    backend = _gateway_backend(monkeypatch, storage, probe_ok=True)
    result = _run(
        backend.set_gateway_url(
            NexusSetGatewayUrlArgs(url="http://127.0.0.1:4107"), object()
        )
    )
    assert result == {"ok": True, "url": "http://127.0.0.1:4107", "source": "storage"}
    assert storage.get("gatewayUrl") == "http://127.0.0.1:4107"
    with pytest.raises(PluginCommandError, match="loopback"):
        _run(
            backend.set_gateway_url(
                NexusSetGatewayUrlArgs(url="http://10.0.0.7:4100"), object()
            )
        )


def test_set_gateway_url_failed_probe_saves_nothing(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs
    from lens.plugin import PluginCommandError

    storage = _PairStorage(gatewayUrl="http://127.0.0.1:4100")
    backend = _gateway_backend(monkeypatch, storage, probe_ok=False)
    with pytest.raises(PluginCommandError, match="not saved"):
        _run(
            backend.set_gateway_url(
                NexusSetGatewayUrlArgs(url="http://127.0.0.1:1"), object()
            )
        )
    assert storage.get("gatewayUrl") == "http://127.0.0.1:4100"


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


# -- write-auth readiness (Maintainer, dm m_e31be9af / m_6284e5cc) -----------------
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
    # LP1 causal regression (Maintainer m_2442cf8e): public /api/v1/health defines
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
    assert result.offline_gateway_url == "http://localhost:19999"


@pytest.mark.parametrize(("status_code", "offline"), [(503, True), (401, False), (403, False), (404, False)])
def test_only_server_health_failures_identify_an_offline_gateway(monkeypatch, status_code, offline):
    backend = _csrf_backend(monkeypatch, _PairStorage())
    _mock_async_client(monkeypatch, lambda request: httpx.Response(status_code, json={}))
    result = _run(backend.status(None, None))
    assert not result.connected
    assert result.offline_gateway_url == ("http://localhost:19999" if offline else None)


@pytest.mark.parametrize(("stored", "discovery", "alive", "retained"), [
    ("http://one", {"url": "http://one", "pid": 17}, True, "http://one"),
    ("http://one", {"url": "http://two", "pid": 17}, True, None),
    (None, {"url": "http://one", "pid": 17}, False, None),
    (None, {}, True, None),
])
def test_offline_hint_requires_an_unambiguous_failed_candidate(monkeypatch, stored, discovery, alive, retained):
    backend = _csrf_backend(monkeypatch, _PairStorage())

    async def unhealthy(url):
        return False

    async def resolve():
        return await backend_module.resolve_gateway_url(
            env_url=None, stored_url=stored, discovery=discovery, legacy_url=None,
            probe=unhealthy, pid_alive=lambda pid: alive,
        )

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    result = _run(backend.status(None, None))
    assert not result.connected
    assert result.gateway_url is None
    assert result.offline_gateway_url == retained


def test_only_the_previous_healthy_selection_is_retained_with_dead_fallbacks(monkeypatch, tmp_path):
    discovery = {"url": "http://one", "pid": 17, "instanceId": "first"}
    legacy = tmp_path / "nexus.json"
    legacy.write_text('{"gatewayUrl":"http://two"}')
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_gateway_discovery", lambda: discovery)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: legacy)
    resolver = backend_module.resolve_gateway_url
    reachable = {"http://one"}

    async def probe(url):
        return url in reachable

    async def resolve(**kwargs):
        return await resolver(**kwargs, probe=probe, pid_alive=lambda pid: True)

    monkeypatch.setattr(backend_module, "resolve_gateway_url", resolve)
    backend = NexusBackend(type("Host", (), {"storage": _PairStorage()})())
    assert _run(backend._resolve_gateway()) == ("http://one", "discovery")
    reachable.clear()
    result = _run(backend.status(None, None))
    assert result.offline_gateway_url == "http://one"
    assert result.gateway_url is None and not result.connected
    discovery["instanceId"] = "replacement"
    assert _run(backend.status(None, None)).offline_gateway_url is None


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
    assert "not connected to nexus" in str(err.value).lower()


# -- gateway-scoped credentials (Maintainer, dm m_27b928a2 / m_3d674045) -----------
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
            json={"ok": True, "name": "overseer"},
            headers=[
                ("set-cookie", "nexus_human=h_new; Path=/"),
                ("set-cookie", "nexus_csrf=c_new; Path=/"),
            ],
        )

    _mock_async_client(monkeypatch, handler)

    _run(backend.login(NexusLoginArgs(name="overseer", password="pw"), None))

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
        _run(backend._post_json("/api/v1/register", {"name": "overseer"}))

    assert hits == []


def test_legacy_pair_without_recorded_gateway_is_not_write_authenticated(
    monkeypatch,
):
    # A pre-scoping pair cannot PROVE which gateway minted it — accepting it
    # recreates the foreign-pair bug on discovery/env changes. Fail closed:
    # one re-login stamps the gateway and re-arms it (Maintainer, dm m_92fba26d).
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


# -- gateway-scoped bearer (Maintainer, dm m_d893c97e / m_53ad2fed) ----------------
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
    # BEFORE transport (Maintainer, dm m_2df3aeb6).
    from lens_nexus_plugin.backend import PluginCommandError

    storage = _PairStorage(bearer="tok_b", bearerGatewayUrl="http://b:1")
    backend = _csrf_backend(monkeypatch, storage)

    hits = []

    def handler(request):
        hits.append(request.url.path)
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, handler)

    with pytest.raises(PluginCommandError):
        _run(backend._post_json("/api/v1/register", {"name": "overseer"}))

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


# -- thread route source fences (C35: a linked thread names its Gateway) ------

_THREAD_A = "http://localhost:19999"
_THREAD_B = "http://localhost:20000"


def _thread_args(route, **selectors):
    models = bridge_models_module
    if route == "thread_history":
        return models.NexusThreadHistoryArgs(name="core-leads", limit=5, **selectors)
    if route == "thread_metadata":
        return models.NexusThreadMetadataArgs(name="core-leads", **selectors)
    if route == "threads":
        return models.NexusThreadsArgs(**selectors)
    raise AssertionError(route)


def _thread_payload(path):
    if path.endswith("/history"):
        return {"entries": [{"messageId": "m_a", "from": "integrator", "when": 1, "body": "from A"}]}
    if path.endswith("/metadata"):
        return {"metadata": {"description": "A"}}
    return {"threads": [{"name": "core-leads", "members": ["integrator"], "lastAt": 1}]}


def _thread_fence_backend(monkeypatch, tmp_path, auth_kind="bearer"):
    """A signed-in backend (explicit bearer or cookie pair bound to Gateway A)
    whose resolution and credentials a test can change between awaits. Only
    the HTTP transport is mocked."""
    backend = _backend(monkeypatch)
    credentials = (
        {"bearer": "test-only", "bearerGatewayUrl": _THREAD_A}
        if auth_kind == "bearer" else
        {"humanCookie": "human", "csrfToken": "csrf", "authGatewayUrl": _THREAD_A}
    )
    backend._host.storage = SimpleNamespace(get=credentials.get, set=credentials.__setitem__)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    state = {"gateway": _THREAD_A, "resolutions": 0, "on_resolve": {}}

    async def resolve_gateway():
        state["resolutions"] += 1
        change = state["on_resolve"].pop(state["resolutions"], None)
        if change == "gateway":
            state["gateway"] = _THREAD_B
        elif change == "auth":
            credentials["bearer" if auth_kind == "bearer" else "csrfToken"] = "replacement"
        return state["gateway"], "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    requests = []

    def receive(request):
        requests.append(request)
        if state.get("lose_response"):
            raise httpx.ReadTimeout("response lost", request=request)
        if request.method == "GET":
            return httpx.Response(200, json=_thread_payload(request.url.path))
        return httpx.Response(200, json={"ok": True})

    _mock_async_client(monkeypatch, receive)
    return backend, state, requests


def _assert_captured_auth(request, auth_kind):
    if auth_kind == "bearer":
        assert request.headers["authorization"] == "Bearer test-only"
        assert "cookie" not in request.headers
    else:
        assert request.headers["cookie"] == "nexus_human=human; nexus_csrf=csrf"
        assert request.headers["x-nexus-csrf"] == "csrf"
        assert "authorization" not in request.headers


@pytest.mark.parametrize("route", ["thread_history", "thread_metadata", "threads"])
@pytest.mark.parametrize("selector", [None, "", " \t", 3, False, {}])
def test_thread_read_selector_rejects_malformed_values(route, selector):
    with pytest.raises(ValueError):
        _thread_args(route, expectedGatewayUrl=selector)


def test_dm_history_takes_no_gateway_selector_it_would_ignore():
    # dm_history keeps its own args: a selector there is not silently dropped
    # by sharing the thread class.
    assert "expected_gateway_url" not in NexusHistoryArgs.model_fields
    assert "expected_gateway_url" in bridge_models_module.NexusThreadHistoryArgs.model_fields
    assert backend_module.NexusBackend.thread_history.__annotations__["body"] in (
        "NexusThreadHistoryArgs", bridge_models_module.NexusThreadHistoryArgs,
    )


@pytest.mark.parametrize("route", ["thread_history", "thread_metadata", "threads"])
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_thread_reads_refuse_a_foreign_gateway_with_zero_requests_and_no_topic(monkeypatch, tmp_path, route, auth_kind):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    readers = []
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: readers.append(args))
    state["gateway"] = _THREAD_B  # the link names A; the connected Gateway is B
    with pytest.raises(backend_module.PluginCommandError, match="gateway no longer matches") as error:
        _run(getattr(backend, route)(_thread_args(route, expectedGatewayUrl=_THREAD_A), object()))
    assert error.value.kind == "user"
    assert requests == []
    assert readers == []
    assert backend._bus_topics == backend_module._BUS_TOPICS
    assert backend._topics_for(_THREAD_A) == backend_module._BUS_TOPICS
    assert backend._topics_for(_THREAD_B) == backend_module._BUS_TOPICS


@pytest.mark.parametrize("route", ["thread_history", "thread_metadata", "threads"])
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("selector", [_THREAD_A, _THREAD_A + "/"])
def test_thread_reads_serve_the_captured_gateway_once(monkeypatch, tmp_path, route, auth_kind, selector):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: None)
    result = _run(getattr(backend, route)(_thread_args(route, expectedGatewayUrl=selector), object()))
    assert len(requests) == 1
    assert str(requests[0].url).startswith(_THREAD_A + "/api/v1/threads")
    _assert_captured_auth(requests[0], auth_kind)
    # entry resolution, the request's own client, the post-read currency check
    assert state["resolutions"] == 3
    dumped = result.model_dump(by_alias=True)
    if route == "thread_history":
        assert dumped["entries"][0]["body"] == "from A"
        assert str(requests[0].url) == _THREAD_A + "/api/v1/threads/core-leads/history?limit=5"
    elif route == "thread_metadata":
        assert dumped["metadata"] == {"description": "A"}
    else:
        assert dumped["threads"][0]["name"] == "core-leads"


@pytest.mark.parametrize("route", ["thread_history", "thread_metadata", "threads"])
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed", ["gateway", "auth"])
def test_thread_reads_refuse_a_source_change_before_dispatch(monkeypatch, tmp_path, route, auth_kind, changed):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: None)
    state["on_resolve"][2] = changed  # after the check, before the HTTP request
    with pytest.raises(backend_module.PluginCommandError, match="scope"):
        _run(getattr(backend, route)(_thread_args(route, expectedGatewayUrl=_THREAD_A), object()))
    assert requests == []


@pytest.mark.parametrize("route", ["thread_history", "thread_metadata", "threads"])
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed", ["gateway", "auth"])
def test_thread_reads_discard_a_result_read_while_the_source_changed(monkeypatch, tmp_path, route, auth_kind, changed):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: None)
    state["on_resolve"][3] = changed  # the response arrived; the source moved meanwhile
    with pytest.raises(backend_module.PluginCommandError, match="scope changed"):
        _run(getattr(backend, route)(_thread_args(route, expectedGatewayUrl=_THREAD_A), object()))
    # The one request went to the captured Gateway with its own credentials.
    assert len(requests) == 1
    assert str(requests[0].url).startswith(_THREAD_A + "/")
    _assert_captured_auth(requests[0], auth_kind)


@pytest.mark.parametrize("route", ["thread_history", "thread_metadata", "threads"])
def test_thread_reads_without_a_selector_keep_the_legacy_ambient_path(monkeypatch, tmp_path, route):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path)
    readers = []
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args: readers.append(args))
    _run(getattr(backend, route)(_thread_args(route), object()))
    assert len(requests) == 1
    # No post-read check: the entry resolution and the request's client only
    # (thread_history also resolves for its legacy, unbound topic).
    assert state["resolutions"] == (3 if route == "thread_history" else 2)
    if route == "thread_history":
        assert backend._bus_topics == (*backend_module._BUS_TOPICS, "sys.message.thread.core-leads")


class _RecordingTopicReader:
    started = []

    def __init__(self, base_url, headers, topics, emit):
        self.base_url = base_url
        self.topics = topics
        self.headers = dict(headers)
        self.emit = emit
        self.stopped = False
        _RecordingTopicReader.started.append(self)

    def stop(self):
        self.stopped = True


def test_captured_thread_topic_stays_on_its_gateway_across_ambient_members_refresh(monkeypatch, tmp_path):
    backend, state, _requests = _thread_fence_backend(monkeypatch, tmp_path)
    monkeypatch.setattr(backend_module, "_local_operator_display_name", lambda: "Operator")
    _RecordingTopicReader.started = []
    monkeypatch.setattr(backend_module, "TopicEventReader", _RecordingTopicReader)
    real_ensure = NexusBackend._ensure_fleet_reader.__get__(backend)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", real_ensure)
    thread_topic = "sys.message.thread.core-leads"

    _run(backend.thread_history(_thread_args("thread_history", expectedGatewayUrl=_THREAD_A), object()))
    first = _RecordingTopicReader.started[-1]
    assert first.base_url == _THREAD_A
    assert first.topics == (*backend_module._BUS_TOPICS, thread_topic)
    assert first.headers == {"Authorization": "Bearer test-only"}
    # The captured topic never joins the process-wide ambient list.
    assert backend._bus_topics == backend_module._BUS_TOPICS

    # The ambient Gateway moves to B: a members refresh starts B's reader
    # without A's thread topic.
    state["gateway"] = _THREAD_B
    backend._ensure_fleet_reader(_THREAD_B, object())
    on_b = _RecordingTopicReader.started[-1]
    assert first.stopped is True
    assert on_b.base_url == _THREAD_B
    assert on_b.topics == backend_module._BUS_TOPICS

    # Back on A, the still-mounted captured topic resubscribes on A only.
    state["gateway"] = _THREAD_A
    backend._ensure_fleet_reader(_THREAD_A, object())
    assert _RecordingTopicReader.started[-1].topics == (*backend_module._BUS_TOPICS, thread_topic)


def test_fleet_reader_reuse_accounts_for_authority_not_url_and_topics_alone(monkeypatch, tmp_path):
    backend, _state, _requests = _thread_fence_backend(monkeypatch, tmp_path)
    _RecordingTopicReader.started = []
    monkeypatch.setattr(backend_module, "TopicEventReader", _RecordingTopicReader)
    real_ensure = NexusBackend._ensure_fleet_reader.__get__(backend)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", real_ensure)

    backend._ensure_fleet_reader(_THREAD_A, object())
    backend._ensure_fleet_reader(_THREAD_A, object())
    assert len(_RecordingTopicReader.started) == 1
    # Same URL and topics, replaced credential: a new reader, the old one stops.
    backend._host.storage = SimpleNamespace(get={"bearer": "rotated", "bearerGatewayUrl": _THREAD_A}.get)
    backend._ensure_fleet_reader(_THREAD_A, object())
    assert len(_RecordingTopicReader.started) == 2
    assert _RecordingTopicReader.started[0].stopped is True
    assert _RecordingTopicReader.started[1].headers == {"Authorization": "Bearer rotated"}


_THREAD_WRITES = {
    # route: (args class name, fields, method, path, body)
    "post": ("NexusPostArgs", {"thread": "core-leads", "message": "hi"},
             "POST", "/api/v1/messages", {"to": {"verb": "post", "thread": "core-leads"}, "body": "hi"}),
    "create_thread": ("NexusCreateThreadArgs", {"name": "core-leads", "members": ["integrator"]},
                      "POST", "/api/v1/threads", {"name": "core-leads", "members": ["integrator"]}),
    "rename_thread": ("NexusRenameThreadArgs", {"name": "core-leads", "newName": "core"},
                      "PATCH", "/api/v1/threads/core-leads", {"name": "core"}),
    "delete_thread": ("NexusDeleteThreadArgs", {"name": "core-leads"},
                      "DELETE", "/api/v1/threads/core-leads", None),
    "add_thread_member": ("NexusThreadMemberArgs", {"name": "core-leads", "member": "lookout"},
                          "POST", "/api/v1/threads/core-leads/members", {"member": "lookout"}),
    "remove_thread_member": ("NexusThreadMemberArgs", {"name": "core-leads", "member": "lookout"},
                             "DELETE", "/api/v1/threads/core-leads/members/lookout", None),
}


def _thread_write_args(route, **selectors):
    class_name, fields, *_rest = _THREAD_WRITES[route]
    return getattr(bridge_models_module, class_name)(**fields, **selectors)


def _description_args(**selectors):
    return bridge_models_module.NexusThreadDescriptionArgs(
        name="core-leads", description="B", **selectors
    )


@pytest.mark.parametrize("route", [*_THREAD_WRITES, "set_thread_description"])
@pytest.mark.parametrize("selector", [None, "", " \t", 3, False, {}])
def test_thread_write_selector_rejects_malformed_values(route, selector):
    with pytest.raises(ValueError):
        if route == "set_thread_description":
            _description_args(expectedGatewayUrl=selector)
        else:
            _thread_write_args(route, expectedGatewayUrl=selector)


def _call_write(backend, route, **selectors):
    if route == "set_thread_description":
        return backend.set_thread_description(_description_args(**selectors), object())
    return getattr(backend, route)(_thread_write_args(route, **selectors), object())


@pytest.mark.parametrize("route", [*_THREAD_WRITES, "set_thread_description"])
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_thread_writes_refuse_a_foreign_gateway_with_zero_requests(monkeypatch, tmp_path, route, auth_kind):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    state["gateway"] = _THREAD_B
    with pytest.raises(backend_module.PluginCommandError, match="gateway no longer matches") as error:
        _run(_call_write(backend, route, expectedGatewayUrl=_THREAD_A))
    assert error.value.kind == "user"
    assert requests == []


@pytest.mark.parametrize("route", list(_THREAD_WRITES))
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_thread_writes_send_once_to_the_captured_gateway(monkeypatch, tmp_path, route, auth_kind):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    _class, _fields, method, path, body = _THREAD_WRITES[route]
    _run(_call_write(backend, route, expectedGatewayUrl=_THREAD_A + "/"))
    assert len(requests) == 1
    request = requests[0]
    assert request.method == method
    assert request.url.raw_path.decode() == path
    assert str(request.url).startswith(_THREAD_A + "/")
    if body is not None:
        assert json.loads(request.content) == body
    _assert_captured_auth(request, auth_kind)
    # Typed text checks the Gateway once more, after its author proof.
    assert state["resolutions"] == (3 if route == "post" else 2)


@pytest.mark.parametrize("route", [*_THREAD_WRITES, "set_thread_description"])
@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed", ["gateway", "auth"])
def test_thread_writes_refuse_a_source_change_before_dispatch(monkeypatch, tmp_path, route, auth_kind, changed):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    state["on_resolve"][2] = changed
    with pytest.raises(backend_module.PluginCommandError, match="scope"):
        _run(_call_write(backend, route, expectedGatewayUrl=_THREAD_A))
    assert requests == []


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed_at", [3, 4])
@pytest.mark.parametrize("changed", ["gateway", "auth"])
def test_thread_description_never_writes_after_a_changed_read(monkeypatch, tmp_path, auth_kind, changed_at, changed):
    # 1 entry, 2 the metadata GET, 3 its post-read check, 4 the PATCH.
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    state["on_resolve"][changed_at] = changed
    with pytest.raises(backend_module.PluginCommandError, match="scope"):
        _run(_call_write(backend, "set_thread_description", expectedGatewayUrl=_THREAD_A))
    assert [request.method for request in requests] == ["GET"]


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_thread_description_reads_and_patches_through_one_captured_client(monkeypatch, tmp_path, auth_kind):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path, auth_kind)
    resolved = []
    real_nexus = backend._nexus

    async def counting_nexus():
        resolved.append(True)
        return await real_nexus()

    monkeypatch.setattr(backend, "_nexus", counting_nexus)
    _run(_call_write(backend, "set_thread_description", expectedGatewayUrl=_THREAD_A))
    assert resolved == [True]
    assert [(r.method, r.url.raw_path.decode()) for r in requests] == [
        ("GET", "/api/v1/threads/core-leads/metadata"),
        ("PATCH", "/api/v1/threads/core-leads/metadata"),
    ]
    assert json.loads(requests[1].content) == {"metadata": {"description": "B"}}
    for request in requests:
        assert str(request.url).startswith(_THREAD_A + "/")
        _assert_captured_auth(request, auth_kind)


def test_an_uncertain_linked_post_is_reported_once_and_never_retried(monkeypatch, tmp_path):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path)
    state["lose_response"] = True
    with pytest.raises(backend_module.PluginCommandError, match="unreachable"):
        _run(_call_write(backend, "post", expectedGatewayUrl=_THREAD_A))
    assert len(requests) == 1


@pytest.mark.parametrize("route", [*_THREAD_WRITES, "set_thread_description"])
def test_thread_writes_without_a_selector_keep_the_legacy_ambient_path(monkeypatch, tmp_path, route):
    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path)
    _run(_call_write(backend, route))
    assert [request.method for request in requests] == (
        ["GET", "PATCH"] if route == "set_thread_description" else [_THREAD_WRITES[route][2]]
    )


def test_retired_topic_reader_cannot_report_connection_loss(monkeypatch, tmp_path):
    backend, _state, _requests = _thread_fence_backend(monkeypatch, tmp_path)
    _RecordingTopicReader.started = []
    monkeypatch.setattr(backend_module, "TopicEventReader", _RecordingTopicReader)
    real_ensure = NexusBackend._ensure_fleet_reader.__get__(backend)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", real_ensure)
    # B1 (replaces the nexus:fleet emit assertions): connection notices
    # ride lens.nexus/link; the fencing property under test is unchanged.
    events = []
    emitted = []
    backend._host.lanes = SimpleNamespace(
        set_now=lambda lane, event_type, key, payload, **_kw: events.append((lane, event_type, payload)),
        publish=lambda *_a, **_kw: None)
    app = SimpleNamespace(emit=lambda name, event: emitted.append((name, event)))
    backend._ensure_fleet_reader(_THREAD_A, app)
    first = _RecordingTopicReader.started[-1]
    backend._ensure_fleet_reader(_THREAD_B, app)
    second = _RecordingTopicReader.started[-1]
    _run(first.emit({"kind":"gateway_connection", "gatewayUrl":_THREAD_A, "state":"disconnected"}))
    assert events == []
    event = {"kind":"gateway_connection", "gatewayUrl":_THREAD_B, "state":"disconnected"}
    _run(second.emit(event))
    assert events == [("lens.nexus/link", "gateway.connection", event)]
    assert emitted == []
    backend._session_source_generation = "new-auth-generation"
    _run(second.emit(event))
    assert len(events) == 1
    backend._ensure_fleet_reader(_THREAD_B, app)
    replacement = _RecordingTopicReader.started[-1]
    assert replacement is not second
    assert second.stopped
    _run(replacement.emit(event))
    assert len(events) == 2
    assert emitted == []


def _configure_model_args(**overrides):
    return bridge_models_module.NexusConfigureModelArgs(**{
        'agentId': 'a_target', 'sessionId': 's_target',
        'expectedGatewayUrl': 'http://localhost:19999', 'runtimeId': 'r_target',
        'revision': 4, 'modelId': 'opus', **overrides,
    })


def _configure_model_fixture():
    fixture = Path(__file__).resolve().parents[2] / 'tests/fixtures/session-model-catalog-r8a.json'
    return json.loads(fixture.read_text())


def test_configure_model_routes_one_exact_rpc_and_preserves_native_evidence(monkeypatch):
    from lens.json_safety import to_jsonable
    backend = _backend(monkeypatch)
    catalog = _configure_model_fixture()
    calls = []

    def receive(request):
        calls.append(request)
        assert dict(request.url.params) == {'agentId': 'a_target'}
        if request.method == 'GET':
            return httpx.Response(200, json=catalog)
        body = json.loads(request.content)
        assert body['method'] == '_nexus/session/queue_model_switch'
        assert body['params'] == {'sessionId': 's_target', 'modelId': 'opus'}
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': body['id'], 'result': {'private': 'not forwarded'}})

    _mock_async_client(monkeypatch, receive)
    wire = to_jsonable(_run(backend.configure_model(_configure_model_args(), object())))
    assert wire == {'status': 'acknowledged', 'method': '_nexus/session/queue_model_switch',
                    'catalog': catalog, 'errorCode': None}
    assert [call.method for call in calls] == ['GET', 'POST', 'GET']


def test_configure_option_routes_one_set_config_option_rpc(monkeypatch):
    from lens.json_safety import to_jsonable
    backend = _backend(monkeypatch)
    fixture = Path(__file__).resolve().parents[2] / 'tests/fixtures/session-model-catalog-acp.json'
    catalog = json.loads(fixture.read_text())
    catalog['configOptions'].append({'id': 'mode', 'name': 'Mode', 'category': 'mode', 'type': 'select',
                                     'currentValue': 'default',
                                     'options': [{'value': 'default', 'name': 'Default'}, {'value': 'plan', 'name': 'Plan'}]})
    calls = []

    def receive(request):
        calls.append(request)
        if request.method == 'GET':
            return httpx.Response(200, json=catalog)
        body = json.loads(request.content)
        assert body['method'] == 'session/set_config_option'
        assert body['params'] == {'sessionId': 's_target', 'configId': 'mode', 'value': 'plan', 'type': 'select'}
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': body['id'], 'result': {}})

    _mock_async_client(monkeypatch, receive)
    args = bridge_models_module.NexusConfigureOptionArgs(**{
        'agentId': 'a_target', 'sessionId': 's_target', 'expectedGatewayUrl': 'http://localhost:19999',
        'runtimeId': 'r_target', 'revision': 1, 'configId': 'mode', 'value': 'plan',
    })
    wire = to_jsonable(_run(backend.configure_option(args, object())))
    assert wire['status'] == 'acknowledged' and wire['method'] == 'session/set_config_option'
    assert [call.method for call in calls] == ['GET', 'POST', 'GET']


def test_configure_model_foreign_gateway_refuses_before_any_read_or_write(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    _mock_async_client(monkeypatch, lambda request: calls.append(request) or httpx.Response(200, json={}))
    with pytest.raises(backend_module.PluginCommandError, match='gateway'):
        _run(backend.configure_model(_configure_model_args(expectedGatewayUrl='http://localhost:29999'), object()))
    assert calls == []


def test_configure_model_gateway_change_during_catalog_read_prevents_rpc(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    gateway = ['http://localhost:19999']

    async def resolve():
        return gateway[0], 'test'

    def receive(request):
        calls.append(request)
        gateway[0] = 'http://localhost:29999'
        return httpx.Response(200, json=_configure_model_fixture())

    monkeypatch.setattr(backend, '_resolve_gateway', resolve)
    _mock_async_client(monkeypatch, receive)
    with pytest.raises(backend_module.PluginCommandError, match='unknown'):
        _run(backend.configure_model(_configure_model_args(), object()))
    assert [call.method for call in calls] == ['GET']


def test_configure_model_transport_loss_returns_unknown_without_retry(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []

    def receive(request):
        calls.append(request)
        if request.method == 'GET':
            return httpx.Response(200, json=_configure_model_fixture())
        raise httpx.ReadTimeout('private native transport detail', request=request)

    _mock_async_client(monkeypatch, receive)
    result = _run(backend.configure_model(_configure_model_args(), object()))
    assert result.status == 'unknown'
    assert result.catalog is None
    assert [call.method for call in calls] == ['GET', 'POST']
    assert 'private' not in result.model_dump_json()


def test_configure_model_source_generation_change_discards_old_result(monkeypatch):
    backend = _backend(monkeypatch)

    def receive(request):
        if request.method == 'GET':
            return httpx.Response(200, json=_configure_model_fixture())
        backend._invalidate_session_sources()
        body = json.loads(request.content)
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': body['id'], 'result': {}})

    _mock_async_client(monkeypatch, receive)
    result = _run(backend.configure_model(_configure_model_args(), object()))
    assert result.status == 'unknown'
    assert result.catalog is None


@pytest.mark.parametrize('overrides', [
    {'revision': True}, {'revision': -1}, {'revision': 9007199254740992},
    {'expectedGatewayUrl': ''}, {'runtimeId': ''}, {'modelId': ''},
])
def test_configure_model_bridge_rejects_invalid_exact_mutation_args(overrides):
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        _configure_model_args(**overrides)


@pytest.mark.parametrize('overrides', [{'revision': 3}, {'runtimeId': 'stale-runtime'}, {'modelId': 'not-offered'}])
def test_configure_model_proven_local_refusal_is_typed_rejection_not_unknown(monkeypatch, overrides):
    backend = _backend(monkeypatch)
    calls = []

    def receive(request):
        calls.append(request)
        return httpx.Response(200, json=_configure_model_fixture())

    _mock_async_client(monkeypatch, receive)
    result = _run(backend.configure_model(_configure_model_args(**overrides), object()))
    assert result.status == 'rejected'
    assert result.method is None
    assert result.error_code == -32602
    assert result.catalog is None
    assert [call.method for call in calls] == ['GET']


@pytest.mark.parametrize('pick', ['model', 'option'])
def test_configure_model_or_configure_option_changed_revision_explains_unsent_pick(monkeypatch, pick):
    from lens.json_safety import to_jsonable

    backend = _backend(monkeypatch)
    calls = []
    if pick == 'model':
        catalog = _configure_model_fixture()
        args = _configure_model_args(revision=3)
        configure = backend.configure_model
    else:
        fixture = Path(__file__).resolve().parents[2] / 'tests/fixtures/session-model-catalog-acp.json'
        catalog = json.loads(fixture.read_text())
        args = bridge_models_module.NexusConfigureOptionArgs(
            agentId='a_target', sessionId='s_target', expectedGatewayUrl='http://localhost:19999',
            runtimeId='r_target', revision=0, configId='effort', value='high',
        )
        configure = backend.configure_option

    def receive(request):
        calls.append(request.method)
        return httpx.Response(200, json=catalog)

    _mock_async_client(monkeypatch, receive)
    wire = to_jsonable(_run(configure(args, object())))
    assert calls == ['GET']
    assert wire == {
        'status': 'rejected', 'method': None, 'errorCode': -32602,
        'catalog': None, 'refusalReason': 'catalog_changed',
    }


def test_configure_model_catalog_read_failure_is_not_classified_as_local_validation(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []

    def receive(request):
        calls.append(request)
        raise httpx.ReadTimeout('private read detail', request=request)

    _mock_async_client(monkeypatch, receive)
    with pytest.raises(backend_module.PluginCommandError, match='unknown'):
        _run(backend.configure_model(_configure_model_args(), object()))
    assert [call.method for call in calls] == ['GET']


def test_configure_model_post_ack_read_failure_never_becomes_proven_local_refusal(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []

    def receive(request):
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(200, json=_configure_model_fixture())
        if request.method == 'POST':
            body = json.loads(request.content)
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': body['id'], 'result': {}})
        raise httpx.ReadTimeout('private refresh detail', request=request)

    _mock_async_client(monkeypatch, receive)
    result = _run(backend.configure_model(_configure_model_args(), object()))
    assert result.status == 'acknowledged'
    assert result.catalog is None
    assert result.method == '_nexus/session/queue_model_switch'
    assert [call.method for call in calls] == ['GET', 'POST', 'GET']


def test_configure_model_retains_direct_request_receipt_apart_from_foreign_shared_state(monkeypatch):
    from lens.json_safety import to_jsonable
    backend = _backend(monkeypatch)
    calls = []
    catalog = _configure_model_fixture()

    def receive(request):
        calls.append(request)
        if request.method == 'GET':
            current = dict(catalog)
            if len(calls) > 2:
                current['modelSwitch'] = {'requested': {'bindingId': 'binding-owner', 'requestId': 99, 'modelId': 'opus'},
                                          'confirmed': {'bindingId': 'binding-owner', 'requestId': 99, 'modelId': 'opus'}}
            return httpx.Response(200, json=current)
        body = json.loads(request.content)
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': body['id'], 'result': {
            'modelSwitch': {'bindingId': 'binding-owner', 'requested': {'bindingId': 'binding-owner', 'requestId': 7, 'modelId': 'opus', 'observedAt': 123}}
        }})

    _mock_async_client(monkeypatch, receive)
    wire = to_jsonable(_run(backend.configure_model(_configure_model_args(), object())))
    assert wire['nativeRequest'] == {'bindingId': 'binding-owner', 'requestId': 7, 'modelId': 'opus'}
    assert wire['catalog']['modelSwitch']['confirmed']['requestId'] == 99
    assert 'configured' not in wire


def test_headed_model_default_effort_retains_the_direct_native_owner(monkeypatch):
    backend = _backend(monkeypatch)
    catalog = _configure_model_fixture()
    catalog["modelCatalog"]["options"][0]["efforts"] = ["low", "high"]
    catalog["modelSwitch"] = {"bindingId": "binding-owner"}

    def receive(request):
        if request.method == "GET":
            return httpx.Response(200, json=catalog)
        body = json.loads(request.content)
        assert "effort" not in body["params"]
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": {
            "modelSwitch": {"bindingId": "binding-owner", "requested": {
                "bindingId": "binding-owner", "requestId": 7, "modelId": "opus", "effort": "low",
            }},
        }})

    _mock_async_client(monkeypatch, receive)
    result = _run(backend.configure_model(_configure_model_args(nativeBindingId="binding-owner"), object()))
    assert result.status == "acknowledged"
    assert result.native_request is not None
    assert result.native_request.request_id == 7
    assert result.native_request.effort == "low"


def test_configure_model_displayed_owner_change_returns_proven_refusal_before_post(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    catalog = _configure_model_fixture()
    catalog['modelSwitch']['bindingId'] = 'revived-owner'

    def receive(request):
        calls.append(request)
        return httpx.Response(200, json=catalog)

    _mock_async_client(monkeypatch, receive)
    result = _run(backend.configure_model(_configure_model_args(nativeBindingId='displayed-owner'), object()))
    assert result.status == 'rejected'
    assert result.method is None
    assert result.error_code == -32602
    assert result.native_request is None
    assert [call.method for call in calls] == ['GET']


@pytest.mark.parametrize('binding', ['', ' ', 7, 'a' * 257, 'é' * 129])
def test_configure_model_bridge_bounds_displayed_native_binding(binding):
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        _configure_model_args(nativeBindingId=binding)


def test_local_roster_finds_offline_session_after_restart(monkeypatch):
    from types import SimpleNamespace
    backend = _backend(monkeypatch)
    async def agent_list():
        return {"agents": [{"name": "sleeping", "presence": "offline", "agentId": "a_sleeping", "sessionId": "s_sleeping"}]}
    result = _run(backend.members(NexusEmptyArgs(), SimpleNamespace(agent_list=agent_list)))
    member, = result.members
    assert (member.agent_id, member.session_id, member.presence) == ("a_sleeping", "s_sleeping", "offline")


@pytest.mark.parametrize(
    ("route", "args_fn"),
    [
        (
            "create_thread",
            lambda: bridge_models_module.NexusCreateThreadArgs(name="test", members=[]),
        ),
        (
            "rename_thread",
            lambda: bridge_models_module.NexusRenameThreadArgs(name="old", newName="test"),
        ),
    ],
)
def test_thread_create_and_rename_propagate_409_name_taken_and_conflict_cleanly(
    monkeypatch, route, args_fn
):
    backend = _backend(monkeypatch)
    long_thread_id = "th_active_" + ("9" * 220)
    responses = deque(
        [
            # Active channel clash: includes thread_id in payload, but user-facing message stays clean.
            httpx.Response(
                409,
                json={
                    "error": {
                        "code": "name_taken",
                        "message": "A channel named #test already exists",
                        "name": "test",
                        "thread_id": long_thread_id,
                    }
                },
            ),
            # Hidden/archived channel clash: thread_id omitted and NEVER fabricated.
            httpx.Response(
                409,
                json={
                    "error": {
                        "code": "name_taken",
                        "message": "A channel named #test already exists",
                        "name": "test",
                    }
                },
            ),
            # Generic 409 conflict: stays code="conflict" and keeps its clean message.
            httpx.Response(
                409,
                json={
                    "error": {
                        "code": "conflict",
                        "message": "expectedThreadId mismatch",
                    }
                },
            ),
        ]
    )

    _mock_async_client(monkeypatch, lambda _request: responses.popleft())

    with pytest.raises(backend_module.PluginCommandError) as active_err:
        _run(getattr(backend, route)(args_fn(), object()))
    assert active_err.value.kind == "user"
    assert str(active_err.value) == "A channel named #test already exists"
    assert long_thread_id not in str(active_err.value)
    assert getattr(active_err.value, "status_code", None) == 409
    assert getattr(active_err.value, "error_code", None) == "name_taken"
    assert getattr(active_err.value, "error_name", None) == "test"
    assert getattr(active_err.value, "thread_id", None) == long_thread_id

    with pytest.raises(backend_module.PluginCommandError) as archived_err:
        _run(getattr(backend, route)(args_fn(), object()))
    assert archived_err.value.kind == "user"
    assert str(archived_err.value) == "A channel named #test already exists"
    assert getattr(archived_err.value, "status_code", None) == 409
    assert getattr(archived_err.value, "error_code", None) == "name_taken"
    assert getattr(archived_err.value, "error_name", None) == "test"
    assert getattr(archived_err.value, "thread_id", None) is None

    with pytest.raises(backend_module.PluginCommandError) as conflict_err:
        _run(getattr(backend, route)(args_fn(), object()))
    assert conflict_err.value.kind == "user"
    assert str(conflict_err.value) == "expectedThreadId mismatch"
    assert getattr(conflict_err.value, "status_code", None) == 409
    assert getattr(conflict_err.value, "error_code", None) == "conflict"
    assert getattr(conflict_err.value, "thread_id", None) is None


@pytest.mark.parametrize(
    "payload",
    [
        {"error": {"code": "session_not_retained", "message": "exact session is not retained by this agent"}},
        {"code": "session_not_retained"},
    ],
)
def test_queue_snapshot_410_session_not_retained_preserves_gateway_health_and_returns_typed_signal(
    monkeypatch, payload
):
    backend = _backend(monkeypatch)
    monkeypatch.setattr(backend_module, "_health_cache", {"http://localhost:19999": (999999.0, True)})
    invalidated: list[str] = []
    monkeypatch.setattr(backend_module, "_invalidate_gateway_health", invalidated.append)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(410, json=payload)

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.queue_snapshot(
            NexusObserveArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_old",
                gateway="http://localhost:19999",
            ),
            object(),
        )
    )

    assert invalidated == []
    assert backend_module._health_cache == {"http://localhost:19999": (999999.0, True)}
    dumped = result.model_dump(by_alias=True)
    assert dumped == {
        "sourceGeneration": backend._session_source_generation,
        "target": "organizer",
        "sessionId": "s_old",
        "turnActive": False,
        "steerCapability": "none",
        "seq": 0,
        "revision": 0,
        "commands": [],
        "sessionNotRetained": True,
        "retiredReason": "session_not_retained",
    }


@pytest.mark.parametrize(
    ("status", "body", "expected_exc"),
    [
        (502, {"error": {"code": "bad_gateway", "message": "upstream failed"}}, backend_module._GatewayOffline),
        (404, {"error": {"code": "route_not_found", "message": "no route"}}, backend_module.PluginCommandError),
        (404, {"error": {"code": "session_not_retained", "message": "no route"}}, backend_module.PluginCommandError),
        (410, {"error": {"code": "other_gone", "message": "gone"}}, backend_module.PluginCommandError),
    ],
)
def test_queue_snapshot_502_and_non_matching_404_410_retain_upstream_error_behavior(
    monkeypatch, status, body, expected_exc
):
    backend = _backend(monkeypatch)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json=body)

    _mock_async_client(monkeypatch, handler)
    with pytest.raises(expected_exc) as err:
        _run(
            backend.queue_snapshot(
                NexusObserveArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_old",
                    gateway="http://localhost:19999",
                ),
                object(),
            )
        )
    assert err.value.kind == "upstream"


def test_submission_recovery_410_session_not_retained_returns_typed_signal(monkeypatch, tmp_path):
    backend = _backend(monkeypatch)
    monkeypatch.setattr(backend_module, "_health_cache", {"http://localhost:19999": (999999.0, True)})
    invalidated: list[str] = []
    monkeypatch.setattr(backend_module, "_invalidate_gateway_health", invalidated.append)
    journal = backend_module.SubmissionJournal(backend._host.storage_dir)
    scope = backend._submission_scope("http://localhost:19999")
    journal.capture(scope, "http://localhost:19999", "a_organizer", "s_old", "organizer", "cm_1", "prompt", "hello", now=1)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            410,
            json={"error": {"code": "session_not_retained", "message": "exact session is not retained by this agent"}},
        )

    _mock_async_client(monkeypatch, handler)
    result = _run(
        backend.submission_recovery(
            bridge_models_module.NexusSubmissionRecoveryArgs(
                name="organizer",
                agentId="a_organizer",
                sessionId="s_old",
                gateway="http://localhost:19999",
            ),
            object(),
        )
    )
    assert invalidated == []
    dumped = result.model_dump(by_alias=True)
    assert dumped["sessionNotRetained"] is True
    assert dumped["retiredReason"] == "session_not_retained"
    assert dumped["sessionId"] == "s_old"


def test_dm_history_prefers_channel_history_identity_for_captured_topic(monkeypatch, tmp_path):
    backend, _state, _requests = _thread_fence_backend(monkeypatch, tmp_path)
    monkeypatch.setattr(backend_module, "_local_operator_display_name", lambda: "Fallback OS User")
    subscribed: list[tuple[str, str]] = []
    monkeypatch.setattr(
        backend,
        "_ensure_captured_topic",
        lambda topic, gateway, _auth, _app: subscribed.append((topic, gateway)),
    )

    monkeypatch.setattr(backend, "_channel_history_identity", lambda _gw: ("overseer", "default"))
    _run(
        backend.dm_history(
            bridge_models_module.NexusDmHistoryArgs(
                name="echo@echo-fixture",
                limit=50,
                expectedGatewayUrl=_THREAD_A,
            ),
            object(),
        )
    )
    assert subscribed[-1] == ("sys.dm.overseer", _THREAD_A)

    # Empty or missing identity falls back to _local_operator_display_name()
    monkeypatch.setattr(backend, "_channel_history_identity", lambda _gw: ("", "default"))
    _run(
        backend.dm_history(
            bridge_models_module.NexusDmHistoryArgs(
                name="echo@echo-fixture",
                limit=50,
                expectedGatewayUrl=_THREAD_A,
            ),
            object(),
        )
    )
    assert subscribed[-1] == ("sys.dm.Fallback OS User", _THREAD_A)

    # Explicit body.me still wins over _channel_history_identity
    monkeypatch.setattr(backend, "_channel_history_identity", lambda _gw: ("overseer", "default"))
    _run(
        backend.dm_history(
            bridge_models_module.NexusDmHistoryArgs(
                name="echo@echo-fixture",
                me="integrator",
                limit=50,
                expectedGatewayUrl=_THREAD_A,
            ),
            object(),
        )
    )
    assert subscribed[-1] == ("sys.dm.integrator", _THREAD_A)


def test_dm_agent_remote_qualified_name_and_exact_recipient_fencing(monkeypatch):
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        body = json.loads(request.content)
        seen.append({
            "method": request.method,
            "path": request.url.raw_path.decode(),
            "body": body,
        })
        if body["to"]["agentId"] == "a_echo_old":
            return httpx.Response(404, json={"error": "unknown agent a_echo_old"})
        return httpx.Response(201, json={"messageId": "m_remote_1", "fanout": 1})

    _mock_async_client(monkeypatch, handler)

    # 1. Remote qualified name@node + optional node + captured agentId + expectedGatewayUrl succeeds.
    ok = _run(
        backend.dm_agent(
            bridge_models_module.NexusDmAgentArgs(
                agentId="a_echo_1",
                name="echo@laptop",
                node="Laptop",
                message="hello remote echo",
                idempotencyKey="dm:remote-1",
                expectedGatewayUrl="http://localhost:19999",
            ),
            object(),
        )
    )
    assert ok.model_dump() == {"status": "accepted", "messageId": "m_remote_1", "reason": ""}
    assert seen == [{
        "method": "POST",
        "path": "/api/v1/messages",
        "body": {
            "to": {"verb": "dm", "agentId": "a_echo_1", "name": "echo@laptop"},
            "body": "hello remote echo",
            "idempotencyKey": "dm:remote-1",
        },
    }]

    # 2. Gateway mismatch refuses with zero dispatch.
    seen.clear()
    gw_mismatch = _run(
        backend.dm_agent(
            bridge_models_module.NexusDmAgentArgs(
                agentId="a_echo_1",
                name="echo@laptop",
                node="laptop",
                message="hello remote echo",
                idempotencyKey="dm:remote-2",
                expectedGatewayUrl="http://localhost:4100",
            ),
            object(),
        )
    )
    assert gw_mismatch.status == "refused"
    assert "another Gateway" in gw_mismatch.reason
    assert seen == []

    # 3. Node / qualified name mismatch refuses with zero dispatch.
    node_mismatch = _run(
        backend.dm_agent(
            bridge_models_module.NexusDmAgentArgs(
                agentId="a_echo_1",
                name="echo@other-node",
                node="laptop",
                message="hello remote echo",
                idempotencyKey="dm:remote-3",
                expectedGatewayUrl="http://localhost:19999",
            ),
            object(),
        )
    )
    assert node_mismatch.status == "refused"
    assert "node does not match" in node_mismatch.reason
    assert seen == []

    # 4. Replaced agentId under the same remote name is refused by Gateway without name fallback.
    replaced = _run(
        backend.dm_agent(
            bridge_models_module.NexusDmAgentArgs(
                agentId="a_echo_old",
                name="echo@laptop",
                node="laptop",
                message="hello remote echo",
                idempotencyKey="dm:remote-4",
                expectedGatewayUrl="http://localhost:19999",
            ),
            object(),
        )
    )
    assert replaced.status == "refused"
    assert replaced.message_id is None
    assert "unknown agent a_echo_old" in replaced.reason

    # 5. Pending sign-in refuses with zero dispatch.
    seen.clear()
    backend._login_in_progress = 1
    try:
        during_login = _run(
            backend.dm_agent(
                bridge_models_module.NexusDmAgentArgs(
                    agentId="a_echo_1",
                    name="echo@laptop",
                    node="laptop",
                    message="hello remote echo",
                    idempotencyKey="dm:remote-5",
                    expectedGatewayUrl="http://localhost:19999",
                ),
                object(),
            )
        )
    finally:
        backend._login_in_progress = 0
    assert during_login.status == "refused"
    assert "Sign-in is in progress" in during_login.reason
    assert seen == []


@pytest.mark.parametrize("ack_interrupted", [True, False, None])
def test_stop_diag_backend_emits_all_phases_and_ui_clear(monkeypatch, tmp_path, caplog, ack_interrupted):
    import hashlib
    import logging

    monkeypatch.delenv("LENS_NEXUS_STOP_DIAG_LOG", raising=False)
    monkeypatch.delenv("NEXUS_LAB_ROOT", raising=False)
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    monkeypatch.setattr(backend_module, "_COMMAND_POLL_INTERVAL_S", 5.0)

    backend = NexusBackend(_CookieHost())
    reader = ObserveReader(
        "http://localhost:19999",
        {},
        "organizer",
        expected_agent_id="a_organizer",
        expected_session_id="s_organizer",
    )

    async def session_reader(_name, expected_session_id=None, expected_agent_id=None):
        return reader

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    class _Socket:
        async def send_json(self, _payload):
            def deliver():
                ack_frame = {
                    "t": "interrupt.ack",
                    "sessionId": "s_organizer",
                    "clientMessageId": "stop-e2e-1",
                }
                if ack_interrupted is not None:
                    ack_frame["interrupted"] = ack_interrupted
                reader._consume_message(json.dumps(ack_frame))
                receipt = _terminal_receipt("harness.interrupt", "stop-e2e-1")
                receipt.update({"commandId": "cmd_e2e_1", "revision": 7, "seq": 14})
                reader._consume_message(json.dumps(receipt))

            asyncio.get_running_loop().call_soon(deliver)

    async def scenario():
        sender = asyncio.create_task(reader._send_inputs(_Socket()))
        try:
            with caplog.at_level(logging.INFO, logger="lens_nexus_plugin.stop_diagnostics"):
                result = await asyncio.wait_for(
                    backend.interrupt(
                        NexusInterruptArgs(
                            name="organizer",
                            agentId="a_organizer",
                            sessionId="s_organizer",
                            clientMessageId="stop-e2e-1",
                            clientClickedAtMs=1700000000123,
                        ),
                        object(),
                    ),
                    timeout=1.0,
                )
                expected_attr = "effect" if ack_interrupted is True else "observation"
                assert result.interrupted is (ack_interrupted is True)
                reader._consume_message(
                    json.dumps(
                        {
                            "t": "queue.snapshot",
                            "target": "organizer",
                            "sessionId": "s_organizer",
                            "turnActive": False,
                            "steerCapability": "none",
                            "seq": 15,
                            "revision": 8,
                            "commands": [],
                            "observation": {
                                "sessionId": "s_organizer",
                                "state": "verifiedIdle",
                                "owner": "A",
                                "revision": 8,
                                "steerCapability": "none",
                            },
                        }
                    )
                )
                diag_kwargs = {
                    "clientMessageId": "stop-e2e-1",
                    "sessionId": "s_organizer",
                    "clearedAtMs": 1700000000250,
                    "observationOwner": "A",
                    "observationRevision": 8,
                    "elapsedMs": 127,
                    "attribution": expected_attr,
                }
                if isinstance(ack_interrupted, bool):
                    diag_kwargs["interrupted"] = ack_interrupted
                diag_res = await backend.stop_diag(
                    bridge_models_module.NexusStopDiagArgs(**diag_kwargs),
                    object(),
                )
                assert diag_res.recorded is True
        finally:
            reader.stop()
            await asyncio.wait_for(sender, timeout=1.0)

    from lens_nexus_plugin.stop_diagnostics import flush_stop_diag

    with caplog.at_level(logging.INFO, logger="lens_nexus_plugin.stop_diagnostics"):
        _run(scenario())
        assert flush_stop_diag(timeout=2.0) is True

    diag_file = tmp_path / "logs" / "nexus-stop-diag.jsonl"
    raw = diag_file.read_text(encoding="utf-8")
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    expected_stop_id = hashlib.sha256(b"stop-e2e-1").hexdigest()[:16]
    expected_session_digest = hashlib.sha256(b"s_organizer").hexdigest()[:16]
    expected_cmd_digest = hashlib.sha256(b"cmd_e2e_1").hexdigest()[:16]
    assert [r["phase"] for r in rows] == [
        "ui_click",
        "backend_receive",
        "ws_send",
        "ack_receive",
        "receipt_receive",
        "rpc_settle",
        "verified_idle",
        "ui_clear",
    ]
    assert "stop-e2e-1" not in raw
    assert "s_organizer" not in raw
    assert "cmd_e2e_1" not in raw
    assert all("clientMessageId" not in r for r in rows)
    assert all("sessionId" not in r for r in rows)
    assert all("commandId" not in r for r in rows)
    assert all("owner" not in r for r in rows)
    assert all("node" not in r for r in rows)
    assert all(r["stopId"] == expected_stop_id for r in rows)
    assert all(r["sessionDigest"] == expected_session_digest for r in rows)
    assert all(r["isRemote"] is False for r in rows)
    assert rows[0]["tsMs"] == 1700000000123
    expected_attr = "effect" if ack_interrupted is True else "observation"
    assert rows[5]["commandDigest"] == expected_cmd_digest
    assert rows[5]["kind"] == "ok"
    if isinstance(ack_interrupted, bool):
        assert rows[5]["interrupted"] is ack_interrupted
    else:
        assert "interrupted" not in rows[5]
    assert rows[6]["hasOwner"] is True
    assert rows[6]["attribution"] == expected_attr
    if isinstance(ack_interrupted, bool):
        assert rows[6]["interrupted"] is ack_interrupted
    else:
        assert "interrupted" not in rows[6]
    assert rows[6]["revision"] == 8
    assert rows[6]["seq"] == 15
    assert rows[7]["hasOwner"] is True
    assert rows[7]["attribution"] == expected_attr
    if isinstance(ack_interrupted, bool):
        assert rows[7]["interrupted"] is ack_interrupted
    else:
        assert "interrupted" not in rows[7]
    assert rows[7]["revision"] == 8
    assert rows[7]["turnActive"] is False
    logger_msgs = [rec.getMessage() for rec in caplog.records if "stop_diagnostic " in rec.getMessage()]
    assert logger_msgs
    assert all("stop-e2e-1" not in msg for msg in logger_msgs)


def test_stop_diag_interrupt_err_never_leaks_error_text(monkeypatch, tmp_path):
    from lens_nexus_plugin.stop_diagnostics import flush_stop_diag

    diag_file = tmp_path / "stop-diag.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    backend = NexusBackend(_CookieHost())

    class _Reader:
        def send_interrupt(self, *, client_message_id, agent_id=None):
            pass

        def interrupt_result(self, client_message_id):
            return {
                "t": "interrupt.err",
                "sessionId": "s_organizer",
                "clientMessageId": client_message_id,
                "status": 409,
                "error": "SECRET_PROMPT_BODY token=abc123",
            }

        def command_receipt(self, client_id):
            return None

    async def session_reader(_name, expected_session_id=None, expected_agent_id=None):
        return _Reader()

    monkeypatch.setattr(backend, "_session_reader", session_reader)

    with pytest.raises(backend_module.PluginCommandError):
        _run(
            backend.interrupt(
                NexusInterruptArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    clientMessageId="stop-err-1",
                ),
                object(),
            )
        )

    assert flush_stop_diag(timeout=2.0) is True
    raw = diag_file.read_text(encoding="utf-8")
    assert "SECRET_PROMPT_BODY" not in raw
    assert "abc123" not in raw
    assert "stop-err-1" not in raw
    assert "s_organizer" not in raw
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    assert [r["phase"] for r in rows] == ["backend_receive", "rpc_settle"]
    assert rows[1]["ackType"] == "interrupt.err"
    assert rows[1]["status"] == 409
    assert rows[1]["kind"] == "unsupported"
    assert rows[1]["interrupted"] is False


def test_stop_diag_runs_post_admission_and_never_blocks_on_slow_disk_or_logger(
    monkeypatch, tmp_path
):
    import hashlib
    import logging
    import threading
    from pydantic import ValidationError
    from lens_nexus_plugin import stop_diagnostics

    diag_file = tmp_path / "post-admit.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    backend = NexusBackend(_CookieHost())

    async def failing_session_reader(_name, expected_session_id=None, expected_agent_id=None):
        raise backend_module.PluginCommandError("lane unavailable", kind="not_found")

    monkeypatch.setattr(backend, "_session_reader", failing_session_reader)
    with pytest.raises(backend_module.PluginCommandError):
        _run(
            backend.interrupt(
                NexusInterruptArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    clientMessageId="stop-unadmitted-1",
                    clientClickedAtMs=1700000000100,
                ),
                object(),
            )
        )
    assert stop_diagnostics.flush_stop_diag(timeout=2.0) is True
    assert not diag_file.exists()

    # Rejection inside send_interrupt must also emit zero diagnostic records.
    class _RejectingReader:
        def send_interrupt(self, *, client_message_id, agent_id=None):
            raise RuntimeError("socket closed")

    async def rejecting_reader(_name, expected_session_id=None, expected_agent_id=None):
        return _RejectingReader()

    monkeypatch.setattr(backend, "_session_reader", rejecting_reader)
    with pytest.raises(backend_module.PluginCommandError):
        _run(
            backend.interrupt(
                NexusInterruptArgs(
                    name="organizer",
                    agentId="a_organizer",
                    sessionId="s_organizer",
                    clientMessageId="stop-unadmitted-2",
                    clientClickedAtMs=1700000000200,
                ),
                object(),
            )
        )
    assert stop_diagnostics.flush_stop_diag(timeout=2.0) is True
    assert not diag_file.exists()

    # On admission, NO diagnostic record may be written before send_interrupt returns,
    # and slow disk + slow normal logger handlers must NEVER block Stop settlement.
    saw_file_during_send_interrupt: list[bool] = []
    disk_release = threading.Event()
    logger_release = threading.Event()
    orig_write = stop_diagnostics._write_bounded_line

    def blocked_write(path, line_bytes, max_bytes):
        disk_release.wait(timeout=5.0)
        orig_write(path, line_bytes, max_bytes)

    class _BlockingHandler(logging.Handler):
        def emit(self, _record):
            logger_release.wait(timeout=5.0)

    blocking_handler = _BlockingHandler()
    stop_diagnostics.logger.addHandler(blocking_handler)
    monkeypatch.setattr(stop_diagnostics, "_write_bounded_line", blocked_write)

    class _AdmittingReader:
        def send_interrupt(self, *, client_message_id, agent_id=None):
            stop_diagnostics.flush_stop_diag(timeout=0.05)
            saw_file_during_send_interrupt.append(diag_file.exists())

        def interrupt_result(self, client_message_id):
            return {
                "t": "interrupt.ack",
                "sessionId": "s_organizer",
                "clientMessageId": client_message_id,
                "interrupted": True,
            }

        def command_receipt(self, client_id):
            receipt = _terminal_receipt("harness.interrupt", client_id)
            receipt.update({"commandId": "cmd_fast_1", "revision": 1, "seq": 1})
            return receipt

    async def admitting_reader(_name, expected_session_id=None, expected_agent_id=None):
        return _AdmittingReader()

    monkeypatch.setattr(backend, "_session_reader", admitting_reader)
    try:
        result = _run(
            asyncio.wait_for(
                backend.interrupt(
                    NexusInterruptArgs(
                        name="organizer",
                        agentId="a_organizer",
                        sessionId="s_organizer",
                        clientMessageId="stop-fast-1",
                        clientClickedAtMs=1700000000300,
                    ),
                    object(),
                ),
                timeout=0.5,
            )
        )
        assert result.interrupted is True
        assert saw_file_during_send_interrupt == [False]
    finally:
        logger_release.set()
        disk_release.set()
        stop_diagnostics.logger.removeHandler(blocking_handler)
        assert stop_diagnostics.flush_stop_diag(timeout=2.0) is True

    rows = [json.loads(line) for line in diag_file.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert [r["phase"] for r in rows] == ["ui_click", "backend_receive", "rpc_settle"]
    assert all(r["stopId"] == hashlib.sha256(b"stop-fast-1").hexdigest()[:16] for r in rows)

    # Extra free-form metadata and non-bool interrupted on NexusStopDiagArgs
    # are rejected at the bridge boundary.
    with pytest.raises(ValidationError):
        bridge_models_module.NexusStopDiagArgs(
            clientMessageId="stop-fast-1",
            extraSecret="must-fail",
        )
    with pytest.raises(ValidationError):
        bridge_models_module.NexusStopDiagArgs(
            clientMessageId="stop-fast-1",
            interrupted="yes",
        )


def test_stop_diag_redacts_opaque_synthetic_markers_in_file_and_logger(
    monkeypatch, tmp_path, caplog
):
    import hashlib
    import logging
    from lens_nexus_plugin.stop_diagnostics import flush_stop_diag

    diag_file = tmp_path / "opaque-marker.jsonl"
    monkeypatch.setenv("LENS_NEXUS_STOP_DIAG_LOG", str(diag_file))
    backend = NexusBackend(_CookieHost())
    marker = "OPAQUE_SYNTHETIC_MARKER_98765"

    with caplog.at_level(logging.INFO, logger="lens_nexus_plugin.stop_diagnostics"):
        _run(
            backend.stop_diag(
                bridge_models_module.NexusStopDiagArgs(
                    clientMessageId=f"cid_{marker}",
                    sessionId=f"sid_{marker}",
                    node=f"node_{marker}",
                    observationOwner=f"owner_{marker}",
                    clearedAtMs=1700000000400,
                    observationRevision=9,
                    elapsedMs=42,
                ),
                object(),
            )
        )
        assert flush_stop_diag(timeout=2.0) is True

    raw = diag_file.read_text(encoding="utf-8")
    assert marker not in raw
    logger_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert marker not in logger_text

    row = json.loads(raw.strip())
    assert row["stopId"] == hashlib.sha256(f"cid_{marker}".encode()).hexdigest()[:16]
    assert row["sessionDigest"] == hashlib.sha256(f"sid_{marker}".encode()).hexdigest()[:16]
    assert row["isRemote"] is True
    assert row["hasOwner"] is True
    for forbidden_key in ("clientMessageId", "sessionId", "node", "owner", "commandId"):
        assert forbidden_key not in row


def test_dm_agent_peer_unreachable_503_is_uncertain_unknown_not_refusal(monkeypatch):
    backend = _backend(monkeypatch)
    responses: list[httpx.Response] = [
        httpx.Response(
            503,
            json={
                "error": {
                    "code": "peer_unreachable",
                    "message": "peer node echo-fixture-eedac5df is currently unreachable; not delivered",
                }
            },
        ),
        httpx.Response(
            503,
            json={"error": {"code": "peer_unreachable", "message": "peer link disconnected"}},
        ),
        httpx.Response(503, json={"error": {"code": "peer_unreachable"}}),
        httpx.Response(
            503,
            json={
                "error": {
                    "code": "peer_unreachable",
                    "message": "peer node bad/node is unreachable",
                }
            },
        ),
        httpx.Response(
            503,
            json={"error": {"code": "upstream_busy", "message": "daemon busy"}},
        ),
        httpx.Response(503, text="daemon busy"),
    ]

    _mock_async_client(monkeypatch, lambda _request: responses.pop(0))

    args = bridge_models_module.NexusDmAgentArgs(
        agentId="a_echo_1",
        name="echo@echo-fixture-eedac5df",
        node="echo-fixture-eedac5df",
        message="hello unreachable peer",
        idempotencyKey="dm:peer-unreachable-1",
        expectedGatewayUrl="http://localhost:19999",
    )

    for expected_machine in (
        "echo-fixture-eedac5df",
        "the remote machine",
        "the remote machine",
        "the remote machine",
    ):
        outcome = _run(backend.dm_agent(args, object()))
        assert outcome.status == "unknown"
        assert outcome.message_id is None
        assert outcome.reason == (
            f"Couldn't confirm delivery: {expected_machine} is unreachable. "
            "Check after it reconnects before resending."
        )
        lowered = outcome.reason.lower()
        assert "couldn't confirm delivery:" in lowered
        assert "unreachable" in lowered
        assert "check after it reconnects before resending." in lowered
        assert "not delivered" not in lowered
        assert "not sent" not in lowered
        assert "sending again is safe" not in lowered

    generic_json_503 = _run(backend.dm_agent(args, object()))
    assert generic_json_503.status == "unknown"
    assert generic_json_503.message_id is None
    assert "couldn't confirm delivery" in generic_json_503.reason.lower()
    assert "check before resending" in generic_json_503.reason.lower()
    assert "may have been sent" in generic_json_503.reason.lower()
    assert "sending again is safe" not in generic_json_503.reason.lower()

    generic_text_503 = _run(backend.dm_agent(args, object()))
    assert generic_text_503.status == "unknown"
    assert generic_text_503.message_id is None
    assert "couldn't confirm delivery" in generic_text_503.reason.lower()
    assert "check before resending" in generic_text_503.reason.lower()
    assert "may have been sent" in generic_text_503.reason.lower()
    assert "sending again is safe" not in generic_text_503.reason.lower()


def test_dm_agent_post_dispatch_500_timeout_and_missing_id_use_honest_uncertain_wording(monkeypatch):
    backend = _backend(monkeypatch)
    seen_keys: list[str] = []
    mode = {"step": "500"}

    def handler(request):
        body = json.loads(request.content)
        seen_keys.append(body["idempotencyKey"])
        if mode["step"] == "500":
            return httpx.Response(500, json={"error": {"message": "internal error"}})
        if mode["step"] == "timeout":
            raise httpx.ReadTimeout("read timed out", request=request)
        if mode["step"] == "no_id":
            return httpx.Response(201, json={"ok": True})
        return httpx.Response(201, json={"messageId": "m_retry_ok", "fanout": 1})

    _mock_async_client(monkeypatch, handler)
    args = bridge_models_module.NexusDmAgentArgs(
        agentId="a_echo_1",
        name="echo@laptop",
        node="laptop",
        message="retry me",
        idempotencyKey="dm:same-retry-key",
        expectedGatewayUrl="http://localhost:19999",
    )

    for step in ("500", "timeout", "no_id"):
        mode["step"] = step
        outcome = _run(backend.dm_agent(args, object()))
        assert outcome.status == "unknown"
        assert outcome.message_id is None
        assert "Couldn't confirm delivery" in outcome.reason
        assert "Check before resending" in outcome.reason
        assert "sending again is safe" not in outcome.reason.lower()

    mode["step"] = "ok"
    accepted = _run(backend.dm_agent(args, object()))
    assert accepted.model_dump() == {"status": "accepted", "messageId": "m_retry_ok", "reason": ""}
    assert seen_keys == ["dm:same-retry-key"] * 4


def test_compact_slow_68s_succeeds_and_disposition_ttl_covers_late_completion(monkeypatch):
    """a 68s+ slow Claude compaction stays pending past 70s and succeeds cleanly,
    and external disposition retention covers late completions past 180s (>= 300s TTL)."""
    fake_now = [1000.0]
    monkeypatch.setattr(backend_module.time, "monotonic", lambda: fake_now[0])
    settled: dict[str, dict[str, Any]] = {}

    class _SlowReader(_CommandReader):
        def command_result(self, client_command_id):
            row = settled.get(client_command_id)
            return dict(row) if row is not None else None

    reader = _SlowReader(result=None)
    backend = _command_backend(monkeypatch, reader)
    assert backend_module._COMPACT_COMMAND_TIMEOUT_S >= 120.0
    assert backend_module._COMPACT_DISPOSITION_TTL_S >= 300.0

    submit = _run(
        backend.compact(
            NexusCompactArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                clientCommandId="cid-slow-68s",
            ),
            object(),
        )
    )
    assert submit.status == "pending"
    assert (submit.timeout_ms or 0) >= 120_000

    # At +70s (past manager's 68s compact duration), status MUST still be pending, never failed/timed out.
    fake_now[0] += 70.0
    mid = _run(
        backend.compact_status(
            NexusCompactStatusArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                clientCommandId="cid-slow-68s",
            ),
            object(),
        )
    )
    assert mid.status == "pending"

    # At +72s, native compaction finishes and returns done.
    fake_now[0] += 2.0
    settled["cid-slow-68s"] = {
        "t": "command.done",
        "ok": True,
        "clientCommandId": "cid-slow-68s",
    }
    done = _run(
        backend.compact_status(
            NexusCompactStatusArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                clientCommandId="cid-slow-68s",
            ),
            object(),
        )
    )
    assert done.ok is True
    assert done.status == "done"

    # Disposition remains retained past 180s (200s later) so a late recovery poll still sees done.
    fake_now[0] += 200.0
    late = _run(
        backend.compact_status(
            NexusCompactStatusArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                clientCommandId="cid-slow-68s",
            ),
            object(),
        )
    )
    assert late.ok is True
    assert late.status == "done"


def test_local_opencode_install_once_and_recover_without_gateway_route(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    backend, calls, scope = _installation_backend(monkeypatch, status=404)
    args = bridge_models_module.NexusHarnessInstallationsArgs(**scope)

    async def check():
        inventory = await backend.harness_installations(args, None)
        assert [row.kind for row in inventory.harnesses if row.supported] == [
            "agy", "claude", "codex", "opencode",
        ]
        runner = backend._local_installer
        attempts = []

        async def fake_install():
            attempts.append(1)
            runner.update(phase="downloading", percent=37)
            await asyncio.sleep(0)
            if len(attempts) == 1:
                raise OSError("private-output")

        monkeypatch.setattr(runner, "install", fake_install)

        async def action(action, **kwargs):
            body = bridge_models_module.NexusHarnessInstallActionArgs(
                **scope, kind="opencode", action=action, **kwargs
            )
            return await backend.harness_install_action(body, None)

        first = await action("start")
        assert (await action("start")).job_id == first.job_id
        await runner.task
        failed, = (await backend.harness_installations(args, None)).jobs
        assert failed.state == "failed" and "private-output" not in failed.reason
        assert len(attempts) == 1
        with pytest.raises(backend_module.PluginCommandError):
            await action("retry", jobId="wrong")
        retry = await action("retry", jobId=first.job_id)
        assert retry.revision > failed.revision
        await runner.task
        done, = (await backend.harness_installations(args, None)).jobs
        assert done.state == "ready" and len(attempts) == 2
        assert not calls

    _run(check())


def test_local_opencode_rejects_stale_source(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(tmp_path))
    backend, calls, scope = _installation_backend(monkeypatch)
    backend._session_source_generation = "new"
    args = bridge_models_module.NexusHarnessInstallActionArgs(**scope, kind="opencode", action="start")
    with pytest.raises(backend_module.PluginCommandError):
        _run(backend.harness_install_action(args, None))
    assert not calls


def test_local_bridge_install_uses_local_installer_without_gateway(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    backend, calls, _scope = _installation_backend(monkeypatch, status=404)
    backend._local_bridge_mode = True
    monkeypatch.setattr(backend, "_is_remote_gateway_override", lambda: False)

    async def fail_captured(*_a, **_kw):
        raise AssertionError("bridge install must not call _captured_source")

    monkeypatch.setattr(backend, "_captured_source", fail_captured)

    async def fake_whoami():
        return {"localOperatorName": "owner"}

    monkeypatch.setattr(backend_module._daemon_ipc, "query_whoami", fake_whoami)
    bridge_status = _run(backend._status_from_local_bridge())
    assert bridge_status.gateway_url == "bridge://local"
    assert bridge_status.source_generation == backend._session_source_generation

    bridge_scope = {
        "expectedGatewayUrl": "bridge://local",
        "expectedSourceGeneration": bridge_status.source_generation,
    }
    args = bridge_models_module.NexusHarnessInstallationsArgs(**bridge_scope)

    async def check():
        inventory = await backend.harness_installations(args, None)
        assert [row.kind for row in inventory.harnesses if row.supported] == [
            "agy", "claude", "codex", "opencode",
        ]
        assert not calls

        runner = backend._local_installer

        async def fake_install():
            runner.update(phase="downloading", percent=50)

        monkeypatch.setattr(runner, "install", fake_install)
        start_args = bridge_models_module.NexusHarnessInstallActionArgs(
            **bridge_scope, kind="claude", action="start"
        )
        job = await backend.harness_install_action(start_args, None)
        assert job.kind == "claude"
        await runner.task
        done, = (await backend.harness_installations(args, None)).jobs
        assert done.state == "ready"
        assert not calls

        # Reject stale generation, login in progress, remote override, and non-bridge mode.
        backend._session_source_generation = "rotated"
        with pytest.raises(backend_module.PluginCommandError):
            await backend.harness_installations(args, None)
        backend._session_source_generation = bridge_scope["expectedSourceGeneration"]

        backend._login_in_progress = 1
        with pytest.raises(backend_module.PluginCommandError):
            await backend.harness_installations(args, None)
        backend._login_in_progress = 0

        monkeypatch.setattr(backend, "_is_remote_gateway_override", lambda: True)
        with pytest.raises(AssertionError, match="_captured_source"):
            await backend.harness_installations(args, None)
        monkeypatch.setattr(backend, "_is_remote_gateway_override", lambda: False)

        backend._local_bridge_mode = False
        with pytest.raises(AssertionError, match="_captured_source"):
            await backend.harness_installations(args, None)

    _run(check())


def test_local_opencode_pty_version_and_checksum(tmp_path):
    from lens_nexus_plugin.local_install import _verify, _version
    import base64
    import hashlib

    assert _version("\x1b[1mopencode\x1b[0m \x1b[2mv\x1b[0m\x1b[1m2.6.7\x1b[0m") == "2.6.7"
    with pytest.raises(ValueError):
        _version("unavailable 2.6.7")
    archive = tmp_path / "archive"
    archive.write_bytes(b"payload")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(b"payload").digest()).decode()
    _verify(archive, integrity)
    archive.write_bytes(b"different")
    with pytest.raises(ValueError):
        _verify(archive, integrity)


def test_local_opencode_cancel_reaps_hidden_command(monkeypatch, tmp_path):
    from lens_nexus_plugin.local_install import LocalInstaller
    monkeypatch.setenv("HOME", str(tmp_path))
    runner = LocalInstaller()
    marker = tmp_path / "started"

    async def command():
        await runner._command("/bin/sh", "-c", "echo $$ > started; exec sleep 60")

    async def check():
        import os
        monkeypatch.setattr(runner, "install", command)
        first = await runner.action(SimpleNamespace(kind="opencode", action="start"), "source")
        for _ in range(100):
            if marker.exists():
                break
            await asyncio.sleep(0.01)
        pid = int(marker.read_text())
        result = await runner.action(SimpleNamespace(kind="opencode", action="cancel", job_id=first.job_id), "source")
        assert result.state == "cancelled"
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)

    _run(check())


def test_local_opencode_captive_portal_is_a_network_error():
    from lens_nexus_plugin.local_install import _reason
    with pytest.raises(json.JSONDecodeError) as portal:
        json.loads("<html>Sign in</html>")
    assert "internet connection" in _reason(portal.value, "preparing")
    assert "maker" in _reason(ValueError("Unsupported CPU"), "preparing")


def test_saved_signin_only_blocks_local_access_when_usable_and_accepted(monkeypatch, tmp_path):
    """Half/stale/foreign/unreadable saved credentials never block local operator access;
    an expired local saved sign-in falls back to local operator access automatically;
    a user-chosen other Gateway with expired sign-in asks to sign in instead of replacing silently;
    a valid saved sign-in stays in use."""
    local_url = "http://127.0.0.1:4199"
    other_url = "http://127.0.0.1:4299"
    missing_legacy = tmp_path / "missing-nexus.json"
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: missing_legacy)
    monkeypatch.setattr(backend_module, "_gateway_discovery", lambda: {"url": local_url, "pid": backend_module.os.getpid()})

    def make_backend(storage: _PairStorage, url: str = local_url, source: str = "discovery"):
        backend = NexusBackend(type("Host", (), {"storage": storage})())

        async def resolve():
            return (url, source)

        monkeypatch.setattr(backend, "_resolve_gateway", resolve)
        return backend

    # 1. Only humanCookie (no csrfToken, no authGatewayUrl): must NOT block local access or recording scope.
    b_half = make_backend(_PairStorage(humanCookie="stale-cookie"))
    assert b_half._has_explicit_credentials(local_url) is False
    half_scope = _run(b_half._recording_auth_scope())
    assert half_scope.configured_unbound is False
    assert half_scope.cookie is None and half_scope.csrf is None

    # 2. Cookie + CSRF for a DIFFERENT Gateway: must NOT block local access or recording scope.
    b_other_gw = make_backend(_PairStorage(
        humanCookie="c-other", csrfToken="x-other", authGatewayUrl="http://127.0.0.1:4101",
    ))
    assert b_other_gw._has_explicit_credentials(local_url) is False
    other_scope = _run(b_other_gw._recording_auth_scope())
    assert other_scope.configured_unbound is False
    assert other_scope.cookie is None and other_scope.csrf is None

    # 3. Unreadable / corrupt / non-dict / invalid-UTF-8 legacy nexus.json: real _resolve_gateway must not raise,
    #    and none of them may block local access or recording scope.
    active_handler = [
        lambda req: httpx.Response(200, json={"status": "ok", "store": "gateway"})
        if req.url.path == "/api/v1/health"
        else httpx.Response(200, json={})
    ]
    _mock_async_client(monkeypatch, lambda req: active_handler[0](req))
    for raw_bytes in (b"{not valid json", b"null", b"[]", b"\xff\xfe\x00invalid"):
        bad_legacy = tmp_path / "corrupt-nexus.json"
        bad_legacy.write_bytes(raw_bytes)
        monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: bad_legacy)
        b_real = NexusBackend(type("Host", (), {"storage": _PairStorage()})())
        resolved_url, resolved_src = _run(b_real._resolve_gateway())
        assert resolved_url == local_url
        assert resolved_src == "discovery"
        assert b_real._has_explicit_credentials(local_url) is False
        corrupt_scope = _run(b_real._recording_auth_scope())
        assert corrupt_scope.configured_unbound is False
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: missing_legacy)

    # 3b. Blank or non-string scoped bearer / cookie / csrf values are rejected cleanly as "no sign-in".
    for bad_val in ("", "   ", 123, [], {}):
        b_bad_bearer = make_backend(_PairStorage(bearer=bad_val, bearerGatewayUrl=local_url))
        assert b_bad_bearer._configured_bearer(local_url) is None
        assert b_bad_bearer._scoped_bearer(local_url) is None
        assert b_bad_bearer._has_explicit_credentials(local_url) is False
        b_bad_pair = make_backend(_PairStorage(humanCookie=bad_val, csrfToken="ok", authGatewayUrl=local_url))
        assert b_bad_pair._scoped_pair(local_url) == (None, "ok")
        assert b_bad_pair._has_explicit_credentials(local_url) is False
        bad_scope = _run(b_bad_pair._recording_auth_scope())
        assert bad_scope.configured_unbound is False
        assert bad_scope.cookie is None and bad_scope.csrf is None

    # 4a. Right address on LOCAL Gateway, but expired (401 on /api/v1/whoami):
    # retires stale local credentials and automatically falls back to local operator auth.
    local_storage = _PairStorage(
        humanCookie="expired-cookie", csrfToken="expired-csrf", authGatewayUrl=local_url,
    )
    b_expired_local = make_backend(local_storage, url=local_url, source="discovery")
    local_auth_calls = []

    async def fake_ensure_local(expected_source=None, *, force_refresh=False):
        if b_expired_local._has_explicit_credentials(local_url):
            return
        local_auth_calls.append(expected_source)
        scope = backend_module.RecordingAuthScope(
            gateway=local_url, source="discovery", generation=b_expired_local._session_source_generation
        )
        b_expired_local._control_scope = scope
        monkeypatch.setattr(b_expired_local._control_auth, "bearer", lambda s: "local-op-tok" if s == scope else None)
        monkeypatch.setattr(b_expired_local._control_auth, "identity", lambda s: ("operator", "default") if s == scope else None)

    monkeypatch.setattr(b_expired_local, "_ensure_local_operator_auth", fake_ensure_local)

    def expired_local_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok", "store": "gateway"})
        if request.url.path == "/api/v1/whoami":
            if request.headers.get("authorization") == "Bearer local-op-tok":
                return httpx.Response(200, json={
                    "kind": "human", "locality": "local", "entityKind": "local.human",
                    "tier": "admin", "scopes": ["agent:lifecycle"],
                })
            return httpx.Response(401, json={"error": "not logged in"})
        return httpx.Response(200, json={})

    active_handler[0] = expired_local_handler
    res_local = _run(b_expired_local.status(None, None))
    assert res_local.connected is True
    assert res_local.write_authenticated is True
    assert len(local_auth_calls) == 1
    assert local_storage.get("humanCookie") is None
    assert local_storage.get("csrfToken") is None

    # 4b. User-chosen OTHER Gateway with expired sign-in: must NOT silently replace with local access; asks to sign in.
    other_storage = _PairStorage(
        gatewayChoice="manual", gatewayUrl=other_url,
        humanCookie="expired-other", csrfToken="expired-csrf", authGatewayUrl=other_url,
    )
    b_expired_other = make_backend(other_storage, url=other_url, source="storage")
    other_local_calls = []

    async def forbid_local_auth(expected_source=None, *, force_refresh=False):
        other_local_calls.append(expected_source)

    monkeypatch.setattr(b_expired_other, "_ensure_local_operator_auth", forbid_local_auth)

    def expired_other_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok", "store": "gateway"})
        if request.url.path == "/api/v1/whoami":
            return httpx.Response(401, json={"error": "not logged in"})
        return httpx.Response(200, json={})

    active_handler[0] = expired_other_handler
    res_other = _run(b_expired_other.status(None, None))
    assert res_other.connected is True
    assert res_other.write_authenticated is False
    assert "sign in" in (res_other.error or "").lower()
    assert other_storage.get("humanCookie") == "expired-other"

    # 5. Valid saved sign-in for active Gateway stays in use (does NOT fall back to local operator auth).
    valid_storage = _PairStorage(
        humanCookie="valid-cookie", csrfToken="valid-csrf", authGatewayUrl=local_url,
    )
    b_valid = make_backend(valid_storage, url=local_url, source="discovery")
    valid_local_calls = []

    async def track_local(expected_source=None, *, force_refresh=False):
        if not b_valid._has_explicit_credentials(local_url):
            valid_local_calls.append(expected_source)

    monkeypatch.setattr(b_valid, "_ensure_local_operator_auth", track_local)

    def valid_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok", "store": "gateway"})
        if request.url.path == "/api/v1/whoami":
            return httpx.Response(200, json={
                "kind": "human", "locality": "local", "entityKind": "local.human",
                "tier": "admin", "scopes": ["agent:lifecycle"],
            })
        return httpx.Response(200, json={})

    active_handler[0] = valid_handler
    res_valid = _run(b_valid.status(None, None))
    assert res_valid.connected is True
    assert res_valid.write_authenticated is True
    assert res_valid.agent_lifecycle_authorized is True
    assert valid_local_calls == []
    assert valid_storage.get("humanCookie") == "valid-cookie"

    # 6. An unrelated HTTP 401 on another route (not /api/v1/whoami) must NEVER clear a valid saved sign-in.
    def unrelated_401_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/some-other-endpoint":
            return httpx.Response(401, json={"error": "upstream token invalid"})
        return httpx.Response(200, json={})

    active_handler[0] = unrelated_401_handler
    client, _ = _run(b_valid._client())
    resp = _run(client.get("/api/v1/some-other-endpoint"))
    _run(client.aclose())
    assert resp.status_code == 401
    assert valid_storage.get("humanCookie") == "valid-cookie"
    assert valid_storage.get("csrfToken") == "valid-csrf"

    # 7. A stale whoami 401 from an older credential must NEVER clear a newer login that replaced it mid-flight.
    race_storage = _PairStorage(
        humanCookie="old-cookie", csrfToken="old-csrf", authGatewayUrl=local_url,
    )
    b_race = make_backend(race_storage, url=local_url, source="discovery")

    def race_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok", "store": "gateway"})
        if request.url.path == "/api/v1/whoami":
            # Simulate a fresh login landing while the old whoami probe was in flight.
            race_storage.set("humanCookie", "fresh-cookie")
            race_storage.set("csrfToken", "fresh-csrf")
            return httpx.Response(401, json={"error": "not logged in"})
        return httpx.Response(200, json={})

    active_handler[0] = race_handler
    _run(b_race.status(None, None))
    assert race_storage.get("humanCookie") == "fresh-cookie"
    assert race_storage.get("csrfToken") == "fresh-csrf"
