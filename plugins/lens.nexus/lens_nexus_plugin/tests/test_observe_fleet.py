"""topic_event_from_frame: only subscribed reserved-topic developer events pass."""

from lens_nexus_plugin.projections.observe import (
    FLEET_STATUS_TOPIC,
    fresh_socket_subscribe_frames,
    topic_event_from_frame,
)

TOPICS = (FLEET_STATUS_TOPIC,)


def _frame(event):
    return {"type": "developer.event", "event": event}


def test_extracts_subscribed_topic_event_any_kind():
    event = {
        "kind": "agent_lifecycle",
        "topic": FLEET_STATUS_TOPIC,
        "seq": 7,
        "ts": 1,
        "sessionId": "s_x",
        "lifecycle": "status",
        "data": {"presence": "offline", "paused": False},
    }
    assert topic_event_from_frame(_frame(event), TOPICS) == event
    other_kind = {**event, "kind": "something_new"}
    assert topic_event_from_frame(_frame(other_kind), TOPICS) == other_kind


def test_rejects_non_developer_frames():
    assert topic_event_from_frame({"t": "subscribe.ack"}, TOPICS) is None
    assert topic_event_from_frame({"type": "RUN_STARTED"}, TOPICS) is None
    assert topic_event_from_frame("garbage", TOPICS) is None
    assert topic_event_from_frame(None, TOPICS) is None


def test_rejects_unsubscribed_topics():
    assert (
        topic_event_from_frame(
            _frame({"kind": "agent_lifecycle", "topic": "sys.other.topic"}), TOPICS
        )
        is None
    )


def test_fresh_socket_subscribes_from_zero_not_the_stored_cursor():
    """Daemon topic seqs are boot-scoped: resubscribing with a cursor from an
    older boot silently drops every post-restart event (seq > afterSeq filters
    on both sides, and no gap frame fires for a cursor AHEAD of the ring). A
    fresh socket must subscribe from 0 and reset its local cursors."""
    cursors = {FLEET_STATUS_TOPIC: 500, "sys.other.topic": 42}

    frames = fresh_socket_subscribe_frames(cursors)

    assert frames == [
        {"t": "subscribe", "topic": FLEET_STATUS_TOPIC, "afterSeq": 0},
        {"t": "subscribe", "topic": "sys.other.topic", "afterSeq": 0},
    ]
    assert cursors == {FLEET_STATUS_TOPIC: 0, "sys.other.topic": 0}


def test_fresh_socket_resumes_from_after_seq_when_stream_epoch_is_negotiated():
    """T-1159: Once the Gateway negotiates a streamEpoch, reconnects resume from
    each topic's last received afterSeq instead of resetting to 0."""
    cursors = {FLEET_STATUS_TOPIC: 500, "sys.message.thread.ops": 42}

    frames = fresh_socket_subscribe_frames(cursors, stream_epoch="boot-abc")

    assert frames == [
        {"t": "subscribe", "topic": FLEET_STATUS_TOPIC, "afterSeq": 500, "streamEpoch": "boot-abc"},
        {"t": "subscribe", "topic": "sys.message.thread.ops", "afterSeq": 42, "streamEpoch": "boot-abc"},
    ]
    assert cursors == {FLEET_STATUS_TOPIC: 500, "sys.message.thread.ops": 42}


def test_topic_event_reader_stop_exits_idle_websocket_promptly(monkeypatch):
    """stop() must cancel an idle ws receive immediately so replaced readers
    never leak zombie nexus-topic-events threads or open sockets (T-645)."""
    import asyncio
    import threading
    from lens_nexus_plugin.projections import observe as observe_mod

    connected = threading.Event()
    closed = threading.Event()
    emitted: list[dict] = []

    class _IdleWs:
        close_code = None

        async def send_json(self, _frame):
            return None

        def __aiter__(self):
            return self

        async def __anext__(self):
            connected.set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                closed.set()
                raise
            raise StopAsyncIteration

    class _FakeWsCtx:
        async def __aenter__(self):
            return _IdleWs()

        async def __aexit__(self, *args):
            closed.set()
            return False

    class _FakeSession:
        def __init__(self, **_kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        def ws_connect(self, *_args, **_kw):
            return _FakeWsCtx()

    async def _emit(event):
        emitted.append(event)

    monkeypatch.setattr(observe_mod.aiohttp, "ClientSession", _FakeSession)
    reader = observe_mod.TopicEventReader(
        "http://127.0.0.1:4100", {}, TOPICS, _emit
    )
    try:
        assert connected.wait(timeout=2.0), "mock websocket never connected"
        assert reader.live is True
        reader.stop()
        reader._thread.join(timeout=2.0)
        assert not reader._thread.is_alive(), "TopicEventReader thread leaked after stop()"
        assert closed.is_set()
        assert reader.live is False
        assert emitted == []
    finally:
        reader.stop()
        reader._thread.join(timeout=1.0)
