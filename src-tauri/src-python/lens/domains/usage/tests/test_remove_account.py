"""Remove stays bound to the account shown in the confirmation."""
import asyncio

import pytest

from lens.domains.usage import credential_store as vault, service
from lens.domains.usage.monitor import UsageMonitor
from lens.runtime.command import dispatch


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    store = UsageMonitor(tmp_path / "usage" / "subscriptions.sqlite3")
    service.UsageService()
    monkeypatch.setattr(service, "_monitor", lambda: store)
    return store


def remove(provider, slot, **fields):
    return asyncio.run(dispatch("usage.remove_account", dict(provider=provider, slot=slot, **fields), None))


@pytest.mark.parametrize("slot", [1, 2])
def test_confirmed_remove_rejects_replacement_and_accepts_current_owner(store, slot):
    if slot == 2:
        assert store.add_profile("glm") == slot
    first = vault.save_api_key("glm", slot, "fixture-first")
    replacement = vault.save_api_key("glm", slot, "fixture-next")
    with pytest.raises(ValueError, match="Account changed"):
        remove("glm", slot, account_version=first)
    assert vault.generation("glm", slot) == replacement
    assert any(row.provider == "glm" and row.slot == slot and row.connected for row in store.snapshot().accounts)
    remaining = remove("glm", slot, account_version=replacement).accounts
    assert vault.generation("glm", slot) is None
    assert [r.connected for r in remaining if r.provider == "glm" and r.slot == slot] == ([False] if slot == 1 else [])


def test_empty_confirm_and_unversioned_commands_cannot_remove_later_login(store):
    slot = store.add_profile("agy")
    replacement = vault.replace_oauth("agy", slot, "fixture-new", None, None, "fixture-project")
    with pytest.raises(ValueError, match="Account changed"):
        remove("agy", slot, account_version=None)
    for command in ("remove_account", "remove_capture_profile"):
        asyncio.run(dispatch("usage." + command, dict(provider="agy", slot=slot), None))
        assert vault.generation("agy", slot) == replacement
    empty = store.add_profile("agy")
    assert all(a.slot != empty for a in remove("agy", empty, account_version=None).accounts)


def test_failed_retirement_rolls_back_credential_deletion(store):
    import sqlite3

    slot = store.add_profile("glm")
    owner = vault.save_api_key("glm", slot, "fixture-current")
    with store.transaction() as db:
        db.execute("""CREATE TRIGGER reject_retirement BEFORE UPDATE OF retired ON profiles
                      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="fixture failure"):
        remove("glm", slot, account_version=owner)
    assert vault.generation("glm", slot) == owner
    assert any(row.slot == slot and row.account_version == owner for row in store.snapshot().accounts)
