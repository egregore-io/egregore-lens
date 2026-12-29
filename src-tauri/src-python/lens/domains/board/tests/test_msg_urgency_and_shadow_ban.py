"""Tests for message urgency, structured envelopes, infractions, and shadow bans."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from lens.domains.board import inbox as board_inbox
from lens.stores import scaffold_cache
from lens.stores.board_schema import ensure_board_schema


@pytest.fixture()
def temp_board_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(scaffold_cache, "UI_CACHE_DB_PATH", db_path)
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
    finally:
        conn.close()
    return db_path


def test_envelope_build_and_legacy_fallback() -> None:
    env = board_inbox.build_message_envelope(
        sender_id="builder",
        topic="review",
        body="Ready for look",
        urgency="high",
        reason="Blocking release",
        answer_expected=True,
        reply_with="ticket note",
        link="lens://ticket/T-1",
    )
    assert env["type"] == "agent-message"
    assert env["source"] == "builder"
    assert env["payload"] == {
        "urgency": "high",
        "reason": "Blocking release",
        "topic": "review",
        "body": "Ready for look",
        "answerExpected": True,
        "replyWith": "ticket note",
        "link": "lens://ticket/T-1",
    }
    raw = json.dumps(env)
    assert board_inbox.parse_message_envelope(raw) == env
    assert board_inbox.parse_message_envelope("plain legacy message") is None
    assert board_inbox.parse_message_envelope('{"type":"other","source":"x","payload":{}}') is None


def test_urgency_validation_and_delivery(temp_board_db: Path) -> None:
    sent: list[dict[str, object]] = []

    def fake_send(to: str, body: str, *, priority: str = "normal", idempotency_key: str = "") -> str:
        sent.append({"to": to, "body": body, "priority": priority, "key": idempotency_key})
        return f"m_{len(sent)}"

    with pytest.raises(ValueError, match="--urgency must be one of: normal, high"):
        board_inbox.send_message(to="pm", topic="t", body="hi", urgency="critical", reason="bad", sender_id="a", sender=fake_send)

    with pytest.raises(ValueError, match="--reason is required"):
        board_inbox.send_message(to="pm", topic="t", body="hi", urgency="high", reason="  ", sender_id="a", sender=fake_send)

    res_norm = board_inbox.send_message(
        to="pm",
        topic="status",
        body="All quiet",
        urgency="normal",
        reason="Routine note",
        envelope=True,
        sender_id="scout",
        sender=fake_send,
        now_ms=1000,
    )
    assert res_norm["delivered"] == "inbox"
    assert res_norm["urgency"] == "normal"
    assert sent == []
    items = board_inbox.list_inbox("pm", unread_only=True)
    assert len(items) == 1
    parsed_norm = board_inbox.parse_message_envelope(items[0]["body"])
    assert parsed_norm is not None
    assert parsed_norm["payload"]["urgency"] == "normal"
    assert parsed_norm["payload"]["reason"] == "Routine note"

    res_high = board_inbox.send_message(
        to="pm",
        topic="release",
        body="Signing key expires",
        urgency="high",
        reason="Release blocked tonight",
        answer_expected=True,
        reply_with="Approve rotation",
        link="lens://ticket/T-2",
        envelope=True,
        sender_id="scout",
        sender=fake_send,
        now_ms=2000,
    )
    assert res_high["delivered"] == "immediate"
    assert res_high["urgency"] == "high"
    assert len(sent) == 1
    parsed_high = board_inbox.parse_message_envelope(str(sent[0]["body"]))
    assert parsed_high is not None
    assert parsed_high["source"] == "scout"
    assert parsed_high["payload"]["urgency"] == "high"
    assert parsed_high["payload"]["answerExpected"] is True
    assert parsed_high["payload"]["link"] == "lens://ticket/T-2"


def test_infractions_activate_silent_shadow_ban_and_lift_resets_window(temp_board_db: Path) -> None:
    sent: list[dict[str, object]] = []

    def fake_send(to: str, body: str, *, priority: str = "normal", idempotency_key: str = "") -> str:
        sent.append({"to": to, "body": body, "priority": priority})
        return f"m_{len(sent)}"

    # First two infractions do NOT activate shadow ban.
    inf1 = board_inbox.record_infraction(agent_id="a_s_noisy", message_id="m_inf_1", reason="routine ping", issued_by="pm", now_ms=100)
    assert inf1["activeInfractions"] == 1
    assert inf1["shadowBanned"] is False
    inf2 = board_inbox.record_infraction(agent_id="a_s_noisy", message_id="m_inf_2", reason="another routine ping", issued_by="pm", now_ms=200)
    assert inf2["activeInfractions"] == 2
    assert inf2["shadowBanned"] is False

    res_before = board_inbox.send_message(
        to="pm",
        topic="check",
        body="Still pushes on 2",
        urgency="high",
        reason="Testing threshold",
        link="lens://ticket/T-3",
        envelope=True,
        sender_id="a_s_noisy",
        sender=fake_send,
        now_ms=250,
    )
    assert len(sent) == 1

    # Third infraction activates silent shadow ban.
    inf3 = board_inbox.record_infraction(agent_id="a_s_noisy", message_id="m_inf_3", reason="third non-urgent push", issued_by="pm", now_ms=300)
    assert inf3["activeInfractions"] == 3
    assert inf3["shadowBanned"] is True
    assert board_inbox.is_shadow_banned("a_s_noisy") is True

    # Shadow-banned high message does NOT push, queues for PM summary, and leaks nothing.
    res_banned = board_inbox.send_message(
        to="pm",
        topic="check",
        body="Held silently for the 20m summary",
        urgency="high",
        reason="Claims urgent",
        link="lens://ticket/T-3",
        envelope=True,
        sender_id="a_s_noisy",
        sender=fake_send,
        now_ms=400,
    )
    assert len(sent) == 1  # No push occurred!
    assert set(res_banned.keys()) == set(res_before.keys())
    assert res_banned["delivered"] == res_before["delivered"]
    assert res_banned["priority"] == res_before["priority"]
    assert res_banned["urgency"] == res_before["urgency"]
    assert "shadowBanned" not in res_banned
    assert "held" not in str(res_banned).lower()

    attn = board_inbox.list_attention_items(recipient_id="pm", unreported_only=True)
    assert len(attn) == 1
    assert attn[0]["from"] == "a_s_noisy"
    assert attn[0]["reason"] == "Claims urgent"
    assert attn[0]["line"] == "Held silently for the 20m summary"
    assert attn[0]["link"] == "lens://ticket/T-3"

    marked = board_inbox.mark_attention_reported(ids=[attn[0]["id"]], now_ms=500)
    assert marked == 1
    assert board_inbox.list_attention_items(recipient_id="pm", unreported_only=True) == []
    assert len(board_inbox.list_attention_items(recipient_id="pm", unreported_only=False)) == 1

    # Lifting resets the infraction window: 1 new infraction does NOT re-ban.
    lift = board_inbox.lift_shadow_ban(agent_id="a_s_noisy", lifted_by="pm", now_ms=600)
    assert lift["lifted"] is True
    assert board_inbox.is_shadow_banned("a_s_noisy") is False

    inf4 = board_inbox.record_infraction(agent_id="a_s_noisy", message_id="m_inf_4", reason="post-lift slip", issued_by="pm", now_ms=700)
    assert inf4["activeInfractions"] == 1
    assert inf4["shadowBanned"] is False

    board_inbox.send_message(
        to="pm",
        topic="after-lift",
        body="Pushes again after lift",
        urgency="high",
        reason="Really blocked",
        envelope=True,
        sender_id="a_s_noisy",
        sender=fake_send,
        now_ms=800,
    )
    assert len(sent) == 2


def test_ticket_mention_points_to_ticket_and_never_refuses_send(temp_board_db: Path) -> None:
    sent: list[dict[str, object]] = []

    def fake_send(to: str, body: str, *, priority: str = "normal", idempotency_key: str = "") -> str:
        sent.append({"to": to, "body": body, "priority": priority})
        return f"m_{len(sent)}"

    res_norm = board_inbox.send_message(
        to="reviewer",
        topic="Question about T-7",
        body="Can you check line 4?",
        urgency="normal",
        reason="Follow-up",
        envelope=True,
        sender_id="builder",
        sender=fake_send,
        now_ms=1000,
    )
    assert res_norm["delivered"] == "inbox"
    assert "T-7" in res_norm["ticketHint"]
    assert 'lens-cmd proj tickets note T-7 "..."' in res_norm["ticketHint"]
    assert "thread reply" not in res_norm["ticketHint"]

    # Generated command parses cleanly through the real CLI parser.
    import shlex
    from lens import cli
    from lens.command_registry import translate_plugin_first_argv
    cmd_start = res_norm["ticketHint"].index("lens-cmd ")
    cmd_tokens = shlex.split(res_norm["ticketHint"][cmd_start:])[1:]
    parsed = cli.parser().parse_args(translate_plugin_first_argv(cmd_tokens))
    assert parsed.plugin == "projects"
    assert parsed.noun == "ticket"
    assert parsed.verb == "update"
    assert parsed.ref == "T-7"

    # Explicit real TH-* ref is allowed to show thread reply too.
    th_hint = board_inbox.format_ticket_redirect_hint(["T-7"], thread_ref="TH-9")
    assert "lens-cmd thread reply TH-9" in th_hint

    res_high = board_inbox.send_message(
        to="pm",
        topic="Status",
        body="Blocked on T-9 cert",
        urgency="high",
        reason="Release blocked",
        envelope=True,
        sender_id="a_s_builder",
        sender=fake_send,
        now_ms=2000,
    )
    assert res_high["delivered"] == "immediate"
    assert len(sent) == 1
    assert "T-9" in res_high["ticketHint"]

    # Shadow-banned agent still gets the same non-blocking hint and no refusal/leak,
    # including on legacy --priority urgent sends.
    for i in range(3):
        board_inbox.record_infraction(agent_id="a_s_builder", message_id=f"m_h_{i}", reason=f"inf {i}", issued_by="pm", now_ms=3000 + i)
    res_banned = board_inbox.send_message(
        to="pm",
        topic="Status",
        body="Update on T-9",
        urgency="high",
        reason="Checking in",
        envelope=True,
        sender_id="a_s_builder",
        sender=fake_send,
        now_ms=4000,
    )
    assert len(sent) == 1
    assert set(res_banned.keys()) == set(res_high.keys())
    assert "T-9" in res_banned["ticketHint"]
    assert "shadowBanned" not in res_banned

    res_legacy_banned = board_inbox.send_message(
        to="pm",
        topic="Legacy urgent",
        body="Legacy urgent while banned",
        priority="urgent",
        sender_id="a_s_builder",
        sender=fake_send,
        now_ms=4100,
    )
    assert len(sent) == 1  # Legacy urgent was ALSO held!
    assert res_legacy_banned["delivered"] == "immediate"
    assert res_legacy_banned["priority"] == "urgent"
    assert "shadowBanned" not in res_legacy_banned


def test_one_infraction_per_message_id_and_pm_authorization(temp_board_db: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    from types import SimpleNamespace
    from lens.domains.comments.reply_ingress import PROTOCOL_VERSION, ReplyIngress
    from lens.domains.projects import role_policies, ticket_caller

    role_policies.set_policy(
        "proj_mod",
        {"pm": "a_s_pm", "members": {"a_s_pm": {"roles": ["pm"]}, "a_s_worker": {"roles": ["builder"]}}},
    )

    # Missing message_id is refused; repeated message_id counts only ONCE.
    with pytest.raises(ValueError, match="--message-id is required"):
        board_inbox.record_infraction(
            agent_id="a_s_worker", message_id="  ", reason="missing id", issued_by="a_s_pm", now_ms=50
        )

    first = board_inbox.record_infraction(
        agent_id="a_s_worker", message_id="m_dup", reason="not urgent", issued_by="a_s_pm", now_ms=100
    )
    second = board_inbox.record_infraction(
        agent_id="a_s_worker", message_id="m_dup", reason="retry", issued_by="a_s_pm", now_ms=200
    )
    assert first["activeInfractions"] == 1
    assert second["activeInfractions"] == 1
    assert second["duplicate"] is True
    assert second["id"] == first["id"]

    # Non-PM is refused on socket moderation endpoints; PM succeeds and durable ID wins on sends.
    ingress = ReplyIngress(SimpleNamespace(emit=lambda *a, **k: None))
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_worker", "agent"))
    for req in (
        {"v": PROTOCOL_VERSION, "kind": "board_msg_infraction_record", "agentId": "a_s_worker", "messageId": "m_x", "reason": "self"},
        {"v": PROTOCOL_VERSION, "kind": "board_msg_shadow_ban_lift", "agentId": "a_s_worker"},
        {"v": PROTOCOL_VERSION, "kind": "board_msg_attention_list"},
        {"v": PROTOCOL_VERSION, "kind": "board_msg_attention_mark_reported", "ids": ["att_1"]},
    ):
        resp = asyncio.run(ingress._admit_board_inbox(req, pid=1234))
        assert resp["ok"] is False
        assert resp["code"] == "forbidden"

    # Durable sender ID is enforced across renames on board_msg_send.
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_worker", "agent"))
    send_resp = asyncio.run(
        ingress._admit_board_inbox(
            {
                "v": PROTOCOL_VERSION,
                "kind": "board_msg_send",
                "to": "a_s_pm",
                "topic": "Rename test",
                "body": "Hello",
                "urgency": "normal",
                "reason": "FYI",
                "sender": "renamed-display-name",
            },
            pid=1234,
        )
    )
    assert send_resp["ok"] is True
    inbox_rows = board_inbox.list_inbox("a_s_pm", unread_only=True)
    assert inbox_rows[0]["senderId"] == "a_s_worker"

    # PM succeeds on moderation socket endpoints and records verified caller ID as issuedBy.
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_pm", "agent"))
    pm_inf = asyncio.run(
        ingress._admit_board_inbox(
            {
                "v": PROTOCOL_VERSION,
                "kind": "board_msg_infraction_record",
                "agentId": "a_s_worker",
                "messageId": "m_pm_1",
                "reason": "weak reason",
                "issuedBy": "spoofed_name",
            },
            pid=5678,
        )
    )
    assert pm_inf["ok"] is True
    assert pm_inf["issuedBy"] == "a_s_pm"
    assert pm_inf["activeInfractions"] == 2

    # Service methods refuse unauthenticated calls (no trusted peer set in ticket_caller.caller).
    from lens.domains.board.service import BoardService

    class _Args:
        def __init__(self, data: dict) -> None:
            self._data = data
        def model_dump(self) -> dict:
            return dict(self._data)

    svc = BoardService()
    handle = SimpleNamespace(emit=lambda *a, **k: None)
    for fn, payload in (
        (svc.msg_send, {"to": "a_s_pm", "topic": "t", "body": "b", "sender": "spoofed"}),
        (svc.msg_infraction_record, {"agentId": "a_s_worker", "messageId": "m_svc", "reason": "r", "issuedBy": "a_s_pm"}),
        (svc.msg_shadow_ban_lift, {"agentId": "a_s_worker", "liftedBy": "a_s_pm"}),
        (svc.msg_attention_list, {"actorId": "a_s_pm"}),
        (svc.msg_attention_mark_reported, {"ids": ["att_1"], "actorId": "a_s_pm"}),
    ):
        with pytest.raises(PermissionError):
            asyncio.run(fn(_Args(payload), handle))


def test_renamed_target_resolves_to_durable_agent_id(temp_board_db: Path) -> None:
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        conn.execute(
            """
            INSERT INTO project_runtime_links
            (id, project_id, kind, source, target_id, metadata_json, created_at, updated_at)
            VALUES ('lnk_scout', 'proj_r', 'nexus-agent', 'nexus', 'a_s_scout', ?, 1.0, 1.0)
            """,
            (json.dumps({"name": "ScoutRenamed", "displayName": "ScoutRenamed"}),),
        )
        conn.commit()
    finally:
        conn.close()

    inf = board_inbox.record_infraction(
        agent_id="ScoutRenamed",
        message_id="m_ren_1",
        reason="routine ping",
        issued_by="a_s_pm",
        now_ms=100,
    )
    assert inf["agentId"] == "a_s_scout"
    lift = board_inbox.lift_shadow_ban(agent_id="ScoutRenamed", lifted_by="a_s_pm", now_ms=200)
    assert lift["agentId"] == "a_s_scout"

    # Unknown name and ambiguous name are refused with ZERO rows written; retrying by durable ID succeeds.
    with pytest.raises(ValueError, match="durable agent ID"):
        board_inbox.record_infraction(agent_id="NoSuchAgent", message_id="m_unk", reason="r", issued_by="a_s_pm", now_ms=250)
    with pytest.raises(ValueError, match="durable agent ID"):
        board_inbox.lift_shadow_ban(agent_id="NoSuchAgent", lifted_by="a_s_pm", now_ms=260)

    conn = scaffold_cache._connect_ui_cache_db()
    try:
        conn.execute(
            """
            INSERT INTO project_runtime_links
            (id, project_id, kind, source, target_id, metadata_json, created_at, updated_at)
            VALUES
              ('lnk_dup_1', 'proj_r', 'nexus-agent', 'nexus', 'a_s_dup_1', ?, 1.0, 1.0),
              ('lnk_dup_2', 'proj_r', 'nexus-agent', 'nexus', 'a_s_dup_2', ?, 1.0, 1.0)
            """,
            (
                json.dumps({"name": "SharedName", "displayName": "SharedName"}),
                json.dumps({"name": "SharedName", "displayName": "SharedName"}),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    with pytest.raises(ValueError, match="durable agent ID"):
        board_inbox.record_infraction(agent_id="SharedName", message_id="m_ambig", reason="r", issued_by="a_s_pm", now_ms=300)
    assert [i for i in board_inbox.list_infractions() if i["messageId"] in ("m_unk", "m_ambig")] == []

    retried = board_inbox.record_infraction(agent_id="a_s_dup_1", message_id="m_ambig", reason="r", issued_by="a_s_pm", now_ms=310)
    assert retried["agentId"] == "a_s_dup_1"
    assert retried["activeInfractions"] == 1


def test_existing_db_without_msg_urgency_tables_auto_migrates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_path = tmp_path / "legacy-ui-cache.sqlite3"
    monkeypatch.setattr(scaffold_cache, "UI_CACHE_DB_PATH", db_path)
    conn = sqlite3.connect(str(db_path))
    try:
        ensure_board_schema(conn)
        conn.execute("DROP TABLE board_msg_infractions")
        conn.execute("DROP TABLE board_msg_shadow_bans")
        conn.execute("DROP TABLE board_msg_attention_queue")
        conn.commit()
    finally:
        conn.close()

    assert board_inbox.is_shadow_banned("a_s_anyone") is False
    assert board_inbox.list_attention_items() == []
    inf = board_inbox.record_infraction(agent_id="a_s_anyone", message_id="m_mig_1", reason="test", issued_by="pm", now_ms=10)
    assert inf["activeInfractions"] == 1
