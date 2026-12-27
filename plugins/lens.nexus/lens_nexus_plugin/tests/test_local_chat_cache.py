"""Tests for derived local chat cache and Gateway restart offline detection."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import sqlite3
import stat
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import bridge_models
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.chat_cache import (
    DEFAULT_CHAT_CACHE_LIMIT,
    LocalChatCacheStore,
    reconcile_messages,
)


def _msg(mid: str, body: str, when: int = 1, sender: str = "agent") -> dict:
    return {
        "key": f"k:{mid}",
        "messageId": mid,
        "from": sender,
        "sender": sender,
        "mine": sender == "director",
        "when": when,
        "body": body,
    }


def test_reconcile_messages_dedupes_preserves_order_applies_edits_and_deletes():
    cached = [
        _msg("m1", "first", 1),
        _msg("m2", "second-old", 2),
        _msg("m3", "deleted-upstream", 3),
    ]
    live = [
        _msg("m1", "first", 1),
        _msg("m2", "second-edited", 2),
        _msg("m2", "second-edited-dup", 2),
        _msg("m4", "fourth", 4),
    ]
    replaced = reconcile_messages(cached, live, mode="replace", limit=50)
    assert [m["messageId"] for m in replaced] == ["m1", "m2", "m4"]
    assert replaced[1]["body"] == "second-edited-dup"

    appended = reconcile_messages(
        [_msg("m1", "first", 1), _msg("m2", "second", 2)],
        [_msg("m2", "second-updated", 2), _msg("m3", "third", 3)],
        mode="append",
        limit=50,
    )
    assert [m["messageId"] for m in appended] == ["m1", "m2", "m3"]
    assert appended[1]["body"] == "second-updated"


def test_store_keeps_last_k_bounds_total_size_and_isolates_viewers(tmp_path: Path):
    store = LocalChatCacheStore(
        tmp_path,
        max_messages=DEFAULT_CHAT_CACHE_LIMIT,
        max_conversations_per_viewer=4,
        max_conversation_bytes=64 * 1024,
        max_total_bytes=128 * 1024,
    )
    messages = [_msg(f"m{i}", f"body-{i}", when=i) for i in range(75)]
    res = store.write(
        gateway_url="http://127.0.0.1:4100/",
        operator_name="director",
        operator_project="proj-a",
        kind="session",
        conversation_key="session:a_1:s_1",
        target="validator",
        agent_id="a_1",
        session_id="s_1",
        messages=messages,
    )
    assert res["ok"] is True
    assert res["storedCount"] == 50

    # File permissions must be 0600 inside Lens's own directory.
    assert stat.S_IMODE(os.lstat(store.path).st_mode) == 0o600

    loaded = store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="proj-a",
        kind="session",
        conversation_key="session:a_1:s_1",
    )
    assert loaded is not None
    assert loaded["cached"] is True
    assert len(loaded["messages"]) == 50
    assert loaded["messages"][0]["messageId"] == "m25"
    assert loaded["messages"][-1]["messageId"] == "m74"

    # Different project or different operator cannot read proj-a's cached rows.
    assert store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="proj-b",
        kind="session",
        conversation_key="session:a_1:s_1",
    ) is None
    assert store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="other",
        operator_project="proj-a",
        kind="session",
        conversation_key="session:a_1:s_1",
    ) is None

    # Cold unambiguous read works when only 1 viewer exists for the gateway...
    unambiguous = store.read_unambiguous_gateway(
        gateway_url="http://127.0.0.1:4100",
        kind="session",
        conversation_key="session:a_1:s_1",
    )
    assert unambiguous is not None
    assert unambiguous["viewer"]["localOperatorProject"] == "proj-a"

    # ...and fails closed once a second viewer exists for the same gateway.
    store.write(
        gateway_url="http://127.0.0.1:4100",
        operator_name="other",
        operator_project="proj-b",
        kind="dm",
        conversation_key="dm:clerk",
        target="clerk",
        messages=[_msg("x1", "hi")],
    )
    assert store.read_unambiguous_gateway(
        gateway_url="http://127.0.0.1:4100",
        kind="session",
        conversation_key="session:a_1:s_1",
    ) is None

    # LRU eviction bounds conversations per viewer to max_conversations_per_viewer=4.
    for idx in range(6):
        store.write(
            gateway_url="http://127.0.0.1:4100",
            operator_name="director",
            operator_project="proj-a",
            kind="thread",
            conversation_key=f"thread:chan-{idx}",
            target=f"chan-{idx}",
            messages=[_msg(f"c{idx}", f"hello-{idx}", when=idx)],
        )
    with sqlite3.connect(store.path) as conn:
        count = conn.execute(
            "SELECT COUNT(*) FROM local_chat_cache WHERE operator_name='director' AND operator_project='proj-a'"
        ).fetchone()[0]
    assert count == 4


def test_store_self_heals_corrupt_db_refuses_symlink_and_clears(tmp_path: Path):
    store = LocalChatCacheStore(tmp_path)
    store.path.write_bytes(b"not a valid sqlite database!!")
    assert store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
        kind="dm",
        conversation_key="dm:approver",
    ) is None
    # Recreated cleanly on next write.
    store.write(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
        kind="dm",
        conversation_key="dm:approver",
        target="approver",
        messages=[_msg("d1", "after heal")],
    )
    loaded = store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
        kind="dm",
        conversation_key="dm:approver",
    )
    assert loaded is not None and loaded["messages"][0]["body"] == "after heal"

    # Safe to clear.
    cleared = store.clear(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
    )
    assert cleared["ok"] is True
    assert cleared["cleared"] >= 1
    assert store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
        kind="dm",
        conversation_key="dm:approver",
    ) is None

    # Refuses symlinked cache path.
    target = tmp_path / "outside.db"
    target.write_text("nope")
    store.path.unlink()
    store.path.symlink_to(target)
    with pytest.raises(OSError, match="symlink"):
        store.write(
            gateway_url="http://127.0.0.1:4100",
            operator_name="director",
            operator_project="default",
            kind="dm",
            conversation_key="dm:approver",
            target="approver",
            messages=[_msg("d2", "blocked")],
        )


def test_backend_chat_cache_read_works_while_gateway_is_offline(tmp_path: Path):
    class _Host:
        storage_dir = tmp_path
        storage = type("S", (), {"get": lambda self, k, d=None: d, "set": lambda self, k, v: None})()

    backend = NexusBackend(_Host())
    gateway = "http://127.0.0.1:4100"
    # Simulate a previously proved viewer whose Gateway is now completely down.
    backend._channel_history_identity = lambda gw: ("director", "default") if gw == gateway else None
    written = asyncio.run(
        backend.chat_cache_write(
            bridge_models.NexusChatCacheWriteArgs(
                expectedGatewayUrl=gateway,
                kind="dm",
                conversationKey="dm:translator",
                target="translator",
                messages=[_msg("m1", "stay visible")],
            ),
            None,
        )
    )
    assert written["ok"] is True
    # Capture _last_proved_viewer as real _channel_history_identity does, then drop live auth.
    backend._last_proved_viewer = (gateway, "director", "default")
    backend._channel_history_identity = lambda gw: None
    # Make _resolve_gateway explode if called — chat_cache_read must NEVER contact Gateway.
    async def _explode():
        raise AssertionError("chat_cache_read must not contact the Gateway")
    backend._resolve_gateway = _explode

    loaded = asyncio.run(
        backend.chat_cache_read(
            bridge_models.NexusChatCacheReadArgs(
                expectedGatewayUrl=gateway,
                kind="dm",
                conversationKey="dm:translator",
            ),
            None,
        )
    )
    assert loaded is not None
    assert loaded["cached"] is True
    assert loaded["messages"][0]["body"] == "stay visible"


def test_single_discovery_gateway_restart_reports_offline_gateway_url(monkeypatch, tmp_path: Path):
    """During `nexus gateway restart`, PID dies and gateway.json may briefly vanish or rotate PID."""
    discovery: dict = {"url": "http://127.0.0.1:4100", "pid": 1001, "instanceId": "boot-1"}
    pid_alive = {"1001": True, "1002": False}
    healthy = {"http://127.0.0.1:4100": True}

    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_gateway_discovery", lambda: dict(discovery))
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "missing-nexus.json")

    real_resolver = backend_module.resolve_gateway_url

    async def patched_resolver(**kwargs):
        return await real_resolver(
            **kwargs,
            probe=lambda url: asyncio.sleep(0, result=healthy.get(url, False)),
            pid_alive=lambda pid: pid_alive.get(str(pid), False),
        )

    monkeypatch.setattr(backend_module, "resolve_gateway_url", patched_resolver)

    class _Storage:
        def get(self, key, default=None):
            return default

        def set(self, key, value):
            pass

    backend = NexusBackend(type("Host", (), {"storage": _Storage(), "storage_dir": tmp_path})())
    assert asyncio.run(backend._resolve_gateway()) == ("http://127.0.0.1:4100", "discovery")

    # Phase 1 of restart: old Gateway process exits (stale PID).
    pid_alive["1001"] = False
    healthy["http://127.0.0.1:4100"] = False
    status_stale = asyncio.run(backend.status(None, None))
    assert status_stale.connected is False
    assert status_stale.offline_gateway_url == "http://127.0.0.1:4100"

    # Phase 2 of restart: gateway.json briefly absent while replacement writes it.
    discovery.clear()
    status_absent = asyncio.run(backend.status(None, None))
    assert status_absent.connected is False
    assert status_absent.offline_gateway_url == "http://127.0.0.1:4100"

    # Phase 3 of restart: replacement writes new PID & instanceId before /health passes.
    discovery.update({"url": "http://127.0.0.1:4100", "pid": 1002, "instanceId": "boot-2"})
    pid_alive["1002"] = True
    status_booting = asyncio.run(backend.status(None, None))
    assert status_booting.connected is False
    assert status_booting.offline_gateway_url == "http://127.0.0.1:4100"


def test_store_projects_paint_only_tool_summaries_without_full_args_or_results(tmp_path: Path):
    """SQLite chat cache stores only paint-only tool summaries, never full args/results."""
    import json

    store = LocalChatCacheStore(tmp_path, max_messages=50, max_conversation_bytes=64 * 1024)
    huge_payload = "RAW_TOOL_OUTPUT_" + ("x" * 60_000)
    tool_rows = [
        {
            "key": f"k:t{i}",
            "messageId": f"t{i}",
            "from": "Steward",
            "when": i,
            "body": "",
            "tool": {
                "id": f"call_{i}",
                "name": "Bash",
                "status": "done",
                "args": json.dumps({"command": f"cargo test --test slice{i}", "blob": huge_payload}),
                "result": huge_payload,
                **({"accepted": True} if i == 7 else {}),
            },
        }
        for i in range(50)
    ]
    res = store.write(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
        kind="session",
        conversation_key="session:a_steward:s_steward",
        target="Steward",
        messages=tool_rows,
    )
    assert res["ok"] is True
    assert res["storedCount"] == 50
    # Paint-only projection keeps all 50 tool rows in a few kilobytes instead of >3 MB.
    assert res["byteSize"] < 20 * 1024

    loaded = store.read(
        gateway_url="http://127.0.0.1:4100",
        operator_name="director",
        operator_project="default",
        kind="session",
        conversation_key="session:a_steward:s_steward",
    )
    assert loaded is not None
    assert len(loaded["messages"]) == 50
    for idx, msg in enumerate(loaded["messages"]):
        tool = msg["tool"]
        assert tool["result"] == ""
        assert tool["detailsOmitted"] is True
        assert ("accepted" in tool) is (idx == 7)
        assert tool["summary"] == f"cargo test --test slice{idx}"
        assert "RAW_TOOL_OUTPUT_" not in tool["args"]
