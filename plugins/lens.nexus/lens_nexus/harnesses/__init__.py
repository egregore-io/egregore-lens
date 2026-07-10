"""Per-harness policy submodules (Earl 2026-07-11: harnesses sometimes need
managing differently — one submodule each, mirroring the daemon's
crates/harness/{claude,codex,...} layout).

Policy surface (grows as divergences appear):
- ``terminal_attach_command(kind, name)`` — a subprocess command Lens hosts
  in a local pty INSTEAD of the daemon terminal endpoint, or None for the
  default daemon-pty lane.
- ``steers_via_pty(kind)`` — True when mid-turn STEER works by writing the
  message into the agent's pty (claude: the TUI treats mid-turn input as
  steering context). False = steer unsupported; the UI disables the control.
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


def steers_via_pty(kind: str | None) -> bool:
    """True when this harness accepts mid-turn steering over its pty."""
    module = _MODULES.get(kind or "")
    return bool(getattr(module, "STEER_VIA_PTY", False)) if module else False
