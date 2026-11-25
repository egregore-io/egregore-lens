"""A live stream that re-emits old user inputs is history, not live (2026-11-25).

Fixture: a read-only capture of trisha's live socket (gateway_user_replay.ndjson,
trimmed): right after connect the Gateway sends one RUN_STARTED and her old
user inputs as new frames, streamEventId 1..2278, in the current boot's
cursor space, then closes 1013. Their newest four are the stale rows Earl
saw above an 18:10 reply (the "Board and records lane" notice and his three
13:55-13:57 channel messages). The real stream was at ~9700 at the time.
"""

from __future__ import annotations

import json
from pathlib import Path

from lens_nexus_plugin.tests.test_observe_stream import _feed, _reader

FIXTURE = Path(__file__).parent / "fixtures" / "gateway_user_replay.ndjson"
EPOCH = "boot_9e6f4f4acdc641b2a431fbba7df5b70b"


def _replay_frames() -> list[dict]:
    frames = [json.loads(line) for line in FIXTURE.read_text().splitlines() if line.strip()]
    return [frame for frame in frames if "type" in frame]


def _frame(kind: str, stream_id: int, **fields) -> dict:
    return {"type": kind, "streamEventId": stream_id, "epoch": EPOCH, **fields}


def _user(stream_id: int, text: str) -> list[dict]:
    message = f"s_trisha:stream:{stream_id}:user:1"
    return [
        _frame("TEXT_MESSAGE_START", stream_id, messageId=message, role="user"),
        _frame("TEXT_MESSAGE_CONTENT", stream_id, messageId=message, delta=text),
        _frame("TEXT_MESSAGE_END", stream_id, messageId=message),
    ]


def _agent(stream_id: int, text: str) -> list[dict]:
    message = f"s_trisha:stream:{stream_id}:text:1"
    return [
        _frame("TEXT_MESSAGE_START", stream_id, messageId=message, role="assistant"),
        _frame("TEXT_MESSAGE_CONTENT", stream_id, messageId=message, delta=text),
        _frame("TEXT_MESSAGE_END", stream_id, messageId=message),
    ]


def _tool(stream_id: int, tool_id: str) -> list[dict]:
    return [
        _frame("TOOL_CALL_START", stream_id, toolCallId=tool_id, toolCallName="Bash"),
        _frame("TOOL_CALL_RESULT", stream_id + 1, toolCallId=tool_id, content="ok", status="completed"),
    ]


def _connect(reader, frames: list[dict]) -> None:
    reader._begin_connection()  # what _run_ws_once does once the socket is open
    for frame in frames:
        _feed(reader, frame)


def _texts(reader) -> list[str]:
    return [row.get("text") or (row.get("tool") or {}).get("name") for row in reader.tail(limit=5000)]


def _upserted_texts(mutations: list[dict]) -> list[str]:
    return [m["row"].get("text", "") for m in mutations if m.get("op") == "upsert" and m.get("row")]


def test_the_replay_after_connect_never_becomes_live_rows():
    mutations: list[dict] = []
    reader = _reader(mutations)
    replay = _replay_frames()
    assert sum(1 for f in replay if f["type"] == "TEXT_MESSAGE_START") == 23
    _connect(reader, replay)
    # The real run continues: a tool call and the reply from Earl's screenshot.
    _connect(reader, _tool(9727, "toolu_live") + _agent(9729, "**quill:** you are right"))
    assert _texts(reader) == ["Bash", "**quill:** you are right"]
    assert not any("nexus-batch" in text or "task-notification" in text for text in _upserted_texts(mutations))


def test_a_reconnect_storm_does_not_multiply_rows():
    mutations: list[dict] = []
    reader = _reader(mutations)
    for _ in range(4):  # the socket closes 1013 after each replay
        _connect(reader, _replay_frames())
        reader._end_connection()
    _connect(reader, _agent(9729, "live reply"))
    _connect(reader, _replay_frames())
    reader._end_connection()
    assert _texts(reader) == ["live reply"]


def test_real_inputs_right_before_the_first_real_event_are_kept_in_order():
    reader = _reader([])
    frames = [_frame("RUN_STARTED", 9739)] + _user(9739, "first input") + _user(9740, "second input")
    _connect(reader, frames + _tool(9742, "toolu_a") + _agent(9744, "answer"))
    assert _texts(reader) == ["first input", "second input", "Bash", "answer"]


def test_a_replay_burst_is_dropped_but_a_real_input_in_the_same_connect_is_kept():
    reader = _reader([])
    burst = [_frame("RUN_STARTED", 1)] + _user(1, "old one") + _user(2, "old two")
    real = [_frame("RUN_STARTED", 9800)] + _user(9800, "new input") + _agent(9802, "reply")
    _connect(reader, burst + real)
    assert _texts(reader) == ["new input", "reply"]


def test_a_new_message_that_repeats_old_text_is_shown():
    reader = _reader([])
    old_text = "I think you have a subagent working right?"
    _connect(reader, [_frame("RUN_STARTED", 1)] + _user(1, old_text) + _agent(9700, "earlier reply"))
    _connect(reader, _user(9710, old_text) + _agent(9712, "yes"))
    assert _texts(reader) == ["earlier reply", old_text, "yes"]


def test_an_old_input_re_emitted_mid_stream_is_dropped():
    reader = _reader([])
    _connect(reader, _agent(9700, "reply"))
    for frame in _user(12, "an input from hours ago") + _agent(9701, "next reply"):
        _feed(reader, frame)
    assert _texts(reader) == ["reply", "next reply"]
