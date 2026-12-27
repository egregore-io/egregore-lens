import json
from urllib.parse import parse_qs, urlsplit

import pytest

from lens_nexus_plugin.tests.test_observe_stream import _reader, _feed


def bound(events):
    reader = _reader(events)
    reader._base_url = "http://localhost:4100"
    reader.expected_agent_id = "a_org"
    reader.expected_session_id = "s_org"
    _feed(reader, {"t": "session.bound", "agentId": "a_org", "sessionId": "s_org"})
    events.clear()
    return reader


def preview(**fields):
    return {"type": "CUSTOM", "name": "nexus.text_preview", "value": {
        "sessionId": "s_org", "agentId": "a_org", "previewId": "p",
        "offset": 0, "seq": 0, "delta": "🌱a", "done": False, **fields,
    }}


def clear(reason, **fields):
    return {"type": "CUSTOM", "name": "nexus.text_preview_clear", "value": {
        "sessionId": "s_org", "agentId": "a_org", "previewId": "p", "reason": reason, **fields,
    }}


def test_only_local_bound_display_opts_in():
    reader = bound([])
    assert "preview=1" in reader._display_ws_url()
    reader._separate_recording = True
    assert "preview=1" in reader._display_ws_url()
    assert "preview" not in parse_qs(urlsplit(reader._ws_url()).query)
    reader.expected_node = "peer"
    assert "preview" not in reader._display_ws_url()
    reader.expected_node = reader.expected_agent_id = None
    assert "preview" not in reader._display_ws_url()


def test_preview_never_advances_or_records():
    events = []
    reader = bound(events)
    reader._last_stream_id = "42"
    reader._record_provenance = lambda *_: pytest.fail("preview entered provenance")
    for event in [preview(agentId="foreign"), preview(sessionId="foreign"), preview(),
                  preview(offset=2, seq=1, delta="!", done=True),
                  clear("canonical_text", messageId="m")]:
        _feed(reader, event)
        reader._consume_recording_message(json.dumps(event))
    assert [m["preview"] for m in events] == [
        {"id": "p", "offset": 0, "delta": "🌱a"},
        {"id": "p", "offset": 2, "delta": "!"},
        {"id": "p", "messageId": "m"},
    ]
    assert reader._last_stream_id == "42"
    assert not reader.tail() and not reader._pending_record_rows and not reader.turn_active


def test_gap_poison_and_recovery():
    events = []
    reader = bound(events)
    for event in [preview(), preview(offset=3, seq=1), preview(offset=2, seq=2), preview(),
                  preview(previewId="next"), clear("stream_abort"),
                  clear("runtime_stopped", previewId=None)]:
        _feed(reader, event)
    assert [m["preview"] and m["preview"]["id"] for m in events] == ["p", None, "next", None]


@pytest.mark.parametrize("reason", ["turn_end", "stream_abort", "runtime_stopped", "tool_call"])
def test_clear_requires_exact_owner(reason):
    events = []
    reader = bound(events)
    _feed(reader, preview())
    _feed(reader, clear(reason, sessionId="other"))
    assert len(events) == 1
    _feed(reader, clear(reason))
    assert events[-1]["preview"] is None


@pytest.mark.parametrize("kind", ["RUN_FINISHED", "RUN_ERROR"])
def test_turn_end_without_a_clear(kind):
    events = []
    reader = bound(events)
    _feed(reader, preview())
    _feed(reader, {"type": kind, "runId": "r"})
    assert [m["preview"] for m in events if m["op"] == "text_preview"][-1] is None


def test_unbound_or_cursor_bearing_preview_is_never_projected():
    events = []
    reader = bound(events)
    _feed(reader, {**preview(), "cursor": "bogus:7"})
    reader._live_source_bound = None
    _feed(reader, preview(previewId="fresh"))
    assert not events
    assert reader._handshake_resume_cursor_locked() is None
