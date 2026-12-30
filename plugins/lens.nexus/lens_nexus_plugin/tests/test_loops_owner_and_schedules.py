from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.loop_commands import AdoptLoop, LoopActor, LoopCommands, LoopDraft, SaveLoop
from lens_nexus_plugin.loop_platform import PlatformLoops
from lens_nexus_plugin.nexus_sdk_jobs import (
    format_systemd_on_calendar,
    next_run_for_schedule,
    parse_schedule_spec,
)


class _FakeSystemd:
    def __init__(self, tmp_path: Path) -> None:
        self.unit_dir = tmp_path / "units"
        self.unit_dir.mkdir(parents=True, exist_ok=True)
        self.runner = lambda *_a, **_kw: SimpleNamespace(returncode=0, stdout="", stderr="")
        self.retired: list[str] = []

    def inspect_discovered(self, candidate_id: str, *, project=None):
        return {
            "id": candidate_id,
            "stem": "nightly",
            "enabled": False,
            "draft": {
                "name": "Nightly check",
                "kind": "script",
                "target": None,
                "delivery": "quiet",
                "schedule": "Daily at 09:00",
                "command": "echo hi",
                "project": project,
                "owner_kind": "agent",
                "owner_id": "a_s_orig1111",
            },
        }

    def retire_discovered(self, plan, backup_dir: Path) -> None:
        self.retired.append(plan["id"])

    def states(self, _units):
        return {}

    def discover(self):
        return []


@pytest.mark.asyncio
async def test_loops_adopt_sets_explicit_owner_and_validates(tmp_path: Path):
    svc = PlatformLoops(state_dir=tmp_path / "loops", systemd=_FakeSystemd(tmp_path), platform="linux")
    known = {"a_s_orig1111", "a_s_stylist2222"}
    cmds = LoopCommands(lambda: None, service=svc, known_agent_ids=lambda app: known)

    # Display name (not durable agentId) is rejected.
    with pytest.raises(PluginCommandError, match="Owner is not a known agent"):
        await cmds.loops_adopt(
            AdoptLoop(
                loopId="systemd:nightly.timer",
                ownerId="Stylist",
                actor=LoopActor(kind="person", id="operator", privileged=True),
            )
        )

    # Unknown durable agentId is rejected.
    with pytest.raises(PluginCommandError, match="Owner is not a known agent"):
        await cmds.loops_adopt(
            AdoptLoop(
                loopId="systemd:nightly.timer",
                ownerId="a_s_unknown999",
                actor=LoopActor(kind="person", id="operator", privileged=True),
            )
        )

    # Non-privileged agent cannot adopt a job for a different owner.
    with pytest.raises(PluginCommandError, match="You can't adopt this job for that owner"):
        await cmds.loops_adopt(
            AdoptLoop(
                loopId="systemd:nightly.timer",
                ownerId="a_s_stylist2222",
                actor=LoopActor(kind="agent", id="a_s_orig1111", privileged=False),
            )
        )

    # Privileged operator adopts and assigns owner_id=a_s_steward2222.
    receipt = await cmds.loops_adopt(
        AdoptLoop(
            loopId="systemd:nightly.timer",
            ownerId="a_s_stylist2222",
            actor=LoopActor(kind="person", id="operator", privileged=True),
        )
    )
    assert receipt.adopted_from == "systemd:nightly.timer"
    record = svc.fallback._record(receipt.id)
    assert record["owner_kind"] == "agent"
    assert record["owner_id"] == "a_s_stylist2222"


@pytest.mark.asyncio
async def test_schedule_timezone_and_multi_weekdays(tmp_path: Path):
    # 1. Multi-weekday parsing & normalization
    spec = parse_schedule_spec("Fri, Mon, Wed at 09:00")
    assert spec is not None
    assert spec["kind"] == "weekly_days"
    assert spec["weekdays"] == [0, 2, 4]
    assert spec["label"] == "Mon, Wed, Fri at 09:00"

    assert parse_schedule_spec("Mon, Tue, Wed, Thu, Fri at 09:00")["kind"] == "weekdays"
    assert parse_schedule_spec("Mon, Tue, Wed, Thu, Fri, Sat, Sun at 09:00")["kind"] == "daily"

    # 2. Systemd OnCalendar formatting with timeZone
    assert (
        format_systemd_on_calendar("Mon, Wed, Fri at 09:00", "Asia/Manila")
        == "Mon,Wed,Fri *-*-* 09:00:00 Asia/Manila"
    )

    # 3. Next-run math in Asia/Manila (UTC+8):
    # is Monday. 00:30 UTC == 08:30 Asia/Manila -> next 09:00 Manila is 01:00 UTC same day.
    after_utc = datetime(2026, 12, 14, 0, 30, tzinfo=timezone.utc).timestamp()
    nxt = next_run_for_schedule("Mon, Wed, Fri at 09:00", after_utc, time_zone="Asia/Manila")
    assert nxt is not None
    nxt_manila = datetime.fromtimestamp(nxt, tz=ZoneInfo("Asia/Manila"))
    assert (nxt_manila.year, nxt_manila.month, nxt_manila.day, nxt_manila.hour, nxt_manila.minute) == (
        2026, 12, 14, 9, 0
    )

    # 4. Save + list roundtrip through LoopCommands + validation errors
    svc = PlatformLoops(state_dir=tmp_path / "loops", systemd=_FakeSystemd(tmp_path), platform="linux")
    cmds = LoopCommands(lambda: None, service=svc)
    actor = LoopActor(kind="person", id="operator", privileged=True)

    receipt = await cmds.loops_save(
        SaveLoop(
            draft=LoopDraft(
                name="MWF standup",
                kind="script",
                delivery="quiet",
                schedule="09:00",
                command="echo ok",
                timeZone="Asia/Manila",
                weekdays=["fri", "mon", "wed", "mon"],
            ),
            actor=actor,
        )
    )
    saved = svc.fallback._record(receipt.id)
    assert saved["time_zone"] == "Asia/Manila"
    assert saved["weekdays"] == ["mon", "wed", "fri"]
    assert saved["schedule"] == "Mon, Wed, Fri at 09:00"

    # Invalid timezone -> Unknown time zone
    with pytest.raises(PluginCommandError, match="Unknown time zone"):
        await cmds.loops_save(
            SaveLoop(
                draft=LoopDraft(
                    name="Bad tz",
                    kind="script",
                    delivery="quiet",
                    schedule="Daily at 09:00",
                    command="echo ok",
                    timeZone="Mars/Olympus",
                ),
                actor=actor,
            )
        )

    # Unknown weekday -> Unknown weekday
    with pytest.raises(PluginCommandError, match="Unknown weekday"):
        await cmds.loops_save(
            SaveLoop(
                draft=LoopDraft(
                    name="Bad day",
                    kind="script",
                    delivery="quiet",
                    schedule="09:00",
                    command="echo ok",
                    weekdays=["mon", "funday"],
                ),
                actor=actor,
            )
        )

    # Empty weekdays -> Choose at least one day
    with pytest.raises(PluginCommandError, match="Choose at least one day"):
        await cmds.loops_save(
            SaveLoop(
                draft=LoopDraft(
                    name="Empty days",
                    kind="script",
                    delivery="quiet",
                    schedule="09:00",
                    command="echo ok",
                    weekdays=[],
                ),
                actor=actor,
            )
        )

    # Partial edit omitting timeZone and weekdays preserves existing schedule fields
    await cmds.loops_save(
        SaveLoop(
            loopId=receipt.id,
            draft=LoopDraft(
                name="MWF standup (renamed)",
                kind="script",
                delivery="quiet",
                schedule="Mon, Wed, Fri at 09:00",
                command="echo ok",
            ),
            actor=actor,
        )
    )
    edited = svc.fallback._record(receipt.id)
    assert edited["name"] == "MWF standup (renamed)"
    assert edited["time_zone"] == "Asia/Manila"
    assert edited["weekdays"] == ["mon", "wed", "fri"]


@pytest.mark.asyncio
async def test_known_loop_agent_ids_uses_portable_members_list():
    from lens_nexus_plugin.backend import _fetch_known_loop_agent_ids

    class _FakePortableMembers:
        def model_dump(self, *, by_alias: bool = False):
            assert by_alias is True
            return {
                "members": [
                    {"agentId": "a_s_stylist2222", "kind": "agent", "name": "Stylist"},
                    {"agentId": "a_s_designer3333", "kind": "agent", "name": "Designer"},
                    {"agentId": "h_overseer", "kind": "human", "name": "Overseer"},
                    {"agentId": "", "kind": "agent", "name": "blank"},
                ]
            }

    class _FakeMembersClient:
        async def list(self):
            return _FakePortableMembers()

    class _FakeBackend:
        async def _nexus(self):
            return SimpleNamespace(members=_FakeMembersClient())

    known = await _fetch_known_loop_agent_ids(_FakeBackend())
    assert known == {"a_s_stylist2222", "a_s_designer3333"}


@pytest.mark.asyncio
async def test_switching_to_a_preset_or_daily_clears_saved_zone_and_days(tmp_path: Path):
    svc = PlatformLoops(state_dir=tmp_path / "loops", systemd=_FakeSystemd(tmp_path), platform="linux")
    cmds = LoopCommands(lambda: None, service=svc)
    actor = LoopActor(kind="person", id="operator", privileged=True)
    base = dict(kind="reminder", delivery="quiet", command="Stand up")

    async def save(loop_id=None, **fields):
        receipt = await cmds.loops_save(SaveLoop(loopId=loop_id, draft=LoopDraft(**{**base, **fields}), actor=actor))
        return receipt.id, svc.fallback._record(receipt.id)

    def manila(name):
        return dict(name=name, schedule="09:00", timeZone="Asia/Manila", weekdays=["mon", "wed"])

    # Save Mon/Wed Manila, reopen.
    job, row = await save(**manila("Standup"))
    assert (row["schedule"], row["time_zone"], row["weekdays"]) == ("Mon, Wed at 09:00", "Asia/Manila", ["mon", "wed"])

    # An unrelated edit (rename, same schedule, zone and days omitted) keeps them.
    _, row = await save(job, name="Standup renamed", schedule=row["schedule"])
    assert (row["name"], row["time_zone"], row["weekdays"]) == ("Standup renamed", "Asia/Manila", ["mon", "wed"])

    # Switch to the daily preset as the editor sends it: explicit clears. Reopen: no days, no zone.
    _, row = await save(job, name="Standup renamed", schedule="daily", timeZone=None, weekdays=None)
    assert (row["time_zone"], row["weekdays"]) == (None, None)
    _, row = await save(job, name="Standup again", schedule=row["schedule"])
    assert (row["time_zone"], row["weekdays"]) == (None, None)

    # A client that omits the fields entirely still loses them once the schedule changes.
    job2, _ = await save(**manila("Other"))
    _, row = await save(job2, name="Other", schedule="hourly")
    assert (row["time_zone"], row["weekdays"]) == (None, None)

    # Daily inside Custom keeps the chosen zone and clears the days.
    job3, _ = await save(**manila("Third"))
    _, row = await save(job3, name="Third", schedule="Daily at 09:00", timeZone="Asia/Manila", weekdays=None)
    assert (row["schedule"], row["time_zone"], row["weekdays"]) == ("Daily at 9:00 AM", "Asia/Manila", None)
