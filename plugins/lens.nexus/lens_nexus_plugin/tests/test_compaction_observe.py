"""RED/GREEN contract tests for compaction observation in ObserveReader."""

from __future__ import annotations

import json
import threading
from collections import deque

import pytest

from lens_nexus_plugin.projections import observe
from lens_nexus_plugin.projections.observe import ObserveReader


def _reader(mutations: list[dict], *, agent_id: str | None = "a_proctor", session_id: str | None = "s_proctor") -> ObserveReader:
    reader = object.__new__(ObserveReader)
    reader.name = "proctor"
    reader._base_url = "http://127.0.0.1:4100"
    reader.expected_session_id = session_id
    reader.expected_agent_id = agent_id
    reader.observed_session_id = session_id
    reader._events = deque(maxlen=500)
    reader._open_tools = {}
    reader._settled_tools = set()
    reader._settled_messages = set()
    reader._settled_message_keys = set()
    reader._seen_event_keys = set()
    reader._open_messages = {}
    reader._open_message_chunks = {}
    reader._open_message_chars = {}
    reader._open_tool_arg_chunks = {}
    reader._open_tool_arg_chars = {}
    reader._pending_record_rows = {}
    reader._pending_record_turns = deque()
    reader._recording_stalled = False
    reader._input_errors = deque(maxlen=32)
    reader._input_results = {}
    reader._steer_results = {}
    reader._interrupt_results = {}
    reader._pending_inputs = {}
    reader._queued_input_ids = set()
    reader._known_command_ids = {}
    reader._command_receipts = {}
    reader._input_queue = observe._InputDeque()
    reader._queue_snapshot = {
        "target": "proctor",
        "sessionId": session_id,
        "turnActive": False,
        "steerCapability": "none",
        "seq": 0,
        "revision": 0,
        "commands": [],
    }
    reader._queue_mutation_results = {}
    reader._pending_mutations = {}
    reader._queued_mutation_ids = set()
    reader._lock = threading.Lock()
    reader._stop = threading.Event()
    reader._recorder = None
    reader._separate_recording = False
    reader._on_mutation = mutations.append
    reader.turn_active = False
    reader._queue_hydrated = False
    reader._queue_authority_ok = True
    reader._queue_err_typed = False
    return reader


def _feed(reader: ObserveReader, event: dict) -> None:
    reader._consume_message(json.dumps(event))


def test_review_first_terminal_after_gap_for_the_known_episode():
    mutations = []
    reader = _reader(mutations)
    event = {"type": "CUSTOM", "name": "nexus.compaction"}
    key = {"operationId": "known", "source": "claude-hook", "trigger": "manual"}
    _feed(reader, {**event, "streamEventId": "10", "value": {**key, "phase": "started"}})
    reader._clear_live_compaction("disconnect")
    mutations.clear()
    _feed(reader, {**event, "streamEventId": "11", "value": {**key, "phase": "cleared", "detail": "Not enough messages"}})
    assert any(m.get("detail") == "Not enough messages" for m in mutations)


def test_recovered_clear_requires_the_same_episode_and_owner():
    mutations: list[dict] = []
    reader = _reader(mutations)
    event = {"type": "CUSTOM", "name": "nexus.compaction"}
    key = {"operationId": "known", "source": "claude-hook"}
    _feed(reader, {**event, "streamEventId": "10", "value": {**key, "phase": "started"}})
    reader._clear_live_compaction("disconnect")
    _feed(reader, {"t": "session.bound", "agentId": "a_proctor", "sessionId": "s_proctor"})
    mutations.clear()

    for index, mismatch in enumerate((
        {"operationId": "unknown"},
        {"source": "somewhere-else"},
        {"agentId": "a_other"},
        {"sessionId": "s_other"},
    ), start=11):
        _feed(reader, {
            **event,
            "streamEventId": str(index),
            "value": {**key, **mismatch, "phase": "cleared", "detail": "Refused"},
        })
    assert not mutations

    _feed(reader, {**event, "streamEventId": "15", "value": {**key, "phase": "cleared", "detail": "Refused"}})
    _feed(reader, {**event, "streamEventId": "16", "value": {**key, "phase": "ended"}})
    assert [(m["state"], m["compaction"], m["detail"]) for m in mutations] == [
        ("cleared", {**key, "phase": "cleared", "detail": "Refused"}, "Refused")
    ]
    assert reader.tail() == []


def test_recovered_completion_does_not_retire_an_unrelated_active_episode():
    mutations: list[dict] = []
    reader = _reader(mutations)
    event = {"type": "CUSTOM", "name": "nexus.compaction"}
    key = {"operationId": "known", "source": "claude-hook"}
    other = {"operationId": "unrelated", "source": "claude-hook"}
    _feed(reader, {**event, "streamEventId": "10", "value": {**key, "phase": "started"}})
    reader._clear_live_compaction("disconnect")
    _feed(reader, {**event, "streamEventId": "11", "value": {**other, "phase": "started"}})
    _feed(reader, {**event, "streamEventId": "12", "value": {**key, "phase": "ended"}})

    assert [row["compaction"] for row in reader.tail()] == [
        {**other, "phase": "started"},
        {**key, "phase": "ended"},
    ]


def test_compaction_started_and_correlated_ended_emit_state_and_transcript_row():
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "10",
            "timestamp": 1_700_000_000_000,
            "value": {
                "operationId": "cmp-1",
                "phase": "started",
                "source": "claude-hook",
                "trigger": "auto",
                "vendorVersion": "2.1.0",
                "startedAt": 1_700_000_000_000,
            },
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert len(state_mutations) == 1
    assert state_mutations[0]["state"] == "active"
    assert state_mutations[0]["compaction"]["operationId"] == "cmp-1"
    assert state_mutations[0]["compaction"]["phase"] == "started"
    assert state_mutations[0]["compaction"]["source"] == "claude-hook"
    assert state_mutations[0]["compaction"]["trigger"] == "auto"

    upserts = [m for m in mutations if m.get("op") == "upsert"]
    assert len(upserts) == 1
    assert upserts[0]["row"]["channel"] == "compaction"
    assert upserts[0]["row"]["compaction"]["operationId"] == "cmp-1"
    assert upserts[0]["row"]["compaction"]["phase"] == "started"

    tail_rows = reader.tail()
    assert any(row.get("channel") == "compaction" for row in tail_rows)
    assert not any(row.get("channel") == "reasoning" for row in tail_rows)

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.activity",
            "streamEventId": "11",
            "timestamp": 1_700_000_072_000,
            "value": {
                "status": "compaction",
                "operationId": "cmp-1",
                "phase": "ended",
                "source": "claude-hook",
                "trigger": "auto",
                "endedAt": 1_700_000_072_000,
            },
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert len(state_mutations) == 2
    assert state_mutations[1]["state"] == "completed"
    assert state_mutations[1]["compaction"]["phase"] == "ended"
    assert state_mutations[1]["compaction"]["durationMs"] == 72_000

    compaction_rows = [row for row in reader.tail() if row.get("channel") == "compaction"]
    assert len(compaction_rows) == 1
    assert compaction_rows[0]["compaction"]["phase"] == "ended"
    assert compaction_rows[0]["compaction"]["durationMs"] == 72_000


def test_claude_pre_and_post_phases_correlate():
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.activity",
            "streamEventId": "20",
            "value": {
                "status": "compaction",
                "operation_id": "claude-pre-1",
                "phase": "pre",
                "source": "claude",
                "trigger": "manual",
                "started_at": 1_700_000_100_000,
            },
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.activity",
            "streamEventId": "21",
            "value": {
                "status": "compaction",
                "operation_id": "claude-pre-1",
                "phase": "post",
                "source": "claude",
                "duration_ms": 12_500,
                "ended_at": 1_700_000_112_500,
            },
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in state_mutations] == ["active", "completed"]
    assert state_mutations[1]["compaction"]["trigger"] == "manual"
    assert state_mutations[1]["compaction"]["durationMs"] == 12_500


def test_unmatched_ended_fails_closed_for_unknown_op_or_mismatched_source():
    mutations: list[dict] = []
    reader = _reader(mutations)

    # Ended without any active episode -> fail closed
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "30",
            "value": {
                "operationId": "orphan-1",
                "phase": "ended",
                "source": "codex",
            },
        },
    )
    assert [m for m in mutations if m.get("op") == "compaction_state"] == []
    assert reader.tail() == []

    # Active episode on source A
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "31",
            "value": {
                "operationId": "cmp-2",
                "phase": "started",
                "source": "codex-app",
                "trigger": "auto",
            },
        },
    )
    # Ended with wrong source -> fail closed
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "32",
            "value": {
                "operationId": "cmp-2",
                "phase": "ended",
                "source": "other-source",
            },
        },
    )
    # Ended with wrong operationId -> fail closed
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "33",
            "value": {
                "operationId": "cmp-999",
                "phase": "ended",
                "source": "codex-app",
            },
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in state_mutations] == ["active"]
    compaction_rows = [row for row in reader.tail() if row.get("channel") == "compaction"]
    assert len(compaction_rows) == 1
    assert compaction_rows[0]["compaction"]["phase"] == "started"


@pytest.mark.parametrize("clear_phase", ["cleared", "unknown", "cancelled", "expired", "retired"])
def test_abort_or_unknown_phase_clears_without_verified_completion(clear_phase: str):
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "40",
            "value": {
                "operationId": "cmp-abort",
                "phase": "started",
                "source": "agy-screen",
                "trigger": "manual",
            },
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "41",
            "value": {
                "operationId": "cmp-abort",
                "phase": clear_phase,
                "source": "agy-screen",
            },
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in state_mutations] == ["active", "cleared"]
    assert state_mutations[1]["reason"] == clear_phase
    assert "detail" not in state_mutations[1]
    assert not any(m.get("state") == "completed" for m in state_mutations)
    assert any(m.get("op") == "remove" for m in mutations)
    assert reader.tail() == []


@pytest.mark.parametrize(
    ("detail", "expected"),
    [
        ("  Not enough messages to compact.\n", "Not enough messages to compact."),
        ("  " + "x" * 501, "x" * 500),
        (" \n", None),
        ({"text": "Not enough messages to compact."}, None),
    ],
    ids=["trimmed", "capped", "blank", "not-a-string"],
)
def test_cleared_compaction_projects_only_nonblank_bounded_string_detail(
    detail: object, expected: str | None,
):
    mutations: list[dict] = []
    reader = _reader(mutations)
    event = {"type": "CUSTOM", "name": "nexus.compaction"}
    episode = {"operationId": "cmp-refused", "source": "claude-hook", "trigger": "manual"}
    _feed(reader, {**event, "streamEventId": "40", "value": {**episode, "phase": "started"}})
    _feed(
        reader,
        {
            **event,
            "streamEventId": "41",
            "value": {**episode, "phase": "cleared", "detail": detail},
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in state_mutations] == ["active", "cleared"]
    clear = state_mutations[1]
    assert clear["reason"] == "cleared"
    if expected is None:
        assert "detail" not in clear
    else:
        assert clear["detail"] == expected


def test_resync_without_active_compaction_and_disconnect_clear_fail_closed():
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "50",
            "value": {
                "operationId": "cmp-resync",
                "phase": "started",
                "source": "claude",
                "trigger": "auto",
            },
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.session.resync",
            "value": {"reason": "stale_cursor"},
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in state_mutations] == ["active", "cleared"]
    assert state_mutations[1]["reason"] == "resync"
    assert not any(m.get("state") == "completed" for m in state_mutations)

    # Resync WITH active compaction restores active state
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.session.resync",
            "value": {
                "reason": "stale_cursor",
                "compaction": {
                    "operationId": "cmp-resync-2",
                    "phase": "started",
                    "source": "claude",
                    "trigger": "auto",
                },
            },
        },
    )
    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert state_mutations[-1]["state"] == "active"
    assert state_mutations[-1]["compaction"]["operationId"] == "cmp-resync-2"
    assert state_mutations[-1]["compactionStartObserved"] is False

    # Disconnect clears fail-closed without completion
    reader._clear_live_compaction("disconnect")
    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert state_mutations[-1]["state"] == "cleared"
    assert state_mutations[-1]["reason"] == "disconnect"
    assert not any(m.get("state") == "completed" for m in state_mutations)

    mutations.clear()
    reader._clear_live_compaction("disconnect")
    assert [(m["op"], m["state"], m["reason"]) for m in mutations] == [
        ("compaction_state", "cleared", "disconnect")
    ]


def test_suppresses_blank_compaction_reasoning_frames_and_whitespace_during_compaction():
    mutations: list[dict] = []
    reader = _reader(mutations)

    # Explicit status="compaction" reasoning frame is always suppressed
    _feed(
        reader,
        {
            "type": "REASONING_MESSAGE_START",
            "messageId": "r-comp-1",
            "status": "compaction",
            "streamEventId": "60",
        },
    )
    _feed(
        reader,
        {
            "type": "REASONING_MESSAGE_CONTENT",
            "messageId": "r-comp-1",
            "status": "compaction",
            "delta": "",
            "streamEventId": "61",
        },
    )
    _feed(
        reader,
        {
            "type": "REASONING_MESSAGE_END",
            "messageId": "r-comp-1",
            "status": "compaction",
            "streamEventId": "62",
        },
    )
    assert not any(
        m.get("row", {}).get("channel") == "reasoning" for m in mutations
    )
    assert reader.tail() == []

    # Start compaction, then emit empty/whitespace-only REASONING_MESSAGE frames
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "63",
            "value": {
                "operationId": "cmp-r",
                "phase": "started",
                "source": "claude",
                "trigger": "auto",
            },
        },
    )
    _feed(
        reader,
        {
            "type": "REASONING_MESSAGE_START",
            "messageId": "r-empty-1",
            "streamEventId": "64",
        },
    )
    _feed(
        reader,
        {
            "type": "REASONING_MESSAGE_CONTENT",
            "messageId": "r-empty-1",
            "delta": "   \n\t  ",
            "streamEventId": "65",
        },
    )
    _feed(
        reader,
        {
            "type": "REASONING_MESSAGE_END",
            "messageId": "r-empty-1",
            "streamEventId": "66",
        },
    )

    assert not any(
        m.get("row", {}).get("channel") == "reasoning" for m in mutations
    )
    assert all(row.get("channel") != "reasoning" for row in reader.tail())


def test_rejects_malformed_or_foreign_compaction_frames():
    mutations: list[dict] = []
    reader = _reader(mutations, agent_id="a_proctor", session_id="s_proctor")

    # Missing operationId
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "70",
            "value": {"phase": "started", "source": "claude"},
        },
    )
    # Invalid phase
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "71",
            "value": {"operationId": "cmp-bad", "phase": "progress", "source": "claude"},
        },
    )
    # nexus.activity without status="compaction"
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.activity",
            "streamEventId": "72",
            "value": {"status": "working", "operationId": "cmp-w", "phase": "started"},
        },
    )
    # Foreign sessionId
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "73",
            "sessionId": "s_other",
            "value": {"operationId": "cmp-f", "phase": "started", "source": "claude"},
        },
    )

    assert [m for m in mutations if m.get("op") == "compaction_state"] == []
    assert reader.tail() == []


def test_session_bound_rejects_nested_compaction_owned_by_another_session_or_agent():
    # Case 1: bound observer with expected_agent_id / expected_session_id
    mutations: list[dict] = []
    reader = _reader(mutations, agent_id="a_proctor", session_id="s_proctor")

    for bad_nested in (
        {"operationId": "cmp-f1", "phase": "started", "sessionId": "s_other"},
        {"operationId": "cmp-f2", "phase": "started", "agentId": "a_other"},
        {"operationId": "cmp-f3", "phase": "started", "session_id": "s_other"},
        {"operationId": "cmp-f4", "phase": "started", "agent_id": "a_other"},
        {"operationId": "cmp-f5", "phase": "started", "sessionId": ""},
        {"operationId": "cmp-f6", "phase": "started", "sessionId": None},
        {"operationId": "cmp-f7", "phase": "started", "agentId": None},
        {"operationId": "cmp-f8", "phase": "started", "session_id": None},
        {"operationId": "cmp-f9", "phase": "started", "agent_id": None},
    ):
        _feed(
            reader,
            {
                "t": "session.bound",
                "agentId": "a_proctor",
                "sessionId": "s_proctor",
                "compaction": bad_nested,
            },
        )
        _feed(
            reader,
            {
                "t": "session.bound",
                "agentId": "a_proctor",
                "sessionId": "s_proctor",
                "activeCompaction": bad_nested,
            },
        )

    assert [m for m in mutations if m.get("op") == "compaction_state"] == []
    assert reader.tail() == []

    # Case 2: read-only observer (expected_* is None) still enforces session.bound owner
    ro_mutations: list[dict] = []
    ro_reader = _reader(ro_mutations, agent_id=None, session_id=None)
    ro_reader.observed_session_id = None
    _feed(
        ro_reader,
        {
            "t": "session.bound",
            "agentId": "a_proctor",
            "sessionId": "s_proctor",
            "compaction": {
                "operationId": "cmp-foreign-ro",
                "phase": "started",
                "sessionId": "s_someone_else",
                "trigger": "auto",
            },
        },
    )
    assert [m for m in ro_mutations if m.get("op") == "compaction_state"] == []
    assert ro_reader.tail() == []

    # Matching nested owner is accepted
    _feed(
        reader,
        {
            "t": "session.bound",
            "agentId": "a_proctor",
            "sessionId": "s_proctor",
            "compaction": {
                "operationId": "cmp-own",
                "phase": "started",
                "agentId": "a_proctor",
                "sessionId": "s_proctor",
                "trigger": "auto",
            },
        },
    )
    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert len(state_mutations) == 1
    assert state_mutations[0]["state"] == "active"
    assert state_mutations[0]["compaction"]["operationId"] == "cmp-own"


def test_live_started_cancelled_ended_fails_closed():
    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "80",
            "value": {"operationId": "cmp-x", "phase": "started", "source": "claude", "trigger": "auto"},
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "80b",
            "value": {"operationId": "cmp-x", "phase": "started", "source": "claude", "trigger": "auto"},
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "81",
            "value": {"operationId": "cmp-x", "phase": "cancelled", "source": "claude"},
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "82",
            "value": {"operationId": "cmp-x", "phase": "ended", "source": "claude"},
        },
    )
    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert state_mutations[-1]["state"] == "cleared"
    assert not any(m.get("state") == "completed" for m in state_mutations)
    assert reader.tail() == []


def test_nexus_observe_event_roundtrips_compaction_tail_rows():
    from lens_nexus_plugin.bridge_models import NexusObserveEvent

    mutations: list[dict] = []
    reader = _reader(mutations)
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "90",
            "timestamp": 1_700_000_000_000,
            "value": {
                "operationId": "cmp-validate-1",
                "phase": "started",
                "source": "claude-hook",
                "trigger": "auto",
                "vendorVersion": "2.1.0",
                "startedAt": 1_700_000_000_000,
            },
        },
    )
    started_dumped = [
        NexusObserveEvent.model_validate(row).model_dump(by_alias=True)
        for row in reader.tail()
    ]
    assert len(started_dumped) == 1
    assert started_dumped[0]["channel"] == "compaction"
    assert started_dumped[0]["compaction"] == {
        "operationId": "cmp-validate-1",
        "phase": "started",
        "source": "claude-hook",
        "trigger": "auto",
        "vendorVersion": "2.1.0",
        "startedAt": 1_700_000_000_000,
    }

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "91",
            "timestamp": 1_700_000_015_000,
            "value": {
                "operationId": "cmp-validate-1",
                "phase": "ended",
                "source": "claude-hook",
                "trigger": "auto",
                "endedAt": 1_700_000_015_000,
            },
        },
    )
    ended_dumped = [
        NexusObserveEvent.model_validate(row).model_dump(by_alias=True)
        for row in reader.tail()
    ]
    assert len(ended_dumped) == 1
    assert ended_dumped[0]["channel"] == "compaction"
    assert ended_dumped[0]["compaction"] == {
        "operationId": "cmp-validate-1",
        "phase": "ended",
        "source": "claude-hook",
        "trigger": "auto",
        "vendorVersion": "2.1.0",
        "startedAt": 1_700_000_000_000,
        "endedAt": 1_700_000_015_000,
        "durationMs": 15_000,
    }


@pytest.mark.asyncio
async def test_backend_observe_tail_preserves_compaction_rows_through_keep_live(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from lens_nexus_plugin import lane_history
    from lens_nexus_plugin.backend import NexusBackend
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    mutations: list[dict] = []
    reader = _reader(mutations)
    reader.live = True
    reader.queue_snapshot = lambda: None
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "100",
            "timestamp": 1_700_000_200_000,
            "value": {
                "operationId": "cmp-e2e-1",
                "phase": "started",
                "source": "claude-hook",
                "trigger": "auto",
                "startedAt": 1_700_000_200_000,
            },
        },
    )

    gateway = "http://127.0.0.1:4100"
    instance = NexusBackend.__new__(NexusBackend)
    instance._host = SimpleNamespace(storage_dir=tmp_path)
    instance._session_source_generation = "epoch"
    instance._observers = SimpleNamespace(ensure=lambda *_args, **_opts: reader)
    session = SimpleNamespace(
        configured_gateway=gateway,
        sessions=SimpleNamespace(source_generation="epoch"),
    )
    monkeypatch.setattr(instance, "_nexus", lambda: asyncio.sleep(0, result=session))
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _url: "viewer")
    monkeypatch.setattr(instance, "_scoped_bearer", lambda _url: None)
    monkeypatch.setattr(instance, "_scoped_pair", lambda _url: (None, None))
    monkeypatch.setattr(instance, "_check_captured_source", lambda *_: asyncio.sleep(0))
    monkeypatch.setattr(instance, "_bind_session_stream_emitter", lambda _handle: None)

    args = NexusObserveArgs(
        name="proctor",
        agentId="a_proctor",
        sessionId="s_proctor",
        expectedGatewayUrl=gateway,
    )
    started_res = await instance.observe_tail(args, None)
    assert started_res.live is True
    assert len(started_res.events) == 1
    assert started_res.events[0].channel == "compaction"
    assert started_res.events[0].compaction is not None
    assert started_res.events[0].compaction.phase == "started"

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "101",
            "timestamp": 1_700_000_210_000,
            "value": {
                "operationId": "cmp-e2e-1",
                "phase": "ended",
                "source": "claude-hook",
                "trigger": "auto",
                "endedAt": 1_700_000_210_000,
            },
        },
    )
    ended_res = await instance.observe_tail(args, None)
    assert ended_res.live is True
    assert len(ended_res.events) == 1
    assert ended_res.events[0].channel == "compaction"
    assert ended_res.events[0].compaction is not None
    assert ended_res.events[0].compaction.phase == "ended"
    assert ended_res.events[0].compaction.duration_ms == 10_000

    _, live_rows = lane_history.LaneHistoryStore(tmp_path).live_snapshot(("viewer", "a_proctor", "s_proctor"))
    assert len(live_rows) == 1
    assert live_rows[0]["channel"] == "compaction"
    assert live_rows[0]["compaction"]["phase"] == "ended"


def test_lane_history_has_live_content_recognizes_compaction_rows():
    from lens_nexus_plugin import lane_history

    started = {
        "id": "compaction:claude-hook:cmp-1",
        "occurrenceId": "compaction:claude-hook:cmp-1",
        "role": "system",
        "channel": "compaction",
        "text": "",
        "when": 1,
        "sourceSeq": "10",
        "compaction": {"operationId": "cmp-1", "phase": "started", "source": "claude-hook"},
    }
    ended = {
        **started,
        "sourceSeq": "11",
        "compaction": {"operationId": "cmp-1", "phase": "ended", "source": "claude-hook", "durationMs": 500},
    }
    assert lane_history.has_live_content(started) is True
    assert lane_history.has_live_content({"channel": "compaction", "text": "", "compaction": None}) is False
    assert lane_history.observed_row(started, ended) == ended


def test_real_gateway_noted_compact_frames_emit_receipt_and_compaction_without_client_command_id():
    """Real Gateway wire frames for noted `/compact <note>` emit `command_receipt`
    (`harness.prompt`) plus `compaction_state` episodes with NO `clientCommandId`."""
    mutations: list[dict] = []
    reader = _reader(mutations, agent_id="a_integrator", session_id="s_integrator")
    reader._pending_inputs["lens:msg:integrator:1"] = {
        "t": "input",
        "clientMessageId": "lens:msg:integrator:1",
    }

    _feed(
        reader,
        {
            "t": "input.ack",
            "clientMessageId": "lens:msg:integrator:1",
            "commandId": "cmd_noted_1",
            "sessionId": "s_integrator",
            "state": "queued",
            "revision": 1,
            "seq": 1,
        },
    )
    _feed(
        reader,
        {
            "t": "command.receipt",
            "commandKind": "harness.prompt",
            "commandId": "cmd_noted_1",
            "clientId": "lens:msg:integrator:1",
            "sessionId": "s_integrator",
            "callerId": "s_human",
            "callerKind": "local.human",
            "callerName": "Operator",
            "callerSessionId": "s_human",
            "state": "completed",
            "result": {"delivered": True},
            "revision": 2,
            "seq": 2,
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "201",
            "timestamp": 1_700_000_500_000,
            "value": {
                "operationId": "cmp_noted_1",
                "phase": "started",
                "source": "claude",
                "trigger": "manual",
                "startedAt": 1_700_000_500_000,
            },
        },
    )
    # Disconnect + reconnect with active compaction snapshot, then terminal ended
    reader._clear_live_compaction("disconnect")
    _feed(
        reader,
        {
            "t": "session.bound",
            "agentId": "a_integrator",
            "sessionId": "s_integrator",
            "timestamp": 1_700_000_505_000,
            "activeCompaction": {
                "operationId": "cmp_noted_1",
                "phase": "started",
                "source": "claude",
                "trigger": "manual",
                "startedAt": 1_700_000_500_000,
            },
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "202",
            "timestamp": 1_700_000_512_000,
            "value": {
                "operationId": "cmp_noted_1",
                "phase": "ended",
                "source": "claude",
                "trigger": "manual",
                "endedAt": 1_700_000_512_000,
            },
        },
    )

    receipts = [m for m in mutations if m.get("op") == "command_receipt"]
    assert len(receipts) == 1
    assert receipts[0]["commandKind"] == "harness.prompt"
    assert receipts[0]["clientId"] == "lens:msg:integrator:1"
    assert receipts[0]["state"] == "completed"
    assert receipts[0]["result"] == {"delivered": True}

    compaction_states = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in compaction_states] == ["active", "cleared", "active", "completed"]
    assert compaction_states[0]["compaction"]["operationId"] == "cmp_noted_1"
    assert compaction_states[0]["compaction"]["trigger"] == "manual"
    assert compaction_states[2]["compactionStartObserved"] is False
    assert compaction_states[3]["compaction"]["operationId"] == "cmp_noted_1"
    assert compaction_states[3]["compaction"]["phase"] == "ended"
    for m in compaction_states:
        if isinstance(m.get("compaction"), dict):
            assert "clientCommandId" not in m["compaction"]


def test_compaction_preserves_client_message_id_witness_across_started_and_ended():
    mutations: list[dict] = []
    reader = _reader(mutations)

    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "301",
            "timestamp": 1_700_000_600_000,
            "value": {
                "operationId": "cmp_witness_1",
                "phase": "started",
                "source": "agy",
                "trigger": "manual",
                "client_message_id": "  lens:msg:compact:42  ",
                "startedAt": 1_700_000_600_000,
            },
        },
    )
    _feed(
        reader,
        {
            "type": "CUSTOM",
            "name": "nexus.compaction",
            "streamEventId": "302",
            "timestamp": 1_700_000_608_000,
            "value": {
                "operationId": "cmp_witness_1",
                "phase": "ended",
                "source": "agy",
                "trigger": "manual",
                "endedAt": 1_700_000_608_000,
            },
        },
    )

    state_mutations = [m for m in mutations if m.get("op") == "compaction_state"]
    assert [m["state"] for m in state_mutations] == ["active", "completed"]
    assert state_mutations[0]["compaction"]["clientMessageId"] == "lens:msg:compact:42"
    assert state_mutations[1]["compaction"]["clientMessageId"] == "lens:msg:compact:42"
    compaction_rows = [row for row in reader.tail() if row.get("channel") == "compaction"]
    assert len(compaction_rows) == 1
    assert compaction_rows[0]["compaction"]["clientMessageId"] == "lens:msg:compact:42"
