"""A stand-in for the Lens program identity, for tests that mint Gateway credentials."""
from dataclasses import dataclass

from lens_nexus_plugin import program_authority
from lens_nexus_plugin.daemon_ipc import DaemonIpcUnavailable
from lens_nexus_plugin.program_authority import ProgramUnavailable


@dataclass(frozen=True)
class ProgramIdentity:
    token: str
    name: str
    project: str
    daemon_boot_id: str = "boot-test"


def install_program_identity(monkeypatch, fetch):
    """``fetch(force_refresh=...)`` supplies the token and whose private copies to keep."""
    viewer = [("operator", "default")]

    async def program_token(_origin, child=None, *, denied=None):
        if child is not None:
            return f"nx_sys_test_{child}"
        try:
            identity = await fetch(force_refresh=denied is not None)
        except DaemonIpcUnavailable:
            raise ProgramUnavailable("unavailable") from None
        viewer[0] = (identity.name, identity.project)
        return identity.token

    monkeypatch.setattr(program_authority, "program_token", program_token)
    monkeypatch.setattr(program_authority, "local_viewer", lambda: viewer[0])
