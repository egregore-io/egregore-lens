"""Daemon-lifetime supervisor for the portable scheduler, independent of Lens."""
from __future__ import annotations

from contextlib import closing
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import threading
import time

from .nexus_loops import atomic_write
from .nexus_loops_fallback import FallbackLoopService
from .nexus_loops_runner import operator_environment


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
    try:
        check = subprocess.run(["nexus", "--json", "whoami"], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2, env=operator_environment())
    except (OSError, subprocess.TimeoutExpired):
        return None
    return boot if check.returncode == 0 and boot == _boot_id() else None


def _worker_locked(state_dir):
    uri = (state_dir / "worker.sqlite3").resolve().as_uri() + "?mode=rw"
    try:
        with closing(sqlite3.connect(uri, uri=True, timeout=0)) as conn:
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
    except (OSError, ValueError, KeyError, TypeError):
        return False


def supervise(state_dir, shutdown, *, probe=live_boot, worker_factory=FallbackLoopService, interval=2):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    # One publisher per state directory, including while waiting for Nexus.
    # SQLite releases this lease on process death on all supported platforms.
    with closing(sqlite3.connect(state_dir / "companion.sqlite3", timeout=0)) as lease:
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
