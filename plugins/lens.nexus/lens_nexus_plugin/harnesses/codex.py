"""Codex policy — the ONE harness whose terminal is `nexus attach` (Owner
2026-07-11): headed codex runs an app-server (transport codex-appserver, no
daemon pty), so Lens opens a local terminal hosting the CLI and nexus owns
the per-transport capability."""

from __future__ import annotations

STEER_VIA_WEBSTREAM = True


def terminal_attach_command(name: str) -> list[str]:
    return ["nexus", "attach", name]
