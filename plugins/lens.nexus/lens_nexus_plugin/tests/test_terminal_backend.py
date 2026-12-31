"""Step 4: NexusBackend terminal verbs — attach registry + strict errors."""

import asyncio
import base64
import json
import os
from types import SimpleNamespace

import pytest

@pytest.fixture(autouse=True)
def _pin_resolved_nexus_cli(monkeypatch):
    from lens_nexus_plugin.harnesses import codex as codex_harness
    monkeypatch.setattr(codex_harness, "resolve_nexus_executable", lambda **_kw: "/opt/nexus/bin/nexus")

from lens.plugin import PluginCommandError
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusStatusResult,
    NexusTerminalAttachArgs,
    NexusTerminalStartArgs,
    NexusTerminalDetachArgs,
    NexusTerminalInputArgs,
    NexusTerminalResizeArgs,
)
from lens_nexus_plugin.submission_recovery import SubmissionJournal


class _Storage:
    def get(self, key, default=None):
        return default


class _Host:
    storage = _Storage()


class _AppHandle:
    def __init__(self):
        self.events = []

    def emit(self, event, payload):
        self.events.append((event, payload))


class _FakeAttach:
    def __init__(self):
        self.inputs = []
        self.resizes = []
        self.closed = False

    async def write_input(self, data):
        self.inputs.append(data)

    async def write_resize(self, cols, rows):
        self.resizes.append((cols, rows))

    async def close(self):
        self.closed = True


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_exact_terminal_uses_session_only_even_for_same_name_and_refuses_stale_tuple(monkeypatch, tmp_path):
    from unittest.mock import AsyncMock
    from pydantic import ValidationError

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    discovery = tmp_path / "gateway.json"
    discovery.write_text(json.dumps({"url": "http://gw", "pid": os.getpid()}))
    backend = NexusBackend(_Host())
    async def local_agent(selector):
        return {"agent":{"agentId":"a_right", "name":"integrator", "disabled":False},
                "runtimes":[{"agentId":"a_right", "runtimeId":"s_right", "harness":"codex", "active":True}]}
    local_read = AsyncMock(side_effect=local_agent)
    monkeypatch.setattr(backend_module, "read_local_terminal_agent", local_read)
    spawn = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module.SubprocessTerminalAttach, "spawn", spawn)
    args = dict(expectedGatewayUrl="http://gw", agentId="a_right", sessionId="s_right")
    _run(backend.terminal_attach(NexusTerminalAttachArgs(**args), _AppHandle()))
    local_read.assert_awaited_once_with("a_right")
    assert spawn.await_args.args[0] == ["/opt/nexus/bin/nexus", "pty-attach", "s_right"]

    for changes in ({"sessionId": "s_wrong"}, {"agentId": "a_wrong"}):
        with pytest.raises(PluginCommandError, match="session"):
            _run(backend.terminal_attach(NexusTerminalAttachArgs(name="integrator", **{**args, **changes}), _AppHandle()))
    assert spawn.await_count == 1
    # The same stable IDs can exist in a second local or port-forwarded Gateway.
    # Its valid roster cannot authorize access to the local daemon's PTY.
    discovery.write_text(json.dumps({"url": "http://other", "pid": os.getpid()}))
    with pytest.raises(PluginCommandError, match="local"):
        _run(backend.terminal_attach(NexusTerminalAttachArgs(**args), _AppHandle()))
    discovery.unlink()
    with pytest.raises(PluginCommandError, match="local"):
        _run(backend.terminal_attach(NexusTerminalAttachArgs(**args), _AppHandle()))
    assert spawn.await_count == 1
    for key in args:
        with pytest.raises(ValidationError):
            NexusTerminalAttachArgs(name="integrator", **{k: v for k, v in args.items() if k != key})


@pytest.mark.parametrize("discovered", [False, True])
def test_terminal_bridge_uses_local_home_and_http_requires_discovery(monkeypatch, tmp_path, discovered):
    from unittest.mock import AsyncMock

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    local = "http://127.0.0.1:4100"
    if discovered:
        (tmp_path / "gateway.json").write_text(json.dumps({"url": local, "pid": os.getpid()}))
    backend = NexusBackend(_Host())
    lookup = AsyncMock(return_value={
        "agent": {"agentId": "a_local", "name": "worker"},
        "runtimes": [{"agentId": "a_local", "runtimeId": "s_local", "active": True, "harness": "codex"}],
    })
    spawn = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module, "read_local_terminal_agent", lookup)
    monkeypatch.setattr(backend_module.SubprocessTerminalAttach, "spawn", spawn)

    def attach(origin):
        args = NexusTerminalAttachArgs(expectedGatewayUrl=origin, agentId="a_local", sessionId="s_local")
        _run(backend.terminal_attach(args, _AppHandle()))

    attach("bridge://local")
    lookup.assert_awaited_once_with("a_local")
    assert spawn.await_args.args[0] == ["/opt/nexus/bin/nexus", "pty-attach", "s_local"]
    if discovered:
        attach(local)
    else:
        with pytest.raises(PluginCommandError, match="terminal Gateway"):
            attach(local)
    for other in ("http://127.0.0.1:4101", "bridge://other"):
        with pytest.raises(PluginCommandError, match="terminal Gateway"):
            attach(other)
    assert spawn.await_count == (2 if discovered else 1)

    def move_home(_selector):
        monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "replacement"))
        return lookup.return_value

    lookup.side_effect = move_home
    with pytest.raises(PluginCommandError, match="home changed"):
        attach("bridge://local")
    assert spawn.await_count == (2 if discovered else 1)


def test_where_no_local_terminal_opens_the_window_is_told_and_a_request_is_refused_plainly(monkeypatch):
    from unittest.mock import AsyncMock

    def told():
        return NexusStatusResult(configured=True, connected=True).model_dump().get("localAgentTerminals", True)

    assert told() is True
    monkeypatch.setattr("lens_nexus_plugin.terminal.terminal.local_agent_terminals_supported", lambda: False)
    monkeypatch.setattr(backend_module, "local_agent_terminals_supported", lambda: False)
    assert told() is False
    backend = NexusBackend(_Host())
    with pytest.raises(PluginCommandError, match="on this computer yet") as refused:
        _run(backend.terminal_attach(NexusTerminalAttachArgs(name="integrator"), _AppHandle()))
    assert refused.value.kind == "unsupported"

    # An agent on a linked computer comes over the Gateway.
    monkeypatch.setattr(backend, "_gateway_ws_auth", AsyncMock(return_value=("http://gw", {}, [], None, None, None)))
    opened = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module.RemoteTerminalAttach, "open", opened)
    _run(backend.terminal_attach(NexusTerminalAttachArgs(
        expectedGatewayUrl="http://gw", agentId="a_far", sessionId="s_far", node="laptop"), _AppHandle()))
    opened.assert_awaited_once()


def test_terminal_attach_no_manifest_raises_loud(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_TERMINAL_MANIFEST_DIR", str(tmp_path))  # empty dir
    backend = NexusBackend(_Host())

    from unittest.mock import AsyncMock
    monkeypatch.setattr(backend_module, "read_local_terminal_agent", AsyncMock(return_value={
        "agent":{"agentId":"a_integrator", "name":"integrator"},
        "runtimes":[{"agentId":"a_integrator", "runtimeId":"s_integrator", "harness":"claude", "active":True}]}))

    with pytest.raises(PluginCommandError, match="no live terminal"):
        _run(
            backend.terminal_attach(
                NexusTerminalAttachArgs(name="integrator"), _AppHandle()
            )
        )
    # nothing registered on a failed attach
    assert backend._terminals == {}


def test_terminal_input_decodes_base64_and_writes():
    backend = NexusBackend(_Host())
    fake = _FakeAttach()
    backend._terminals["a1"] = fake

    _run(
        backend.terminal_input(
            NexusTerminalInputArgs(
                attach_id="a1", data=base64.b64encode(b"echo hi\n").decode()
            ),
            _AppHandle(),
        )
    )
    assert fake.inputs == [b"echo hi\n"]


def test_terminal_resize_forwards_cols_rows():
    backend = NexusBackend(_Host())
    fake = _FakeAttach()
    backend._terminals["a1"] = fake
    _run(
        backend.terminal_resize(
            NexusTerminalResizeArgs(attach_id="a1", cols=100, rows=30), _AppHandle()
        )
    )
    assert fake.resizes == [(100, 30)]


def test_terminal_input_unknown_attach_raises():
    backend = NexusBackend(_Host())
    with pytest.raises(PluginCommandError, match="unknown terminal attach"):
        _run(
            backend.terminal_input(
                NexusTerminalInputArgs(attach_id="nope", data=""), _AppHandle()
            )
        )


def test_terminal_detach_closes_and_deregisters():
    backend = NexusBackend(_Host())
    fake = _FakeAttach()
    backend._terminals["a1"] = fake
    _run(
        backend.terminal_detach(
            NexusTerminalDetachArgs(attach_id="a1"), _AppHandle()
        )
    )
    assert fake.closed is True
    assert "a1" not in backend._terminals


def test_terminal_detach_unknown_is_noop():
    backend = NexusBackend(_Host())
    # detach of an unknown attach is a graceful no-op (idempotent close)
    result = _run(
        backend.terminal_detach(
            NexusTerminalDetachArgs(attach_id="gone"), _AppHandle()
        )
    )
    assert result.ok is True


def test_terminal_attach_codex_hosts_nexus_attach_cli(monkeypatch):
    """Per-harness policy: codex has no daemon pty — its
    terminal is a local pty hosting `nexus attach <name>`."""
    from lens_nexus_plugin import backend as backend_module
    backend = NexusBackend(_Host())
    spawned = []

    from unittest.mock import AsyncMock
    monkeypatch.setattr(backend_module, "read_local_terminal_agent", AsyncMock(return_value={
        "agent":{"agentId":"a_codey3", "name":"codey3"},
        "runtimes":[{"agentId":"a_codey3", "runtimeId":"s_codey3", "harness":"codex", "active":True}]}))

    class _FakeSub:
        attach_id = "sub1"

        @classmethod
        async def spawn(cls, command, emit, attach_id):
            spawned.append(command)
            return cls()

    monkeypatch.setattr(backend_module, "SubprocessTerminalAttach", _FakeSub)

    result = _run(
        backend.terminal_attach(NexusTerminalAttachArgs(name="codey3"), _AppHandle())
    )
    assert spawned == [["/opt/nexus/bin/nexus", "pty-attach", "s_codey3"]]
    assert result.attach_id in backend._terminals


def test_terminal_attach_codex_forwards_optional_initial_size(monkeypatch):
    from unittest.mock import AsyncMock

    backend = NexusBackend(_Host())
    monkeypatch.setattr(
        backend_module,
        "read_local_terminal_agent",
        AsyncMock(
            return_value={
                "agent": {"agentId": "a_codey3", "name": "codey3"},
                "runtimes": [
                    {
                        "agentId": "a_codey3",
                        "runtimeId": "s_codey3",
                        "harness": "codex",
                        "active": True,
                    }
                ],
            }
        ),
    )
    spawn = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module.SubprocessTerminalAttach, "spawn", spawn)

    _run(
        backend.terminal_attach(
            NexusTerminalAttachArgs(name="codey3", cols=118, rows=36), _AppHandle()
        )
    )
    assert spawn.await_args.args[0] == ["/opt/nexus/bin/nexus", "pty-attach", "s_codey3"]
    assert spawn.await_args.kwargs == {"cols": 118, "rows": 36}


_STEER_GATEWAY = "http://localhost:19999"


def _steer_backend(monkeypatch, tmp_path, *, authenticated=True):
    values = (
        {"bearer": "test-steer-token", "bearerGatewayUrl": _STEER_GATEWAY}
        if authenticated else {}
    )
    host = _Host()
    host.storage = SimpleNamespace(get=values.get)
    host.storage_dir = tmp_path
    backend = NexusBackend(host)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setattr(
        backend_module, "_legacy_config_path", lambda: tmp_path / "absent-config.json"
    )

    async def resolve_gateway():
        return _STEER_GATEWAY, "test"

    async def forbidden_fallback(*args, **kwargs):
        pytest.fail("steer must use its exact daemon adapter, without prompt/PTY/HTTP fallback")

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    for method in ("prompt", "terminal_input", "_local_members", "_get", "_post_json"):
        monkeypatch.setattr(backend, method, forbidden_fallback)
    return backend


def test_redirect_for_every_harness_uses_the_daemon_adapter(monkeypatch, tmp_path):
    """Lens never guesses harness transport or writes directly to its PTY."""
    from lens_nexus_plugin.bridge_models import NexusSteerArgs

    backend = _steer_backend(monkeypatch, tmp_path)
    bindings = []

    class _FakeWebStream:
        def __init__(self, delivery=None, error=None):
            self.delivery = delivery
            self.error = error
            self.sent = []

        def send_steer(self, text, *, client_message_id, agent_id=None, authorship=None):
            self.sent.append((text, client_message_id, agent_id))

        def steer_result(self, client_message_id):
            if self.error:
                return {
                    "t": "steer.err",
                    "clientMessageId": client_message_id,
                    "status": 422,
                    "error": self.error,
                }
            return {
                "t": "steer.ack",
                "sessionId": self.session_id,
                "clientMessageId": client_message_id,
                "accepted": True,
                "delivery": self.delivery,
                "turnId": "turn-1",
            }

    harnesses = {
        "codey3": ("codex", "native_steer"),
        "peter": ("claude", "interrupt_and_send"),
        "open": ("opencode", "interrupt_and_send"),
        "hermes": ("hermes", None),
    }
    readers = {
        name: _FakeWebStream(
            delivery=delivery,
            error="redirect is not supported" if delivery is None else None,
        )
        for name, (_harness, delivery) in harnesses.items()
    }

    async def fake_session_reader(
        name, _expected_session_id=None, _expected_agent_id=None, *, expected_gateway_url=None
    ):
        bindings.append((name, _expected_session_id, _expected_agent_id, expected_gateway_url))
        readers[name].session_id = _expected_session_id
        return readers[name]

    monkeypatch.setattr(backend, "_session_reader", fake_session_reader)

    for name in ("codey3", "peter", "open"):
        result = _run(
            backend.steer(
                NexusSteerArgs(
                    name=name, agentId=f"a_{name}", sessionId=f"s_{name}",
                    expectedGatewayUrl=_STEER_GATEWAY,
                    message="change course", clientMessageId=f"redirect-{name}",
                ),
                _AppHandle(),
            )
        )
        assert result.model_dump() == {
            "accepted": True, "sessionId": f"s_{name}",
            "delivery": harnesses[name][1], "turnId": "turn-1",
        }
        assert readers[name].sent == [("change course", f"redirect-{name}", f"a_{name}")]

    result = _run(
        backend.steer(
            NexusSteerArgs(
                name="hermes", agentId="a_hermes", sessionId="s_hermes",
                expectedGatewayUrl=_STEER_GATEWAY, message="x", clientMessageId="redirect-hermes",
            ), _AppHandle(),
        )
    )
    assert result.model_dump() == {
        "disposition": "ack_pending_uncertain", "sessionId": "s_hermes",
        "clientMessageId": "redirect-hermes", "sourceGeneration": backend._session_source_generation,
    }
    assert readers["hermes"].sent == [("x", "redirect-hermes", "a_hermes")]
    assert bindings == [
        (name, f"s_{name}", f"a_{name}", _STEER_GATEWAY) for name in harnesses
    ]


def test_codex_webstream_steer_error_retains_original_for_inspection(monkeypatch, tmp_path):
    from lens_nexus_plugin.bridge_models import NexusSteerArgs

    backend = _steer_backend(monkeypatch, tmp_path)
    bindings = []

    class _RejectingWebStream:
        def __init__(self):
            self.sent = []

        def send_steer(self, text, *, client_message_id, agent_id=None, authorship=None):
            self.sent.append((text, client_message_id, agent_id))

        def steer_result(self, client_message_id):
            if not self.sent or client_message_id != self.sent[-1][1]:
                return None
            return {
                "t": "steer.err",
                "clientMessageId": client_message_id,
                "status": 409,
                "error": "active turn changed",
            }

    reader = _RejectingWebStream()

    async def fake_reader(
        name, _expected_session_id=None, _expected_agent_id=None, *, expected_gateway_url=None
    ):
        bindings.append((name, _expected_session_id, _expected_agent_id, expected_gateway_url))
        return reader

    monkeypatch.setattr(backend, "_session_reader", fake_reader)
    args = NexusSteerArgs(
        name="codey3", agentId="a_codey3", sessionId="s_c",
        expectedGatewayUrl=_STEER_GATEWAY, message="x", clientMessageId="redirect-original",
    )
    expected = {
        "disposition": "ack_pending_uncertain", "sessionId": "s_c",
        "clientMessageId": "redirect-original", "sourceGeneration": backend._session_source_generation,
    }
    assert _run(backend.steer(args, _AppHandle())).model_dump() == expected
    journal = SubmissionJournal(tmp_path)
    records = journal.pending(backend._submission_scope(_STEER_GATEWAY), "a_codey3", "s_c")
    assert len(records) == 1
    assert records[0] == {
        "clientMessageId": "redirect-original", "commandId": None,
        "gateway": _STEER_GATEWAY, "agentId": "a_codey3", "sessionId": "s_c",
        "name": "codey3", "operation": "steer", "text": "x", "createdAt": records[0]["createdAt"],
    }
    assert records[0]["createdAt"] > 0
    assert _run(backend.steer(args, _AppHandle())).model_dump() == expected
    assert reader.sent == [("x", "redirect-original", "a_codey3")]
    assert bindings == [("codey3", "s_c", "a_codey3", _STEER_GATEWAY)]
    assert journal.pending(backend._submission_scope(_STEER_GATEWAY), "a_codey3", "s_c") == records


def test_unauthenticated_steer_rejects_before_reader_or_journal(monkeypatch, tmp_path):
    from lens_nexus_plugin.bridge_models import NexusSteerArgs

    backend = _steer_backend(monkeypatch, tmp_path, authenticated=False)

    async def forbidden_reader(*args, **kwargs):
        pytest.fail("unauthenticated steer must not acquire a reader")

    monkeypatch.setattr(backend, "_session_reader", forbidden_reader)
    result = _run(backend.steer(NexusSteerArgs(
        name="codey3", agentId="a_codey3", sessionId="s_c",
        expectedGatewayUrl=_STEER_GATEWAY, message="x", clientMessageId="rejected-original",
    ), _AppHandle()))
    assert result.model_dump() == {
        "disposition": "rejected_before_submission", "sessionId": "s_c",
        "clientMessageId": "rejected-original",
        "error": "Lens is not connected to Nexus yet",
    }
    assert not (tmp_path / "submission-inspection.sqlite3").exists()


def test_terminal_opens_and_streams_from_daemon_with_gateway_stopped(monkeypatch, tmp_path):
    from unittest.mock import AsyncMock
    from lens_nexus_plugin.terminal import FRAME_AUTH, FRAME_HELLO, FRAME_OUTPUT, encode_frame, read_frame

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.setenv("NEXUS_TERMINAL_MANIFEST_DIR", str(tmp_path))
    (tmp_path / "gateway.json").write_text(json.dumps({"url":"http://gw", "pid":99999999}))
    backend = NexusBackend(_Host())
    forbidden = AsyncMock(side_effect=AssertionError("terminal must not contact Gateway"))
    monkeypatch.setattr(backend, "_captured_source", forbidden)
    monkeypatch.setattr(backend, "_get", forbidden)
    # The daemon-owned local read, independent of Gateway health.
    local = AsyncMock(return_value={"agent":{"agentId":"a_integrator", "name":"integrator", "disabled":False},
        "runtimes":[{"agentId":"a_integrator", "runtimeId":"s_integrator", "harness":"claude", "active":True, "presence":"online"}]})
    monkeypatch.setattr(backend_module, "read_local_terminal_agent", local, raising=False)

    async def check():
        seen = []
        finish = asyncio.Event()
        async def daemon(reader, writer):
            try:
                seen.extend([await read_frame(reader), await read_frame(reader)])
                writer.write(encode_frame(FRAME_OUTPUT, b"daemon without Gateway"))
                await writer.drain()
                await finish.wait()
                writer.write(encode_frame(FRAME_OUTPUT, b" still streaming"))
                await writer.drain()
                await reader.read()
            finally:
                writer.close()
                await writer.wait_closed()
        path = str(tmp_path / "term.sock")
        server = await asyncio.start_unix_server(daemon, path=path)
        (tmp_path / "s_integrator.json").write_text(json.dumps({"session_id":"s_integrator", "path":path, "token":"test-token"}))
        app = _AppHandle()
        attach_id = None
        try:
            result = await backend.terminal_attach(NexusTerminalAttachArgs(expectedGatewayUrl="http://gw", agentId="a_integrator", sessionId="s_integrator"), app)
            attach_id = result.attach_id
            await backend.terminal_start(NexusTerminalStartArgs(attachId=attach_id), app)
            for _ in range(100):
                if any(e[1].get("kind") == "output" for e in app.events): break
                await asyncio.sleep(.01)
            finish.set()
            for _ in range(100):
                if len([e for e in app.events if e[1].get("kind") == "output"]) == 2: break
                await asyncio.sleep(.01)
            outputs = [base64.b64decode(e[1]["chunk"]) for e in app.events if e[1].get("kind") == "output"]
            assert outputs == [b"daemon without Gateway", b" still streaming"]
            assert seen == [(FRAME_AUTH,b"test-token"),(FRAME_HELLO,b"s_integrator")]
            forbidden.assert_not_awaited()
        finally:
            finish.set()
            if attach_id:
                await backend.terminal_detach(NexusTerminalDetachArgs(attachId=attach_id), app)
            server.close()
            await server.wait_closed()
    _run(check())


def test_terminal_retains_local_source_proof_when_gateway_removes_discovery(monkeypatch, tmp_path):
    from unittest.mock import AsyncMock
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    backend = NexusBackend(_Host())
    backend._remember_local_terminal_gateway({"url":"http://gw"})
    monkeypatch.setattr(backend_module, "read_local_terminal_agent", AsyncMock(return_value={
        "agent":{"agentId":"a_right", "name":"same-name"},
        "runtimes":[{"agentId":"a_right", "runtimeId":"s_right", "harness":"codex", "active":True}]}))
    spawn = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module.SubprocessTerminalAttach, "spawn", spawn)
    args = NexusTerminalAttachArgs(expectedGatewayUrl="http://gw", agentId="a_right", sessionId="s_right")
    _run(backend.terminal_attach(args, _AppHandle()))
    assert spawn.await_args.args[0] == ["/opt/nexus/bin/nexus", "pty-attach", "s_right"]
    # A different Nexus home cannot inherit proof for an older home.
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "another-home"))
    with pytest.raises(PluginCommandError, match="local Nexus home"):
        _run(backend.terminal_attach(args, _AppHandle()))
    assert spawn.await_count == 1


def test_desktop_terminal_signs_lookup_and_attach_before_running_pinned_viewer(monkeypatch, tmp_path):
    from unittest.mock import AsyncMock
    from lens import desktop_proof
    from lens_nexus_plugin import daemon_ipc

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.setattr(desktop_proof, "is_desktop_backend", lambda: True)
    monkeypatch.setattr(daemon_ipc, "_desktop_backend", lambda: True)
    key, _ = desktop_proof.new_key()
    monkeypatch.setattr(daemon_ipc, "_ensure_live_command_key",
                        AsyncMock(return_value=(key, {"daemonBootId": "boot"})))
    (tmp_path / "daemon-ipc-endpoint.json").write_text(json.dumps({
        "version": 1, "path": "/tmp/test.sock", "token": "fixture", "daemonBootId": "boot",
    }))
    descriptor = {"sessionId": "s_local", "backend": "mux",
                  "argv": ["nexus", "terminal-client", "s_local"], "livenessArgv": None}
    receipt = {"sessionId": "s_local"}
    replies = {
        "agent.show": {"agent": {"agentId": "a_local", "name": "worker"}, "runtimes": [
            {"agentId": "a_local", "runtimeId": "s_local", "active": True, "harness": "codex"}]},
        "local.terminal.describe": descriptor,
        "identity.attach": receipt,
    }
    calls, nonces = [], set()

    async def connect(_path):
        reader = asyncio.StreamReader()

        def write(frame):
            request = json.loads(frame[4:])
            call, proof = request["call"], request["operatorProof"]
            assert proof["action"] == "daemon.ipc"
            assert proof["targetDigest"] == desktop_proof.canonical_target_digest(call)
            assert proof["nonce"] not in nonces
            nonces.add(proof["nonce"])
            method = call.get("method") or call["kind"]
            calls.append((call["mode"], method, call["params"]))
            reader.feed_data(daemon_ipc._encode_ipc_frame({
                "version": 1, "requestId": request["requestId"], "result": replies[method],
            }))

        return reader, SimpleNamespace(write=write, drain=AsyncMock(), close=lambda: None, wait_closed=AsyncMock())

    monkeypatch.setattr(asyncio, "open_unix_connection", connect, raising=False)
    spawn = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module.SubprocessTerminalAttach, "spawn", spawn)
    backend = NexusBackend(_Host())
    args = NexusTerminalAttachArgs(expectedGatewayUrl="bridge://local", agentId="a_local", sessionId="s_local")
    _run(backend.terminal_attach(args, _AppHandle()))
    assert calls == [("query", "agent.show", {"agentId": "a_local"}),
                     ("query", "local.terminal.describe", {"target": "s_local"}),
                     ("command", "identity.attach", {"sessionId": "s_local"})]
    assert spawn.await_args.args[0] == ["/opt/nexus/bin/nexus", "terminal-client", "s_local"]
    for response in (receipt, descriptor):
        response["sessionId"] = "s_other"
        with pytest.raises(PluginCommandError, match="confirm terminal"):
            _run(backend.terminal_attach(args, _AppHandle()))
        response["sessionId"] = "s_local"
    assert spawn.await_count == 1
