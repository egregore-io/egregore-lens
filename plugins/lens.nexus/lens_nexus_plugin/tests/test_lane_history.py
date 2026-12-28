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
    identity = ("overseer", "default")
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
        monkeypatch.setattr(instance, "_has_explicit_credentials", lambda *_args: False)

        async def captured(expected):
            assert expected == gateway
            return None, gateway, auth

        monkeypatch.setattr(instance, "_captured_source", captured)
        monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
        monkeypatch.setattr(instance, "_gateway_session_transcript",
                            lambda body: recording.read(body.anchor_row_id, body.limit))
        return instance

    args = NexusSessionTranscriptArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2],
                                     expectedGatewayUrl="http://127.0.0.1:4100", syncLatest=True, limit=3)
    initial_backend = backend()
    first = await initial_backend.session_transcript(args, None)
    assert [r["id"] for r in first["events"]] == ["first-file-4", "first-file-5", "first-file-6"]
    assert first["mode"] == "replace"
    await initial_backend.flush_lane_mirrors()
    restarted = backend()
    cached = await restarted.session_transcript_cached(args, None)
    assert cached["events"] == first["events"] and len(recording.reads) == 1
    assert cached["viewer"] == {"gatewayUrl": gateway, "localOperatorName": "overseer", "localOperatorProject": "default"}
    # A newly authenticated viewer cannot label an earlier viewer's disk read.
    with monkeypatch.context() as changed:
        async def rotate_viewer(*_args):
            changed.setattr(restarted._control_auth, "identity", lambda _scope: ("overseer", "another-project"))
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
    # after the probe, one full page reaches the copy's last row (6).
    assert recording.reads[-2:] == [(None, 1, [9]), ("9:9", 3, [6, 7, 8])]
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
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda *_args: True)
    recording = Recording()
    monkeypatch.setattr(instance, "_gateway_session_transcript", lambda body: recording.read(None, body.limit))
    args = NexusSessionTranscriptArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2],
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
    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2],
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


def _boot_cursor(boot: str, seq: int) -> str:
    import base64
    import json

    raw = json.dumps(
        {"v": 1, "daemonBootId": boot, "id": seq}, separators=(",", ":")
    ).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def test_live_stream_id_persists_per_lane_and_survives_unchanged_polls(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    row = {"id": "msg-1", "occurrenceId": "msg-1", "role": "agent", "when": 1, "text": "hi"}
    c12 = _boot_cursor("boot-1", 12)
    c19 = _boot_cursor("boot-1", 19)
    c25 = _boot_cursor("boot-1", 25)

    assert not hasattr(store, "save_live_stream_id")
    assert store.live_stream_id(LANE) is None

    # Bare numeric stream IDs are never persisted across cold opens.
    lanes.keep_live(store, LANE, [row], None, current, last_stream_id="12")
    assert store.live_stream_id(LANE) is None

    # A boot-scoped opaque checkpoint is persisted together with the rows captured at that snapshot.
    _, meta = lanes.keep_live(store, LANE, [row], None, current, last_stream_id=c12)
    assert store.live_stream_id(LANE) == c12
    assert store.live_snapshot(LANE) == (meta["tailRevision"], [row])

    # Unchanged poll with matching snapshot updates lastStreamId while keeping tailUnchanged semantics.
    unchanged_rows, same = lanes.keep_live(store, LANE, [row], meta["tailRevision"], current, last_stream_id=c19)
    assert unchanged_rows == [] and same == {"tailRevision": meta["tailRevision"], "tailUnchanged": True}
    assert store.live_stream_id(LANE) == c19

    # Unchanged poll with last_stream_id=None (not cleared) never erases stored lastStreamId.
    unchanged_rows, still_same = lanes.keep_live(store, LANE, [row], meta["tailRevision"], current, last_stream_id=None)
    assert unchanged_rows == [] and still_same == {"tailRevision": meta["tailRevision"], "tailUnchanged": True}
    assert store.live_stream_id(LANE) == c19

    # clear_stream_id=True retires the stored cursor without dropping cached rows.
    unchanged_rows, cleared = lanes.keep_live(
        store, LANE, [row], meta["tailRevision"], current, last_stream_id=None, clear_stream_id=True
    )
    assert unchanged_rows == [] and cleared == {"tailRevision": meta["tailRevision"], "tailUnchanged": True}
    assert store.live_stream_id(LANE) is None
    assert store.live_snapshot(LANE) == (meta["tailRevision"], [row])

    # Exact-viewer/agent/session isolation & invalid/numeric stream IDs ignored.
    lanes.keep_live(store, LANE, [row], None, current, last_stream_id=c25)
    for foreign in [("viewer2", *LANE[1:]), (LANE[0], "other", LANE[2]), (*LANE[:2], "another")]:
        assert store.live_stream_id(foreign) is None
    for invalid in ("", "   ", "42", "bad\nid", " 19", None, 19):
        lanes.keep_live(store, LANE, [row], meta["tailRevision"], current, last_stream_id=invalid)
    assert store.live_stream_id(LANE) == c25


@pytest.mark.asyncio
async def test_observe_reader_bound_resync_sequence_retires_rejected_cursor_across_reopen(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from urllib.parse import parse_qs, urlparse
    import aiohttp
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    c42 = _boot_cursor("boot-1", 42)
    c77 = _boot_cursor("boot-1", 77)
    c78 = _boot_cursor("boot-1", 78)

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

    # 1. bound -> queue.snapshot -> nexus.session.resync -> close MUST clear the seed and fall back to historyTurns.
    reader = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "organizer",
        recorder=object(),
        expected_session_id="s_organizer",
        expected_agent_id="a_organizer",
        initial_last_stream_id=c42,
    )
    # Seed is used only on the handshake `after` param, never exported as a committed checkpoint.
    assert parse_qs(urlparse(reader._display_ws_url()).query)["after"] == [c42]
    assert "afterId" not in parse_qs(urlparse(reader._display_ws_url()).query)
    assert reader.last_stream_id is None
    reader._consume_message(json.dumps({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"}))
    assert reader._initial_stream_id_unconfirmed is True
    reader._consume_message(
        json.dumps({
            "t": "queue.snapshot",
            "target": "organizer",
            "sessionId": "s_organizer",
            "turnActive": False,
            "steerCapability": "none",
            "seq": 1,
            "revision": 1,
            "commands": [],
        })
    )
    assert reader._initial_stream_id_unconfirmed is True
    reader._consume_message(
        json.dumps({"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "stale_cursor"}})
    )
    assert reader.last_stream_id is None
    assert reader._stream_id_cleared is True
    # Simulate socket close/error after resync: reconnect URL has no after/afterId and falls back to historyTurns.
    with pytest.raises(aiohttp.ClientConnectionError):
        await reader._run_ws_once()
    fallback_query = parse_qs(urlparse(reader._display_ws_url()).query)
    assert "after" not in fallback_query and "afterId" not in fallback_query and "historyTurns" in fallback_query

    # 2. Only a completed stream item commits and advances the checkpoint across disconnect.
    confirmed = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "organizer",
        recorder=object(),
        expected_session_id="s_organizer",
        expected_agent_id="a_organizer",
        initial_last_stream_id=c77,
    )
    confirmed._consume_message(json.dumps({"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"}))
    assert confirmed._initial_stream_id_unconfirmed is True
    confirmed._consume_message(
        json.dumps({
            "type": "TEXT_MESSAGE_START",
            "messageId": "m-78",
            "role": "assistant",
            "timestamp": 10,
            "streamEventId": 78,
            "cursor": c78,
        })
    )
    # Mid-item START must NOT commit c78 yet.
    assert confirmed.last_stream_id is None
    assert parse_qs(urlparse(confirmed._display_ws_url()).query)["after"] == [c77]
    confirmed._consume_message(
        json.dumps({
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": "m-78",
            "delta": "complete text",
            "timestamp": 11,
            "streamEventId": 78,
            "cursor": c78,
        })
    )
    assert confirmed.last_stream_id is None
    confirmed._consume_message(
        json.dumps({"type": "TEXT_MESSAGE_END", "messageId": "m-78", "timestamp": 12})
    )
    assert confirmed._initial_stream_id_unconfirmed is False
    assert confirmed.last_stream_id == c78
    with pytest.raises(aiohttp.ClientConnectionError):
        await confirmed._run_ws_once()
    assert confirmed.last_stream_id == c78
    assert parse_qs(urlparse(confirmed._display_ws_url()).query)["after"] == [c78]

    # 3. Cold reopen after SQLite persistence of a rejected checkpoint also clears after from disk.
    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    viewer = channel_viewer(gateway, *identity)
    lane = (viewer, LANE[1], LANE[2])
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lanes.keep_live(
        store,
        lane,
        [{"id": "old-row", "occurrenceId": "old-row", "role": "agent", "when": 1, "text": "stale tail"}],
        None,
        lambda: True,
        last_stream_id=c42,
    )
    assert store.live_stream_id(lane) == c42

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(
        name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway,
    )
    await instance.observe_tail(args, None)
    first_reader = instance._observers.lookup(gateway, LANE[1], LANE[2])
    assert parse_qs(urlparse(first_reader._ws_url()).query)["after"] == [c42]
    assert first_reader.last_stream_id is None
    first_reader._consume_message(json.dumps({"t": "session.bound", "agentId": LANE[1], "sessionId": LANE[2]}))
    first_reader._consume_message(
        json.dumps({"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "stale_cursor"}})
    )
    await instance.observe_tail(args, None)
    assert store.live_stream_id(lane) is None
    await instance.observe_stop(args, None)

    # Cold reopen reads SQLite and falls back to bounded historyTurns (no after/afterId).
    reopened_backend = NexusBackend.__new__(NexusBackend)
    reopened_backend._host = SimpleNamespace(storage_dir=tmp_path)
    reopened_backend._session_source_generation = "epoch"
    reopened_backend._observers = ObserveRegistry()
    monkeypatch.setattr(reopened_backend, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(reopened_backend, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(reopened_backend, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(reopened_backend, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(reopened_backend, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(reopened_backend, "_bind_session_stream_emitter", lambda _handle: None)

    await reopened_backend.observe_tail(args, None)
    cold_reader = reopened_backend._observers.lookup(gateway, LANE[1], LANE[2])
    cold_query = parse_qs(urlparse(cold_reader._ws_url()).query)
    assert "after" not in cold_query and "afterId" not in cold_query and "historyTurns" in cold_query
    reopened_backend._observers.stop_all()


@pytest.mark.asyncio
async def test_parked_observer_reply_eviction_and_reopen_preserves_rows_with_cursor(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from urllib.parse import parse_qs, urlparse
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    viewer = channel_viewer(gateway, *identity)
    auth = NexusAuth(gateway=gateway, bearer="tok-a")
    c88 = _boot_cursor("boot-1", 88)

    def make_backend():
        instance = NexusBackend.__new__(NexusBackend)
        instance._host = SimpleNamespace(storage_dir=tmp_path)
        instance._session_source_generation = "epoch"
        instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
        instance._control_scope = SimpleNamespace(gateway=gateway, generation="epoch")
        instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
        instance._observers = ObserveRegistry()
        session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
        monkeypatch.setattr(instance, "_has_explicit_credentials", lambda *_args: False)
        monkeypatch.setattr(instance, "_captured_source", lambda _url: asyncio.sleep(0, result=(None, gateway, auth)))
        monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
        monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: auth.bearer)
        monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
        monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
        monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)
        return instance

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    instance = make_backend()
    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway)
    await instance.observe_tail(args, None)
    parked = instance._observers.lookup(gateway, LANE[1], LANE[2])

    # Agent replies while observer is parked; saved Gateway history is delayed and does not have it yet.
    parked._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-parked", "role": "assistant", "timestamp": 100, "streamEventId": 88, "cursor": c88,
    }))
    parked._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-parked", "delta": "Parked reply text", "timestamp": 101, "streamEventId": 88, "cursor": c88,
    }))
    parked._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-parked", "timestamp": 102,
    }))
    await instance.observe_stop(args, None)
    assert instance._observers.lookup(gateway, LANE[1], LANE[2]) is None

    # Reopen on a fresh backend while Gateway saved history is delayed (empty): cached reply + opaque `after=c88` both survive.
    reopened = make_backend()
    tx_args = NexusSessionTranscriptArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway)
    cached = await reopened.session_transcript_cached(tx_args, None)
    assert cached is not None and [row["text"] for row in cached["liveEvents"]] == ["Parked reply text"]

    await reopened.observe_tail(args, None)
    cached_after = await reopened.session_transcript_cached(tx_args, None)
    assert cached_after is not None and [row["text"] for row in cached_after["liveEvents"]] == ["Parked reply text"]
    reader2 = reopened._observers.lookup(gateway, LANE[1], LANE[2])
    assert reader2 is not None and reader2 is not parked
    assert reader2.last_stream_id is None  # tentative seed not exported before live confirmation
    assert parse_qs(urlparse(reader2._ws_url()).query)["after"] == [c88]
    reopened._observers.stop_all()


@pytest.mark.asyncio
async def test_concurrent_frame_after_atomic_snapshot_is_not_skipped_on_reopen(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from urllib.parse import parse_qs, urlparse
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    viewer = channel_viewer(gateway, "overseer", "default")
    lane = (viewer, LANE[1], LANE[2])
    c1 = _boot_cursor("boot-1", 1)
    c2 = _boot_cursor("boot-1", 2)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway)
    await instance.observe_tail(args, None)
    reader = instance._observers.lookup(gateway, LANE[1], LANE[2])
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-1", "role": "assistant", "timestamp": 100, "streamEventId": 1, "cursor": c1,
    }))
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-1", "delta": "first", "timestamp": 101, "streamEventId": 1, "cursor": c1,
    }))
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-1", "timestamp": 101,
    }))

    entered = asyncio.Event()
    release = asyncio.Event()
    real_to_thread = asyncio.to_thread

    async def paused_to_thread(fn, *fargs, **fkwargs):
        if fn is lanes.keep_live:
            entered.set()
            await release.wait()
        return await real_to_thread(fn, *fargs, **fkwargs)

    monkeypatch.setattr(asyncio, "to_thread", paused_to_thread)
    pending_tail = asyncio.create_task(instance.observe_tail(args, None))
    await asyncio.wait_for(entered.wait(), 1)

    # Frame #2 arrives AFTER tail_with_stream_id() captured frame #1 and BEFORE keep_live persists.
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-2", "role": "assistant", "timestamp": 102, "streamEventId": 2, "cursor": c2,
    }))
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-2", "delta": "second", "timestamp": 103, "streamEventId": 2, "cursor": c2,
    }))
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-2", "timestamp": 103,
    }))
    assert reader.last_stream_id == c2

    release.set()
    await pending_tail

    # SQLite must record frame #1's opaque cursor (c1), never c2, so reopen resumes after c1 and receives c2.
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    assert store.live_stream_id(lane) == c1
    assert [row["text"] for row in store.live_snapshot(lane)[1]] == ["first"]
    instance._observers.stop_all()

    instance._observers = ObserveRegistry()
    monkeypatch.setattr(asyncio, "to_thread", real_to_thread)
    await instance.observe_tail(args, None)
    reopened = instance._observers.lookup(gateway, LANE[1], LANE[2])
    assert parse_qs(urlparse(reopened._ws_url()).query)["after"] == [c1]
    instance._observers.stop_all()


@pytest.mark.asyncio
async def test_deferred_read_fences_retired_credentials_before_ensure_and_interrupt(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend, PluginCommandError
    from lens_nexus_plugin.bridge_models import NexusInterruptArgs, NexusObserveArgs
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    for op in ("observe_tail", "interrupt"):
        instance = NexusBackend.__new__(NexusBackend)
        instance._host = SimpleNamespace(storage_dir=tmp_path)
        instance._session_source_generation = "gen-A"
        instance._observers = ObserveRegistry()
        session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="gen-A"))
        state = {"bearer": "tok-A", "viewer": "viewer-A"}

        monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
        monkeypatch.setattr(instance, "_resolve_gateway", lambda: asyncio.sleep(0, result=(gateway, "test")))
        monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: state["bearer"])
        monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
        monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: state["viewer"])
        monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

        entered = asyncio.Event()
        release = asyncio.Event()

        async def paused_cache(_url, _agent_id, _session_id, _node=None):
            entered.set()
            await release.wait()
            return "11"

        monkeypatch.setattr(instance, "_cached_live_stream_id", paused_cache)

        if op == "observe_tail":
            task = asyncio.create_task(
                instance.observe_tail(
                    NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway),
                    None,
                )
            )
        else:
            task = asyncio.create_task(
                instance.interrupt(
                    NexusInterruptArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway),
                    None,
                )
            )
        await asyncio.wait_for(entered.wait(), 1)

        # Operator B signs in on the same Gateway and installs its own reader while A is paused.
        state["bearer"] = "tok-B"
        state["viewer"] = "viewer-B"
        instance._session_source_generation = "gen-B"
        reader_b = instance._observers.ensure(
            gateway, {"Authorization": "Bearer tok-B"}, "Recipient", LANE[2], expected_agent_id=LANE[1]
        )
        sent_interrupts = []
        reader_b.send_interrupt = lambda **kw: sent_interrupts.append(kw)

        release.set()
        with pytest.raises(PluginCommandError):
            await task

        # Operator B's reader stays installed and untouched; retired interrupt sent nothing.
        assert instance._observers.lookup(gateway, LANE[1], LANE[2]) is reader_b
        assert not reader_b._stop.is_set()
        assert sent_interrupts == []
        instance._observers.stop_all()


@pytest.mark.asyncio
async def test_deferred_observe_stop_does_not_close_reopened_reader(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    viewer = channel_viewer(gateway, "overseer", "default")
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway)
    await instance.observe_tail(args, None)
    reader1 = instance._observers.lookup(gateway, LANE[1], LANE[2])
    reader1._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-stop", "role": "assistant", "timestamp": 100, "streamEventId": 55,
    }))
    reader1._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-stop", "delta": "parked", "timestamp": 101,
    }))

    entered = asyncio.Event()
    release = asyncio.Event()
    real_to_thread = asyncio.to_thread

    async def paused_to_thread(fn, *fargs, **fkwargs):
        if fn is lanes.keep_live:
            entered.set()
            await release.wait()
        return await real_to_thread(fn, *fargs, **fkwargs)

    monkeypatch.setattr(asyncio, "to_thread", paused_to_thread)
    stop_task = asyncio.create_task(instance.observe_stop(args, None))
    await asyncio.wait_for(entered.wait(), 1)

    # R1 was already stopped synchronously; lane reopens R2 while observe_stop awaits SQLite flush.
    assert reader1._stop.is_set()
    reader2 = instance._observers.ensure(gateway, {}, "Recipient", LANE[2], expected_agent_id=LANE[1])
    assert reader2 is not reader1

    release.set()
    await stop_task

    assert instance._observers.lookup(gateway, LANE[1], LANE[2]) is reader2
    assert not reader2._stop.is_set()
    instance._observers.stop_all()


@pytest.mark.asyncio
async def test_same_id_siblings_and_mid_item_checkpoint_never_skip_unread_text(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from urllib.parse import parse_qs, urlparse
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    viewer = channel_viewer(gateway, "overseer", "default")
    lane = (viewer, LANE[1], LANE[2])
    c40 = _boot_cursor("boot-1", 40)
    c42 = _boot_cursor("boot-1", 42)
    c43 = _boot_cursor("boot-1", 43)
    c44 = _boot_cursor("boot-1", 44)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    # Seed an earlier completed turn in SQLite at c40.
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lanes.keep_live(
        store,
        lane,
        [{"id": "prior-msg", "occurrenceId": "prior-msg", "role": "agent", "when": 1, "text": "prior"}],
        None,
        lambda: True,
        last_stream_id=c40,
    )

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway)
    await instance.observe_tail(args, None)
    reader = instance._observers.lookup(gateway, LANE[1], LANE[2])

    # Gateway sends START #42 first (same cursor c42 will also be on CONTENT #42).
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-42", "role": "assistant", "timestamp": 100, "streamEventId": 42, "cursor": c42,
    }))
    rows_mid_start, cursor_mid_start, _ = reader.tail_with_stream_id()
    assert rows_mid_start == []
    assert cursor_mid_start is None

    # Stopping or polling between START #42 and CONTENT #42 must keep c40 in SQLite (never c42).
    await instance.observe_tail(args, None)
    assert store.live_stream_id(lane) == c40

    # CONTENT #42 arrives (still open, no END yet): checkpoint STILL uncommitted so SQLite keeps c40.
    reader._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-42", "delta": "hello ", "timestamp": 101, "streamEventId": 42, "cursor": c42,
    }))
    rows_mid_content, cursor_mid_content, _ = reader.tail_with_stream_id()
    assert [r["text"] for r in rows_mid_content] == ["hello "]
    assert cursor_mid_content is None

    # Stop & reopen mid-item: reconnect MUST ask after=c40 so START #42 + CONTENT #42 replay cleanly.
    await instance.observe_stop(args, None)
    assert store.live_stream_id(lane) == c40

    instance._observers = ObserveRegistry()
    await instance.observe_tail(args, None)
    reopened = instance._observers.lookup(gateway, LANE[1], LANE[2])
    assert parse_qs(urlparse(reopened._ws_url()).query)["after"] == [c40]

    # Replay delivers START #42 + CONTENT #42 + END (without cursor): NOW checkpoint commits c42.
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-42", "role": "assistant", "timestamp": 100, "streamEventId": 42, "cursor": c42,
    }))
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-42", "delta": "hello world", "timestamp": 101, "streamEventId": 42, "cursor": c42,
    }))
    assert reopened.tail_with_stream_id()[1] is None
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-42", "timestamp": 102,
    }))
    rows_done, cursor_done, _ = reopened.tail_with_stream_id()
    assert [r["text"] for r in rows_done] == ["hello world"]
    assert cursor_done == c42
    await instance.observe_tail(args, None)
    assert store.live_stream_id(lane) == c42

    # Channel-switch endOpenChannel stamps the NEXT update's cursor (c44) on
    # the prior message's END before sibling START/CONTENT #44 arrive: commit c43, NOT c44.
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-43", "role": "assistant", "timestamp": 110, "streamEventId": 43, "cursor": c43,
    }))
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-43", "delta": "part1", "timestamp": 111, "streamEventId": 43, "cursor": c43,
    }))
    assert reopened.tail_with_stream_id()[1] == c42
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-43", "timestamp": 112, "streamEventId": 44, "cursor": c44,
    }))
    assert reopened.tail_with_stream_id()[1] == c43
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-44", "role": "assistant", "timestamp": 112, "streamEventId": 44, "cursor": c44,
    }))
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-44", "delta": "part2", "timestamp": 113, "streamEventId": 44, "cursor": c44,
    }))
    assert reopened.tail_with_stream_id()[1] == c43
    reopened._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-44", "timestamp": 114,
    }))
    assert reopened.tail_with_stream_id()[1] == c44
    instance._observers.stop_all()


@pytest.mark.asyncio
async def test_stale_sqlite_write_cannot_undo_cursor_retirement(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    c88 = _boot_cursor("boot-1", 88)
    c90 = _boot_cursor("boot-1", 90)
    c91 = _boot_cursor("boot-1", 91)
    c95 = _boot_cursor("boot-1", 95)
    c96 = _boot_cursor("boot-1", 96)

    # 1. Direct SQLite repro: persist rows at c88, clear c88, then complete older snapshot with c88.
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    rows = [{"id": "msg-88", "occurrenceId": "msg-88", "role": "agent", "when": 1, "text": "reply"}]
    _, meta = lanes.keep_live(store, LANE, rows, None, current, last_stream_id=c88)
    assert store.live_stream_id(LANE) == c88

    lanes.keep_live(store, LANE, rows, meta["tailRevision"], current, last_stream_id=None, clear_stream_id=True)
    assert store.live_stream_id(LANE) is None

    # Older delayed keep_live without write_epoch cannot resurrect c88.
    lanes.keep_live(store, LANE, rows, None, current, last_stream_id=c88)
    assert store.live_stream_id(LANE) is None

    # Stale write_epoch from the same writer_id keeps cursor fenced AND preserves unique rows + returns observed rows.
    lanes.keep_live(store, LANE, rows, None, current, last_stream_id=c95, writer_id="proc-a", write_epoch=50)
    assert store.live_stream_id(LANE) == c95
    stale_rows, _ = lanes.keep_live(
        store, LANE, rows, None, current, last_stream_id=c91, writer_id="proc-a", write_epoch=12
    )
    assert [r["id"] for r in stale_rows] == ["msg-88"]
    assert store.live_stream_id(LANE) == c95

    # A restarted backend (new writer_id starting at write_epoch=1) is never blocked by old writeEpoch=50.
    lanes.keep_live(store, LANE, rows, None, current, last_stream_id=c96, writer_id="proc-b", write_epoch=1)
    assert store.live_stream_id(LANE) == c96

    # 2. Delayed observe_stop flush from stopped reader R1 after successor R2 writes newer state:
    # cursor MUST stay c90 AND unique reply "from r1" MUST survive alongside "from r2".
    gateway = "http://127.0.0.1:4100"
    viewer = channel_viewer(gateway, "overseer", "default")
    lane = (viewer, LANE[1], LANE[2])
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway)
    await instance.observe_tail(args, None)
    reader1 = instance._observers.lookup(gateway, LANE[1], LANE[2])
    reader1._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-1", "role": "assistant", "timestamp": 100, "streamEventId": 88, "cursor": c88,
    }))
    reader1._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-1", "delta": "from r1", "timestamp": 101, "streamEventId": 88, "cursor": c88,
    }))
    reader1._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-1", "timestamp": 102,
    }))

    entered = asyncio.Event()
    release = asyncio.Event()
    real_to_thread = asyncio.to_thread

    async def pause_old_reader_stop(fn, *fargs, **fkwargs):
        if fn is lanes.keep_live and fkwargs.get("last_stream_id") == c88 and not entered.is_set():
            entered.set()
            await release.wait()
        return await real_to_thread(fn, *fargs, **fkwargs)

    monkeypatch.setattr(asyncio, "to_thread", pause_old_reader_stop)
    stop_old_reader_task = asyncio.create_task(instance.observe_stop(args, None))
    await asyncio.wait_for(entered.wait(), 1)

    # Successor R2 opens, advances to c90, and persists while R1's stop flush is paused.
    await instance.observe_tail(args, None)
    reader2 = instance._observers.lookup(gateway, LANE[1], LANE[2])
    assert reader2 is not reader1
    reader2._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_START", "messageId": "m-2", "role": "assistant", "timestamp": 200, "streamEventId": 90, "cursor": c90,
    }))
    reader2._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_CONTENT", "messageId": "m-2", "delta": "from r2", "timestamp": 201, "streamEventId": 90, "cursor": c90,
    }))
    reader2._consume_message(json.dumps({
        "type": "TEXT_MESSAGE_END", "messageId": "m-2", "timestamp": 202,
    }))
    await instance.observe_tail(args, None)
    new_reader_store = lanes.LaneHistoryStore(tmp_path, gateway)
    assert new_reader_store.live_stream_id(lane) == c90

    release.set()
    await stop_old_reader_task
    assert new_reader_store.live_stream_id(lane) == c90
    saved_texts = {r["text"] for r in new_reader_store.live_snapshot(lane)[1]}
    assert saved_texts == {"from r1", "from r2"}
    instance._observers.stop_all()


@pytest.mark.asyncio
async def test_unconfirmed_reopen_never_restores_rejected_cursor(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs
    from lens_nexus_plugin.channel_history import channel_viewer
    from lens_nexus_plugin.projections.observe import ObserveReader, ObserveRegistry

    gateway = "http://127.0.0.1:4100"
    viewer = channel_viewer(gateway, "overseer", "default")
    lane = (viewer, LANE[1], LANE[2])
    c88 = _boot_cursor("boot-1", 88)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)

    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lanes.keep_live(
        store,
        lane,
        [{"id": "prior", "occurrenceId": "prior", "role": "agent", "when": 1, "text": "prior"}],
        None,
        lambda: True,
        last_stream_id=c88,
    )
    assert store.live_stream_id(lane) == c88

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = ObserveRegistry()
    session = SimpleNamespace(configured_gateway=gateway, sessions=SimpleNamespace(source_generation="epoch"))
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: viewer)
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(name="Recipient", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, gateway=gateway)
    await instance.observe_tail(args, None)
    reader1 = instance._observers.lookup(gateway, LANE[1], LANE[2])
    reader1._consume_message(
        json.dumps({"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "stale_cursor"}})
    )

    # Pause R1's clear flush, reopen R2 while SQLite still holds c88, let R1 clear c88 -> None,
    # then let unconfirmed R2 save its initial empty snapshot -> SQLite MUST stay None.
    entered = asyncio.Event()
    release = asyncio.Event()
    real_to_thread = asyncio.to_thread

    async def pause_old_reader_clear(fn, *fargs, **fkwargs):
        if fn is lanes.keep_live and fkwargs.get("clear_stream_id") is True and not entered.is_set():
            entered.set()
            await release.wait()
        return await real_to_thread(fn, *fargs, **fkwargs)

    monkeypatch.setattr(asyncio, "to_thread", pause_old_reader_clear)
    stop_old_reader_task = asyncio.create_task(instance.observe_stop(args, None))
    await asyncio.wait_for(entered.wait(), 1)

    # R2 opens while SQLite still holds c88, gets tentative seed c88, and has NOT received any live frame.
    reader2 = instance._observers.ensure(
        gateway, {}, "Recipient", LANE[2], expected_agent_id=LANE[1], initial_last_stream_id=store.live_stream_id(lane)
    )
    assert reader2 is not reader1
    assert reader2.last_stream_id is None

    # R1 completes clear flush -> SQLite becomes None.
    release.set()
    await stop_old_reader_task
    assert store.live_stream_id(lane) is None

    # R2 saves its initial empty snapshot with a higher write_epoch: MUST NOT restore c88!
    await instance.observe_tail(args, None)
    assert store.live_stream_id(lane) is None
    instance._observers.stop_all()


@pytest.mark.asyncio
async def test_open_socket_resync_reattaches_cursorless_without_looping(monkeypatch):
    import json
    from urllib.parse import parse_qs, urlsplit
    import aiohttp
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    c_b1_42 = _boot_cursor("boot-1", 42)
    c_b2_40 = _boot_cursor("boot-2", 40)
    c_b2_41 = _boot_cursor("boot-2", 41)
    c_b2_42 = _boot_cursor("boot-2", 42)
    c_b2_44 = _boot_cursor("boot-2", 44)
    reader = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "organizer",
        recorder=object(),
        expected_session_id="s_organizer",
        expected_agent_id="a_organizer",
        initial_last_stream_id=c_b1_42,
    )

    connect_urls: list[str] = []
    closed_sockets: list[int] = []
    socket_index = 0

    class _ScriptedWs:
        def __init__(self, idx: int, frames: list[dict], stay_open: bool = False):
            self.idx = idx
            self._frames = list(frames)
            self._stay_open = stay_open
            self.close_code = None

        async def send_json(self, _payload):
            pass

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self._frames:
                return SimpleMsg(json.dumps(self._frames.pop(0)))
            if self._stay_open:
                await asyncio.sleep(5)
            raise StopAsyncIteration

    from types import SimpleNamespace

    def SimpleMsg(data: str):
        return SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=data)

    class _FakeConnectCtx:
        def __init__(self, url: str):
            nonlocal socket_index
            socket_index += 1
            self.idx = socket_index
            connect_urls.append(url)
            query = parse_qs(urlsplit(url).query)
            if self.idx == 1:
                # Boot-1 opaque `after` cursor sent to boot-2 canonical route:
                # Gateway detects boot_mismatch (even though boot-2 has overlapping numeric IDs 40..44)
                # and emits resync while keeping socket 1 open.
                assert query["after"] == [c_b1_42]
                assert "afterId" not in query
                self.ws = _ScriptedWs(
                    self.idx,
                    [
                        {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"},
                        {"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "boot_mismatch"}},
                    ],
                    stay_open=True,
                )
            else:
                # Cursorless reattach (no after/afterId) delivers ALL of boot-2's overlapping 40..42
                # plus an unsolicited cursorless resync (must NOT close/loop!) and frame #44.
                assert "after" not in query and "afterId" not in query and "historyTurns" in query
                self.ws = _ScriptedWs(
                    self.idx,
                    [
                        {"t": "session.bound", "agentId": "a_organizer", "sessionId": "s_organizer"},
                        {"type": "TEXT_MESSAGE_START", "messageId": "m-40", "role": "assistant", "timestamp": 10, "streamEventId": 40, "cursor": c_b2_40},
                        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-40", "delta": "boot2-40", "timestamp": 11, "streamEventId": 41, "cursor": c_b2_41},
                        {"type": "TEXT_MESSAGE_END", "messageId": "m-40", "timestamp": 12, "streamEventId": 42, "cursor": c_b2_42},
                        {"type": "CUSTOM", "name": "nexus.session.resync", "value": {"reason": "empty_ring"}},
                        {"type": "TEXT_MESSAGE_START", "messageId": "m-44", "role": "assistant", "timestamp": 13, "streamEventId": 44, "cursor": c_b2_44},
                        {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m-44", "delta": "boot2-44", "timestamp": 14, "streamEventId": 44, "cursor": c_b2_44},
                        {"type": "TEXT_MESSAGE_END", "messageId": "m-44", "timestamp": 15},
                    ],
                    stay_open=False,
                )

        async def __aenter__(self):
            return self.ws

        async def __aexit__(self, *_exc):
            closed_sockets.append(self.idx)
            if self.idx == 2:
                reader.stop()
            return False

    class _FakeClientSession:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        def ws_connect(self, url, **_kwargs):
            return _FakeConnectCtx(url)

    monkeypatch.setattr(aiohttp, "ClientSession", _FakeClientSession)
    await asyncio.wait_for(reader._run_live_connections(), timeout=2.0)

    assert len(connect_urls) == 2
    assert closed_sockets == [1, 2]
    assert parse_qs(urlsplit(connect_urls[0]).query)["after"] == [c_b1_42]
    assert "after" not in parse_qs(urlsplit(connect_urls[1]).query)
    assert "afterId" not in parse_qs(urlsplit(connect_urls[1]).query)
    rows, cursor, _ = reader.tail_with_stream_id()
    assert [r["text"] for r in rows] == ["boot2-40", "boot2-44"]
    assert cursor == c_b2_44


def test_warm_reconnect_urls_never_send_bare_after_id_on_incomplete_start(monkeypatch):
    import json
    from urllib.parse import parse_qs, urlsplit
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    c42 = _boot_cursor("boot-1", 42)

    for separate_recording, extra in (
        (True, {"cursor": c42}),
        (False, {"cursor": c42}),
        (True, {}),
        (False, {}),
    ):
        reader = ObserveReader(
            "http://127.0.0.1:4100",
            {},
            "organizer",
            recorder=None,
            expected_session_id="s_organizer",
            expected_agent_id="a_organizer",
        )
        reader._separate_recording = separate_recording
        reader._consume_message(json.dumps({
            "type": "TEXT_MESSAGE_START",
            "messageId": "m-42",
            "role": "assistant",
            "timestamp": 100,
            "streamEventId": 42,
            **extra,
        }))
        display_q = parse_qs(urlsplit(reader._display_ws_url()).query)
        ws_q = parse_qs(urlsplit(reader._ws_url()).query)
        assert "afterId" not in display_q and "after" not in display_q
        assert "afterId" not in ws_q and "after" not in ws_q
        assert "historyTurns" in display_q and "historyTurns" in ws_q


def test_cursorless_reopen_flush_does_not_block_pending_retirement(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    c42 = _boot_cursor("boot-1", 42)
    row_a = [{"id": "m-a", "occurrenceId": "m-a", "role": "agent", "when": 1, "text": "a"}]

    # Initial token c42 persisted at writer epoch 1.
    lanes.keep_live(store, LANE, row_a, None, current, last_stream_id=c42, writer_id="proc-1", write_epoch=1)
    assert store.live_stream_id(LANE) == c42

    # Unconfirmed cursorless R2 flush at epoch 3 (changed revision with empty/row-only input)
    # must NOT claim cursor ownership or bump writeEpoch/cursorEpoch.
    lanes.keep_live(store, LANE, [], None, current, last_stream_id=None, clear_stream_id=False, writer_id="proc-1", write_epoch=3)
    assert store.live_stream_id(LANE) == c42

    # R1's pending retirement at epoch 2 MUST still retire c42 -> None.
    lanes.keep_live(store, LANE, [], None, current, last_stream_id=None, clear_stream_id=True, writer_id="proc-1", write_epoch=2)
    assert store.live_stream_id(LANE) is None


def test_delayed_old_stop_preserves_successor_rows_under_cap_and_byte_budget(tmp_path, monkeypatch):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    c300 = _boot_cursor("boot-1", 300)
    c200 = _boot_cursor("boot-1", 200)

    # Successor writes row 300 at cursor c300 (epoch 2).
    row_300 = [{"id": "m-300", "occurrenceId": "m-300", "role": "agent", "when": 300, "text": "newest-300"}]
    lanes.keep_live(store, LANE, row_300, None, current, last_stream_id=c300, writer_id="proc-1", write_epoch=2)
    assert store.live_stream_id(LANE) == c300

    # Delayed old stop (epoch 1) flushes 200 disjoint old rows 1..200: row 300 MUST survive under MAX_LIVE=200
    # and cursor MUST remain c300.
    old_200 = [
        {"id": f"m-{i}", "occurrenceId": f"m-{i}", "role": "agent", "when": i, "text": f"old-{i}"}
        for i in range(1, 201)
    ]
    lanes.keep_live(store, LANE, old_200, None, current, last_stream_id=c200, writer_id="proc-1", write_epoch=1)
    assert store.live_stream_id(LANE) == c300
    saved_ids = [row["id"] for row in store.live_snapshot(LANE)[1]]
    assert len(saved_ids) == lanes.MAX_LIVE
    assert "m-300" in saved_ids
    assert saved_ids[-1] == "m-300"

    # If a delayed old stop's supplemental rows overflow MAX_COPY_BYTES, never delete the trusted copy.
    store2 = lanes.LaneHistoryStore(tmp_path / "budget")
    lanes.keep_live(store2, LANE, row_300, None, current, last_stream_id=c300, writer_id="proc-1", write_epoch=2)
    monkeypatch.setattr(lanes, "MAX_COPY_BYTES", 2048)
    huge_old = [{"id": "m-huge", "occurrenceId": "m-huge", "role": "agent", "when": 1, "text": "x" * 4096}]
    lanes.keep_live(store2, LANE, huge_old, None, current, last_stream_id=c200, writer_id="proc-1", write_epoch=1)
    assert store2.live_stream_id(LANE) == c300
    assert [row["id"] for row in store2.live_snapshot(LANE)[1]] == ["m-300"]


def test_cursor_only_commit_during_stale_stop_cannot_lose_newest_row(tmp_path, monkeypatch):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True
    c300 = _boot_cursor("boot-1", 300)
    c200 = _boot_cursor("boot-1", 200)

    # 1. Successor persists initial cursorless row 300 (cursorEpoch=0, writeEpoch=None).
    row_300 = [{"id": "m-300", "occurrenceId": "m-300", "role": "agent", "when": 300, "text": "newest-300"}]
    _, meta = lanes.keep_live(store, LANE, row_300, None, current, last_stream_id=None, writer_id="proc-1", write_epoch=2)
    assert store.live_stream_id(LANE) is None

    # 2. Delayed old stop (epoch 1) prepares disjoint rows 1..200 while store still has no cursor;
    # right before store.write(), successor publishes cursor-only c300 via tailUnchanged (same row header!).
    old_200 = [
        {"id": f"m-{i}", "occurrenceId": f"m-{i}", "role": "agent", "when": i, "text": f"old-{i}"}
        for i in range(1, 201)
    ]
    real_write = store.write
    raced = {"done": False}

    def racing_write(*args, **kwargs):
        if not raced["done"]:
            raced["done"] = True
            unchanged_rows, unchanged_meta = lanes.keep_live(
                store,
                LANE,
                row_300,
                meta["tailRevision"],
                current,
                last_stream_id=c300,
                writer_id="proc-1",
                write_epoch=3,
            )
            assert unchanged_rows == [] and unchanged_meta["tailUnchanged"] is True
        return real_write(*args, **kwargs)

    monkeypatch.setattr(store, "write", racing_write)
    lanes.keep_live(store, LANE, old_200, None, current, last_stream_id=c200, writer_id="proc-1", write_epoch=1)

    assert raced["done"] is True
    assert store.live_stream_id(LANE) == c300
    saved_ids = [row["id"] for row in store.live_snapshot(LANE)[1]]
    assert len(saved_ids) == lanes.MAX_LIVE
    assert "m-300" in saved_ids
    assert saved_ids[-1] == "m-300"


@pytest.mark.asyncio
async def test_same_file_burst_over_80_revisions_appends_without_wiping_cache(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    recording = Recording(120)
    identity = ("overseer", "default")
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")

    def make_backend():
        instance = NexusBackend.__new__(NexusBackend)
        instance._host = SimpleNamespace(storage_dir=tmp_path)
        instance._session_source_generation = "g"
        instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
        instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
        instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
        monkeypatch.setattr(instance, "_has_explicit_credentials", lambda *_args: False)

        async def captured(expected):
            assert expected == gateway
            return None, gateway, auth

        monkeypatch.setattr(instance, "_captured_source", captured)
        monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
        monkeypatch.setattr(
            instance,
            "_gateway_session_transcript",
            lambda body: recording.read(body.anchor_row_id, body.limit),
        )
        return instance

    be = make_backend()
    args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    first = await be.session_transcript(args, None)
    assert len(first["events"]) == 80
    assert first["events"][0]["id"] == "first-file-41"
    assert first["events"][-1]["id"] == "first-file-120"

    # Advance 155 revisions (>80 limit!) on the same file.
    recording.n = 275
    held = args.model_copy(update={"direction": "after", "anchor_row_id": "120:120", "anchor_seq": 120})
    delta = await be.session_transcript(held, None)
    assert delta["mode"] == "append"
    assert "_cuts" not in delta
    assert [r["id"] for r in delta["events"]] == [f"first-file-{i}" for i in range(121, 276)]

    # Disk SQLite cache retained all 80 original + 155 new = 235 rows without wiping!
    cached = await be.session_transcript_cached(args, None)
    assert [r["id"] for r in cached["events"]] == [f"first-file-{i}" for i in range(41, 276)]
    assert cached["cursors"] == {"before": {"row_id": "120:41"}, "after": {"row_id": "275:275"}}


@pytest.mark.asyncio
async def test_latest_window_catchup_respects_page_limit_cuts_and_root_replacement():
    recording = Recording(10)
    old = lanes.page_header(await recording.read(None, 10))
    recording.reads.clear()

    # 250 new revisions on the same file: fetched in <= MAX_PAGE_LIMIT (200) pages with _cuts.
    recording.n = 260
    suffix, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_RECORDS)
    assert contiguous is True
    # probe, then full 80-row pages; the last page reaches back into
    # the copy (rows 1-10), which callers de-duplicate.
    assert [len(indices) for _cursor, _limit, indices in recording.reads] == [1, 80, 80, 80, 19]
    assert len(suffix["events"]) == 260
    assert suffix["events"][0]["id"] == "first-file-1"
    assert suffix["events"][-1]["id"] == "first-file-260"
    assert all(limit <= lanes.MAX_PAGE_LIMIT for _cursor, limit, _indices in recording.reads)
    assert len(suffix.get("_cuts", {})) >= 2

    # Root replacement still stays bounded to caller's limit (80), never walks max_catchup.
    recording.reads.clear()
    recording.root = "replaced-file"
    replaced, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_RECORDS)
    assert contiguous is False
    assert [len(indices) for _cursor, _limit, indices in recording.reads] == [1, 79]
    assert len(replaced["events"]) == 80
    assert replaced["events"][0]["id"] == "replaced-file-181"
    assert replaced["events"][-1]["id"] == "replaced-file-260"


@pytest.mark.asyncio
async def test_wide_burst_never_certifies_append_past_ipc_wire_budget(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    from lens import electron_bridge
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    class WideRecording(Recording):
        def __init__(self, count, payload_bytes=35_000):
            super().__init__(count)
            self.payload = "x" * payload_bytes

        async def read(self, cursor, limit):
            page = await super().read(cursor, limit)
            for row in page["events"]:
                row["evidence"]["entry"]["record"] = {"text": self.payload}
            # Every individual mock SDK page stays under Gateway's 8 MiB page limit.
            assert len(lanes.encoded(page)) < 8 * 1024 * 1024
            return page

    recording = WideRecording(49, payload_bytes=35_000)
    identity = ("overseer", "default")
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")

    be = NexusBackend.__new__(NexusBackend)
    be._host = SimpleNamespace(storage_dir=tmp_path)
    be._session_source_generation = "g"
    be._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    be._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    be._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda *_args: False)
    monkeypatch.setattr(be, "_is_proven_local_gateway", lambda url: url == gateway)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(be, "_captured_source", captured)
    monkeypatch.setattr(be, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        be,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    first = await be.session_transcript(args, None)
    assert len(first["events"]) == 49

    # Reviewer's exact repro: 401 new 35 kB rows (14+ MB total > 12 MB Electron bridge line limit).
    recording.n = 450
    held = args.model_copy(update={"direction": "after", "anchor_row_id": "49:49", "anchor_seq": 49})
    reply = await be.session_transcript(held, None)

    # Must NEVER certify mode="append" when records were omitted, and must fit
    # cleanly through electron_bridge without truncation or shortening.
    assert reply["mode"] == "replace"
    assert reply["head"]["revision"] == 450
    assert reply["events"][-1]["id"] == "first-file-450"
    assert reply["has_before"] is True
    first_delivered_rev = lanes.position(reply["events"][0])[0]
    assert reply["cursors"]["before"] == {"row_id": f"450:{first_delivered_rev}"}
    # Contiguous delivered tail with zero gaps.
    delivered_revs = [lanes.position(row)[0] for row in reply["events"]]
    assert delivered_revs == list(range(first_delivered_rev, 451))

    # Passing through real Electron bridge encoder must keep every row intact with zero truncation.
    wire = electron_bridge._encode_compacted({"type": "response", "id": "wire-burst", "ok": True, "result": reply})
    decoded = json.loads(wire)
    assert decoded["ok"] is True
    assert "lens_truncated" not in wire
    assert len(decoded["result"]["events"]) == len(reply["events"])
    assert decoded["result"]["events"][-1]["id"] == "first-file-450"
    assert len(decoded["result"]["events"][-1]["evidence"]["entry"]["record"]["text"]) == 35_000


@pytest.mark.asyncio
async def test_same_revision_repeated_ordinal_burst_reads_full_pages():
    # 180 visible hooks batched into ONE revision (revision 11, ordinals 0..179).
    records = [(i, 0) for i in range(1, 11)] + [(11, o) for o in range(180)]
    reads = []

    async def read(cursor, limit):
        end = len(records) if cursor is None else int(cursor)
        start = max(0, end - limit)
        chunk = records[start:end]
        reads.append((cursor, limit, len(chunk)))
        events = [
            {
                "id": f"r-{rev}-{ord_}",
                "evidence": {
                    "binding": {"agentId": LANE[1], "sessionId": LANE[2], "gateway": "http://127.0.0.1:4100"},
                    "nativeVersion": {"fileIdentity": "same-file", "branchId": "main"},
                    "entry": {"revision": rev, "ordinal": ord_, "branch_id": "main"},
                },
            }
            for rev, ord_ in chunk
        ]
        return {
            "events": events,
            "head": {"root_id": "same-file", "revision": 11},
            "has_before": start > 0,
            "has_after": end < len(records),
            "cursors": {
                "before": {"row_id": str(start)} if events else None,
                "after": {"row_id": str(end)} if events else None,
            },
        }

    old = lanes.page_header({
        "events": [{
            "id": "r-10-0",
            "evidence": {
                "binding": {"agentId": LANE[1], "sessionId": LANE[2], "gateway": "http://127.0.0.1:4100"},
                "nativeVersion": {"fileIdentity": "same-file", "branchId": "main"},
                "entry": {"revision": 10, "ordinal": 0, "branch_id": "main"},
            },
        }],
        "head": {"root_id": "same-file", "revision": 10},
        "has_before": True,
        "has_after": False,
        "cursors": {"before": {"row_id": "9"}, "after": {"row_id": "10"}},
    })

    suffix, contiguous = await lanes.latest_window(read, old, 80, max_catchup=lanes.MAX_RECORDS)
    assert contiguous is True
    # probe, then full pages: 180 same-revision hooks in four reads. The
    # last page reaches into the copy (r-1-0 .. r-10-0, its last row included).
    assert [(limit, rows) for _cursor, limit, rows in reads] == [(1, 1), (80, 80), (80, 80), (80, 29)]
    assert len(suffix["events"]) == 190
    assert suffix["events"][0]["id"] == "r-1-0"
    assert [row["id"] for row in suffix["events"]][9:11] == ["r-10-0", "r-11-0"]
    assert suffix["events"][-1]["id"] == "r-11-179"


@pytest.mark.asyncio
async def test_unicode_ipc_wire_budget_fits_electron_bridge_and_cache(tmp_path, monkeypatch):
    """Exact Reviewer R2 #1 repro: 150 fresh rows of 8,500 astral non-ASCII chars each
    (~5.1 MiB UTF-8, ~15.3M ASCII-escaped chars in json.dumps). Both live sync and
    session_transcript_cached must fit electron_bridge whole with zero truncation."""
    import json
    from types import SimpleNamespace
    from lens import electron_bridge
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    class UnicodeRecording(Recording):
        def __init__(self, count, char="\U0001f680", width=8_500):
            super().__init__(count)
            self.payload = char * width

        async def read(self, cursor, limit):
            page = await super().read(cursor, limit)
            for row in page["events"]:
                row["evidence"]["entry"]["record"] = {"text": self.payload}
            assert len(lanes.encoded(page)) < 8 * 1024 * 1024
            return page

    recording = UnicodeRecording(10)
    identity = ("overseer", "default")
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")

    be = NexusBackend.__new__(NexusBackend)
    be._host = SimpleNamespace(storage_dir=tmp_path)
    be._session_source_generation = "g"
    be._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    be._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    be._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda *_args: False)
    monkeypatch.setattr(be, "_is_proven_local_gateway", lambda url: url == gateway)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(be, "_captured_source", captured)
    monkeypatch.setattr(be, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        be,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    first = await be.session_transcript(args, None)
    assert len(first["events"]) == 10

    # Add 150 fresh Unicode rows (each expands to ~102k ASCII-escaped chars -> >15M total).
    recording.n = 160
    held = args.model_copy(update={"direction": "after", "anchor_row_id": "10:10", "anchor_seq": 10})
    reply = await be.session_transcript(held, None)

    assert reply["mode"] == "replace"
    assert reply["head"]["revision"] == 160
    assert reply["events"][-1]["id"] == "first-file-160"
    assert reply["has_before"] is True
    first_rev = lanes.position(reply["events"][0])[0]
    assert reply["cursors"]["before"] == {"row_id": f"160:{first_rev}"}

    wire = electron_bridge._encode_compacted({"type": "response", "id": "wire-unicode", "ok": True, "result": reply})
    decoded = json.loads(wire)
    assert decoded["ok"] is True
    assert "lens_truncated" not in wire
    assert len(wire) <= electron_bridge.MAX_BRIDGE_LINE_CHARS
    assert len(decoded["result"]["events"]) == len(reply["events"])
    assert decoded["result"]["events"][-1]["evidence"]["entry"]["record"]["text"] == "\U0001f680" * 8_500

    # Cached read must also fit electron_bridge whole without truncation.
    cached = await be.session_transcript_cached(args, None)
    assert cached is not None
    cached_wire = electron_bridge._encode_compacted({"type": "response", "id": "wire-cached", "ok": True, "result": cached})
    cached_decoded = json.loads(cached_wire)
    assert cached_decoded["ok"] is True
    assert "lens_truncated" not in cached_wire
    assert len(cached_wire) <= electron_bridge.MAX_BRIDGE_LINE_CHARS


@pytest.mark.asyncio
async def test_refuses_oversized_last_cut_before_publishing_sqlite_head(tmp_path, monkeypatch):
    """Per-field bridge clipping (string > 500k chars) must be refused BEFORE
    SQLite publishes the newer head/cursor."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend, PluginCommandError

    class HugeNewestRecording(Recording):
        def __init__(self, count):
            super().__init__(count)
            self.huge_rev = None

        async def read(self, cursor, limit):
            page = await super().read(cursor, limit)
            for row in page["events"]:
                if lanes.position(row)[0] == self.huge_rev:
                    row["evidence"]["entry"]["record"] = {"text": "x" * 600_000}
            return page

    recording = HugeNewestRecording(10)
    identity = ("overseer", "default")
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")

    be = NexusBackend.__new__(NexusBackend)
    be._host = SimpleNamespace(storage_dir=tmp_path)
    be._session_source_generation = "g"
    be._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    be._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    be._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda *_args: False)
    monkeypatch.setattr(be, "_is_proven_local_gateway", lambda url: url == gateway)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(be, "_captured_source", captured)
    monkeypatch.setattr(be, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        be,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    await be.session_transcript(args, None)

    recording.n = 11
    recording.huge_rev = 11
    held = args.model_copy(update={"direction": "after", "anchor_row_id": "10:10", "anchor_seq": 10})
    with pytest.raises(PluginCommandError):
        await be.session_transcript(held, None)

    # SQLite kept copy MUST still be at rev 10, never certified at rev 11.
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    viewer = be._channel_history_viewer(gateway)
    header = store.read((viewer, LANE[1], LANE[2]), "saved", header=True)
    assert header["head"]["revision"] == 10


@pytest.mark.asyncio
async def test_adaptive_sdk_retry_when_narrow_newest_precedes_wide_rows():
    """Narrow newest row followed by wide rows that exceed Gateway's 8 MiB SDK cap
    must halve the read limit and retry cleanly at a smaller real cursor page."""
    recording = Recording(30)
    requested_limits = []

    async def read(cursor, limit):
        requested_limits.append((cursor, limit))
        page = await recording.read(cursor, limit)
        # Rows 1..29 are wide (250k each), row 30 (newest) is narrow (50 bytes).
        for row in page["events"]:
            rev = lanes.position(row)[0]
            row["evidence"]["entry"]["record"] = {"text": "w" * (50 if rev == 30 else 250_000)}
        if len(lanes.encoded(page)) > 1_200_000:
            from lens_nexus_plugin.gateway_recording import RecordingPageTooLargeError

            raise RecordingPageTooLargeError(
                "Gateway hook recorder page exceeds 8 MiB limit",
                status_code=503,
                code="frame_too_large",
            )
        return page

    old = lanes.page_header(await Recording(10).read(None, 10))
    suffix, contiguous = await lanes.latest_window(read, old, 80, max_catchup=lanes.MAX_RECORDS)
    assert contiguous is True
    # the last full page reaches the copy's last row (10), de-duplicated by callers.
    assert len(suffix["events"]) == 21
    assert lanes.position(suffix["events"][0])[0] == 10
    assert lanes.position(suffix["events"][-1])[0] == 30
    # Must have retried with smaller real cursor limits after the oversized read failed.
    assert any(limit < 19 for cursor, limit in requested_limits if cursor is not None)


@pytest.mark.asyncio
async def test_real_sdk_http_503_frame_too_large_retries_catchup_and_load_earlier(tmp_path, monkeypatch):
    """Exact Reviewer R3 #1 repro: real gateway_recording.read_history -> real egregore_nexus.Client ->
    real NexusBackend._gateway_session_transcript -> session_transcript.
    Gateway returns HTTP 503 {"error": "frame_too_large"} whenever limit > 20.
    Both cold/catch-up sync AND direct Load Earlier (sync_latest=False, direction='before')
    must halve limit at the same opaque cursor and succeed."""
    import json
    from types import SimpleNamespace
    import httpx
    from lens_nexus import NexusAuth
    from lens_nexus_plugin import gateway_recording
    from lens_nexus_plugin.backend import NexusBackend

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")
    binding = {"gateway": gateway, "agentId": LANE[1], "sessionId": LANE[2]}
    file_id = "a" * 64

    total_rows = 40
    history_calls: list[tuple[str | None, str, int]] = []

    def make_sdk_record(rev: int) -> dict:
        doc = {"kind": "text", "data": {"itemId": f"item-{rev}", "text": f"row {rev}"}}
        event = {
            "protocol": "nexus.agent-hook/v1",
            "invocationId": f"inv-{rev}",
            "binding": {"agentId": LANE[1], "runtimeId": LANE[2], "sessionId": LANE[2]},
            "document": doc,
        }
        return {
            "revision": rev,
            "ordinal": 0,
            "branch_id": "main",
            "transaction_id": f"tx_main_{rev}",
            "record": {
                "record_id": f"hook_{rev:016x}",
                "kind": "nexus.recording.hook.v1",
                "schema": "nexus.recording.hook.v1",
                "index_keys": [f"nexus-hook:{'0' * 64}"],
                "content_refs": [],
                "external_refs": [],
                "payload": {
                    "version": 1,
                    "generation": "nexus-pact-hook-v1",
                    "binding": binding,
                    "event": event,
                },
            },
        }

    resp_headers = {"x-nexus-agent-id": LANE[1], "x-nexus-session-id": LANE[2]}

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.rstrip("/")
        if path.endswith("/recording"):
            return httpx.Response(200, json={
                "version": 1,
                "mode": "hook",
                "binding": binding,
                "state": "active",
                "error": None,
            }, headers=resp_headers)
        if path.endswith("/history"):
            cursor = request.url.params.get("cursor")
            direction = request.url.params.get("direction", "before")
            limit = int(request.url.params.get("limit", "80"))
            history_calls.append((cursor, direction, limit))
            if limit > 20:
                return httpx.Response(503, json={"error": "frame_too_large"}, headers=resp_headers)
            end = total_rows if cursor is None else int(cursor.split(":")[1]) - 1
            start = max(1, end - limit + 1)
            records = [make_sdk_record(rev) for rev in range(start, end + 1)]
            return httpx.Response(200, json={
                "version": 1,
                "binding": binding,
                "recordingId": "nexus_hook_" + "1" * 64,
                "nativeVersion": {"fileIdentity": file_id, "branchId": "main", "revision": total_rows},
                "records": records,
                "has_before": start > 1,
                "has_after": end < total_rows,
                "before": f"{total_rows}:{start}" if records else None,
                "after": f"{total_rows}:{end}" if records else None,
            }, headers=resp_headers)
        return httpx.Response(404, json={"error": "not_found"})

    real_async_client = httpx.AsyncClient

    def patched_async_client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(gateway_recording.httpx, "AsyncClient", patched_async_client)

    be = NexusBackend.__new__(NexusBackend)
    be._host = SimpleNamespace(storage_dir=tmp_path)
    be._session_source_generation = "g"
    be._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    be._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    be._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    be._recording_auth = SimpleNamespace(
        acquire=lambda _scope, _is_current=None: asyncio.sleep(0, result=SimpleNamespace(access_token="tok-1")),
        invalidate_family=lambda *_a: None,
    )
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda *_args: False)
    monkeypatch.setattr(be, "_is_proven_local_gateway", lambda url: url == gateway)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    async def recording_scope():
        return SimpleNamespace(gateway=gateway, generation="g")

    async def resolve_gateway():
        return gateway, "test"

    monkeypatch.setattr(be, "_captured_source", captured)
    monkeypatch.setattr(be, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(be, "_recording_auth_scope", recording_scope)
    monkeypatch.setattr(be, "_resolve_gateway", resolve_gateway)

    # 1) Cold sync_latest=True starts at limit=80 -> HTTP 503 frame_too_large -> 40 -> 20 -> succeeds!
    cold_args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    cold = await be.session_transcript(cold_args, None)
    assert len(cold["events"]) == 20
    assert lanes.position(cold["events"][0])[0] == 21
    assert lanes.position(cold["events"][-1])[0] == 40
    assert [c[2] for c in history_calls] == [80, 40, 20]

    # 2) Direct Load Earlier (sync_latest=False, direction='before') at the exact opaque before cursor!
    history_calls.clear()
    before_cursor = cold["cursors"]["before"]["row_id"]
    earlier_args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=False,
        direction="before",
        anchorRowId=before_cursor,
        limit=80,
    )
    earlier = await be.session_transcript(earlier_args, None)
    assert len(earlier["events"]) == 20
    assert lanes.position(earlier["events"][0])[0] == 1
    assert lanes.position(earlier["events"][-1])[0] == 20
    assert all(c[0] == before_cursor and c[1] == "before" for c in history_calls)
    assert [c[2] for c in history_calls] == [80, 40, 20]


@pytest.mark.asyncio
async def test_http_error_hook_bounds_read_and_never_retries_429(monkeypatch):
    """Exact Reviewer R4 #3 + #4 repros:
    - 503 streaming body reads only a bounded prefix (<= 5 KiB), never drains 32 KiB.
    - 413 classifies immediately without reading any body bytes.
    - 429 {"message": "rate limit exceeded"} is NOT classified as a size error and is never retried.
    """
    import httpx
    from lens_nexus_plugin import gateway_recording

    consumed_503: list[int] = []

    class Stream503(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"error":"frame_too_large"}'
            for _ in range(32):
                consumed_503.append(1024)
                yield b" " * 1024

    consumed_413: list[int] = []

    class Stream413(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(32):
                consumed_413.append(1024)
                yield b"x" * 1024

    consumed_503_other: list[int] = []

    class Stream503Other(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"error":"upstream_down","detail":"'
            for _ in range(32):
                consumed_503_other.append(1024)
                yield b"y" * 1024

    real_async_client = httpx.AsyncClient
    binding = {"gateway": "http://gateway.invalid", "agentId": "a", "sessionId": "s"}

    # 1) 503 frame_too_large streaming body -> bounded read.
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: real_async_client(*a, transport=httpx.MockTransport(lambda _: httpx.Response(503, stream=Stream503())), **kw),
    )
    with pytest.raises(gateway_recording.RecordingPageTooLargeError):
        await gateway_recording.read_history(binding, "tok", cursor="c", direction="before", limit=80, with_status=False)
    assert sum(consumed_503) <= 5 * 1024

    # 2) 503 unrelated large body -> also stops at 4 KiB cap and raises plain RuntimeError, not size error.
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: real_async_client(*a, transport=httpx.MockTransport(lambda _: httpx.Response(503, stream=Stream503Other())), **kw),
    )
    with pytest.raises(RuntimeError) as other_err:
        await gateway_recording.read_history(binding, "tok", cursor="c", direction="before", limit=80, with_status=False)
    assert not isinstance(other_err.value, gateway_recording.RecordingPageTooLargeError)
    assert sum(consumed_503_other) <= 5 * 1024

    # 3) 413 -> zero body bytes consumed, classified immediately as RecordingPageTooLargeError.
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: real_async_client(*a, transport=httpx.MockTransport(lambda _: httpx.Response(413, stream=Stream413())), **kw),
    )
    with pytest.raises(gateway_recording.RecordingPageTooLargeError):
        await gateway_recording.read_history(binding, "tok", cursor="c", direction="before", limit=80, with_status=False)
    assert sum(consumed_413) == 0

    # 4) 429 rate limit exceeded -> NEVER classified as size error, NEVER retried (1 call total).
    calls_429: list[int] = []

    def handler_429(request):
        calls_429.append(int(request.url.params.get("limit", "80")))
        return httpx.Response(429, json={"message": "rate limit exceeded"})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: real_async_client(*a, transport=httpx.MockTransport(handler_429), **kw),
    )
    with pytest.raises(RuntimeError) as err_429:
        await lanes.read_page_adaptive(
            lambda cursor, limit: gateway_recording.read_history(
                binding, "tok", cursor=cursor, direction="before", limit=limit, with_status=False
            ),
            "opaque",
            80,
        )
    assert calls_429 == [80]
    assert not isinstance(err_429.value, gateway_recording.RecordingPageTooLargeError)


@pytest.mark.asyncio
async def test_oversized_older_row_keeps_valid_newest_suffix_without_claiming_continuity():
    """Reviewer R4 adjacent source finding: if a narrow newest suffix fits but an older row
    fails with a typed SDK size error even at count=1, latest_window keeps the valid newest
    suffix with its real before cursor and contiguous=False (mode='replace'). Auth and
    unrelated failures must still abort immediately."""
    from lens_nexus_plugin.gateway_recording import RecordingPageTooLargeError, RecordingReadAuthError

    recording = Recording(30)
    old = lanes.page_header(await Recording(10).read(None, 10))

    async def read_oversized_row_28(cursor, limit):
        page = await recording.read(cursor, limit)
        if any(lanes.position(row)[0] <= 28 for row in page["events"]):
            raise RecordingPageTooLargeError("row 28 too large", status_code=503, code="frame_too_large")
        return page

    suffix, contiguous = await lanes.latest_window(read_oversized_row_28, old, 80, max_catchup=lanes.MAX_RECORDS)
    assert contiguous is False
    assert [lanes.position(row)[0] for row in suffix["events"]] == [29, 30]
    assert suffix["has_before"] is True
    assert suffix["cursors"]["before"]["row_id"] == "30:29"

    # Direct Load Earlier at that exact before cursor surfaces the typed size refusal.
    with pytest.raises(RecordingPageTooLargeError):
        await lanes.read_page_adaptive(read_oversized_row_28, suffix["cursors"]["before"]["row_id"], 80)

    # Auth failures on older pages must NEVER fall back to partial suffix.
    # (A gap wider than the one newest page, so the walk reads an older page.)
    wide = Recording(200)

    async def read_auth_fail_on_older(cursor, limit):
        if cursor is not None:
            raise RecordingReadAuthError("HTTP 401")
        return await wide.read(cursor, limit)

    with pytest.raises(RecordingReadAuthError):
        await lanes.latest_window(read_auth_fail_on_older, old, 80, max_catchup=lanes.MAX_RECORDS)


@pytest.mark.asyncio
async def test_large_same_file_burst_over_sqlite_copy_cap_appends_contiguously_while_bounding_disk_copy(
    tmp_path, monkeypatch
):
    """Reviewer P2: bounding SQLite copy retention (MAX_RECORDS=300) must NOT
    shrink live same-file catch-up below the transport budget. A burst of
    325 narrow rows (>300) on a held cursor must append all 325 contiguously
    while the persisted SQLite warm copy stays bounded <= MAX_RECORDS with a
    valid authentic before cursor."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    recording = Recording(80)
    identity = ("overseer", "default")
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        instance,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    first = await instance.session_transcript(args, None)
    assert len(first["events"]) == 80
    assert first["events"][-1]["id"] == "first-file-80"

    # Advance 325 narrow revisions (> MAX_RECORDS=300, within MAX_CATCHUP_RECORDS/MAX_IPC_EVENTS).
    recording.n = 405
    held = args.model_copy(
        update={"direction": "after", "anchor_row_id": "80:80", "anchor_seq": 80}
    )
    delta = await instance.session_transcript(held, None)
    assert delta["mode"] == "append"
    assert [r["id"] for r in delta["events"]] == [f"first-file-{i}" for i in range(81, 406)]

    # Persisted SQLite copy remains bounded to <= MAX_RECORDS (300) with authentic before cursor.
    cached = await instance.session_transcript_cached(args, None)
    assert len(cached["events"]) <= lanes.MAX_RECORDS
    assert cached["events"][-1]["id"] == "first-file-405"
    assert cached["has_before"] is True
    assert cached["cursors"]["before"] is not None
    assert cached["cursors"]["before"]["row_id"] == f"405:{lanes.position(cached['events'][0])[0]}"


@pytest.mark.asyncio
async def test_oversized_initial_page_preserves_anchor_for_held_burst_and_cold_viewer(
    tmp_path, monkeypatch
):
    """Reviewer Round 2 P2: a valid initial page exceeding MAX_COPY_BYTES
    (4 MiB) must preserve its validated anchor header in SQLite without pinning
    the multi-MB body, so a subsequent narrow burst on the exact held cursor
    still appends contiguously (155 rows) instead of falling back to an 80-row
    cold replace, while an unheld cold viewer still receives a valid replace."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.channel_history import channel_viewer

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")

    class WideThenNarrowRecording:
        def __init__(self):
            self.n = 120
            self.wide_blob = "x" * 30_000  # 80 * ~60 KiB ≈ 4.8 MiB (> 4 MiB MAX_COPY_BYTES, < 6 MiB SDK)

        def _row(self, rev: int):
            text = self.wide_blob if rev <= 120 else f"narrow-{rev}"
            return {
                "id": f"first-file-{rev}",
                "text": text,
                "evidence": {
                    "binding": {
                        "agentId": LANE[1],
                        "sessionId": LANE[2],
                        "gateway": gateway,
                    },
                    "nativeVersion": {"fileIdentity": "first-file", "branchId": "main"},
                    "entry": {
                        "revision": rev,
                        "ordinal": 0,
                        "branch_id": "main",
                        "record": {"payload": {"text": text}},
                    },
                },
            }

        async def read(self, cursor, limit):
            end = int(cursor.split(":")[1]) - 1 if cursor else self.n
            start = max(1, end - limit + 1)
            rows = [self._row(i) for i in range(start, end + 1)]
            return {
                "events": rows,
                "head": {"root_id": "first-file", "revision": self.n},
                "has_before": start > 1,
                "has_after": end < self.n,
                "cursors": {
                    "before": {"row_id": f"{self.n}:{start}", "seq": start} if rows else None,
                    "after": {"row_id": f"{self.n}:{end}", "seq": end} if rows else None,
                },
            }

    recording = WideThenNarrowRecording()
    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        instance,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="maintainer",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        limit=80,
    )
    first = await instance.session_transcript(args, None)
    assert first["mode"] == "replace"
    assert len(first["events"]) == 80
    assert len(lanes.encoded(first)) > lanes.MAX_COPY_BYTES
    await instance.flush_lane_mirrors()

    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lane = (channel_viewer(gateway, *identity), LANE[1], LANE[2])
    # Full 4.8 MiB body is NOT pinned in SQLite, but validated anchor header IS preserved.
    assert store.read(lane, "saved") is None
    saved_header = store.read(lane, "saved", header=True)
    assert saved_header is not None
    assert saved_header["head"] == {"root_id": "first-file", "revision": 120}
    assert saved_header["after"] == "120:120"
    assert saved_header["last"] == "first-file-120"
    # Cold display cache stays empty (never paints a truncated/empty saved body).
    assert (await instance.session_transcript_cached(args, None))["events"] == []

    # Unchanged poll on the held cursor returns empty append without re-fetching 4.8 MiB.
    held = args.model_copy(
        update={"direction": "after", "anchor_row_id": "120:120", "anchor_seq": 120}
    )
    unchanged = await instance.session_transcript(held, None)
    assert unchanged["mode"] == "append"
    assert unchanged["events"] == []

    # Cold unheld viewer while anchor-only still gets a complete fresh replace page.
    cold = await instance.session_transcript(args, None)
    assert cold["mode"] == "replace"
    assert len(cold["events"]) == 80
    assert cold["events"][0]["id"] == "first-file-41"
    assert cold["events"][-1]["id"] == "first-file-120"

    # Now advance 155 narrow same-file revisions (121..275): exact held cursor MUST
    # append all 155 rows starting at 121, NOT fall back to an 80-row replace.
    recording.n = 275
    delta = await instance.session_transcript(held, None)
    assert delta["mode"] == "append"
    assert len(delta["events"]) == 155
    assert delta["events"][0]["id"] == "first-file-121"
    assert delta["events"][-1]["id"] == "first-file-275"

    # SQLite copy now holds the bounded narrow suffix (<= MAX_RECORDS and <= MAX_COPY_BYTES).
    persisted = store.read(lane, "saved")
    assert persisted is not None
    # the last full page reaches back into the anchored rows (115-120);
    # the copy keeps them as one real page from its own cut, the reply did not.
    assert len(persisted["events"]) == 161
    assert persisted["events"][0]["id"] == "first-file-115"
    assert persisted["cursors"]["before"] == {"row_id": "275:115", "seq": 115}
    assert len(lanes.encoded(persisted)) <= lanes.MAX_COPY_BYTES


class BusyRecording:
    """PA-shaped hook recording: ~1.7 visible rows per revision.

    Revisions cycle 2, 2, 1 visible rows; the second row of a revision sits at
    ordinal 2 (ordinal 1 is a hidden fragment), so it never starts a revision.
    Cursors are opaque indexes pinned to the snapshot that minted them.
    """

    def __init__(self, revisions, root="busy-file", text=""):
        self.root, self.text = root, text
        self.records = []
        self.reads = []
        self.grow(revisions)

    def grow(self, revisions):
        start = self.records[-1][0] + 1 if self.records else 1
        for rev in range(start, start + revisions):
            ordinals = (0, 2) if rev % 3 else (0,)
            self.records.extend((rev, ordinal) for ordinal in ordinals)

    @property
    def head(self):
        return self.records[-1][0]

    def row(self, rev, ordinal):
        entry = {"revision": rev, "ordinal": ordinal, "branch_id": "main"}
        if self.text:
            entry["record"] = {"payload": {"text": self.text}}
        return {"id": f"{self.root}-{rev}-{ordinal}", "evidence": {
            "binding": {"agentId": LANE[1], "sessionId": LANE[2], "gateway": "http://127.0.0.1:4100"},
            "nativeVersion": {"fileIdentity": self.root, "branchId": "main"}, "entry": entry}}

    async def read(self, cursor, limit):
        head, end = (self.head, len(self.records)) if cursor is None else map(int, cursor.split(":"))
        start = max(0, end - limit)
        chunk = self.records[start:end]
        self.reads.append((limit, len(chunk)))
        return {"events": [self.row(*point) for point in chunk],
                "head": {"root_id": self.root, "revision": head},
                "has_before": start > 0, "has_after": end < len(self.records),
                "cursors": {"before": {"row_id": f"{head}:{start}"} if chunk else None,
                            "after": {"row_id": f"{head}:{end}"} if chunk else None}}


async def _busy_copy(revisions=200):
    recording = BusyRecording(revisions)
    old = lanes.page_header(await recording.read(None, 80))
    recording.reads.clear()
    return recording, old


def _new_rows(page, old):
    return [row["id"] for row in page["events"] if lanes.position(row)[0] > old["head"]["revision"]]


@pytest.mark.asyncio
async def test_unchanged_busy_recording_is_one_row_probe():
    # The dominant case (every open lane, every ~2 s) stays one 1-row read.
    recording, old = await _busy_copy()
    page, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_CATCHUP_RECORDS)
    assert contiguous is True and page["events"] == []
    assert recording.reads == [(1, 1)]
    assert page["head"] == old["head"] and lanes.token(page, "after") == old["after"]


@pytest.mark.parametrize(("revisions", "new_rows"), [(5, 8), (20, 33)])
@pytest.mark.asyncio
async def test_small_busy_gap_is_probe_plus_one_page(revisions, new_rows):
    # Measured before on PA: 5 revisions -> 7 requests (1, 18, 7, 3, 2, 1, 1);
    # 20 revisions -> 7 requests (1, 20, 9, 3, 1, 1, 1).
    recording, old = await _busy_copy()
    recording.grow(revisions)
    expected = [f"busy-file-{rev}-{ordinal}" for rev, ordinal in recording.records if rev > old["head"]["revision"]]
    assert len(expected) == new_rows
    page, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_CATCHUP_RECORDS)
    assert recording.reads == [(1, 1), (80, 80)]
    assert contiguous is True
    assert _new_rows(page, old) == expected
    # The page reaches back into the copy; the copy's last row is in it.
    assert old["last"] in [row["id"] for row in page["events"]]
    assert page["cursors"]["after"] == {"row_id": f"{recording.head}:{len(recording.records)}"}
    assert len(page["_cuts"]) == 2
    assert page["_cuts"][page["events"][0]["id"]] == [page["cursors"]["before"], True]


@pytest.mark.parametrize(("revisions", "row_counts"), [
    (50, [1, 80, 80]),            # 83 new rows; measured before: 9 requests (1, 50, 22, 7, 4, 1, 1, 1, 1)
    (150, [1, 80, 80, 80, 80]),   # 250 new rows; measured before: 5 requests (1, 80, 80, 55, 20)
])
@pytest.mark.asyncio
async def test_wide_busy_gap_walks_back_in_full_pages(revisions, row_counts):
    recording, old = await _busy_copy()
    recording.grow(revisions)
    expected = [f"busy-file-{rev}-{ordinal}" for rev, ordinal in recording.records if rev > old["head"]["revision"]]
    page, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_CATCHUP_RECORDS)
    assert recording.reads == [(min(count, 80) if index else 1, count) for index, count in enumerate(row_counts)]
    assert len(recording.reads) <= -(-len(expected) // 80) + 1
    assert contiguous is True
    assert _new_rows(page, old) == expected
    assert old["last"] in [row["id"] for row in page["events"]]
    # Every page start is a real cut; the window's before cursor is the oldest page's.
    assert len(page["_cuts"]) == len(row_counts)
    assert page["_cuts"][page["events"][0]["id"]] == [page["cursors"]["before"], page["has_before"]]


@pytest.mark.asyncio
async def test_burst_wider_than_window_stays_bounded_and_not_contiguous():
    recording, old = await _busy_copy()
    recording.grow(700)  # ~1167 new rows > MAX_IPC_EVENTS
    page, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_CATCHUP_RECORDS)
    assert contiguous is False
    assert len(page["events"]) == lanes.MAX_IPC_EVENTS
    assert [count for _limit, count in recording.reads] == [1] + [80] * 12 + [39]
    assert page["has_before"] is True
    assert page["_cuts"][page["events"][0]["id"]] == [page["cursors"]["before"], True]


@pytest.mark.asyncio
async def test_replaced_file_reads_probe_plus_one_page_and_replaces():
    recording, old = await _busy_copy()
    replaced = BusyRecording(210, root="other-file")
    page, contiguous = await lanes.latest_window(replaced.read, old, 80, max_catchup=lanes.MAX_CATCHUP_RECORDS)
    assert contiguous is False
    assert replaced.reads == [(1, 1), (79, 79)]
    assert len(page["events"]) == 80 and page["events"][-1]["id"].startswith("other-file-210-")


@pytest.mark.asyncio
async def test_full_pages_stay_within_sdk_and_ipc_wire_caps():
    wide = "w" * 150_000  # 80 rows ~12 MB > 8 MiB wire budget and 6 MiB SDK headroom
    recording = BusyRecording(200, text=wide)
    old = lanes.page_header(await recording.read(None, 10))
    recording.reads.clear()
    recording.grow(2)
    page, contiguous = await lanes.latest_window(recording.read, old, 80, max_catchup=lanes.MAX_CATCHUP_RECORDS)
    # The page after the probe is sized from the probe's row width: 6 MiB // ~150 KB = 41 rows.
    assert recording.reads == [(1, 1), (41, 41)]
    assert contiguous is True
    assert lanes.fits_ipc_wire(page)
    assert _new_rows(page, old) == [f"busy-file-{rev}-{ordinal}" for rev, ordinal in recording.records
                                    if rev > old["head"]["revision"]]


@pytest.mark.asyncio
async def test_backend_held_reply_carries_only_new_rows_and_copy_has_no_duplicates(tmp_path, monkeypatch):
    """The over-read rows are de-duplicated: the held append reply filters to
    revisions past the copy head, and join_pages merges the copy by row id."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.channel_history import channel_viewer

    recording = BusyRecording(200)
    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")
    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_gateway_session_transcript",
                        lambda body: recording.read(body.anchor_row_id, body.limit))
    args = NexusSessionTranscriptArgs(name="pa", agentId=LANE[1], sessionId=LANE[2],
                                      expectedGatewayUrl=gateway, syncLatest=True, limit=80)
    first = await instance.session_transcript(args, None)
    assert first["mode"] == "replace" and len(first["events"]) == 80
    await instance.flush_lane_mirrors()
    held = args.model_copy(update={"direction": "after", "anchor_row_id": first["cursors"]["after"]["row_id"],
                                   "anchor_seq": first["head"]["revision"]})
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lane = (channel_viewer(gateway, *identity), LANE[1], LANE[2])
    before_ids = [row["id"] for row in store.read(lane, "saved")["events"]]

    recording.reads.clear()
    unchanged = await instance.session_transcript(held, None)
    assert unchanged["mode"] == "append" and unchanged["events"] == []
    assert recording.reads == [(1, 1)]

    recording.reads.clear()
    recording.grow(5)
    delta = await instance.session_transcript(held, None)
    new = [f"busy-file-{rev}-{ordinal}" for rev, ordinal in recording.records if rev > 200]
    assert recording.reads == [(1, 1), (80, 80)]
    assert delta["mode"] == "append"
    assert [row["id"] for row in delta["events"]] == new
    saved_ids = [row["id"] for row in store.read(lane, "saved")["events"]]
    assert len(saved_ids) == len(set(saved_ids))
    assert saved_ids == before_ids + new


def test_keep_live_cached_hit_tail_order_covers_evicted_observed_prefix(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True

    def row(key):
        return {"id": key, "occurrenceId": key, "role": "agent", "when": 1, "text": key}

    # Prior copy holds 200 rows: 175 shared + 25 retained operator rows interleaved.
    prior_rows = []
    for i in range(175):
        prior_rows.append(row(f"shared-{i:03d}"))
        if i < 25:
            prior_rows.append(row(f"retained-{i:03d}"))
    assert len(prior_rows) == lanes.MAX_LIVE
    _, first_meta = lanes.keep_live(store, LANE, prior_rows, None, current)

    # Next observe_tail window has 25 older prefix rows + the 175 shared rows (200 total).
    # Merging yields 225 rows, so the bounded copy (MAX_LIVE=200) evicts prefix-000..024.
    observed_rows = [row(f"prefix-{i:03d}") for i in range(25)] + [row(f"shared-{i:03d}") for i in range(175)]
    out1, meta1 = lanes.keep_live(store, LANE, observed_rows, None, current)
    assert [r["id"] for r in out1] == [r["id"] for r in observed_rows]
    assert set(r["id"] for r in out1).issubset(meta1["tailOrder"])

    # Subsequent cold read hits `previous.startswith(prefix)` with the same events.
    # Its tailOrder MUST still include prefix-000..024 BEFORE shared-000, never omitting them.
    out2, meta2 = lanes.keep_live(store, LANE, observed_rows, None, current)
    out2_ids = [r["id"] for r in out2]
    tail_order = meta2["tailOrder"]
    assert out2_ids == [r["id"] for r in observed_rows]
    assert set(out2_ids).issubset(tail_order)
    obs_positions = [tail_order.index(k) for k in out2_ids]
    assert obs_positions == sorted(obs_positions)
    prior_ids = [r["id"] for r in prior_rows]
    prior_positions = [tail_order.index(k) for k in prior_ids]
    assert prior_positions == sorted(prior_positions)
    assert tail_order.index("prefix-024") < tail_order.index("shared-000")
    assert meta2["tailRevision"] == meta1["tailRevision"]
    assert meta1["tailRevision"] != first_meta["tailRevision"]


def test_keep_live_stale_writer_supplement_tail_order_covers_all_returned_events(tmp_path):
    store = lanes.LaneHistoryStore(tmp_path)
    current = lambda: True

    def row(key):
        return {"id": key, "occurrenceId": key, "role": "agent", "when": 1, "text": key}

    # Newer writer fills 198 of MAX_LIVE=200 slots.
    newer_rows = [row(f"new-{i:03d}") for i in range(198)]
    lanes.keep_live(store, LANE, newer_rows, None, current, writer_id="w-new", write_epoch=2)

    # Stale writer arrives with 5 older rows + shared anchor new-000. Only 2 fit in supplement,
    # yet all 6 observed rows are returned; tailOrder must include all 6 in chronological order.
    stale_rows = [row(f"old-{i:03d}") for i in range(5)] + [row("new-000")]
    out, meta = lanes.keep_live(store, LANE, stale_rows, None, current, writer_id="w-old", write_epoch=1)
    out_ids = [r["id"] for r in out]
    tail_order = meta["tailOrder"]
    assert out_ids == [r["id"] for r in stale_rows]
    assert set(out_ids).issubset(tail_order)
    obs_positions = [tail_order.index(k) for k in out_ids]
    assert obs_positions == sorted(obs_positions)
    assert tail_order.index("old-004") < tail_order.index("new-000")


@pytest.mark.asyncio
async def test_cold_open_reads_pact_directly_without_reading_or_splicing_sqlite(tmp_path, monkeypatch):
    """cold session_transcript(syncLatest=True, direction='before') reads
    Gateway PACT directly with zero SQLite reads and never splices stale lane_copy
    rows into the response, then mirrors the authoritative PACT page best-effort."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.channel_history import channel_viewer

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")
    recording = Recording(20)

    # Seed SQLite with stale older rows [1..10] so any splicing would be visible.
    stale_recording = Recording(10)
    stale_page = await stale_recording.read(None, 10)
    stale_kept = lanes.join_pages(None, stale_page, False)
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lane = (channel_viewer(gateway, *identity), LANE[1], LANE[2])
    assert store.write(lane, "saved", None, lanes.page_header(stale_kept), stale_kept, lambda: True)

    read_calls = 0
    orig_read = lanes.LaneHistoryStore.read

    def counting_read(self, *args, **kwargs):
        nonlocal read_calls
        read_calls += 1
        return orig_read(self, *args, **kwargs)

    monkeypatch.setattr(lanes.LaneHistoryStore, "read", counting_read)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        instance,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="coordinator",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        direction="before",
        limit=3,
    )
    result = await instance.session_transcript(args, None)
    assert read_calls == 0
    assert result["mode"] == "replace"
    assert [r["id"] for r in result["events"]] == ["first-file-18", "first-file-19", "first-file-20"]
    assert recording.reads == [(None, 3, [18, 19, 20])]

    # Non-authoritative SQLite mirror was overwritten cleanly with the authoritative PACT page.
    await instance.flush_lane_mirrors()
    monkeypatch.setattr(lanes.LaneHistoryStore, "read", orig_read)
    mirrored = store.read(lane, "saved")
    assert mirrored is not None
    assert [r["id"] for r in mirrored["events"]] == ["first-file-18", "first-file-19", "first-file-20"]


@pytest.mark.asyncio
async def test_a_newly_opened_chat_brings_every_failed_turn_that_only_lens_kept(tmp_path, monkeypatch):
    """No recording holds why a turn failed, and a new reader knows nothing of it. The page brings it, each with the
    message it belongs to, and never among the recorded rows."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.channel_history import channel_viewer

    gateway, identity = "http://127.0.0.1:4100", ("overseer", "default")
    auth, recording = NexusAuth(gateway=gateway, bearer="test"), Recording(3)
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lane = (channel_viewer(gateway, *identity), LANE[1], LANE[2])
    kept = [row for turn in (1, 2, 3) for row in (
        {"id": f"message_{turn}", "messageId": f"message_{turn}", "role": "operator", "when": turn * 10, "text": "Please"},
        {"id": f"event:{turn}", "messageId": None, "role": "agent", "when": turn * 10 + 1, "text": f"Refused {turn}", "turnFailed": True})]
    lanes.keep_live(store, lane, kept, None, lambda: True, writer_id="before", write_epoch=1)
    # What the new reader has after the start: nothing.
    assert lanes.keep_live(store, lane, [], None, lambda: True, writer_id="after", write_epoch=1)[0] == []

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)
    monkeypatch.setattr(instance, "_captured_source", lambda _expected: asyncio.sleep(0, result=(None, gateway, auth)))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_gateway_session_transcript", lambda body: recording.read(body.anchor_row_id, body.limit))
    args = NexusSessionTranscriptArgs(name="coordinator", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway,
                                      syncLatest=True, direction="before", limit=3)
    page = await instance.session_transcript(args, None)
    assert [(turn["after"], turn["row"]["text"]) for turn in page["failedTurns"]] == [
        ("message_1", "Refused 1"), ("message_2", "Refused 2"), ("message_3", "Refused 3")]
    assert [row["id"] for row in page["events"]] == ["first-file-1", "first-file-2", "first-file-3"]
    # An earlier page brings them too, with its own cursors.
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _gateway: lane[0])
    monkeypatch.setattr(instance, "_resolve_gateway", lambda: asyncio.sleep(0, result=(gateway, "test")))
    earlier = await instance.session_transcript(args.model_copy(update={
        "sync_latest": False, "anchor_row_id": "3:3", "anchor_seq": 3}), None)
    assert [row["id"] for row in earlier["events"]] == ["first-file-1", "first-file-2"]
    assert earlier["failedTurns"] == page["failedTurns"] and earlier["cursors"]["before"] == page["cursors"]["before"]
    await instance.flush_lane_mirrors()
    assert "failedTurns" not in store.read(lane, "saved")

    # A copy that cannot be read costs only itself.
    def broken(*_args):
        raise ValueError("invalid observed lane copy")

    monkeypatch.setattr(lanes.LaneHistoryStore, "live_copy", broken)
    page = await instance.session_transcript(args, None)
    assert "failedTurns" not in page and len(page["events"]) == 3


@pytest.mark.asyncio
async def test_warm_sync_with_anchor_root_id_reads_pact_without_sqlite(tmp_path, monkeypatch):
    """warm incremental sync carrying anchorRootId catches up directly
    against Gateway PACT with zero SQLite reads even when SQLite is empty."""
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")
    recording = Recording(6)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        instance,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    read_calls = 0
    orig_read = lanes.LaneHistoryStore.read

    def counting_read(self, *args, **kwargs):
        nonlocal read_calls
        read_calls += 1
        return orig_read(self, *args, **kwargs)

    monkeypatch.setattr(lanes.LaneHistoryStore, "read", counting_read)

    # 1. Unchanged head: 1-row PACT probe, 0 SQLite reads, mode="append" with 0 events.
    held = NexusSessionTranscriptArgs(
        name="coordinator",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        direction="after",
        anchorRowId="6:6",
        anchorSeq=6,
        anchorRootId="first-file",
        limit=3,
    )
    unchanged = await instance.session_transcript(held, None)
    assert read_calls == 0
    assert unchanged["mode"] == "append"
    assert unchanged["events"] == []
    assert recording.reads == [(None, 1, [6])]

    # 2. New revisions 7..9: direct PACT catch-up returns only 7..9 (mode="append").
    recording.n = 9
    delta = await instance.session_transcript(held, None)
    assert delta["mode"] == "append"
    assert [r["id"] for r in delta["events"]] == ["first-file-7", "first-file-8", "first-file-9"]

    # 3. Replaced root_id: direct PACT returns fresh replace window.
    recording.root = "second-file"
    replaced = await instance.session_transcript(held, None)
    assert replaced["mode"] == "replace"
    assert [r["id"] for r in replaced["events"]] == ["second-file-7", "second-file-8", "second-file-9"]


@pytest.mark.asyncio
async def test_sqlite_failure_never_breaks_direct_pact_read(tmp_path, monkeypatch):
    """SQLite errors on the non-authoritative cache never fail cold or warm PACT reads."""
    import sqlite3
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")
    recording = Recording(8)

    def broken_sqlite(*_args, **_kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(lanes.LaneHistoryStore, "read", broken_sqlite)
    monkeypatch.setattr(lanes.LaneHistoryStore, "write", broken_sqlite)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        instance,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    cold = NexusSessionTranscriptArgs(
        name="coordinator",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        direction="before",
        limit=3,
    )
    res_cold = await instance.session_transcript(cold, None)
    assert res_cold["mode"] == "replace"
    assert [r["id"] for r in res_cold["events"]] == ["first-file-6", "first-file-7", "first-file-8"]

    recording.n = 10
    warm = NexusSessionTranscriptArgs(
        name="coordinator",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        direction="after",
        anchorRowId="8:8",
        anchorSeq=8,
        anchorRootId="first-file",
        limit=3,
    )
    res_warm = await instance.session_transcript(warm, None)
    assert res_warm["mode"] == "append"
    assert [r["id"] for r in res_warm["events"]] == ["first-file-9", "first-file-10"]


@pytest.mark.asyncio
async def test_session_transcript_returns_without_blocking_on_sqlite_mirror(
    tmp_path, monkeypatch
):
    """cold open and warm sync return immediately from PACT without
    waiting for the backup SQLite mirror write to complete."""
    import threading
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.channel_history import channel_viewer

    gateway = "http://127.0.0.1:4100"
    identity = ("overseer", "default")
    auth = NexusAuth(gateway=gateway, bearer="test")
    recording = Recording(20)

    write_started = threading.Event()
    allow_write = threading.Event()
    orig_write = lanes.LaneHistoryStore.write

    def slow_write(self, *args, **kwargs):
        write_started.set()
        assert allow_write.wait(timeout=5.0)
        return orig_write(self, *args, **kwargs)

    monkeypatch.setattr(lanes.LaneHistoryStore, "write", slow_write)

    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "g"
    instance._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    instance._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    instance._control_auth = SimpleNamespace(identity=lambda _scope: identity)
    monkeypatch.setattr(instance, "_has_explicit_credentials", lambda: False)

    async def captured(expected):
        assert expected == gateway
        return None, gateway, auth

    monkeypatch.setattr(instance, "_captured_source", captured)
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(
        instance,
        "_gateway_session_transcript",
        lambda body: recording.read(body.anchor_row_id, body.limit),
    )

    args = NexusSessionTranscriptArgs(
        name="coordinator",
        agentId=LANE[1],
        sessionId=LANE[2],
        expectedGatewayUrl=gateway,
        syncLatest=True,
        direction="before",
        limit=20,
    )
    # Must return immediately even while slow_write is blocked on allow_write.
    result = await asyncio.wait_for(instance.session_transcript(args, None), timeout=1.0)
    assert result["mode"] == "replace"
    assert len(result["events"]) == 20
    assert result["events"][-1]["id"] == "first-file-20"

    # Unblock the background backup mirror and verify backup cache catches up.
    allow_write.set()
    await instance.flush_lane_mirrors()
    assert write_started.is_set()
    store = lanes.LaneHistoryStore(tmp_path, gateway)
    lane = (channel_viewer(gateway, *identity), LANE[1], LANE[2])
    mirrored = store.read(lane, "saved")
    assert mirrored is not None
    assert [r["id"] for r in mirrored["events"]] == [f"first-file-{i}" for i in range(1, 21)]


@pytest.mark.asyncio
async def test_a_caller_on_a_slow_line_gets_the_newest_page_and_a_way_back_instead_of_a_long_catchup(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from lens_nexus import NexusAuth
    from lens_nexus_plugin.backend import NexusBackend

    recording = Recording(275)
    gateway = "http://127.0.0.1:4100"
    auth = NexusAuth(gateway=gateway, bearer="test")
    be = NexusBackend.__new__(NexusBackend)
    be._host = SimpleNamespace(storage_dir=tmp_path)
    be._session_source_generation = "g"
    be._portable_scope = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
    be._control_scope = SimpleNamespace(gateway=gateway, generation="g")
    be._control_auth = SimpleNamespace(identity=lambda _scope: ("overseer", "default"))
    monkeypatch.setattr(be, "_has_explicit_credentials", lambda *_args: False)
    monkeypatch.setattr(be, "_is_proven_local_gateway", lambda url: url == gateway)

    async def captured(_expected):
        return None, gateway, auth

    monkeypatch.setattr(be, "_captured_source", captured)
    monkeypatch.setattr(be, "_check_captured_source", lambda *_args: asyncio.sleep(0))
    monkeypatch.setattr(be, "_gateway_session_transcript", lambda body, **_: recording.read(body.anchor_row_id, body.limit))
    held = NexusSessionTranscriptArgs(
        name="maintainer", agentId=LANE[1], sessionId=LANE[2], expectedGatewayUrl=gateway, syncLatest=True,
        direction="after", anchorRowId="275:275", anchorSeq=275, anchorRootId="first-file", limit=20, maxCatchup=20)

    recording.n = 400
    newest = await be.session_transcript(held, None)
    assert newest["mode"] == "replace"
    assert [r["id"] for r in newest["events"]] == [f"first-file-{i}" for i in range(381, 401)]
    # What lies between is not skipped without a word: the page says where it goes on.
    assert newest["has_before"] is True and newest["cursors"]["before"] == {"row_id": "400:381"}

    recording.n = 410
    few = await be.session_transcript(held.model_copy(update={"anchor_row_id": "400:400", "anchor_seq": 400}), None)
    assert few["mode"] == "append"
    assert [r["id"] for r in few["events"]] == [f"first-file-{i}" for i in range(401, 411)]
