"""Run fallback commands with a private fake Nexus CLI and an isolated worker."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import shlex
import subprocess
import threading
import time

import pytest

from lens_nexus_plugin.nexus_loops_fallback import FallbackLoopService, next_run


@pytest.fixture
def fallback(tmp_path, monkeypatch):
    runner = tmp_path / "bin"
    runner.mkdir()
    cli = runner / "nexus"
    calls = tmp_path / "calls"
    cli.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> {shlex.quote(str(calls))}\ncat >/dev/null\n")
    cli.chmod(0o700)
    monkeypatch.setenv("PATH", f"{runner}{os.pathsep}{os.environ['PATH']}")
    sources = set()

    def source(argv):
        program, family, op, key = argv
        assert (program, family) == ("nexus", "source")
        if op == "register":
            assert key not in sources
            sources.add(key)
        elif op == "rm":
            sources.remove(key)
        else:
            pytest.fail(f"Unexpected source action {op}")
        return subprocess.CompletedProcess(argv, 0, "fixture-registration-value", "")

    service = FallbackLoopService(tmp_path / "loops", runner=source)
    return service, sources, calls


def draft(**overrides):
    return dict({
        "name": "Check", "kind": "reminder", "target": "translator", "delivery": "wake",
        "command": "fixture notice", "schedule": "hourly", "project": "p1",
    }, **overrides)


@contextmanager
def worker(service):
    stop = threading.Event()
    thread = threading.Thread(target=service.serve, args=(stop,), kwargs={"poll_interval": 0.03}, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(5)
        assert not thread.is_alive()


def until(predicate):
    deadline = time.monotonic() + 5
    while not predicate():
        assert time.monotonic() < deadline, "worker did not reach the expected state"
        time.sleep(0.03)


def test_daemon_worker_runs_due_script_once_across_replicas_and_preserves_history(fallback, tmp_path):
    service, sources, calls = fallback
    at = [datetime(2026, 5, 1, 11, 59, 50).timestamp()]
    service.clock = lambda: at[0]
    marker = tmp_path / "runs"
    command = f"echo ran >> {shlex.quote(str(marker))}"
    key = service.save(draft(kind="script", command=command, schedule="daily"))["id"]
    row, = service.snapshot(project="p1")["loops"]
    assert row["scheduler"] == "in-process" and row["unit"] is None and row["enabled"]
    assert not service.snapshot(project="other")["loops"]
    assert not service.history(key) and not marker.exists()

    at[0] += 24 * 3600
    assert service.snapshot()["loops"][0]["attention"]
    replica = FallbackLoopService(service.state_dir, runner=service.runner, clock=service.clock)
    with worker(service), worker(replica):
        until(lambda: service.snapshot()["loops"][0]["result"] == "success")
    assert marker.read_text().splitlines() == ["ran"]
    assert calls.read_text().splitlines() == [
        f"push lens-loop-{key} --json", f"notify --target translator --source lens-loop-{key} --stdin",
    ]
    assert replica.history(key)[0]["result"] == "success"
    assert all("fixture-registration-value" not in json.dumps(item) for item in replica.history(key))
    assert replica.owns(key)
    replica.set_enabled(key, False)
    replica.save(draft(name="Renamed", delivery="quiet"), loop_id=key)
    assert replica.snapshot()["loops"][0]["enabled"] is False
    with worker(replica):
        replica.run_now(key)
        until(lambda: len(replica.history(key)) == 4)
    assert len([c for c in calls.read_text().splitlines() if c.startswith("notify")]) == 1
    replica.delete(key)
    assert not sources and not replica.owns(key) and not replica.snapshot()["loops"]


def test_watcher_process_tree_stops_on_disable_and_worker_shutdown(fallback, tmp_path):
    service, _, _ = fallback
    marker = tmp_path / "pids"
    # A real long-lived child verifies process-tree cancellation below.
    command = f"echo $$ >> {shlex.quote(str(marker))}; exec sleep 60"
    key = service.save(draft(kind="watcher", schedule=None, command=command))["id"]
    with worker(service):
        until(lambda: marker.exists() and marker.read_text().strip())
        first = int(marker.read_text().splitlines()[0])
        service.run_now(key)
        until(lambda: len(marker.read_text().splitlines()) == 2)
        replacement = int(marker.read_text().splitlines()[1])
        assert not running_process(first)
        service.set_enabled(key, False)
        until(lambda: service.snapshot()["loops"][0]["result"] == "stopped")
        assert not running_process(replacement)
        with pytest.raises(ValueError, match="Turn on"):
            service.run_now(key)
        service.set_enabled(key, True)
        until(lambda: len(marker.read_text().splitlines()) == 3)
        second = int(marker.read_text().splitlines()[2])
    assert not running_process(second)
    assert service.history(key)[0]["result"] == "interrupted"
    with worker(service):
        until(lambda: len(marker.read_text().splitlines()) == 4)
    assert not running_process(int(marker.read_text().splitlines()[3]))


def running_process(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    stat = Path(f"/proc/{pid}/stat")
    return not stat.exists() or stat.read_text().split(") ")[1][0] != "Z"


@pytest.mark.parametrize(("schedule", "expected"), [
    ("hourly", datetime(2026, 5, 1, 12, 0)),
    ("*-*-* *:0/15:00", datetime(2026, 5, 1, 11, 15)),
    ("Mon *-*-* 09:00:00", datetime(2026, 5, 4, 9, 0)),
    ("monthly", datetime(2026, 6, 1)),
    ("11:14", datetime(2026, 5, 2, 11, 14)),
])
def test_portable_local_schedule_boundaries(schedule, expected):
    start = datetime(2026, 5, 1, 11, 14, 59)
    assert datetime.fromtimestamp(next_run(schedule, start.timestamp())) == expected


def test_invalid_fallback_schedule_is_rejected_before_registering_source(fallback):
    service, sources, _ = fallback
    with pytest.raises(ValueError):
        service.save(draft(schedule="every once in a while"))
    assert not sources and not service.snapshot()["loops"]


def test_fallback_child_stops_if_worker_control_pipe_disappears(fallback, tmp_path):
    service, _, _ = fallback
    marker = tmp_path / "pid"
    key = service.save(draft(kind="watcher", schedule=None,
                             command=f"echo $$ > {shlex.quote(str(marker))}; exec sleep 60"))["id"]
    proc = service._launch(key)
    try:
        until(lambda: marker.exists() and marker.read_text().strip())
        watcher_pid = int(marker.read_text())
        proc.stdin.close()
        proc.wait(timeout=4)
        until(lambda: not running_process(watcher_pid))
    finally:
        if proc.poll() is None:
            from lens_nexus_plugin.nexus_loops_fallback import _stop_process
            _stop_process(proc)


def test_script_failure_reports_attention_and_omits_process_output(fallback):
    service, _, _ = fallback
    key = service.save(draft(kind="script", command="echo fixture-child-output >&2; exit 3"))["id"]
    with worker(service):
        service.run_now(key)
        until(lambda: service.snapshot()["loops"][0]["result"] == "failed")
    row, = service.snapshot()["loops"]
    assert row["attention"] == "Last run failed"
    assert "fixture-child-output" not in json.dumps(service.history(key))


def test_recorded_bus_survives_environment_changes_for_source_and_delivery(tmp_path, monkeypatch):
    cli_dir = tmp_path / "bin"
    cli_dir.mkdir()
    home = tmp_path / "selected-nexus"
    audit = tmp_path / "calls"
    cli = cli_dir / "nexus"
    cli.write_text(
        "#!/bin/sh\n"
        f'[ "$NEXUS_HOME" = {shlex.quote(str(home))} ] || exit 1\n'
        '[ -z "$NEXUS_SESSION_ID$LOOP_TEST_PRIVATE" ] || exit 2\n'
        f"printf '%s\\n' \"$*\" >> {shlex.quote(str(audit))}\n"
    )
    cli.chmod(0o700)
    monkeypatch.setenv("PATH", str(cli_dir))
    monkeypatch.setenv("NEXUS_HOME", str(home))
    monkeypatch.setenv("NEXUS_SESSION_ID", "fixture-agent")
    monkeypatch.setenv("LOOP_TEST_PRIVATE", "fixture-value")

    service = FallbackLoopService(tmp_path / "loops")
    key = service.save(draft())["id"]
    path = service.state_dir / f"{key}.json"
    expected = {"nexus_cli": str(cli), "nexus_home": str(home)}
    assert json.loads(path.read_text())["bus"] == expected

    monkeypatch.setenv("PATH", str(tmp_path / "different-bin"))
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "other-home"))
    service.set_enabled(key, False)
    service.save(draft(name="Edited"), loop_id=key)
    assert json.loads(path.read_text())["bus"] == expected
    row, = service.snapshot()["loops"]
    assert "bus" not in row and str(home) not in json.dumps(row)
    with worker(service):
        service.run_now(key)
        until(lambda: service.snapshot()["loops"][0]["result"] == "success")
    service.delete(key)
    assert audit.read_text().splitlines() == [
        f"source register lens-loop-{key}", f"push lens-loop-{key} --json",
        f"notify --target translator --source lens-loop-{key} --stdin", f"source rm lens-loop-{key}",
    ]
