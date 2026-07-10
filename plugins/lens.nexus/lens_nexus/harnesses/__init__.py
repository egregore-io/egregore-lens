"""Per-harness policy submodules (Earl 2026-07-11: harnesses sometimes need
managing differently — one submodule each, mirroring the daemon's
crates/harness/{claude,codex,...} layout).

Policy surface (grows as divergences appear):
- ``terminal_attach_command(kind, name)`` — a subprocess command Lens hosts
  in a local pty INSTEAD of the daemon terminal endpoint, or None for the
  default daemon-pty lane.
"""

from __future__ import annotations

from lens_nexus.harnesses import claude, codex, hermes, opencode

_MODULES = {
    "claude": claude,
    "codex": codex,
    "hermes": hermes,
    "opencode": opencode,
}


def terminal_attach_command(kind: str | None, name: str) -> list[str] | None:
    """The local command hosting this harness's terminal, or None (daemon pty)."""
    module = _MODULES.get(kind or "")
    if module is None:
        return None
    builder = getattr(module, "terminal_attach_command", None)
    if builder is None:
        return None
    return builder(name)
