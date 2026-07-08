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

    async def fake_resolve(name):
        return "s_harbor"

    monkeypatch.setattr(backend, "_session_id_for_agent", fake_resolve)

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
