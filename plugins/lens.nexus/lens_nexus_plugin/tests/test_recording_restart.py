"""Restart continuation never confuses admission with native commit."""
from copy import deepcopy
import asyncio
import hashlib
import json
import threading
from urllib.parse import parse_qs, urlsplit

import pytest

from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.pact import pact_recorder
from lens_nexus_plugin.pact.append_writer import AppendWriter, native_cursor
from .test_observe_recorder import _bound_reader, _opaque_cursor
from .test_pact_append_recorder import EngineProxy, InjectedError, rows


GATEWAY = "http://localhost:19999"
SOURCE = "lens:" + hashlib.sha256(json.dumps(
    [GATEWAY, "agent-exact", "session-exact"], separators=(",", ":")
).encode()).hexdigest()


def receipt(boot="boot-A", seq=40, batch="old", revision=1, ids=None):
    return {"source": SOURCE, "batch_id": batch, "transaction_id": f"tx-{revision}",
            "version": {"file_identity": "a" * 64, "branch_id": "main",
                        "generation": 1, "revision": revision},
            "request_digest": "b" * 64, "checkpoint": _opaque_cursor(boot, seq),
            "row_ids": ids or ["saved"]}


class DeferredCommitRecorder:
    def __init__(self, predecessor=None):
        self.receipt = deepcopy(predecessor or receipt())
        self.pending = None
        self.accept = True
        self.attempts = []
        self.commits = []
        self.failure = None
        self.bindings = []

    def bind_source(self, name, *source):
        assert source == (GATEWAY, "agent-exact", "session-exact")
        self.bindings.append(source)

    def record_batch(self, name, rows, *, cursor):
        self.attempts.append((deepcopy(rows), cursor))
        if not self.accept or self.pending is not None:
            return False
        self.pending = (deepcopy(rows), cursor)
        return True

    def cursor(self, name):
        return self.receipt["checkpoint"]

    def recording_state(self, name):
        if self.failure:
            raise RuntimeError(self.failure)
        return {"ready": self.pending is None, "receipt": deepcopy(self.receipt)}

    def error(self, name):
        return self.failure

    def report_failure(self, name, detail):
        self.failure = detail

    def commit(self):
        batch, cursor = self.pending
        identity = json.loads(__import__("base64").urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        self.receipt = receipt(identity["daemonBootId"], identity["id"],
                               f"cursor:{cursor}", self.receipt["version"]["revision"] + 1,
                               [row["id"] for row in batch])
        self.commits.append(deepcopy(self.pending))
        self.pending = None


def reader_for(recorder):
    reader = _bound_reader(recorder)
    reader._separate_recording = True
    reader._stop = threading.Event()
    connect(reader, "boot-A")
    return reader


def feed(reader, *events):
    for event in events:
        reader._consume_recording_message(json.dumps(event))


def connect(reader, boot):
    query = parse_qs(urlsplit(reader._ws_url()).query)
    feed(reader, {"t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact"},
         {"type": "CUSTOM", "name": "nexus.recording.source", "value": {
             "version": 1, "mode": "retained-agent", "sessionId": "session-exact", "daemonBootId": boot}})
    return query


def mismatch(reader, boot="boot-B", reason="boot_mismatch"):
    feed(reader, {"type": "CUSTOM", "name": "nexus.session.resync", "value": {
        "reason": reason, "daemonBootId": boot, "cursor": _opaque_cursor(boot, 999)}})


def turn(boot="boot-B", seq=1, message="answer"):
    values = [("RUN_STARTED", {}), ("TEXT_MESSAGE_START", {"role": "assistant"}),
              ("TEXT_MESSAGE_CONTENT", {"delta": message}), ("TEXT_MESSAGE_END", {}),
              ("RUN_FINISHED", {})]
    return [{"type": kind, "messageId": message, "streamEventId": seq + (kind == "RUN_FINISHED"),
             "cursor": _opaque_cursor(boot, seq + (kind == "RUN_FINISHED")), "epoch": boot, **extra}
            for kind, extra in values]


def begin(reader):
    mismatch(reader)
    reader._recording_progress()
    assert not reader._recording_stalled
    query = connect(reader, "boot-B")
    assert "after" not in query and "afterId" not in query


def test_restart_preserves_saved_receipt_until_real_gap_commit():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    old = deepcopy(recorder.receipt)
    begin(reader)
    feed(reader, *turn())
    assert not reader._recording_stalled
    assert recorder.receipt == old
    marker = recorder.pending[0][0]["recording_gap"]
    assert marker["previous_boot"] == "boot-A" and marker["new_boot"] == "boot-B"
    assert marker["first_observed_cursor"] == _opaque_cursor("boot-B", 1)
    assert marker["previous_receipt"]["transaction_id"] == old["transaction_id"]
    assert reader._recording_restart is not None
    recorder.commit()
    reader._recording_progress()
    assert reader._recording_restart is None
    assert connect(reader, "boot-B")["after"] == [_opaque_cursor("boot-B", 2)]


def test_drain_completed_fifo_waits_native_commit_not_true_admission():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, *turn("boot-A", 41, "old-1"), *turn("boot-A", 43, "old-2"))
    mismatch(reader)
    reader._recording_progress()
    assert not reader._recording_stalled
    assert reader._recording_restart["previous_receipt"] is None
    assert recorder.pending[0][0]["text"] == "old-1"
    recorder.commit()
    reader._recording_progress()
    assert recorder.pending[0][0]["text"] == "old-2"
    assert reader._recording_restart["previous_receipt"] is None
    recorder.commit()
    reader._recording_progress()
    assert reader._recording_restart["previous_receipt"]["checkpoint"] == _opaque_cursor("boot-A", 44)
    connect(reader, "boot-B")
    feed(reader, *turn())
    assert recorder.pending[0][0]["recording_gap"]["previous_receipt"]["checkpoint"] == _opaque_cursor("boot-A", 44)


@pytest.mark.parametrize("length", [1, 3, 4])
def test_old_partial_witness_survives_ws_url_before_mismatch(length):
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, *turn("boot-A", 41)[:length])
    old_turn = reader._recording_turn
    reader._ws_url()
    assert reader._recording_turn is old_turn
    feed(reader, {"t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact"})
    mismatch(reader)
    assert reader._recording_stalled
    assert recorder.pending is None


@pytest.mark.parametrize("length", [1, 3, 4])
def test_old_partial_survives_same_boot_handshake_without_replay_then_restart(length):
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, *turn("boot-A", 41)[:length])
    connect(reader, "boot-A")  # capability is not proof that old partial replayed
    reader._ws_url()  # connection disappeared before any replay frame
    feed(reader, {"t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact"})
    mismatch(reader)
    assert reader._recording_stalled
    assert recorder.pending is None


def test_old_partial_witness_clears_only_after_covered_same_boot_terminal():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, *turn("boot-A", 41)[:4])
    connect(reader, "boot-A")
    feed(reader, *turn("boot-A", 41))
    recorder.commit()
    begin(reader)
    feed(reader, *turn())
    assert not reader._recording_stalled
    assert recorder.pending[0][0]["recording_gap"]["previous_receipt"]["checkpoint"] == _opaque_cursor("boot-A", 42)


def test_old_partial_cannot_clear_with_terminal_omitting_previous_content():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, *turn("boot-A", 41)[:4])
    connect(reader, "boot-A")
    incomplete = turn("boot-A", 41)
    feed(reader, incomplete[0], incomplete[1], incomplete[3], incomplete[4])
    assert reader._recording_stalled
    assert recorder.pending is None


def test_repeated_reconnect_retains_newly_observed_unfinished_evidence():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    original = turn("boot-A", 41)
    feed(reader, *original[:3])
    connect(reader, "boot-A")
    extra = {**original[2], "delta": " newly observed", "streamEventId": 42,
             "cursor": _opaque_cursor("boot-A", 42)}
    feed(reader, *original[:3], extra)
    connect(reader, "boot-A")
    feed(reader, *original[:4], {**original[4], "streamEventId": 43,
                               "cursor": _opaque_cursor("boot-A", 43)})
    assert reader._recording_stalled
    assert recorder.pending is None


def test_old_socket_closes_before_restart_fifo_drain(monkeypatch):
    from .test_observe_recorder import _RecordingBurstSocket
    from lens_nexus_plugin.projections import observe
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    reader._recording_headers = {}
    reader._recording_protocols = ()
    recorder.accept = False
    order = []
    frames = [
        {"t": "session.bound", "agentId": "agent-exact", "sessionId": "session-exact"},
        {"type": "CUSTOM", "name": "nexus.recording.source", "value": {
            "version": 1, "mode": "retained-agent", "sessionId": "session-exact", "daemonBootId": "boot-A"}},
        *turn("boot-A", 41),
        {"type": "CUSTOM", "name": "nexus.session.resync", "value": {
            "reason": "boot_mismatch", "daemonBootId": "boot-B"}},
    ]
    original = recorder.record_batch
    def record(*args, **kwargs):
        if getattr(reader, "_recording_restart", None) is not None:
            order.append("drain")
            reader._stop.set()
        return original(*args, **kwargs)
    recorder.record_batch = record
    class SocketContext:
        async def __aenter__(self):
            return _RecordingBurstSocket(frames)
        async def __aexit__(self, *args):
            order.append("socket closed")
    class Session:
        def __init__(self, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, *args):
            pass
        def ws_connect(self, *args, **kwargs):
            return SocketContext()
    monkeypatch.setattr(observe.aiohttp, "ClientSession", Session)
    asyncio.run(asyncio.wait_for(reader._run_recording_subscription(), 1))
    assert order == ["socket closed", "drain"]


def test_post_gap_checkpoint_native_read_does_not_block_cancellation():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    feed(reader, *turn())
    recorder.commit()
    reader._recording_progress()
    held = threading.Event()
    release = threading.Event()
    original = recorder.cursor
    def slow(name):
        held.set()
        release.wait(.6)
        return original(name)
    recorder.cursor = slow
    async def scenario():
        started = asyncio.get_running_loop().time()
        task = asyncio.create_task(reader._run_recording_subscription())
        await asyncio.sleep(.02)
        elapsed = asyncio.get_running_loop().time() - started
        reader._stop.set()
        try:
            await asyncio.wait_for(task, .2)
            assert elapsed < .15, "post-gap cursor read blocked the control loop"
            assert held.is_set()
        finally:
            release.set()
    asyncio.run(scenario())


def test_unadmitted_gap_marker_and_anchor_survive_exact_replay():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    recorder.accept = False
    feed(reader, *turn())
    first = deepcopy(reader._pending_record_turns[0])
    connect(reader, "boot-B")
    feed(reader, *turn())
    assert not reader._recording_stalled
    assert list(reader._pending_record_turns) == [first]
    recorder.accept = True
    reader._recording_progress()
    assert recorder.pending == first
    assert all(attempt == first for attempt in recorder.attempts)


def test_reconnect_cannot_admit_frozen_batch_before_anchor_witness():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    recorder.accept = False
    feed(reader, *turn())
    connect(reader, "boot-B")
    recorder.accept = True
    reader._recording_progress()
    assert recorder.pending is None
    feed(reader, turn()[0])
    reader._recording_progress()
    assert recorder.pending is not None


def test_async_reconnect_reads_anchor_even_with_frozen_completed_batch():
    from .test_observe_recorder import _RecordingBurstSocket
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    recorder.accept = False
    feed(reader, *turn())
    connect(reader, "boot-B")
    async def scenario():
        task = asyncio.create_task(reader._receive_recording_messages(_RecordingBurstSocket(turn())))
        try:
            for _ in range(20):
                if not reader._recording_restart["anchor_required"]:
                    break
                await asyncio.sleep(.01)
            assert not reader._recording_restart["anchor_required"]
        finally:
            reader._stop.set()
            await asyncio.wait_for(task, .3)
    asyncio.run(scenario())


@pytest.mark.parametrize("commit_gap", [True, False])
def test_async_frozen_gap_replay_anchor_settles_only_with_native_receipt(commit_gap):
    from .test_observe_recorder import _RecordingBurstSocket
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    recorder.accept = False
    feed(reader, *turn())
    frozen = deepcopy(reader._pending_record_turns[0])
    connect(reader, "boot-B")
    recorder.accept = True

    async def wait_until(predicate):
        async with asyncio.timeout(1):
            while not predicate():
                await asyncio.sleep(.01)

    async def scenario():
        replay = _RecordingBurstSocket(turn())
        receiving = asyncio.create_task(reader._receive_recording_messages(replay))
        successor = None
        try:
            await wait_until(lambda: recorder.pending is not None)
            assert recorder.pending == frozen
            assert replay.consumed == 1, "actual receiver must pause after just RUN_STARTED anchor"
            assert reader._recording_turn.started
            assert reader._recording_restart is not None
            if not commit_gap:
                reader._ws_url()
                assert reader._recording_partial_witness is not None
                assert reader._recording_turn.started
                return
            recorder.commit()
            await asyncio.wait_for(receiving, 1)
            assert reader._recording_restart is None
            assert connect(reader, "boot-B")["after"] == [_opaque_cursor("boot-B", 2)]
            successor = asyncio.create_task(reader._receive_recording_messages(
                _RecordingBurstSocket(turn("boot-B", 3, "next real turn"))))
            await wait_until(lambda: recorder.pending is not None or reader._recording_stalled)
            assert not reader._recording_stalled
            assert recorder.pending[0][0]["text"] == "next real turn"
            assert "recording_gap" not in recorder.pending[0][0]
        finally:
            reader._stop.set()
            receiving.cancel()
            if successor is not None:
                successor.cancel()
            await asyncio.gather(receiving, *([successor] if successor else []), return_exceptions=True)
    asyncio.run(scenario())


def test_matching_gap_receipt_never_discards_unrelated_partial_projection():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    feed(reader, *turn())
    # Real intake is paused here. Inject a violated ownership invariant to
    # prove receipt settlement fails closed instead of clearing unrelated work.
    feed(reader, *turn("boot-B", 3, "unexpected later turn")[:3])
    partial = reader._recording_turn
    recorder.commit()
    reader._recording_progress()
    assert reader._recording_stalled
    assert reader._recording_turn is partial and partial.rows


def test_native_restart_receipt_read_does_not_hold_facade_lock(tmp_path, monkeypatch):
    from types import SimpleNamespace
    held = threading.Event()
    release = threading.Event()
    def native_read(*args, **kwargs):
        held.set()
        assert release.wait(2)
        return receipt()
    monkeypatch.setattr(pact_recorder, "_recorded_receipt", native_read)
    recorder = pact_recorder.PactRecorder(tmp_path)
    recorder.bind_source("organizer", GATEWAY, "agent-exact", "session-exact")
    read = threading.Thread(target=lambda: recorder.recording_state("organizer"))
    read.start()
    assert held.wait(.5)
    other_admitted = threading.Event()
    worker = SimpleNamespace(record_batch=lambda *args, **kwargs: other_admitted.set() or True)
    monkeypatch.setattr(recorder, "_for_session", lambda session: worker)
    other = threading.Thread(target=lambda: recorder.record_batch("other", [{"id": "other", "role": "agent", "text": "other"}]))
    other.start()
    try:
        assert other_admitted.wait(.2), "native receipt I/O held the global facade lock"
    finally:
        release.set()
        read.join()
        other.join()


def test_held_receipt_read_treats_orderly_worker_retirement_as_not_ready(tmp_path, monkeypatch):
    from types import SimpleNamespace
    read_started, release_read = threading.Event(), threading.Event()
    process_exited, release_retirement = threading.Event(), threading.Event()
    alive = [True]
    def native_read(*args, **kwargs):
        read_started.set()
        assert release_read.wait(2)
        return receipt()
    def orderly_stop():
        alive[0] = False
        process_exited.set()
        assert release_retirement.wait(2)
        return True
    monkeypatch.setattr(pact_recorder, "_recorded_receipt", native_read)
    recorder = pact_recorder.PactRecorder(tmp_path)
    recorder._recorders["organizer"] = SimpleNamespace(
        _worker=SimpleNamespace(is_alive=lambda: alive[0]), pending=False,
        last_activity=0, error=lambda session: None, stop=orderly_stop)
    outcomes = []
    def read():
        try:
            outcomes.append(recorder.recording_state("organizer"))
        except Exception as error:
            outcomes.append(error)
    reading = threading.Thread(target=read)
    retiring = threading.Thread(target=lambda: recorder._retire_idle(now=100))
    reading.start()
    assert read_started.wait(.5)
    retiring.start()
    try:
        assert process_exited.wait(.5)
        assert "organizer" in recorder._retiring and "organizer" in recorder._recorders
        release_read.set()
        reading.join(.5)
        assert outcomes == [{"ready": False, "receipt": None}]
    finally:
        release_read.set()
        release_retirement.set()
        reading.join()
        retiring.join()
    assert recorder.error("organizer") is None and "organizer" not in recorder._recorders


@pytest.mark.parametrize("change", ["replaced", "dead", "closed", "source", "failure"])
def test_receipt_read_rechecks_owner_and_failure_fences(tmp_path, monkeypatch, change):
    from types import SimpleNamespace
    recorder = pact_recorder.PactRecorder(tmp_path)
    alive = [True]
    worker = SimpleNamespace(_worker=SimpleNamespace(is_alive=lambda: alive[0]),
                             pending=False, error=lambda session: None)
    recorder._recorders["organizer"] = worker
    def native_read(*args, **kwargs):
        if change == "replaced":
            recorder._recorders["organizer"] = SimpleNamespace(
                _worker=SimpleNamespace(is_alive=lambda: False), pending=False, error=lambda session: None)
        elif change == "dead":
            alive[0] = False
        elif change == "closed":
            recorder._closed = True
        elif change == "source":
            recorder._sources["organizer"] = "another-source"
        else:
            recorder.report_failure("organizer", "quarantined writer")
        return receipt()
    monkeypatch.setattr(pact_recorder, "_recorded_receipt", native_read)
    if change == "replaced":
        assert recorder.recording_state("organizer") == {"ready": False, "receipt": None}
    else:
        reason = {"dead": "exited", "closed": "stopped", "source": "source changed", "failure": "quarantined"}[change]
        with pytest.raises(RuntimeError, match=reason):
            recorder.recording_state("organizer")


def test_slow_native_receipt_does_not_block_recording_cancellation_or_controls():
    held = threading.Event()
    release = threading.Event()
    recorder = DeferredCommitRecorder()
    original = recorder.recording_state
    def slow(name):
        held.set()
        release.wait(.6)
        return original(name)
    recorder.recording_state = slow
    reader = reader_for(recorder)
    mismatch(reader)
    async def scenario():
        task = asyncio.create_task(reader._run_recording_subscription())
        started = asyncio.get_running_loop().time()
        await asyncio.sleep(.02)
        elapsed = asyncio.get_running_loop().time() - started
        reader._stop.set()
        try:
            await asyncio.wait_for(task, .2)
            assert elapsed < .15, "native read blocked the shared control event loop"
            assert held.is_set()
        finally:
            release.set()
    asyncio.run(scenario())


def test_restart_anchor_ignores_non_recording_custom_frames():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    feed(reader, {"type": "CUSTOM", "name": "unrelated.notice", "cursor": _opaque_cursor("boot-B", 999), "epoch": "boot-B"})
    feed(reader, *turn())
    assert recorder.pending[0][0]["recording_gap"]["first_observed_cursor"] == _opaque_cursor("boot-B", 1)


@pytest.mark.parametrize("foreign", ["sessionId", "agentId"])
def test_foreign_resync_cannot_authorize_boot_transition(foreign):
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, {"type": "CUSTOM", "name": "nexus.session.resync", "value": {
        "reason": "boot_mismatch", "daemonBootId": "boot-B", foreign: "foreign"}})
    assert reader._recording_stalled
    assert getattr(reader, "_recording_restart", None) is None


def test_confirmed_new_capability_requires_fresh_reconnect_and_reconfirmation():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    connect(reader, "boot-B")
    assert not reader._recording_stalled and not reader._recording_source_ready
    reader._recording_progress()
    assert "after" not in connect(reader, "boot-B")
    feed(reader, *turn())
    assert recorder.pending[0][0]["recording_gap"]["new_boot"] == "boot-B"


def test_real_recorder_restart_keeps_file_and_saved_rows(tmp_path):
    import pactree
    path = tmp_path / "organizer" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    first = AppendWriter(path, source=SOURCE)
    old = first.append("old", rows("saved"), _opaque_cursor("boot-A", 40))
    first.close()
    recorder = pact_recorder.PactRecorder(tmp_path)
    try:
        reader = reader_for(recorder)
        begin(reader)
        feed(reader, *turn())
        recorder.flush(timeout=5)
        reader._recording_progress()
        assert reader._recording_restart is None and not reader._recording_stalled
        committed = native_cursor(path, source=SOURCE)
        assert committed["version"]["file_identity"] == old["version"]["file_identity"]
        with pactree.open_handle(path) as handle:
            page = handle.stream(mode="message_surface", direction="before", limit=10)
        assert len(page["rows"]) == 2
        assert page["rows"][0]["payload"]["children"][0]["content"] == "hello"
        assert page["rows"][1]["payload"]["children"][0]["content"] == "answer"
        assert page["rows"][1]["payload"]["aux"]["recording_gap"]["previous_receipt"]["request_digest"] == old["request_digest"]
    finally:
        recorder.stop()


@pytest.mark.parametrize("mode", ["missing-anchor", "changed-anchor", "second-boot"])
def test_uncommitted_gap_cannot_rebase_anchor_or_boot(mode):
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    begin(reader)
    feed(reader, *turn()[:3])
    connect(reader, "boot-C" if mode == "second-boot" else "boot-B")
    feed(reader, *(turn(seq=3) if mode == "missing-anchor" else turn(message="different")))
    assert reader._recording_stalled
    assert recorder.pending is None


@pytest.mark.parametrize("reason", ["stale_cursor", "ahead_cursor", "empty_ring", "malformed_cursor"])
def test_only_boot_mismatch_enters_transition(reason):
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    mismatch(reader, reason=reason)
    assert reader._recording_stalled


def test_gap_native_append_reopen_and_old_retry_after_later_batch(tmp_path):
    from lens_nexus_plugin.pact.recording_gap import receipt_identity
    writer = AppendWriter(tmp_path / "session.pact", source=SOURCE)
    old = writer.append("old", rows("saved"), _opaque_cursor("boot-A", 40))
    marker = {"schema": "lens.recording.gap.v1", "reason": "boot_mismatch",
              "previous_boot": "boot-A", "new_boot": "boot-B",
              "previous_receipt": receipt_identity(old),
              "first_observed_cursor": _opaque_cursor("boot-B", 1)}
    batch = rows("new")
    batch[0]["aux"]["recording_gap"] = marker
    gap = writer.append("gap", batch, _opaque_cursor("boot-B", 2))
    writer.append("later", rows("later"), _opaque_cursor("boot-B", 4))
    writer.close()
    reopened = AppendWriter(tmp_path / "session.pact", source=SOURCE)
    assert reopened.append("gap", batch, _opaque_cursor("boot-B", 2)) == gap
    reopened.close()
    import pactree
    with pactree.open_handle(tmp_path / "session.pact") as handle:
        page = handle.stream(mode="message_surface", direction="before", limit=10)
    assert page["rows"][1]["payload"]["aux"]["recording_gap"] == marker


def test_gap_fences_same_checkpoint_interloper(tmp_path):
    from lens_nexus_plugin.pact.recording_gap import receipt_identity
    writer = AppendWriter(tmp_path / "session.pact", source=SOURCE)
    old = writer.append("old", rows("saved"), _opaque_cursor("boot-A", 40))
    writer.append("interloper", rows("other"), old["checkpoint"])
    batch = rows("new")
    batch[0]["aux"]["recording_gap"] = {"schema": "lens.recording.gap.v1", "reason": "boot_mismatch",
        "previous_boot": "boot-A", "new_boot": "boot-B", "previous_receipt": receipt_identity(old),
        "first_observed_cursor": _opaque_cursor("boot-B", 1)}
    with pytest.raises(Exception, match="predecessor"):
        writer.append("gap", batch, _opaque_cursor("boot-B", 2))
    writer.close()


@pytest.mark.parametrize("committed", [False, True])
def test_gap_native_lost_ack_exact_retry_preserves_marker(tmp_path, committed):
    from lens_nexus_plugin.pact.recording_gap import receipt_identity
    path = tmp_path / "session.pact"
    first = AppendWriter(path, source=SOURCE)
    old = first.append("old", rows("saved"), _opaque_cursor("boot-A", 40))
    first.close()
    def fault(native, request, count):
        if count == 1:
            if committed:
                native.append_batch(request)
            raise InjectedError("outcome_unknown")
    engine = EngineProxy(fault=fault)
    batch = rows("new")
    batch[0]["aux"]["recording_gap"] = {"schema": "lens.recording.gap.v1", "reason": "boot_mismatch",
        "previous_boot": "boot-A", "new_boot": "boot-B", "previous_receipt": receipt_identity(old),
        "first_observed_cursor": _opaque_cursor("boot-B", 1)}
    writer = AppendWriter(path, engine=engine, source=SOURCE)
    result = writer.append("gap", batch, _opaque_cursor("boot-B", 2))
    writer.close()
    assert native_cursor(path, source=SOURCE) == result
    assert len(engine.requests) == 2
    assert {key: value for key, value in engine.requests[0].items() if key != "expected"} == {
        key: value for key, value in engine.requests[1].items() if key != "expected"}


def test_native_row_lowering_preserves_only_validated_gap(tmp_path):
    from lens_nexus_plugin.pact.recording_gap import receipt_identity
    marker = {"schema": "lens.recording.gap.v1", "reason": "boot_mismatch",
        "previous_boot": "boot-A", "new_boot": "boot-B", "previous_receipt": receipt_identity(receipt()),
        "first_observed_cursor": _opaque_cursor("boot-B", 1)}
    row = {"id": "new", "role": "agent", "text": "unchanged answer", "recording_gap": marker}
    lowered = pact_recorder._native_message(None, row, turn_key="new-turn")
    assert lowered["aux"]["recording_gap"] == marker
    assert lowered["parts"][0]["content"] == "unchanged answer"
    marker["new_boot"] = "forged"
    assert lowered["aux"]["recording_gap"]["new_boot"] == "boot-B"
    with pytest.raises(ValueError):
        pact_recorder._native_message(None, row, turn_key="new-turn")


def test_compact_receipt_identity_bounds_500_rows_and_is_order_sensitive():
    from lens_nexus_plugin.pact.recording_gap import receipt_identity, validate_recording_gap
    native = receipt(ids=[f"row-{number}-" + "z" * 3000 for number in range(500)])
    identity = receipt_identity(native)
    assert len(json.dumps(identity)) < 2000 and identity["row_count"] == 500
    native["row_ids"].reverse()
    assert receipt_identity(native) != identity
    marker = {"schema": "lens.recording.gap.v1", "reason": "boot_mismatch",
        "previous_boot": "boot-A", "new_boot": "boot-B", "previous_receipt": identity,
        "first_observed_cursor": _opaque_cursor("boot-B", 1)}
    assert validate_recording_gap(marker) == marker
    marker["previous_receipt"]["version"]["revision"] = True
    with pytest.raises(ValueError):
        validate_recording_gap(marker)


def test_failed_old_worker_cannot_be_replaced_by_restart():
    recorder = DeferredCommitRecorder()
    reader = reader_for(recorder)
    feed(reader, *turn("boot-A", 41))
    mismatch(reader)
    recorder.failure = "native failed"
    reader._recording_progress()
    assert reader._recording_stalled
    assert recorder.pending is not None


def test_cancellation_stays_responsive_while_old_native_commit_pending():
    async def scenario():
        recorder = DeferredCommitRecorder()
        reader = reader_for(recorder)
        feed(reader, *turn("boot-A", 41))
        mismatch(reader)
        task = asyncio.create_task(reader._run_recording_subscription())
        await asyncio.sleep(.01)
        reader._stop.set()
        await asyncio.wait_for(task, .2)
        assert recorder.pending is not None and recorder.failure is None
    asyncio.run(scenario())


def test_recorder_lane_readiness_is_read_only_and_failure_sensitive(tmp_path):
    recorder = pact_recorder.PactRecorder(tmp_path)
    recorder.bind_source("organizer", GATEWAY, "agent-exact", "session-exact")
    assert recorder.recording_state("organizer") == {"ready": True, "receipt": None}
    assert recorder._recorders == {} and not list(tmp_path.iterdir())
    recorder.report_failure("organizer", "failed writer")
    with pytest.raises(RuntimeError, match="failed writer"):
        recorder.recording_state("organizer")
    assert recorder.recording_state("other") == {"ready": True, "receipt": None}
