"""Every backend command the plugin's UI invokes is registered by
``register(host)``.

Live defect 2026-11-25 (Owner's window on 42b72f6e): ``channel_roster`` was
added to ``NexusBackend`` and called by the UI, but never registered, so
every channel visit failed with "unknown command 'nexus.channel_roster'"
and no channel row was offered list item answers. Tests called the method
directly or mocked the invoke, so nothing went through ``register``. This
scans the UI's literal ``invoke("<name>")`` calls (a multi-line generic
included) and checks each one against what ``register`` gives the host.
"""
from __future__ import annotations

import re
from pathlib import Path

from lens_nexus_plugin import backend as backend_module

_UI = Path(backend_module.__file__).resolve().parents[1] / "ui"
# `.invoke("name"`, `.invoke<T>("name"` and the store's `this.read<T>("name"`
# wrapper; a generic over several lines with one level of nested angle
# brackets included.
_INVOKE = re.compile(r"(?:\.invoke|this\.read)\s*(?:<(?:[^<>]|<[^<>]*>)*>)?\s*\(\s*[\"']([a-z_][a-z0-9_]*)[\"']", re.S)


def _invoked() -> set[str]:
    names: set[str] = set()
    for path in sorted(_UI.rglob("*.ts*")):
        if ".test." in path.name or "__tests__" in path.parts or path.suffix not in (".ts", ".tsx"):
            continue
        names.update(_INVOKE.findall(path.read_text(encoding="utf-8")))
    return names


class _Host:
    """Records what ``register`` gives the host; nothing else is needed."""

    def __init__(self) -> None:
        self.commands: list[str] = []

    def command(self, fn) -> None:
        self.commands.append(fn.__name__)


def test_the_scan_sees_the_ui_calls_including_multi_line_generics():
    invoked = _invoked()
    assert {"status", "members", "post"} <= invoked
    assert "channel_roster" in invoked


def test_every_command_the_ui_invokes_is_registered():
    host = _Host()
    backend_module.register(host)
    missing = sorted(_invoked() - set(host.commands))
    assert missing == []
