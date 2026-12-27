"""Exercise Lens-owned runs and the read-only machine scan in temporary roots."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from lens_nexus_plugin.nexus_loops import LoopService
from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter


TIMERS = {
    "translator-stale-check-reminder": "*-*-* 00,06,12,18:00:00",
    "pm-notice": "*-*-* *:00,15,30,45:00",
    "nexus-nightly-build": "*-*-* 03:00:00",
}
WATCHERS = {"erp-pr-watch", "linkedin-watch"}


def make_machine_jobs(home: Path, unit_dir: Path) -> str:
    """Reproduce the command shapes and timer schedules without copying user data."""
    unit_dir.mkdir(parents=True)
    wrappers = {
        "pm-notice": ".local/state/pm-notice/watch.py",
        "nexus-nightly-build": ".nexus/ops/nexus-nightly-build",
        "erp-pr-watch": "Projects/erp/.aux/pr-watch/watch.py",
        "linkedin-watch": "Projects/personal/linkedin-watch/watch.py",
    }
    for stem, relative in wrappers.items():
        path = home / relative
        path.parent.mkdir(parents=True)
        if path.suffix == ".py":
            path.write_text(
                "import subprocess\n"
                f"subprocess.run(['nexus', 'notify', '--source', '{stem}', "
                "'--target', 'translator', 'fixture'])\n"
            )
        else:
            path.write_text("#!/bin/sh\nnexus push nightly --summary Build\n")

    commands = {
        "translator-stale-check-reminder": (
            "/opt/node/bin/nexus notify --target translator --source stale-check-reminder fixture"
        ),
        "pm-notice": "/usr/bin/python3 -I %h/.local/state/pm-notice/watch.py --once",
        "nexus-nightly-build": str(home / wrappers["nexus-nightly-build"]),
        "erp-pr-watch": f"/usr/bin/python3 -I {home / wrappers['erp-pr-watch']}",
        "linkedin-watch": f"/usr/bin/python3 -I {home / wrappers['linkedin-watch']}",
        "unrelated": "/usr/bin/true",
    }
    for stem, command in commands.items():
        service_type = "Restart=always" if stem in WATCHERS else "Type=oneshot"
        (unit_dir / f"{stem}.service").write_text(
            f"[Unit]\nDescription={stem}\n[Service]\n{service_type}\nExecStart={command}\n"
        )
    for stem, schedule in TIMERS.items():
        (unit_dir / f"{stem}.timer").write_text(
            f"[Timer]\nOnCalendar={schedule}\nPersistent=true\n[Install]\nWantedBy=timers.target\n"
        )
    reaper = home / "Projects/egregore-nexus/scripts/nexus-stream-reaper.sh"
    reaper.parent.mkdir(parents=True)
    reaper.write_text("#!/bin/sh\nnexus push reaper --summary cleanup\n")
    return f"# unrelated job\n2 * * * * /usr/bin/true\n*/10 * * * * {reaper}\n"


class ReadOnlyMachine:
    """Reject every host command except the explicitly simulated reads."""

    def __init__(self, crontab: str):
        self.crontab = crontab
        self.calls = []
        self.overdue = False
        self.paused = set()
        self.enabled_units = set()

    def __call__(self, argv, *, input=None):
        assert input is None, "machine inspection must not write to subprocess stdin"
        self.calls.append(argv)
        program = Path(argv[0]).name
        if program == "crontab" and argv[1:] == ["-l"]:
            output = self.crontab
        elif program == "systemctl" and "--user" in argv and "show" in argv:
            output = "\n\n".join(
                self._properties(unit) for unit in argv if unit.endswith((".timer", ".service"))
            )
        elif program == "journalctl" and "--user" in argv:
            output = json.dumps({
                "__REALTIME_TIMESTAMP": "1760000000000000",
                "_SYSTEMD_USER_UNIT": "pm-notice.service",
                "PRIORITY": "6",
                "MESSAGE_ID": "39f53479d3a045ac8e11786248231fbf",
                "MESSAGE": "Fixture journal text with fixture-private-marker",
                "UNIT_RESULT": "success",
            })
        else:
            pytest.fail(f"Unexpected machine command: {program} {argv[1:3]}")
        return subprocess.CompletedProcess(argv, 0, output, "")

    def _properties(self, unit):
        stem, suffix = unit.rsplit(".", 1)
        failed = unit == "nexus-nightly-build.service"
        ongoing = suffix == "timer" or stem in WATCHERS or unit in self.enabled_units
        active = ongoing and unit not in self.paused
        active_state = "failed" if failed else ("active" if active else "inactive")
        substate = "running" if active else "dead"
        if suffix == "timer" and active:
            substate = "waiting"
        if failed:
            substate = "failed"
        next_run = "Sat 2000-01-01 03:00:00 UTC" if self.overdue else "Sat 2090-01-07 03:00:00 UTC"
        return "\n".join([
            f"Id={unit}",
            "LoadState=loaded",
            "UnitFileState=disabled" if unit in self.paused else (
                "UnitFileState=enabled" if ongoing else "UnitFileState=static"
            ),
            f"ActiveState={active_state}",
            f"SubState={substate}",
            f"Result={'exit-code' if failed else 'success'}",
            f"ExecMainStatus={1 if failed else 0}",
            "ExecMainStartTimestamp=Thu 2025-10-09 08:53:20 UTC",
            "ExecMainExitTimestamp=Thu 2025-10-09 08:53:21 UTC",
            "LastTriggerUSec=Thu 2025-10-09 08:53:20 UTC",
            f"NextElapseUSecRealtime={next_run}" if suffix == "timer" else "NextElapseUSecRealtime=",
        ])


@pytest.fixture
def machine(tmp_path, monkeypatch):
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    units = home / ".config/systemd/user"
    runner = ReadOnlyMachine(make_machine_jobs(home, units))
    return units, SystemdAdapter(unit_dir=units, runner=runner), runner


def unit_contents(units: Path) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in units.iterdir()}


def test_existing_timers_watchers_and_cron_are_discovered_without_writes(tmp_path, machine):
    units, adapter, runner = machine
    before = unit_contents(units)
    service = LoopService(state_dir=tmp_path / "state", adapter=adapter)
    snapshot = service.snapshot()

    assert snapshot["loops"] == []
    found = {entry["unit"]: entry for entry in snapshot["candidates"] if entry["origin"] == "systemd"}
    assert set(found) == (
        {f"{stem}.timer" for stem in TIMERS} | {f"{stem}.service" for stem in WATCHERS}
    )
    for name, schedule in TIMERS.items():
        row = found[f"{name}.timer"]
        assert row["schedule"] == schedule
        assert row["enabled"] is True
        assert row["next_run"] and row["last_run"]
    for name in WATCHERS:
        assert found[f"{name}.service"]["kind"] == "watcher"
        assert found[f"{name}.service"]["schedule"] is None
    assert found["nexus-nightly-build.timer"]["attention"]
    assert not found["pm-notice.timer"]["attention"]
    assert found["translator-stale-check-reminder.timer"]["target"] == "agent:translator"

    cron, = [entry for entry in snapshot["candidates"] if entry["origin"] == "cron"]
    assert cron["schedule"] == "*/10 * * * *"
    assert cron["last_run"] is None
    assert service.history(cron["id"]) == []
    log = service.history(found["pm-notice.timer"]["id"])
    assert log and all(entry["at"] and entry["message"] for entry in log)
    assert "fixture-private-marker" not in json.dumps(log)
    assert any("pm-notice.service" in call for call in runner.calls if Path(call[0]).name == "journalctl")
    assert before == unit_contents(units)


def test_overdue_timer_is_visible_as_attention(tmp_path, machine):
    _, adapter, runner = machine
    runner.overdue = True
    service = LoopService(state_dir=tmp_path / "state", adapter=adapter)
    row = next(item for item in service.snapshot()["candidates"] if item["unit"] == "pm-notice.timer")
    assert row["attention"]


def test_discovered_job_cannot_be_modified_by_id(tmp_path, machine):
    units, adapter, _ = machine
    before = unit_contents(units)
    service = LoopService(state_dir=tmp_path / "state", adapter=adapter)
    for candidate in service.snapshot()["candidates"]:
        for action in [service.delete, service.run_now, lambda key: service.set_enabled(key, False)]:
            with pytest.raises((KeyError, ValueError, FileNotFoundError)):
                action(candidate["id"])
    assert before == unit_contents(units)


class ManagedMachine(ReadOnlyMachine):
    """Model user-unit management, refusing any action on a discovered job."""

    def __init__(self):
        super().__init__("")
        self.sources = {}
        self.mutations = []
        self.fail_enable = False

    def __call__(self, argv, *, input=None):
        program = Path(argv[0]).name
        if program == "systemd-analyze" and "calendar" in argv:
            return subprocess.CompletedProcess(argv, 0, "", "")
        if program == "nexus" and "source" in argv:
            self.mutations.append(argv)
            if "register" in argv:
                name = argv[argv.index("register") + 1]
                self.sources[name] = "fixture-registration-value"
                return subprocess.CompletedProcess(argv, 0, json.dumps({
                    "name": name, "token": self.sources[name],
                }), "")
            if "rm" in argv:
                self.sources.pop(argv[argv.index("rm") + 1], None)
                return subprocess.CompletedProcess(argv, 0, "", "")
        if program == "systemctl" and "show" not in argv:
            assert "--user" in argv
            for arg in argv:
                if arg.endswith((".service", ".timer")):
                    assert arg.split(".")[0] not in {*TIMERS, *WATCHERS}
            self.mutations.append(argv)
            if "enable" in argv:
                if self.fail_enable:
                    return subprocess.CompletedProcess(argv, 1, "", "fixture rejected activation")
                self.paused.discard(argv[-1])
                self.enabled_units.add(argv[-1])
            if "disable" in argv:
                self.paused.add(argv[-1])
            return subprocess.CompletedProcess(argv, 0, "", "")
        return super().__call__(argv, input=input)


def reminder(**fields):
    return {
        "name": "Inbox check",
        "kind": "reminder",
        "target": "translator",
        "delivery": "wake",
        "schedule": "hourly",
        "command": "Review the inbox",
        "project": "project-test",
        **fields,
    }


@pytest.fixture
def managed(tmp_path, monkeypatch):
    fake_nexus = tmp_path / "bin" / "nexus"
    fake_nexus.parent.mkdir(parents=True)
    fake_nexus.write_text("#!/bin/sh\nexit 0\n")
    fake_nexus.chmod(0o700)
    monkeypatch.setenv("NEXUS_BIN", str(fake_nexus))
    units = tmp_path / "systemd/user"
    units.mkdir(parents=True)
    runner = ManagedMachine()
    adapter = SystemdAdapter(unit_dir=units, runner=runner)
    state = tmp_path / "state"
    return LoopService(state_dir=state, adapter=adapter), units, state, adapter, runner


def test_managed_timer_can_be_created_reopened_run_edited_paused_and_deleted(managed):
    service, units, state, adapter, runner = managed
    loop_id = service.save(reminder())["id"]
    fresh = LoopService(state_dir=state, adapter=adapter)
    row, = fresh.snapshot(project="project-test")["loops"]
    assert row["id"] == loop_id
    assert row["name"] == "Inbox check" and row["origin"] == "managed"
    assert row["target"] == "translator" and row["delivery"] == "wake"
    assert row["made_by"]
    assert not fresh.snapshot(project="other")["loops"]
    assert not fresh.snapshot()["candidates"]
    timer, = units.glob("*.timer")
    command_unit, = units.glob("*.service")
    assert "OnCalendar=hourly" in timer.read_text()
    assert "Type=oneshot" in command_unit.read_text()
    assert runner.sources
    assert "fixture-registration-value" not in json.dumps(row) + command_unit.read_text() + timer.read_text()

    fresh.run_now(loop_id)
    assert any("start" in call and command_unit.name in call for call in runner.mutations)
    fresh.set_enabled(loop_id, False)
    assert fresh.snapshot()["loops"][0]["enabled"] is False
    fresh.save(reminder(name="Revised", schedule="daily"), loop_id=loop_id)
    updated, = fresh.snapshot()["loops"]
    assert updated["enabled"] is False and updated["name"] == "Revised"
    assert "OnCalendar=daily" in timer.read_text()
    fresh.set_enabled(loop_id, True)
    assert fresh.snapshot()["loops"][0]["enabled"] is True
    fresh.delete(loop_id)
    assert not fresh.snapshot()["loops"]
    assert not timer.exists() and not command_unit.exists()
    assert not runner.sources


def test_managed_watcher_uses_only_a_supervised_service(managed):
    service, units, _, _, runner = managed
    key = service.save(reminder(kind="watcher", schedule=None, command="/bin/sleep 60"))["id"]
    watcher, = units.glob("*.service")
    assert not list(units.glob("*.timer"))
    assert "Restart=" in watcher.read_text()
    assert any("enable" in call and watcher.name in call for call in runner.mutations)
    service.run_now(key)
    assert any(
        watcher.name in call and set(call) & {"start", "restart", "try-restart"}
        for call in runner.mutations
    )
    service.delete(key)
    assert not watcher.exists() and not service.snapshot()["loops"]


def test_failed_activation_leaves_no_duplicate_timer_or_registration_on_retry(managed):
    service, units, _, _, runner = managed
    runner.fail_enable = True
    with pytest.raises(ValueError):
        service.save(reminder())
    assert not list(units.glob("*.timer"))
    assert not list(units.glob("*.service"))
    assert not runner.sources and not service.snapshot()["loops"]

    runner.fail_enable = False
    key = service.save(reminder())["id"]
    assert [row["id"] for row in service.snapshot()["loops"]] == [key]
    assert len(runner.sources) == 1


def test_project_scan_keeps_machine_wide_discovered_jobs_in_all_jobs(tmp_path, machine):
    _, adapter, _ = machine
    service = LoopService(state_dir=tmp_path / "state", adapter=adapter)
    all_candidates = service.snapshot()["candidates"]
    assert "translator-stale-check-reminder.timer" in {row["unit"] for row in all_candidates}
    assert service.snapshot(project="project-test", targets=["translator"])["candidates"] == []
    assert service.snapshot(project="different", targets=[])["candidates"] == []


def test_discovery_respects_user_manager_paths_masks_and_drop_ins(tmp_path):
    high, low = tmp_path / "config", tmp_path / "share"
    high.mkdir()
    low.mkdir()
    for stem in ("overridden", "masked"):
        (low / f"{stem}.service").write_text("[Service]\nExecStart=/opt/nexus notify --target old fixture\n")
    (high / "masked.service").symlink_to("/dev/null")
    parts = high / "overridden.service.d"
    parts.mkdir()
    (parts / "10-command.conf").write_text("[Service]\nExecStart=\nExecStart=/opt/nexus notify --target new fixture\n")

    def read_only(argv):
        if argv == ["systemd-analyze", "--user", "unit-paths"]:
            return subprocess.CompletedProcess(argv, 0, f"{high}\n{low}\n")
        assert argv == ["crontab", "-l"]
        return subprocess.CompletedProcess(argv, 0, "")

    found = SystemdAdapter(runner=read_only).discover()
    assert [(row["unit"], row["target"]) for row in found] == [("overridden.service", "agent:new")]
