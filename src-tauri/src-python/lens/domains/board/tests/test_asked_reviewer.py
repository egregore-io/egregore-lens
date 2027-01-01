"""Who is asked to review a ticket is written down when it goes to review, and can be changed there."""
from __future__ import annotations

import asyncio
from pathlib import Path
import time

import pytest

from lens.domains.board import hooks, store
from lens.domains.projects import action_items
from lens.schemas import ActionItemCreateArgs, ActionItemUpdateArgs
from lens.stores import scaffold_cache
from lens.stores.board_schema import ensure_board_schema

MAKER, READER = "a_s_" + "1" * 32, "a_s_" + "2" * 32


@pytest.fixture
def ticket(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> str:
    scaffold_cache.UI_CACHE_DB_PATH = tmp_path / "ui-cache.sqlite3"

    conn = scaffold_cache._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj', 'Project', ?, ?)", (time.time(), time.time()))
        conn.commit()
    finally:
        conn.close()
    item = {"id": "login", "createdAt": 1, "updatedAt": 1, "title": "Login page", "status": "in_progress", "egregoreProjectId": "proj", "assignee": {"type": "profile", "id": MAKER}}
    return asyncio.run(action_items.action_item_create_impl(ActionItemCreateArgs(item=item), None)).id


def _update(item_id: str, **patch: object):
    return asyncio.run(action_items.action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), None))


def _asked(item_id: str) -> object:
    with action_items._read_connection() as conn:
        return (store.project_active_review_conn(conn, item_id) or {}).get("reviewerId")


def test_who_is_asked_goes_with_the_ticket_into_review(ticket: str) -> None:
    saved = _update(ticket, status="in_review", reviewerId="me")
    assert (saved.status, saved.activeReview["reviewerId"], _asked(ticket)) == ("in_review", "you", "you")
    _update(ticket, title="Sign-in page")
    assert _asked(ticket) == "you"
    _update(ticket, reviewerId=READER)
    assert _asked(ticket) == READER
    _update(ticket, reviewerId="")
    assert _asked(ticket) is None
    assert [round_["reviewerId"] for round_ in store.list_review_rounds(ticket)] == ["you", READER, None]


def test_nobody_is_made_up(ticket: str) -> None:
    assert _update(ticket, status="in_review").activeReview is None
    assert store.list_review_rounds(ticket) == []


def test_reviewer_can_be_named_before_review_but_never_the_maker(ticket: str) -> None:
    planned = _update(ticket, reviewerId="you")
    assert planned.status == "in_progress"
    assert planned.plannedReviewerId == "you"
    assert planned.plannedReviewerSource == "ticket"
    assert planned.activeReview is None
    with pytest.raises(RuntimeError, match="did the work"):
        _update(ticket, reviewerId=MAKER)
    with pytest.raises(RuntimeError, match="did the work"):
        _update(ticket, status="in_review", reviewerId=MAKER)
    assert store.get_item(ticket)["status"] != "in_review"


def test_planned_reviewer_at_create_routes_on_in_review_and_override_is_one_time(
    ticket: str,
) -> None:
    other = "a_s_" + "3" * 32
    created = asyncio.run(
        action_items.action_item_create_impl(
            ActionItemCreateArgs(
                item={
                    "id": "signup",
                    "createdAt": 2,
                    "updatedAt": 2,
                    "title": "Sign up screen",
                    "status": "todo",
                    "egregoreProjectId": "proj",
                    "assignee": {"type": "profile", "id": MAKER},
                    "reviewerId": READER,
                }
            ),
            None,
        )
    )
    assert created.plannedReviewerId == READER
    assert created.plannedReviewerSource == "ticket"
    assert created.activeReview is None
    from lens.domains.projects.refs import ref_lookup_impl
    from lens.schemas import RefLookupArgs

    lookup = asyncio.run(ref_lookup_impl(RefLookupArgs(ref=created.ref), None))
    assert lookup.task.plannedReviewerId == READER

    # One-time override on in_review wins for this round without erasing the standing reviewer.
    in_rev = _update(created.id, status="in_review", reviewerId=other)
    assert in_rev.activeReview["reviewerId"] == other
    assert in_rev.plannedReviewerId == READER

    # Moving back and re-entering in_review without --reviewer routes to the standing reviewer
    # and emits exactly one review request message.
    _update(created.id, status="in_progress")
    back_in_rev = _update(created.id, status="in_review")
    assert back_in_rev.activeReview["reviewerId"] == READER
    now_ms = int(time.time() * 1000)
    for ev in store.list_events(item_id=created.id):
        hooks.process_event(ev, now_ms=now_ms)
    sent_msgs: list[tuple[str, str]] = []
    hooks.flush_due_intents(
        sender=lambda recipient_id, body, **kw: sent_msgs.append((recipient_id, body)) or "m_rev",
        now_ms=now_ms + 60_000,
        route_non_urgent_to_inbox=False,
    )
    reader_msgs = [body for rec, body in sent_msgs if rec == READER]
    assert len(reader_msgs) == 1
    assert reader_msgs[0].startswith("Ready for review:")


def test_project_default_reviewer_applies_on_entry_and_leaves_existing_in_review_alone(
    ticket: str,
) -> None:
    from lens.domains.projects import role_policies

    # Already in review with nobody asked: setting a project default later must leave it as it is.
    existing = _update(ticket, status="in_review")
    assert existing.activeReview is None
    role_policies.patch_policy("proj", {"reviewer": READER})
    untouched = _update(ticket, title="Login page copy")
    assert untouched.activeReview is None

    # A new ticket that names nobody inherits the project default before and upon entering review.
    fresh = asyncio.run(
        action_items.action_item_create_impl(
            ActionItemCreateArgs(
                item={
                    "id": "profile",
                    "createdAt": 3,
                    "updatedAt": 3,
                    "title": "Profile settings",
                    "status": "in_progress",
                    "egregoreProjectId": "proj",
                    "assignee": {"type": "profile", "id": MAKER},
                }
            ),
            None,
        )
    )
    assert fresh.plannedReviewerId == READER
    assert fresh.plannedReviewerSource == "project"
    sent = _update(fresh.id, status="in_review")
    assert sent.activeReview["reviewerId"] == READER


@pytest.mark.parametrize("response", ["timeout", "malformed", "empty"])
def test_review_entry_distinguishes_unknown_roster_from_confirmed_absence(
    ticket: str, monkeypatch: pytest.MonkeyPatch, response: str,
) -> None:
    _update(ticket, reviewerId=READER)

    async def dispatch(command, args, app_handle):
        if command == "nexus.status":
            return {"connected": True, "gatewayUrl": "bridge://local"}
        assert command == "nexus.members"
        if response == "timeout":
            raise TimeoutError
        if response == "malformed":
            return {}
        return {"members": [] if response == "empty" else [{"agentId": READER, "presence": "online"}]}

    monkeypatch.setattr("lens.runtime.command.dispatch", dispatch)

    def enter():
        return asyncio.run(action_items.action_item_update_impl(
            ActionItemUpdateArgs(id=ticket, patch={"status": "in_review"}), object(),
        ))

    result = enter()
    with action_items._read_connection() as conn:
        notes = conn.execute("SELECT body FROM action_item_updates WHERE item_id = ?", (ticket,)).fetchall()
    if response == "empty":
        assert result.activeReview is None
        assert any("cannot be reached" in note for note, in notes)
        return
    assert not any("cannot be reached" in note for note, in notes)
    assert result.activeReview["reviewerId"] == READER
    response = "online"
    assert enter().activeReview["roundRef"] == result.activeReview["roundRef"]
    assert len(store.list_review_rounds(ticket)) == 1


def test_reviewer_same_as_builder_or_unreachable_reports_on_ticket_and_to_pm(
    ticket: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.projects import role_policies
    from lens.domains.projects._agent_identity import LiveAgentSnapshot, LiveNexusAgent

    pm = "a_s_" + "9" * 32
    ghost = "a_s_" + "8" * 32
    role_policies.set_policy("proj", {"pm": pm, "reviewer": MAKER})

    # 1. Project default reviewer is the builder -> says so on the ticket and to the PM; picks nobody.
    entered = _update(ticket, status="in_review")
    assert entered.activeReview is None
    with action_items._read_connection() as conn:
        notes = [r[0] for r in conn.execute("SELECT body FROM action_item_updates WHERE item_id = ?", (ticket,)).fetchall()]
        pm_intents = [
            (r[0], r[1], r[2])
            for r in conn.execute(
                "SELECT recipient_id, rule, payload_json FROM board_hook_intents WHERE item_id = ? AND rule = 'reviewer_unavailable'",
                (ticket,),
            ).fetchall()
        ]
    assert any("builder" in n.lower() for n in notes)
    assert len(pm_intents) == 1 and pm_intents[0][0] == pm

    # 2. Reviewer cannot be reached on the live roster -> says so on the ticket and to the PM; picks nobody.
    async def live_roster(_app: object) -> LiveAgentSnapshot:
        return LiveAgentSnapshot(
            gateway_url="http://127.0.0.1:4100",
            agents=(LiveNexusAgent(agent_id=MAKER, name="Builder", presence="online"),),
        )

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", live_roster)
    role_policies.patch_policy("proj", {"reviewer": ghost})
    second = asyncio.run(
        action_items.action_item_create_impl(
            ActionItemCreateArgs(
                item={
                    "id": "alerts",
                    "createdAt": 4,
                    "updatedAt": 4,
                    "title": "Alert bell",
                    "status": "in_progress",
                    "egregoreProjectId": "proj",
                    "assignee": {"type": "profile", "id": MAKER},
                }
            ),
            None,
        )
    )
    entered_ghost = _update(second.id, status="in_review")
    assert entered_ghost.activeReview is None
    with action_items._read_connection() as conn:
        notes2 = [r[0] for r in conn.execute("SELECT body FROM action_item_updates WHERE item_id = ?", (second.id,)).fetchall()]
        pm_intents2 = conn.execute(
            "SELECT recipient_id FROM board_hook_intents WHERE item_id = ? AND rule = 'reviewer_unavailable'",
            (second.id,),
        ).fetchall()
    assert any("cannot be reached" in n.lower() for n in notes2)
    assert [r[0] for r in pm_intents2] == [pm]


def test_coalesced_reassigned_and_review_request_lets_review_win_topic_and_lead_text(
    ticket: str,
) -> None:
    now_ms = int(time.time() * 1000)
    # Reassign away from READER, then send to READER for review within the same 5 s window.
    hooks.process_event(
        {
            "id": "ev_reassign",
            "type": "item.reassigned",
            "key": ticket,
            "payload": {
                "itemId": ticket,
                "itemRef": "T-1",
                "title": "Login page",
                "projectId": "proj",
                "actor": "coordinator",
                "before": {"owner": READER, "status": "in_progress", "priority": "medium"},
                "after": {"owner": MAKER, "status": "in_progress", "priority": "medium"},
            },
        },
        now_ms=now_ms,
    )
    hooks.process_event(
        {
            "id": "ev_review",
            "type": "review.started",
            "key": ticket,
            "payload": {
                "itemId": ticket,
                "itemRef": "T-1",
                "title": "Login page",
                "projectId": "proj",
                "actor": MAKER,
                "builderId": MAKER,
                "reviewerId": READER,
                "before": {"owner": MAKER, "status": "in_progress", "priority": "medium"},
                "after": {"owner": MAKER, "status": "in_review", "priority": "medium"},
            },
        },
        now_ms=now_ms + 2_000,
    )
    delivered = hooks.flush_due_intents(
        sender=lambda *a, **kw: "m_1",
        now_ms=now_ms + 10_000,
        route_non_urgent_to_inbox=True,
    )
    mine = [d for d in delivered if d["recipientId"] == READER]
    assert len(mine) == 1
    assert mine[0]["topic"].startswith("Ready for review:")
    with action_items._read_connection() as conn:
        row = conn.execute(
            "SELECT topic, body FROM board_inbox_messages WHERE id = ?",
            (mine[0]["messageId"],),
        ).fetchone()
    assert row[0].startswith("Ready for review:")
    lines = [line for line in str(row[1]).splitlines() if line.strip()]
    assert lines[0].startswith("Ready for review:")
    assert any(line.startswith("Reassigned to ") for line in lines[1:])


def test_the_person_gets_no_message_meant_for_agents(ticket: str) -> None:
    _update(ticket, status="in_review", reviewerId="you")
    with action_items._read_connection() as conn:
        assert conn.execute("SELECT count(*) FROM board_hook_intents WHERE recipient_id = 'you'").fetchone()[0] == 0
