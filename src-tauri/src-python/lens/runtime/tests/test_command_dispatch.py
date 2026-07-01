"""resolve_wire + dispatch — the shared frontend-name → command surface.

Every python-side transport (electron bridge, mcp, tests) routes through these,
so the bare/old → namespaced name reconciliation lives here, once.
"""
import asyncio

import pytest

from lens.runtime.app import construct_services
from lens.runtime.command import dispatch, resolve_wire


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_resolve_wire_namespaced_bare_and_renamed():
    construct_services()
    assert resolve_wire("sessions.new_session") == "sessions.new_session"  # namespaced, direct
    assert resolve_wire("new_session") == "sessions.new_session"           # unique bare method
    assert resolve_wire("list_scaffolds") == "scaffolds.list"              # migration rename alias
    assert resolve_wire("get_profile") == "profile.get"
    assert resolve_wire("logs.search") == "logs.search"


def test_resolve_wire_unknown_raises():
    construct_services()
    with pytest.raises(KeyError):
        resolve_wire("definitely_not_a_command")


def test_dispatch_runs_a_command(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.scaffolds.registry.install_frontend_log_handler", lambda *a, **k: None
    )
    construct_services()
    res = _run(dispatch("list_scaffolds", {}, object()))
    assert hasattr(res, "scaffolds")  # scaffolds.list → ScaffoldListResult
