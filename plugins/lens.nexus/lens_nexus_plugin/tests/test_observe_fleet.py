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
