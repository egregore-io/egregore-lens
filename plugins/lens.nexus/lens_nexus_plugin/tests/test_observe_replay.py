"""A live stream that re-emits old user inputs is history, not live.

Fixture: invented frames in the shape of a live socket (gateway_user_replay.ndjson):
on connect the Gateway sends one RUN_STARTED and the session's old user
inputs as new frames, streamEventId 1..2278, in the current boot's cursor
space, then closes 1013. Their newest four are the stale rows an operator saw
above a newer reply. That reader had already shown that boot up to ~9700.

Governing rule (Lens review of 6ba726d7): a real new input is never held or
dropped; only a positively identified re-emission is.
"""

from __future__ import annotations

import json
from pathlib import Path

from lens_nexus_plugin.tests.test_observe_stream import _feed, _reader

FIXTURE = Path(__file__).parent / "fixtures" / "gateway_user_replay.ndjson"
EPOCH = "boot_012345670001f6fe1202280c706523a4"


def _replay_frames() -> list[dict]:
    frames = [json.loads(line) for line in FIXTURE.read_text().splitlines() if line.strip()]
    return [frame for frame in frames if "type" in frame]


def _frame(kind: str, stream_id: int | None, epoch: str | None = EPOCH, **fields) -> dict:
    frame = {"type": kind, **fields}
    if stream_id is not None:
        frame["streamEventId"] = stream_id
    if epoch is not None:
        frame["epoch"] = epoch
    return frame


def _user(stream_id: int, text: str, epoch: str | None = EPOCH, end_id: bool = True) -> list[dict]:
    message = f"s_translator:stream:{stream_id}:user:{epoch}"
    return [
        _frame("TEXT_MESSAGE_START", stream_id, epoch, messageId=message, role="user"),
        _frame("TEXT_MESSAGE_CONTENT", stream_id, epoch, messageId=message, delta=text),
        _frame("TEXT_MESSAGE_END", stream_id if end_id else None, epoch, messageId=message),
    ]


def _agent(stream_id: int, text: str, epoch: str | None = EPOCH) -> list[dict]:
    message = f"s_translator:stream:{stream_id}:text:{epoch}"
    return [
        _frame("TEXT_MESSAGE_START", stream_id, epoch, messageId=message, role="assistant"),
        _frame("TEXT_MESSAGE_CONTENT", stream_id, epoch, messageId=message, delta=text),
        _frame("TEXT_MESSAGE_END", stream_id, epoch, messageId=message),
    ]


def _tool(stream_id: int, tool_id: str) -> list[dict]:
    return [
        _frame("TOOL_CALL_START", stream_id, toolCallId=tool_id, toolCallName="Bash"),
        _frame("TOOL_CALL_RESULT", stream_id + 1, toolCallId=tool_id, content="ok", status="completed"),
    ]


def _connect(reader) -> None:
    """A socket opened. 6ba726d7 held inputs from here; nothing may be held now."""
    hook = getattr(reader, "_begin_connection", None)
    if hook is not None:
        hook()


def _send(reader, frames: list[dict]) -> None:
    for frame in frames:
        _feed(reader, frame)


def _texts(reader) -> list[str]:
    return [row.get("text") or (row.get("tool") or {}).get("name") for row in reader.tail(limit=5000)]


def _upserted(mutations: list[dict]) -> list[str]:
    return [m["row"].get("text", "") for m in mutations if m.get("op") == "upsert" and m.get("row")]


def _stale(text: str) -> bool:
    return "nexus-batch" in text or "task-notification" in text


def test_a_replay_after_the_reader_showed_its_boot_never_becomes_rows():
    mutations: list[dict] = []
    reader = _reader(mutations)
    _connect(reader)
    _send(reader, _agent(9700, "earlier reply"))
    replay = _replay_frames()
    assert sum(1 for f in replay if f["type"] == "TEXT_MESSAGE_START") == 23
    _send(reader, replay)
    _send(reader, _tool(9727, "toolu_live") + _agent(9729, "**quartermaster:** you are right"))
    assert _texts(reader) == ["earlier reply", "Bash", "**quartermaster:** you are right"]
    assert not any(_stale(text) for text in _upserted(mutations))


def test_a_reconnect_storm_does_not_multiply_rows():
    reader = _reader([])
    _connect(reader)
    _send(reader, _agent(9729, "live reply"))
    for _ in range(4):  # the socket closes 1013 after each replay
        _send(reader, _replay_frames())
    assert _texts(reader) == ["live reply"]


def test_the_first_input_on_a_new_connection_shows_at_once():
    reader = _reader([])
    _connect(reader)
    _send(reader, [_frame("RUN_STARTED", 3)] + _user(3, "hello, are you there?"))
    assert _texts(reader) == ["hello, are you there?"]


def test_a_daemon_restart_without_epochs_never_drops_new_inputs():
    # Reviewer probe P1: ids restart from 1 after a restart; frames carry no epoch.
    reader = _reader([])
    _connect(reader)
    _send(reader, _agent(500, "before the restart", epoch=None))
    for stream_id in (3, 120, 435):
        _send(reader, _user(stream_id, f"after the restart {stream_id}", epoch=None))
    assert _texts(reader)[1:] == ["after the restart 3", "after the restart 120", "after the restart 435"]


def test_a_new_boot_starts_its_own_count():
    reader = _reader([])
    _send(reader, _agent(9700, "old boot reply"))
    _send(reader, _user(4, "first input of the new boot", epoch="boot_new"))
    assert _texts(reader) == ["old boot reply", "first input of the new boot"]


def test_an_end_frame_without_a_stream_id_still_completes_its_message():
    # Reviewer probe P1: TEXT_MESSAGE_END legitimately omits streamEventId.
    reader = _reader([])
    _send(reader, _agent(9700, "reply"))
    _connect(reader)  # a reconnect: the next frames open the new socket
    _send(reader, _user(9701, "next question", end_id=False) + _agent(9702, "answer"))
    assert _texts(reader) == ["reply", "next question", "answer"]
    assert not reader._open_messages


def test_an_input_sharing_its_id_with_the_next_event_is_kept():
    # Reviewer probe P2: a user frame and the first non-user event share an id.
    reader = _reader([])
    _send(reader, _agent(9700, "reply"))
    _connect(reader)  # a reconnect: the next frames open the new socket
    _send(reader, _user(9720, "same id input") + _tool(9720, "toolu_same"))
    assert _texts(reader) == ["reply", "same id input", "Bash"]


def test_run_errors_and_finishes_without_ids_lose_nothing():
    reader = _reader([])
    _connect(reader)
    _send(reader, _user(9800, "my question") + [_frame("RUN_ERROR", None), _frame("RUN_FINISHED", None)])
    assert _texts(reader) == ["my question"]


def test_a_new_message_that_repeats_old_text_is_shown():
    reader = _reader([])
    old_text = "I think you have a subagent working right?"
    _send(reader, _agent(9700, "earlier reply"))
    _send(reader, _user(9710, old_text) + _agent(9712, "yes"))
    assert _texts(reader) == ["earlier reply", old_text, "yes"]


def test_an_old_input_re_emitted_mid_stream_is_dropped_with_all_its_frames():
    reader = _reader([])
    _send(reader, _agent(9700, "reply"))
    _send(reader, _user(12, "an input from hours ago", end_id=False) + _agent(9701, "next reply"))
    assert _texts(reader) == ["reply", "next reply"]
    assert not reader._open_messages
