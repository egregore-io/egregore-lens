"""Daemon-lifetime supervisor for the portable scheduler, independent of Lens."""
from __future__ import annotations

from contextlib import closing
import json
import logging
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import threading
import time

from .nexus_loops import atomic_write
from .nexus_loops_fallback import FallbackLoopService
from .nexus_cli import NexusCliError, resolve_nexus_executable
from .nexus_loops_runner import loop_environment

logger = logging.getLogger(__name__)


def _emit_loop_event(event: str, summary: str, *, outcome: str = "fail", data: dict | None = None) -> None:
    try:
        from lens.trace_context import emit_lens_nexus_event

        emit_lens_nexus_event(
            event=event,
            level="warn",
            component="lens.nexus.loops",
            outcome=outcome,
            summary=summary,
            data=data,
        )
    except Exception:
        pass


def _directory():
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    return state / "nexus-loops/in-process"


def _boot_id():
    home = Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus")
    try:
        with (home / "daemon-ipc-endpoint.json").open("rb") as source:
            entry = json.loads(source.read(8193))
        generation = entry["daemonBootId"]
        if entry["version"] == 1 and isinstance(generation, str) and 0 < len(generation) <= 128:
            return generation
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def live_boot():
    # whoami is a read-shaped query to the authenticated boot endpoint. A
    # surviving manifest after a daemon crash does not establish readiness.
    boot = _boot_id()
    if not boot:
        return None
    # The standalone companion has no desktop identity or Lens host package.
    try:
        from lens import desktop_proof
    except ImportError:
        desktop_proof = None
    if desktop_proof and desktop_proof.is_desktop_backend():
        home = Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus")
        try:
            desktop_proof.read_desktop_status(home, "whoami", 2, boot=boot)
        except ValueError:
            return None
        return boot if boot == _boot_id() else None
    try:
        cli = resolve_nexus_executable()
        check = subprocess.run([cli, "--json", "whoami"], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2, env=loop_environment())
    except (OSError, subprocess.TimeoutExpired, NexusCliError) as exc:
        err_kind = type(exc).__name__
        logger.warning("[loops.companion.probe_failed] live_boot whoami probe failed (%s)", err_kind)
        _emit_loop_event(
            "loops.companion.probe_failed",
            f"loops companion live_boot probe failed ({err_kind})",
            outcome="timeout" if isinstance(exc, subprocess.TimeoutExpired) else "fail",
            data={"probe": "live_boot", "error_type": err_kind},
        )
        return None
    return boot if check.returncode == 0 and boot == _boot_id() else None


def _worker_locked(state_dir):
    worker_path = Path(state_dir) / "worker.sqlite3"
    try:
        from lens.plugin.data import open_relational_handle
    except ImportError:
        open_relational_handle = None
    try:
        if open_relational_handle is not None:
            handle = open_relational_handle(
                owner_plugin="lens.nexus",
                slug="loops-worker",
                tables=("lease",),
                durability="rebuildable",
                storage_class="transport",
                retention="24h",
                path_override=worker_path,
            )
            ctx = handle.connect(
                mode="rw",
                timeout=0.0,
                isolation_level="",
                journal_mode=None,
                create=False,
            )
        else:
            uri = worker_path.resolve().as_uri() + "?mode=rw"
            ctx = closing(sqlite3.connect(uri, uri=True, timeout=0))  # standalone-companion-only
        with ctx as conn:
            conn.execute("BEGIN IMMEDIATE")
    except sqlite3.OperationalError as err:
        return "locked" in str(err)
    return False


def companion_ready(state_dir):
    """Check the daemon generation AND a currently elected scheduler worker."""
    root = Path(state_dir)
    try:
        mark = root / "companion-ready.json"
        age = time.time() - mark.stat().st_mtime
        if age < 0 or age > 10:
            return False
        boot = json.loads(mark.read_text())["boot"]
        return bool(boot and _worker_locked(root) and boot == live_boot())
    except FileNotFoundError:
        # Normal state when the standalone companion is not installed/running
        # (Lens uses the in-process fallback scheduler instead). Not an error.
        logger.debug("[loops.companion.not_running] companion-ready.json absent in %s", root)
        return False
    except (OSError, ValueError, KeyError, TypeError) as exc:
        err_kind = type(exc).__name__
        logger.warning("[loops.companion.probe_failed] companion_ready check failed (%s)", err_kind)
        _emit_loop_event(
            "loops.companion.probe_failed",
            f"loops companion readiness probe failed ({err_kind})",
            data={"probe": "companion_ready", "error_type": err_kind},
        )
        return False


def supervise(state_dir, shutdown, *, probe=live_boot, worker_factory=FallbackLoopService, interval=2):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    # One publisher per state directory, including while waiting for Nexus.
    # SQLite releases this lease on process death on all supported platforms.
    try:
        from lens.plugin.data import open_relational_handle
    except ImportError:
        open_relational_handle = None
    if open_relational_handle is not None:
        lease_handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="loops-companion",
            tables=("lease",),
            durability="rebuildable",
            storage_class="transport",
            retention="24h",
            path_override=state_dir / "companion.sqlite3",
        )
        lease_ctx = lease_handle.connect(
            mode="rw",
            timeout=0.0,
            isolation_level="",
            journal_mode=None,
        )
    else:
        lease_ctx = closing(sqlite3.connect(state_dir / "companion.sqlite3", timeout=0))  # standalone-companion-only
    with lease_ctx as lease:
        try:
            lease.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as error:
            if "locked" in str(error):
                return
            raise
        mark = state_dir / "companion-ready.json"
        mark.unlink(missing_ok=True)
        boot = None
        thread = None
        stopping = threading.Event()
        ready = threading.Event()
        try:
            while not shutdown.is_set():
                current = probe()
                if thread and (current != boot or not thread.is_alive()):
                    reason = "worker_exited" if not thread.is_alive() else "boot_changed"
                    logger.warning(
                        "[loops.companion.worker_restarted] stopping companion worker (%s)",
                        reason,
                    )
                    _emit_loop_event(
                        "loops.companion.worker_restarted",
                        f"loops companion worker restarting ({reason})",
                        outcome="retry",
                        data={"reason": reason},
                    )
                    mark.unlink(missing_ok=True)
                    stopping.set()
                    thread.join()
                    thread = None
                    boot = None
                if current and not thread:
                    boot = current
                    stopping = threading.Event()
                    ready = threading.Event()
                    worker = worker_factory(state_dir)
                    thread = threading.Thread(target=worker.serve, args=(stopping,),
                                              kwargs={"on_ready": ready.set}, name="nexus-loops")
                    thread.start()
                if thread and thread.is_alive() and ready.is_set():
                    if not mark.exists():
                        atomic_write(mark, json.dumps({"boot": boot}).encode())
                    else:
                        mark.touch()
                shutdown.wait(interval)
        finally:
            mark.unlink(missing_ok=True)
            stopping.set()
            if thread:
                thread.join()


def main():
    shutdown = threading.Event()
    for name in ("SIGTERM", "SIGINT"):
        signal.signal(getattr(signal, name), lambda *_: shutdown.set())
    supervise(_directory(), shutdown)
