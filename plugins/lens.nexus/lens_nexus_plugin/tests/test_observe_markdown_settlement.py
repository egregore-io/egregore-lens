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


def test_t1114_run_finished_marks_final_row_turn_ended_and_preserves_settled():
    from lens_nexus_plugin.bridge_models import NexusObserveEvent
    from lens_nexus_plugin.lane_history import observed_row

    reader = _bound_reader(FakeRecorder())
    reader._separate_recording = True
    mutations = []
    reader._on_mutation = mutations.append

    turn1 = frames(41, "Real reply.", native="m-1")
    turn2 = frames(51, "No response requested.", native="m-2")
    turn3 = frames(61, "No response requested.", native="m-3")
    feed(reader, turn1 + turn2 + turn3)

    tail = reader.tail()
    assert [row["text"] for row in tail] == [
        "Real reply.",
        "No response requested.",
        "No response requested.",
    ]
    assert all(row.get("settled") is True for row in tail)
    assert all(row.get("turnEnded") is True for row in tail)

    # Every RUN_FINISHED upsert carries both turnEnded=True and settled=True.
    turn_end_upserts = [
        m["row"]
        for m in mutations
        if m.get("op") == "upsert" and m.get("row", {}).get("turnEnded") is True
    ]
    assert [row["text"] for row in turn_end_upserts] == [
        "Real reply.",
        "No response requested.",
        "No response requested.",
    ]
    assert all(row.get("settled") is True for row in turn_end_upserts)

    # Pydantic bridge model preserves turnEnded across IPC serialization.
    dumped = NexusObserveEvent.model_validate(tail[1]).model_dump(by_alias=True)
    assert dumped.get("turnEnded") is True
    assert dumped.get("settled") is True

    # Equal-version lane_history merge does not regress turnEnded.
    stale_copy = {k: v for k, v in tail[1].items() if k != "turnEnded"}
    assert observed_row(tail[1], stale_copy).get("turnEnded") is True


def test_t1114_t1085_mid_turn_bus_steer_only_marks_final_row_on_run_finished():
    from lens_nexus_plugin.tests.test_observe_recorder import _opaque_cursor

    reader = _bound_reader(FakeRecorder())
    reader._separate_recording = True
    boot = "boot-A"

    # Single open turn: RUN_STARTED -> text1 -> T-1085 mid-turn bus input -> text2 -> RUN_FINISHED.
    steer_frames = [
        {**ev, "role": "user"}
        for ev in frames(
            105,
            '<nexus-batch><nexus id="m_1" from="trisha" kind="agent" scope="dm">ping</nexus></nexus-batch>',
            native="m-steer-1",
            terminal=False,
            boot=boot,
        )
    ]
    events = [
        {
            "type": "RUN_STARTED",
            "streamEventId": 100,
            "cursor": _opaque_cursor(boot, 100),
            "epoch": boot,
            "timestamp": 100,
        },
        *frames(101, "No response requested.", native="m-mid-1", terminal=False, boot=boot),
        *steer_frames,
        *frames(110, "Actually here is the real reply.", native="m-mid-2", terminal=True, boot=boot),
    ]
    feed(reader, events)

    tail = reader.tail()
    operator_rows = [row for row in tail if row.get("role") == "operator"]
    agent_rows = [row for row in tail if row.get("role") == "agent"]
    assert len(operator_rows) == 1
    assert operator_rows[0].get("turnEnded") is None
    assert [row["text"] for row in agent_rows] == [
        "No response requested.",
        "Actually here is the real reply.",
    ]
    assert agent_rows[0].get("turnEnded") is None
    assert agent_rows[1].get("turnEnded") is True


def test_t1114_run_error_foreign_boot_and_stale_run_finished_do_not_mark_turn_ended():
    from collections import deque
    from lens_nexus_plugin.tests.test_observe_recorder import _opaque_cursor

    boot = "boot-A"

    # 1) RUN_ERROR never marks turnEnded, and a later empty RUN_FINISHED never
    # retroactively stamps the failed turn's row.
    err_reader = _bound_reader(FakeRecorder())
    err_reader._separate_recording = True
    feed(
        err_reader,
        [
            *frames(41, "No response requested.", native="m-err", terminal=False, boot=boot),
            {
                "type": "RUN_ERROR",
                "message": "boom",
                "streamEventId": 45,
                "cursor": _opaque_cursor(boot, 45),
                "epoch": boot,
                "timestamp": 124,
            },
            {
                "type": "RUN_STARTED",
                "streamEventId": 46,
                "cursor": _opaque_cursor(boot, 46),
                "epoch": boot,
                "timestamp": 125,
            },
            {
                "type": "RUN_FINISHED",
                "streamEventId": 47,
                "cursor": _opaque_cursor(boot, 47),
                "epoch": boot,
                "timestamp": 126,
            },
        ],
    )
    assert err_reader.tail()[0].get("turnEnded") is None

    # 2) Foreign-boot RUN_FINISHED never marks boot-A's row.
    foreign_reader = _bound_reader(FakeRecorder())
    foreign_reader._separate_recording = True
    feed(foreign_reader, frames(41, "No response requested.", native="m-fb", terminal=False, boot=boot))
    feed(foreign_reader, [frames(1, "other", native="m-other", boot="boot-B")[-1]])
    assert foreign_reader.tail()[0].get("turnEnded") is None

    # 3) Delayed RUN_FINISHED from an older turn after a newer RUN_STARTED never marks the newer row.
    stale_reader = _bound_reader(FakeRecorder())
    stale_reader._separate_recording = True
    feed(
        stale_reader,
        [
            {
                "type": "RUN_STARTED",
                "streamEventId": 60,
                "cursor": _opaque_cursor(boot, 60),
                "epoch": boot,
                "timestamp": 200,
            },
            *frames(61, "No response requested.", native="m-new", terminal=False, boot=boot),
            {
                "type": "RUN_FINISHED",
                "streamEventId": 50,
                "cursor": _opaque_cursor(boot, 50),
                "epoch": boot,
                "timestamp": 150,
            },
        ],
    )
    assert stale_reader.tail()[0].get("turnEnded") is None

    # 4) Buffer eviction cleans _turn_ended_rows and _current_turn_rows.
    evict_reader = _bound_reader(FakeRecorder())
    evict_reader._separate_recording = True
    evict_reader._events = deque(maxlen=3)
    for idx in range(8):
        feed(evict_reader, frames(100 + idx * 10, f"msg-{idx}", native=f"m-{idx}"))
    retained_ids = {id(ev) for ev in evict_reader._events}
    assert evict_reader._turn_ended_rows <= retained_ids
    assert set(evict_reader._current_turn_rows) <= retained_ids
    assert all(row.get("turnEnded") is True for row in evict_reader.tail())


def test_t1114_lane_history_observed_row_never_clobbers_updated_tool_or_unstamped_rows():
    from lens_nexus_plugin.lane_history import observed_row

    # 1) Bob P1 control: cached unstamped tool carrying turnEnded, then same tool ID
    # arrives with a different status/result. Must keep the new tool bytes and not
    # carry stale turnEnded.
    cached_unstamped_tool = {
        "id": "tool:call-1",
        "role": "tool",
        "when": 100,
        "text": "",
        "tool": {
            "id": "call-1",
            "name": "bash",
            "status": "running",
            "args": '{"cmd":"ls"}',
            "result": "",
        },
        "turnEnded": True,
    }
    updated_tool = {
        "id": "tool:call-1",
        "role": "tool",
        "when": 120,
        "text": "",
        "tool": {
            "id": "call-1",
            "name": "bash",
            "status": "done",
            "args": '{"cmd":"ls"}',
            "result": "file.txt",
        },
    }
    merged = observed_row(cached_unstamped_tool, updated_tool)
    assert merged["tool"]["status"] == "done"
    assert merged["tool"]["result"] == "file.txt"
    assert merged.get("turnEnded") is None

    # 2) Even with matching occurrenceId + boot-scoped sourceSeq, changed tool
    # status/result must keep the new tool bytes and never preserve stale bytes.
    stamped_old_tool = {
        **cached_unstamped_tool,
        "occurrenceId": "occ-tool-1",
        "sourceSeq": "boot-1:50",
        "settled": True,
    }
    stamped_new_tool = {
        **updated_tool,
        "occurrenceId": "occ-tool-1",
        "sourceSeq": "boot-1:50",
        "settled": True,
    }
    merged_changed = observed_row(stamped_old_tool, stamped_new_tool)
    assert merged_changed["tool"]["status"] == "done"
    assert merged_changed["tool"]["result"] == "file.txt"
    assert merged_changed.get("turnEnded") is None

    # 3) Unscoped bare sequence without occurrenceId must not carry turnEnded.
    unscoped_prev = {
        "id": "msg-1",
        "role": "agent",
        "when": 100,
        "text": "No response requested.",
        "sourceSeq": "5",
        "settled": True,
        "turnEnded": True,
    }
    unscoped_next = {
        "id": "msg-1",
        "role": "agent",
        "when": 200,
        "text": "No response requested.",
        "sourceSeq": "5",
        "settled": True,
    }
    assert observed_row(unscoped_prev, unscoped_next).get("turnEnded") is None

    # 4) Exact identity + exact boot-scoped version + identical tool payload DOES
    # carry turnEnded while preserving the original positive display timestamp
    # (never advancing `when` on a timestamp-less reconnect replay).
    exact_incoming_tool = {
        **stamped_old_tool,
        "when": 105,
    }
    exact_incoming_tool.pop("turnEnded")
    merged_exact = observed_row(stamped_old_tool, exact_incoming_tool)
    assert merged_exact["when"] == 100
    assert merged_exact["tool"] == stamped_old_tool["tool"]
    assert merged_exact.get("turnEnded") is True

    # 5) Bob P2 control: timestamp-less exact replay crossing a waiting request's
    # opening time (opened_at_ms = 150) preserves original pre-request `when` (100)
    # and terminal `turnEnded=True`, so waitingRequestContext keeps the reply in
    # pre-request context (when <= opened_at_ms). Also when previous had when=0,
    # a positive timestamp correction is accepted.
    offer_opened_at_ms = 150
    pre_offer_reply = {
        "id": "occ-pre-offer",
        "occurrenceId": "occ-pre-offer",
        "messageId": "m-pre-offer",
        "role": "agent",
        "when": 100,
        "text": "Checking files before asking.",
        "sourceSeq": "boot-1:60",
        "settled": True,
        "turnEnded": True,
    }
    timeless_replay_after_offer = {
        "id": "occ-pre-offer",
        "occurrenceId": "occ-pre-offer",
        "messageId": "m-pre-offer",
        "role": "agent",
        "when": 220,  # receiver time after waiting request opened
        "text": "Checking files before asking.",
        "sourceSeq": "boot-1:60",
        "settled": True,
    }
    merged_replay = observed_row(pre_offer_reply, timeless_replay_after_offer)
    assert merged_replay["when"] == 100
    assert merged_replay["when"] <= offer_opened_at_ms
    assert merged_replay.get("turnEnded") is True

    untimed_prev = {**pre_offer_reply, "when": 0}
    corrected = observed_row(untimed_prev, timeless_replay_after_offer)
    assert corrected["when"] == 220
    assert corrected.get("turnEnded") is True
