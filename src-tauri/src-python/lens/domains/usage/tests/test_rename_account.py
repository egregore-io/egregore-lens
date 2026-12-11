"""T-1279: Rename harness accounts — label only, never credentials/keyring/identity/routing."""
import asyncio
import hashlib
import sqlite3
from pathlib import Path

import pytest

from lens.domains.usage import credential_store as vault, service
from lens.domains.usage.monitor import UsageMonitor
from lens.runtime.command import dispatch
from lens.schemas.usage import QuotaReading, QuotaWindow


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    db_path = tmp_path / "usage" / "subscriptions.sqlite3"
    store = UsageMonitor(db_path)
    service.UsageService()
    monkeypatch.setattr(service, "_monitor", lambda: store)
    return store, db_path, tmp_path


def rename(provider, slot, label):
    return asyncio.run(
        dispatch(
            "usage.rename_account",
            dict(provider=provider, slot=slot, label=label),
            None,
        )
    )


def _vault_hash(_tmp_path: Path) -> str:
    return hashlib.sha256(vault._path().read_bytes()).hexdigest()


def test_rename_updates_only_label_and_never_touches_credentials_or_keyring(env, monkeypatch):
    store, _db_path, tmp_path = env
    owner = vault.save_api_key("glm", 1, "secret-key-personal")
    before_snap = store.snapshot()
    before_row = next(a for a in before_snap.accounts if a.provider == "glm" and a.slot == 1)
    assert before_row.account_version == owner
    vault_before = _vault_hash(tmp_path)

    # Hard proof: rename_profile itself never opens the credential vault at all,
    # and dispatch(usage.rename_account) never writes/replaces credentials.
    def forbidden(*_args, **_kwargs):
        raise AssertionError("rename must never mutate credentials or keyring")

    with monkeypatch.context() as mp:
        mp.setattr(vault, "transaction", forbidden)
        store.rename_profile("glm", 1, "Personal")

    monkeypatch.setattr(vault, "save_api_key", forbidden)
    monkeypatch.setattr(vault, "replace_oauth", forbidden)

    dash = rename("glm", 1, "Personal")
    after_row = next(a for a in dash.accounts if a.provider == "glm" and a.slot == 1)

    assert after_row.label == "Personal"
    assert after_row.account_version == owner
    assert after_row.connected is True
    assert after_row.enabled == before_row.enabled
    assert vault.generation("glm", 1) == owner
    assert _vault_hash(tmp_path) == vault_before


def test_rename_persists_across_restart_and_preserves_usage_tracking(env):
    store, db_path, _tmp_path = env
    owner = vault.replace_oauth("codex", 1, "tok-codex-1", None, None, "proj-1")
    store.snapshot()  # sync owner before recording quota observations
    reading = QuotaReading(
        auth_state="ok",
        observed_at=1_765_200_000,
        plan="Plus",
        windows=[QuotaWindow(key="week", label="1 week", percent_left=72.0, weekly=True)],
    )
    with store.transaction() as db:
        row = db.execute("SELECT * FROM profiles WHERE provider='codex' AND slot=1").fetchone()
        store._record(db, row, reading, 1_765_200_000)

    rename("codex", 1, "Corporate")

    # Simulate restart by opening a fresh UsageMonitor on the same SQLite DB.
    restarted = UsageMonitor(db_path)
    acct = next(a for a in restarted.snapshot().accounts if a.provider == "codex" and a.slot == 1)
    assert acct.label == "Corporate"
    assert acct.account_version == owner
    assert acct.auth_state == "ok"
    assert acct.plan == "Plus"
    assert acct.windows[0].percent_left == 72.0
    assert len(acct.history) == 1

    # Subsequent quota observation must preserve the custom label.
    reading2 = QuotaReading(
        auth_state="ok",
        observed_at=1_765_203_600,
        plan="Plus",
        windows=[QuotaWindow(key="week", label="1 week", percent_left=65.0, weekly=True)],
    )
    with restarted.transaction() as db:
        row = db.execute("SELECT * FROM profiles WHERE provider='codex' AND slot=1").fetchone()
        restarted._record(db, row, reading2, 1_765_203_600)

    after_track = next(a for a in restarted.snapshot().accounts if a.provider == "codex" and a.slot == 1)
    assert after_track.label == "Corporate"
    assert after_track.windows[0].percent_left == 65.0


def test_two_accounts_can_share_same_label_and_switch_resolves_by_slot_never_label(env):
    store, _db_path, _tmp_path = env
    slot2 = store.add_profile("agy")
    owner1 = vault.replace_oauth("agy", 1, "tok-agy-slot1", None, None, "proj-a")
    owner2 = vault.replace_oauth("agy", slot2, "tok-agy-slot2", None, None, "proj-b")

    rename("agy", 1, "Work")
    dash = rename("agy", slot2, "Work")
    agy_accounts = [a for a in dash.accounts if a.provider == "agy"]
    assert [(a.slot, a.label, a.account_version) for a in agy_accounts] == [
        (1, "Work", owner1),
        (slot2, "Work", owner2),
    ]
    # Switching an agent to slot 2 vs slot 1 resolves distinct logins by slot, never by label.
    assert vault.generation("agy", 1) == owner1
    assert vault.generation("agy", slot2) == owner2
    assert owner1 != owner2


def test_rename_while_active_then_remove_clears_label_cleanly(env):
    store, _db_path, _tmp_path = env
    slot2 = store.add_profile("glm")
    owner1 = vault.save_api_key("glm", 1, "key-slot1")
    owner2 = vault.save_api_key("glm", slot2, "key-slot2")

    rename("glm", 1, "Primary")
    rename("glm", slot2, "Secondary")

    # Active-account check succeeds while renamed.
    with store.active_account("glm", slot2):
        assert vault.generation("glm", slot2) == owner2

    # Remove slot 1: label resets to None so future login never inherits stale label.
    dash1 = asyncio.run(
        dispatch("usage.remove_account", dict(provider="glm", slot=1, account_version=owner1), None)
    )
    row1 = next(a for a in dash1.accounts if a.provider == "glm" and a.slot == 1)
    assert row1.connected is False
    assert row1.label is None

    # Slot 2 stays intact with its label and credentials.
    row2 = next(a for a in dash1.accounts if a.provider == "glm" and a.slot == slot2)
    assert row2.label == "Secondary"
    assert row2.account_version == owner2

    # Remove slot 2: retired completely.
    dash2 = asyncio.run(
        dispatch("usage.remove_account", dict(provider="glm", slot=slot2, account_version=owner2), None)
    )
    assert all(not (a.provider == "glm" and a.slot == slot2) for a in dash2.accounts)


def test_rename_clear_and_validation(env):
    store, _db_path, _tmp_path = env
    rename("claude", 1, "  My Personal  ")
    acct = next(a for a in store.snapshot().accounts if a.provider == "claude" and a.slot == 1)
    assert acct.label == "My Personal"

    # Empty / whitespace clears back to None.
    dash = rename("claude", 1, "   ")
    acct = next(a for a in dash.accounts if a.provider == "claude" and a.slot == 1)
    assert acct.label is None

    # Reject control characters, overly long labels, and unknown slots.
    with pytest.raises(ValueError):
        rename("claude", 1, "bad\nlabel")
    with pytest.raises(ValueError):
        rename("claude", 1, "x" * 65)
    with pytest.raises(ValueError, match="Unknown usage profile"):
        rename("claude", 99, "Ghost")


def test_pre_database_upgrades_cleanly_preserving_existing_accounts(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    db_path = tmp_path / "usage" / "subscriptions.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    owner = vault.save_api_key("glm", 1, "legacy-key-1")

    # Create a pre-T-1279 profiles table WITHOUT the `label` column.
    conn = sqlite3.connect(db_path)
    conn.execute("""CREATE TABLE profiles (
        provider TEXT, slot INTEGER, enabled INTEGER DEFAULT 1, retired INTEGER DEFAULT 0,
        next_at INTEGER DEFAULT 0, revision INTEGER DEFAULT 0, stale INTEGER DEFAULT 0,
        reading TEXT DEFAULT '{}', history TEXT DEFAULT '[]', owner TEXT,
        last_attempt INTEGER DEFAULT 0, native_allowed INTEGER DEFAULT 1,
        PRIMARY KEY(provider,slot))""")
    conn.execute("CREATE TABLE settings (id INTEGER PRIMARY KEY, warn INTEGER, alert INTEGER)")
    conn.execute("INSERT INTO settings VALUES (1, 40, 15)")
    conn.execute("INSERT INTO profiles(provider, slot, owner) VALUES ('glm', 1, ?)", (owner,))
    conn.commit()
    conn.close()

    upgraded = UsageMonitor(db_path)
    before = next(a for a in upgraded.snapshot().accounts if a.provider == "glm" and a.slot == 1)
    assert before.label is None
    assert before.account_version == owner

    upgraded.rename_profile("glm", 1, "Legacy Upgraded")
    after = next(a for a in upgraded.snapshot().accounts if a.provider == "glm" and a.slot == 1)
    assert after.label == "Legacy Upgraded"
    assert after.account_version == owner


def test_review_renaming_during_quota_poll_keeps_the_observation(env):
    store, _db_path, _tmp = env
    vault.save_api_key("glm", 1, "synthetic-quota-fixture-key")
    store.snapshot()  # Establish the account owner before the poll.
    now = 1_765_200_000

    def quota_reader(provider, slot):
        # The reader runs outside the SQLite transaction. Model a rename
        # while this account's already-admitted outbound read is in flight.
        rename(provider, slot, "Work")
        return QuotaReading(
            auth_state="ok",
            observed_at=now,
            windows=[QuotaWindow(key="week", label="Weekly", percent_left=72, weekly=True)],
        )

    poll_ok = store.poll("glm", 1, quota_reader, now)
    row = next(a for a in store.snapshot().accounts if a.provider == "glm" and a.slot == 1)
    assert row.label == "Work"
    assert row.observed_at == now, "label-only edit discarded a successful quota read"
    assert poll_ok
