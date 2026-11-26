"""The durable projection is keyed by viewer, agent and session; reads use real opaque cursors."""
import asyncio

import pytest

from lens_nexus_plugin import lane_history as lanes
from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs


LANE = ("viewer", "a_one", "s_one")


class Recording:
    """Gateway cursors pin both the source and the revision seen on the initial read."""

    def __init__(self, count=4):
        self.root = "first-file"
        self.n = count
        self.reads = []

    async def read(self, cursor, limit):
        revision, end = (self.n, self.n) if not cursor else map(int, cursor.split(":"))
        if cursor:
            end -= 1
        indices = list(range(max(1, end - limit + 1), end + 1))
        self.reads.append((cursor, limit, indices))
        events = [{"id": f"{self.root}-{i}", "evidence": {"binding": {"agentId": LANE[1], "sessionId": LANE[2],
                   "gateway": "http://127.0.0.1:4100"}, "nativeVersion": {"fileIdentity": self.root, "branchId": "main"},
                   "entry": {"revision": i, "ordinal": 0, "branch_id": "main"}}}
                  for i in indices]
        def anchor(i):
            return {"row_id": f"{revision}:{i}"}
        return {"events": events, "head": {"root_id": self.root, "revision": revision},
                "has_before": bool(indices and indices[0] > 1), "has_after": end < revision,
                "cursors": {"before": anchor(indices[0]) if indices else None,
                            "after": anchor(indices[-1]) if indices else None}}


@pytest.mark.asyncio
async def test_public_lifecycle_restart_delta_and_earlier(tmp_path, monkeypatch):
    from lens_nexus_plugin.backend import NexusBackend
    recording = Recording(6)
    current = True

    def backend():
        instance = NexusBackend.__new__(NexusBackend)
        instance._session_source_generation = "g"
        store = lanes.LaneHistoryStore(tmp_path)
        async def source(body):
            return store, (LANE[0], body.agent_id, body.session_id), lambda: current, lambda: asyncio.sleep(0)
        monkeypatch.setattr(instance, "_transcript_copy_source", source)
        monkeypatch.setattr(instance, "_gateway_session_transcript",
                            lambda body: recording.read(body.anchor_row_id, body.limit))
        return instance

    args = NexusSessionTranscriptArgs(name="Paul", agentId=LANE[1], sessionId=LANE[2],
                                     expectedGatewayUrl="http://127.0.0.1:4100", syncLatest=True, limit=3)
    first = await backend().session_transcript(args, None)
    assert [r["id"] for r in first["events"]] == ["first-file-4", "first-file-5", "first-file-6"]
    assert first["mode"] == "replace"
    restarted = backend()
    cached = await restarted.session_transcript_cached(args, None)
    assert cached["events"] == first["events"] and len(recording.reads) == 1
    held = args.model_copy(update={"direction": "after", "anchor_row_id": "6:6", "anchor_seq": 6})
    unchanged = await restarted.session_transcript(held, None)
    assert unchanged["mode"] == "append" and not unchanged["events"]
    assert recording.reads[-1] == (None, 1, [6])

    recording.n = 9
    suffix = await restarted.session_transcript(held, None)
    assert suffix["mode"] == "append"
    assert [r["id"] for r in suffix["events"]] == ["first-file-7", "first-file-8", "first-file-9"]
    assert recording.reads[-2:] == [(None, 1, [9]), ("9:9", 2, [7, 8])]
    cached = await restarted.session_transcript_cached(args, None)
    assert cached["cursors"] == {"before": {"row_id": "6:4"}, "after": {"row_id": "9:9"}}
    earlier = await recording.read("6:4", 3)
    store = lanes.LaneHistoryStore(tmp_path)
    lanes.keep_earlier(store, LANE, earlier, "6:4", lambda: True)
    assert len((await backend().session_transcript_cached(args, None))["events"]) == 9

    recording.root = "new-file"
    replaced = await restarted.session_transcript(held, None)
    assert replaced["mode"] == "replace" and [row["id"] for row in replaced["events"]] == [
        "new-file-7", "new-file-8", "new-file-9"]
    assert await restarted.session_transcript_cached(args.model_copy(update={"session_id": "other"}), None) is None
    current = False
    assert await restarted.session_transcript_cached(args, None) is None


def test_observation_tail_row_delta_and_scope(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    first = {"occurrenceId": "one", "role": "agent", "when": 1, "text": "partial"}
    revised = {**first, "text": "complete"}
    second = {**first, "occurrenceId": "two", "text": "next"}
    rows, meta = lanes.keep_live(store, LANE, [first], None, current)
    assert rows == [first]
    rows, same = lanes.keep_live(store, LANE, [first], meta["tailRevision"], current)
    assert rows == [] and same["tailUnchanged"]
    rows, delta = lanes.keep_live(store, LANE, [revised, second], meta["tailRevision"], current)
    assert rows == [revised, second] and delta["tailDelta"]
    rows, next_delta = lanes.keep_live(store, LANE, [second], delta["tailRevision"], current)
    assert rows == [] and next_delta["tailDelta"]
    assert lanes.LaneHistoryStore(tmp_path).live_snapshot(LANE) == (next_delta["tailRevision"], [revised, second])
    for foreign in [("viewer2", *LANE[1:]), (LANE[0], "other", LANE[2]), (*LANE[:2], "another")]:
        assert store.live_snapshot(foreign) is None
    rows, rejected = lanes.keep_live(store, LANE, [], next_delta["tailRevision"], lambda: False)
    assert not rejected and store.live_snapshot(LANE)[0] == next_delta["tailRevision"]
    assert store.path.stat().st_mode & 0o777 == 0o600


def test_cold_copy_limit_retains_a_real_cursor(monkeypatch):
    monkeypatch.setattr(lanes, "MAX_RECORDS", 3)
    source = Recording()
    base = asyncio.run(source.read(None, 3))
    source.n = 5
    delta = asyncio.run(source.read(None, 1))
    kept = lanes.join_pages(lanes.join_pages(None, base, False), delta, True)
    assert kept["events"] == delta["events"]
    assert kept["cursors"]["before"] == delta["cursors"]["before"] and kept["has_before"]


@pytest.mark.asyncio
async def test_single_new_record_and_gap(tmp_path):
    recording = Recording()
    old = lanes.page_header(await recording.read(None, 3))
    recording.reads.clear()
    recording.n = 5
    one, contiguous = await lanes.latest_window(recording.read, old, 3)
    assert contiguous and [r["id"] for r in one["events"]] == ["first-file-5"]
    assert recording.reads == [(None, 1, [5])]

    recording.n = 13
    newest, contiguous = await lanes.latest_window(recording.read, old, 3)
    assert not contiguous and newest["has_before"]
    assert [r["id"] for r in newest["events"]] == ["first-file-11", "first-file-12", "first-file-13"]
    older = await recording.read(lanes.token(newest, "before"), 3)
    assert [r["id"] for r in older["events"]] == ["first-file-8", "first-file-9", "first-file-10"]


@pytest.mark.asyncio
async def test_unproved_viewer_reads_authoritative_history_only(tmp_path, monkeypatch):
    from lens_nexus_plugin.backend import NexusBackend
    from types import SimpleNamespace
    instance = NexusBackend(SimpleNamespace(storage_dir=tmp_path))
    async def captured(_url):
        return None, "http://127.0.0.1:4100", None
    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: True)
    recording = Recording()
    monkeypatch.setattr(instance, "_gateway_session_transcript", lambda body: recording.read(None, body.limit))
    args = NexusSessionTranscriptArgs(name="Paul", agentId=LANE[1], sessionId=LANE[2],
                                      expectedGatewayUrl="http://127.0.0.1:4100", syncLatest=True, limit=3)
    assert await instance.session_transcript_cached(args, None) is None
    assert len((await instance.session_transcript(args, None))["events"]) == 3
    assert not list(tmp_path.iterdir())


def test_inflight_update_cannot_overwrite_newer_snapshot(tmp_path):
    recording = Recording()
    first = lanes.join_pages(None, asyncio.run(recording.read(None, 2)), False)
    recording.n = 5
    newer = lanes.join_pages(None, asyncio.run(recording.read(None, 2)), False)
    store = lanes.LaneHistoryStore(tmp_path)
    store.write(LANE, "saved", None, lanes.page_header(newer), newer, lambda: True)
    assert not store.write(LANE, "saved", None, lanes.page_header(first), first, lambda: True)
    assert store.read(LANE, "saved") == newer


@pytest.mark.asyncio
async def test_current_observer_proof_excludes_restored_tool(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    gateway = "http://127.0.0.1:4100"
    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    rows = [{"id": "tool-one", "role": "tool", "text": "", "when": 1,
             "tool": {"id":"call-one", "name":"read","status":"done"}}]
    reader = SimpleNamespace(tail=lambda: rows, live=True, turn_active=False, queue_snapshot=lambda: None)
    instance._observers = SimpleNamespace(ensure=lambda *_args, **_opts: reader)
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: LANE[0])
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)
    args = NexusObserveArgs(name="Paul", agentId=LANE[1], sessionId=LANE[2],
                            expectedGatewayUrl=gateway, probeToolId="call-one")
    full = await instance.observe_tail(args, None)
    held = args.model_copy(update={"if_tail_unchanged": full.tail_revision})
    same = await instance.observe_tail(held, None)
    assert not same.events and same.tail_unchanged and same.tail_agent_seen and same.tail_has_probed_tool
    rows.clear()
    empty = await instance.observe_tail(held, None)
    assert not empty.events and empty.tail_delta and not empty.tail_agent_seen
    assert empty.probed_tool_id == "call-one" and empty.tail_has_probed_tool is False
    assert lanes.LaneHistoryStore(tmp_path).live_snapshot(LANE)[1][0]["tool"]["id"] == "call-one"
