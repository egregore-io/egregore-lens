"""topic_event_from_frame: only subscribed reserved-topic developer events pass."""

from lens_nexus.observe import FLEET_STATUS_TOPIC, topic_event_from_frame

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
