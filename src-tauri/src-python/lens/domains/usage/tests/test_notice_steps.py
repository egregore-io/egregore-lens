"""T-453: a countdown/observation refresh is not another weekly crossing."""
import pytest

from lens.domains.usage import credential_store
from lens.domains.usage.monitor import UsageMonitor, WEEK
from lens.domains.usage.tests.test_monitor import observation


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    credential_store.replace_oauth("claude", 1, "fixture-access", None, None, None)
    return UsageMonitor(tmp_path / "quota.db")


def poll(store, now, left, reset=188200, provider="claude", slot=1):
    assert store.poll(provider, slot, lambda *_: observation(now, left, reset), now)
    return store.claim_alerts(now)


def test_all_four_fixed_steps_once_despite_bounces_settings_changes_and_restart(store):
    assert not poll(store, 1000, 50.01)
    events = []
    for now, left, expected in [(1300, 50, True), (1600, 36, False), (1900, 25.01, False),
                                (2200, 25, True), (2500, 10.01, False), (2800, 10, True),
                                (3100, 5.01, False), (3400, 5, True), (3700, 1, False)]:
        store = UsageMonitor(store.path)
        store.set_thresholds(70, 60)  # UI coloring never re-arms agent notices.
        emitted = poll(store, now, left)
        assert bool(emitted) == expected
        for event in emitted:
            events.append(event)
            store.acknowledge(event["event_id"])
    assert len({event["event_id"] for event in events}) == 4
    assert not poll(store, 4000, 99)
    assert not poll(store, 4300, 36)
    assert not poll(store, 4600, 5)


def test_unchanged_36_percent_reset_second_jitter_does_not_rearm_acknowledged_notice(store):
    event, = poll(store, 1000, 36)
    store.acknowledge(event["event_id"])
    for now, reset in [(1300, 188199), (3100, 188200), (4900, 188201), (6700, 188200)]:
        assert not poll(UsageMonitor(store.path), now, 36, reset)


def test_pending_event_keeps_id_and_original_text_across_countdown_change_and_restart(store):
    event, = poll(store, 1000, 36)
    retry, = poll(UsageMonitor(store.path), 4600, 36, 188199)
    assert retry == event
    assert not store.claim_alerts(4601)
    store.acknowledge(event["event_id"])
    assert not store.claim_alerts(4900)


def test_only_lowest_new_step_is_sent_after_a_large_drop_and_a_new_week_rearms(store):
    assert not poll(store, 1000, 90)
    event, = poll(store, 1300, 4)
    store.acknowledge(event["event_id"])
    assert not poll(store, 1600, 20)
    assert not poll(store, 1900, 4)
    new, = poll(UsageMonitor(store.path), 188500, 36, 188200 + WEEK)
    assert new["event_id"] != event["event_id"]
    store.acknowledge(new["event_id"])
    assert not poll(store, 188800, 36, 188200 + WEEK - 1)


def test_missing_then_returning_reset_and_recovery_do_not_rearm_the_same_week(store):
    event, = poll(store, 1000, 36, None)
    store.acknowledge(event["event_id"])
    assert not poll(store, 1300, 80, None)
    assert not poll(store, 1600, 36, None)
    assert not poll(store, 1900, 36, 188200)
    assert not poll(UsageMonitor(store.path), 2200, 36, None)


def test_overlapping_refresh_claims_have_one_event_and_acknowledgement_is_exact(store):
    from concurrent.futures import ThreadPoolExecutor
    assert store.poll("claude", 1, lambda *_: observation(1000, 36), 1000)
    with ThreadPoolExecutor(2) as workers:
        results = list(workers.map(lambda _: UsageMonitor(store.path).claim_alerts(1000), range(2)))
    event, = [event for result in results for event in result]
    store.acknowledge("another-event")
    assert store.claim_alerts(1300) == [event]
    store.acknowledge(event["event_id"])
    assert not UsageMonitor(store.path).claim_alerts(1600)


@pytest.mark.parametrize("acknowledged", [False, True])
def test_upgrade_keeps_legacy_crossing_and_pending_id_through_reset_drift(store, acknowledged):
    event, = poll(store, 1000, 36)
    if acknowledged:
        store.acknowledge(event["event_id"])
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    emitted = poll(upgraded, 4600, 36, 188199)
    assert emitted == ([] if acknowledged else [event])
    upgraded.acknowledge(event["event_id"])
    assert not UsageMonitor(store.path).claim_alerts(5000)


def test_upgrade_uses_legacy_crossing_percentage_instead_of_a_recovered_reading(store):
    event, = poll(store, 1000, 14)
    store.acknowledge(event["event_id"])
    assert not poll(store, 1300, 36)
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=2")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    assert not poll(upgraded, 1600, 25)
    lower, = poll(upgraded, 1900, 10)
    assert lower["event_id"] != event["event_id"]


def test_first_claim_after_upgrade_recognizes_an_actually_elapsed_week(store):
    old, = poll(store, 1000, 36)
    store.acknowledge(old["event_id"])
    with store.transaction() as db:
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    new, = poll(upgraded, 188500, 36, 188200 + WEEK)
    assert new["event_id"] != old["event_id"]
    upgraded.acknowledge(new["event_id"])
    assert not UsageMonitor(store.path).claim_alerts(188800)


def test_same_provider_slots_have_independent_crossings(store):
    slot = store.add_profile("claude")
    credential_store.replace_oauth("claude", slot, "fixture-other", None, None, None)
    first, = poll(store, 1000, 36)
    store.acknowledge(first["event_id"])
    second, = poll(store, 1300, 36, slot=slot)
    assert second["event_id"] != first["event_id"]
    assert second["message"].startswith("Claude profile 2:")
    store.acknowledge(second["event_id"])
    assert not UsageMonitor(store.path).claim_alerts(1600)


@pytest.mark.parametrize("acknowledged", [False, True])
def test_legacy_rounded_25_percent_keeps_25_point_4_retry_without_consuming_25(store, acknowledged):
    event, = poll(store, 1000, 25.4)
    assert "25% weekly left" in event["message"]
    if acknowledged:
        store.acknowledge(event["event_id"])
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    assert poll(upgraded, 1300, 25.4) == ([] if acknowledged else [event])
    upgraded.acknowledge(event["event_id"])
    crossing, = poll(upgraded, 1600, 25)
    assert crossing["event_id"] != event["event_id"]


def test_undated_rollover_needs_a_post_boundary_observation(store):
    event, = poll(store, 1000, 36, None)
    store.acknowledge(event["event_id"])
    assert not poll(store, 1000 + WEEK - 1, 36, None)
    assert not UsageMonitor(store.path).claim_alerts(1000 + WEEK)
    fresh, = poll(store, 1000 + WEEK + 300, 36, None)
    assert fresh["event_id"] != event["event_id"]


def test_old_undated_upgrade_preserves_retained_attempt_age(store):
    event, = poll(store, 1000, 36, None)
    store.acknowledge(event["event_id"])
    with store.transaction() as db:
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    fresh, = poll(upgraded, 1000 + 8 * 86400, 36, None)
    assert fresh["event_id"] != event["event_id"]


@pytest.mark.parametrize("acknowledged", [False, True])
def test_upgrade_uses_exact_original_history_after_a_newer_boundary_poll(store, acknowledged):
    event, = poll(store, 3400, 25)
    if acknowledged:
        store.acknowledge(event["event_id"])
    assert store.poll("claude", 1, lambda *_: observation(3700, 25), 3700)
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    assert UsageMonitor(store.path).claim_alerts(3700) == ([] if acknowledged else [event])


@pytest.mark.parametrize("acknowledged", [False, True])
def test_legacy_recovery_retry_cannot_replace_original_boundary_evidence(store, acknowledged):
    event, = poll(store, 3400, 25)
    assert poll(store, 7600, 25.4) == [event]
    if acknowledged:
        store.acknowledge(event["event_id"])
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    assert poll(upgraded, 7900, 25) == ([] if acknowledged else [event])


def test_frozen_countdown_excludes_a_previously_replaced_unnotified_boundary(store):
    assert store.poll("claude", 1, lambda *_: observation(1000, 25), 1000)
    assert store.poll("claude", 1, lambda *_: observation(2000, 25.4), 2000)
    old, = store.claim_alerts(3400)
    assert "51 hours" in old["message"]
    store.acknowledge(old["event_id"])
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    crossing, = poll(UsageMonitor(store.path), 3700, 25)
    assert crossing["event_id"] != old["event_id"]


@pytest.mark.parametrize("acknowledged", [False, True])
def test_one_time_ambiguous_origin_prefers_existing_notice_over_a_duplicate(store, acknowledged):
    assert store.poll("claude", 1, lambda *_: observation(1000, 25), 1000)
    assert store.poll("claude", 1, lambda *_: observation(3400, 25.4), 3400)
    old, = store.claim_alerts(3400)
    if acknowledged:
        store.acknowledge(old["event_id"])
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    assert upgraded.claim_alerts(3700) == ([] if acknowledged else [old])
    assert poll(upgraded, 4000, 25) == ([] if acknowledged else [old])
    upgraded.acknowledge(old["event_id"])
    lower, = poll(upgraded, 4300, 10)
    assert lower["event_id"] != old["event_id"]


@pytest.mark.parametrize("acknowledged", [False, True])
def test_exact_above_boundary_history_still_allows_a_demonstrably_new_lower_step(store, acknowledged):
    event, = poll(store, 3400, 25.4)
    if acknowledged:
        store.acknowledge(event["event_id"])
    assert store.poll("claude", 1, lambda *_: observation(3700, 25.4), 3700)
    with store.transaction() as db:
        db.execute("UPDATE marks SET level=1")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    assert upgraded.claim_alerts(3700) == ([] if acknowledged else [event])
    new, = poll(upgraded, 4000, 25)
    assert new["event_id"] != event["event_id"]



def test_upgrade_retires_an_old_custom_warning_above_every_fixed_step(store):
    assert store.poll("claude", 1, lambda *_: observation(1000, 51), 1000)
    with store.transaction() as db:
        db.execute("INSERT INTO marks VALUES ('claude',1,188200,1,'old-custom','Claude: 51% weekly left, 52 hours to reset',1300)")
        db.execute("DELETE FROM notice_windows")
        db.execute("PRAGMA user_version=2")
    upgraded = UsageMonitor(store.path)
    assert not upgraded.claim_alerts(1300)
    crossing, = poll(upgraded, 1600, 50)
    assert crossing["event_id"] != "old-custom"
