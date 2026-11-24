import os
import sys

sys.path.insert(0, os.path.join(os.getcwd(), "plugins/lens.nexus"))
from lens_nexus_plugin.tests.test_occurrence_identity import frames, feed
from lens_nexus_plugin.tests.test_observe_recorder import FakeRecorder, _bound_reader


def test_foreign_run_terminal():
    reader = _bound_reader(FakeRecorder())
    reader._separate_recording = True
    feed(reader, frames(41, "**partial")[:2])
    assert "settled" not in reader.tail()[0]
    feed(reader, [frames(1, "new", boot="boot-B")[-1]])
    print("foreign boot terminal:", reader.tail())
    assert "settled" not in reader.tail()[0]


def test_stale_end_after_reopen():
    reader = _bound_reader(FakeRecorder())
    reader._separate_recording = True
    first, second = frames(41, "first"), frames(51, "**next")
    del first[3]["streamEventId"]
    feed(reader, first + second[:2])
    assert "settled" not in reader.tail()[1]
    feed(reader, [first[3]])
    print("replayed old END:", reader.tail())
    assert "settled" not in reader.tail()[1]


def test_start_content_end_positive_controls_and_buffer_eviction():
    from collections import deque

    for channel in ("TEXT", "REASONING"):
        reader = _bound_reader(FakeRecorder())
        reader._separate_recording = True
        mutations = []
        reader._on_mutation = mutations.append
        events = frames(41, "complete prefix and tail", terminal=False)
        for event in events:
            event["type"] = event["type"].replace("TEXT", channel)
        feed(reader, events)
        tail = reader.tail()
        assert len(tail) == 1
        assert tail[0]["text"] == "complete prefix and tail"
        assert tail[0].get("settled") is True
        assert any(
            m.get("op") == "upsert" and m.get("row", {}).get("settled") is True
            for m in mutations
        )

    # Evicting rows from _events must evict their markdown settlement proof too.
    evict_reader = _bound_reader(FakeRecorder())
    evict_reader._separate_recording = True
    evict_reader._events = deque(maxlen=4)
    for idx in range(10):
        feed(evict_reader, frames(100 + idx * 10, f"msg-{idx}", native=f"m-{idx}"))
    assert len(evict_reader._events) == 4
    assert len(evict_reader._markdown_settled_rows) == 4
    retained_ids = {id(ev) for ev in evict_reader._events}
    assert set(evict_reader._markdown_settled_rows) == retained_ids
    assert all(row.get("settled") is True for row in evict_reader.tail())
