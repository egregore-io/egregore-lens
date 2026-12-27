"""Phase 4 non-destructive Lens usage retirement tests."""
from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path

import pytest

from lens.domains.usage.prefs import DEFAULT_ALERT, DEFAULT_WARN, load_ui_thresholds, save_ui_thresholds
from lens.domains.usage.service import UsageService
from lens.schemas import UsageArgs


def _create_legacy_db(db_path: Path, warn: int = 33, alert: int = 12) -> str:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), warn INTEGER NOT NULL, alert INTEGER NOT NULL)"
        )
        conn.execute("INSERT INTO settings (id, warn, alert) VALUES (1, ?, ?)", (warn, alert))
        conn.commit()
    finally:
        conn.close()
    return hashlib.sha256(db_path.read_bytes()).hexdigest()


def test_readonly_threshold_migration_leaves_legacy_subscriptions_db_untouched(tmp_path: Path):
    usage_dir = tmp_path / "usage"
    legacy_db = usage_dir / "subscriptions.sqlite3"
    before_sha = _create_legacy_db(legacy_db, warn=35, alert=14)

    warn, alert = load_ui_thresholds(usage_dir)
    assert (warn, alert) == (35, 14)

    # Legacy DB MUST still exist and be byte-for-byte untouched!
    assert legacy_db.is_file()
    assert hashlib.sha256(legacy_db.read_bytes()).hexdigest() == before_sha

    # Subsequent threshold changes write only usage-ui-prefs.json, never touching legacy DB.
    save_ui_thresholds(usage_dir, 40, 15)
    assert load_ui_thresholds(usage_dir) == (40, 15)
    assert hashlib.sha256(legacy_db.read_bytes()).hexdigest() == before_sha


def test_defaults_when_no_legacy_db(tmp_path: Path):
    usage_dir = tmp_path / "empty-usage"
    assert load_ui_thresholds(usage_dir) == (DEFAULT_WARN, DEFAULT_ALERT)
    assert not (usage_dir / "subscriptions.sqlite3").exists()


def test_legacy_oauth_and_account_store_commands_are_retired():
    svc = UsageService()
    retired = (
        "begin_sign_in",
        "complete_sign_in",
        "cancel_sign_in",
        "add_account",
        "remove_account",
        "add_capture_profile",
        "remove_capture_profile",
        "active_agents",
        "connect_key",
    )
    for name in retired:
        assert not hasattr(svc, name), f"retired command {name} should not be exposed on UsageService"


def test_dead_usage_modules_are_removed():
    import importlib

    for module_name in (
        "lens.domains.usage.monitor",
        "lens.domains.usage.credential_store",
    ):
        with pytest.raises(ModuleNotFoundError):
            importlib.import_module(module_name)


@pytest.mark.asyncio
async def test_gemini_cli_never_reads_credentials_directly():
    svc = UsageService()
    res = await svc.get_subscription_usage(UsageArgs(provider_id="gemini-cli"), app_handle=None)  # type: ignore[arg-type]
    assert res.available is False
    assert res.provider == "gemini-cli"
