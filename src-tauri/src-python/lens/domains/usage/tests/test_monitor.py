from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from lens.domains.usage.monitor import UsageMonitor
from lens.domains.usage.readers import UsageUnavailable


def observation(now=1000, left=38, reset=188200):
    return {"auth_state": "ok", "observed_at": now, "windows": [{
        "key": "seven_day", "label": "Weekly", "percent_left": left,
        "resets_at": reset, "weekly": True,
    }]}


def test_shared_admission_works_across_instances_and_failures(tmp_path):
    path = tmp_path / "usage.db"
    first, second = UsageMonitor(path), UsageMonitor(path)
    entered, release = Event(), Event()
    def read(provider, slot):
        entered.set()
        assert release.wait(4)
        return observation()
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(first.poll, "glm", 1, read, 1000)
        assert entered.wait(2)
        assert not second.poll("glm", 1, read, 1001)
        release.set()
        assert pending.result()
    assert not second.poll("glm", 1, read, 1299)
    def unavailable(*_):
        raise UsageUnavailable(680)
    second.poll("glm", 1, unavailable, 1300)
    row = next(r for r in first.snapshot().accounts if r.provider == "glm")
    assert row.stale and row.next_check_at == 1980
    assert row.observed_at == 1000 and row.windows[0].percent_left == 38
    assert len(row.history) == 1


def test_profile_lifecycle_and_settings(tmp_path):
    store = UsageMonitor(tmp_path / "usage.db")
    slot = store.add_profile("claude")
    assert slot == 2
    store.poll("claude", slot, lambda *_: observation(), 1000)
    store.set_enabled("claude", slot, False)
    assert not store.poll("claude", slot, lambda *_: pytest.fail("disabled"), 1500)
    store.set_thresholds(45, 20)
    restored = UsageMonitor(store.path).snapshot()
    assert (restored.warn, restored.alert) == (45, 20)
    assert len(restored.accounts) == 6
    store.remove_profile("claude", slot)
    assert store.add_profile("claude") > slot  # old capture commands must stay retired


def test_reset_requires_available_credit_and_reuses_uncertain_operation(tmp_path):
    import uuid
    store = UsageMonitor(tmp_path / "usage.db")
    row = {**observation(), "reset_credits": {"available_count": 2, "expires_at": []}}
    store.poll("codex", 1, lambda *_: row, 1000)
    ids = []
    first, retry = str(uuid.uuid4()), str(uuid.uuid4())
    def spend(key, *, confirmed):
        assert confirmed
        ids.append(key)
        if len(ids) == 1:
            raise RuntimeError("response lost")
        return "alreadyRedeemed"
    with pytest.raises(ValueError):
        store.reset(first, False, spend, 1000)
    with pytest.raises(RuntimeError):
        store.reset(first, True, spend, 1000)
    assert store.reset(retry, True, spend, 1100) == "alreadyRedeemed"
    assert ids == [first, first]
    assert store.reset(first, True, spend, 1101) == "alreadyRedeemed"
    with pytest.raises(ValueError):
        store.reset(str(uuid.uuid4()), True, spend, 1102)
    assert not store.poll("codex", 1, lambda *_: pytest.fail("immediate re-poll"), 1103)


def test_weekly_alerts_strict_boundaries_and_durable_retry(tmp_path):
    store = UsageMonitor(tmp_path / "usage.db")
    def poll(now, left, reset=188200):
        store.poll("claude", 1, lambda *_: observation(now, left, reset), now)
        return store.claim_alerts(now)
    assert not poll(1000, 40)
    event, = poll(1300, 38)
    assert event["message"] == "Claude: 38% weekly left, 52 hours to reset"
    assert not store.claim_alerts(1301)
    retry, = UsageMonitor(store.path).claim_alerts(1600)
    assert retry == event
    store.acknowledge(retry["event_id"])
    assert not poll(1900, 15)
    severe, = poll(2200, 14)
    store.acknowledge(severe["event_id"])
    assert severe["event_id"] != event["event_id"]
    assert not poll(2500, 37)
    assert not poll(2800, 1, reset=2799)
    new, = poll(3100, 39, reset=500000)
    assert new["event_id"] != severe["event_id"]


def test_registry_round_trip_with_offline_readers(tmp_path, monkeypatch):
    import asyncio
    from lens.domains.usage.service import UsageService
    from lens.runtime.command import dispatch

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    UsageService()
    result = asyncio.run(dispatch("usage.dashboard", {}, None))
    assert len(result.accounts) == 5
    result = asyncio.run(dispatch("usage.configure_thresholds", {"warn": 45, "alert": 10}, None))
    assert result.warn == 45


def test_auth_check_time_does_not_replace_last_quota_observation(tmp_path):
    store = UsageMonitor(tmp_path / "usage.db")
    store.poll("glm", 1, lambda *_: observation(), 1000)
    store.poll("glm", 1, lambda *_: {"auth_state": "expired", "observed_at": 1300}, 1300)
    account = next(r for r in store.snapshot().accounts if r.provider == "glm")
    assert account.observed_at == 1000
    assert account.auth_state == "expired" and not account.windows


def test_retired_capture_commands_cannot_exhaust_subscription_monitor(tmp_path):
    store = UsageMonitor(tmp_path / "usage.db")
    for _ in range(33):
        slot = store.add_profile("claude")
        store.remove_profile("claude", slot)
    slot = store.add_profile("claude")
    assert next(r for r in store.snapshot().accounts if r.slot == slot).capture_command


def test_real_refresh_command_notifies_only_once_across_instances(tmp_path, monkeypatch):
    import asyncio
    import time
    from types import SimpleNamespace
    from lens.domains.usage import service
    from lens.runtime.command import dispatch

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    now = int(time.time())
    store = service._monitor()
    for row in store.snapshot().accounts:
        if row.provider != "claude":
            store.set_enabled(row.provider, row.slot, False)
    store.poll("claude", 1, lambda *_: observation(now, 13, now + 3600), now)
    delivered = []
    async def notify(command, body, app_handle):
        assert command == "nexus.notify_quota"
        delivered.append(body)
        return SimpleNamespace(delivered=True)
    monkeypatch.setattr(service, "dispatch", notify)
    service.UsageService()
    for _ in range(2):
        snapshot = asyncio.run(dispatch("usage.refresh_dashboard", {}, None))
        assert snapshot.accounts[0].windows[0].percent_left == 13
    assert len(delivered) == 1 and delivered[0]["message"] == "Claude: 13% weekly left, 1 hour to reset"
