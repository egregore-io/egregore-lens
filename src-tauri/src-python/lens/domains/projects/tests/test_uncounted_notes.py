"""What the build queue writes on a ticket does not fill it, and a full ticket takes it."""
from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import pytest

RUN = "0123456789abcdef0123456789abcdef"
SHA = "1" * 40
LOG = "/home/me/Builds/logs/check.log"


def started_note(run: str = RUN, label: str = "check") -> str:
    return f"Build started: {label} at {SHA} (routing; run {run})."


def ended_note(run: str = RUN, label: str = "check", result: str = "succeeded", code: Any = 0,
               machine: str = "builder-1", seconds: int = 42, flag: str = "") -> str:
    return (f"Build finished: {label} ({machine}; {result}; exit {code}; "
            f"duration {seconds}s{flag}; run {run}). Log: {LOG}")


@pytest.fixture
def board(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import lens.appspace as appspace
    import lens.domains.projects._helpers as helpers
    import lens.stores.scaffold_cache as cache

    folder = tmp_path / "cache"
    folder.mkdir()
    monkeypatch.setattr(cache, "UI_CACHE_DB_PATH", folder / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace, "CACHE_ROOT", folder)
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    return folder / "ui-cache.sqlite3"


def ticket(title: str = "Fix sends", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    item = ActionItem(**{"id": f"item-{time.time_ns()}", "title": title, "status": "todo",
                         "createdAt": now, "updatedAt": now, **fields})
    return asyncio.run(action_item_create_impl(ActionItemCreateArgs(item=item), object()))


def note(item_id: str, body: str, *, author: str = "builder", source: str = "cli") -> Any:
    from lens.domains.projects.action_item_updates import action_item_update_add_impl
    from lens.schemas import ActionItemUpdateAddArgs

    return asyncio.run(action_item_update_add_impl(
        ActionItemUpdateAddArgs(item_id=item_id, body=body, author=author, source=source), object()))


def test_notes_of_builds_do_not_fill_a_ticket_and_a_full_one_takes_them(board: Path, monkeypatch: pytest.MonkeyPatch):
    from lens.domains.projects import action_item_updates as updates

    monkeypatch.setattr(updates, "MAX_UPDATES_PER_ITEM", 3)
    item = ticket()
    for number in range(4):
        run = f"{number:032x}"
        note(item.id, started_note(run))
        note(item.id, ended_note(run))
    for number in range(3):
        note(item.id, f"word {number}")
    with pytest.raises(RuntimeError, match="maximum of 3 updates"):
        note(item.id, "one word too many")
    # The full ticket still takes the start and the end of a run.
    assert note(item.id, started_note("f" * 32)).id
    assert note(item.id, ended_note("f" * 32, result="failed", code=1)).id
    # Only what the queue itself writes; the same words by hand are a word like any other.
    with pytest.raises(RuntimeError, match="maximum of 3 updates"):
        note(item.id, "Build started: I think it is fine")
    with pytest.raises(RuntimeError, match="maximum of 3 updates"):
        note(item.id, started_note("e" * 32), source="ui")


@pytest.mark.parametrize("body", [
    started_note(),
    ended_note(),
    ended_note(seconds=2000, flag="; over 30 min"),
    ended_note(result="failed", code=1),
    ended_note(result="unconfirmed; inspect before retrying", code="unknown"),
    ended_note(result="not dispatched", code=2, machine="none"),
])
def test_python_and_sqlite_know_the_same_notes(board: Path, body: str):
    from lens.domains.projects.uncounted_notes import COUNTED_NOTE, is_uncounted_note
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    assert is_uncounted_note("note", body, "cli")
    item = ticket()
    note(item.id, body)
    note(item.id, "a word")
    conn = _connect_ui_cache_db()
    try:
        rows = conn.execute(f"SELECT body FROM action_item_updates WHERE {COUNTED_NOTE}").fetchall()
    finally:
        conn.close()
    assert [row[0] for row in rows] == ["a word"]
