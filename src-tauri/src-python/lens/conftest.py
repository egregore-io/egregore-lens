"""Shared pytest fixtures for the whole ``lens`` package.

The wire-command registry (``lens.runtime.command._REGISTRY``) and the
registered wire-domain set (``_EXTRA_DOMAINS``) are module-global: service
construction and plugin loading write into them for the lifetime of the
process. Without isolation, a test that loads the bundled plugins poisons
every later test that loads them again ("wire is already registered" — the
deviant-behavior row 12 ordering failure).

This autouse fixture makes every test hermetic: each test starts from the
registry state it imported and its writes are rolled back afterwards.
"""

import os

import pytest

from lens.runtime import command as _command


@pytest.fixture(autouse=True)
def _isolate_wire_registry():
    saved_registry = dict(_command._REGISTRY)
    saved_domains = set(_command._EXTRA_DOMAINS)
    yield
    _command._REGISTRY.clear()
    _command._REGISTRY.update(saved_registry)
    _command._EXTRA_DOMAINS.clear()
    _command._EXTRA_DOMAINS.update(saved_domains)


@pytest.fixture
def nexus_cli_identity(tmp_path, monkeypatch):
    """Replay the Nexus whoami response for CLI subprocesses in an isolated home."""
    for key in list(os.environ):
        if key.startswith("NEXUS_"):
            monkeypatch.delenv(key)
    home = tmp_path / "nexus-home"
    home.mkdir(mode=0o700)
    executable = tmp_path / "nexus-caller"
    executable.write_text(
        "#!/bin/sh\n"
        '[ "$*" = "--json whoami" ] || exit 2\n'
        """echo '{"id":"a_s_sender","name":"sender","agentId":"a_s_sender","sessionId":"s_sender","tier":"agent","project":"default","presence":"online"}'\n"""
    )
    executable.chmod(0o700)
    monkeypatch.setenv("NEXUS_BIN", str(executable))
    monkeypatch.setenv("NEXUS_HOME", str(home))
    monkeypatch.setenv("NEXUS_SESSION_ID", "s_sender")
    monkeypatch.setenv("NEXUS_AGENT_ID", "a_s_sender")
    monkeypatch.setenv("NEXUS_NAME", "sender")
