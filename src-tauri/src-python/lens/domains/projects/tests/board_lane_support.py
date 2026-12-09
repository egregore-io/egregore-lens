"""T-1170 B3 test support: watch ``lens.action-board/items`` on a tmp store.

``attach(db_path)`` resets the default bus, registers the lane from the
lens.action-board manifest, binds it to the tmp ``ui-cache.sqlite3`` (what the
plugin's ``register()`` does), and subscribes a ``lens.core`` collector of
``board.changed`` events with sync delivery. Call ``detach()`` at teardown. Same wiring as the ``board``
fixture in test_board_lane.py.
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

MANIFEST = Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board" / "lens-plugin.json"
LANE = "lens.action-board/items"


def attach(db_path: Path) -> tuple[Any, list[Any]]:
    from lens.bus import default_bus, reset_default_bus
    from lens.bus.declarations import parse_manifest_lanes

    reset_default_bus()
    bus = default_bus()
    bus.set_delivery("sync")
    manifest = json.loads(MANIFEST.read_text())
    lanes, uses = parse_manifest_lanes("lens.action-board", manifest.get("lanes"), manifest.get("laneUses"))
    bus.registry.register("lens.action-board", lanes, uses)
    bus.bind_store(LANE, db_path)
    events: list[Any] = []
    subscribe(events.append)
    return bus, events


def detach() -> None:
    from lens.bus import reset_default_bus

    reset_default_bus()


def last_seq(db_path: Path, table: str, row_id: str, **where: Any) -> Any:
    clauses = " AND ".join(["id = ?", *(f"{column} = ?" for column in where)])
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute(f"SELECT last_seq FROM {table} WHERE {clauses}", (row_id, *where.values())).fetchone()
        return None if row is None else row[0]
    finally:
        conn.close()


def tombstone_keys(bus: Any, after_seq: int) -> list[str]:
    return [t["key"] for t in bus.tombstones_since(LANE, after_seq)["items"]]


def board_events(events: list[Any]) -> list[tuple[str, str, dict[str, Any]]]:
    return [(e.type, e.key, e.payload) for e in events]


def subscribe(handler: Any) -> None:
    """Add a ``lens.core`` handler for the lane's ``board.changed`` events
    (after ``attach``). Comment-thread changes (``thread.changed``) ride the
    same lane but are the comments domain's, as the old separate
    ``comment_threads_changed`` notice was; they are left out here."""
    from lens.bus import default_bus

    default_bus().subscribe("lens.core", LANE, lambda event: handler(event) if event.type == "board.changed" else None)


def head_seq(db_path: Path) -> int:
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute("SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?", (LANE,)).fetchone()
        return 0 if row is None else int(row[0])
    finally:
        conn.close()


class StagedThenFailed(RuntimeError):
    pass


def fail_after_stage(monkeypatch: Any) -> list[int | None]:
    """Make every ``board_lane.stage`` queue its event, then raise: the write
    must roll back with the staged event. Returns the seqs that were staged."""
    from lens.domains.projects import board_lane

    real = board_lane.stage
    staged: list[int | None] = []

    def stage_then_fail(*args: Any, **kwargs: Any) -> Any:
        staged.append(real(*args, **kwargs))
        raise StagedThenFailed("write failed after its change was staged")

    monkeypatch.setattr(board_lane, "stage", stage_then_fail)
    return staged
