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

    async def nobody(_app: object) -> None:
        return None

    monkeypatch.setattr("lens.domains.projects._agent_identity.fetch_live_nexus_agents", nobody)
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


def test_only_a_ticket_in_review_and_never_its_maker(ticket: str) -> None:
    with pytest.raises(RuntimeError, match="in review"):
        _update(ticket, reviewerId="you")
    with pytest.raises(RuntimeError, match="did the work"):
        _update(ticket, status="in_review", reviewerId=MAKER)
    assert store.get_item(ticket)["status"] != "in_review"


def test_the_person_gets_no_message_meant_for_agents(ticket: str) -> None:
    _update(ticket, status="in_review", reviewerId="you")
    with action_items._read_connection() as conn:
        assert conn.execute("SELECT count(*) FROM board_hook_intents WHERE recipient_id = 'you'").fetchone()[0] == 0
