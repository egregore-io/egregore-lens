"""Non-destructive UI alert threshold preferences for Lens usage views (T-1310).

Reads legacy ``subscriptions.sqlite3`` strictly in read-only immutable mode ONCE to
copy ``settings.warn`` / ``settings.alert`` into ``usage-ui-prefs.json``, then stops
reading or writing ``subscriptions.sqlite3`` completely — leaving the legacy database
untouched on disk.
"""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from urllib.parse import quote

DEFAULT_WARN = 25
DEFAULT_ALERT = 10


def _read_legacy_thresholds_readonly(legacy_db: Path) -> tuple[int, int] | None:
    if not legacy_db.is_file():
        return None
    from lens.plugin.data import open_external_sqlite

    try:
        conn = open_external_sqlite(
            legacy_db.resolve(),
            caller_plugin="lens.usage",
            reason="usage_legacy_thresholds_read",
            mode="ro",
            timeout=1.0,
        )
        try:
            row = conn.execute(
                "SELECT warn, alert FROM settings WHERE id = 1 LIMIT 1"
            ).fetchone()
            if row is None:
                return None
            warn, alert = int(row[0]), int(row[1])
            if 1 <= alert < warn <= 99:
                return warn, alert
            return None
        finally:
            conn.close()
    except sqlite3.Error:
        return None


def load_ui_thresholds(usage_dir: Path) -> tuple[int, int]:
    """Load UI alert thresholds, migrating once read-only from legacy subscriptions.sqlite3."""
    prefs_path = usage_dir / "usage-ui-prefs.json"
    if prefs_path.is_file():
        try:
            data = json.loads(prefs_path.read_text(encoding="utf-8"))
            warn = int(data.get("warn", DEFAULT_WARN))
            alert = int(data.get("alert", DEFAULT_ALERT))
            if 1 <= alert < warn <= 99:
                return warn, alert
        except (OSError, ValueError, TypeError):
            pass

    legacy_db = usage_dir / "subscriptions.sqlite3"
    migrated = _read_legacy_thresholds_readonly(legacy_db)
    warn, alert = migrated if migrated is not None else (DEFAULT_WARN, DEFAULT_ALERT)
    save_ui_thresholds(usage_dir, warn, alert, migrated_from_legacy=migrated is not None)
    return warn, alert


def save_ui_thresholds(
    usage_dir: Path,
    warn: int,
    alert: int,
    *,
    migrated_from_legacy: bool = False,
) -> tuple[int, int]:
    if not (1 <= alert < warn <= 99):
        raise ValueError("Alert must be below warning (1..99).")
    usage_dir.mkdir(parents=True, exist_ok=True)
    prefs_path = usage_dir / "usage-ui-prefs.json"
    payload = {
        "schemaVersion": 1,
        "warn": int(warn),
        "alert": int(alert),
        "migratedFromLegacy": bool(migrated_from_legacy),
    }
    tmp = usage_dir / f".usage-ui-prefs.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, prefs_path)
    return int(warn), int(alert)
