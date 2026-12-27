"""A ticket is served with its times in milliseconds, whatever its row on the board keeps."""
from __future__ import annotations

import asyncio
import time

import pytest

from lens.domains.board import service
from lens.stores.scaffold_cache import _connect_ui_cache_db


async def _create(ticket_id: str, title: str, at: int) -> None:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    item = ActionItem.model_validate({"id": ticket_id, "title": title, "status": "todo", "metadata": {"ticketType": "issue"}, "createdAt": at, "updatedAt": at})
    await action_item_create_impl(ActionItemCreateArgs(item=item), None)


@pytest.mark.parametrize(("kept_in", "title"), [("milliseconds", "Oil the crane"), ("seconds", "Paint both boats")])
def test_a_ticket_without_an_owner_has_a_time_of_today(kept_in: str, title: str) -> None:
    at = int(time.time() * 1000) - 60_000
    asyncio.run(_create(f"crane-{kept_in}", title, at))
    conn = _connect_ui_cache_db()
    try:
        value = at if kept_in == "milliseconds" else at / 1000
        conn.execute("UPDATE board_items SET updated_at = ?, owner = '' WHERE id = ?", (value, f"crane-{kept_in}"))
        conn.commit()
        rows, _ = service._list_lens_items_direct_conn(conn)
    finally:
        conn.close()
    served = next(row for row in rows if row["id"] == f"crane-{kept_in}")
    assert served["updatedAt"] == at
    assert service._hydrate_single_lens_item_sync(f"crane-{kept_in}")["updatedAt"] == at
