"""The window hears of a change on this computer directly. Nexus only adds what other computers do."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from lens.bus.bus import LaneBus
from lens.bus.declarations import parse_lanes
from lens.bus.nexus_transport import SqliteConsumerBusTransport, _refused_identity

ITEM = {"type": "object", "properties": {"itemId": {"type": "string"}}, "required": ["itemId"]}
LANE = "lens.board/items"


class Refusing(SqliteConsumerBusTransport):
    """A Nexus that does not take this program for Lens, or takes its time to say anything."""

    reason: str | None = "sdk_missing"
    pause_s = 0.0

    def _refuse(self) -> None:
        if self.pause_s:
            time.sleep(self.pause_s)
        if self.reason:
            raise _refused_identity(self.reason)

    def create_channel(self, *args, **kwargs):
        self._refuse()
        return super().create_channel(*args, **kwargs)

    def receive(self, *args, **kwargs):
        self._refuse()
        return super().receive(*args, **kwargs)


def _bus(tmp_path: Path, transport, **options) -> LaneBus:
    bus = LaneBus(tmp_path / "data", transport=transport, **options)
    bus.registry.register(
        "lens.board",
        parse_lanes("lens.board", [{"name": "items", "kind": "event", "key": "itemId", "types": {"item.changed": ITEM}}]),
        [],
    )
    return bus


def _wait(until, seconds: float = 2.0) -> bool:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if until():
            return True
        time.sleep(0.005)
    return False


def _publish(bus: LaneBus, name: str) -> None:
    bus.publish("lens.board", LANE, "item.changed", {"itemId": name})


CORE = {
    "lens.core/needs-you": ("needs_you.created", {"id": "n1", "type": "action"}),
    "lens.core/controls": ("control.request", {"requestId": "r1"}),
    "lens.core/projects": ("project.changed", {"key": "p1"}),
    "lens.core/comments": (
        "comment.added",
        {"threadId": "t1", "subjectKind": "task", "subjectKey": "T-1", "change": "appended", "entryId": "e1"},
    ),
}


@pytest.fixture
def refusing(tmp_path):
    return Refusing(tmp_path / "nexus" / "bus.db")


@pytest.mark.parametrize("reason,pause_s", [("sdk_missing", 0.0), ("", 3.0)], ids=["refused", "slow"])
def test_the_window_hears_of_a_change_within_a_second_without_nexus(tmp_path, refusing, reason, pause_s):
    refusing.reason, refusing.pause_s = reason or None, pause_s
    bus = _bus(tmp_path, refusing)
    bus.start()
    try:
        seen: list[str] = []
        # Signing up counts too: a window waits for the answer before it shows anything.
        began = time.monotonic()
        bus.subscribe("lens.core", LANE, lambda env: seen.append(env.key), live_only=True)
        _publish(bus, "a")
        assert _wait(lambda: seen == ["a"], 1.0)
        assert time.monotonic() - began < 1.0
        # What Nexus did not get stays for it.
        if reason:
            assert bus.status()["transport"]["outboxPending"] == 1
    finally:
        refusing.pause_s = 0.0
        bus.close()


@pytest.mark.parametrize("lane", sorted(CORE))
def test_every_kind_of_notice_takes_the_direct_way(tmp_path, refusing, lane):
    bus = _bus(tmp_path, refusing)
    decl = bus.registry.lane(lane)
    assert decl is not None and decl.kind == "event"
    event_type, payload = CORE[lane]
    assert event_type in decl.types
    bus.start()
    try:
        seen: list[str] = []
        bus.subscribe("lens.core", lane, lambda env: seen.append(env.type), live_only=True)
        bus.publish("lens.core", lane, event_type, payload)
        assert _wait(lambda: seen == [event_type], 1.0)
    finally:
        bus.close()


def test_nothing_comes_twice_or_out_of_order_when_nexus_answers_too(tmp_path):
    bus = _bus(tmp_path, SqliteConsumerBusTransport(tmp_path / "nexus" / "bus.db"))
    bus.start()
    try:
        one: list[int] = []
        late: list[int] = []
        bus.subscribe("lens.core", LANE, lambda env: one.append(env.seq), live_only=True)
        writers = [threading.Thread(target=lambda n=n: [_publish(bus, f"{n}-{i}") for i in range(40)]) for n in range(4)]
        for writer in writers:
            writer.start()
        _, ack = bus.subscribe("lens.board", LANE, lambda env: late.append(env.seq), live_only=True)
        for writer in writers:
            writer.join()
        assert _wait(lambda: len(one) >= 160)
        assert _wait(lambda: bus.status()["transport"]["outboxPending"] == 0)
        time.sleep(0.3)  # Long enough for what Nexus sends back.
        assert one == list(range(1, 161))
        assert late == list(range(ack["headSeq"] + 1, 161))
    finally:
        bus.close()


def test_a_change_on_another_computer_arrives_without_a_change_here(tmp_path):
    """Nobody waits for the sign-up with Nexus, but it does happen, and soon."""
    shared = SqliteConsumerBusTransport(tmp_path / "nexus" / "bus.db")
    here, there = _bus(tmp_path / "here", shared), _bus(tmp_path / "there", shared, deliver="sync")
    here.start()
    try:
        seen: list[str] = []
        here.subscribe("lens.core", LANE, lambda env: seen.append(env.key), live_only=True)
        time.sleep(0.5)
        _publish(there, "theirs")
        assert _wait(lambda: seen == ["theirs"], 5.0)
    finally:
        here.close()
        there.close()


def test_a_change_on_another_computer_still_arrives(tmp_path):
    shared = SqliteConsumerBusTransport(tmp_path / "nexus" / "bus.db")
    here = _bus(tmp_path / "here", shared, deliver="sync")
    there = _bus(tmp_path / "there", shared, deliver="sync")
    seen: list[str] = []
    here.subscribe("lens.core", LANE, lambda env: seen.append(env.key), live_only=True)
    _publish(here, "mine")
    _publish(there, "theirs")
    here.pump(LANE)
    assert seen == ["mine", "theirs"]
    there.close()
    here.close()


def test_a_handler_may_write_again_and_a_waiting_one_holds_up_nobody(tmp_path, refusing):
    bus = _bus(tmp_path, refusing, deliver="sync")
    seen: list[str] = []

    def again(env):
        seen.append(env.key)
        if env.key == "a":
            _publish(bus, "b")

    bus.subscribe("lens.core", LANE, again, live_only=True)
    _publish(bus, "a")
    assert seen == ["a", "b"]
    bus.close()

    bus = _bus(tmp_path / "second", refusing)
    bus.start()
    release = threading.Event()
    try:
        quick: list[str] = []
        bus.subscribe("lens.core", LANE, lambda env: release.wait(5), live_only=True)
        bus.subscribe("lens.board", LANE, lambda env: quick.append(env.key), live_only=True)
        _publish(bus, "a")
        _publish(bus, "b")
        assert _wait(lambda: quick == ["a", "b"], 1.0)
    finally:
        release.set()
        bus.close()


def test_a_lasting_refusal_is_told_once_and_taken_back(tmp_path, refusing, caplog):
    told: list[str | None] = []
    bus = _bus(tmp_path, refusing, on_identity=told.append)
    bus.start()
    try:
        bus.subscribe("lens.core", LANE, lambda env: None, live_only=True)
        with caplog.at_level("WARNING", logger="lens.bus"):
            for n in range(5):
                _publish(bus, str(n))
                time.sleep(0.05)
            assert _wait(lambda: told == ["sdk_missing"])
        assert sum("transport unavailable" in line for line in caplog.messages) == 1
        refusing.reason = None
        bus._forward_wake.set()
        assert _wait(lambda: told == ["sdk_missing", None], 4.0)
    finally:
        bus.close()


@pytest.mark.parametrize("reason", ["refused", "delegation_missing"])
def test_a_refusal_that_may_settle_is_told_when_it_stays(tmp_path, refusing, monkeypatch, reason):
    from lens.bus import bus as module

    monkeypatch.setattr(module, "IDENTITY_REFUSED_GRACE_S", 0.4)
    refusing.reason = reason
    told: list[str | None] = []
    bus = _bus(tmp_path, refusing, on_identity=told.append)
    bus.start()
    try:
        _publish(bus, "a")
        time.sleep(0.2)
        assert told == []
        assert _wait(lambda: told == [reason], 4.0)
    finally:
        bus.close()


@pytest.mark.parametrize("reason", ["unavailable", "operator_session_locked", "delegation_missing"])
def test_what_may_pass_by_itself_is_not_told(tmp_path, refusing, reason):
    refusing.reason = reason
    told: list[str | None] = []
    bus = _bus(tmp_path, refusing, on_identity=told.append)
    bus.start()
    try:
        _publish(bus, "a")
        assert _wait(lambda: bus.status()["transport"]["connected"] is False)
        time.sleep(0.1)
        assert told == []
    finally:
        bus.close()


def test_the_card_for_the_person_comes_and_goes(monkeypatch):
    from lens import program_identity
    from lens.domains.projects import needs_you

    asked, cleared = [], []
    monkeypatch.setattr(needs_you, "needs_you_request_sync", asked.append)
    monkeypatch.setattr(needs_you, "needs_you_resolve_sync", cleared.append)
    program_identity.tell_identity("sdk_missing")
    program_identity.tell_identity(None)
    assert [card.reason for card in asked] == ["Lens cannot connect to Nexus"]
    assert "sdk_missing" not in asked[0].detail
    assert [card.dedupe_key for card in cleared] == [asked[0].dedupe_key]
