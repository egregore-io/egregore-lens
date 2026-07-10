"""Step 4: NexusBackend terminal verbs — attach registry + strict errors."""

import asyncio
import base64

import pytest

from lens.plugin import PluginCommandError
from lens_nexus.backend import NexusBackend
from lens_nexus.schemas import (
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
        from lens_nexus.schemas import NexusMember
        return NexusMember(
            name="hugo", sessionId="s_hugo", agent="claude", role=None,
            presence="online", currentWork=None,
        )

    monkeypatch.setattr(backend, "_member_for_agent", fake_member)

    with pytest.raises(PluginCommandError, match="no live terminal"):
        _run(
            backend.terminal_attach(
                NexusTerminalAttachArgs(name="hugo"), _AppHandle()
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
    """Per-harness policy (Earl 2026-07-11): codex has no daemon pty — its
    terminal is a local pty hosting `nexus attach <name>`."""
    from lens_nexus import backend as backend_module
    backend = NexusBackend(_Host())
    spawned = []

    async def fake_member(name):
        from lens_nexus.schemas import NexusMember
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


def test_steer_writes_into_claude_pty_and_rejects_unsupported(monkeypatch, tmp_path):
    """Steer (Earl 2026-07-11): mid-turn injection rides the agent's pty for
    claude; harnesses without the lane reject LOUDLY (message not sent)."""
    from lens_nexus import backend as backend_module
    from lens_nexus.schemas import NexusMember, NexusSteerArgs

    backend = NexusBackend(_Host())
    writes = []

    async def fake_member_claude(name):
        return NexusMember(
            name="peter", sessionId="s_peter", agent="claude", role=None,
            presence="online", currentWork=None,
        )

    class _FakeEndpoint:
        pass

    class _FakeAttachCls:
        def __init__(self):
            self.closed = False

        @classmethod
        async def open(cls, endpoint, emit, attach_id):
            return cls()

        async def write_input(self, data):
            writes.append(data)

        async def close(self):
            self.closed = True

    monkeypatch.setattr(backend, "_member_for_agent", fake_member_claude)
    monkeypatch.setattr(
        backend_module, "read_terminal_endpoint_manifest", lambda sid: _FakeEndpoint()
    )
    monkeypatch.setattr(backend_module, "TerminalAttach", _FakeAttachCls)

    _run(backend.steer(NexusSteerArgs(name="peter", message="look at X instead"), _AppHandle()))
    assert writes == [b"look at X instead\r"]

    async def fake_member_codex(name):
        return NexusMember(
            name="codey3", sessionId="s_c", agent="codex", role=None,
            presence="online", currentWork=None,
        )

    monkeypatch.setattr(backend, "_member_for_agent", fake_member_codex)
    with pytest.raises(PluginCommandError, match="steer is not supported"):
        _run(backend.steer(NexusSteerArgs(name="codey3", message="x"), _AppHandle()))
