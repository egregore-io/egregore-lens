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

import base64
import itertools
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


def test_bundled_restore_history_bracket_before_native_snapshot_is_not_work(monkeypatch):
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", "/fixture")
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    mutations = []
    reader = ObserveReader("http://127.0.0.1:4100", {}, "organizer",
                           expected_agent_id="a_one", expected_session_id="s_one",
                           on_mutation=mutations.append)
    reader.live = True
    reader._live_source_bound = (reader._base_url, "a_one", "s_one")
    _send(reader, [_frame("RUN_STARTED", 1)] + _agent(2, "Earlier answer"))
    assert _texts(reader) == ["Earlier answer"]
    assert not reader.turn_active
    assert not any(m.get("op") == "turn_active" for m in mutations)

    def snapshot(revision, state, active):
        _feed(reader, {
            "t": "queue.snapshot", "target": "organizer", "sessionId": "s_one",
            "commands": [], "revision": revision, "seq": revision,
            "steerCapability": "interrupt_and_send", "turnActive": active,
            "observation": {"sessionId": "s_one", "owner": "boot", "revision": revision,
                            "state": state, "steerCapability": "interrupt_and_send"},
        })

    snapshot(0, "unknown", False)
    assert not reader.turn_active
    snapshot(1, "nativeOpen", True)
    assert reader.turn_active
    snapshot(2, "verifiedIdle", False)
    _feed(reader, _frame("RUN_STARTED", 3, createdAt=reader._local_observe_start_ms - 1000))
    assert not reader.turn_active


def _reopen_probes():
    """Replay external desktop evidence when supplied, or its shared wire shape."""
    import os

    folder = os.getenv("LENS_REOPEN_PROBES")
    if folder:
        paths = sorted(Path(folder).glob("probe_reopen_*.json"))
        assert len(paths) == 5
        for path in paths:
            yield json.loads(path.read_text())["observe_tail_2"]
        return
    yield {
        "live": True, "activityLive": False, "turnActive": True, "events": [],
        "queue": {
            "target": "Sample", "sessionId": "s_sample", "commands": [], "seq": 0,
            "revision": 0, "turnActive": False, "steerCapability": "interrupt_and_send",
            "observation": {
                "sessionId": "s_sample", "state": "unknown", "owner": "b_sample",
                "revision": 0, "steerCapability": "interrupt_and_send",
            },
        },
        "deliveryEvents": [{"kind": "runtime_revived", "agentId": "a_sample", "sessionId": "s_sample"}],
    }


def test_reopen_status_bracket_never_publishes_a_turn(monkeypatch):
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.delenv("LENS_BUNDLED_NEXUS_DIR", raising=False)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    for tail in _reopen_probes():
        queue = tail["queue"]
        delivery, = tail["deliveryEvents"]
        assert tail["turnActive"] and not tail["activityLive"] and not queue["turnActive"]
        assert not tail["events"] and delivery["kind"] == "runtime_revived"
        for position in range(3):
            mutations = []
            reader = ObserveReader("http://127.0.0.1:4100", {}, queue["target"],
                                   expected_agent_id=delivery["agentId"], expected_session_id=queue["sessionId"],
                                   on_mutation=mutations.append)
            reader.live = True
            reader.turn_active = position == 0  # stale hint from a previous socket
            _feed(reader, {"t": "session.bound", "agentId": delivery["agentId"], "sessionId": queue["sessionId"]})
            frames = [_frame("RUN_STARTED", 1), _frame("CUSTOM", 1, name="nexus.delivery_status", value=delivery)]
            frames.insert(position, {"t": "queue.snapshot", **queue})
            _send(reader, frames)
            assert reader.queue_live and not reader.activity_live
            assert not reader.turn_active
            assert not any(m.get("op") == "turn_active" and m["turnActive"] for m in mutations)
            assert any(m["op"] == "delivery_status" for m in mutations)
            _feed(reader, {"t": "queue.snapshot", **queue, "seq": 1, "turnActive": True,
                           "observation": {**queue["observation"], "state": "nativeOpen", "revision": 1}})
            _send(reader, _agent(2, "Live reply") + _tool(3, "tool_one"))
            assert reader.turn_active and reader.activity_live
            assert _texts(reader) == ["Live reply", "Bash"]


FREE_LIMIT = (
    "Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep "
    'going, or switch models.: {\n  "service": "session",\n  "errorName": "provider.free-limit"\n}'
)


def test_a_reader_knows_why_the_last_turn_failed_until_another_one_starts():
    """The Gateway replays a failed turn to a late reader as this bracket, without a delivery event."""
    mutations = []
    reader = _reader([])
    reader._on_mutation = mutations.append
    _send(reader, [_frame("RUN_STARTED", 10), _frame("RUN_ERROR", 11, message=FREE_LIMIT, code=-32603)])
    assert reader.last_turn_error == FREE_LIMIT
    assert reader.turn_active is False
    _send(reader, [_frame("RUN_STARTED", 12)])
    assert reader.last_turn_error is None
    _send(reader, [_frame("RUN_FINISHED", 13)])
    assert reader.last_turn_error is None


def test_a_failed_turn_never_carries_a_key():
    reader = _reader([])
    _send(reader, [_frame("RUN_STARTED", 10), _frame("RUN_ERROR", 11, message="Incorrect API key provided: sk-made…1234")])
    assert reader.last_turn_error == "Incorrect API key provided: [key removed]"


# Recorded from an agent without a window: one turn that failed after its start, one that was answered,
# one whose agent was killed.
# Nexus owns the turns of such an agent, and every snapshot says so.
OWNED = Path(__file__).parents[2] / "tests" / "fixtures" / "owned_turns.json"
MUTATIONS = OWNED.with_name("owned_turn_mutations.json")
WRONG_KEY = "Authentication required: provider authentication required"


def _owned_turn(name: str, turn: int = 0) -> list[dict]:
    """The recorded frames. `turn` makes a later one of them: the counts go on, the message is another."""
    frames = [step["frame"] for step in json.loads(OWNED.read_text())[name]]
    if turn:
        frames = [frame for frame in frames if frame.get("t") not in ("session.bound", "acp.requests.snapshot") and frame.get("seq") != 0]
    text = json.dumps(frames).replace("prompt_1", f"prompt_{turn + 1}").replace("cmd_1", f"cmd_{turn + 1}").replace("msg_1", f"msg_{turn + 1}").replace("turn_session_1", f"turn_session_{turn + 1}")
    frames = json.loads(text)
    for frame in frames:
        frame.pop("cursor", None)
        if "streamEventId" in frame:
            frame["streamEventId"] += 100 * turn
        if frame.get("t") == "queue.snapshot":
            frame["seq"] += 4 * turn
            frame["revision"] += 4 * turn
            frame["observation"]["revision"] += 3 * turn
    return frames


def _owned_reader(monkeypatch, mutations: list[dict]):
    from lens_nexus_plugin.projections.observe import ObserveReader

    monkeypatch.delenv("LENS_BUNDLED_NEXUS_DIR", raising=False)
    monkeypatch.setattr(ObserveReader, "_run", lambda self: None)
    reader = ObserveReader("http://127.0.0.1:1", {}, "one", expected_agent_id="agent", expected_session_id="session",
                           on_mutation=mutations.append)
    reader.live = True
    return reader


def _until(frames: list[dict], kind: str) -> int:
    return next(i for i, frame in enumerate(frames) if frame.get("type") == kind) + 1


def _failures(mutations: list[dict]) -> list:
    return [m["turnError"] for m in mutations if m["op"] == "turn_failure"]


def test_the_chat_tests_use_what_the_bridge_makes_of_the_recorded_turns(monkeypatch):
    made = {}
    for name in ("fails", "answers", "killed"):
        made[name] = []
        reader = _owned_reader(monkeypatch, made[name])
        _send(reader, [step["frame"] for step in json.loads(OWNED.read_text())[name]])
    kept = json.loads(MUTATIONS.read_text())
    for name, mutations in made.items():
        steps = [{k: m[k] for k in m if k != "laneKey"} for m in mutations if m["op"] in ("queue_snapshot", "turn_failure", "turn_active")]
        assert steps == kept[name]


def test_a_turn_nexus_owns_ends_with_its_failure(monkeypatch):
    mutations = []
    reader = _owned_reader(monkeypatch, mutations)
    frames = _owned_turn("fails")
    failed = _until(frames, "RUN_ERROR")
    _send(reader, frames[:failed - 1])
    assert reader._accepted_native_observation_owner == "owner"
    assert reader.turn_active is True and reader.last_turn_error is None
    _send(reader, frames[failed - 1:failed])
    assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY
    # Named once more, then only "unknown": neither opens it again nor wipes the reason.
    opened = next(f for f in frames if (f.get("observation") or {}).get("state") == "nativeOpen")
    _send(reader, [opened, *frames[failed:], frames[failed - 1]])
    assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY
    assert _failures(mutations) == [WRONG_KEY]


def test_another_turn_clears_the_failure(monkeypatch):
    mutations = []
    reader = _owned_reader(monkeypatch, mutations)
    _send(reader, _owned_turn("fails"))
    again = _owned_turn("answers", 1)
    opens = next(i for i, f in enumerate(again) if (f.get("observation") or {}).get("state") == "nativeOpen") + 1
    _send(reader, again[:opens])
    assert reader.turn_active is True and reader.last_turn_error is None
    _send(reader, again[opens:])
    assert reader.turn_active is False and reader.last_turn_error is None
    _send(reader, _owned_turn("fails", 2))
    assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY


def test_a_reader_that_comes_after_the_failure_learns_of_it(monkeypatch):
    mutations = []
    reader = _owned_reader(monkeypatch, mutations)
    frames = _owned_turn("fails")
    bound = [f for f in frames if f.get("t") == "session.bound"]
    last = [f for f in frames if f.get("t") == "queue.snapshot"][-1]
    _send(reader, [*bound, last, *[f for f in frames if "type" in f]])
    assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY
    assert _failures(mutations) == [WRONG_KEY]


def _opened(frames: list[dict], more: int = 0) -> dict:
    """The turn's "open" snapshot, or one with a higher count: that goes up within a turn, too."""
    frame = json.loads(json.dumps([f for f in frames if (f.get("observation") or {}).get("state") == "nativeOpen"][-1]))
    frame["observation"]["revision"] += more
    return frame


def test_a_turn_that_fails_before_it_is_called_open_stays_failed(monkeypatch):
    for earlier in (False, True):
        mutations = []
        reader = _owned_reader(monkeypatch, mutations)
        if earlier:
            _send(reader, _owned_turn("answers"))
        frames = _owned_turn("fails", int(earlier))
        start, failure = (next(f for f in frames if f.get("type") == kind) for kind in ("RUN_STARTED", "RUN_ERROR"))
        before = frames[:frames.index(start)]
        # Start, failure, and only then "open" and "unknown".
        _send(reader, [*before, start, failure, _opened(frames)])
        assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY
        _send(reader, [frames[-2]])
        assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY
        # The next one opens with its run. "Open" alone may still be a word about the failed one.
        again = _owned_turn("answers", 2)
        _send(reader, [_opened(again)])
        assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY
        _send(reader, [next(f for f in again if f.get("type") == "RUN_STARTED")])
        assert reader.turn_active is True and reader.last_turn_error is None


def test_a_higher_count_within_the_failed_turn_opens_no_other(monkeypatch):
    """The killed agent's turn went from 1 to 2 while it was open."""
    killed = [f["observation"] for f in _owned_turn("killed") if f.get("t") == "queue.snapshot"]
    assert [(o["state"], o["revision"]) for o in killed][1:3] == [("nativeOpen", 1), ("nativeOpen", 2)]
    mutations = []
    reader = _owned_reader(monkeypatch, mutations)
    frames = _owned_turn("fails")
    _send(reader, [*frames[:_until(frames, "RUN_ERROR")], _opened(frames, 1)])
    assert reader.turn_active is False and reader.last_turn_error == WRONG_KEY


def test_another_turn_opens_even_if_the_failed_one_was_never_called_over(monkeypatch):
    again = _owned_turn("answers", 1)
    start = next(f for f in again if f.get("type") == "RUN_STARTED")
    for order in ([start, _opened(again)], [_opened(again), start]):
        reader = _owned_reader(monkeypatch, [])
        frames = _owned_turn("fails")
        _send(reader, [*frames[:_until(frames, "RUN_ERROR")], *order])
        assert reader.turn_active is True and reader.last_turn_error is None


def test_an_old_failure_does_not_stand_while_a_later_turn_is_open(monkeypatch):
    """Replayed to a late reader: the failed turn, then the start of the one that runs now."""
    mutations = []
    reader = _owned_reader(monkeypatch, mutations)
    frames, again = _owned_turn("fails"), _owned_turn("answers", 1)
    bound = [f for f in frames if f.get("t") == "session.bound"]
    opened = next(f for f in again if (f.get("observation") or {}).get("state") == "nativeOpen")
    _send(reader, [*bound, opened, *[f for f in frames if "type" in f], next(f for f in again if f.get("type") == "RUN_STARTED")])
    assert reader.turn_active is True and reader.last_turn_error is None
    assert _failures(mutations) == [WRONG_KEY, None]


def test_a_refusal_is_kept_for_the_next_start_of_lens(monkeypatch, tmp_path):
    """Lens and its Nexus end together: nobody else remembers the failed turn, and its line was only ever live."""
    import time
    from types import SimpleNamespace

    from lens_nexus_plugin import lane_history
    from lens_nexus_plugin.backend import NexusBackend, _cached_live_unfinished_tools
    from lens_nexus_plugin.projections.observe import ObserveReader

    gateway, lane = "http://127.0.0.1:1", ("viewer", "agent", "session")
    sent = []
    backend = NexusBackend.__new__(NexusBackend)
    backend._host = SimpleNamespace(storage_dir=tmp_path)
    backend._session_source_generation = "epoch"
    monkeypatch.setattr(backend, "_channel_history_viewer", lambda _url: "viewer")
    hooks = []
    reader = _owned_reader(monkeypatch, [])
    backend._observers = SimpleNamespace(set_on_mutation=hooks.append, lookup=lambda *_: reader)
    backend._bind_session_stream_emitter(SimpleNamespace(emit=lambda _event, payload: sent.append(payload)))
    reader._on_mutation = hooks[0]

    def kept():
        copy = lane_history.LaneHistoryStore(tmp_path, gateway).live_copy(lane)
        return [row["text"] for row in copy[1] if row.get("turnFailed")] if copy else []

    def reopened():
        seed = _cached_live_unfinished_tools(tmp_path, gateway, *lane)
        return ObserveReader(gateway, {}, "one", expected_agent_id="agent", expected_session_id="session", initial_unfinished_tools=seed)

    for turn in (0, 1, 2):
        _send(reader, _owned_turn("fails", turn))
        until = time.monotonic() + 5
        while len(kept()) <= turn and time.monotonic() < until:
            time.sleep(0.01)
        assert kept() == [WRONG_KEY] * (turn + 1)
        again = reopened()
        assert again.last_turn_error == WRONG_KEY and again.turn_active is False
        assert again.last_turn_error_at == reader.last_turn_error_at == [row for row in reader.tail() if row.get("turnFailed")][-1]["when"]
    line = next(payload["row"] for payload in sent if payload.get("op") == "upsert" and payload["row"].get("turnFailed"))
    assert line["text"] == WRONG_KEY
    # Another turn has started, here or on the screen: what was kept says nothing about it.
    again = reopened()
    _send(again, _owned_turn("answers", 3))
    assert again.last_turn_error is None


def test_the_line_of_a_failed_turn_never_carries_a_key():
    mutations = []
    reader = _reader([])
    reader._on_mutation = mutations.append
    _send(reader, [_frame("RUN_STARTED", 10), _frame("RUN_ERROR", 11, message="Incorrect API key provided: sk-made…1234")])
    (row,) = [m["row"] for m in mutations if m["op"] == "upsert"]
    assert (row["text"], row["turnFailed"]) == ("Incorrect API key provided: [key removed]", True)


GATEWAY = "http://127.0.0.1:4100"
LANE = ("viewer", "agent", "session")


def _cursor(at: int) -> str:
    return base64.urlsafe_b64encode(json.dumps({"v": 1, "daemonBootId": "boot", "id": at}).encode()).decode().rstrip("=")


def _saving_backend(monkeypatch, tmp_path):
    """A backend over a reader that has one answer, and then also the refusal after it."""
    import asyncio
    from types import SimpleNamespace

    from lens_nexus_plugin.backend import NexusBackend

    answer = {"id": "a", "occurrenceId": "a", "role": "agent", "when": 1, "text": "Planted.", "sourceSeq": "1", "settled": True}
    line = {"id": "event:b", "role": "agent", "when": 2, "text": WRONG_KEY, "turnFailed": True, "streamEventId": 2}
    reader = SimpleNamespace(state=([answer], _cursor(1), False), live=True, turn_active=False, queue_live=False)
    reader.tail_with_stream_id = lambda: reader.state
    reader.fail = lambda: setattr(reader, "state", ([answer, line], _cursor(2), False))
    hooks = []
    backend = NexusBackend.__new__(NexusBackend)
    backend._host = SimpleNamespace(storage_dir=tmp_path)
    backend._session_source_generation = "epoch"
    backend._observers = SimpleNamespace(ensure=lambda *_a, **_k: reader, lookup=lambda *_: reader, set_on_mutation=hooks.append,
                                         stop_all=lambda: setattr(backend._observers, "lookup", lambda *_: None))
    session = SimpleNamespace(configured_gateway=GATEWAY, sessions=SimpleNamespace(source_generation="epoch"))
    for name, value in {
        "_nexus": lambda: asyncio.sleep(0, result=session), "_channel_history_viewer": lambda _url: "viewer",
        "_scoped_bearer": lambda _url: None, "_scoped_pair": lambda _url: (None, None),
        "_check_captured_source": lambda *_: asyncio.sleep(0), "_cancel_proactive_control_auth_refresh": lambda: None,
    }.items():
        monkeypatch.setattr(backend, name, value)
    backend._bind_session_stream_emitter(SimpleNamespace(emit=lambda *_: None))
    monkeypatch.setattr(backend, "_bind_session_stream_emitter", lambda _handle: None)
    refused = {"op": "upsert", "gateway": GATEWAY, "agentId": "agent", "runtimeSessionId": "session", "row": line}
    return backend, reader, lambda: (reader.fail(), hooks[0](refused))


def _reopened(tmp_path) -> tuple:
    """What the next start of Lens finds: where to go on reading, and why the last turn failed."""
    from lens_nexus_plugin import lane_history
    from lens_nexus_plugin.backend import _cached_live_unfinished_tools

    return (lane_history.LaneHistoryStore(tmp_path, GATEWAY).live_stream_id(LANE),
            [row["text"] for row in _cached_live_unfinished_tools(tmp_path, GATEWAY, *LANE)])


def test_a_read_that_began_before_the_refusal_does_not_take_it_back(monkeypatch, tmp_path):
    import asyncio
    import threading

    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    backend, reader, refuse = _saving_backend(monkeypatch, tmp_path)
    taken, go_on = threading.Event(), threading.Event()
    snapshot = reader.tail_with_stream_id

    def paused():
        state = snapshot()
        if threading.current_thread() is reading:
            taken.set()
            assert go_on.wait(5)
        return state

    reader.tail_with_stream_id = paused
    args = NexusObserveArgs(name="one", agentId="agent", sessionId="session", expectedGatewayUrl=GATEWAY)
    read = []
    reading = threading.Thread(target=lambda: read.append(asyncio.run(backend.observe_tail(args, None))))
    reading.start()
    assert taken.wait(5)
    refuse()
    # Time enough for the refusal to be saved, if nothing held it back.
    backend._finish_live_saves(0.5)
    go_on.set()
    reading.join(5)
    backend._finish_live_saves(5)
    assert len(read) == 1
    assert _reopened(tmp_path) == (_cursor(2), [WRONG_KEY])


def test_a_refusal_stands_when_lens_is_closed_at_once(monkeypatch, tmp_path):
    import asyncio
    import time

    from lens.plugin import host as plugin_host
    from lens_nexus_plugin import lane_history

    backend, _reader_, refuse = _saving_backend(monkeypatch, tmp_path)
    monkeypatch.setattr(plugin_host, "_SHUTDOWNS", [(backend._host, backend.shutdown)])
    keep = lane_history.keep_live

    def slow(*args, **options):
        time.sleep(0.2)
        return keep(*args, **options)

    monkeypatch.setattr(lane_history, "keep_live", slow)
    refuse()
    asyncio.run(plugin_host.shut_down_backends())
    assert _reopened(tmp_path) == (_cursor(2), [WRONG_KEY])


def test_a_disk_that_hangs_does_not_keep_lens_open(monkeypatch, tmp_path):
    import asyncio
    import threading
    import time

    from lens_nexus_plugin import lane_history

    backend, _reader_, refuse = _saving_backend(monkeypatch, tmp_path)
    entered, go_on = threading.Event(), threading.Event()
    monkeypatch.setattr(lane_history, "keep_live", lambda *_a, **_k: (entered.set(), go_on.wait(10)))
    refuse()
    assert entered.wait(5)
    began = time.monotonic()
    asyncio.run(backend.shutdown())
    took = time.monotonic() - began
    go_on.set()
    assert 0.5 < took < 2


def test_a_refusal_while_lens_closes_is_saved_or_not_begun(monkeypatch, tmp_path):
    """Lens stops taking in first. A notice that was already on its way starts nothing that nobody waits for."""
    import asyncio
    import threading

    from lens_nexus_plugin import lane_history

    backend, reader, refuse = _saving_backend(monkeypatch, tmp_path)
    taken_in, order, saving, go_on = [], [], threading.Event(), threading.Event()
    backend._observers.set_on_mutation = lambda callback: (taken_in.append(callback), order.append("stopped taking in"))
    release = backend._observers.stop_all
    backend._observers.stop_all = lambda: (order.append("readers released"), release())

    async def mirrors():
        order.append("mirrors")
        refuse()

    monkeypatch.setattr(backend, "flush_lane_mirrors", mirrors)
    keep, saves = lane_history.keep_live, []

    def held(*args, **options):
        saving.set()
        assert go_on.wait(5)
        saves.append(keep(*args, **options))
        order.append("saved")

    monkeypatch.setattr(lane_history, "keep_live", held)
    refuse()
    assert saving.wait(5)

    async def close():
        closing = asyncio.create_task(backend.shutdown())
        while not order:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.05)
        refuse()  # a second one, while the first is still waited for
        go_on.set()
        await closing

    asyncio.run(close())
    assert taken_in == [None]
    assert order == ["stopped taking in", "saved", "mirrors", "readers released"]
    assert len(saves) == 1 and not backend._pending_live_saves
    assert _reopened(tmp_path) == (_cursor(2), [WRONG_KEY])


# What Nexus recorded of three refusals in one chat on Windows, in its order. In the first one its message is "in context"
# before the end, in the next ones 35 milliseconds after it. Nothing else follows an end.
REFUSALS = Path(__file__).parents[2] / "tests" / "fixtures" / "quick_refusals.json"


def _refusals() -> list[list[dict]]:
    return json.loads(REFUSALS.read_text())


def _word(frames: list[dict], state: str, count: int) -> dict:
    frame = json.loads(json.dumps(next(f for f in frames if f.get("t") == "queue.snapshot")))
    frame["observation"].update(state=state, revision=count)
    return frame


def _run_steps(frames: list[dict]) -> list[list[dict]]:
    """The turn's own frames in their order. A start always comes together with its first content."""
    begins = [f for f in frames if f.get("type") == "RUN_STARTED" or str(f.get("type", "")).startswith("TEXT_MESSAGE")]
    return [begins, *([f] for f in frames if "type" in f and f not in begins)]


def _mixes(words: list, steps: list):
    """Both in their own order, mixed in every way."""
    if not words or not steps:
        yield [*words, *steps]
        return
    yield from ([words[0], *rest] for rest in _mixes(words[1:], steps))
    yield from ([steps[0], *rest] for rest in _mixes(words, steps[1:]))


def _said_of(turn: int) -> list[tuple[str, int]]:
    """What the owner may say of a turn. It counts "sent", "open" and "over", and calls it open as long as it holds
    the turn, also with a count that already stands for "sent" or "over"."""
    first = 3 * turn + 1
    return [("unknown", first), ("nativeOpen", first), ("nativeOpen", first + 1), ("nativeOpen", first + 2), ("unknown", first + 2)]


def _heard(words: list) -> list[list]:
    return [list(some) for size in range(len(words) + 1) for some in itertools.combinations(words, size)]


def test_a_refusal_stays_whatever_the_queue_says_around_its_end(monkeypatch):
    first, second, _third = _refusals()
    stuck, orders = [], 0
    for before in (("nativeOpen", 2), ("nativeOpen", 3), ("unknown", 3)):
        for heard in _heard(_said_of(1)):
            for order in _mixes([[_word(second, *word)] for word in heard], _run_steps(second)):
                reader = _owned_reader(monkeypatch, [])
                _send(reader, [*first[:-1], _word(first, *before)])
                for frames in order:
                    _send(reader, frames)
                orders += 1
                if reader.turn_active or not (reader.last_turn_error or "").startswith("Internal error: Free usage limit"):
                    stuck.append((before, heard))
    assert (len(stuck), orders) == (0, 1656)


def test_the_next_turn_after_a_refusal_shows_as_soon_as_it_is_open(monkeypatch):
    """Whoever sent its message, also while news of the refused one still comes in."""
    first, second, third = _refusals()
    late_news = [f for f in second if f.get("type") == "CUSTOM"]
    begins = _run_steps(third)[0]
    missing, orders = [], 0
    for late in _heard(_said_of(1)[2:]):
        for heard in _heard(_said_of(2)):
            if not any(state == "nativeOpen" for state, _count in heard):
                continue
            words = [*((second, word) for word in late), *((third, word) for word in heard)]
            for order in (every for some in _mixes([[_word(frames, *word)] for frames, word in words], [begins])
                          for every in _mixes(some, [late_news])):
                reader = _owned_reader(monkeypatch, [])
                _send(reader, [*first, *(f for f in second if f not in late_news)])
                running = False
                for frames in order:
                    _send(reader, frames)
                    running = running or frames is begins
                    word = reader._queue_snapshot["observation"]
                    open_ = word["state"] == "nativeOpen" and word["revision"] > 6
                    if running and open_ and not (reader.turn_active and reader.last_turn_error is None):
                        missing.append((late, heard))
                orders += 1
    assert (len(missing), orders) == (0, 7648)


def test_each_recorded_refusal_ends_its_turn(monkeypatch):
    reader = _owned_reader(monkeypatch, [])
    for turn, frames in enumerate(_refusals()):
        end = _until(frames, "RUN_ERROR")
        _send(reader, frames[:end - 1])
        assert (reader.turn_active, reader.last_turn_error) == (True, None), turn
        for frame in [*frames[end - 1:], frames[_until(frames, "RUN_STARTED") - 1]]:
            _send(reader, [frame])
            assert reader.turn_active is False and reader.last_turn_error.startswith("Internal error: Free usage limit"), turn


def test_a_start_told_after_the_end_of_its_own_run_opens_nothing(monkeypatch):
    """Also when no start of it was seen before, and the queue still calls it open."""
    _first, second, _third = _refusals()
    begins = _run_steps(second)[0]
    error = next(f for f in second if f.get("type") == "RUN_ERROR")
    bound = _refusals()[0][0]
    for owned in (True, False):
        for order in ([error, *begins], [begins[0], error, *begins], [error, *begins, *begins]):
            reader = _owned_reader(monkeypatch, [])
            _send(reader, [bound, *([_word(second, "nativeOpen", 5)] if owned else []), *order])
            assert reader.turn_active is False and reader.last_turn_error.startswith("Internal error: Free usage limit"), (owned, len(order))
            if owned:
                _send(reader, [_word(second, "nativeOpen", 6), {**begins[0], "runId": "turn_session_31", "streamEventId": 31}])
                assert reader.turn_active is True and reader.last_turn_error is None


def test_a_restarted_nexus_counts_its_runs_from_the_start_again(monkeypatch):
    first = _refusals()[0]
    named = [{**f, "epoch": "one"} if "type" in f else f for f in first]
    again = {**next(f for f in named if f.get("type") == "RUN_STARTED"), "epoch": "two"}
    reader = _owned_reader(monkeypatch, [])
    _send(reader, [*named, _word(first, "nativeOpen", 5), again])
    assert reader.turn_active is True and reader.last_turn_error is None


def test_the_log_says_what_opened_and_what_ended_a_turn_and_nothing_else_about_it(monkeypatch, caplog):
    reader = _owned_reader(monkeypatch, [])
    first, second, _third = _refusals()
    with caplog.at_level("INFO"):
        _send(reader, [*first, *second, _word(second, "nativeOpen", 6)])
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("nexus_turn ")]
    said = [json.loads(line.removeprefix("nexus_turn ")) for line in lines]
    assert [(s["working"], s["cause"], s.get("run"), s.get("state"), s.get("count")) for s in said if s["changed"]] == [
        (True, "queue.snapshot", None, "nativeOpen", 2), (False, "RUN_ERROR", "rn_session_1", None, None),
        (True, "RUN_STARTED", "n_session_11", None, None), (False, "RUN_ERROR", "n_session_11", None, None)]
    assert (said[-1]["changed"], said[-1]["state"], said[-1]["count"]) == (False, "nativeOpen", 6) and said[-1]["afterEndMs"] < 5000
    assert not any(word in line for line in lines for word in ("garden", "Second try", "usage limit", "message_"))


def test_the_chat_tests_use_what_the_bridge_makes_of_the_recorded_refusals(monkeypatch):
    """Each followed by the late "open" that the owner may still say of it."""
    mutations, refusals = [], []
    reader = _owned_reader(monkeypatch, mutations)
    ops = ("queue_snapshot", "turn_failure", "turn_active", "upsert", "delivery_status")
    for turn, frames in enumerate(_refusals()):
        start = len(mutations)
        _send(reader, [*frames, _word(frames, "nativeOpen", 3 * turn + 3)])
        steps = [{k: m[k] for k in m if k != "laneKey"} for m in mutations[start:] if m["op"] in ops]
        for step in steps:
            if step["op"] == "upsert":
                step["row"] = {**step["row"], "when": 0}
            if step["op"] == "delivery_status":
                step["delivery"] = {k: v for k, v in step["delivery"].items() if k != "deliveryEpoch"}
        refusals.append(steps)
    kept = json.loads(REFUSALS.with_name("quick_refusal_mutations.json").read_text())
    assert refusals == kept
