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
