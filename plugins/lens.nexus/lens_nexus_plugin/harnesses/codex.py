"""Codex policy — the ONE harness whose terminal is `nexus attach` (Operator
): headed codex runs an app-server (transport codex-appserver, no
daemon pty), so Lens opens a local terminal hosting the CLI and nexus owns
the per-transport capability."""

from __future__ import annotations

from pathlib import Path

from lens_nexus_plugin.nexus_cli import resolve_nexus_executable

STEER_VIA_WEBSTREAM = True


def terminal_attach_command(
    name: str,
    *,
    session_id: str | None = None,
    nexus_home: Path | None = None,
) -> list[str]:
    nexus_bin = resolve_nexus_executable(nexus_home=nexus_home)
    # Session-only attach cannot revive a replacement or resolve a namesake.
    if session_id is not None:
        return [nexus_bin, "pty-attach", session_id]
    return [nexus_bin, "attach", name]
