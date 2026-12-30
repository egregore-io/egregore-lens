"""Who the Gateway is told a request is from: the operator, Lens, or a Lens child."""
import asyncio
import hashlib
import json
from pathlib import Path
import struct
import sys
import time
from types import ModuleType, SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as plugin
from lens_nexus_plugin import daemon_ipc, program_authority
from lens_nexus_plugin.bridge_models import (
    NexusDmAgentArgs, NexusDmArgs, NexusPostArgs,
    NexusPromptArgs, NexusSteerArgs,
)
from lens_nexus_plugin.program_authority import OPERATOR_KEY_LOCKED, OperatorKeyLocked, ProgramUnavailable
from lens_nexus_plugin.tests.test_dm_gateway_selector import _fenced_backend

ORIGIN = "http://localhost:19999"
REAL_CLIENT = httpx.AsyncClient
REAL_PROOF = program_authority.operator_proof


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    """The local desktop: Lens holds its own control credential, nobody signed in."""
    backend, state, requests, _ = _fenced_backend(monkeypatch, tmp_path)
    backend._host.storage_dir = tmp_path
    monkeypatch.setattr(backend, "_signed_in_human", lambda _gateway: False)
    return SimpleNamespace(backend=backend, state=state, requests=requests, home=tmp_path)


def _locked(*_args):
    raise OperatorKeyLocked()


def _session_text(kind):
    return kind(name="worker", agentId="a_worker", sessionId="s_worker", message="typed text",
                clientMessageId="typed-1", expectedGatewayUrl=ORIGIN)


def test_desktop_text_carries_the_login_proof_and_lens_as_carrier(desktop):
    asyncio.run(desktop.backend.dm(NexusDmArgs(name="worker", message="question"), None))
    asyncio.run(desktop.backend.post(NexusPostArgs(thread="room", message="post"), None))
    assert len(desktop.requests) == 2
    for request in desktop.requests:
        assert request.headers["x-nexus-operator-proof"] == "test-proof"
        assert request.headers["x-nexus-carrier-token"] == "nx_sys_test_lens"
        for header in ("cookie", "x-nexus-program-token", "x-nexus-author", "x-nexus-operator-token"):
            assert header not in request.headers
        assert "nx_sys_" not in request.content.decode()


def test_a_signed_in_person_is_the_author_and_needs_no_login_proof(monkeypatch, tmp_path):
    backend, _, requests, _ = _fenced_backend(monkeypatch, tmp_path, "cookie")
    monkeypatch.setattr(program_authority, "operator_proof", _locked)
    asyncio.run(backend.dm(NexusDmArgs(name="worker", message="question"), None))
    request, = requests
    assert request.headers["cookie"] == "nexus_human=human; nexus_csrf=csrf"
    assert request.headers["x-nexus-csrf"] == "csrf"
    assert request.headers["x-nexus-carrier-token"] == "nx_sys_test_lens"
    assert "x-nexus-operator-proof" not in request.headers


def test_without_the_login_key_no_typed_text_leaves_on_any_route(desktop, monkeypatch):
    monkeypatch.setattr(program_authority, "operator_proof", _locked)
    for call in (
        lambda: desktop.backend.dm(NexusDmArgs(name="worker", message="typed text"), None),
        lambda: desktop.backend.post(NexusPostArgs(thread="room", message="typed text"), None),
    ):
        with pytest.raises(plugin.PluginCommandError, match=OPERATOR_KEY_LOCKED):
            asyncio.run(call())
    receipt = asyncio.run(desktop.backend.dm_agent(NexusDmAgentArgs(
        agentId="a_worker", message="typed text", idempotencyKey="k",
        expectedGatewayUrl=ORIGIN), None))
    assert receipt.status == "refused" and OPERATOR_KEY_LOCKED in receipt.reason
    monkeypatch.setattr(desktop.backend, "_bind_session_stream_emitter", lambda _app: None)
    for send, kind in ((desktop.backend.prompt, NexusPromptArgs), (desktop.backend.steer, NexusSteerArgs)):
        result = asyncio.run(send(_session_text(kind), None))
        assert result.error == OPERATOR_KEY_LOCKED
    assert desktop.requests == []
    stored = [p for p in desktop.home.rglob("*") if p.is_file() and b"typed text" in p.read_bytes()]
    assert stored == []


@pytest.mark.parametrize("bearer, personal", [
    ("nx_dev_phone", True), ("nx_sys_program", False), ("nx_script_job", False),
    ("nx_op_borrowed", False), ("nx_at_scoped", False), ("unknown-shape", False),
])
def test_only_a_persons_own_token_replaces_the_login_proof(monkeypatch, tmp_path, bearer, personal):
    backend, _, requests, _ = _fenced_backend(monkeypatch, tmp_path)
    backend._host.storage = SimpleNamespace(
        get={"bearer": bearer, "bearerGatewayUrl": ORIGIN}.get)
    asyncio.run(backend.dm(NexusDmArgs(name="worker", message="question"), None))
    request, = requests
    assert ("x-nexus-operator-proof" in request.headers) is not personal
    monkeypatch.setattr(program_authority, "operator_proof", _locked)
    if not personal:
        with pytest.raises(plugin.PluginCommandError, match=OPERATOR_KEY_LOCKED):
            asyncio.run(backend.dm(NexusDmArgs(name="worker", message="question"), None))
        assert len(requests) == 1


def test_each_route_asks_for_its_own_kind_of_proof(desktop, monkeypatch):
    """The Gateway accepts a prompt proof only for a prompt, and so on."""
    asked = []

    def proof(target, _body, action="human_send"):
        asked.append((action, sorted(target)))
        raise OperatorKeyLocked()

    monkeypatch.setattr(program_authority, "operator_proof", proof)
    monkeypatch.setattr(desktop.backend, "_bind_session_stream_emitter", lambda _app: None)
    with pytest.raises(plugin.PluginCommandError):
        asyncio.run(desktop.backend.dm(NexusDmArgs(name="worker", message="text"), None))
    asyncio.run(desktop.backend.prompt(_session_text(NexusPromptArgs), None))
    asyncio.run(desktop.backend.steer(_session_text(NexusSteerArgs), None))
    assert asked == [("human_send", ["name", "verb"]), ("human_prompt", ["agentId", "sessionId"]),
                     ("human_steer", ["agentId", "sessionId"])]


@pytest.mark.parametrize("route, kind", [("prompt", NexusPromptArgs), ("steer", NexusSteerArgs)])
def test_a_gateway_change_during_the_proof_stores_and_sends_nothing(desktop, monkeypatch, route, kind):
    dispatched = []

    def proof(_target, _body, _action):
        desktop.state["gateway"] = "http://localhost:21000"
        return "test-proof"

    async def reader(*_args, **_kwargs):
        dispatched.append("steer")

    monkeypatch.setattr(program_authority, "operator_proof", proof)
    monkeypatch.setattr(desktop.backend, "_bind_session_stream_emitter", lambda _app: None)
    monkeypatch.setattr(desktop.backend, "_session_reader", reader)
    monkeypatch.setattr("lens_nexus.resources.sessions.SessionStream.enqueue_input",
                        lambda *_a, **_k: dispatched.append("prompt"))
    before = desktop.backend._session_source_generation
    result = asyncio.run(getattr(desktop.backend, route)(_session_text(kind), None))
    assert desktop.backend._session_source_generation == before
    assert "Gateway changed" in result.error
    assert dispatched == [] and desktop.requests == []
    assert [p for p in desktop.home.rglob("*") if p.is_file() and b"typed text" in p.read_bytes()] == []


@pytest.mark.parametrize("signed_in", [False, True])
def test_program_notices_use_only_the_child_identity(monkeypatch, tmp_path, signed_in):
    backend, _, requests, _ = _fenced_backend(monkeypatch, tmp_path, "cookie")
    monkeypatch.setattr(program_authority, "operator_proof", _locked)
    if not signed_in:
        backend._host.storage.get = {}.get
    with pytest.raises(plugin.NexusProtocolError):
        asyncio.run(backend._notify_as_program(
            ORIGIN, "a_worker", "Review required",
            source="lens.action-board", child="lens.action-board", idempotency_key="review",
        ))
    request, = requests
    assert request.url.path == "/api/v1/notifications"
    assert request.headers["x-nexus-program-token"] == "nx_sys_test_lens.action-board"
    assert json.loads(request.content)["source"] == "lens.action-board"
    for header in ("cookie", "x-nexus-csrf", "authorization", "x-nexus-carrier-token", "x-nexus-operator-proof"):
        assert header not in request.headers


@pytest.mark.parametrize("failure", ["revoked", "gateway changed"])
def test_a_failed_identity_or_changed_gateway_sends_nothing(desktop, monkeypatch, failure):
    async def token(_origin, child=None, *, denied=None):
        if failure == "revoked":
            raise ProgramUnavailable("revoked")
        desktop.state["gateway"] = "http://localhost:21000"
        return "nx_sys_secret"

    monkeypatch.setattr(program_authority, "program_token", token)
    with pytest.raises(plugin.PluginCommandError) as refused:
        asyncio.run(desktop.backend.dm(NexusDmArgs(name="worker", message="hello"), None))
    assert "nx_sys_" not in str(refused.value)
    desktop.state["gateway"] = ORIGIN
    with pytest.raises(plugin.PluginCommandError) as notice_err:
        asyncio.run(desktop.backend._notify_as_program(
            ORIGIN, "a_worker", "Review required",
            source="lens.action-board", child="lens.action-board", idempotency_key="review",
        ))
    assert "nx_sys_" not in str(notice_err.value)
    assert desktop.requests == []


@pytest.mark.parametrize("second_status", [200, 401])
def test_a_rejected_notice_token_is_replaced_once(desktop, monkeypatch, second_status):
    denials, sent = [], []

    async def token(_origin, child=None, *, denied=None):
        denials.append(denied)
        return "nx_sys_new" if denied else "nx_sys_old"

    def gateway(request):
        sent.append(request)
        if len(sent) == 1:
            return httpx.Response(401)
        return httpx.Response(second_status, json={"messageId": "m_one"})

    monkeypatch.setattr(program_authority, "program_token", token)
    monkeypatch.setattr(plugin.httpx, "AsyncClient",
                        lambda **kw: REAL_CLIENT(**{**kw, "transport": httpx.MockTransport(gateway)}))
    coro = desktop.backend._notify_as_program(
        ORIGIN, "a_worker", "Review required",
        source="lens.action-board", child="lens.action-board", idempotency_key="review",
    )
    if second_status == 200:
        assert asyncio.run(coro).message_id == "m_one"
    else:
        with pytest.raises(Exception):
            asyncio.run(coro)
    assert denials == [None, "nx_sys_old"]
    assert [r.headers["x-nexus-program-token"] for r in sent] == ["nx_sys_old", "nx_sys_new"]
    assert sent[0].content == sent[1].content


class _Locked(Exception):
    pass


@pytest.fixture
def signer(monkeypatch):
    calls = []
    module = ModuleType("egregore.nexus.program")
    module.OperatorSessionLockedError = _Locked
    module.sign_operator_action_sync = lambda **kw: calls.append(kw) or "signed"
    for name in ("egregore", "egregore.nexus"):
        if name not in sys.modules:
            package = ModuleType(name)
            package.__path__ = []
            monkeypatch.setitem(sys.modules, name, package)
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", module)
    from lens import program_identity

    info = SimpleNamespace(agent_id="a_lens", daemon_boot_id="boot", operator_session_unlocked=True)
    monkeypatch.setattr(program_identity, "program_info", lambda: info)
    return SimpleNamespace(calls=calls, module=module, info=info)


def test_before_the_desktop_sign_in_the_signer_is_not_even_asked(signer):
    signer.info.operator_session_unlocked = False
    with pytest.raises(OperatorKeyLocked):
        REAL_PROOF({"verb": "dm"}, "text")
    assert signer.calls == []


def test_the_proof_covers_the_exact_recipient_and_text(signer):
    target = {"verb": "dm", "name": "zoë", "agentId": "a_worker"}
    assert REAL_PROOF(target, "héllo") == "signed"
    canonical = '{"agentId":"a_worker","name":"zoë","verb":"dm"}'
    assert signer.calls == [{
        "action": "human_send", "daemon_boot_id": "boot", "carrier_agent_id": "a_lens",
        "target_digest": hashlib.sha256(canonical.encode()).hexdigest(),
        "body_sha256": hashlib.sha256("héllo".encode()).hexdigest(),
    }]
    assert program_authority.session_target("a_one", "s_one") == {"agentId": "a_one", "sessionId": "s_one"}
    assert program_authority.session_target("a_one", "s_one", "laptop")["node"] == "laptop"


@pytest.mark.parametrize("failure, expected", [
    (_Locked("private"), OperatorKeyLocked), (ValueError("private"), ProgramUnavailable),
])
def test_signer_failures_are_typed_and_say_nothing_private(signer, failure, expected):
    def fail(**_kwargs):
        raise failure

    signer.module.sign_operator_action_sync = fail
    with pytest.raises(expected) as raised:
        REAL_PROOF({"verb": "dm"}, "text")
    assert "private" not in str(raised.value)


@pytest.mark.parametrize("code, words", [
    ("unauthorized_carrier", "does not accept this copy of Lens"), ("invalid_request", "could not sign"),
])
def test_a_signer_refusal_is_told_in_our_own_words(signer, code, words):
    class Refused(Exception):
        pass

    refused = Refused("private detail")
    refused.code = code

    def refuse(**_kwargs):
        raise refused

    signer.module.sign_operator_action_sync = refuse
    with pytest.raises(ProgramUnavailable, match=words) as raised:
        REAL_PROOF({"verb": "dm"}, "text")
    assert "private" not in str(raised.value)


def test_a_build_without_the_signer_sdk_is_locked(monkeypatch):
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)
    with pytest.raises(OperatorKeyLocked):
        REAL_PROOF({"verb": "dm"}, "text")


def test_typed_frames_carry_the_proof_without_changing_the_message():
    from lens_nexus_plugin.program_authority import TypedAuthor

    author = TypedAuthor(carrier="nx_sys_private", proof="signed")
    assert author.frame_fields() == {"operatorProof": "signed", "carrierToken": "nx_sys_private"}
    assert "nx_sys_private" not in repr(author) and "signed" not in repr(author)


def test_rename_is_a_daemon_command_from_the_lens_program(tmp_path):
    received = []
    # A Unix socket path has a short limit, so it stays relative to the sandbox root.
    socket = tmp_path / "d.sock"

    async def scenario():
        async def serve(reader, writer):
            size, = struct.unpack(">I", await reader.readexactly(4))
            request = json.loads(await reader.readexactly(size))
            received.append(request)
            raw = json.dumps({"version": 1, "requestId": request["requestId"],
                              "result": {"agentId": "a_worker", "name": "builder"}}).encode()
            writer.write(struct.pack(">I", len(raw)) + raw)
            await writer.drain()
            writer.close()

        server = await asyncio.start_unix_server(serve, path=str(socket))
        (tmp_path / "daemon-ipc-endpoint.json").write_text(json.dumps({
            "version": 1, "path": str(socket), "token": "endpoint", "daemonBootId": "boot",
            "createdAt": int(time.time() * 1000)}))
        try:
            return await daemon_ipc.rename_agent("a_worker", "builder", nexus_home=tmp_path)
        finally:
            server.close()
            await server.wait_closed()

    assert asyncio.run(scenario())["name"] == "builder"
    request, = received
    assert request["call"] == {
        "mode": "command", "commandId": request["call"]["commandId"], "kind": "admin.rename",
        "params": {"source": "a_worker", "target": "builder"}}
    caller = request["caller"]
    assert (caller["kind"], caller["tier"], caller["name"]) == ("system", "system", "lens")


def test_the_plugin_never_writes_past_the_daemon_or_smuggles_operator_tokens():
    """No direct DB writes anywhere; legacy operator fallback stays strictly bounded."""
    root = Path(plugin.__file__).parent
    banned_everywhere = ("INSERT INTO command_intents",)
    bounded_fallback_only = {
        "local.operator.token": {"daemon_ipc.py"},
        '"sessionId": "local-operator"': {"daemon_ipc.py"},
        "x-nexus-operator-token": {"recording_auth.py"},
    }
    found = []
    for path in root.rglob("*.py"):
        if "tests" in path.parts:
            continue
        content = path.read_text()
        for text in banned_everywhere:
            if text in content:
                found.append(f"{path.name}: {text}")
        for text, allowed_files in bounded_fallback_only.items():
            if text in content and path.name not in allowed_files:
                found.append(f"{path.name}: {text}")
    assert found == []
