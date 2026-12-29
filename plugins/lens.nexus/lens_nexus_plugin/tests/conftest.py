"""Nexus plugin tests run as a registered Lens in an unlocked login session.

No test may reach a real daemon or signer. Tests about a missing key, a revoked
program or a rotated token replace these stand-ins themselves."""
from functools import wraps
from weakref import WeakSet

import pytest

from lens_nexus_plugin import program_authority


@pytest.fixture(autouse=True)
def registered_lens(monkeypatch):
    async def program_token(_origin, child=None, *, denied=None):
        return f"nx_sys_test_{child or 'lens'}"

    async def daemon_caller(_nexus_home=None):
        return {"name": "lens", "project": "default", "agentId": "a_lens", "sessionId": "s_lens",
                "runtimeId": "s_lens", "kind": "system", "tier": "system", "locality": "local",
                "clientKey": "test-client-key"}

    async def login_epoch():
        return "test-login"

    async def probe_program_auth(_nexus_home=None):
        return program_authority.ProgramAuthProbe(
            mode="program",
            reason="delegated",
            boot_id="boot-test",
            enforced=True,
        )

    monkeypatch.setattr(program_authority, "login_epoch", login_epoch)
    monkeypatch.setattr(program_authority, "program_token", program_token)
    monkeypatch.setattr(program_authority, "daemon_caller", daemon_caller)
    monkeypatch.setattr(program_authority, "probe_program_auth", probe_program_auth)
    monkeypatch.setattr(program_authority, "operator_proof", lambda *_args: "test-proof")


@pytest.fixture(autouse=True)
def stop_observe_readers(monkeypatch):
    """A reconnect from a previous test must never consume the next test's socket."""
    from lens_nexus_plugin.projections.observe import ObserveReader

    tracked = WeakSet()  # Do not extend the lifetime of a finished reader.
    initialize = ObserveReader.__init__

    @wraps(initialize)
    def track(reader, *args, **kwargs):
        initialize(reader, *args, **kwargs)
        tracked.add(reader)

    monkeypatch.setattr(ObserveReader, "__init__", track)
    yield
    readers = list(tracked)
    for reader in readers:
        if reader._thread.is_alive():
            ObserveReader.stop(reader)  # Tests may replace an instance’s stop with a spy.
    for reader in readers:
        if reader._thread.ident is not None:  # Some tests deliberately stub Thread.start.
            reader._thread.join(timeout=2)
        assert not reader._thread.is_alive(), "observe reader still running after teardown"
