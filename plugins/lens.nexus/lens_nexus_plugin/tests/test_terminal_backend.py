"""Step 4: NexusBackend terminal verbs — attach registry + strict errors."""

import asyncio
import base64
import json
import os
from types import SimpleNamespace

import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusTerminalAttachArgs,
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
    from lens_nexus.models import Member
    from pydantic import ValidationError

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    discovery = tmp_path / "gateway.json"
    discovery.write_text(json.dumps({"url": "http://gw", "pid": os.getpid()}))
    backend = NexusBackend(_Host())
    rows = [Member(name="harbor", sessionId=session, agentId=agent, presence="online", agent="codex")
            for session, agent in (("s_wrong", "a_wrong"), ("s_right", "a_right"))]
    client = SimpleNamespace(members=SimpleNamespace(list=AsyncMock(return_value=SimpleNamespace(members=rows))))
    source = AsyncMock(return_value=(client, "http://gw", None))
    monkeypatch.setattr(backend, "_captured_source", source)
    spawn = AsyncMock(return_value=_FakeAttach())
    monkeypatch.setattr(backend_module.SubprocessTerminalAttach, "spawn", spawn)
    args = dict(expectedGatewayUrl="http://gw", agentId="a_right", sessionId="s_right")
    _run(backend.terminal_attach(NexusTerminalAttachArgs(**args), _AppHandle()))
    assert source.await_args.args == ("http://gw",)
    assert spawn.await_args.args[0] == ["nexus", "pty-attach", "s_right"]

    for changes in ({"sessionId": "s_wrong"}, {"agentId": "a_wrong"}):
        with pytest.raises(PluginCommandError, match="session"):
            _run(backend.terminal_attach(NexusTerminalAttachArgs(name="harbor", **{**args, **changes}), _AppHandle()))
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
            NexusTerminalAttachArgs(name="harbor", **{k: v for k, v in args.items() if k != key})


def test_terminal_attach_no_manifest_raises_loud(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_TERMINAL_MANIFEST_DIR", str(tmp_path))  # empty dir
    backend = NexusBackend(_Host())

    async def fake_member(name):
        from lens_nexus_plugin.bridge_models import NexusMember
        return NexusMember(
            name="harbor", sessionId="s_harbor", agent="claude", role=None,
            presence="online", currentWork=None,
        )

    monkeypatch.setattr(backend, "_member_for_agent", fake_member)

    with pytest.raises(PluginCommandError, match="no live terminal"):
        _run(
            backend.terminal_attach(
                NexusTerminalAttachArgs(name="harbor"), _AppHandle()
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
    """Per-harness policy (Owner 2026-07-11): codex has no daemon pty — its
    terminal is a local pty hosting `nexus attach <name>`."""
    from lens_nexus_plugin import backend as backend_module
    backend = NexusBackend(_Host())
    spawned = []

    async def fake_member(name):
        from lens_nexus_plugin.bridge_models import NexusMember
        return NexusMember(
            name="codey3", sessionId="s_codey3", agent="codex", role=None,
            presence="online", currentWork=None,
        )

    class _FakeSub:
        attach_id = "sub1"

        @classmethod
        async def spawn(cls, command, emit, attach_id):
            spawned.append(command)
            return cls()

    monkeypatch.setattr(backend, "_member_for_agent", fake_member)
    monkeypatch.setattr(backend_module, "SubprocessTerminalAttach", _FakeSub)

    result = _run(
        backend.terminal_attach(NexusTerminalAttachArgs(name="codey3"), _AppHandle())
    )
    assert spawned == [["nexus", "attach", "codey3"]]
    assert result.attach_id in backend._terminals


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
    for method in ("prompt", "terminal_input", "_member_for_agent", "_get", "_post_json"):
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

        def send_steer(self, text, *, client_message_id, agent_id=None):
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

        def send_steer(self, text, *, client_message_id, agent_id=None):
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
        "error": "Sign in to message agents — no human identity is stored. Complete the Nexus sign-in, then try again.",
    }
    assert not (tmp_path / "submission-inspection.sqlite3").exists()
