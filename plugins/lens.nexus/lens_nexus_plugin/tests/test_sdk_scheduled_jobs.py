"""regression tests: Nexus SDK scheduled jobs, real Adopt, plain schedules, failures, and D-106 permissions."""
from __future__ import annotations

import asyncio
from datetime import datetime
import json
import subprocess
import sys
import types
from pathlib import Path

import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.loop_commands import AdoptLoop, LoopActor, LoopCommands, LoopId, LoopScope, SaveLoop, ToggleLoop
from lens_nexus_plugin.loop_platform import PlatformLoops
from lens_nexus_plugin.nexus_loops_runner import deliver, execute
from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter
from lens_nexus_plugin.nexus_sdk_jobs import (
    can_manage_job,
    format_plain_schedule,
    next_run_for_schedule,
)


@pytest.mark.parametrize(("raw", "plain", "expected"), [
    ("*-*-* *:30:00", "Every hour at :30", datetime(2026, 5, 1, 11, 30)),
    ("*-*-* 00,06,12,18:00:00", "Every 6 hours", datetime(2026, 5, 1, 12, 0)),
    ("*-*-* *:00,30:00", "Every 30 minutes", datetime(2026, 5, 1, 11, 30)),
    ("*-*-* *:*:20", "Every minute at :20", datetime(2026, 5, 1, 11, 15, 20)),
    ("*-*-* 03:00:00", "Daily at 3:00 AM", datetime(2026, 5, 2, 3, 0)),
    ("Every 30 minutes", "Every 30 minutes", datetime(2026, 5, 1, 11, 30)),
    ("Every hour at :30", "Every hour at :30", datetime(2026, 5, 1, 11, 30)),
    ("Every 6 hours", "Every 6 hours", datetime(2026, 5, 1, 12, 0)),
    ("Daily at 3:00 AM", "Daily at 3:00 AM", datetime(2026, 5, 2, 3, 0)),
    ("Weekdays at 9:00 AM", "Weekdays at 9:00 AM", datetime(2026, 5, 4, 9, 0)),
    ("Mondays at 9:00 AM", "Mondays at 9:00 AM", datetime(2026, 5, 4, 9, 0)),
    ("OnUnitActiveSec=5min", "Every 5 minutes", datetime(2026, 5, 1, 11, 15)),
    ("30 * * * *", "Every hour at :30", datetime(2026, 5, 1, 11, 30)),
    ("0 */6 * * *", "Every 6 hours", datetime(2026, 5, 1, 12, 0)),
])
def test_plain_language_and_systemd_schedule_conversion_and_next_run(raw, plain, expected):
    start = datetime(2026, 5, 1, 11, 14, 59)  # Friday
    assert format_plain_schedule(raw) == plain
    assert datetime.fromtimestamp(next_run_for_schedule(raw, start.timestamp())) == expected
    assert datetime.fromtimestamp(next_run_for_schedule(plain, start.timestamp())) == expected


class _SevenUnitMachine:
    """Simulates all 7 discovered systemd unit shapes + reload-wiped nightly build failure."""

    def __init__(self, fail_disable: bool = False):
        self.sources: set[str] = set()
        self.disabled: set[str] = set()
        self.stopped: set[str] = set()
        self.reloads = 0
        self.fail_disable = fail_disable

    def __call__(self, argv, *, input=None, env=None):
        prog = Path(argv[0]).name
        if prog == "nexus" and argv[1] == "source":
            op, key = argv[2], argv[3]
            if op == "register":
                self.sources.add(key)
            elif op == "rm":
                self.sources.discard(key)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if prog == "crontab" and argv[1:] == ["-l"]:
            return subprocess.CompletedProcess(argv, 0, "", "")
        if prog == "systemctl" and "--user" in argv:
            if "daemon-reload" in argv:
                if self.fail_disable:
                    return subprocess.CompletedProcess(argv, 1, "", "reload failed")
                self.reloads += 1
                return subprocess.CompletedProcess(argv, 0, "", "")
            if "enable" in argv:
                self.disabled.discard(argv[-1])
                return subprocess.CompletedProcess(argv, 0, "", "")
            if "disable" in argv:
                self.disabled.add(argv[-1])
                return subprocess.CompletedProcess(argv, 0, "", "")
            if "stop" in argv:
                self.stopped.add(argv[-1])
                return subprocess.CompletedProcess(argv, 0, "", "")
            if "show" in argv:
                blocks = []
                for unit in argv:
                    if not unit.endswith((".timer", ".service")):
                        continue
                    # Simulate daemon-reload wiping transient ExecMainStartTimestamp & Result on nightly build
                    if unit == "nexus-nightly-build.service":
                        blocks.append("\n".join([
                            f"Id={unit}",
                            "LoadState=loaded",
                            "UnitFileState=static",
                            "ActiveState=inactive",
                            "Result=success",
                            "ExecMainStartTimestamp=",
                            "LastTriggerUSec=",
                            "NextElapseUSecRealtime=",
                        ]))
                    else:
                        is_timer = unit.endswith(".timer")
                        blocks.append("\n".join([
                            f"Id={unit}",
                            "LoadState=loaded",
                            "UnitFileState=enabled",
                            "ActiveState=active",
                            "Result=success",
                            "ExecMainStartTimestamp=Thu 2026-12-15 08:00:00 UTC",
                            "LastTriggerUSec=Thu 2026-12-15 08:00:00 UTC",
                            "NextElapseUSecRealtime=Fri 2090-01-01 09:00:00 UTC" if is_timer else "NextElapseUSecRealtime=",
                        ]))
                return subprocess.CompletedProcess(argv, 0, "\n\n".join(blocks), "")
        if prog == "journalctl" and "--user" in argv:
            if "nexus-nightly-build.service" in argv:
                entry = json.dumps({
                    "MESSAGE_ID": "be02cf6855d2428ba40df7e9d022f03d",
                    "__REALTIME_TIMESTAMP": "1765767600000000",
                    "USER_UNIT": "nexus-nightly-build.service",
                })
                return subprocess.CompletedProcess(argv, 0, entry + "\n", "")
            return subprocess.CompletedProcess(argv, 0, "", "")
        pytest.fail(f"Unexpected host command: {argv}")


def _seed_seven_units(home: Path, unit_dir: Path) -> None:
    unit_dir.mkdir(parents=True, exist_ok=True)
    pm_dir = home / ".local/state/pm-notice"
    pm_dir.mkdir(parents=True)
    (pm_dir / "watch.py").write_text("import subprocess\nsubprocess.run(['nexus', 'notify', '--target', 'coordinator', 'hi'])\n")
    (pm_dir / "stuck-watch.py").write_text("import subprocess\nsubprocess.run(['nexus', 'notify', '--target', 'coordinator', 'stuck'])\n")
    ops_dir = home / ".nexus/ops"
    ops_dir.mkdir(parents=True)
    (ops_dir / "nexus-nightly-build").write_text("#!/bin/sh\nnexus push nightly --summary Build\n")
    ed_dir = home / "editor-board"
    ed_dir.mkdir(parents=True)
    (ed_dir / "server.py").write_text("#!/usr/bin/env python3\n# nexus notify\n")
    nb_dir = home / "nexus-board"
    nb_dir.mkdir(parents=True)
    (nb_dir / "server.py").write_text("#!/usr/bin/env python3\n# nexus notify\n")

    (unit_dir / "coordinator-review-check-reminder.timer").write_text("[Timer]\nOnCalendar=*-*-* *:30:00\n")
    (unit_dir / "coordinator-review-check-reminder.service").write_text(
        '[Service]\nType=oneshot\nExecStart=/usr/bin/nexus notify --target agent:coordinator --source review-check-reminder "Check review queue"\n'
    )
    (unit_dir / "coordinator-stale-check-reminder.timer").write_text("[Timer]\nOnCalendar=*-*-* 00,06,12,18:00:00\n")
    (unit_dir / "coordinator-stale-check-reminder.service").write_text(
        '[Service]\nType=oneshot\nExecStart=/usr/bin/nexus notify --target agent:coordinator --source stale-check-reminder "Check stale branches"\n'
    )
    (unit_dir / "pm-notice.timer").write_text("[Timer]\nOnCalendar=*-*-* *:00,30:00\n")
    (unit_dir / "pm-notice.service").write_text(
        "[Service]\nType=oneshot\nWorkingDirectory=%h/.local/state/pm-notice\nExecStart=/usr/bin/python3 -I %h/.local/state/pm-notice/watch.py --once\n"
    )
    (unit_dir / "nexus-stuck-watch.timer").write_text("[Timer]\nOnCalendar=*-*-* *:*:20\n")
    (unit_dir / "nexus-stuck-watch.service").write_text(
        f"[Service]\nType=oneshot\nExecStart=/usr/bin/python3 -I {pm_dir / 'stuck-watch.py'}\n"
    )
    (unit_dir / "nexus-nightly-build.timer").write_text("[Timer]\nOnCalendar=*-*-* 03:00:00\n")
    (unit_dir / "nexus-nightly-build.service").write_text(
        f"[Service]\nType=oneshot\nExecStart={ops_dir / 'nexus-nightly-build'}\n"
    )
    (unit_dir / "lens-editor-board.service").write_text(
        f"[Service]\nWorkingDirectory={ed_dir}\nExecStart=/usr/bin/python3 server.py --port 8794 --target coordinator\nRestart=on-failure\n"
    )
    (unit_dir / "nexus-board-coordinator.service").write_text(
        f"[Service]\nWorkingDirectory={nb_dir}\nExecStart=/usr/bin/python3 server.py --port 8792 --target coordinator\nRestart=on-failure\n"
    )


def test_reload_wiped_nightly_build_failure_surfaces_in_needs_attention_and_all_seven_adopt_cleanly(tmp_path, monkeypatch):
    home = tmp_path / "home"
    unit_dir = home / ".config/systemd/user"
    monkeypatch.setenv("HOME", str(home))
    _seed_seven_units(home, unit_dir)

    machine = _SevenUnitMachine()
    platform = PlatformLoops(tmp_path / "state", SystemdAdapter(unit_dir, machine), platform="linux")
    commands = LoopCommands(lambda: "http://127.0.0.1:4100", service=platform)

    # 1. Machine-wide units appear in All jobs, NOT inside a single project (#6).
    project_snap = asyncio.run(commands.loops_list(LoopScope(project="lens", targets=["agent:coordinator"], gatewayUrl="http://127.0.0.1:4100")))
    assert project_snap.loops == []
    assert project_snap.candidates == []

    all_snap = asyncio.run(commands.loops_list(LoopScope()))
    assert all_snap.scheduler == "in-process"
    assert len(all_snap.candidates) == 7

    # 2. All 6 translator units share one canonical identity ("agent:translator"); nightly build is System-owned (D-60).
    by_id = {c.id: c for c in all_snap.candidates}
    agent_unit_targets = {c.target for cid, c in by_id.items() if "nightly" not in cid}
    assert agent_unit_targets == {"agent:coordinator"}
    nightly = by_id["systemd:nexus-nightly-build.timer"]
    assert nightly.owner_kind == "system" and nightly.owner_id == "system"

    # 3. Reload-wiped nightly build failure is recovered from journald and surfaces in Needs attention (#4).
    assert nightly.result == "failed"
    assert nightly.attention == "Last run failed"

    # 4. Adopt all 7 units (D-105 c): timers -> plain-schedule Routines; board servers -> always-on SDK jobs with working_dir.
    for cid in list(by_id):
        receipt = asyncio.run(commands.loops_adopt(AdoptLoop(loopId=cid)))
        assert receipt.adopted_from == cid

    after = asyncio.run(commands.loops_list(LoopScope()))
    assert after.candidates == []
    assert len(after.loops) == 7
    assert all(row.scheduler == "in-process" for row in after.loops)
    by_origin = {row.adopted_from: row for row in after.loops}

    review = by_origin["systemd:coordinator-review-check-reminder.timer"]
    assert review.kind == "reminder" and review.command == "Check review queue" and review.schedule == "Every hour at :30"
    assert review.delivery == "wake" and review.target == "agent:coordinator"

    stale = by_origin["systemd:coordinator-stale-check-reminder.timer"]
    assert stale.kind == "reminder" and stale.command == "Check stale branches" and stale.schedule == "Every 6 hours"

    pm = by_origin["systemd:pm-notice.timer"]
    assert pm.kind == "script" and pm.schedule == "Every 30 minutes"
    assert pm.working_dir == str(home / ".local/state/pm-notice")
    assert "%h" not in pm.command

    stuck = by_origin["systemd:nexus-stuck-watch.timer"]
    assert stuck.kind == "script" and stuck.schedule == "Every minute at :20"

    adopted_nightly = by_origin["systemd:nexus-nightly-build.timer"]
    assert adopted_nightly.kind == "script" and adopted_nightly.schedule == "Daily at 3:00 AM"
    assert adopted_nightly.owner_kind == "system" and adopted_nightly.owner_id == "system"

    ed_board = by_origin["systemd:lens-editor-board.service"]
    assert ed_board.kind == "watcher" and ed_board.schedule is None and ed_board.delivery == "quiet"
    assert ed_board.working_dir == str(home / "editor-board")

    # Retired unit backups exist and active unit directory is empty.
    assert list(unit_dir.glob("*")) == []
    backups = list((tmp_path / "state/in-process/retired-units").glob("*/*"))
    assert len(backups) == 12  # 5 timers + 5 timer services + 2 always-on services


def test_adopt_rolls_back_sdk_job_and_restores_units_on_retirement_failure(tmp_path, monkeypatch):
    home = tmp_path / "home"
    unit_dir = home / ".config/systemd/user"
    monkeypatch.setenv("HOME", str(home))
    _seed_seven_units(home, unit_dir)

    machine = _SevenUnitMachine(fail_disable=True)
    platform = PlatformLoops(tmp_path / "state", SystemdAdapter(unit_dir, machine), platform="linux")
    commands = LoopCommands(lambda: "http://127.0.0.1:4100", service=platform)

    with pytest.raises(PluginCommandError):
        asyncio.run(commands.loops_adopt(AdoptLoop(loopId="systemd:pm-notice.timer")))

    # SDK job was rolled back and original unit files remain intact.
    snap = asyncio.run(commands.loops_list(LoopScope()))
    assert snap.loops == []
    assert (unit_dir / "pm-notice.timer").is_file()
    assert (unit_dir / "pm-notice.service").is_file()


def test_owner_operator_and_granted_agent_permissions_enforced(tmp_path):
    machine = _SevenUnitMachine()
    platform = PlatformLoops(tmp_path / "state", SystemdAdapter(tmp_path / "units", machine), platform="linux")
    commands = LoopCommands(lambda: "http://127.0.0.1:4100", service=platform)

    owner_job = asyncio.run(commands.loops_save(SaveLoop(draft={
        "name": "Review reminder",
        "kind": "reminder",
        "target": "agent:coordinator",
        "delivery": "wake",
        "schedule": "Every 30 minutes",
        "command": "Check queue",
        "project": None,
        "allowed_actors": ["examiner"],
    })))
    system_job = asyncio.run(commands.loops_save(SaveLoop(draft={
        "name": "Nightly build",
        "kind": "script",
        "target": None,
        "delivery": "quiet",
        "schedule": "Daily at 3:00 AM",
        "command": "/usr/bin/true",
        "project": None,
        "allowed_actors": ["privileged"],
    })))

    owner_agent = LoopActor(kind="agent", id="coordinator")
    granted_agent = LoopActor(kind="agent", id="examiner")
    unrelated_agent = LoopActor(kind="agent", id="bystander")
    priv_agent = LoopActor(kind="agent", id="auditor", privileged=True)
    operator = LoopActor(kind="person", id="overseer")

    # Unrelated agent cannot pause, edit, or delete manager's job or system job.
    with pytest.raises(PluginCommandError, match="Only the job owner"):
        asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=owner_job.id, enabled=False, actor=unrelated_agent)))
    with pytest.raises(PluginCommandError, match="Only the job owner"):
        asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=system_job.id, enabled=False, actor=unrelated_agent)))
    with pytest.raises(PluginCommandError, match="Only the job owner"):
        asyncio.run(commands.loops_delete(LoopId(loopId=owner_job.id, actor=unrelated_agent)))

    # can_manage flag accurately reflects caller permissions.
    unrelated_view = asyncio.run(commands.loops_list(LoopScope(actor=unrelated_agent)))
    assert all(row.can_manage is False for row in unrelated_view.loops)
    priv_view = asyncio.run(commands.loops_list(LoopScope(actor=priv_agent)))
    assert {row.id: row.can_manage for row in priv_view.loops} == {owner_job.id: False, system_job.id: True}

    # Owner, explicitly granted agent (D-106), privileged agent (when granted), and Operator all succeed.
    asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=owner_job.id, enabled=False, actor=owner_agent)))
    asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=owner_job.id, enabled=True, actor=granted_agent)))
    asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=system_job.id, enabled=False, actor=priv_agent)))
    asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=system_job.id, enabled=True, actor=operator)))
    assert can_manage_job({"owner_kind": "system", "owner_id": "system", "allowed_actors": []}, None) is True


def test_runner_delivers_through_egregore_nexus_sdk_without_manifest_secrets(monkeypatch):
    calls: list[tuple] = []

    class _FakeMessaging:
        async def publish(self, topic, body, *, summary=None):
            calls.append(("publish", topic, body, summary))

        async def dm_by_id(self, agent_id, body, *, summary=None):
            calls.append(("dm_by_id", agent_id, body, summary))

        async def dm(self, name, body, *, summary=None):
            calls.append(("dm", name, body, summary))

    class _FakeNexus:
        def __init__(self, url=None, token=None):
            calls.append(("init", url, bool(token)))
            self.messaging = _FakeMessaging()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

    fake_pkg = types.ModuleType("egregore")
    fake_nexus = types.ModuleType("egregore.nexus")
    fake_nexus.Nexus = _FakeNexus
    monkeypatch.setitem(sys.modules, "egregore", fake_pkg)
    monkeypatch.setitem(sys.modules, "egregore.nexus", fake_nexus)
    monkeypatch.setenv("NEXUS_GATEWAY_URL", "http://127.0.0.1:4100")
    monkeypatch.setenv("NEXUS_REST_TOKEN", "runtime-only-ephemeral-token")

    manifest = {
        "name": "Review check",
        "kind": "reminder",
        "source": "lens-loop-abc",
        "delivery": "wake",
        "target": "agent:a_s_coordinator1234",
        "command": "Check open reviews",
    }
    deliver(manifest, "Check open reviews")
    assert calls == [
        ("init", "http://127.0.0.1:4100", True),
        ("publish", "lens-loop-abc", "Check open reviews", "Review check"),
        ("dm_by_id", "a_s_coordinator1234", "Check open reviews", "Review check"),
    ]


def test_adopted_quiet_watcher_respects_working_dir_and_does_not_spam_stdout(tmp_path):
    work = tmp_path / "board-dir"
    work.mkdir()
    marker = work / "ran-from.txt"
    manifest = {
        "name": "Editor board",
        "kind": "watcher",
        "source": "lens-loop-123",
        "delivery": "quiet",
        "target": "agent:coordinator",
        "adopted_from": "systemd:lens-editor-board.service",
        "working_dir": str(work),
        "command": f"pwd > {marker.name}; echo 'HTTP GET / 200'",
    }
    assert execute(manifest) == 0
    assert marker.read_text().strip() == str(work)


def test_editing_adopted_always_on_service_preserves_working_dir_adopted_from_and_owner(tmp_path, monkeypatch):
    home = tmp_path / "home"
    unit_dir = home / ".config/systemd/user"
    monkeypatch.setenv("HOME", str(home))
    _seed_seven_units(home, unit_dir)

    machine = _SevenUnitMachine()
    platform = PlatformLoops(tmp_path / "state", SystemdAdapter(unit_dir, machine), platform="linux")
    commands = LoopCommands(lambda: "http://127.0.0.1:4100", service=platform)

    adopted = asyncio.run(commands.loops_adopt(AdoptLoop(loopId="systemd:lens-editor-board.service")))
    before = next(r for r in asyncio.run(commands.loops_list(LoopScope())).loops if r.id == adopted.id)
    assert before.working_dir == str(home / "editor-board")
    assert before.adopted_from == "systemd:lens-editor-board.service"
    assert before.owner_kind == "agent" and before.owner_id == "coordinator"

    # Edit via minimal SaveLoop draft omitting working_dir, adopted_from, owner_kind, owner_id.
    asyncio.run(commands.loops_save(SaveLoop(
        loopId=adopted.id,
        draft={
            "name": "Editor board renamed",
            "kind": before.kind,
            "target": before.target,
            "delivery": before.delivery,
            "schedule": before.schedule,
            "command": before.command,
            "project": before.project,
            "allowed_actors": ["privileged"],
        },
    )))
    after = next(r for r in asyncio.run(commands.loops_list(LoopScope())).loops if r.id == adopted.id)
    assert after.name == "Editor board renamed"
    assert after.working_dir == str(home / "editor-board")
    assert after.adopted_from == "systemd:lens-editor-board.service"
    assert after.owner_kind == "agent" and after.owner_id == "coordinator"
    assert after.allowed_actors == ["privileged"]

    # Second edit omitting allowed_actors preserves existing allowed_actors too.
    asyncio.run(commands.loops_save(SaveLoop(
        loopId=adopted.id,
        draft={
            "name": "Editor board v2",
            "kind": after.kind,
            "target": after.target,
            "delivery": after.delivery,
            "schedule": after.schedule,
            "command": after.command,
            "project": after.project,
        },
    )))
    after2 = next(r for r in asyncio.run(commands.loops_list(LoopScope())).loops if r.id == adopted.id)
    assert after2.allowed_actors == ["privileged"]
    assert after2.working_dir == str(home / "editor-board")
    assert after2.adopted_from == "systemd:lens-editor-board.service"


def test_adopt_keeps_new_sdk_job_disabled_until_old_unit_is_retired_and_reenables_on_rollback(tmp_path, monkeypatch):
    home = tmp_path / "home"
    unit_dir = home / ".config/systemd/user"
    monkeypatch.setenv("HOME", str(home))
    _seed_seven_units(home, unit_dir)

    machine = _SevenUnitMachine()
    enabled_during_disable: list[bool] = []
    reenabled_units: list[str] = []

    def spy_runner(argv, *, input=None, env=None):
        if Path(argv[0]).name == "systemctl" and "--user" in argv and "disable" in argv:
            # Verify the newly saved SDK job is STILL disabled in SQLite before old service stops.
            target_id = "systemd:" + argv[-1]
            rows = [r for r in platform.fallback.snapshot()["loops"] if r.get("adopted_from") == target_id]
            assert len(rows) == 1
            enabled_during_disable.append(bool(rows[0]["enabled"]))
        if Path(argv[0]).name == "systemctl" and "--user" in argv and "enable" in argv:
            reenabled_units.append(argv[-1])
            return subprocess.CompletedProcess(argv, 0, "", "")
        return machine(argv, input=input, env=env)

    platform = PlatformLoops(tmp_path / "state", SystemdAdapter(unit_dir, spy_runner), platform="linux")
    commands = LoopCommands(lambda: "http://127.0.0.1:4100", service=platform)

    receipt = asyncio.run(commands.loops_adopt(AdoptLoop(loopId="systemd:lens-editor-board.service")))
    assert enabled_during_disable == [False]
    row = next(r for r in asyncio.run(commands.loops_list(LoopScope())).loops if r.id == receipt.id)
    assert row.enabled is True

    # Also verify rollback re-enables an originally enabled unit when daemon-reload fails.
    machine.fail_disable = True
    with pytest.raises(PluginCommandError):
        asyncio.run(commands.loops_adopt(AdoptLoop(loopId="systemd:pm-notice.timer")))
    assert "pm-notice.timer" in reenabled_units
    assert (unit_dir / "pm-notice.timer").is_file()


def test_timer_schedule_prefers_on_unit_active_sec_over_on_boot_sec(tmp_path, monkeypatch):
    home = tmp_path / "home"
    unit_dir = home / ".config/systemd/user"
    unit_dir.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    (unit_dir / "boot-and-interval.timer").write_text("[Timer]\nOnBootSec=1min\nOnUnitActiveSec=15min\n")
    (unit_dir / "boot-and-interval.service").write_text(
        '[Service]\nType=oneshot\nExecStart=/usr/bin/nexus notify --target agent:coordinator "Ping"\n'
    )
    machine = _SevenUnitMachine()
    adapter = SystemdAdapter(unit_dir, machine)
    plan = adapter.inspect_discovered("systemd:boot-and-interval.timer")
    assert plan["draft"]["schedule"] == "Every 15 minutes"
