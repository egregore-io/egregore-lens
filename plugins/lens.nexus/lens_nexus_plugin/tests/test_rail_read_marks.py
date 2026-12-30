"""Unread marks for the project rail's linked channels and agents.

Operator: "so that I can see if there are new messages
on channels" ... "read receipts on the left rail". The Gateway has no unread
feed (threads list: name, members, lastAt; no thread id, no count), so Lens
keeps what the operator last saw, per Gateway and proved local operator, and
works the mark out from one bounded read. A true count only while the last
seen message is in the read page; a dot past it; no mark whenever the truth
is not known, and then nothing is recorded as read.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusRailSeenArgs, NexusRailUnreadArgs
from lens_nexus_plugin.read_marks import (
    READ_MARK_CAPACITY,
    THREAD_PAGE_LIMIT,
    ReadMarks,
    StaleReadMark,
    agent_key,
    agent_unread,
    read_viewer,
    thread_baseline,
    thread_key,
    thread_unread,
)
from lens_nexus_plugin.recording_auth import RecordingAuthScope

_A = "http://localhost:19999"
_B = "http://localhost:20000"
_ME = "Overseer One"
_REAL_CLIENT = httpx.AsyncClient


def _message(index: int, sender: str = "coordinator") -> dict:
    return {"messageId": f"m_{index:03d}", "from": sender, "when": 1_000 + index, "body": f"body {index}"}


def _anchor(index: int) -> dict:
    return {"messageId": f"m_{index:03d}", "when": 1_000 + index}


# -- the channel mark -------------------------------------------------------

def test_a_channel_counts_exactly_the_messages_after_the_last_seen_one():
    page = [_message(index) for index in range(1, 8)]
    assert thread_unread(page, _anchor(4), _ME, limit=THREAD_PAGE_LIMIT) == {"state": "unread", "count": 3}
    assert thread_unread(page, _anchor(7), _ME, limit=THREAD_PAGE_LIMIT) == {"state": "read"}


def test_the_operators_own_messages_never_count():
    page = [_message(1), _message(2, _ME), _message(3), _message(4, _ME)]
    assert thread_unread(page, _anchor(1), _ME, limit=THREAD_PAGE_LIMIT) == {"state": "unread", "count": 1}
    assert thread_unread(page, _anchor(3), _ME, limit=THREAD_PAGE_LIMIT) == {"state": "read"}


def test_a_full_page_of_newer_messages_is_a_dot_not_an_invented_number():
    page = [_message(index) for index in range(100, 100 + THREAD_PAGE_LIMIT)]
    assert thread_unread(page, _anchor(5), _ME, limit=THREAD_PAGE_LIMIT) == {
        "state": "unread", "count": None, "atLeast": THREAD_PAGE_LIMIT,
    }


def test_a_full_page_of_only_own_newer_messages_is_unknown_not_read():
    page = [_message(index, _ME) for index in range(100, 100 + THREAD_PAGE_LIMIT)]
    assert thread_unread(page, _anchor(5), _ME, limit=THREAD_PAGE_LIMIT)["state"] == "unknown"


def test_a_reused_name_never_inherits_read_state():
    # The page reaches back past the last seen time, but the last seen message
    # is not there: another channel under the same name (or it was deleted).
    older_channel = [_message(index) for index in range(1, 4)] + [_message(9)]
    mark = thread_unread(older_channel, _anchor(5), _ME, limit=THREAD_PAGE_LIMIT)
    assert mark["state"] == "unknown"
    # A re-created channel whose whole history is newer is not "all read" either.
    recreated = [_message(index) for index in range(20, 23)]
    assert thread_unread(recreated, _anchor(5), _ME, limit=THREAD_PAGE_LIMIT)["state"] == "unknown"


def test_an_anchor_whose_time_differs_proves_nothing():
    page = [_message(index) for index in range(1, 5)]
    assert thread_unread(page, {"messageId": "m_002", "when": 999_999}, _ME, limit=THREAD_PAGE_LIMIT)["state"] == "unknown"


def test_from_its_first_message_counts_every_message_not_from_the_operator():
    origin = {"origin": True}
    page = [_message(1), _message(2, _ME), _message(3)]
    assert thread_unread(page, origin, _ME, limit=THREAD_PAGE_LIMIT) == {"state": "unread", "count": 2}
    assert thread_unread([], origin, _ME, limit=THREAD_PAGE_LIMIT) == {"state": "read"}
    full = [_message(index) for index in range(1, 1 + THREAD_PAGE_LIMIT)]
    assert thread_unread(full, origin, _ME, limit=THREAD_PAGE_LIMIT) == {
        "state": "unread", "count": None, "atLeast": THREAD_PAGE_LIMIT}


# Review M1: messages in the same millisecond are ordered by the page, never
# by their random ids.
_SAME_MS = [{"messageId": "m_ffff1111", "from": "coordinator", "when": 1_000, "body": "first"},
            {"messageId": "m_00012222", "from": "coordinator", "when": 1_000, "body": "second"}]


def test_a_baseline_in_a_same_millisecond_tie_is_the_later_message():
    anchor = thread_baseline(_SAME_MS, since=5_000)
    assert anchor == {"messageId": "m_00012222", "when": 1_000}
    assert thread_unread(_SAME_MS, anchor, _ME, limit=THREAD_PAGE_LIMIT) == {"state": "read"}


def test_opening_advances_past_a_same_millisecond_tie(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.record(viewer, "thread", thread_key("Nexus"), {"messageId": "m_ffff1111", "when": 1_000}, now=1, current=_always)
    assert store.record(viewer, "thread", thread_key("Nexus"), {"messageId": "m_00012222", "when": 1_000},
                        now=2, current=_always) == {"messageId": "m_00012222", "when": 1_000}


def test_same_millisecond_neighbours_do_not_make_a_newer_anchor_look_deleted():
    # A full page, all at or after the anchor's time, the anchor beyond it:
    # neighbours sharing its millisecond prove nothing about reaching back.
    page = [{"messageId": f"m_0000{index:04d}", "from": "coordinator", "when": 1_000 + (index > 2), "body": ""}
            for index in range(THREAD_PAGE_LIMIT)]
    mark = thread_unread(page, {"messageId": "m_ffffffff", "when": 1_000}, _ME, limit=THREAD_PAGE_LIMIT)
    assert mark == {"state": "unread", "count": None, "atLeast": THREAD_PAGE_LIMIT}


# Review M3: a message with no usable time is unknown, never an exception.
@pytest.mark.parametrize("when", [None, "1000", 1.5, True, 0])
def test_a_message_without_a_usable_time_is_unknown(when):
    page = [_message(1), {"messageId": "m_bad", "from": "coordinator", "when": when, "body": ""}]
    assert thread_unread(page, _anchor(1), _ME, limit=THREAD_PAGE_LIMIT)["state"] == "unknown"
    assert thread_unread(page, {"origin": True}, _ME, limit=THREAD_PAGE_LIMIT)["state"] == "unknown"


def test_never_opened_is_unknown_not_unread_and_not_read():
    assert thread_unread([_message(1)], None, _ME, limit=THREAD_PAGE_LIMIT)["state"] == "unknown"


# -- the agent chat mark ----------------------------------------------------

def _hook(revision: int, ordinal: int, kind: str) -> dict:
    return {"id": f"r{revision}.{ordinal}", "role": "evidence", "evidence": {"entry": {
        "branch_id": "main", "revision": revision, "ordinal": ordinal,
        "record": {"schema": "nexus.recording.hook.v1", "kind": "nexus.recording.hook.v1",
                   "payload": {"event": {"document": {"kind": kind, "data": {}}}}}}}}


def _processing(revision: int, event: str, kind: str) -> dict:
    return {"id": f"p{revision}", "role": "evidence", "evidence": {"entry": {
        "branch_id": "main", "revision": revision, "ordinal": 0,
        "record": {"schema": "nexus.recording.processing.v1", "kind": "nexus.recording.processing.v1",
                   "payload": {"handoff": {"event": event, "prepared": {"originalDocument": {"kind": kind, "data": {}}}}}}}}}


def _gap(revision: int) -> dict:
    return {"id": f"g{revision}", "role": "evidence", "evidence": {"entry": {
        "branch_id": "main", "revision": revision, "ordinal": 0,
        "record": {"schema": "nexus.recording.evidence.v1", "kind": "nexus.recording.evidence.v1",
                   "payload": {"type": "gap", "envelope": {"event": {"type": "resync"}}}}}}}


def _page(events: list[dict], revision: int, root: str = "root_1", has_before: bool = False) -> dict:
    return {"events": events, "has_before": has_before, "has_after": False,
            "head": {"root_id": root, "revision": revision}, "recording_mode": "gateway"}


def test_an_agent_chat_is_a_dot_when_the_agent_wrote_text_since_it_was_shown():
    page = _page([_hook(3, 0, "text"), _hook(4, 0, "tool_call"), _hook(5, 0, "text")], 5)
    assert agent_unread(page, {"rootId": "root_1", "revision": 4}) == {"state": "unread", "count": None}
    assert agent_unread(page, {"rootId": "root_1", "revision": 5}) == {"state": "read"}


def test_the_operators_own_prompt_is_never_unread_in_an_agent_chat():
    page = _page([_hook(3, 0, "text"), _processing(4, "agent.input", "text"), _hook(5, 0, "tool_call")], 5)
    assert agent_unread(page, {"rootId": "root_1", "revision": 3}) == {"state": "read"}
    page = _page([_processing(4, "agent.output", "text")], 4)
    assert agent_unread(page, {"rootId": "root_1", "revision": 3}) == {"state": "unread", "count": None}


def test_an_agent_chat_with_no_saved_history_when_first_seen_counts_its_first_text():
    origin = {"origin": True}
    assert agent_unread({"events": [], "has_before": False, "head": None}, origin) == {"state": "read"}
    assert agent_unread(_page([_processing(1, "agent.input", "text")], 1), origin) == {"state": "read"}
    assert agent_unread(_page([_processing(1, "agent.input", "text"), _hook(2, 0, "text")], 2), origin) == {
        "state": "unread", "count": None}
    assert agent_unread(_page([_hook(8, 0, "tool_call")], 8, has_before=True), origin)["state"] == "unknown"


def test_an_agent_chat_is_unknown_when_history_was_replaced_gapped_or_out_of_reach():
    assert agent_unread(_page([_hook(9, 0, "text")], 9, root="root_2"),
                        {"rootId": "root_1", "revision": 3})["state"] == "unknown"
    assert agent_unread(_page([_gap(4), _hook(5, 0, "tool_call")], 5),
                        {"rootId": "root_1", "revision": 3})["state"] == "unknown"
    assert agent_unread(_page([_hook(8, 0, "tool_call")], 8, has_before=True),
                        {"rootId": "root_1", "revision": 3})["state"] == "unknown"
    assert agent_unread(_page([], 3), None)["state"] == "unknown"


# -- the store ----------------------------------------------------------------

# Review M2: a corrupt stored anchor is skipped and healed, never fatal.
@pytest.mark.parametrize("stored", ["{not json", "5", "null", "[1, 2]"])
def test_a_corrupt_anchor_row_is_skipped_and_overwritten(tmp_path, stored):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.record(viewer, "thread", thread_key("team"), _anchor(2), now=1, current=_always)
    store.record(viewer, "thread", thread_key("Nexus"), _anchor(3), now=2, current=_always)
    db = sqlite3.connect(tmp_path / "rail-read-marks.sqlite3")
    try:
        value = int(stored) if stored == "5" else stored
        db.execute("UPDATE read_marks SET anchor=? WHERE conversation=?", (value, thread_key("Nexus")))
        db.commit()
    finally:
        db.close()
    assert store.anchors(viewer, [("thread", thread_key("Nexus")), ("thread", thread_key("team"))]) == {
        thread_key("team"): _anchor(2)}
    assert store.record(viewer, "thread", thread_key("Nexus"), _anchor(4), now=3, current=_always) == _anchor(4)
    assert store.anchors(viewer, [("thread", thread_key("Nexus"))]) == {thread_key("Nexus"): _anchor(4)}
    db = sqlite3.connect(tmp_path / "rail-read-marks.sqlite3")
    try:
        db.execute("UPDATE read_marks SET anchor='{not json' WHERE conversation=?", (thread_key("Nexus"),))
        db.commit()
    finally:
        db.close()
    assert store.baseline(viewer, "thread", thread_key("Nexus"), _anchor(5), now=4, current=_always) == _anchor(5)


def test_a_baseline_never_replaces_what_was_seen(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.record(viewer, "thread", thread_key("Nexus"), _anchor(9), now=1, current=_always)
    assert store.baseline(viewer, "thread", thread_key("Nexus"), _anchor(4), now=2, current=_always) == _anchor(9)
    assert store.baseline(viewer, "thread", thread_key("team"), _anchor(4), now=3, current=_always) == _anchor(4)
    assert store.baseline(viewer, "thread", thread_key("team"), _anchor(8), now=4, current=_always) == _anchor(4)
    db = sqlite3.connect(tmp_path / "rail-read-marks.sqlite3")
    try:
        assert dict(db.execute("SELECT conversation, source FROM read_marks").fetchall()) == {
            thread_key("Nexus"): "seen", thread_key("team"): "baseline"}
    finally:
        db.close()
    with pytest.raises(StaleReadMark):
        store.baseline(viewer, "thread", thread_key("other"), _anchor(4), now=5, current=lambda: False)


def test_the_first_sight_of_an_operator_is_kept_and_operators_are_bounded(tmp_path):
    from lens_nexus_plugin.read_marks import VIEWER_CAPACITY

    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    assert store.viewer_since(viewer, now=100, current=_always) == 100
    assert store.viewer_since(viewer, now=900, current=_always) == 100
    store.record(viewer, "thread", thread_key("Nexus"), _anchor(1), now=1, current=_always)
    for index in range(VIEWER_CAPACITY):
        store.viewer_since(read_viewer(_A, f"op{index}", "default"), now=1_000 + index, current=_always)
    db = sqlite3.connect(tmp_path / "rail-read-marks.sqlite3")
    try:
        assert db.execute("SELECT count(*) FROM read_viewers").fetchone()[0] == VIEWER_CAPACITY
        # The dropped operator's marks go with it.
        assert db.execute("SELECT count(*) FROM read_marks WHERE viewer=?", (viewer,)).fetchone()[0] == 0
    finally:
        db.close()
    with pytest.raises(StaleReadMark):
        store.viewer_since(read_viewer(_A, "late", "default"), now=5, current=lambda: False)

def _always():
    return True


def test_marks_are_per_gateway_and_operator(tmp_path):
    store = ReadMarks(tmp_path)
    mine = read_viewer(_A, _ME, "default")
    store.record(mine, "thread", thread_key("Nexus"), _anchor(4), now=1, current=_always)
    assert store.anchors(mine, [("thread", thread_key("Nexus"))]) == {thread_key("Nexus"): _anchor(4)}
    for other in (read_viewer(_B, _ME, "default"), read_viewer(_A, "Relayer", "default"),
                  read_viewer(_A, _ME, "other-project")):
        assert store.anchors(other, [("thread", thread_key("Nexus"))]) == {}


def test_a_late_older_mark_never_moves_the_anchor_back(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    store.record(viewer, "thread", thread_key("Nexus"), _anchor(9), now=1, current=_always)
    assert store.record(viewer, "thread", thread_key("Nexus"), _anchor(4), now=2, current=_always) == _anchor(9)
    key = agent_key("a_coordinator", "s_1")
    store.record(viewer, "agent", key, {"rootId": "root_1", "revision": 7}, now=3, current=_always)
    assert store.record(viewer, "agent", key, {"rootId": "root_1", "revision": 5}, now=4, current=_always) == {
        "rootId": "root_1", "revision": 7}
    # A replaced saved history starts again from what was shown.
    assert store.record(viewer, "agent", key, {"rootId": "root_2", "revision": 1}, now=5, current=_always) == {
        "rootId": "root_2", "revision": 1}


def test_identity_is_rechecked_inside_the_write_and_a_stale_mark_stores_nothing(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    with pytest.raises(StaleReadMark):
        store.record(viewer, "thread", thread_key("Nexus"), _anchor(4), now=1, current=lambda: False)
    assert store.anchors(viewer, [("thread", thread_key("Nexus"))]) == {}


def test_storage_is_bounded_per_operator_oldest_dropped(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    for index in range(READ_MARK_CAPACITY + 5):
        store.record(viewer, "thread", thread_key(f"c{index}"), _anchor(index + 1), now=index, current=_always)
    other = read_viewer(_A, "Relayer", "default")
    store.record(other, "thread", thread_key("c0"), _anchor(1), now=0, current=_always)
    db = sqlite3.connect(tmp_path / "rail-read-marks.sqlite3")
    try:
        assert db.execute("SELECT count(*) FROM read_marks WHERE viewer=?", (viewer,)).fetchone()[0] == READ_MARK_CAPACITY
    finally:
        db.close()
    assert store.anchors(viewer, [("thread", thread_key("c0"))]) == {}
    assert store.anchors(viewer, [("thread", thread_key(f"c{READ_MARK_CAPACITY + 4}"))]) != {}
    assert store.anchors(other, [("thread", thread_key("c0"))]) != {}


def test_a_malformed_anchor_is_refused(tmp_path):
    store = ReadMarks(tmp_path)
    viewer = read_viewer(_A, _ME, "default")
    for anchor in ({"messageId": "", "when": 3}, {"messageId": "m", "when": 0}, {"messageId": "m", "when": True}):
        with pytest.raises(ValueError):
            store.record(viewer, "thread", thread_key("Nexus"), anchor, now=1, current=_always)
    with pytest.raises(ValueError):
        store.record(viewer, "agent", agent_key("a", "s"), {"rootId": "r", "revision": -1}, now=1, current=_always)


# -- the backend commands ---------------------------------------------------

class _Operator:
    def __init__(self, identity):
        self.local_identity = identity

    def bearer(self, scope):
        return "operator-token"

    def identity(self, scope):
        return self.local_identity

    def invalidate(self):
        return None


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _backend(monkeypatch, tmp_path, *, identity=(_ME, "default"), threads=None, histories=None):
    """A Lens start in local-operator mode on Gateway A; only HTTP is faked."""
    host = SimpleNamespace(storage_dir=tmp_path, storage=SimpleNamespace(get=lambda key, default=None: default))
    backend = NexusBackend(host)
    state = {"gateway": _A, "identity": identity, "now": 1_500}

    async def resolve():
        return state["gateway"], "discovery"

    async def operator_auth(expected_source=None):
        return None

    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    backend._resolve_gateway = resolve
    backend._is_proven_local_gateway = lambda url: url == state["gateway"]
    backend._ensure_local_operator_auth = operator_auth
    backend._ensure_fleet_reader = lambda *args, **kwargs: None
    monkeypatch.setattr(backend_module, "_rail_now_ms", lambda: state["now"])
    backend._control_auth = _Operator(identity)
    backend._control_scope = RecordingAuthScope(gateway=_A, source="discovery",
                                                generation=backend._session_source_generation)
    requests: list[httpx.Request] = []
    listing = threads if threads is not None else [{"name": "Nexus", "members": [_ME, "coordinator"], "lastAt": 1_007}]
    pages = histories if histories is not None else {"Nexus": [_message(index) for index in range(1, 8)]}

    def receive(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        path = request.url.path
        if path == "/api/v1/threads":
            return httpx.Response(200, json=listing)
        for name, rows in pages.items():
            if path == f"/api/v1/threads/{name}/history":
                return httpx.Response(200, json=rows)
        return httpx.Response(404, json={"error": "not found"})

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(receive)
        return _REAL_CLIENT(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    return backend, state, requests


def _seen_thread(backend, name: str, index: int, gateway: str = _A):
    return _run(backend.rail_seen(NexusRailSeenArgs(expectedGatewayUrl=gateway, kind="thread", name=name,
                                                    messageId=f"m_{index:03d}", when=1_000 + index), None))


def _marks(backend, threads=("Nexus",), agents=(), gateway: str = _A) -> list[dict]:
    result = _run(backend.rail_unread(NexusRailUnreadArgs(
        expectedGatewayUrl=gateway, threads=list(threads),
        agents=[{"agentId": agent, "sessionId": session} for agent, session in agents]), None))
    return [{key: value for key, value in mark.items() if value is not None}
            for mark in result.model_dump(by_alias=True)["marks"]]


def test_an_opened_channel_shows_a_true_count_of_what_arrived_since(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    assert _seen_thread(backend, "Nexus", 4).recorded is True
    [mark] = _marks(backend)
    assert {key: mark[key] for key in ("kind", "name", "state", "count")} == {
        "kind": "thread", "name": "Nexus", "state": "unread", "count": 3}


def test_ticket_updates_channel_is_always_quiet_and_never_raises_rail_unread(monkeypatch, tmp_path):
    backend, _state, requests = _backend(
        monkeypatch,
        tmp_path,
        threads=[
            {"name": "Nexus", "members": [], "lastAt": 1_007},
            {"name": "ticket-updates", "members": [], "lastAt": 1_009},
        ],
        histories={
            "Nexus": [_message(index) for index in range(1, 8)],
            "ticket-updates": [_message(index) for index in range(1, 10)],
        },
    )
    assert _seen_thread(backend, "ticket-updates", 1).recorded is True
    requests.clear()
    [mark] = _marks(backend, threads=("ticket-updates",))
    assert mark == {"kind": "thread", "name": "ticket-updates", "state": "read"}
    assert requests == []


def test_read_state_survives_a_restart(monkeypatch, tmp_path):
    first, _state, _requests = _backend(monkeypatch, tmp_path)
    _seen_thread(first, "Nexus", 7)
    restarted, _state, _requests = _backend(monkeypatch, tmp_path)
    assert _marks(restarted)[0]["state"] == "read"
    # Messages that arrived while Lens was closed are unread when it opens.
    later, _state, _requests = _backend(monkeypatch, tmp_path, threads=[{"name": "Nexus", "members": [], "lastAt": 1_009}],
                                        histories={"Nexus": [_message(index) for index in range(1, 10)]})
    assert _marks(later)[0]["count"] == 2


def test_another_operator_or_gateway_never_shares_read_state(monkeypatch, tmp_path):
    mine, _state, _requests = _backend(monkeypatch, tmp_path)
    _seen_thread(mine, "Nexus", 4)
    assert _marks(mine)[0]["count"] == 3
    # Ray, and the same name on Gateway B, start from their own baseline.
    relayer, _state, _requests = _backend(monkeypatch, tmp_path, identity=("Relayer", "default"))
    assert _marks(relayer)[0]["state"] == "read"
    elsewhere, state, _requests = _backend(monkeypatch, tmp_path)
    state["gateway"] = _B
    elsewhere._control_scope = RecordingAuthScope(gateway=_B, source="discovery",
                                                  generation=elsewhere._session_source_generation)
    assert _marks(elsewhere, gateway=_B)[0]["state"] == "read"
    assert _marks(mine)[0]["count"] == 3


def test_an_unproved_operator_sees_no_mark_and_records_nothing(monkeypatch, tmp_path):
    backend, _state, requests = _backend(monkeypatch, tmp_path, identity=None)
    result = _seen_thread(backend, "Nexus", 7)
    assert result.recorded is False
    assert _marks(backend)[0]["state"] == "unknown"
    assert not any("/history" in request.url.path for request in requests)
    # Not even a first sight is recorded for an unproved operator.
    assert not (tmp_path / "rail-read-marks.sqlite3").exists()


def test_a_foreign_gateway_reads_nothing_and_records_nothing(monkeypatch, tmp_path):
    backend, _state, requests = _backend(monkeypatch, tmp_path)
    with pytest.raises(backend_module.PluginCommandError):
        _marks(backend, gateway=_B)
    with pytest.raises(backend_module.PluginCommandError):
        _seen_thread(backend, "Nexus", 7, gateway=_B)
    assert requests == []
    assert ReadMarks(tmp_path).anchors(read_viewer(_A, _ME, "default"), [("thread", thread_key("Nexus"))]) == {}


def test_a_mark_whose_source_moved_during_the_read_is_discarded(monkeypatch, tmp_path):
    backend, state, _requests = _backend(monkeypatch, tmp_path)
    _seen_thread(backend, "Nexus", 4)
    original = backend._read_viewer
    calls = {"n": 0}

    def moving(gateway):
        calls["n"] += 1
        if calls["n"] > 1:
            backend._control_auth.local_identity = ("Relayer", "default")
        return original(gateway)

    backend._read_viewer = moving
    with pytest.raises(backend_module.PluginCommandError, match="changed"):
        _marks(backend)


def test_a_seen_mark_is_dropped_when_the_operator_changes_inside_the_write(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    real_record = ReadMarks.record

    def switch_then_record(self, viewer, kind, conversation, anchor, *, now, current):
        backend._control_auth.local_identity = ("Relayer", "default")
        return real_record(self, viewer, kind, conversation, anchor, now=now, current=current)

    monkeypatch.setattr(ReadMarks, "record", switch_then_record)
    assert _seen_thread(backend, "Nexus", 7).recorded is False
    monkeypatch.setattr(ReadMarks, "record", real_record)
    assert ReadMarks(tmp_path).anchors(read_viewer(_A, _ME, "default"), [("thread", thread_key("Nexus"))]) == {}


def test_an_unchanged_channel_is_not_read_again(monkeypatch, tmp_path):
    backend, _state, requests = _backend(monkeypatch, tmp_path)
    _seen_thread(backend, "Nexus", 4)
    _marks(backend)
    _marks(backend)
    assert sum(1 for request in requests if request.url.path.endswith("/history")) == 1
    # Seeing it again invalidates the mark cache and recomputes from the kept copy
    # without issuing another /history request while lastAt is unchanged.
    _seen_thread(backend, "Nexus", 7)
    assert _marks(backend)[0]["state"] == "read"
    assert sum(1 for request in requests if request.url.path.endswith("/history")) == 1


def test_a_channel_not_on_the_gateway_is_unknown_and_not_read(monkeypatch, tmp_path):
    backend, _state, requests = _backend(monkeypatch, tmp_path)
    assert _marks(backend, threads=("gone",))[0]["state"] == "unknown"
    assert not any(request.url.path.endswith("/history") for request in requests)
    _seen_thread(backend, "gone", 3)
    assert _marks(backend, threads=("gone",))[0]["state"] == "unknown"


def test_a_channel_the_rail_first_learns_of_is_baselined_at_its_newest_message(monkeypatch, tmp_path):
    # Operator's point: notice new messages on channels he has NOT been looking at.
    backend, state, _requests = _backend(monkeypatch, tmp_path)
    assert _marks(backend)[0]["state"] == "read"
    db = sqlite3.connect(tmp_path / "rail-read-marks.sqlite3")
    try:
        assert db.execute("SELECT source, anchor FROM read_marks").fetchall() == [
            ("baseline", json.dumps(_anchor(7), sort_keys=True))]
    finally:
        db.close()
    # Messages that arrive after the baseline are unread, his own are not;
    # the baseline survives a restart.
    later, _state, _requests = _backend(monkeypatch, tmp_path, threads=[{"name": "Nexus", "members": [], "lastAt": 1_010}],
                                        histories={"Nexus": [_message(index) for index in range(1, 9)]
                                                   + [_message(9, _ME), _message(10)]})
    assert _marks(later)[0]["count"] == 2
    # Opening it is a real read and replaces the baseline.
    _seen_thread(later, "Nexus", 10)
    assert _marks(later)[0]["state"] == "read"


def test_a_channel_created_after_the_baseline_is_unread_from_its_first_message(monkeypatch, tmp_path):
    first, state, _requests = _backend(monkeypatch, tmp_path)
    _marks(first)  # the rail's first sight of this operator on this Gateway, at 1_500
    fresh = [_message(600, "coordinator"), _message(601, _ME), _message(602, "recipient")]  # whens 1_600..1_602
    later, later_state, _requests = _backend(monkeypatch, tmp_path,
                                             threads=[{"name": "fresh", "members": [], "lastAt": 1_602}],
                                             histories={"fresh": fresh})
    later_state["now"] = 1_700
    assert _marks(later, threads=("fresh",))[0] == {"kind": "thread", "name": "fresh", "state": "unread", "count": 2}
    # An empty channel learned after the baseline counts its first message too.
    empty, empty_state, _requests = _backend(monkeypatch, tmp_path,
                                             threads=[{"name": "empty", "members": [], "lastAt": None}],
                                             histories={"empty": []})
    assert _marks(empty, threads=("empty",))[0]["state"] == "read"
    grown, _state, _requests = _backend(monkeypatch, tmp_path,
                                        threads=[{"name": "empty", "members": [], "lastAt": 1_800}],
                                        histories={"empty": [_message(800, "coordinator")]})
    assert _marks(grown, threads=("empty",))[0]["count"] == 1


def test_an_unreadable_history_is_unknown_and_records_nothing(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path, histories={})
    assert _marks(backend)[0]["state"] == "unknown"
    assert ReadMarks(tmp_path).anchors(read_viewer(_A, _ME, "default"), [("thread", thread_key("Nexus"))]) == {}
    _seen_thread(backend, "Nexus", 4)
    assert _marks(backend)[0]["state"] == "unknown"
    assert ReadMarks(tmp_path).anchors(read_viewer(_A, _ME, "default"), [("thread", thread_key("Nexus"))]) == {
        thread_key("Nexus"): _anchor(4)}


def test_an_agent_chat_mark_reads_its_exact_saved_history(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    reads = []

    async def transcript(body, *, with_status=None):
        reads.append((body.agent_id, body.session_id, body.expected_gateway_url, body.direction))
        return _page([_hook(3, 0, "text"), _hook(4, 0, "text")], 4)

    backend._gateway_session_transcript = transcript
    seen = _run(backend.rail_seen(NexusRailSeenArgs(expectedGatewayUrl=_A, kind="agent", agentId="a_coordinator",
                                                    sessionId="s_1", rootId="root_1", revision=3), None))
    assert seen.recorded is True
    [mark] = _marks(backend, threads=(), agents=[("a_coordinator", "s_1")])
    assert {key: mark[key] for key in ("kind", "agentId", "sessionId", "state")} == {
        "kind": "agent", "agentId": "a_coordinator", "sessionId": "s_1", "state": "unread"}
    assert "count" not in mark
    assert reads == [("a_coordinator", "s_1", _A, "before")]
    # Another session of the same agent is another chat, baselined at its head.
    assert _marks(backend, threads=(), agents=[("a_coordinator", "s_2")])[0]["state"] == "read"


def test_an_agent_chat_the_rail_first_learns_of_is_baselined_at_its_latest_output(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    pages = [_page([_hook(3, 0, "text")], 3), _page([_hook(3, 0, "text"), _hook(4, 0, "text")], 4)]

    async def transcript(body, *, with_status=None):
        return pages[0]

    backend._gateway_session_transcript = transcript
    assert _marks(backend, threads=(), agents=[("a_coordinator", "s_1")])[0]["state"] == "read"
    pages.pop(0)
    assert _marks(backend, threads=(), agents=[("a_coordinator", "s_1")])[0]["state"] == "unread"
    # A chat with no saved history yet: everything the agent writes is new.
    empty = [{"events": [], "has_before": False, "has_after": False, "head": None}]

    async def fresh(body, *, with_status=None):
        return empty[0]

    backend._gateway_session_transcript = fresh
    assert _marks(backend, threads=(), agents=[("a_new", "s_9")])[0]["state"] == "read"
    empty[0] = _page([_processing(1, "agent.input", "text"), _hook(2, 0, "text")], 2)
    assert _marks(backend, threads=(), agents=[("a_new", "s_9")])[0]["state"] == "unread"


def test_an_unreadable_agent_history_records_no_baseline(monkeypatch, tmp_path):
    backend, _state, _requests = _backend(monkeypatch, tmp_path)

    async def broken(body, *, with_status=None):
        raise RuntimeError("Gateway saved history unavailable")

    backend._gateway_session_transcript = broken
    assert _marks(backend, threads=(), agents=[("a_coordinator", "s_1")])[0]["state"] == "unknown"
    assert ReadMarks(tmp_path).anchors(read_viewer(_A, _ME, "default"),
                                       [("agent", agent_key("a_coordinator", "s_1"))]) == {}


def test_leaving_an_agent_chat_records_the_saved_history_head_it_was_watching(monkeypatch, tmp_path):
    # Saved history lags the live stream: the head read when the operator
    # leaves covers text he was looking at live.
    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    reads = []

    async def transcript(body, *, with_status=None):
        reads.append((body.agent_id, body.session_id, body.expected_gateway_url, body.limit))
        return _page([_hook(3, 0, "text"), _hook(4, 0, "text")], 4)

    backend._gateway_session_transcript = transcript
    _run(backend.rail_seen(NexusRailSeenArgs(expectedGatewayUrl=_A, kind="agent", agentId="a_coordinator",
                                             sessionId="s_1", rootId="root_1", revision=3), None))
    left = _run(backend.rail_seen(NexusRailSeenArgs(expectedGatewayUrl=_A, kind="agent", agentId="a_coordinator",
                                                    sessionId="s_1", atHead=True), None))
    assert left.recorded is True
    assert reads[-1] == ("a_coordinator", "s_1", _A, 1)
    assert _marks(backend, threads=(), agents=[("a_coordinator", "s_1")])[0]["state"] == "read"


def test_the_args_are_bounded():
    with pytest.raises(Exception):
        NexusRailUnreadArgs(expectedGatewayUrl=_A, threads=[f"c{index}" for index in range(65)])
    with pytest.raises(Exception):
        NexusRailUnreadArgs(expectedGatewayUrl=_A, agents=[{"agentId": f"a{index}", "sessionId": "s"} for index in range(33)])
    with pytest.raises(Exception):
        NexusRailSeenArgs(expectedGatewayUrl=_A, kind="thread", name="Nexus")
    with pytest.raises(Exception):
        NexusRailSeenArgs(expectedGatewayUrl=_A, kind="agent", agentId="a", sessionId="s", rootId="r", revision=1,
                          name="Nexus")
    with pytest.raises(Exception):
        NexusRailSeenArgs(expectedGatewayUrl=_A, kind="agent", agentId="a", sessionId="s", rootId="r", revision=1,
                          atHead=True)
    with pytest.raises(Exception):
        NexusRailSeenArgs(expectedGatewayUrl=_A, kind="thread", name="Nexus", messageId="m", when=3, atHead=True)
    assert json.loads(thread_key("a")) == ["thread", "a"]


def test_a_channel_lens_keeps_up_to_date_is_marked_from_its_copy_without_a_read(monkeypatch, tmp_path):
    """an open channel's kept copy already holds the list's latest
    message, so its mark is worked out from the copy, not a history read."""
    from lens_nexus_plugin.channel_history import ChannelHistoryStore, channel_viewer

    backend, _state, requests = _backend(monkeypatch, tmp_path)
    ChannelHistoryStore(tmp_path).reconcile_window(
        channel_viewer(_A, _ME, "default"), "Nexus", [_message(index) for index in range(1, 8)], limit=200)
    _seen_thread(backend, "Nexus", 4)
    [mark] = _marks(backend)
    assert {key: mark[key] for key in ("state", "count")} == {"state": "unread", "count": 3}
    assert sum(1 for request in requests if request.url.path.endswith("/history")) == 0


def test_a_kept_copy_behind_the_channel_list_is_not_trusted(monkeypatch, tmp_path):
    from lens_nexus_plugin.channel_history import ChannelHistoryStore, channel_viewer

    backend, _state, requests = _backend(monkeypatch, tmp_path)
    # The copy stops at message 5; the list says the latest is message 7.
    ChannelHistoryStore(tmp_path).reconcile_window(
        channel_viewer(_A, _ME, "default"), "Nexus", [_message(index) for index in range(1, 6)], limit=200)
    _seen_thread(backend, "Nexus", 4)
    [mark] = _marks(backend)
    assert {key: mark[key] for key in ("state", "count")} == {"state": "unread", "count": 3}
    assert sum(1 for request in requests if request.url.path.endswith("/history")) == 1


def test_rail_unread_batches_thread_topic_subscriptions_once_and_tolerates_subscribe_errors(
    monkeypatch, tmp_path
):
    """Subscribing multiple tracked rail channels must refresh the fleet
    reader once for the batch (not N restarts) and never abort unread marks if
    push subscription raises."""
    threads = [
        {"name": "Alpha", "members": [_ME], "lastAt": 1_007},
        {"name": "Beta", "members": [_ME], "lastAt": 1_007},
        {"name": "Gamma", "members": [_ME], "lastAt": 1_007},
    ]
    histories = {row["name"]: [_message(index) for index in range(1, 8)] for row in threads}
    backend, _state, _requests = _backend(
        monkeypatch, tmp_path, threads=threads, histories=histories
    )
    reader_calls: list[tuple[str, tuple[str, ...]]] = []

    def record_reader(url, _app_handle, topics, _auth=None):
        reader_calls.append((url, tuple(topics)))

    backend._ensure_fleet_reader = record_reader
    for name in ("Alpha", "Beta", "Gamma"):
        assert _seen_thread(backend, name, 4).recorded is True

    marks = _marks(backend, threads=("Alpha", "Beta", "Gamma"))
    assert [m["count"] for m in marks] == [3, 3, 3]
    assert len(reader_calls) == 1
    assert set(reader_calls[0][1]) >= {
        "sys.message.thread.Alpha",
        "sys.message.thread.Beta",
        "sys.message.thread.Gamma",
    }

    def failing_reader(*_args, **_kwargs):
        raise RuntimeError("socket unavailable")

    backend._ensure_fleet_reader = failing_reader
    marks_after_err = _marks(backend, threads=("Alpha", "Beta", "Gamma"))
    assert [m["count"] for m in marks_after_err] == [3, 3, 3]


def test_persisted_unread_cache_survives_restart_with_zero_history_reads(monkeypatch, tmp_path):
    first, _state, req1 = _backend(monkeypatch, tmp_path)
    _seen_thread(first, "Nexus", 4)
    assert _marks(first)[0]["count"] == 3
    assert sum(1 for r in req1 if r.url.path.endswith("/history")) == 1

    # Brand new backend (simulating Lens restart) with unchanged lastAt & anchor:
    # must answer from rail_unread_cache in SQLite with zero /history requests.
    restarted, _state2, req2 = _backend(monkeypatch, tmp_path)
    assert _marks(restarted)[0]["count"] == 3
    assert sum(1 for r in req2 if r.url.path.endswith("/history")) == 0


def test_thread_unread_uses_incremental_after_cursor_when_last_at_advances(monkeypatch, tmp_path):
    from lens_nexus_plugin.channel_history import ChannelHistoryStore, channel_viewer

    seen_after_params: list[str | None] = []
    threads_data = [{"name": "Nexus", "members": [_ME], "lastAt": 1_007}]
    all_messages = [_message(index) for index in range(1, 8)]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/threads":
            return httpx.Response(200, json={"threads": threads_data})
        if request.url.path == "/api/v1/threads/Nexus/history":
            after = request.url.params.get("after")
            seen_after_params.append(after)
            if after:
                # Return only the two new messages strictly after m_007.
                return httpx.Response(200, json={"entries": [_message(8), _message(9)]})
            return httpx.Response(200, json={"entries": all_messages})
        return httpx.Response(404)

    backend, _state, _requests = _backend(monkeypatch, tmp_path)
    # Replace transport with cursor-aware handler.
    orig_client = _REAL_CLIENT

    def _patched_client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return orig_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", _patched_client)
    _seen_thread(backend, "Nexus", 4)
    assert _marks(backend)[0]["count"] == 3
    assert seen_after_params == [None]

    # Advance lastAt on Gateway; backend must pass ?after=<cursor> and merge only delta.
    threads_data[0]["lastAt"] = 1_009
    assert _marks(backend)[0]["count"] == 5
    assert len(seen_after_params) == 2
    assert isinstance(seen_after_params[1], str) and len(seen_after_params[1]) > 0

    kept = ChannelHistoryStore(tmp_path).read(channel_viewer(_A, _ME, "default"), "Nexus", limit=50)
    assert [row["messageId"] for row in kept[-2:]] == ["m_008", "m_009"]


def test_rail_unread_runs_threads_and_agents_concurrently_and_coalesces_thread_list(
    monkeypatch, tmp_path
):
    from lens_nexus_plugin.bridge_models import NexusThreadsArgs

    names = [f"Chan{i}" for i in range(6)]
    agents = [(f"a_agent_{i}", f"s_{i}") for i in range(6)]
    threads_payload = [{"name": n, "members": [_ME], "lastAt": 1_007} for n in names]
    list_calls = 0

    # Hold the first group of reads until peers arrive. A serial implementation
    # cannot release these barriers, regardless of how fast the machine is.
    list_started = asyncio.Event()
    agents_started = asyncio.Event()
    histories_started = asyncio.Event()
    transcripts = []
    histories = []
    active = peak = 0

    async def enter_read(calls, key, ready):
        nonlocal active, peak
        calls.append(key)
        active += 1
        peak = max(peak, active)
        try:
            if len(calls) == 3:
                ready.set()
            await ready.wait()
            if ready is agents_started:
                await list_started.wait()
            await asyncio.sleep(0)
        finally:
            active -= 1

    async def slow_handler(request: httpx.Request) -> httpx.Response:
        nonlocal list_calls
        if request.url.path == "/api/v1/threads":
            list_calls += 1
            list_started.set()
            await agents_started.wait()
            return httpx.Response(200, json={"threads": threads_payload})
        for n in names:
            if request.url.path == f"/api/v1/threads/{n}/history":
                await enter_read(histories, n, histories_started)
                return httpx.Response(200, json={"entries": [_message(index) for index in range(1, 8)]})
        return httpx.Response(404)

    backend, _state, _requests = _backend(monkeypatch, tmp_path, threads=threads_payload)
    orig_client = _REAL_CLIENT

    def _patched_client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(slow_handler)
        return orig_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", _patched_client)

    async def slow_transcript(body, *, with_status=None):
        await enter_read(transcripts, (body.agent_id, body.session_id), agents_started)
        return _page([_hook(3, 0, "text"), _hook(4, 0, "text")], 4)

    backend._gateway_session_transcript = slow_transcript
    for n in names:
        _seen_thread(backend, n, 4)

    async def run_concurrent():
        return await asyncio.gather(
            backend.threads(NexusThreadsArgs(expectedGatewayUrl=_A), None),
            backend.rail_unread(
                NexusRailUnreadArgs(
                    expectedGatewayUrl=_A,
                    threads=names,
                    agents=[{"agentId": a, "sessionId": s} for a, s in agents],
                ),
                None,
            ),
        )

    res_threads, res_unread = _run(asyncio.wait_for(run_concurrent(), timeout=10))
    assert len(res_threads.threads) == 6
    assert len(res_unread.marks) == 12
    # Single-flight coalesced GET /api/v1/threads across concurrent threads() + rail_unread().
    assert list_calls == 1
    assert sorted(transcripts) == sorted(agents)
    assert sorted(histories) == sorted(names)
    assert peak == 3
