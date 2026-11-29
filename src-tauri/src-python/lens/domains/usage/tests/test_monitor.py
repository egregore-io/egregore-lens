from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from lens.domains.usage import credential_store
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


def test_legacy_pending_spend_stays_inert_without_confirmed_login(tmp_path, monkeypatch):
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
    from pydantic import ValidationError
    with pytest.raises(ValidationError, match="account_version"):
        asyncio.run(dispatch("usage.redeem_reset", {"request_id": request_id, "confirmed": True}, None))


def test_weekly_fixed_step_boundaries_and_durable_retry(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    credential_store.replace_oauth("claude", 1, "fixture-access", None, None, None)
    store = UsageMonitor(tmp_path / "usage.db")
    def poll(now, left, reset=188200):
        store.poll("claude", 1, lambda *_: observation(now, left, reset), now)
        return store.claim_alerts(now)
    assert not poll(1000, 50.01)
    event, = poll(1300, 38)
    assert event["message"] == "Claude: 38% weekly left, 52 hours to reset"
    assert not store.claim_alerts(1301)
    retry, = UsageMonitor(store.path).claim_alerts(1600)
    assert retry == event
    store.acknowledge(retry["event_id"])
    assert not poll(1900, 25.01)
    severe, = poll(2200, 25)
    store.acknowledge(severe["event_id"])
    assert severe["event_id"] != event["event_id"]
    assert not poll(2500, 37)
    assert not poll(2800, 1, reset=2799)
    new, = poll(188500, 39, reset=500000)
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


def test_repeated_retirements_leave_new_slots_available_for_login(tmp_path):
    store = UsageMonitor(tmp_path / "usage.db")
    for _ in range(33):
        slot = store.add_profile("claude")
        store.remove_profile("claude", slot)
    slot = store.add_profile("claude")
    row = next(r for r in store.snapshot().accounts if r.slot == slot)
    assert slot == 35 and row.enabled and not row.connected and row.capture_command is None


def test_real_refresh_command_notifies_only_once_across_instances(tmp_path, monkeypatch):
    import asyncio
    import time
    from types import SimpleNamespace
    from lens.domains.usage import service
    from lens.runtime.command import dispatch

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    now = int(time.time())
    store = service._monitor()
    credential_store.replace_oauth("claude", 1, "fixture-access", None, None, None)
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
def test_separate_lens_homes_have_independent_read_admission(tmp_path, provider):
    first = UsageMonitor(tmp_path / "lens-a" / "subscriptions.sqlite3")
    path_b = tmp_path / "lens-b" / "subscriptions.sqlite3"
    calls = []

    def read(provider, slot):
        calls.append(provider)
        return observation()

    assert first.poll(provider, 1, read, 1000)
    second = UsageMonitor(path_b)
    row = next(account for account in second.snapshot().accounts if account.provider == provider)
    assert not row.windows and not row.history and row.observed_at is None
    assert row.next_check_at is None and not second.claim_alerts(1000)
    assert second.poll(provider, 1, lambda *_: observation(left=72), 1000)
    assert next(a for a in first.snapshot().accounts if a.provider == provider).windows[0].percent_left == 38
    assert next(a for a in second.snapshot().accounts if a.provider == provider).windows[0].percent_left == 72
    assert not second.poll(provider, 1, read, 1299)
    assert second.poll(provider, 1, read, 1300)
    assert first.poll(provider, 1, read, 1300)
    assert len(calls) == 3


def test_distinct_monitor_files_in_the_same_parent_have_independent_admission(tmp_path):
    first = UsageMonitor(tmp_path / "test.db")
    daily = UsageMonitor(tmp_path / "daily.db")
    assert first.poll("glm", 1, lambda *_: observation(left=38), 1000)
    assert daily.poll("glm", 1, lambda *_: observation(left=72), 1000)
    assert next(a for a in daily.snapshot().accounts if a.provider == "glm").windows[0].percent_left == 72


def test_alias_paths_to_the_same_monitor_cannot_create_another_budget(tmp_path):
    path = tmp_path / "usage.db"
    first = UsageMonitor(path)
    alias = tmp_path / "alias.db"
    alias.symlink_to(path)
    second = UsageMonitor(alias)
    assert first.path == second.path
    assert first.poll("glm", 1, lambda *_: observation(), 1000)
    assert not second.poll("glm", 1, lambda *_: pytest.fail("alias bypassed interval"), 1001)


def test_slots_in_one_monitor_still_share_the_provider_budget(tmp_path, monkeypatch):
    monkeypatch.setattr(credential_store, "generation", lambda *_: "fixture-generation")
    store = UsageMonitor(tmp_path / "usage.db")
    slot = store.add_profile("glm")
    assert store.poll("glm", 1, lambda *_: observation(), 1000)
    assert not store.poll("glm", slot, lambda *_: pytest.fail("slot bypassed interval"), 1001)
    assert store.poll("glm", slot, lambda *_: observation(1300), 1300)


def test_poll_scoping_keeps_machine_wide_reset_lock(tmp_path):
    from lens.domains.usage.monitor import _provider_lock

    with _provider_lock("codex-reset") as first:
        assert first
        with _provider_lock("codex-reset") as second:
            assert not second
        assert UsageMonitor(tmp_path / "usage.db").poll("codex", 1, lambda *_: observation(), 1000)


def test_slow_test_lens_reader_cannot_block_daily_lens(tmp_path):
    test_lens = UsageMonitor(tmp_path / "test.db")
    daily = UsageMonitor(tmp_path / "daily.db")
    entered, finish = Event(), Event()

    def slow_reader(*_):
        entered.set()
        assert finish.wait(4)
        return observation(left=38)

    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(test_lens.poll, "glm", 1, slow_reader, 1000)
        assert entered.wait(2)
        try:
            assert daily.poll("glm", 1, lambda *_: observation(left=72), 1000)
        finally:
            finish.set()
        assert pending.result()
    daily_row = next(a for a in daily.snapshot().accounts if a.provider == "glm")
    assert not daily_row.stale and daily_row.windows[0].percent_left == 72


def test_test_lens_long_backoff_cannot_spend_daily_lens_budget(tmp_path):
    test_lens = UsageMonitor(tmp_path / "test.db")
    daily = UsageMonitor(tmp_path / "daily.db")

    def limited(*_):
        raise UsageUnavailable(3600)

    assert not test_lens.poll("glm", 1, limited, 1000)
    assert not UsageMonitor(test_lens.path).poll("glm", 1, lambda *_: pytest.fail("same-scope backoff"), 1300)
    assert daily.poll("glm", 1, lambda *_: observation(1300, left=72), 1300)
    assert daily.poll("glm", 1, lambda *_: observation(1600, left=71), 1600)
    row = next(a for a in UsageMonitor(test_lens.path).snapshot().accounts if a.provider == "glm")
    assert row.stale and row.next_check_at == 4600


def _legacy_local_retry_after(path):
    """Retain the predecessor's real local dispatch fields, without a scoped gate."""
    store = UsageMonitor(path)
    second_slot = store.add_profile("glm")
    store.snapshot()

    def throttled(*_):
        raise UsageUnavailable(3600)

    assert not store.poll("glm", 1, throttled, 1000)
    row = next(a for a in store.snapshot().accounts if a.provider == "glm" and a.slot == 1)
    assert row.next_check_at == 4600
    with store.transaction(outbound=True) as db:
        db.execute("DELETE FROM shared.poll_deadlines")
        db.execute("PRAGMA shared.user_version=0")
    return second_slot


def test_upgrade_keeps_own_retry_after_across_all_slots_once(tmp_path, monkeypatch):
    monkeypatch.setattr(credential_store, "generation", lambda *_: "fixture-generation")
    path = tmp_path / "daily" / "subscriptions.sqlite3"
    second_slot = _legacy_local_retry_after(path)
    upgraded = UsageMonitor(path)
    assert not upgraded.poll("glm", second_slot, lambda *_: pytest.fail("own Retry-After bypassed"), 1300)
    assert not UsageMonitor(path).poll("glm", second_slot, lambda *_: pytest.fail("restart lost embargo"), 4599)
    assert upgraded.poll("glm", second_slot, lambda *_: observation(4600), 4600)
    # A later migration must not re-import a stale local next_at witness.
    with upgraded.transaction() as db:
        db.execute("UPDATE profiles SET next_at=9000 WHERE provider='glm' AND slot=1")
    assert UsageMonitor(path).poll("glm", second_slot, lambda *_: observation(4900), 4900)


def test_upgrade_captures_own_retry_after_before_owner_change_erases_it(tmp_path, monkeypatch):
    monkeypatch.setattr(credential_store, "generation", lambda *_: "old-fixture-generation")
    path = tmp_path / "daily" / "subscriptions.sqlite3"
    second_slot = _legacy_local_retry_after(path)
    monkeypatch.setattr(credential_store, "generation", lambda *_: "new-fixture-generation")
    upgraded = UsageMonitor(path)
    # The normal first snapshot synchronizes owners and resets profile deadlines.
    assert all(a.next_check_at is None for a in upgraded.snapshot().accounts if a.provider == "glm")
    assert not upgraded.poll("glm", second_slot, lambda *_: pytest.fail("owner sync erased embargo witness"), 1300)
    assert upgraded.poll("glm", second_slot, lambda *_: observation(4600), 4600)


def test_upgrade_never_spreads_foreign_blocked_deadline_without_local_dispatch(tmp_path, monkeypatch):
    monkeypatch.setattr(credential_store, "generation", lambda *_: "fixture-generation")
    path = tmp_path / "daily" / "subscriptions.sqlite3"
    store = UsageMonitor(path)
    second_slot = store.add_profile("glm")
    store.snapshot()
    with store.transaction(outbound=True) as db:
        # The old global gate could set next_at/stale without dispatching here.
        db.execute("UPDATE profiles SET next_at=9000,stale=1 WHERE provider='glm' AND slot=1")
        db.execute("DELETE FROM shared.poll_deadlines")
        db.execute("PRAGMA shared.user_version=0")
    upgraded = UsageMonitor(path)
    assert upgraded.poll("glm", second_slot, lambda *_: observation(1300), 1300)
    local = next(a for a in upgraded.snapshot().accounts if a.provider == "glm" and a.slot == 1)
    assert local.next_check_at == 9000  # retained only on its existing row, not promoted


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
    peer = UsageMonitor(path)
    for when in (1300, 4600, 4636):
        assert not peer.poll("glm", 1, lambda *_: pytest.fail("Vendor backoff bypassed"), when)
    assert peer.poll("glm", 1, lambda *_: observation(4637), 4637)


def _poll_from_separate_process(args):
    path, now = args
    return UsageMonitor(path).poll("glm", 1, lambda *_: observation(now), now)


def test_processes_with_the_same_monitor_share_vendor_reservation(tmp_path):
    from concurrent.futures import ProcessPoolExecutor
    from multiprocessing import get_context

    path = tmp_path / "usage.db"
    UsageMonitor(path)
    with ProcessPoolExecutor(4, mp_context=get_context("spawn")) as pool:
        assert sum(pool.map(_poll_from_separate_process, [(path, 1000)] * 8)) == 1
    with ProcessPoolExecutor(1, mp_context=get_context("spawn")) as restarted:
        assert not restarted.submit(_poll_from_separate_process, (path, 1299)).result()
        assert restarted.submit(_poll_from_separate_process, (path, 1300)).result()


def test_processes_with_separate_monitors_have_independent_reservations(tmp_path):
    from concurrent.futures import ProcessPoolExecutor
    from multiprocessing import get_context

    homes = [tmp_path / str(i) / "usage.db" for i in range(4)]
    with ProcessPoolExecutor(4, mp_context=get_context("spawn")) as pool:
        assert all(pool.map(_poll_from_separate_process, [(path, 1000) for path in homes]))


def test_different_native_home_cannot_inherit_another_logins_observation(tmp_path, monkeypatch):
    first = UsageMonitor(tmp_path / "lens-a" / "subscriptions.sqlite3")
    assert first.poll("codex", 1, lambda *_: observation(), 1000)
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "different-cli-home"))
    second = UsageMonitor(tmp_path / "lens-b" / "subscriptions.sqlite3")
    row = next(account for account in second.snapshot().accounts if account.provider == "codex")
    assert row.next_check_at is None and not row.windows and row.auth_state == "not_seen"
    assert second.poll("codex", 1, lambda *_: {"auth_state": "not_seen"}, 1000)
    row = next(account for account in second.snapshot().accounts if account.provider == "codex")
    assert not row.windows and not row.history and not second.claim_alerts(1000)


def test_subsecond_checks_do_not_shorten_five_minute_interval(tmp_path, monkeypatch):
    from lens.domains.usage import monitor

    wall_time = [1000.9]
    monkeypatch.setattr(monitor.time, "time", lambda: wall_time[0])
    assert UsageMonitor(tmp_path / "a.db").poll("glm", 1, lambda *_: observation())
    wall_time[0] = 1300.1
    assert not UsageMonitor(tmp_path / "a.db").poll("glm", 1, lambda *_: pytest.fail("early read"))


def test_slow_reader_cannot_overlap_and_cooldown_starts_at_completion(tmp_path, monkeypatch):
    from lens.domains.usage import monitor

    tick = [1000]
    monkeypatch.setattr(monitor.time, "time", lambda: tick[0])
    first = UsageMonitor(tmp_path / "a.db")
    peer = UsageMonitor(first.path)
    entered, finish = Event(), Event()
    starts = []

    def slow_reader(*_):
        tick[0] += 12  # native credential lookup before transport dispatch
        starts.append(tick[0])
        entered.set()
        assert finish.wait(3)
        return observation()

    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(first.poll, "glm", 1, slow_reader)
        assert entered.wait(2)
        tick[0] = 1600
        try:
            assert not peer.poll("glm", 1, lambda *_: pytest.fail("overlapping attempt"))
        finally:
            finish.set()
        assert pending.result()
    assert not peer.poll("glm", 1, lambda *_: pytest.fail("early attempt"), 1899)
    assert peer.poll("glm", 1, lambda *_: starts.append(1900) or observation(), 1900)
    assert starts == [1012, 1900]


def _exit_during_read(path):
    import os
    UsageMonitor(path).poll("glm", 1, lambda *_: os._exit(23), 1000)


def test_abandoned_attempt_requires_recovery_cooldown(tmp_path):
    from multiprocessing import get_context

    child = get_context("spawn").Process(target=_exit_during_read, args=(tmp_path / "a.db",))
    child.start()
    child.join(6)
    assert child.exitcode == 23
    peer = UsageMonitor(tmp_path / "a.db")
    assert not peer.poll("glm", 1, lambda *_: pytest.fail("unobserved completion"), 1600)
    assert not peer.poll("glm", 1, lambda *_: pytest.fail("recovery cooldown"), 1899)
    assert peer.poll("glm", 1, lambda *_: observation(), 1900)


def test_upgrade_keeps_local_backoff_without_importing_machine_global_embargo(tmp_path):
    import sqlite3
    from pathlib import Path

    path = tmp_path / "old-lens.db"
    store = UsageMonitor(path)
    assert store.poll("glm", 1, lambda *_: observation(left=9), 1000)
    assert store.claim_alerts(1000)
    with store.transaction() as db:
        db.execute("PRAGMA user_version=0")
        db.execute("UPDATE profiles SET next_at=2400 WHERE provider='glm'")
    shared = Path.home() / ".local/state/egregore-lens/subscription-quota/admission.sqlite3"
    shared.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(shared) as gate:
        gate.execute("DROP TABLE IF EXISTS admission")
        gate.execute("""CREATE TABLE admission(provider TEXT PRIMARY KEY, next_at INTEGER,
                    attempt INTEGER, scope TEXT, reading TEXT, stale INTEGER)""")
        gate.execute("INSERT INTO admission VALUES ('glm',4637,1,'old','{}',0)")

    store = UsageMonitor(path)
    assert not store.claim_alerts(1600)
    row = next(account for account in store.snapshot().accounts if account.provider == "glm")
    assert not row.windows and not row.history and row.observed_at is None
    assert not store.poll("glm", 1, lambda *_: pytest.fail("lost old deadline"), 1600)
    assert store.poll("glm", 1, lambda *_: observation(2400), 2400)
    with sqlite3.connect(shared) as gate:
        tables = [entry[0] for entry in gate.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        assert tables == ["admission"]  # read admission never touches the old machine-wide store
        assert gate.execute("SELECT next_at FROM admission").fetchone()[0] == 4637


def test_go_logout_during_cooldown_cannot_publish_another_homes_alert(tmp_path, monkeypatch):
    from lens.domains.usage import readers

    data = tmp_path / "native"
    monkeypatch.setenv("XDG_DATA_HOME", str(data))
    login = data / "opencode" / "auth.json"
    login.parent.mkdir(parents=True)
    login.write_text('{"opencode-go":{"type":"api","key":"synthetic-login"}}')
    calls = []

    def quota(*_):
        calls.append(1)
        return 200, {}, b'{"usage":{"weekly":{"percent":98}}}'

    monkeypatch.setattr(readers, "_vendor_get", quota)
    first = UsageMonitor(tmp_path / "a.db")
    monkeypatch.setattr(readers.time, "time", lambda: 1000)
    assert first.poll("opencode-go", 1, now=1000)
    assert first.claim_alerts(1000)
    login.write_text("{}")
    peer = UsageMonitor(tmp_path / "b.db")
    assert peer.poll("opencode-go", 1, now=1001)
    account = next(row for row in peer.snapshot().accounts if row.provider == "opencode-go")
    assert not account.windows and account.observed_at is None and not peer.claim_alerts(1001)
    assert len(calls) == 1


@pytest.mark.parametrize("acknowledged", [False, True])
def test_confirmed_logout_retires_slot_observation_and_alert(tmp_path, acknowledged):
    store = UsageMonitor(tmp_path / "quota.db")
    assert store.poll("codex", 1, lambda *_: observation(1000, 9), 1000)
    old, = store.claim_alerts(1000)
    if acknowledged:
        store.acknowledge(old["event_id"])
    assert store.poll("codex", 1, lambda *_: {"auth_state": "not_seen", "observed_at": 1400}, 1400)
    reopened = UsageMonitor(store.path)
    account = next(row for row in reopened.snapshot().accounts if row.provider == "codex")
    assert account.auth_state == "not_seen" and account.observed_at is None and not account.history
    assert account.next_check_at == 1700 and not reopened.claim_alerts(1400)
    assert not reopened.poll("codex", 1, lambda *_: pytest.fail("logout bypassed cooldown"), 1699)
    assert reopened.poll("codex", 1, lambda *_: observation(5000, 2), 5000)
    fresh, = reopened.claim_alerts(5000)
    assert fresh["event_id"] != old["event_id"] and "2% weekly left" in fresh["message"]
    account = next(r for r in reopened.snapshot().accounts if r.provider == "codex")
    assert [p.percent_left for p in account.history] == [2]


@pytest.mark.parametrize("status", ["transient", "expired", "no_access"])
def test_unconfirmed_login_loss_preserves_same_login_retry(tmp_path, status):
    store = UsageMonitor(tmp_path / "quota.db")
    assert store.poll("glm", 1, lambda *_: observation(1000, 9), 1000)
    original, = store.claim_alerts(1000)

    def unavailable(*_):
        if status == "transient":
            raise UsageUnavailable()
        return {"auth_state": status, "observed_at": 1400}

    store.poll("glm", 1, unavailable, 1400)
    assert not store.claim_alerts(1400)
    reopened = UsageMonitor(store.path)
    row = next(r for r in reopened.snapshot().accounts if r.provider == "glm")
    assert row.observed_at == 1000 and [p.percent_left for p in row.history] == [9]
    assert reopened.poll("glm", 1, lambda *_: observation(5000, 9), 5000)
    assert reopened.claim_alerts(5000) == [original]


def test_observed_logout_during_local_toggle_still_retires_the_previous_login(tmp_path):
    store = UsageMonitor(tmp_path / "quota.db")
    assert store.poll("glm", 1, lambda *_: observation(1000, 9), 1000)
    old, = store.claim_alerts(1000)

    def logout(provider, slot):
        store.set_enabled(provider, slot, False)
        return {"auth_state": "not_seen"}

    store.poll("glm", 1, logout, 1400)
    store.set_enabled("glm", 1, True)
    assert not store.claim_alerts(1400)
    assert store.poll("glm", 1, lambda *_: observation(5000, 2), 5000)
    assert store.claim_alerts(5000)[0]["event_id"] != old["event_id"]


def test_reopen_prior_signed_out_row_retires_only_its_state(tmp_path):
    store = UsageMonitor(tmp_path / "quota.db")
    for provider in ("glm", "codex"):
        assert store.poll(provider, 1, lambda *_: observation(1000, 9), 1000)
    events = {event["provider"]: event for event in store.claim_alerts(1000)}
    with store.transaction() as db:
        db.execute("UPDATE profiles SET reading=? WHERE provider='glm'", ('{"auth_state":"not_seen","observed_at":1000}',))
        db.execute("PRAGMA user_version=1")
    reopened = UsageMonitor(store.path)
    row = next(r for r in reopened.snapshot().accounts if r.provider == "glm")
    assert row.observed_at is None and not row.history and row.next_check_at == 1300
    assert reopened.claim_alerts(1600) == [events["codex"]]
    assert reopened.poll("glm", 1, lambda *_: observation(5000, 2), 5000)
    new = next(event for event in reopened.claim_alerts(5000) if event["provider"] == "glm")
    assert new["event_id"] != events["glm"]["event_id"]


def test_missing_codex_executable_is_not_a_confirmed_logout(tmp_path, monkeypatch):
    from lens.domains.usage import codex

    store = UsageMonitor(tmp_path / "quota.db")
    assert store.poll("codex", 1, lambda *_: observation(1000, 9), 1000)
    monkeypatch.setattr(codex, "_COMMAND", (str(tmp_path / "missing-codex"),))
    assert not store.poll("codex", 1, now=1400)
    account = next(row for row in store.snapshot().accounts if row.provider == "codex")
    assert account.stale and account.observed_at == 1000 and account.windows[0].percent_left == 9


@pytest.mark.parametrize("acknowledged", [False, True])
def test_unusable_go_credential_retains_observation_and_notification(tmp_path, monkeypatch, acknowledged):
    import json
    from lens.domains.usage import readers

    auth = tmp_path / "native/opencode/auth.json"
    auth.parent.mkdir(parents=True)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "native"))
    clock = [1000]
    monkeypatch.setattr(readers.time, "time", lambda: clock[0])
    calls = []

    def vendor(*_):
        calls.append(clock[0])
        return 200, {}, b'{"usage":{"weekly":{"percent":91,"resetsAt":188200}}}'

    monkeypatch.setattr(readers, "_vendor_get", vendor)
    home = tmp_path / "lens" / "quota.db"
    key = {"type": "api", "key": "synthetic"}
    auth.write_text(json.dumps({"opencode-go": key}))
    store = UsageMonitor(home)
    assert store.poll("opencode-go", 1)
    original, = store.claim_alerts(clock[0])
    if acknowledged:
        store.acknowledge(original["event_id"])

    clock[0] = 1400
    auth.write_text('{"opencode-go":{"type":"api","key":{}}}')
    assert not store.poll("opencode-go", 1)
    reopened = UsageMonitor(home)
    row = next(r for r in reopened.snapshot().accounts if r.provider == "opencode-go")
    assert row.stale and row.observed_at == 1000 and row.windows[0].percent_left == 9
    assert row.next_check_at == 1700 and [p.percent_left for p in row.history] == [9]
    assert not reopened.claim_alerts(clock[0])
    auth.write_text(json.dumps({"opencode-go": key}))
    clock[0] = 1699
    assert not reopened.poll("opencode-go", 1)
    clock[0] = 5000
    assert reopened.poll("opencode-go", 1)
    row = next(r for r in reopened.snapshot().accounts if r.provider == "opencode-go")
    assert [p.at for p in row.history] == [1000, 5000] and calls == [1000, 5000]
    assert reopened.claim_alerts(clock[0]) == ([] if acknowledged else [original])
