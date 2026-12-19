"""T-1857 freeze-stopper regression tests.

Verifies the minimal T-1857 invariants that stay valid under T-1895:
- All emitted action-board event types (including the 7 previously undeclared
  link/inbox/reattribution/planning/todo types) are declared in
  plugins/lens.action-board/lens-plugin.json.
- Bus refusals take no bus lock, never deadlock even when bus._lock is held by
  another thread, update refusal counts, and emit a structured lens.bus.refused
  log event.
"""

from __future__ import annotations

import glob
import json
import re
import threading
import time
from pathlib import Path

import pytest

from lens.bus import bus as bus_mod
from lens.bus.bus import LaneBus
from lens.bus.declarations import LaneDecl
from lens.bus.registry import BusRefused

REPO_ROOT = Path(__file__).resolve().parents[5]


def test_action_board_manifest_declares_all_emitted_event_types() -> None:
    manifest_path = REPO_ROOT / "plugins" / "lens.action-board" / "lens-plugin.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    items_lane = next(lane for lane in manifest["lanes"] if lane["name"] == "items")
    declared = set(items_lane["types"].keys())

    for required_type in (
        "link.updated",
        "link.pruned",
        "inbox.queued",
        "link.reattributed",
        "audit.reattributed",
        "item.planning_moved",
        "todo.reordered",
    ):
        assert required_type in declared, f"{required_type} must be declared on lens.action-board/items"

    emitted: set[str] = set()
    board_dir = REPO_ROOT / "src-tauri" / "src-python" / "lens" / "domains" / "board"
    for path_str in glob.glob(str(board_dir / "**" / "*.py"), recursive=True):
        if "/tests/" in path_str:
            continue
        text = Path(path_str).read_text(encoding="utf-8")
        for match in re.finditer(r'_stage_board_event\([^)]*event_type\s*=\s*["\']([a-zA-Z0-9_.-]+)["\']', text, re.S):
            emitted.add(match.group(1))
    missing = sorted(emitted - declared)
    assert missing == [], f"undeclared board event types found: {missing}"


def test_refusal_takes_no_lock_and_emits_structured_log(tmp_path: Path, monkeypatch) -> None:
    emitted: list[dict] = []
    monkeypatch.setattr(
        bus_mod,
        "emit_lens_nexus_event",
        lambda **kwargs: emitted.append(kwargs) or kwargs,
    )

    bus = LaneBus(tmp_path, deliver="sync")
    try:
        bus.registry.register(
            "lens.action-board",
            [
                LaneDecl(
                    plugin_id="lens.action-board",
                    name="items",
                    kind="event",
                    types={"link.added": {"type": "object"}},
                    publish=("lens.action-board",),
                    key=None,
                    sync="local",
                    max_payload=65_536,
                )
            ],
            [],
        )

        lock_held = threading.Event()
        release_lock = threading.Event()

        def hold_bus_lock() -> None:
            with bus._lock:
                lock_held.set()
                release_lock.wait(timeout=5.0)

        holder = threading.Thread(target=hold_bus_lock, daemon=True)
        holder.start()
        try:
            assert lock_held.wait(timeout=2.0)
            started = time.monotonic()
            with pytest.raises(BusRefused) as exc_info:
                bus.publish(
                    "lens.action-board",
                    "lens.action-board/items",
                    "undeclared.event",
                    {"id": "1"},
                )
            elapsed_ms = (time.monotonic() - started) * 1000.0
            assert exc_info.value.reason == "undeclared_type"
            assert elapsed_ms < 200.0, f"refusal waited on bus._lock ({elapsed_ms:.1f} ms)"
        finally:
            release_lock.set()
            holder.join(timeout=2.0)

        assert bus.status()["refusals"] == {"undeclared_type": 1}
        refusal_events = [e for e in emitted if e.get("event") == "lens.bus.refused"]
        assert len(refusal_events) == 1
        assert refusal_events[0]["component"] == "lens.bus"
        assert refusal_events[0]["data"]["lane"] == "lens.action-board/items"
        assert refusal_events[0]["data"]["eventType"] == "undeclared.event"
        assert refusal_events[0]["data"]["reason"] == "undeclared_type"
    finally:
        bus.close()
