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
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.channel_history import channel_viewer
    recording = Recording(6)
    current = True
    identity = ("earl", "default")
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")
    cache_key = channel_viewer(gateway, *identity)

    def backend():
        instance = NexusBackend.__new__(NexusBackend)
        instance._host = SimpleNamespace(storage_dir=tmp_path)
        instance._session_source_generation = "g"
        instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
        instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
        instance._control_auth = SimpleNamespace(identity=lambda _scope: identity if current else None)
        monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

        async def captured(expected):
            assert expected == gateway
            return None, gateway, auth

        monkeypatch.setattr(instance, "_captured_source", captured)
        monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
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
    assert cached["viewer"] == {"gatewayUrl": gateway, "localOperatorName": "earl", "localOperatorProject": "default"}
    # A newly authenticated viewer cannot label an earlier viewer's disk read.
    with monkeypatch.context() as changed:
        async def rotate_viewer(*_args):
            changed.setattr(restarted._control_auth, "identity", lambda _scope: ("earl", "another-project"))
        changed.setattr(restarted, "_check_captured_source", rotate_viewer)
        assert await restarted.session_transcript_cached(args, None) is None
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
    lanes.keep_earlier(store, (cache_key, LANE[1], LANE[2]), earlier, "6:4", lambda: True)
    assert len((await backend().session_transcript_cached(args, None))["events"]) == 9

    recording.root = "new-file"
    replaced = await restarted.session_transcript(held, None)
    assert replaced["mode"] == "replace" and [row["id"] for row in replaced["events"]] == [
        "new-file-7", "new-file-8", "new-file-9"]
    identity = ("other-operator", "default")
    miss = await restarted.session_transcript_cached(args.model_copy(update={"session_id": "other"}), None)
    assert miss["viewer"] == {"gatewayUrl": gateway, "localOperatorName": "other-operator",
                              "localOperatorProject": "default"}
    assert miss["events"] == [] and not miss.get("liveEvents")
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
    held = NexusObserveArgs.model_validate({**args.model_dump(by_alias=True), "ifTailUnchanged": full.tail_revision})
    same = await instance.observe_tail(held, None)
    assert not same.events and same.tail_unchanged and same.tail_agent_seen and same.tail_has_probed_tool
    rows.clear()
    empty = await instance.observe_tail(held, None)
    assert not empty.events and empty.tail_delta and not empty.tail_agent_seen
    assert empty.probed_tool_id == "call-one" and empty.tail_has_probed_tool is False
    assert lanes.LaneHistoryStore(tmp_path).live_snapshot(LANE)[1][0]["tool"]["id"] == "call-one"


def test_live_replay_preserves_position_in_delta_and_after_restart(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    def row(key):
        # Equal times and a reused message ID: only the occurrence and reader order distinguish them.
        return {"id": key, "messageId": "shared", "occurrenceId": key,
                "role": "agent", "when": 1, "text": key}
    earlier, followup, answer, reply = map(row, ["earlier-input", "follow-up", "answer", "new-reply"])
    _, held = lanes.keep_live(store, LANE, [followup, answer], None, current)
    replay = [earlier, followup, answer, reply]
    delta, update = lanes.keep_live(store, LANE, replay, held["tailRevision"], current)
    assert lanes.LaneHistoryStore(tmp_path).live_snapshot(LANE)[1] == replay
    assert delta == [earlier, reply] and update["tailDelta"]
    assert update["tailOrder"] == ["earlier-input", "follow-up", "new-reply"]
    rows, _ = lanes.keep_live(store, LANE, replay + [row("next")], update["tailRevision"], current)
    assert rows == [row("next")]


@pytest.mark.parametrize("older, settled", [("20", False), (0, True), ("boot:9", False)])
def test_older_observation_cannot_rewind_the_copy_or_a_reader(tmp_path, older, settled):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    final = {"id": "reply", "occurrenceId": "same-boot-and-occurrence", "role": "agent", "when": 1,
             "text": "Fully written response", "sourceSeq": "boot:22" if older == "boot:9" else "22", "settled": True}
    partial = {**final, "text": "Fully", "sourceSeq": older, "settled": settled}
    _, held = lanes.keep_live(store, LANE, [final], None, current)
    delta, _ = lanes.keep_live(store, LANE, [partial], held["tailRevision"], current)
    assert not delta
    assert lanes.LaneHistoryStore(tmp_path).live_snapshot(LANE)[1] == [final]
    rows, _ = lanes.keep_live(store, LANE, [partial], None, current)
    assert rows == [final]


def test_complete_tail_repairs_an_old_insertion_order_without_resending_bodies(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    actual = [{"id": key, "role": "agent", "when": 1, "text": key} for key in ("a", "b", "c")]
    current = lambda: True
    store.write(LANE, "live", None, "old-token", [actual[1], actual[2], actual[0]], current)
    rows, update = lanes.keep_live(store, LANE, actual, "old-token", current)
    assert not rows and update["tailOrder"] == ["a", "b", "c"]
    assert store.live_snapshot(LANE)[1] == actual


@pytest.mark.parametrize("disjoint,replay,expected", [("A", "ABC", "ABCD"), ("XA", "ABC", "XABCD")])
def test_partial_observer_replay_joins_disjoint_runs_after_restart(tmp_path, disjoint, replay, expected):
    current = lambda: True
    token = None
    for window in ("BCD", disjoint, replay):
        # Close/reopen between each read; prior witnessed relations must survive.
        store = lanes.LaneHistoryStore(tmp_path)
        rows = [{"id": key, "occurrenceId": key, "role": "agent", "when": 1, "text": key} for key in window]
        previous = token
        delta, metadata = lanes.keep_live(store, LANE, rows, token, current)
        token = metadata["tailRevision"]
    assert [r["id"] for r in store.live_snapshot(LANE)[1]] == list(expected)
    assert delta == [] and metadata["tailOrder"] == list(expected)
    # Another client can still hold the pre-correction token. A repeated
    # observation must send its source order to that reader as well.
    _, replayed = lanes.keep_live(store, LANE, rows, previous, current)
    assert replayed["tailOrder"] == list(expected)
    assert lanes.keep_live(store, LANE, rows, token, current)[1]["tailUnchanged"]


@pytest.mark.parametrize("kind", ["text", "reasoning", "tool_args", "tool_result"])
def test_replayed_blank_opener_keeps_same_sequence_content_on_disk_and_on_the_wire(tmp_path, kind):
    current = lambda: True
    opener = {"id": "occ", "occurrenceId": "occ", "when": 1, "role": "agent", "sourceSeq": 3, "text": ""}
    if kind == "reasoning":
        opener["channel"] = "reasoning"
    if kind.startswith("tool_"):
        opener.update(role="tool", tool={"id": "tool", "name": "Write", "status": "running", "args": "", "result": ""})
        field = "args" if kind == "tool_args" else "result"
        partial = {**opener, "tool": {**opener["tool"], field: "witnessed content"}}
    else:
        partial = {**opener, "text": "witnessed content"}
    partial["sourceSeq"] = "3"

    store = lanes.LaneHistoryStore(tmp_path)
    _, held = lanes.keep_live(store, LANE, [partial], None, current)
    restarted = lanes.LaneHistoryStore(tmp_path)
    delta, replay = lanes.keep_live(restarted, LANE, [opener], held["tailRevision"], current)
    assert not delta
    assert restarted.live_snapshot(LANE)[1] == [partial]
    latest, _ = lanes.keep_live(restarted, LANE, [opener], None, current)
    assert latest == [partial]

    # The following CONTENT at that same sequence still advances the row.
    if kind.startswith("tool_"):
        progress = {**partial, "tool": {**partial["tool"], field: "witnessed content plus more"}}
    else:
        progress = {**partial, "text": "witnessed content plus more"}
    latest, advanced = lanes.keep_live(restarted, LANE, [progress], replay["tailRevision"], current)
    assert latest == [progress]
    assert restarted.live_snapshot(LANE)[1] == [progress]

    # A real, newer observation can replace the held row, including an empty one.
    newer = {**opener, "sourceSeq": 4}
    latest, _ = lanes.keep_live(restarted, LANE, [newer], advanced["tailRevision"], current)
    assert latest == [newer]
    assert restarted.live_snapshot(LANE)[1] == [newer]


def test_live_stream_id_persists_per_lane_and_survives_unchanged_polls(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    row = {"id": "msg-1", "occurrenceId": "msg-1", "role": "agent", "when": 1, "text": "hi"}

    assert store.live_stream_id(LANE) is None
    assert store.save_live_stream_id(LANE, "12", lambda: False) is False
    assert store.live_stream_id(LANE) is None

    # save_live_stream_id works even before keep_live writes any events.
    assert store.save_live_stream_id(LANE, "12", current) is True
    assert store.live_stream_id(LANE) == "12"
    assert store.live_snapshot(LANE) == (store.read(LANE, "live", header=True), [])

    # keep_live preserves stored lastStreamId when last_stream_id=None.
    _, meta = lanes.keep_live(store, LANE, [row], None, current, last_stream_id=None)
    assert store.live_stream_id(LANE) == "12"

    # Unchanged poll updates lastStreamId while keeping tailUnchanged semantics.
    unchanged_rows, same = lanes.keep_live(store, LANE, [row], meta["tailRevision"], current, last_stream_id="19")
    assert unchanged_rows == [] and same == {"tailRevision": meta["tailRevision"], "tailUnchanged": True}
    assert store.live_stream_id(LANE) == "19"

    # Unchanged poll with last_stream_id=None never erases stored lastStreamId.
    unchanged_rows, still_same = lanes.keep_live(store, LANE, [row], meta["tailRevision"], current, last_stream_id=None)
    assert unchanged_rows == [] and still_same == {"tailRevision": meta["tailRevision"], "tailUnchanged": True}
    assert store.live_stream_id(LANE) == "19"

    # Exact-viewer/agent/session isolation & invalid values rejected.
    for foreign in [("viewer2", *LANE[1:]), (LANE[0], "other", LANE[2]), (*LANE[:2], "another")]:
        assert store.live_stream_id(foreign) is None
    for invalid in ("", "   ", "bad\nid", " 19", None, 19):
        assert store.save_live_stream_id(LANE, invalid, current) is False
    assert store.live_stream_id(LANE) == "19"


@pytest.mark.asyncio
async def test_observe_reader_initial_last_stream_id_and_stale_fallback(monkeypatch):
    import json
    from urllib.parse import parse_qs, urlparse
    import aiohttp
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "otto",
        recorder=object(),
        expected_session_id="s_otto",
        expected_agent_id="a_otto",
        initial_last_stream_id="42",
    )
    assert reader.last_stream_id == "42"
    assert parse_qs(urlparse(reader._display_ws_url()).query)["afterId"] == ["42"]

    # Handshake/connect error before any valid message clears stale unconfirmed stream id.
    class _FailClientSession:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        def ws_connect(self, *_args, **_kwargs):
            raise aiohttp.ClientConnectionError("rejected stale cursor")

    monkeypatch.setattr(aiohttp, "ClientSession", _FailClientSession)
    with pytest.raises(aiohttp.ClientConnectionError):
        await reader._run_ws_once()
    assert reader.last_stream_id is None
    fallback_query = parse_qs(urlparse(reader._display_ws_url()).query)
    assert "afterId" not in fallback_query and "historyTurns" in fallback_query

    # Resync frame while unconfirmed also clears stale stream id.
    resync_reader = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "otto",
        recorder=object(),
        expected_session_id="s_otto",
        expected_agent_id="a_otto",
        initial_last_stream_id="55",
    )
    resync_reader._consume_message(json.dumps({"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "stale_cursor"}}))
    assert resync_reader.last_stream_id is None

    # Valid session.bound confirms initial_last_stream_id so disconnect preserves it.
    confirmed = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "otto",
        recorder=object(),
        expected_session_id="s_otto",
        expected_agent_id="a_otto",
        initial_last_stream_id="77",
    )
    confirmed._consume_message(json.dumps({"t": "session.bound", "agentId": "a_otto", "sessionId": "s_otto"}))
    assert confirmed._initial_stream_id_unconfirmed is False
    with pytest.raises(aiohttp.ClientConnectionError):
        await confirmed._run_ws_once()
    assert confirmed.last_stream_id == "77"
    assert parse_qs(urlparse(confirmed._display_ws_url()).query)["afterId"] == ["77"]


@pytest.mark.asyncio
async def test_observe_tail_and_observe_stop_round_trip_resumes_after_id(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from urllib.parse import parse_qs, urlparse
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: LANE[0])
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(
        name="Paul",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        gateway=gateway,
    )
    await instance.observe_tail(args, None)
    reader = instance._observers.lookup(gateway, LANE[1], LANE[2])
    assert reader is not None
    assert "historyTurns" in parse_qs(urlparse(reader._ws_url()).query)

    # Simulate received stream event ID before observe_stop without a second observe_tail.
    reader._last_stream_id = "88"
    await instance.observe_stop(args, None)
    assert instance._observers.lookup(gateway, LANE[1], LANE[2]) is None
    assert lanes.LaneHistoryStore(tmp_path, gateway).live_stream_id(LANE) == "88"

    # Reopen via observe_tail -> seeded with initial_last_stream_id="88" -> uses afterId=88.
    await instance.observe_tail(args, None)
    reopened = instance._observers.lookup(gateway, LANE[1], LANE[2])
    assert reopened is not None and reopened is not reader
    assert reopened.last_stream_id == "88"
    assert parse_qs(urlparse(reopened._ws_url()).query)["afterId"] == ["88"]
    instance._observers.stop_all()
