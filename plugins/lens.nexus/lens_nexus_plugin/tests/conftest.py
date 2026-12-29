"""Nexus plugin tests run as a registered Lens in an unlocked login session.

No test may reach a real daemon or signer. Tests about a missing key, a revoked
program or a rotated token replace these stand-ins themselves."""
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
