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


def test_legacy_pending_spend_stays_inert_and_old_reset_wire_is_unavailable(tmp_path, monkeypatch):
    import asyncio
    import sqlite3
    from uuid import uuid4
    from lens.domains.usage import codex, service
    from lens.runtime.command import dispatch

    request_id = str(uuid4())
    path = tmp_path / "usage.db"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE redemption (id TEXT PRIMARY KEY, outcome TEXT, busy_until INTEGER)")
        db.execute("INSERT INTO redemption VALUES (?,NULL,0)", (request_id,))
    store = UsageMonitor(path)
    monkeypatch.setattr(service, "_monitor", lambda: store)
    monkeypatch.setattr(codex, "_rpc", lambda *args: pytest.fail("A legacy operation invoked the native CLI"))
    service.UsageService()
    assert len(asyncio.run(dispatch("usage.dashboard", {}, None)).accounts) == 5
    with pytest.raises(KeyError, match="unknown command"):
        asyncio.run(dispatch("usage.redeem_reset", {"request_id": request_id, "confirmed": True}, None))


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


@pytest.mark.parametrize("provider", ["codex", "opencode-go", "glm"])
def test_same_login_across_lens_homes_shares_admission_and_quota(tmp_path, provider):
    first = UsageMonitor(tmp_path / "lens-a" / "subscriptions.sqlite3")
    path_b = tmp_path / "lens-b" / "subscriptions.sqlite3"
    calls = []

    def read(provider, slot):
        calls.append(provider)
        return observation()

    assert first.poll(provider, 1, read, 1000)
    assert not UsageMonitor(path_b).poll(provider, 1, read, 1000)
    second = UsageMonitor(path_b)
    row = next(account for account in second.snapshot().accounts if account.provider == provider)
    assert row.windows[0].percent_left == 38 and row.next_check_at == 1300
    assert not second.poll(provider, 1, read, 1299)
    assert second.poll(provider, 1, read, 1300)
    assert not first.poll(provider, 1, read, 1300)
    assert len(calls) == 2


def test_backoff_starts_at_receipt_and_survives_monitor_toggle_and_restart(tmp_path, monkeypatch):
    from lens.domains.usage import monitor

    wall_time = [1000]
    monkeypatch.setattr(monitor.time, "time", lambda: wall_time[0])
    path = tmp_path / "lens-a" / "subscriptions.sqlite3"
    store = UsageMonitor(path)

    def limited(provider, slot):
        store.set_enabled(provider, slot, False)
        store.set_enabled(provider, slot, True)
        wall_time[0] += 37
        raise UsageUnavailable(3600)

    assert not store.poll("glm", 1, limited)
    row = next(account for account in UsageMonitor(path).snapshot().accounts if account.provider == "glm")
    assert row.next_check_at == 4637
    peer = UsageMonitor(tmp_path / "lens-b" / "subscriptions.sqlite3")
    for when in (1300, 4600, 4636):
        assert not peer.poll("glm", 1, lambda *_: pytest.fail("Vendor backoff bypassed"), when)
    assert peer.poll("glm", 1, lambda *_: observation(4637), 4637)


def _poll_from_separate_process(args):
    path, now = args
    return UsageMonitor(path).poll("glm", 1, lambda *_: observation(now), now)


def test_processes_with_separate_lens_homes_share_vendor_reservation(tmp_path):
    from concurrent.futures import ProcessPoolExecutor
    from multiprocessing import get_context

    homes = [tmp_path / str(i) / "usage.db" for i in range(8)]
    with ProcessPoolExecutor(4, mp_context=get_context("spawn")) as pool:
        assert sum(pool.map(_poll_from_separate_process, [(path, 1000) for path in homes])) == 1
    with ProcessPoolExecutor(1, mp_context=get_context("spawn")) as restarted:
        assert not restarted.submit(_poll_from_separate_process, (homes[0], 1299)).result()
        assert restarted.submit(_poll_from_separate_process, (homes[0], 1300)).result()


def test_different_native_home_cannot_inherit_another_logins_observation(tmp_path, monkeypatch):
    first = UsageMonitor(tmp_path / "lens-a" / "subscriptions.sqlite3")
    assert first.poll("codex", 1, lambda *_: observation(), 1000)
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "different-cli-home"))
    second = UsageMonitor(tmp_path / "lens-b" / "subscriptions.sqlite3")
    assert not second.poll("codex", 1, lambda *_: pytest.fail("duplicate read"), 1000)
    row = next(account for account in second.snapshot().accounts if account.provider == "codex")
    assert row.next_check_at == 1300 and not row.windows and row.auth_state == "not_seen"


def test_subsecond_checks_do_not_shorten_five_minute_interval(tmp_path, monkeypatch):
    from lens.domains.usage import monitor

    wall_time = [1000.9]
    monkeypatch.setattr(monitor.time, "time", lambda: wall_time[0])
    assert UsageMonitor(tmp_path / "a.db").poll("glm", 1, lambda *_: observation())
    wall_time[0] = 1300.1
    assert not UsageMonitor(tmp_path / "b.db").poll("glm", 1, lambda *_: pytest.fail("early read"))
