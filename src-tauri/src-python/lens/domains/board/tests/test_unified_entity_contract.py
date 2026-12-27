"""Contract tests for the unified entity store backend seam:
- Monotonic `boardSeq` projected across list, lean list, item_get, items_get, changes_since, and live events.
- Live `item.*` event hydration preserves `boardLinks`, `linkedDocs`, `childIds`, and `boardSeq`.
- Batched `board.items_get` (ids + refs) and `board.item_get` (ref) parity with single-item hydration.
- Project-scoped `board.items_links` for phone Mock-ups and Coding without downloading global `boardLinks`.
- Decision live `board.changed` event carries full `decision` + `ref`, and `projects.action_decisions_get` batches ids + refs.
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from lens.domains.board import store as board_store
from lens.domains.board.service import BoardService, _AnyArgs, _clear_lens_board_list_cache
from lens.domains.projects import action_decisions as decisions_mod
from lens.domains.projects.board_lane import hydrated_changes_since
from lens.domains.projects.tests import board_lane_support as lane_support
from lens.schemas import (
    ActionDecisionAnswerArgs,
    ActionDecisionCreateArgs,
    ActionDecisionOptionInput,
)
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db


@pytest.fixture(autouse=True)
def _isolated_board_store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    _clear_lens_board_list_cache()
    lane_support.attach(db_path)
    try:
        yield db_path
    finally:
        lane_support.detach()
        _clear_lens_board_list_cache()


def _seed_project(project_id: str, name: str) -> None:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute(
            """
            INSERT OR REPLACE INTO projects (
                id, name, created_at, updated_at, description, status,
                purpose, instructions, color, icon, trust_policy_json, metadata_json
            ) VALUES (?, ?, 1, 1, '', 'active', '', '', NULL, NULL, '{}', '{}')
            """,
            (project_id, name),
        )
        conn.commit()
    finally:
        conn.close()


def test_board_items_batch_get_board_seq_and_event_links() -> None:
    _seed_project("entityproj00000001", "Entity Project")
    service = BoardService()

    def ask(verb: str, **args):
        return asyncio.run(getattr(service, verb)(_AnyArgs(projection="lens", **args), None))

    first = ask(
        "item_create",
        item={
            "id": "entity-ticket-a",
            "title": "Render sidebar badges from live entity store",
            "description": "Body A",
            "status": "todo",
            "priority": "medium",
            "owner": "human",
            "egregoreProjectId": "entityproj00000001",
            "metadata": {"ticketType": "issue"},
            "createdAt": 1000,
            "updatedAt": 1000,
        },
    )
    second = ask(
        "item_create",
        item={
            "id": "entity-ticket-b",
            "title": "Hydrate coding worktree links without global scan",
            "description": "Body B",
            "status": "in_progress",
            "priority": "high",
            "owner": "human",
            "egregoreProjectId": "entityproj00000001",
            "metadata": {"ticketType": "issue"},
            "createdAt": 1001,
            "updatedAt": 1001,
        },
    )

    # Attach both a mockup link and an implemented_in worktree link to first.
    conn = _connect_ui_cache_db()
    try:
        conn.execute(
            """
            INSERT INTO board_links (id, from_id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at)
            VALUES
                ('lnk-mock-1', ?, 'approved_mockup', 'mockup', 'mockups/home/index.html', 'rev-2', 'active', '{"approved":true}', 10, 10),
                ('lnk-wt-1', ?, 'implemented_in', 'worktree', '/tmp/wt-feature', NULL, 'active', '{}', 11, 11),
                ('lnk-dead-1', ?, 'implemented_in', 'worktree', '/tmp/wt-removed', NULL, 'pruned', '{}', 12, 12)
            """,
            (first["id"], first["id"], first["id"]),
        )
        conn.commit()
    finally:
        conn.close()

    # Single get by ref works and includes boardSeq + boardLinks.
    by_ref = ask("item_get", ref=first["ref"])
    assert by_ref["id"] == first["id"]
    assert isinstance(by_ref.get("boardSeq"), int) and by_ref["boardSeq"] > 0
    assert any(l["id"] == "lnk-mock-1" for l in by_ref.get("boardLinks", []))
    assert any(l["id"] == "lnk-wt-1" for l in by_ref.get("boardLinks", []))

    # Batch get resolves mix of ids and refs in one read, ignoring unknown entries cleanly.
    batch = ask("items_get", ids=[second["id"], "missing-id"], refs=[first["ref"], "T-999999"])
    by_id = {it["id"]: it for it in batch["items"]}
    assert set(by_id.keys()) == {first["id"], second["id"]}
    assert by_id[first["id"]]["description"] == "Body A"
    assert by_id[second["id"]]["description"] == "Body B"
    assert by_id[first["id"]]["boardSeq"] == by_ref["boardSeq"]

    # Lean list preserves boardSeq while leaving out boardLinks/description.
    lean_list = ask("items_list", lean=True)["items"]
    lean_first = next(it for it in lean_list if it["id"] == first["id"])
    assert lean_first["lean"] is True
    assert lean_first["boardSeq"] == by_ref["boardSeq"]
    assert "boardLinks" not in lean_first

    # Updating first advances boardSeq monotonically and event hydration keeps boardLinks.
    before_seq = by_ref["boardSeq"]
    updated = ask("item_update", id=first["id"], patch={"priority": "urgent"})
    assert updated["boardSeq"] > before_seq
    assert any(l["id"] == "lnk-mock-1" for l in updated.get("boardLinks", []))

    conn = _connect_ui_cache_db()
    try:
        pushed = board_store._hydrate_served_item_for_event(conn, first["id"])
    finally:
        conn.close()
    assert pushed is not None
    assert pushed["boardSeq"] == updated["boardSeq"]
    assert any(l["id"] == "lnk-mock-1" for l in pushed.get("boardLinks", []))
    assert any(l["id"] == "lnk-wt-1" for l in pushed.get("boardLinks", []))

    # changes_since returns boardSeq as well.
    delta = hydrated_changes_since(before_seq)
    delta_first = next(it for it in delta["items"] if it["id"] == first["id"])
    assert delta_first["boardSeq"] == updated["boardSeq"]

    # Project-scoped board.items_links returns only requested active kinds for that project.
    coding_links = ask("items_links", projectId="entityproj00000001", kinds=["implemented_in"])
    assert list(coding_links["linksByItemId"].keys()) == [first["id"]]
    assert [l["id"] for l in coding_links["linksByItemId"][first["id"]]] == ["lnk-wt-1"]

    mockup_links = ask(
        "items_links",
        projectId="entityproj00000001",
        kinds=["documented_by", "documents", "mockup", "approved_mockup"],
    )
    assert [l["id"] for l in mockup_links["linksByItemId"][first["id"]]] == ["lnk-mock-1"]


def test_decisions_batch_get_and_live_event_carries_full_decision() -> None:
    _seed_project("entityproj00000002", "Decision Project")
    created = asyncio.run(
        decisions_mod.action_decision_create_impl(
            ActionDecisionCreateArgs(
                project_id="entityproj00000002",
                title="Pick storage layout",
                options=[
                    ActionDecisionOptionInput(label="One store"),
                    ActionDecisionOptionInput(label="Two stores"),
                ],
                recommended_key="a",
            ),
            None,
        )
    )
    answered = asyncio.run(
        decisions_mod.action_decision_answer_impl(
            ActionDecisionAnswerArgs(
                id=created.id,
                via="approve",
                expected_revision=created.revision,
            ),
            None,
        )
    )
    assert answered.status == "ok"
    dec = answered.decision
    assert dec.revision == created.revision + 1

    # Live lane event carries full decision + ref so chips/cards/pages update in 0 RPCs.
    ev = decisions_mod._change_event("answered", dec)
    assert ev["decisionId"] == dec.id
    assert ev["ref"] == dec.ref
    assert ev["revision"] == dec.revision
    assert isinstance(ev.get("decision"), dict)
    assert ev["decision"]["id"] == dec.id
    assert ev["decision"]["state"] == "decided"
    assert ev["decision"]["revision"] == dec.revision

    # Batch get resolves by id and ref in one read.
    from lens.schemas import ActionDecisionsGetArgs

    batch = asyncio.run(
        decisions_mod.action_decisions_get_impl(
            ActionDecisionsGetArgs(
                ids=[created.id, "missing-dec"],
                refs=[created.ref, "D-999999"],
            ),
            None,
        )
    )
    assert len(batch.decisions) == 1
    assert batch.decisions[0].id == dec.id
    assert batch.decisions[0].revision == dec.revision


def test_board_items_batch_get_returns_archived_tickets_with_archived_at() -> None:
    _seed_project("entityproj00000003", "Archive Project")
    service = BoardService()

    def ask(verb: str, **args):
        return asyncio.run(getattr(service, verb)(_AnyArgs(projection="lens", **args), None))

    created = ask(
        "item_create",
        item={
            "id": "entity-archived-ticket",
            "title": "Archived ticket referenced by chip",
            "description": "Archived body",
            "status": "done",
            "priority": "low",
            "owner": "human",
            "egregoreProjectId": "entityproj00000003",
            "metadata": {"ticketType": "issue"},
            "createdAt": 1000,
            "updatedAt": 1000,
        },
    )
    archived_ts = 1_700_000_005_000
    conn = _connect_ui_cache_db()
    try:
        row = conn.execute(
            "SELECT item_json FROM action_items WHERE id = ?",
            (created["id"],),
        ).fetchone()
        import json

        payload = json.loads(row[0])
        payload["archivedAt"] = archived_ts
        conn.execute(
            "UPDATE action_items SET archived_at = ?, item_json = ? WHERE id = ?",
            (archived_ts, json.dumps(payload), created["id"]),
        )
        conn.commit()
    finally:
        conn.close()

    batch = ask("items_get", ids=[], refs=[created["ref"]])
    assert len(batch["items"]) == 1
    assert batch["items"][0]["id"] == created["id"]
    assert batch["items"][0]["archivedAt"] == archived_ts


def test_batch_get_refuses_more_than_200_requests_instead_of_truncating() -> None:
    service = BoardService()

    def ask(verb: str, **args):
        return asyncio.run(getattr(service, verb)(_AnyArgs(projection="lens", **args), None))

    with pytest.raises((ValueError, RuntimeError)):
        ask("items_get", ids=[f"id-{i}" for i in range(201)], refs=[])

    with pytest.raises((ValueError, RuntimeError)):
        ask("items_get", ids=[f"id-{i}" for i in range(150)], refs=[f"T-{i + 1}" for i in range(51)])

    from lens.schemas import ActionDecisionsGetArgs

    with pytest.raises((ValueError, RuntimeError)):
        asyncio.run(
            decisions_mod.action_decisions_get_impl(
                ActionDecisionsGetArgs(
                    ids=[f"dec-{i}" for i in range(150)],
                    refs=[f"D-{i + 1}" for i in range(51)],
                ),
                None,
            )
        )
