"""A ticket closed at the screen is told to its owner quietly: by the board, and never as a turn."""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.board import hooks, inbox, store
from lens.domains.projects import role_policies
from lens.stores import scaffold_cache
from lens.stores.board_schema import ensure_board_schema

NOW = 1_700_000_000_000


@pytest.fixture
def ticket(tmp_path: Path) -> dict[str, Any]:
    scaffold_cache.UI_CACHE_DB_PATH = tmp_path / "ui-cache.sqlite3"
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj', 'Project', ?, ?)",
            (time.time(), time.time()),
        )
        conn.commit()
    finally:
        conn.close()
    role_policies.set_policy(
        "proj", {"pm": "lead", "members": {"lead": {"roles": ["pm"]}, "maker": {"roles": ["builder-backend"]}}}
    )
    store.create_item(title="Still open", item_type="ticket", project_id="proj", owner="maker", actor="lead")
    return store.create_item(title="Login", item_type="ticket", project_id="proj", owner="maker", actor="lead")


def _change(ticket: dict[str, Any], status: str, actor: str) -> None:
    hooks.process_event(store.update_item(ticket["id"], status=status, actor=actor)["event"], now_ms=NOW)


def _tell(turn_active: bool, at: int) -> list[str]:
    sent: list[str] = []

    def sender(recipient: str, body: str, *, priority: str, idempotency_key: str) -> str:
        if recipient == "maker":
            sent.append(body)
        return f"m_{len(sent)}"

    hooks.flush_due_intents(sender=sender, now_ms=at)
    facts = {"maker": {"fresh": True, "turnActive": turn_active, "backgroundTasks": 0, "liveSubagents": 0}}
    inbox.evaluate_inbox_digests(runtime_facts=facts, sender=sender, now_ms=at)
    return sent


def test_an_idle_agent_is_not_woken_and_reads_it_in_its_next_turn(ticket: dict[str, Any]) -> None:
    _change(ticket, "done", "user")
    assert _tell(False, NOW + 60_000) == []
    assert _tell(False, NOW + 3_600_000) == []
    told = _tell(True, NOW + 3_700_000)
    assert len(told) == 1 and "(Login) was closed as Done by the user" in told[0]
    assert _tell(False, NOW + 3_800_000) == []


def test_it_goes_along_with_something_that_does_need_the_agent(ticket: dict[str, Any]) -> None:
    _change(ticket, "done", "user")
    _tell(False, NOW + 60_000)
    inbox.send_message(to="maker", topic="Question", body="Can you look?", sender_id="lead", now_ms=NOW + 70_000)
    told = _tell(False, NOW + 80_000)
    assert len(told) == 1 and "Can you look?" in told[0] and "closed as Done" in told[0]


@pytest.mark.parametrize(("first", "then", "words"), [(None, "dropped", "abandoned"), ("done", "todo", "reopened")])
def test_abandoned_and_reopened(ticket: dict[str, Any], first: str | None, then: str, words: str) -> None:
    if first:
        _change(ticket, first, "maker")
    _change(ticket, then, "user")
    told = _tell(True, NOW + 60_000)
    assert len(told) == 1 and f"was {words} by the user" in told[0]


def test_a_ticket_an_agent_closed_is_not_put_on_the_person(ticket: dict[str, Any]) -> None:
    _change(ticket, "done", "lead")
    assert _tell(True, NOW + 60_000) == []
