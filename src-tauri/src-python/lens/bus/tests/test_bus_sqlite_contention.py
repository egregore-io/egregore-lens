"""T-1519 regression tests: Lens event bus SQLite contention & batched maintenance."""

from __future__ import annotations

import sqlite3
from pathlib import Path
from unittest.mock import patch

from lens.bus.bus import LaneBus
from lens.bus.declarations import LaneDecl
from lens.bus import queue as q


def test_store_uses_separate_maint_conn_and_batched_deletes(tmp_path: Path) -> None:
    store = q.Store(tmp_path / "bus.sqlite3")
    try:
        assert store.maint_conn is not store.conn
        assert int(store.conn.execute("PRAGMA busy_timeout").fetchone()[0]) >= 10_000
        assert int(store.maint_conn.execute("PRAGMA busy_timeout").fetchone()[0]) >= 10_000

        with store.write() as conn:
            for i in range(1, 251):
                body = f'{{"seq":{i}}}'
                conn.execute(
                    "INSERT INTO lens_bus_queue (lane, seq, id, envelope_json, bytes, created_ms) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    ("plugin.a/events", i, f"ev_{i:04d}", body, len(body), 1_000 + i),
                )

        deleted = store.delete_through("plugin.a/events", 200, batch_size=50, use_maint=True)
        assert deleted == 200
        remaining = store.rows_after("plugin.a/events", 0, limit=500)
        assert [r[0] for r in remaining] == list(range(201, 251))
    finally:
        store.close()


def test_thread_delivery_throttles_limit_enforcement_on_burst(tmp_path: Path) -> None:
    bus = LaneBus(tmp_path)
    try:
        bus.registry.register(
            "plugin.a",
            [
                LaneDecl(
                    plugin_id="plugin.a",
                    name="messages",
                    kind="event",
                    types={"message.notice": {"type": "object"}},
                    publish=("plugin.a",),
                    key=None,
                    sync="local",
                    max_payload=65_536,
                )
            ],
            [],
        )
        bus.set_delivery("thread")
        limit_calls = 0
        orig_enforce = bus._enforce_limits_unlocked

        def counting_enforce() -> None:
            nonlocal limit_calls
            limit_calls += 1
            orig_enforce()

        with patch.object(bus, "_enforce_limits_unlocked", side_effect=counting_enforce):
            for i in range(40):
                bus.publish("plugin.a", "plugin.a/messages", "message.notice", {"n": i})
                bus.pump("plugin.a/messages")

        # Single-lane wakes in thread mode throttle cross-lane limit enforcement
        # instead of running full scans/prunes on every single event.
        assert limit_calls == 1
    finally:
        bus.close()


def test_safe_maint_delete_tolerates_transient_sqlite_busy(tmp_path: Path) -> None:
    bus = LaneBus(tmp_path)
    try:
        store = q.Store(tmp_path / "busy.sqlite3")
        try:
            with patch.object(store, "delete_through", side_effect=sqlite3.OperationalError("database is locked")):
                # Must log and defer cleanly instead of crashing _deliver_loop.
                bus._safe_maint_delete(store, "plugin.a/messages", 10)
        finally:
            store.close()
    finally:
        bus.close()
