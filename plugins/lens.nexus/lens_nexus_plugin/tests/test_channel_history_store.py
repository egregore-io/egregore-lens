"""Tests for the Nexus plugin's persisted channel history store (T-200)."""

from __future__ import annotations

import asyncio
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin.channel_history import (
    ChannelHistoryStore,
    channel_viewer,
)


def _msg(mid: str, when: int, body: str, sender: str = "trisha", summary: str | None = None) -> dict:
    return {
        "messageId": mid,
        "from": sender,
        "when": when,
        "summary": summary,
        "body": body,
    }


def test_persists_across_restart_and_sets_private_mode(tmp_path: Path):
    viewer = channel_viewer("http://127.0.0.1:7777", "Earl Tan", "default")
    store1 = ChannelHistoryStore(tmp_path)
    store1.reconcile_window(
        viewer,
        "Nexus",
        [_msg("m_1", 1000, "first"), _msg("m_2", 2000, "second")],
        limit=200,
    )
    assert stat.S_IMODE(store1.path.stat().st_mode) == 0o600

    # Fresh instance simulates a Lens restart.
    store2 = ChannelHistoryStore(tmp_path)
    rows = store2.read(viewer, "Nexus", limit=200)
    assert [r["messageId"] for r in rows] == ["m_1", "m_2"]
    assert [r["body"] for r in rows] == ["first", "second"]


def test_merge_after_adds_newer_and_updates_edits(tmp_path: Path):
    viewer = channel_viewer("http://127.0.0.1:7777", "Earl Tan", "default")
    store = ChannelHistoryStore(tmp_path)
    store.reconcile_window(
        viewer,
        "Nexus",
        [_msg("m_1", 1000, "old"), _msg("m_2", 2000, "v1")],
        limit=200,
    )
    store.merge_after(
        viewer,
        "Nexus",
        [_msg("m_2", 2000, "v2 edited"), _msg("m_3", 3000, "newest")],
    )
    rows = store.read(viewer, "Nexus", limit=200)
    assert [(r["messageId"], r["body"]) for r in rows] == [
        ("m_1", "old"),
        ("m_2", "v2 edited"),
        ("m_3", "newest"),
    ]


def test_reconcile_window_removes_deleted_and_updates_edited_messages(tmp_path: Path):
    viewer = channel_viewer("http://127.0.0.1:7777", "Earl Tan", "default")
    store = ChannelHistoryStore(tmp_path)
    store.reconcile_window(
        viewer,
        "Nexus",
        [
            _msg("m_1", 1000, "keep"),
            _msg("m_2", 2000, "will-be-deleted"),
            _msg("m_3", 3000, "before-edit"),
        ],
        limit=200,
    )
    # Upstream deleted m_2, edited m_3, and added m_4.
    store.reconcile_window(
        viewer,
        "Nexus",
        [
            _msg("m_1", 1000, "keep"),
            _msg("m_3", 3000, "after-edit"),
            _msg("m_4", 4000, "new"),
        ],
        limit=200,
    )
    rows = store.read(viewer, "Nexus", limit=200)
    assert [(r["messageId"], r["body"]) for r in rows] == [
        ("m_1", "keep"),
        ("m_3", "after-edit"),
        ("m_4", "new"),
    ]

    # Upstream cleared the channel completely.
    store.reconcile_window(viewer, "Nexus", [], limit=200)
    assert store.read(viewer, "Nexus", limit=200) == []


def test_isolated_by_gateway_and_proved_operator(tmp_path: Path):
    v_gw1_earl = channel_viewer("http://127.0.0.1:7777", "Earl Tan", "default")
    v_gw2_earl = channel_viewer("http://127.0.0.1:8888", "Earl Tan", "default")
    v_gw1_other = channel_viewer("http://127.0.0.1:7777", "Other User", "default")
    store = ChannelHistoryStore(tmp_path)
    store.reconcile_window(v_gw1_earl, "Nexus", [_msg("m_1", 1000, "secret")], limit=200)
    assert len(store.read(v_gw1_earl, "Nexus", limit=200)) == 1
    assert store.read(v_gw2_earl, "Nexus", limit=200) == []
    assert store.read(v_gw1_other, "Nexus", limit=200) == []


def test_enforces_message_and_channel_and_viewer_bounds(tmp_path: Path):
    v1 = channel_viewer("http://127.0.0.1:7777", "User1", "default")
    v2 = channel_viewer("http://127.0.0.1:7777", "User2", "default")
    store = ChannelHistoryStore(tmp_path, max_messages_per_channel=3, max_channels_per_viewer=2, max_viewers=1)
    store.reconcile_window(
        v1,
        "ch-1",
        [_msg(f"m_{i}", i * 100, f"body {i}") for i in range(1, 6)],
        limit=10,
    )
    assert [r["messageId"] for r in store.read(v1, "ch-1", limit=10)] == ["m_3", "m_4", "m_5"]

    store.reconcile_window(v1, "ch-2", [_msg("m_a", 100, "a")], limit=10)
    store.reconcile_window(v1, "ch-3", [_msg("m_b", 200, "b")], limit=10)
    # ch-1 evicted as oldest channel beyond max_channels_per_viewer=2.
    assert store.read(v1, "ch-1", limit=10) == []
    assert len(store.read(v1, "ch-2", limit=10)) == 1
    assert len(store.read(v1, "ch-3", limit=10)) == 1

    # v2 evicts v1 since max_viewers=1.
    store.reconcile_window(v2, "ch-x", [_msg("m_x", 300, "x")], limit=10)
    assert store.read(v1, "ch-2", limit=10) == []
    assert len(store.read(v2, "ch-x", limit=10)) == 1


def test_stale_currency_check_blocks_write(tmp_path: Path):
    viewer = channel_viewer("http://127.0.0.1:7777", "Earl Tan", "default")
    store = ChannelHistoryStore(tmp_path)
    wrote = store.reconcile_window(
        viewer,
        "Nexus",
        [_msg("m_1", 1000, "stale")],
        limit=200,
        current=lambda: False,
    )
    assert wrote is False
    assert store.read(viewer, "Nexus", limit=200) == []


class _EmptyStorage:
    def get(self, key: str, default=None):
        return default


class _Host:
    def __init__(self, storage_dir: Path):
        self.storage = _EmptyStorage()
        self.storage_dir = storage_dir


def _proved_backend(tmp_path: Path, monkeypatch, gateway: str = "http://127.0.0.1:7777"):
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.recording_auth import RecordingAuthScope

    backend = NexusBackend(_Host(tmp_path))

    async def resolve_gateway():
        return gateway, "discovery"

    scope = RecordingAuthScope(
        gateway=gateway,
        source="discovery",
        generation=backend._session_source_generation,
    )
    backend._control_scope = scope

    async def noop_auth(*_args, **_kwargs):
        backend._control_scope = scope

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_local_operator_auth", noop_auth)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: None)
    monkeypatch.setattr(backend, "_has_explicit_credentials", lambda: False)
    monkeypatch.setattr(backend._control_auth, "bearer", lambda s: "tok_op" if s == scope else None)
    monkeypatch.setattr(
        backend._control_auth,
        "identity",
        lambda s: ("Earl Tan", "default") if s == scope else None,
    )
    return backend


def test_backend_thread_history_cached_reads_without_gateway_and_reconciles_for_proved_operator(
    tmp_path: Path, monkeypatch
):
    from lens_nexus_plugin.bridge_models import NexusThreadHistoryArgs, NexusThreadHistoryCachedArgs

    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)

    # Pre-seed SQLite copy for proved operator.
    viewer = channel_viewer(gateway, "Earl Tan", "default")
    ChannelHistoryStore(tmp_path).reconcile_window(
        viewer,
        "Nexus",
        [_msg("m_1", 1000, "cached-first"), _msg("m_2", 2000, "cached-second")],
        limit=200,
    )

    gateway_calls = 0

    async def fake_get(*_args, **_kwargs):
        nonlocal gateway_calls
        gateway_calls += 1
        raise AssertionError("thread_history_cached must never contact the Gateway")

    monkeypatch.setattr(backend, "_get", fake_get)

    cached = asyncio.run(
        backend.thread_history_cached(
            NexusThreadHistoryCachedArgs(name="Nexus", limit=200, expected_gateway_url=gateway),
            SimpleNamespace(),
        )
    )
    assert gateway_calls == 0
    assert [e.message_id for e in cached.entries] == ["m_1", "m_2"]
    assert [e.body for e in cached.entries] == ["cached-first", "cached-second"]

    # Now live thread_history reconciles an edited/deleted/new window into SQLite.
    async def live_get(path, params=None, **_kwargs):
        nonlocal gateway_calls
        gateway_calls += 1
        assert path == "/api/v1/threads/Nexus/history"
        return {
            "entries": [
                _msg("m_1", 1000, "cached-first"),
                _msg("m_3", 3000, "live-newest"),
            ]
        }

    monkeypatch.setattr(backend, "_get", live_get)
    live = asyncio.run(
        backend.thread_history(
            NexusThreadHistoryArgs(name="Nexus", limit=200, expected_gateway_url=gateway),
            SimpleNamespace(),
        )
    )
    assert gateway_calls == 1
    assert [e.message_id for e in live.entries] == ["m_1", "m_3"]

    # Re-reading cache reflects the reconciled window with 0 new Gateway calls.
    after_reconcile = asyncio.run(
        backend.thread_history_cached(
            NexusThreadHistoryCachedArgs(name="Nexus", limit=200, expected_gateway_url=gateway),
            SimpleNamespace(),
        )
    )
    assert gateway_calls == 1
    assert [e.message_id for e in after_reconcile.entries] == ["m_1", "m_3"]


def test_backend_thread_history_skips_persistence_for_unproved_operator(tmp_path: Path, monkeypatch):
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusThreadHistoryArgs, NexusThreadHistoryCachedArgs

    gateway = "http://127.0.0.1:7777"
    backend = NexusBackend(_Host(tmp_path))

    async def resolve_gateway():
        return gateway, "discovery"

    async def noop_auth(*_args, **_kwargs):
        pass

    async def live_get(path, params=None, **_kwargs):
        return {"entries": [_msg("m_unproved", 1000, "do-not-persist")]}

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_local_operator_auth", noop_auth)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: None)
    monkeypatch.setattr(backend, "_get", live_get)

    live = asyncio.run(
        backend.thread_history(
            NexusThreadHistoryArgs(name="Nexus", limit=200, expected_gateway_url=gateway),
            SimpleNamespace(),
        )
    )
    assert [e.message_id for e in live.entries] == ["m_unproved"]
    assert not (tmp_path / "channel-history.sqlite3").exists()

    cached = asyncio.run(
        backend.thread_history_cached(
            NexusThreadHistoryCachedArgs(name="Nexus", limit=200, expected_gateway_url=gateway),
            SimpleNamespace(),
        )
    )
    assert cached.entries == []
