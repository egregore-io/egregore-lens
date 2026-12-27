"""Per-harness policy submodules (harnesses sometimes need
managing differently — one submodule each, mirroring the daemon's
crates/harness/{claude,codex,...} layout).

Policy surface (grows as divergences appear):
- ``terminal_attach_command(kind, name)`` — a subprocess command Lens hosts
  in a local pty INSTEAD of the daemon terminal endpoint, or None for the
  default daemon-pty lane.
- ``supports_steer(kind)`` — True when a harness has an explicit mid-turn
  lane. Claude writes to its pty; Codex uses the Nexus WebStream/native
  ``turn/steer`` path. Unsupported harnesses never get the affordance.
"""

from __future__ import annotations

from lens_nexus_plugin.harnesses import claude, codex, hermes, opencode

_MODULES = {
    "claude": claude,
    "codex": codex,
    "hermes": hermes,
    "opencode": opencode,
}


def terminal_attach_command(
    kind: str | None,
    name: str,
    *,
    session_id: str | None = None,
    nexus_home: object = None,
) -> list[str] | None:
    """The local command hosting this harness's terminal, or None (daemon pty)."""
    module = _MODULES.get(kind or "")
    if module is None:
        return None
    builder = getattr(module, "terminal_attach_command", None)
    if builder is None:
        return None
    if nexus_home is not None:
        return builder(name, session_id=session_id, nexus_home=nexus_home)
    return builder(name, session_id=session_id)


def steers_via_pty(kind: str | None) -> bool:
    """True when this harness accepts mid-turn steering over its pty."""
    module = _MODULES.get(kind or "")
    return bool(getattr(module, "STEER_VIA_PTY", False)) if module else False


def steers_via_webstream(kind: str | None) -> bool:
    """True when this harness steers through the session WebStream."""
    module = _MODULES.get(kind or "")
    return bool(getattr(module, "STEER_VIA_WEBSTREAM", False)) if module else False


def supports_steer(kind: str | None) -> bool:
    """True only for harnesses with a real, explicit mid-turn lane."""
    return steers_via_pty(kind) or steers_via_webstream(kind)
