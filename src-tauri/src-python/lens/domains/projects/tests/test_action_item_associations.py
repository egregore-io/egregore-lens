"""Ticket associations: linked documents, ticket-to-ticket links, derived blocked,
safe image reads by document_id, and the agent CLI (lens_links.py).
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.tests import board_lane_support as lane_support


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


# Minimal 1x1 PNG bytes
_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
# Minimal 1x1 GIF89a bytes
_TINY_GIF = base64.b64decode(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
)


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
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *a, **k: None)
    recorded: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        "lens.domains.projects.action_items.emit_change",
        lambda _handle, name, payload: recorded.append((name, payload)),
        raising=False,  # action_items no longer imports emit_change (T-1170 audit D9)
    )
    monkeypatch.setattr(
        "lens.domains.projects.action_item_associations.emit_change",
        lambda _handle, name, payload: recorded.append((name, payload)),
        raising=False,
    )
    return {"home": tmp_path, "db": db_path, "events": recorded}


def _project(name: str) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _create(title: str = "Task", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    item = ActionItem(id="", title=title, createdAt=now, updatedAt=now, **fields)
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def _update(item_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), _FakeHandle()))


def _delete(item_id: str) -> bool:
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    return _run(action_item_delete_impl(ActionItemDeleteArgs(id=item_id), _FakeHandle()))


def _list_items() -> list[Any]:
    from lens.domains.projects.action_items import action_items_list_impl

    return _run(action_items_list_impl(_FakeHandle())).items


# ---------------------------------------------------------------------------
# Documents
# ---------------------------------------------------------------------------


def test_document_add_list_remove_and_validation(env: dict[str, Any], tmp_path: Path) -> None:
    from lens.domains.projects.action_item_associations import (
        action_item_associations_list_impl,
        action_item_document_add_impl,
        action_item_document_remove_impl,
    )
    from lens.schemas import (
        ActionItemAssociationsListArgs,
        ActionItemDocumentAddArgs,
        ActionItemDocumentRemoveArgs,
    )

    p1 = _project("Alpha")
    t1 = _create("Ticket 1", egregoreProjectId=p1)

    docs_dir = tmp_path / "specs" / "sub"
    docs_dir.mkdir(parents=True)
    md_file = docs_dir / "design.md"
    md_file.write_text("# Design\n")
    img_file = docs_dir / "shot.png"
    img_file.write_bytes(_TINY_PNG)
    missing_file = docs_dir / "gone.md"

    d_md = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(md_file), label="Spec"),
            _FakeHandle(),
        )
    )
    assert d_md.kind == "file"
    assert d_md.target == str(md_file)
    assert d_md.label == "Spec"
    assert d_md.exists is True
    assert d_md.is_image is False
    assert d_md.file_name == "design.md"
    assert "specs/sub" in d_md.location

    d_img = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(img_file)),
            _FakeHandle(),
        )
    )
    assert d_img.is_image is True
    assert d_img.exists is True

    d_gone = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(missing_file)),
            _FakeHandle(),
        )
    )
    assert d_gone.exists is False
    assert d_gone.is_image is False

    d_url = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="url", target="https://example.com/docs/v1"),
            _FakeHandle(),
        )
    )
    assert d_url.kind == "url"
    assert d_url.exists is True
    assert d_url.is_image is False
    assert d_url.file_name == "example.com/docs/v1"
    assert d_url.location == "web"

    # Duplicate target on same item refused
    with pytest.raises(RuntimeError, match="already linked"):
        _run(
            action_item_document_add_impl(
                ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(md_file)),
                _FakeHandle(),
            )
        )

    # Relative path refused
    with pytest.raises(RuntimeError, match="absolute"):
        _run(
            action_item_document_add_impl(
                ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target="relative/path.md"),
                _FakeHandle(),
            )
        )

    # Disallowed URL schemes refused
    for bad_url in ("javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "ftp://example.com/a"):
        with pytest.raises(RuntimeError, match="http"):
            _run(
                action_item_document_add_impl(
                    ActionItemDocumentAddArgs(item_id=t1.id, kind="url", target=bad_url),
                    _FakeHandle(),
                )
            )

    # Unknown item refused
    with pytest.raises(RuntimeError, match="not found"):
        _run(
            action_item_document_add_impl(
                ActionItemDocumentAddArgs(item_id="missing-id", kind="url", target="https://example.com"),
                _FakeHandle(),
            )
        )

    listed = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t1.id), _FakeHandle()))
    assert len(listed.documents) == 4

    # Remove one document
    assert _run(action_item_document_remove_impl(ActionItemDocumentRemoveArgs(id=d_gone.id), _FakeHandle())) is True
    listed_after = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t1.id), _FakeHandle()))
    assert len(listed_after.documents) == 3

    # Compact documentCount on action_items_list
    items = {i.id: i for i in _list_items()}
    assert items[t1.id].documentCount == 3


# ---------------------------------------------------------------------------
# Ticket-to-ticket links & inverse projection
# ---------------------------------------------------------------------------


def test_links_single_row_inverse_projection_update_and_validation(env: dict[str, Any]) -> None:
    from lens.domains.projects.action_item_associations import (
        action_item_associations_list_impl,
        action_item_link_add_impl,
        action_item_link_remove_impl,
        action_item_link_update_impl,
    )
    from lens.schemas import (
        ActionItemAssociationsListArgs,
        ActionItemLinkAddArgs,
        ActionItemLinkRemoveArgs,
        ActionItemLinkUpdateArgs,
    )

    p1 = _project("Alpha")
    t1 = _create("Blocker", egregoreProjectId=p1, assignee={"type": "user", "id": "nimbus"})
    t2 = _create("Blocked task", egregoreProjectId=p1, assignee={"type": "user", "id": "prism"})
    t3 = _create("Duplicate task", egregoreProjectId=p1)
    t4 = _create("Related task", egregoreProjectId=p1)

    # Self-link refused
    with pytest.raises(RuntimeError, match="itself"):
        _run(
            action_item_link_add_impl(
                ActionItemLinkAddArgs(source_item_id=t1.id, target_item_id=t1.id, kind="relates_to"),
                _FakeHandle(),
            )
        )

    # Add using inverse wording: t2 blocked_by t1 -> stored ONCE as (t1, t2, 'blocks')
    link_block = _run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(source_item_id=t2.id, target_item_id=t1.id, kind="blocked_by"),
            _FakeHandle(),
        )
    )
    assert link_block.kind == "blocked_by"
    assert link_block.target_item_id == t1.id
    assert link_block.target_ref == t1.ref
    assert link_block.target_title == "Blocker"
    assert link_block.target_assignee.id == "nimbus"

    # Stored once in DB as source=t1, target=t2, kind='blocks'
    conn = sqlite3.connect(env["db"])
    try:
        rows = conn.execute("SELECT source_item_id, target_item_id, kind FROM action_item_links").fetchall()
    finally:
        conn.close()
    assert rows == [(t1.id, t2.id, "blocks")]

    # Duplicate in either direction refused
    with pytest.raises(RuntimeError, match="already linked"):
        _run(
            action_item_link_add_impl(
                ActionItemLinkAddArgs(source_item_id=t1.id, target_item_id=t2.id, kind="relates_to"),
                _FakeHandle(),
            )
        )
    with pytest.raises(RuntimeError, match="already linked"):
        _run(
            action_item_link_add_impl(
                ActionItemLinkAddArgs(source_item_id=t2.id, target_item_id=t1.id, kind="causes"),
                _FakeHandle(),
            )
        )

    # Query from t1's perspective -> 'blocks' t2
    a1 = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t1.id), _FakeHandle()))
    assert len(a1.links) == 1
    assert a1.links[0].kind == "blocks"
    assert a1.links[0].target_item_id == t2.id
    assert a1.blocked is False

    # Query from t2's perspective -> 'blocked_by' t1
    a2 = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t2.id), _FakeHandle()))
    assert len(a2.links) == 1
    assert a2.links[0].kind == "blocked_by"
    assert a2.links[0].target_item_id == t1.id
    assert a2.blocked is True
    assert a2.blocked_by_refs == [t1.ref]

    # Symmetric relates_to canonicalizes pair and rejects reverse duplicate
    _run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(source_item_id=t4.id, target_item_id=t1.id, kind="relates_to"),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="already linked"):
        _run(
            action_item_link_add_impl(
                ActionItemLinkAddArgs(source_item_id=t1.id, target_item_id=t4.id, kind="relates_to"),
                _FakeHandle(),
            )
        )

    # Update link kind from t1's perspective: flip blocks -> blocked_by
    updated = _run(
        action_item_link_update_impl(
            ActionItemLinkUpdateArgs(id=link_block.id, item_id=t1.id, kind="blocked_by"),
            _FakeHandle(),
        )
    )
    assert updated.kind == "blocked_by"
    assert updated.target_item_id == t2.id

    # Now t1 is blocked by t2, and t2 blocks t1!
    a1_after = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t1.id), _FakeHandle()))
    a2_after = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t2.id), _FakeHandle()))
    assert a1_after.blocked is True
    assert a2_after.blocked is False

    # duplicates / duplicated_by & causes / caused_by
    l_dup = _run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(source_item_id=t3.id, target_item_id=t1.id, kind="duplicates"),
            _FakeHandle(),
        )
    )
    assert l_dup.kind == "duplicates"
    a1_dup = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t1.id), _FakeHandle()))
    assert any(l.target_item_id == t3.id and l.kind == "duplicated_by" for l in a1_dup.links)

    # Remove link
    assert _run(action_item_link_remove_impl(ActionItemLinkRemoveArgs(id=link_block.id), _FakeHandle())) is True
    a1_final = _run(action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=t1.id), _FakeHandle()))
    assert a1_final.blocked is False


# ---------------------------------------------------------------------------
# Derived blocked clears when blocker finishes or is cancelled
# ---------------------------------------------------------------------------


def test_derived_blocked_clears_when_blocker_finishes(env: dict[str, Any]) -> None:
    from lens.domains.projects.action_item_associations import action_item_link_add_impl
    from lens.schemas import ActionItemLinkAddArgs

    p1 = _project("Alpha")
    blocker = _create("Blocker", egregoreProjectId=p1, status="in_progress")
    blocked = _create("Blocked", egregoreProjectId=p1, status="todo")

    _run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(source_item_id=blocker.id, target_item_id=blocked.id, kind="blocks"),
            _FakeHandle(),
        )
    )

    items = {i.id: i for i in _list_items()}
    assert items[blocked.id].blocked is True
    assert items[blocked.id].blockedByCount == 1
    assert items[blocked.id].blockedByRefs == [blocker.ref]
    assert items[blocked.id].linkCount == 1
    assert items[blocker.id].blocked is False
    assert items[blocker.id].linkCount == 1

    # Completing blocker clears derived blocked automatically
    _update(blocker.id, {"status": "done"})
    items_done = {i.id: i for i in _list_items()}
    assert items_done[blocked.id].blocked is False
    assert items_done[blocked.id].blockedByCount == 0
    assert items_done[blocked.id].blockedByRefs == []
    assert items_done[blocked.id].linkCount == 1

    # Reopening blocker makes it blocked again
    _update(blocker.id, {"status": "in_progress"})
    assert {i.id: i for i in _list_items()}[blocked.id].blocked is True

    # Cancelling (dropped kind) also clears derived blocked
    _update(blocker.id, {"status": "cancelled"})
    assert {i.id: i for i in _list_items()}[blocked.id].blocked is False

    # Deleting blocker removes the link and counts cleanly
    _delete(blocker.id)
    items_after_del = {i.id: i for i in _list_items()}
    assert items_after_del[blocked.id].linkCount == 0
    assert items_after_del[blocked.id].blocked is False


# ---------------------------------------------------------------------------
# Safe document_id image read
# ---------------------------------------------------------------------------


def _link_folder(project_id: str, folder: Path) -> None:
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas import LinkProjectFolderArgs

    _run(link_project_folder_impl(LinkProjectFolderArgs(project_id=project_id, path=str(folder)), _FakeHandle()))


def test_safe_read_document_image_by_id(env: dict[str, Any], tmp_path: Path) -> None:
    from lens.domains.projects.action_item_associations import (
        action_item_document_add_impl,
        action_item_document_read_image_impl,
    )
    from lens.schemas import ActionItemDocumentAddArgs, ActionItemDocumentReadImageArgs

    p1 = _project("Alpha")
    t1 = _create("Ticket", egregoreProjectId=p1)

    ws = tmp_path / "workspace"
    ws.mkdir()
    _link_folder(p1, ws)

    img = ws / "preview.png"
    img.write_bytes(_TINY_PNG)
    doc_img = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(img)),
            _FakeHandle(),
        )
    )

    res = _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_img.id), _FakeHandle()))
    assert res.document_id == doc_img.id
    assert res.mime_type == "image/png"
    assert res.byte_length == len(_TINY_PNG)
    assert res.data_url.startswith("data:image/png;base64,")
    assert base64.b64decode(res.data_url.split(",", 1)[1]) == _TINY_PNG

    # Valid GIF inside linked workspace succeeds and sniffs image/gif
    gif = ws / "anim.gif"
    gif.write_bytes(_TINY_GIF)
    doc_gif = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(gif)),
            _FakeHandle(),
        )
    )
    res_gif = _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_gif.id), _FakeHandle()))
    assert res_gif.mime_type == "image/gif"
    assert res_gif.data_url.startswith("data:image/gif;base64,")

    # Valid PNG inside project document home (<LENS_DATA_HOME>/projects/<id>/docs/) succeeds
    proj_docs = env["home"] / "projects" / p1 / "docs"
    proj_docs.mkdir(parents=True, exist_ok=True)
    proj_img = proj_docs / "diagram.png"
    proj_img.write_bytes(_TINY_PNG)
    doc_proj_img = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(proj_img)),
            _FakeHandle(),
        )
    )
    res_proj = _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_proj_img.id), _FakeHandle()))
    assert res_proj.mime_type == "image/png"
    assert res_proj.data_url.startswith("data:image/png;base64,")

    # Refuses unknown document_id
    with pytest.raises(RuntimeError, match="not found"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id="no-such-doc"), _FakeHandle()))

    # Refuses non-image file
    md = ws / "notes.md"
    md.write_text("hello")
    doc_md = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(md)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="not a valid image|not an image"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_md.id), _FakeHandle()))

    # Refuses dotfile image inside allowed root
    dot_img = ws / ".secret.png"
    dot_img.write_bytes(_TINY_PNG)
    doc_dot = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(dot_img)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="dotfile|hidden"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_dot.id), _FakeHandle()))

    # Refuses image inside a dot-directory (.git/shot.png)
    dot_dir = ws / ".git"
    dot_dir.mkdir()
    dotdir_img = dot_dir / "shot.png"
    dotdir_img.write_bytes(_TINY_PNG)
    doc_dotdir = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(dotdir_img)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="dotfile|hidden"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_dotdir.id), _FakeHandle()))

    # Refuses .png file containing plain text (magic-byte mismatch)
    fake_png = ws / "spoofed.png"
    fake_png.write_text("not actually a png, just plain text\n")
    doc_fake = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(fake_png)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="valid image|not an image"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_fake.id), _FakeHandle()))

    # Refuses SVG containing <script>
    bad_svg = ws / "xss.svg"
    bad_svg.write_text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    doc_svg = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(bad_svg)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="valid image|script|not an image"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_svg.id), _FakeHandle()))

    # Refuses .png symlink pointing to ~/.bashrc
    bashrc = Path.home() / ".bashrc"
    if not bashrc.exists():
        bashrc = tmp_path / ".bashrc"
        bashrc.write_text("# bashrc\n")
    sym_bashrc = ws / "evil-bashrc.png"
    sym_bashrc.symlink_to(bashrc)
    doc_sym_bashrc = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(sym_bashrc)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="linked project|outside|symlink|dotfile|hidden"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_sym_bashrc.id), _FakeHandle()))

    # Refuses .png symlink pointing to a real PNG outside allowed project roots
    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    outside_png = outside_dir / "secret.png"
    outside_png.write_bytes(_TINY_PNG)
    sym_outside = ws / "escape.png"
    sym_outside.symlink_to(outside_png)
    doc_sym_outside = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(sym_outside)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="linked project|outside|symlink"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_sym_outside.id), _FakeHandle()))

    # Refuses unlinked file outside allowed project roots
    doc_outside = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(outside_png)),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="linked project|outside"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_outside.id), _FakeHandle()))

    # Refuses URL document
    doc_url = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="url", target="https://example.com/a.png"),
            _FakeHandle(),
        )
    )
    with pytest.raises(RuntimeError, match="local file"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_url.id), _FakeHandle()))

    # Refuses missing image file
    img.unlink()
    with pytest.raises(RuntimeError, match="missing"):
        _run(action_item_document_read_image_impl(ActionItemDocumentReadImageArgs(document_id=doc_img.id), _FakeHandle()))


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="os.mkfifo unavailable")
def test_safe_read_document_image_refuses_fifo_without_blocking(env: dict[str, Any], tmp_path: Path) -> None:
    from lens.domains.projects.action_item_associations import (
        action_item_document_add_impl,
        action_item_document_read_image_impl,
    )
    from lens.schemas import ActionItemDocumentAddArgs, ActionItemDocumentReadImageArgs

    p1 = _project("Alpha")
    t1 = _create("Ticket", egregoreProjectId=p1)

    ws = tmp_path / "workspace"
    ws.mkdir()
    _link_folder(p1, ws)

    fifo_path = ws / "pipe.png"
    os.mkfifo(fifo_path)
    doc_fifo = _run(
        action_item_document_add_impl(
            ActionItemDocumentAddArgs(item_id=t1.id, kind="file", target=str(fifo_path)),
            _FakeHandle(),
        )
    )

    outcome: list[BaseException | None] = []

    def _call() -> None:
        try:
            _run(
                action_item_document_read_image_impl(
                    ActionItemDocumentReadImageArgs(document_id=doc_fifo.id),
                    _FakeHandle(),
                )
            )
            outcome.append(None)
        except BaseException as exc:  # noqa: BLE001
            outcome.append(exc)

    worker = threading.Thread(target=_call, daemon=True)
    worker.start()
    worker.join(timeout=1.5)
    assert not worker.is_alive(), "action_item_document_read_image_impl blocked on FIFO"
    assert len(outcome) == 1
    assert isinstance(outcome[0], RuntimeError)
    assert "not a regular file" in str(outcome[0])


# ---------------------------------------------------------------------------
# Agent CLI: lens_links.py
# ---------------------------------------------------------------------------


def test_lens_links_cli_verbs(env: dict[str, Any], tmp_path: Path) -> None:
    p1 = _project("Alpha")
    t1 = _create("First", egregoreProjectId=p1)
    t2 = _create("Second", egregoreProjectId=p1)
    doc_file = tmp_path / "plan.md"
    doc_file.write_text("# Plan\n")

    script = Path(__file__).resolve().parents[1] / "lens_links.py"

    def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-I", str(script), "--home", str(env["home"]), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    # add-doc
    r = run_cli("--who", "quartz", "add-doc", t1.ref, str(doc_file), "--label", "Plan")
    assert r.returncode == 0, r.stderr
    doc_id = r.stdout.strip().split("\t")[0]
    assert doc_id

    # add-link using inverse wording
    r = run_cli("--who", "quartz", "add-link", t1.ref, "blocked_by", t2.ref)
    assert r.returncode == 0, r.stderr
    link_id = r.stdout.strip().split("\t")[0]
    assert link_id

    # list
    r = run_cli("list", t1.ref)
    assert r.returncode == 0, r.stderr
    assert "plan.md" in r.stdout
    assert "blocked_by" in r.stdout
    assert t2.ref in r.stdout

    # update-link
    r = run_cli("update-link", link_id, "relates_to", "--from", t1.ref)
    assert r.returncode == 0, r.stderr
    r_list2 = run_cli("list", t1.ref)
    assert "relates_to" in r_list2.stdout

    # remove-link & remove-doc
    assert run_cli("remove-link", link_id).returncode == 0
    assert run_cli("remove-doc", doc_id).returncode == 0

    r_empty = run_cli("list", t1.ref)
    assert r_empty.returncode == 0
    assert "No associations" in r_empty.stdout


# ---------------------------------------------------------------------------
# T-1170 B3: lens.action-board/items
# ---------------------------------------------------------------------------

@pytest.fixture
def lane(env: dict[str, Any]) -> Any:
    _bus, raw = lane_support.attach(env["db"])
    yield {"events": raw, "db": env["db"]}
    lane_support.detach()


def _doc_add(item_id: str, target: str) -> Any:
    from lens.domains.projects.action_item_associations import action_item_document_add_impl
    from lens.schemas import ActionItemDocumentAddArgs

    return _run(action_item_document_add_impl(ActionItemDocumentAddArgs(item_id=item_id, kind="url", target=target),
                                              _FakeHandle()))


def _doc_remove(doc_id: str) -> Any:
    from lens.domains.projects.action_item_associations import action_item_document_remove_impl
    from lens.schemas import ActionItemDocumentRemoveArgs

    return _run(action_item_document_remove_impl(ActionItemDocumentRemoveArgs(id=doc_id), _FakeHandle()))


def _link_add(source: str, target: str, kind: str = "relates_to") -> Any:
    from lens.domains.projects.action_item_associations import action_item_link_add_impl
    from lens.schemas import ActionItemLinkAddArgs

    return _run(action_item_link_add_impl(ActionItemLinkAddArgs(source_item_id=source, target_item_id=target, kind=kind),
                                          _FakeHandle()))


def _link_update(link_id: str, kind: str, item_id: str) -> Any:
    from lens.domains.projects.action_item_associations import action_item_link_update_impl
    from lens.schemas import ActionItemLinkUpdateArgs

    return _run(action_item_link_update_impl(ActionItemLinkUpdateArgs(id=link_id, kind=kind, item_id=item_id),
                                             _FakeHandle()))


def _link_remove(link_id: str) -> Any:
    from lens.domains.projects.action_item_associations import action_item_link_remove_impl
    from lens.schemas import ActionItemLinkRemoveArgs

    return _run(action_item_link_remove_impl(ActionItemLinkRemoveArgs(id=link_id), _FakeHandle()))


def test_the_old_association_notice_is_gone() -> None:
    import lens.domains.projects.action_item_associations as associations_mod

    assert "emit_change" not in vars(associations_mod)


def test_document_add_and_remove_queue_one_event_each_last_seq_and_tombstone(lane: dict[str, Any]) -> None:
    from lens.bus import default_bus

    ticket = _create("Docs")
    before = len(lane["events"])
    doc = _doc_add(ticket.id, "https://example.com/spec")
    assert lane_support.board_events(lane["events"][before:]) == [
        ("board.changed", f"document:{doc.id}",
         {"kind": "association", "change": "document_added", "itemId": ticket.id, "documentId": doc.id}),
    ]
    added = lane["events"][-1]
    assert lane_support.last_seq(lane["db"], "action_item_documents", doc.id) == added.seq

    assert _doc_remove(doc.id) is True
    assert lane_support.board_events(lane["events"][before + 1:]) == [
        ("board.changed", f"document:{doc.id}",
         {"kind": "association", "change": "document_removed", "itemId": ticket.id, "documentId": doc.id}),
    ]
    assert lane_support.tombstone_keys(default_bus(), added.seq) == [f"document:{doc.id}"]


def test_link_add_update_and_remove_queue_one_event_each_last_seq_and_tombstone(lane: dict[str, Any]) -> None:
    from lens.bus import default_bus

    a, b = _create("A"), _create("B")
    before = len(lane["events"])
    link = _link_add(a.id, b.id, "relates_to")
    assert lane_support.board_events(lane["events"][before:]) == [
        ("board.changed", f"link:{link.id}",
         {"kind": "association", "change": "link_added", "itemId": a.id, "targetItemId": b.id, "linkId": link.id}),
    ]
    assert lane_support.last_seq(lane["db"], "action_item_links", link.id) == lane["events"][-1].seq

    _link_update(link.id, "blocks", a.id)
    assert len(lane["events"]) == before + 2
    updated = lane["events"][-1]
    assert (updated.key, updated.payload) == (f"link:{link.id}", {
        "kind": "association", "change": "link_updated", "itemId": a.id, "targetItemId": b.id, "linkId": link.id})
    assert lane_support.last_seq(lane["db"], "action_item_links", link.id) == updated.seq

    assert _link_remove(link.id) is True
    assert len(lane["events"]) == before + 3
    removed = lane["events"][-1]
    assert removed.key == f"link:{link.id}" and removed.payload["change"] == "link_removed"
    assert lane_support.tombstone_keys(default_bus(), updated.seq) == [f"link:{link.id}"]


def test_a_rolled_back_association_write_queues_nothing(lane: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    a, b, c = _create("A"), _create("B"), _create("C")
    doc = _doc_add(a.id, "https://example.com/kept")
    link = _link_add(a.id, b.id)
    doc_seq = lane_support.last_seq(lane["db"], "action_item_documents", doc.id)
    link_seq = lane_support.last_seq(lane["db"], "action_item_links", link.id)
    head, before = lane_support.head_seq(lane["db"]), len(lane["events"])
    staged = lane_support.fail_after_stage(monkeypatch)
    for write in (
        lambda: _doc_add(a.id, "https://example.com/never"),
        lambda: _doc_remove(doc.id),
        lambda: _link_add(b.id, c.id),
        lambda: _link_update(link.id, "blocks", a.id),
        lambda: _link_remove(link.id),
    ):
        with pytest.raises(lane_support.StagedThenFailed):
            write()
    assert len(staged) == 5 and all(isinstance(s, int) for s in staged)
    assert len(lane["events"]) == before
    assert lane_support.head_seq(lane["db"]) == head
    assert lane_support.last_seq(lane["db"], "action_item_documents", doc.id) == doc_seq
    assert lane_support.last_seq(lane["db"], "action_item_links", link.id) == link_seq
    conn = sqlite3.connect(lane["db"])
    try:
        assert conn.execute("SELECT COUNT(*) FROM action_item_documents").fetchone() == (1,)
        assert conn.execute("SELECT id, kind FROM action_item_links").fetchall() == [(link.id, "relates_to")]
    finally:
        conn.close()

