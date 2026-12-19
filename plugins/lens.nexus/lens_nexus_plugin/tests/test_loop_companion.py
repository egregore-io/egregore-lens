"""Daemon generation ownership and standalone installation, using private roots."""
from contextlib import closing
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import threading
import time

import pytest

from lens_nexus_plugin import loop_companion as companion

INSTALLER = Path(__file__).resolve().parents[2] / "loops-companion/install.py"


@pytest.mark.parametrize("linked", [".", "loopworker", "loopworker/module.py"])
def test_destination_preflight_rejects_redirected_paths(tmp_path, linked):
    preflight = runpy.run_path(str(INSTALLER))["preflight"]
    root = tmp_path / "package"
    link = root / linked
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(tmp_path / "unused", target_is_directory=linked != "loopworker/module.py")
    with pytest.raises(SystemExit, match="Unsafe companion installation path"):
        preflight(root, [root / "loopworker/module.py"])


@pytest.mark.parametrize("operation", [[], ["--remove"]], ids=["install", "remove"])
def test_package_preflight_precedes_service_or_file_changes(tmp_path, operation):
    dest = tmp_path / ".local/share/nexus/loops-companion"
    dest.mkdir(parents=True)
    (dest / ".companion-package").write_bytes(b"1\n")
    (dest / "loopworker").symlink_to(tmp_path / "missing", target_is_directory=True)
    env = dict(HOME=str(tmp_path), XDG_CONFIG_HOME=str(tmp_path / "config"), PATH="")
    result = subprocess.run([sys.executable, "-I", str(INSTALLER), "--systemd", *operation],
                            env=env, capture_output=True, text=True)
    assert result.returncode != 0
    assert "Unsafe companion installation path" in result.stderr
    assert (dest / ".companion-package").read_bytes() == b"1\n"
    assert not (tmp_path / "config").exists()


def eventually(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("Companion state did not converge")


def test_endpoint_transitions_retire_worker_before_replacement(tmp_path, monkeypatch):
    active = [None]
    events = []
    class Worker:
        def __init__(self, directory):
            self.directory = directory
        def serve(self, stop, on_ready):
            with closing(sqlite3.connect(self.directory / "worker.sqlite3")) as db:
                db.execute("BEGIN IMMEDIATE")
                events.append("start")
                on_ready()
                stop.wait()
                events.append("stop")
    monkeypatch.setattr(companion, "live_boot", lambda: active[0])
    ended = threading.Event()
    thread = threading.Thread(target=companion.supervise, args=(tmp_path, ended),
                              kwargs=dict(probe=lambda: active[0], interval=0.01, worker_factory=Worker))
    thread.start()
    try:
        eventually(lambda: (tmp_path / "companion.sqlite3").exists())
        assert not companion.companion_ready(tmp_path)
        active[0] = "boot-A"
        eventually(lambda: companion.companion_ready(tmp_path))
        # An additional independently launched service cannot get the lease.
        companion.supervise(tmp_path, threading.Event(), probe=lambda: "boot-A", worker_factory=Worker)
        assert events == ["start"]
        active[0] = "boot-B"
        eventually(lambda: events == ["start", "stop", "start"] and companion.companion_ready(tmp_path))
        active[0] = None
        eventually(lambda: events[-1] == "stop")
        assert not companion.companion_ready(tmp_path)
        active[0] = "boot-C"
        eventually(lambda: companion.companion_ready(tmp_path))
    finally:
        ended.set()
        thread.join(2)
    assert not thread.is_alive()
    assert events == ["start", "stop"] * 3
    assert not companion.companion_ready(tmp_path)


def test_operator_package_install_run_rollback_without_worktree_imports(tmp_path, monkeypatch):
    root = tmp_path / "home"
    bin_dir = root / "bin"
    bin_dir.mkdir(parents=True)
    conf = root / "config"
    state = root / "state"
    nexus_home = root / "nexus"
    nexus_home.mkdir()
    for key, value in dict(HOME=root, XDG_CONFIG_HOME=conf, XDG_STATE_HOME=state, NEXUS_HOME=nexus_home,
                           PATH=str(bin_dir) + os.pathsep + os.defpath).items():
        monkeypatch.setenv(key, str(value))
    fake_cli = bin_dir / "nexus"
    fake_cli.write_text('#!/bin/sh\ntest "$1 $2" = "--json whoami" && test -f "$NEXUS_HOME/online"\n')
    fake_cli.chmod(0o700)
    fake_manager = bin_dir / "systemctl"
    fake_manager.write_text('#!/bin/sh\necho "$*" >> "$HOME/unit-actions"\n')
    fake_manager.chmod(0o700)
    subprocess.run([sys.executable, "-I", str(INSTALLER), "--systemd"], check=True)
    subprocess.run([sys.executable, "-I", str(INSTALLER), "--systemd"], check=True)
    installed = root / ".local/share/nexus/loops-companion"
    unit_dir = conf / "systemd/user"
    service = unit_dir / "lens-nexus-loops-companion.service"
    dropin = unit_dir / "nexus-daemon.service.d/70-lens-nexus-loops.conf"
    assert "PartOf=nexus-daemon.service" in service.read_text()
    assert "Wants=lens-nexus-loops-companion.service" in dropin.read_text()
    assert "--user restart lens-nexus-loops-companion.service" in (root / "unit-actions").read_text()
    (nexus_home / "daemon-ipc-endpoint.json").write_text(json.dumps(dict(version=1, daemonBootId="test-boot")))
    assert companion.live_boot() is None
    (nexus_home / "online").touch()
    fallback = state / "nexus-loops/in-process"
    proc = subprocess.Popen([sys.executable, "-I", str(installed / "start.py")], cwd=root)
    try:
        eventually(lambda: companion.companion_ready(fallback), timeout=8)
    finally:
        proc.terminate()
        proc.wait(timeout=5)
    assert proc.returncode == 0
    assert not companion.companion_ready(fallback)
    subprocess.run([sys.executable, "-I", str(installed / "install.py"), "--systemd", "--remove"], check=True)
    assert not installed.exists() and not service.exists() and not dropin.exists()
    assert (fallback / "schedule.sqlite3").exists()


def test_source_lifetime_and_runs_share_recorded_operator_context(tmp_path, monkeypatch):
    from lens_nexus_plugin.nexus_loops_runner import bus_context, execute
    from lens_nexus_plugin.nexus_loops_systemd import change_source
    import shlex

    bin_dir = tmp_path / "cli"
    bin_dir.mkdir()
    cli = bin_dir / "nexus"
    receipt = tmp_path / "steps"
    nexus_home = tmp_path / "selected-daemon"
    # The process only reports that the boundary held. Its environment and
    # command body must never reach test diagnostics.
    cli.write_text(
        "#!/bin/sh\n"
        f'test "$NEXUS_HOME" = {shlex.quote(str(nexus_home))} || exit 1\n'
        'test -z "${NEXUS_CLIENT_KEY-}${OPENAI_API_KEY-}" || exit 2\n'
        f'printf "%s\\n" "$1" >> {shlex.quote(str(receipt))}\n'
    )
    cli.chmod(0o700)
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))
    monkeypatch.setenv("NEXUS_CLIENT_KEY", "private-fixture")
    monkeypatch.setenv("OPENAI_API_KEY", "private-fixture")
    monkeypatch.setenv("PATH", str(bin_dir) + os.pathsep + os.defpath)
    record = dict(bus=bus_context(), kind="reminder", delivery="wake", name="Example",
                  command="Fixture message", target="test", source="test-source")
    change_source(record, "register")
    monkeypatch.setenv("PATH", os.defpath)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "different-daemon"))
    assert execute(record) == 0
    change_source(record, "rm")
    assert receipt.read_text().splitlines() == ["source", "push", "notify", "source"]


def test_companion_ready_absent_marker_does_not_warn_probe_failed(tmp_path, monkeypatch, caplog):
    """Missing companion-ready.json is normal when running in-process fallback
    (not a probe failure); corrupt markers must still emit loops.companion.probe_failed."""
    import logging

    emitted: list[dict] = []
    monkeypatch.setattr(
        companion,
        "_emit_loop_event",
        lambda event, summary, **kw: emitted.append({"event": event, "summary": summary, **kw}),
    )

    with caplog.at_level(logging.WARNING, logger="lens_nexus_plugin.loop_companion"):
        assert companion.companion_ready(tmp_path) is False

    assert emitted == []
    assert caplog.records == []

    # Corrupt marker still emits loops.companion.probe_failed warning.
    (tmp_path / "companion-ready.json").write_text("{not-json")
    with caplog.at_level(logging.WARNING, logger="lens_nexus_plugin.loop_companion"):
        assert companion.companion_ready(tmp_path) is False

    assert len(emitted) == 1
    assert emitted[0]["event"] == "loops.companion.probe_failed"
    assert emitted[0]["data"]["error_type"] == "JSONDecodeError"
    assert len(caplog.records) == 1
