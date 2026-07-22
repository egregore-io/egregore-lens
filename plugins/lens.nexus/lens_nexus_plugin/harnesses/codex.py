"""Codex policy — the ONE harness whose terminal is `nexus attach` (Earl
2026-07-11): headed codex runs an app-server (transport codex-appserver, no
daemon pty), so Lens opens a local terminal hosting the CLI and nexus owns
the per-transport capability."""

from __future__ import annotations

from lens_nexus_plugin.harnesses.base import StructuredCommandModelAdapter

STEER_VIA_WEBSTREAM = True
MODEL_ADAPTER = StructuredCommandModelAdapter("codex")


def terminal_attach_command(name: str) -> list[str]:
    return ["nexus", "attach", name]
