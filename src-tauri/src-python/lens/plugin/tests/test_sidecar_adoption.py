"""Sidecar single-instance adoption (contract C6 §4): a sidecar that exits
rc=0 immediately is joining an existing instance — status becomes "adopted"
and the supervisor must NOT enter the backoff-relaunch loop."""

from __future__ import annotations

import time
from types import SimpleNamespace

from lens.plugin.sidecar import SidecarSupervisor


def _manifest(command: list[str], restart: str = "backoff"):
    decl = SimpleNamespace(
        id="gateway", command=command, env={}, restart=restart, health=None,
    )
    return SimpleNamespace(id="lens.test", sidecars=[decl])


def _wait_for(supervisor: SidecarSupervisor, status: str, timeout: float = 5.0) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        current = supervisor.status("gateway")
        if current == status:
            return current
        time.sleep(0.05)
    return supervisor.status("gateway")


def test_clean_exit_is_adopted_not_relaunched():
    supervisor = SidecarSupervisor(_manifest(["true"]))
    supervisor.start_all()
    try:
        assert _wait_for(supervisor, "adopted") == "adopted"
        # stays adopted — no relaunch loop respawned a process
        time.sleep(0.2)
        assert supervisor.status("gateway") == "adopted"
        assert "gateway" in supervisor._processes  # noqa: SLF001 — the joined
        # process handle remains recorded; no NEW process was launched
    finally:
        supervisor.stop_all()


def test_nonzero_exit_keeps_failure_path():
    supervisor = SidecarSupervisor(_manifest(["false"], restart="never"))
    supervisor.start_all()
    try:
        assert _wait_for(supervisor, "stopped") == "stopped"
    finally:
        supervisor.stop_all()
