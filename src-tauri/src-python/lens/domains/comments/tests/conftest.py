"""Shared fixtures for the comment tests."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

MANIFEST = Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board" / "lens-plugin.json"
BOARD_LANE = "lens.action-board/items"


def start_board_lane(db_path: Path) -> Any:
    """T-1170 B3: a fresh sync bus with ``lens.action-board/items``
    registered from its manifest and bound to ``db_path`` (the test's
    ui-cache store). Ticket and decision discussion changes are queued on it
    as ``thread.changed``. Undo with ``stop_board_lane``."""
    from lens.bus import default_bus, reset_default_bus
    from lens.bus.declarations import parse_manifest_lanes

    reset_default_bus()
    bus = default_bus()
    bus.set_delivery("sync")
    manifest = json.loads(MANIFEST.read_text())
    lanes, uses = parse_manifest_lanes("lens.action-board", manifest.get("lanes"), manifest.get("laneUses"))
    bus.registry.register("lens.action-board", lanes, uses)
    bus.bind_store(BOARD_LANE, Path(db_path))
    return bus


def stop_board_lane() -> None:
    from lens.bus import reset_default_bus

    reset_default_bus()


@pytest.fixture
def board_lane_bus():
    """``start_board_lane`` on the store the test already wired
    (``scaffold_cache.UI_CACHE_DB_PATH``: request the store fixture first)."""
    import lens.stores.scaffold_cache as sc_mod

    yield start_board_lane(sc_mod.UI_CACHE_DB_PATH)
    stop_board_lane()


@pytest.fixture
def board_lane_events(board_lane_bus) -> list[Any]:
    """Every event delivered on the board lane to a lens.core subscriber."""
    events: list[Any] = []
    board_lane_bus.subscribe("lens.core", BOARD_LANE, events.append)
    return events


def thread_changes(events: list[Any]) -> list[tuple[str, dict[str, Any]]]:
    """The ``thread.changed`` events on the board lane, as ``(key, payload)``."""
    return [(event.key, event.payload) for event in events if event.type == "thread.changed"]


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "without_board_lane: the shared `store` fixture without the T-1170 board lane (binding it opens the store)")
