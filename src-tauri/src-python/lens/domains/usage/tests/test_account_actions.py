"""Dashboard actions bind observations and confirmations to one Lens login."""
import time
from uuid import uuid4

import pytest

from lens.domains.usage import credential_store, monitor
from lens.domains.usage.monitor import UsageMonitor
from lens.domains.usage.readers import UsageUnavailable


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    return UsageMonitor(tmp_path / "usage" / "subscriptions.sqlite3")


def codex_row(store):
    return next(row for row in store.snapshot().accounts if row.provider == "codex")


def login(store):
    stamp = credential_store.replace_oauth("codex", 1, "fixture-bearer", "fixture-refresh", int(time.time()) + 3600, None)
    assert codex_row(store).account_version == stamp
    return stamp


def bank(store):
    store.poll("codex", 1, lambda *_: {"auth_state": "ok", "observed_at": 2000,
               "reset_credits": {"available_count": 2, "applicable_count": 1}}, now=2000)


def test_replacing_login_invalidates_quota_and_reset_confirmation(store, monkeypatch):
    stamp = login(store)
    bank(store)
    replacement = login(store)
    row = codex_row(store)
    assert row.connected and replacement != stamp and row.reset_credits is None
    monkeypatch.setattr(monitor, "consume_credit", lambda *_: pytest.fail("stale confirmation spent"))
    assert store.redeem(1, stamp, str(uuid4())) == "refused"


def test_uncertain_reset_reuses_durable_vendor_id_and_success_requires_new_read(store, monkeypatch):
    stamp = login(store)
    bank(store)
    attempts = []
    def consume(credential, request_id):
        assert credential.generation == stamp
        attempts.append(request_id)
        if len(attempts) == 1:
            raise UsageUnavailable()
        return "already_redeemed"
    monkeypatch.setattr(monitor, "consume_credit", consume)
    original = str(uuid4())
    assert store.redeem(1, stamp, original) == "uncertain"
    reopened = UsageMonitor(store.path)
    assert reopened.redeem(1, stamp, str(uuid4())) == "already_redeemed"
    assert attempts == [original, original]
    assert reopened.redeem(1, stamp, original) == "already_redeemed"
    assert reopened.redeem(1, stamp, str(uuid4())) == "refused"
    assert len(attempts) == 2


def test_key_accounts_have_independent_slots_and_retirement(store):
    slot = store.add_profile("glm")
    assert slot == 2
    credential_store.save_api_key("glm", slot, "fixture-private")
    row = next(r for r in store.snapshot().accounts if r.slot == slot)
    assert row.connected and row.account_version and "fixture-private" not in row.model_dump_json()
    store.remove_profile("glm", slot)
    assert credential_store.load_credential("glm", slot) is None
    assert store.add_profile("glm") > slot


def test_disconnected_appearance_does_not_delay_first_signed_in_quota(store):
    assert store.poll("claude", 1, now=1000)
    credential_store.replace_oauth("claude", 1, "fixture-access", None, None, None)
    assert store.poll("claude", 1, lambda *_: {"auth_state": "ok", "observed_at": 1001}, now=1001)
    assert not store.poll("claude", 1, lambda *_: pytest.fail("duplicate poll"), now=1002)


def test_removing_primary_login_leaves_a_reusable_slot_without_native_fallback(store, monkeypatch):
    login(store)
    store.remove_profile("codex", 1)
    row = codex_row(store)
    assert row.account_version is None and not row.connected and row.reset_credits is None
    monkeypatch.setattr(monitor, "read_codex", lambda: pytest.fail("removed login fell back to another account"))
    assert store.poll("codex", 1, now=2000)
    assert codex_row(store).auth_state == "not_seen"


def test_wire_refuses_unconfirmed_wrong_owner_expired_and_duplicate_credit(store, monkeypatch):
    import asyncio
    import time
    from lens.domains.usage import service
    from lens.runtime.command import dispatch

    service.UsageService()
    monkeypatch.setattr(service, "_monitor", lambda: store)
    stamp = login(store)
    request_id = str(uuid4())
    body = dict(request_id=request_id, account_version=stamp, slot=1, confirmed=True)
    def wire(**change):
        return asyncio.run(dispatch("usage.redeem_reset", {**body, **change}, None)).outcome
    calls = []
    monkeypatch.setattr(monitor, "consume_credit", lambda credential, key: calls.append(key) or "reset")
    now = int(time.time())
    store.poll("codex", 1, lambda *_: {"auth_state": "ok", "observed_at": now, "reset_credits":
               {"available_count": 1, "expires_at": [now - 10]}}, now=now)
    assert wire() == "refused"
    store.poll("codex", 1, lambda *_: {"auth_state": "ok", "observed_at": now + 301, "reset_credits":
               {"available_count": 1}}, now=now + 301)
    assert wire(confirmed=False) == wire(account_version="wrong") == "refused"
    assert calls == []
    assert wire() == wire() == "reset"
    assert calls == [request_id]


def test_existing_local_observation_survives_upgrade_until_first_managed_login(store, monkeypatch):
    from lens.domains.usage import readers
    readers.capture_statusline("claude", {"rate_limits": {"seven_day": {"used_percentage": 12}}},
                               observed_at=2100, slot=1)
    assert store.poll("claude", 1, now=2100)
    row = next(a for a in store.snapshot().accounts if a.provider == "claude")
    assert not row.connected and row.windows[0].percent_left == 88
    credential_store.replace_oauth("claude", 1, "fixture-claude", None, None, None)
    row = next(a for a in store.snapshot().accounts if a.provider == "claude")
    assert row.connected and not row.history and not row.windows


def test_explicit_refresh_rejection_marks_login_expired_without_retiring_it(store, monkeypatch):
    from lens.domains.usage import oauth
    stamp = login(store)
    bank(store)
    def revoked(*args):
        raise oauth.AuthorizationRejected("Vendor authorization was refused.")
    monkeypatch.setattr(monitor, "fresh_credential", revoked)
    assert store.poll("codex", 1, now=2400)
    row = codex_row(store)
    assert row.connected and row.account_version == stamp and row.auth_state == "expired"
    assert row.observed_at == 2000 and row.reset_credits is None
