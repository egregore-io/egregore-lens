"""Live-only chat frame `createdAt` preservation tests for `lens_nexus_plugin.projections.observe`.

Verifies that when Gateway AG-UI live frames carry each message's own `createdAt` (from daemon
hook `at` and transcript timestamps), `ObserveReader` and the recording replay reducer use that
exact timestamp instead of `time.time()` — so live-only rows show their real time both on first
open and after a Lens restart replay.
"""

from __future__ import annotations

import json
import time

from lens_nexus_plugin.projections.observe import (
    ObserveReader,
    _agui_event_created_at_ms,
    _RecordingTurn,
)


def _feed_live_turn(
    reader: ObserveReader,
    *,
    user_id: str,
    user_text: str,
    user_created_at: int,
    assistant_id: str,
    assistant_text: str,
    assistant_created_at: int,
    tool_id: str,
    tool_created_at: int,
) -> None:
    def send(payload: dict) -> None:
        reader._consume_message(json.dumps(payload))

    send(
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": user_id,
            "role": "user",
            "createdAt": user_created_at,
        }
    )
    send(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": user_id,
            "role": "user",
            "delta": user_text,
            "createdAt": user_created_at,
        }
    )
    send(
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": user_id,
            "role": "user",
            "createdAt": user_created_at,
        }
    )
    send(
        {
            "type": "TOOL_CALL_START",
            "toolCallId": tool_id,
            "toolCallName": "Read",
            "createdAt": tool_created_at,
        }
    )
    send(
        {
            "type": "TOOL_CALL_RESULT",
            "toolCallId": tool_id,
            "content": "ok",
            "status": "completed",
        }
    )
    send(
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": assistant_id,
            "role": "assistant",
            "createdAt": assistant_created_at,
        }
    )
    send(
        {
            "type": "TEXT_MESSAGE_CONTENT",
            "messageId": assistant_id,
            "delta": assistant_text,
        }
    )
    send(
        {
            "type": "TEXT_MESSAGE_END",
            "messageId": assistant_id,
        }
    )


def test_live_only_rows_keep_frame_created_at_on_first_open_and_after_restart() -> None:
    # Three past-dated turns (30m, 20m, 10m ago), matching Author's live repro shape.
    now_ms = int(time.time() * 1000)
    t_user_1 = now_ms - 30 * 60 * 1000
    t_tool_1 = t_user_1 + 5_000
    t_asst_1 = t_user_1 + 12_000

    # First open (fresh ObserveReader, zero saved PACT history).
    reader1 = ObserveReader("http://127.0.0.1:4100", {}, "alpha", expected_session_id="s_alpha")
    _feed_live_turn(
        reader1,
        user_id="claude_user:p1:10",
        user_text="prompt 30m ago",
        user_created_at=t_user_1,
        assistant_id="msg_asst_1",
        assistant_text="reply 30m ago",
        assistant_created_at=t_asst_1,
        tool_id="tc_1",
        tool_created_at=t_tool_1,
    )

    rows_first = reader1.tail()
    by_text_1 = {r.get("text"): r for r in rows_first if r.get("text")}
    tool_1 = next(r for r in rows_first if r.get("role") == "tool")

    assert by_text_1["prompt 30m ago"]["when"] == t_user_1
    assert by_text_1["reply 30m ago"]["when"] == t_asst_1
    assert tool_1["when"] == t_tool_1

    # Simulated Lens restart: brand-new ObserveReader replays the same frames later.
    reader2 = ObserveReader("http://127.0.0.1:4100", {}, "alpha", expected_session_id="s_alpha")
    _feed_live_turn(
        reader2,
        user_id="claude_user:p1:10",
        user_text="prompt 30m ago",
        user_created_at=t_user_1,
        assistant_id="msg_asst_1",
        assistant_text="reply 30m ago",
        assistant_created_at=t_asst_1,
        tool_id="tc_1",
        tool_created_at=t_tool_1,
    )

    rows_restart = reader2.tail()
    by_text_2 = {r.get("text"): r for r in rows_restart if r.get("text")}
    tool_2 = next(r for r in rows_restart if r.get("role") == "tool")

    assert by_text_2["prompt 30m ago"]["when"] == t_user_1
    assert by_text_2["reply 30m ago"]["when"] == t_asst_1
    assert tool_2["when"] == t_tool_1


def test_created_at_parser_and_recording_replay_reducer() -> None:
    assert _agui_event_created_at_ms({"createdAt": 1766295200000}) == 1766295200000
    assert _agui_event_created_at_ms({"created_at": 1766295200000}) == 1766295200000
    assert _agui_event_created_at_ms({"createdAt": "2026-12-21T05:33:00Z"}) == 1797831180000
    assert _agui_event_created_at_ms({"createdAt": True}) is None
    assert _agui_event_created_at_ms({}) is None

    reducer = _RecordingTurn()
    reducer.consume(
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "m_rec_1",
            "role": "assistant",
            "createdAt": 1766295200000,
        }
    )
    assert reducer.rows["m_rec_1"]["when"] == 1766295200000

    # Unknown source time in recording replay remains explicitly 0 (never time.time()).
    reducer.consume(
        {
            "type": "TEXT_MESSAGE_START",
            "messageId": "m_rec_2",
            "role": "assistant",
        }
    )
    assert reducer.rows["m_rec_2"]["when"] == 0
