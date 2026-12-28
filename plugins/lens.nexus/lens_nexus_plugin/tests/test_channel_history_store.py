"""Tests for the Nexus plugin's persisted channel history store."""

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


def _msg(mid: str, when: int, body: str, sender: str = "coordinator", summary: str | None = None) -> dict:
    return {
        "messageId": mid,
        "from": sender,
        "when": when,
        "summary": summary,
        "body": body,
    }


def test_persists_across_restart_and_sets_private_mode(tmp_path: Path):
    viewer = channel_viewer("http://127.0.0.1:7777", "Overseer One", "default")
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
    viewer = channel_viewer("http://127.0.0.1:7777", "Overseer One", "default")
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
    viewer = channel_viewer("http://127.0.0.1:7777", "Overseer One", "default")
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
    operator_on_first_gateway = channel_viewer("http://127.0.0.1:7777", "Overseer One", "default")
    operator_on_second_gateway = channel_viewer("http://127.0.0.1:8888", "Overseer One", "default")
    v_gw1_other = channel_viewer("http://127.0.0.1:7777", "Other User", "default")
    store = ChannelHistoryStore(tmp_path)
    store.reconcile_window(operator_on_first_gateway, "Nexus", [_msg("m_1", 1000, "secret")], limit=200)
    assert len(store.read(operator_on_first_gateway, "Nexus", limit=200)) == 1
    assert store.read(operator_on_second_gateway, "Nexus", limit=200) == []
    assert store.read(v_gw1_other, "Nexus", limit=200) == []


def test_enforces_message_and_channel_and_viewer_bounds(tmp_path: Path):
    first_viewer = channel_viewer("http://127.0.0.1:7777", "User1", "default")
    second_viewer = channel_viewer("http://127.0.0.1:7777", "User2", "default")
    store = ChannelHistoryStore(tmp_path, max_messages_per_channel=3, max_channels_per_viewer=2, max_viewers=1)
    store.reconcile_window(
        first_viewer,
        "ch-1",
        [_msg(f"m_{i}", i * 100, f"body {i}") for i in range(1, 6)],
        limit=10,
    )
    assert [r["messageId"] for r in store.read(first_viewer, "ch-1", limit=10)] == ["m_3", "m_4", "m_5"]

    store.reconcile_window(first_viewer, "ch-2", [_msg("m_a", 100, "a")], limit=10)
    store.reconcile_window(first_viewer, "ch-3", [_msg("m_b", 200, "b")], limit=10)
    # ch-1 evicted as oldest channel beyond max_channels_per_viewer=2.
    assert store.read(first_viewer, "ch-1", limit=10) == []
    assert len(store.read(first_viewer, "ch-2", limit=10)) == 1
    assert len(store.read(first_viewer, "ch-3", limit=10)) == 1

    # revision 2 evicts revision 1 since max_viewers=1.
    store.reconcile_window(second_viewer, "ch-x", [_msg("m_x", 300, "x")], limit=10)
    assert store.read(first_viewer, "ch-2", limit=10) == []
    assert len(store.read(second_viewer, "ch-x", limit=10)) == 1


def test_stale_currency_check_blocks_write(tmp_path: Path):
    viewer = channel_viewer("http://127.0.0.1:7777", "Overseer One", "default")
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
    monkeypatch.setattr(backend, "_is_proven_local_gateway", lambda url: url == gateway)
    monkeypatch.setattr(backend, "_ensure_local_operator_auth", noop_auth)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: None)
    monkeypatch.setattr(backend, "_has_explicit_credentials", lambda *_args: False)
    monkeypatch.setattr(backend._control_auth, "bearer", lambda s: "tok_op" if s == scope else None)
    monkeypatch.setattr(
        backend._control_auth,
        "identity",
        lambda s: ("Overseer One", "default") if s == scope else None,
    )
    return backend


def _portable(backend, gateway: str, bearer: str | None = "tok_op"):
    """The captured source a bound read uses (`_captured_source`)."""
    from lens_nexus import Nexus

    async def nexus():
        backend._portable_scope = (gateway, bearer, None, None)
        return Nexus(gateway=gateway)

    return nexus


def _gateway(entries_by_call):
    """A fake Gateway history route recording each request's params."""
    calls: list[dict] = []

    async def get(path, params=None, **_kwargs):
        calls.append({"path": path, **(params or {})})
        answer = entries_by_call[min(len(calls) - 1, len(entries_by_call) - 1)]
        return {"entries": answer(params or {}) if callable(answer) else answer}

    return calls, get


def _sync(backend, gateway: str, **kwargs):
    from lens_nexus_plugin.bridge_models import NexusThreadHistoryArgs

    return asyncio.run(backend.thread_history(
        NexusThreadHistoryArgs.model_validate(
            {"name": "Nexus", "expectedGatewayUrl": gateway, "keep": True, **kwargs}),
        SimpleNamespace(),
    ))


def _cached(backend, gateway: str):
    from lens_nexus_plugin.bridge_models import NexusThreadHistoryCachedArgs

    return asyncio.run(backend.thread_history_cached(
        NexusThreadHistoryCachedArgs.model_validate({"name": "Nexus", "limit": 200, "expectedGatewayUrl": gateway}),
        SimpleNamespace(),
    ))


def test_encode_cursor_matches_the_gateway_cursor():
    from lens_nexus_plugin.channel_history import encode_cursor

    # As the Gateway itself answers it for this message (cursor.opaque).
    assert encode_cursor(1795596685201, "m_0123456700885fce6e7fd656cf4ecf80") == (
        "eyJ2IjoxLCJhdCI6MTc5NTU5NjY4NTIwMSwiaWQiOiJtXzAxMjM0NTY3MDA4ODVmY2U2ZTdmZDY1NmNmNGVjZjgwIn0"
    )


def test_cached_copy_never_contacts_the_gateway_and_survives_a_restart(tmp_path: Path, monkeypatch):
    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    calls, get = _gateway([[_msg("m_1", 1000, "one"), _msg("m_2", 2000, "two")]])
    monkeypatch.setattr(backend, "_get", get)
    first = _sync(backend, gateway)
    assert first.mode == "replace" and first.stored is True
    assert len(calls) == 1 and "after" not in calls[0]

    # A new backend over the same storage (Lens restarted): the copy is there
    # and reading it makes no Gateway request.
    restarted = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(restarted, "_nexus", _portable(restarted, gateway))

    async def no_gateway(*_args, **_kwargs):
        raise AssertionError("the kept copy must not contact the Gateway")

    monkeypatch.setattr(restarted, "_get", no_gateway)
    assert [e.message_id for e in _cached(restarted, gateway).entries] == ["m_1", "m_2"]


def test_sync_with_an_anchor_asks_only_for_newer_messages_and_appends(tmp_path: Path, monkeypatch):
    from lens_nexus_plugin.channel_history import encode_cursor

    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    calls, get = _gateway([
        [_msg("m_1", 1000, "one"), _msg("m_2", 2000, "two")],
        [_msg("m_3", 3000, "three")],
    ])
    monkeypatch.setattr(backend, "_get", get)
    _sync(backend, gateway)
    result = _sync(backend, gateway, anchor={"messageId": "m_2", "when": 2000})
    assert calls[1]["after"] == encode_cursor(2000, "m_2")
    assert result.mode == "append"
    assert [e.message_id for e in result.entries] == ["m_3"]
    assert [e.message_id for e in _cached(backend, gateway).entries] == ["m_1", "m_2", "m_3"]


def test_sync_replaces_when_the_anchor_was_removed_upstream(tmp_path: Path, monkeypatch):
    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    # The anchor m_2 is gone: the Gateway answers its newest page instead.
    calls, get = _gateway([
        [_msg("m_1", 1000, "one"), _msg("m_2", 2000, "two")],
        [_msg("m_1", 1000, "one"), _msg("m_3", 3000, "three")],
    ])
    monkeypatch.setattr(backend, "_get", get)
    _sync(backend, gateway)
    result = _sync(backend, gateway, anchor={"messageId": "m_2", "when": 2000})
    assert result.mode == "replace"
    assert [e.message_id for e in result.entries] == ["m_1", "m_3"]
    assert [e.message_id for e in _cached(backend, gateway).entries] == ["m_1", "m_3"]


def test_sync_reads_the_newest_window_when_a_full_page_is_newer(tmp_path: Path, monkeypatch):
    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    newer = [_msg(f"m_{i:03d}", 3000 + i, f"n{i}") for i in range(2)]
    calls, get = _gateway([newer, [_msg("m_x", 9000, "newest")]])
    monkeypatch.setattr(backend, "_get", get)
    result = _sync(backend, gateway, limit=2, anchor={"messageId": "m_2", "when": 2000})
    assert len(calls) == 2 and "after" not in calls[1]
    assert result.mode == "replace"
    assert [e.message_id for e in result.entries] == ["m_x"]


def test_verify_reconciles_an_edit_and_a_removal(tmp_path: Path, monkeypatch):
    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    calls, get = _gateway([
        [_msg("m_1", 1000, "one"), _msg("m_2", 2000, "two"), _msg("m_3", 3000, "three")],
        [_msg("m_1", 1000, "one (edited)"), _msg("m_3", 3000, "three")],
    ])
    monkeypatch.setattr(backend, "_get", get)
    _sync(backend, gateway)
    result = _sync(backend, gateway, verify=True, anchor={"messageId": "m_3", "when": 3000})
    assert "after" not in calls[1]
    assert result.mode == "replace"
    kept = _cached(backend, gateway).entries
    assert [(e.message_id, e.body) for e in kept] == [("m_1", "one (edited)"), ("m_3", "three")]


def test_copy_is_isolated_by_gateway_and_operator(tmp_path: Path, monkeypatch):
    a, b = "http://127.0.0.1:7777", "http://127.0.0.1:8888"
    backend_a = _proved_backend(tmp_path, monkeypatch, a)
    monkeypatch.setattr(backend_a, "_nexus", _portable(backend_a, a))
    _calls, get = _gateway([[_msg("m_a", 1000, "on A")]])
    monkeypatch.setattr(backend_a, "_get", get)
    _sync(backend_a, a)
    backend_b = _proved_backend(tmp_path, monkeypatch, b)
    monkeypatch.setattr(backend_b, "_nexus", _portable(backend_b, b))
    assert _cached(backend_b, b).entries == []
    # Another operator on the same Gateway sees nothing either.
    other = _proved_backend(tmp_path, monkeypatch, a)
    monkeypatch.setattr(other, "_nexus", _portable(other, a))
    monkeypatch.setattr(other._control_auth, "identity", lambda _s: ("Someone Else", "default"))
    assert _cached(other, a).entries == []
    assert [e.message_id for e in _cached(backend_a, a).entries] == ["m_a"]


def test_plain_thread_history_keeps_no_copy(tmp_path: Path, monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusThreadHistoryArgs

    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    calls, get = _gateway([[_msg("m_1", 1000, "one")]])
    monkeypatch.setattr(backend, "_get", get)
    result = asyncio.run(backend.thread_history(
        NexusThreadHistoryArgs.model_validate({"name": "Nexus", "limit": 200, "expectedGatewayUrl": gateway}),
        SimpleNamespace(),
    ))
    assert result.mode is None
    assert _cached(backend, gateway).entries == []


def test_sync_keeps_no_copy_for_an_unproved_operator(tmp_path: Path, monkeypatch):
    from lens_nexus_plugin.backend import NexusBackend

    gateway = "http://127.0.0.1:7777"
    backend = NexusBackend(_Host(tmp_path))

    async def resolve_gateway():
        return gateway, "discovery"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: None)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway, None))
    _calls, get = _gateway([[_msg("m_unproved", 1000, "do-not-keep")]])
    monkeypatch.setattr(backend, "_get", get)
    result = _sync(backend, gateway)
    assert [e.message_id for e in result.entries] == ["m_unproved"]
    assert result.stored is False
    assert not (tmp_path / "channel-history.sqlite3").exists()
    assert _cached(backend, gateway).entries == []


def test_before_reads_one_older_page_by_cursor(tmp_path: Path, monkeypatch):
    from lens_nexus_plugin.bridge_models import NexusThreadHistoryArgs
    from lens_nexus_plugin.channel_history import encode_cursor

    gateway = "http://127.0.0.1:7777"
    backend = _proved_backend(tmp_path, monkeypatch, gateway)
    monkeypatch.setattr(backend, "_nexus", _portable(backend, gateway))
    calls, get = _gateway([[_msg("m_0", 500, "zero"), _msg("m_1", 900, "one")]])
    monkeypatch.setattr(backend, "_get", get)
    result = asyncio.run(backend.thread_history(
        NexusThreadHistoryArgs.model_validate({
            "name": "Nexus", "limit": 2, "expectedGatewayUrl": gateway,
            "beforeAnchor": {"messageId": "m_2", "when": 1000},
        }),
        SimpleNamespace(),
    ))
    assert calls[0]["before"] == encode_cursor(1000, "m_2")
    assert [e.message_id for e in result.entries] == ["m_0", "m_1"]
    assert result.has_before is True
