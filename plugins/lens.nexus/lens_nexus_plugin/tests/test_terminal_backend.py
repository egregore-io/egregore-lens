"""Step 4: NexusBackend terminal verbs — attach registry + strict errors."""

import asyncio
import base64

import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusTerminalAttachArgs,
    NexusTerminalDetachArgs,
    NexusTerminalInputArgs,
    NexusTerminalResizeArgs,
)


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


def test_redirect_for_every_harness_uses_the_daemon_adapter(monkeypatch):
    """Lens never guesses harness transport or writes directly to its PTY."""
    from lens_nexus_plugin.bridge_models import NexusMember, NexusSteerArgs

    backend = NexusBackend(_Host())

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

    async def fake_member(name):
        harness, _delivery = harnesses[name]
        return NexusMember(
            name=name,
            sessionId=f"s_{name}",
            agentId=f"a_{name}",
            agent=harness,
            role=None,
            presence="online",
            currentWork=None,
        )

    async def fake_session_reader(
        name, _expected_session_id=None, _expected_agent_id=None
    ):
        return readers[name]

    monkeypatch.setattr(backend, "_member_for_agent", fake_member)
    monkeypatch.setattr(backend, "_session_reader", fake_session_reader)

    for name in ("codey3", "peter", "open"):
        result = _run(
            backend.steer(
                NexusSteerArgs(name=name, message="change course"),
                _AppHandle(),
            )
        )
        assert result.delivery == harnesses[name][1]
        assert readers[name].sent[0][0] == "change course"
        assert readers[name].sent[0][2] == f"a_{name}"

    with pytest.raises(PluginCommandError, match="redirect is not supported"):
        _run(
            backend.steer(
                NexusSteerArgs(name="hermes", message="x"), _AppHandle()
            )
        )


def test_codex_webstream_steer_error_stays_loud(monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusMember, NexusSteerArgs

    backend = NexusBackend(_Host())

    async def fake_member(name):
        return NexusMember(
            name="codey3", sessionId="s_c", agent="codex", role=None,
            presence="online", currentWork=None,
        )

    class _RejectingWebStream:
        client_message_id = None

        def send_steer(self, text, *, client_message_id, agent_id=None):
            self.client_message_id = client_message_id

        def steer_result(self, client_message_id):
            if client_message_id != self.client_message_id:
                return None
            return {
                "t": "steer.err",
                "clientMessageId": client_message_id,
                "status": 409,
                "error": "active turn changed",
            }

    reader = _RejectingWebStream()

    async def fake_reader(
        name, _expected_session_id=None, _expected_agent_id=None
    ):
        return reader

    monkeypatch.setattr(backend, "_member_for_agent", fake_member)
    monkeypatch.setattr(backend, "_session_reader", fake_reader)
    with pytest.raises(PluginCommandError, match="active turn changed"):
        _run(backend.steer(NexusSteerArgs(name="codey3", message="x"), _AppHandle()))
