"""Read state of the lane inbox (card), kept beside the rail marks.

The inbox in an agent's session lane shows what Nexus delivered to the agent.
What the viewer opened must survive a restart, per Gateway and proved local
operator, in the same store as the rail unread marks (rail-read-marks.sqlite3)
and behind the same identity checks. What arrived before the inbox first saw
the chat is not new; after it, an item is new until opened. A failed delivery
stays pinned until dismissed, and a later open never undoes a dismissal.
"""
from __future__ import annotations

import sqlite3
from types import SimpleNamespace

import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import NexusInboxMarksArgs, NexusInboxSeenArgs, NexusInboxTimesArgs
from lens_nexus_plugin.read_marks import (
    INBOX_ITEM_CAPACITY,
    READ_MARK_CAPACITY,
    VIEWER_CAPACITY,
    ReadMarks,
    StaleReadMark,
    inbox_key,
    read_viewer,
)
from lens_nexus_plugin.recording_auth import RecordingAuthScope
from lens_nexus_plugin.tests.test_rail_read_marks import _A, _B, _ME, _always, _backend, _run

_KEY = inbox_key("a_translator", "s_translator")


def _marks(backend, gateway: str = _A, agent: str = "a_translator", session: str = "s_translator") -> dict:
    result = _run(backend.inbox_marks(NexusInboxMarksArgs(
        expectedGatewayUrl=gateway, agentId=agent, sessionId=session), None))
    return result.model_dump(by_alias=True)


def _seen(backend, items, state="read", gateway: str = _A):
    return _run(backend.inbox_seen(NexusInboxSeenArgs(
        expectedGatewayUrl=gateway, agentId="a_translator", sessionId="s_translator", items=list(items), state=state), None))


# -- the store ---------------------------------------------------------------

def test_the_first_sight_is_kept_and_what_came_before_is_not_new(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    first = store.inbox(viewer, _KEY, now=1_000, current=_always)
    assert first == {"since": 1_000, "anchor": None, "read": [], "dismissed": []}
    # A later look keeps the first sight.
    assert store.inbox(viewer, _KEY, now=9_000, current=_always)["since"] == 1_000


def test_opened_and_dismissed_items_are_kept_and_a_dismissal_is_never_undone(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.inbox_mark(viewer, _KEY, ["m_1", "m_2"], "read", now=2_000, current=_always)
    store.inbox_mark(viewer, _KEY, ["m_fail"], "dismissed", now=2_100, current=_always)
    store.inbox_mark(viewer, _KEY, ["m_fail", "m_2"], "read", now=2_200, current=_always)
    state = store.inbox(viewer, _KEY, now=3_000, current=_always)
    assert sorted(state["read"]) == ["m_1", "m_2"]
    assert state["dismissed"] == ["m_fail"]


def test_the_anchor_is_kept_once_and_never_moved(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.inbox_mark(viewer, _KEY, ["m_newest"], "anchor", now=1_000, current=_always)
    store.inbox_mark(viewer, _KEY, ["m_later"], "anchor", now=2_000, current=_always)
    assert store.inbox(viewer, _KEY, now=3_000, current=_always)["anchor"] == "m_newest"
    with pytest.raises(ValueError):
        store.inbox_mark(viewer, _KEY, ["a", "b"], "anchor", now=1, current=_always)


def test_it_lives_in_the_rail_marks_file_beside_the_rail_marks(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.inbox_mark(viewer, _KEY, ["m_1"], "read", now=2_000, current=_always)
    assert store.path.name == "rail-read-marks.sqlite3"
    with sqlite3.connect(store.path) as db:
        tables = {name for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"read_marks", "read_viewers", "inbox_views", "inbox_items"} <= tables


def test_identity_is_rechecked_inside_the_write_and_a_stale_mark_stores_nothing(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    with pytest.raises(StaleReadMark):
        store.inbox_mark(viewer, _KEY, ["m_1"], "read", now=2_000, current=lambda: False)
    with pytest.raises(StaleReadMark):
        store.inbox(viewer, _KEY, now=2_000, current=lambda: False)
    assert store.inbox(viewer, _KEY, now=3_000, current=_always) == {"since": 3_000, "anchor": None, "read": [], "dismissed": []}


def test_items_are_bounded_per_chat_oldest_marks_dropped(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    ids = [f"m_{index:05d}" for index in range(INBOX_ITEM_CAPACITY + 5)]
    for start in range(0, len(ids), 200):
        store.inbox_mark(viewer, _KEY, ids[start:start + 200], "read", now=10_000 + start, current=_always)
    read = store.inbox(viewer, _KEY, now=99_999, current=_always)["read"]
    assert len(read) == INBOX_ITEM_CAPACITY
    assert "m_00000" not in read and ids[-1] in read


def test_chats_are_bounded_per_viewer_least_recently_used_dropped(tmp_path):
    store = ReadMarks(tmp_path, capacity=3)
    viewer = read_viewer(_A, _ME, "default")
    for index in range(4):
        store.inbox_mark(viewer, inbox_key("a", f"s{index}"), ["m_1"], "read", now=1_000 + index, current=_always)
    # The oldest chat was dropped with its items: it starts again from now.
    assert store.inbox(viewer, inbox_key("a", "s0"), now=5_000, current=_always) == {
        "since": 5_000, "anchor": None, "read": [], "dismissed": []}
    assert store.inbox(viewer, inbox_key("a", "s3"), now=5_001, current=_always)["read"] == ["m_1"]
    assert READ_MARK_CAPACITY >= 3


def test_a_dropped_viewer_takes_its_inbox_with_it(tmp_path):
    store = ReadMarks(tmp_path)
    first = read_viewer(_A, "viewer-0", "default")
    store.viewer_since(first, now=1, current=_always)
    store.inbox_mark(first, _KEY, ["m_1"], "read", now=2, current=_always)
    for index in range(1, VIEWER_CAPACITY + 1):
        store.viewer_since(read_viewer(_A, f"viewer-{index}", "default"), now=10 + index, current=_always)
    with sqlite3.connect(store.path) as db:
        assert db.execute("SELECT COUNT(*) FROM inbox_items WHERE viewer=?", (first,)).fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM inbox_views WHERE viewer=?", (first,)).fetchone()[0] == 0


@pytest.mark.parametrize("items", [[], [""], ["x" * 257]])
def test_a_malformed_mark_is_refused(tmp_path, items):
    store = ReadMarks(tmp_path)
    with pytest.raises(ValueError):
        store.inbox_mark(read_viewer(_A, _ME, "default"), _KEY, items, "read", now=1, current=_always)
    with pytest.raises(ValueError):
        store.inbox_mark(read_viewer(_A, _ME, "default"), _KEY, ["m_1"], "seen", now=1, current=_always)


# -- the backend commands ----------------------------------------------------

def test_read_state_survives_a_restart(monkeypatch, tmp_path):
    first, state, _requests = _backend(monkeypatch, tmp_path)
    assert _marks(first)["since"] == state["now"]
    assert _seen(first, ["m_1", "m_2"]).recorded is True
    assert _seen(first, ["m_fail"], state="dismissed").recorded is True
    assert _seen(first, ["m_9"], state="anchor").recorded is True
    restarted, later, requests = _backend(monkeypatch, tmp_path)
    later["now"] = 9_999
    marks = _marks(restarted)
    assert marks["state"] == "known"
    assert marks["since"] == 1_500
    assert sorted(marks["read"]) == ["m_1", "m_2"]
    assert marks["dismissed"] == ["m_fail"]
    assert marks["anchor"] == "m_9"
    # Read state is local: no Gateway read is made for it.
    assert requests == []


def test_another_operator_or_gateway_never_shares_inbox_state(monkeypatch, tmp_path):
    mine, _state, _requests = _backend(monkeypatch, tmp_path)
    _marks(mine)
    _seen(mine, ["m_1"])
    relayer, _state, _requests = _backend(monkeypatch, tmp_path, identity=("Relayer", "default"))
    assert _marks(relayer)["read"] == []
    elsewhere, state, _requests = _backend(monkeypatch, tmp_path)
    state["gateway"] = _B
    elsewhere._control_scope = RecordingAuthScope(gateway=_B, source="discovery",
                                                  generation=elsewhere._session_source_generation)
    assert _marks(elsewhere, gateway=_B)["read"] == []
    assert _marks(mine)["read"] == ["m_1"]


def test_an_unproved_operator_gets_no_state_and_records_nothing(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path, identity=None)
    assert _marks(backend)["state"] == "unknown"
    assert _seen(backend, ["m_1"]).recorded is False
    assert not (tmp_path / "rail-read-marks.sqlite3").exists()


def test_a_foreign_gateway_reads_and_records_nothing(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    with pytest.raises(backend_module.PluginCommandError):
        _marks(backend, gateway=_B)
    with pytest.raises(backend_module.PluginCommandError):
        _seen(backend, ["m_1"], gateway=_B)
    assert not (tmp_path / "rail-read-marks.sqlite3").exists()


def test_a_mark_is_dropped_when_the_operator_changes_inside_the_write(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    real = ReadMarks.inbox_mark

    def switch_then_mark(self, viewer, conversation, items, state, *, now, current):
        backend._control_auth.local_identity = ("Relayer", "default")
        return real(self, viewer, conversation, items, state, now=now, current=current)

    monkeypatch.setattr(ReadMarks, "inbox_mark", switch_then_mark)
    assert _seen(backend, ["m_1"]).recorded is False
    monkeypatch.setattr(ReadMarks, "inbox_mark", real)
    backend._control_auth.local_identity = (_ME, "default")
    assert _marks(backend)["read"] == []


# -- creation times ----------------------------------------------------------

class _Entries:
    def __init__(self, rows):
        self.entries = [SimpleNamespace(message_id=row[0], when=row[1]) for row in rows]


def _timed_backend(monkeypatch, tmp_path, *, threads=None, dms=None, reads=None, scope=None):
    backend, state, _requests = _backend(monkeypatch, tmp_path)
    calls: list[tuple] = []

    async def thread_history(name, *, limit=None):
        calls.append(("thread", name))
        return _Entries((threads or {}).get(name, []))

    async def dm_history(name, *, me=None, limit=None):
        calls.append(("dm", name, me))
        return _Entries((dms or {}).get(name, []))

    async def scope_history(me, *, limit=None, before=None):
        calls.append(("scope", me, before))
        rows = [row for row in (scope or []) if before is None or row[1] < before]
        return _Entries(sorted(rows, key=lambda row: row[1])[-limit:])

    async def read(message_id, me=None):
        calls.append(("read", message_id, me))
        if message_id not in (reads or {}):
            raise RuntimeError("404")
        return SimpleNamespace(created_at=reads[message_id])

    client = SimpleNamespace(threads=SimpleNamespace(history=thread_history),
                             messages=SimpleNamespace(dm_history=dm_history, read=read, scope_history=scope_history))

    async def captured(expected, mismatch=""):
        if expected != _A:
            raise backend_module.PluginCommandError(mismatch, kind="user")
        return client, _A, None

    async def check(gateway, auth):
        return None

    backend._captured_source = captured
    backend._check_captured_source = check
    return backend, calls


def _times(backend, items, owner="translator"):
    result = _run(backend.inbox_times(NexusInboxTimesArgs(expectedGatewayUrl=_A, owner=owner, items=items), None))
    return result.times


def test_items_are_dated_from_the_agents_own_scope_first_a_page_at_a_time(monkeypatch, tmp_path):
    scope = [(f"m_{index:04d}", 10_000 + index) for index in range(450)]
    backend, calls = _timed_backend(monkeypatch, tmp_path, scope=scope)
    ids = (449, 448, 447, 446, 100)
    times = _times(backend, [{"id": f"m_{i:04d}", "sender": "proctor"} for i in ids])
    assert times == {f"m_{i:04d}": 10_000 + i for i in ids}
    pages = [call for call in calls if call[0] == "scope"]
    # Two pages of 200 reach m_0100; the second starts before the first's oldest.
    assert [(call[1], call[2]) for call in pages] == [("translator", None), ("translator", 10_250)]
    assert not any(call[0] in ("dm", "thread", "read") for call in calls)


def test_items_are_dated_from_the_histories_they_came_from(monkeypatch, tmp_path):
    backend, calls = _timed_backend(monkeypatch, tmp_path,
                                    threads={"Nexus": [("m_t", 1_111), ("m_other", 5)]},
                                    dms={"proctor": [("m_p", 2_222)], "nexus": [("m_fail", 3_333)]})
    times = _times(backend, [{"id": "m_t", "thread": "Nexus", "sender": "Director One"},
                             {"id": "m_p", "sender": "proctor"}, {"id": "m_fail", "sender": "nexus"}])
    assert times == {"m_t": 1_111, "m_p": 2_222, "m_fail": 3_333}
    # A DM is read as the lane's agent sees it.
    assert ("dm", "proctor", "translator") in calls
    assert [call[1] for call in calls if call[0] == "read"] == ["m_t", "m_p", "m_fail"]


def test_an_item_no_history_holds_is_read_by_id_in_the_agents_scope_and_an_unreadable_one_stays_undated(monkeypatch, tmp_path):
    backend, calls = _timed_backend(monkeypatch, tmp_path, reads={"m_r": 4_444})
    assert _times(backend, [{"id": "m_r", "sender": "pr-watch"}, {"id": "m_x", "sender": "ghost"}]) == {"m_r": 4_444}
    assert ("read", "m_r", "translator") in calls


def test_times_are_read_once_and_kept_across_a_restart(monkeypatch, tmp_path):
    backend, calls = _timed_backend(monkeypatch, tmp_path, dms={"proctor": [("m_p", 2_222)]})
    assert _times(backend, [{"id": "m_p", "sender": "proctor"}]) == {"m_p": 2_222}
    restarted, again = _timed_backend(monkeypatch, tmp_path)
    assert _times(restarted, [{"id": "m_p", "sender": "proctor"}]) == {"m_p": 2_222}
    assert again == []


def test_new_arrival_reads_only_the_missing_message_after_restart(monkeypatch, tmp_path):
    backend, _ = _timed_backend(monkeypatch, tmp_path, reads={"m_old": 2_222})
    assert _times(backend, [{"id": "m_old"}]) == {"m_old": 2_222}
    restarted, calls = _timed_backend(monkeypatch, tmp_path, reads={"m_new": 2_333})
    assert _times(restarted, [{"id": "m_old"}, {"id": "m_new"}]) == {"m_old": 2_222, "m_new": 2_333}
    assert calls == [("read", "m_new", "translator")]


def test_times_on_another_gateway_are_refused(monkeypatch, tmp_path):
    backend, calls = _timed_backend(monkeypatch, tmp_path)
    with pytest.raises(backend_module.PluginCommandError):
        _run(backend.inbox_times(NexusInboxTimesArgs(expectedGatewayUrl=_B, owner="translator", items=[{"id": "m_p"}]), None))
    assert calls == []
