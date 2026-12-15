"""T-1454 regression tests: sync action_item_document_add/remove to board_links documented_by."""
from __future__ import annotations

import asyncio
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.board import service as board_service_mod
from lens.domains.board import store as board_store
from lens.domains.projects.action_item_associations import (
    action_item_associations_list_impl,
    action_item_document_add_impl,
    action_item_document_remove_impl,
)
from lens.domains.projects.action_items import action_item_create_impl, action_item_delete_impl
from lens.schemas import (
    ActionItem,
    ActionItemAssociationsListArgs,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemDocumentAddArgs,
    ActionItemDocumentRemoveArgs,
)
from lens.stores.board_schema import ensure_board_v2_schema


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    db_path = cache_dir / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", cache_dir)
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    return {"home": tmp_path, "db": db_path}


def _get_item_lens(item_id: str) -> dict[str, Any]:
    svc = board_service_mod.BoardService()
    return _run(svc.item_get(board_service_mod._AnyArgs(id=item_id, projection="lens"), _FakeHandle()))


def _create_ticket(title: str = "T-1454 test ticket") -> Any:
    now = int(time.time() * 1000)
    item = ActionItem(id="", title=title, createdAt=now, updatedAt=now)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def test_action_item_document_add_and_remove_sync_to_board_links_and_item_get(env: dict[str, Any]) -> None:
    ticket = _create_ticket("Sync doc links")
    plan_file = env["home"] / "plan.md"
    plan_file.write_text("# Plan\n", encoding="utf-8")

    # Add both a file document and a URL document via projects.action_item_document_add.
    file_doc = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(
                item_id=ticket.id,
                kind="file",
                target=str(plan_file),
                label="Implementation plan",
                created_by="kernel",
            ),
            _FakeHandle(),
        )
    )
    url_doc = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(
                item_id=ticket.id,
                kind="url",
                target="https://example.com/rca",
                label="RCA link",
                created_by="kernel",
            ),
            _FakeHandle(),
        )
    )

    # Both appear in board.item_get(projection="lens") AND board_store.get_item immediately.
    fetched = _get_item_lens(ticket.id)
    assert fetched is not None
    raw_fetched = board_store.get_item(ticket.id)
    assert raw_fetched is not None
    assert {e["linkId"] for e in raw_fetched["linkedDocs"]} == {file_doc.id, url_doc.id}
    by_link_id = {entry["linkId"]: entry for entry in fetched["linkedDocs"]}
    assert file_doc.id in by_link_id
    assert by_link_id[file_doc.id]["kind"] == "documented_by"
    assert by_link_id[file_doc.id]["path"] == str(plan_file)
    assert by_link_id[file_doc.id]["docKind"] == "file"

    assert url_doc.id in by_link_id
    assert by_link_id[url_doc.id]["kind"] == "documented_by"
    assert by_link_id[url_doc.id]["path"] == "https://example.com/rca"
    assert by_link_id[url_doc.id]["docKind"] == "url"

    board_link_ids = {entry["id"] for entry in fetched["boardLinks"] if entry["kind"] == "documented_by"}
    assert {file_doc.id, url_doc.id} <= board_link_ids

    assoc = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=ticket.id), _FakeHandle()))
    assert {d.id for d in assoc.documents} == {file_doc.id, url_doc.id}

    # Removing file_doc prunes its mirrored board_links row so item_get no longer returns it.
    assert _run(action_item_document_remove_impl(ActionItemDocumentRemoveArgs(id=file_doc.id), _FakeHandle())) is True
    after_remove = _get_item_lens(ticket.id)
    assert after_remove is not None
    remaining_ids = {entry["linkId"] for entry in after_remove["linkedDocs"]}
    assert file_doc.id not in remaining_ids
    assert url_doc.id in remaining_ids

    # Re-adding the same file target succeeds and re-creates an active board_links row.
    file_doc_2 = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(
                item_id=ticket.id,
                kind="file",
                target=str(plan_file),
                label="Implementation plan v2",
                created_by="kernel",
            ),
            _FakeHandle(),
        )
    )
    after_readd = _get_item_lens(ticket.id)
    assert after_readd is not None
    assert file_doc_2.id in {entry["linkId"] for entry in after_readd["linkedDocs"]}


def test_preexisting_board_link_does_not_conflict_with_document_add_or_remove(env: dict[str, Any]) -> None:
    ticket = _create_ticket("Preexisting manual board link")
    doc_path = env["home"] / "spec.md"
    doc_path.write_text("# Spec\n", encoding="utf-8")

    # Add documented_by directly via board.link_add first.
    manual = board_store.add_link(
        from_id=ticket.id,
        kind="documented_by",
        to_type="document",
        to_ref=str(doc_path),
        metadata={"label": "Spec"},
    )
    manual_id = manual["id"]

    # Calling action_item_document_add for the same path succeeds without unique-index IntegrityError.
    doc = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=ticket.id, kind="file", target=str(doc_path), label="Spec"),
            _FakeHandle(),
        )
    )
    # Removing the action_item_documents row does not clobber the pre-existing independent manual link.
    assert _run(action_item_document_remove_impl(ActionItemDocumentRemoveArgs(id=doc.id), _FakeHandle())) is True
    fetched = _get_item_lens(ticket.id)
    assert fetched is not None
    assert manual_id in {entry["linkId"] for entry in fetched["linkedDocs"]}


def test_deleting_ticket_prunes_mirrored_document_links_and_startup_backfills_legacy_rows(env: dict[str, Any]) -> None:
    ticket = _create_ticket("Delete and backfill")
    doc_path = env["home"] / "notes.md"
    doc_path.write_text("# Notes\n", encoding="utf-8")

    doc = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=ticket.id, kind="file", target=str(doc_path), label="Notes"),
            _FakeHandle(),
        )
    )
    _run(action_item_delete_impl(ActionItemDeleteArgs(id=ticket.id), _FakeHandle()))
    with sqlite3.connect(env["db"]) as conn:
        row = conn.execute("SELECT state FROM board_links WHERE id = ?", (doc.id,)).fetchone()
        assert row is not None and row[0] == "pruned"

    # Simulate an already-v2 DB containing an unmirrored action_item_documents row before T-1454.
    ticket2 = _create_ticket("Legacy unmirrored doc")
    legacy_path = env["home"] / "legacy.md"
    legacy_path.write_text("# Legacy\n", encoding="utf-8")
    now = time.time()
    with sqlite3.connect(env["db"]) as conn:
        conn.execute(
            """
            INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at, created_by)
            VALUES ('doc_legacy123456', ?, 'file', ?, 'Legacy doc', ?, 'kernel')
            """,
            (ticket2.id, str(legacy_path), now),
        )
        conn.execute("DELETE FROM board_meta WHERE key = 'board_v2_doc_links_synced'")
        conn.commit()
        ensure_board_v2_schema(conn)

    fetched2 = _get_item_lens(ticket2.id)
    assert fetched2 is not None
    assert "doc_legacy123456" in {entry["linkId"] for entry in fetched2["linkedDocs"]}
