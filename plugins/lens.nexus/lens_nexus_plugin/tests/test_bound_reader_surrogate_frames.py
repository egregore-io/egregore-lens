from collections import deque
from lens_nexus_plugin.tests.test_occurrence_identity import frames, feed
from lens_nexus_plugin.tests.test_observe_recorder import FakeRecorder, _bound_reader


def test_late_end_after_open_row_eviction():
    r = _bound_reader(FakeRecorder())
    r._separate_recording = True
    r._events = deque(maxlen=1)
    x = frames(41, "red", terminal=False)
    y = frames(51, "blue", native="other", terminal=False)
    feed(r, x[:3]+y[:3])
    feed(r, [{**x[3], "streamEventId": 54, "cursor": y[3]["cursor"]}])
    assert not getattr(r, "_markdown_settled_rows", {})
    assert r.tail()[0].get("settled") is not True


def test_replayed_start_after_content_does_not_launder_proof():
    for channel in ["TEXT", "REASONING"]:
        r = _bound_reader(FakeRecorder()); r._separate_recording = True
        events = frames(41, "partial", terminal=False)
        for event in events:
            event["type"] = event["type"].replace("TEXT", channel)
        feed(r, [events[2], events[0], events[3]])
        assert "settled" not in r.tail()[0]


def test_hash_of_valid_js_emoji_split_between_content_frames():
    r = _bound_reader(FakeRecorder()); r._separate_recording = True
    events = frames(41, "hello", terminal=False)
    events[1]["delta"] = chr(0xd83d)
    events[2]["delta"] = chr(0xde00)
    feed(r, events)
    assert r.tail()[0]["settled"] is True


def test_split_surrogate_content_settles_live_redraw_and_warm_tail_for_text_and_reasoning():
    for channel in ("TEXT", "REASONING"):
        mutations = []
        r = _bound_reader(FakeRecorder())
        r._separate_recording = True
        r._on_mutation = mutations.append
        events = frames(41, "hello", terminal=False)
        for event in events:
            event["type"] = event["type"].replace("TEXT", channel)
        events[1]["delta"] = "pre-" + chr(0xd83d)
        events[2]["delta"] = chr(0xde00) + "-post"
        feed(r, events)
        expected_text = "pre-" + chr(0xd83d) + chr(0xde00) + "-post"
        attested_redraws = [
            m["row"]
            for m in mutations
            if m.get("op") == "upsert" and m.get("row", {}).get("settled") is True
        ]
        assert len(attested_redraws) == 1
        assert attested_redraws[0]["text"] == expected_text
        tail = r.tail()
        assert len(tail) == 1
        assert tail[0]["text"] == expected_text
        assert tail[0]["settled"] is True
