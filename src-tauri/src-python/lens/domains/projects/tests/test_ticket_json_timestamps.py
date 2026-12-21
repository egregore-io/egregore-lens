"""Tests for --json on ticket list/show with timestamps and derived assignedAt."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
from typing import Any

import pytest

from lens import cli
from lens.domains.projects.action_items import (
    _read_connection,
    action_item_create_impl,
    action_item_update_impl,
    action_items_list_impl,
)
from lens.domains.projects.refs import ref_lookup_impl
from lens.schemas.projects import ActionItemCreateArgs, ActionItemUpdateArgs, RefLookupArgs


def _run(coro):
    return asyncio.run(coro)


class _FakeHandle:
    pass


def _setup_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    return db_path


def _create_item(
    item_id: str,
    *,
    title: str,
    status: str = "todo",
    assignee: dict[str, str] | None = None,
    labels: list[str] | None = None,
    created_at: int = 1_700_000_000_000,
):
    payload: dict[str, Any] = {
        "id": item_id,
        "title": title,
        "description": "Scope for " + title,
        "status": status,
        "priority": "high",
        "labels": labels or [],
        "createdAt": created_at,
        "updatedAt": created_at,
        "egregoreProjectId": "",
        "project": "",
    }
    if assignee is not None:
        payload["assignee"] = assignee
    return _run(action_item_create_impl(ActionItemCreateArgs(item=payload), _FakeHandle()))


def test_derived_assigned_at_lifecycle_and_non_persistence(tmp_path, monkeypatch):
    _setup_db(tmp_path, monkeypatch)

    # 1. Created unassigned -> assignedAt is None.
    unassigned = _create_item("item-unassigned", title="Unassigned ticket", created_at=1_700_000_001_000)
    assert unassigned.assignedAt is None

    # 2. Created already assigned -> assignedAt falls back to createdAt.
    preassigned = _create_item(
        "item-preassigned",
        title="Created assigned ticket",
        status="in_progress",
        assignee={"type": "user", "id": "validator"},
        labels=["impact:bug"],
        created_at=1_700_000_002_000,
    )
    assert preassigned.assignedAt == preassigned.createdAt

    # 3. Assign the unassigned ticket -> assignedAt equals the assignee_change timestamp.
    assigned = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=unassigned.id,
                patch={"assignee": {"type": "user", "id": "engineer"}, "status": "in_progress", "assignedAt": 123},
                update_author="triager",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert assigned.assignedAt is not None
    assert assigned.assignedAt != 123
    assert assigned.assignedAt == assigned.updatedAt

    # 4. Non-assignee edit keeps assignedAt unchanged.
    first_assigned_at = assigned.assignedAt
    edited = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=unassigned.id,
                patch={"title": "Renamed in-progress ticket", "assignedAt": 456},
                update_author="triager",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert edited.assignedAt == first_assigned_at
    assert edited.updatedAt > first_assigned_at

    # 5. Reassign advances assignedAt to the new assignee_change timestamp.
    reassigned = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=unassigned.id,
                patch={"assignee": {"type": "user", "id": "reviewer"}},
                update_author="triager",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert reassigned.assignedAt is not None
    assert reassigned.assignedAt > first_assigned_at
    assert reassigned.assignedAt == reassigned.updatedAt

    # 6. Verify action_items_list and ref_lookup agree and item_json never stores assignedAt.
    listed = {it.id: it for it in _run(action_items_list_impl(_FakeHandle())).items}
    assert listed[preassigned.id].assignedAt == preassigned.createdAt
    assert listed[unassigned.id].assignedAt == reassigned.assignedAt

    looked_up = _run(ref_lookup_impl(RefLookupArgs(ref=reassigned.ref), _FakeHandle()))
    assert looked_up.task is not None
    assert looked_up.task.assignedAt == reassigned.assignedAt
    assert looked_up.task.statusChangedAt == reassigned.statusChangedAt

    with _read_connection() as conn:
        for item_id in (unassigned.id, preassigned.id):
            raw = json.loads(conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()[0])
            assert "assignedAt" not in raw

    # 7. Unassign clears assignedAt back to None.
    cleared = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=unassigned.id,
                patch={"assignee": {"type": "user", "id": ""}},
                update_author="triager",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )
    assert cleared.assignedAt is None
    listed_after = {it.id: it for it in _run(action_items_list_impl(_FakeHandle())).items}
    assert listed_after[unassigned.id].assignedAt is None


def test_cli_list_and_show_json_and_mcp_fields(tmp_path, monkeypatch, capsys):
    _setup_db(tmp_path, monkeypatch)

    t1 = _create_item(
        "item-1",
        title="Active ticket one",
        status="in_progress",
        assignee={"type": "user", "id": "validator"},
        labels=["impact:stability"],
        created_at=1_700_000_010_000,
    )
    t2 = _create_item(
        "item-2",
        title="Active ticket two",
        status="todo",
        created_at=1_700_000_020_000,
    )
    t2 = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=t2.id,
                patch={"assignee": {"type": "user", "id": "engineer"}, "status": "in_progress"},
                update_author="triager",
                update_source="cli",
            ),
            _FakeHandle(),
        )
    )

    from lens.domains.projects.action_item_updates import action_item_updates_list_impl
    from lens.schemas.projects import ActionItemUpdatesListArgs

    class _LocalClient:
        async def invoke(self, method: str, args: dict[str, Any]):
            if method == "projects.action_items_list":
                res = await action_items_list_impl(_FakeHandle())
                return res.model_dump(mode="json")
            if method == "projects.ref_lookup":
                res = await ref_lookup_impl(RefLookupArgs(ref=args["ref"]), _FakeHandle())
                return res.model_dump(mode="json")
            if method == "projects.action_item_updates_list":
                res = await action_item_updates_list_impl(
                    ActionItemUpdatesListArgs(item_id=args["item_id"]),
                    _FakeHandle(),
                )
                return res.model_dump(mode="json")
            if method == "comments.threads_list":
                return {"threads": []}
            raise AssertionError(f"unexpected invoke: {method}")

    client = _LocalClient()

    # Acceptance: `ticket list --status in_progress --json` returns assignedAt for every ticket.
    list_args = cli.parser().parse_args(["projects", "ticket", "list", "--status", "in_progress", "--json"])
    _run(cli.execute(list_args, client, io.StringIO()))
    out = capsys.readouterr()
    assert out.err == ""
    listed_json = json.loads(out.out)
    assert listed_json["total"] == 2
    assert listed_json["truncated"] is False
    assert len(listed_json["items"]) == 2
    by_id = {it["id"]: it for it in listed_json["items"]}
    for item_id, expected_assigned_at in ((t1.id, t1.createdAt), (t2.id, t2.assignedAt)):
        row = by_id[item_id]
        assert row["createdAt"] is not None
        assert row["updatedAt"] is not None
        assert row["statusChangedAt"] is not None
        assert row["assignedAt"] == expected_assigned_at
        assert isinstance(row["labels"], list)
        assert row["assignee"]["id"]

    # `ticket show T-N --json` returns item timestamps + assignedAt + updates with createdAt.
    show_args = cli.parser().parse_args(["projects", "ticket", "show", t2.ref, "--json"])
    _run(cli.execute(show_args, client, io.StringIO()))
    show_out = capsys.readouterr()
    assert show_out.err == ""
    shown = json.loads(show_out.out)
    assert shown["id"] == t2.id
    assert shown["createdAt"] == t2.createdAt
    assert shown["updatedAt"] == t2.updatedAt
    assert shown["statusChangedAt"] == t2.statusChangedAt
    assert shown["assignedAt"] == t2.assignedAt
    assert isinstance(shown["updates"], list) and len(shown["updates"]) >= 1
    assert all(isinstance(u["createdAt"], int) for u in shown["updates"])
    assert any(u["kind"] == "assignee_change" for u in shown["updates"])

    # MCP action_board.list_items and action_board.get_item expose identical timestamp fields.
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[6] / "plugins/lens.action-board"))
    from lens_action_board import backend as ab_backend

    caller = object()
    mcp_list = _run(ab_backend._list_items({"status": "in_progress"}, caller, _FakeHandle()))
    assert mcp_list["total"] == 2
    mcp_by_id = {it["id"]: it for it in mcp_list["items"]}
    assert mcp_by_id[t1.id]["assignedAt"] == t1.createdAt
    assert mcp_by_id[t2.id]["assignedAt"] == t2.assignedAt

    mcp_get = _run(ab_backend._get_item({"itemId": t2.ref}, caller, _FakeHandle()))
    assert mcp_get["item"]["assignedAt"] == t2.assignedAt
    assert mcp_get["item"]["statusChangedAt"] == t2.statusChangedAt
    assert mcp_get["item"]["createdAt"] == t2.createdAt
    assert mcp_get["item"]["updatedAt"] == t2.updatedAt
    assert all(isinstance(u["createdAt"], int) for u in mcp_get["updates"])
