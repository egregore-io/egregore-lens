"""Project-document admission: a project's own pages in the home Lens created for it.

Separate from C44 workspace links (which exclude the internal home). Admits an
existing user-authored Markdown page under plans/, docs/ or reports/ of an
existing, not retired project, whose verified home matches the project's trusted
internal folder record, by the page owner's own eligibility rules. Everything
here uses a synthetic project in a private data home; nothing of Operator's.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

import pytest

from lens.domains.workspace import file_edit
from lens.domains.workspace.service import WorkspaceService
from lens.runtime.command import dispatch


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture(autouse=True)
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A private data home and UI-cache DB; any native session or agent use fails the test."""
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    data = tmp_path / "data"
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", data)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", data / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", data)
    for module in ("crud", "folders", "docs"):
        monkeypatch.setattr(f"lens.domains.projects.{module}.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.docs._emit_project_doc_bus_fact", lambda **_k: None)

    from lens.domains.sessions import agent_boot
    from lens.runtime.egregore_adapter import runtime_registry

    def no_native_session(*_args, **_kwargs):
        raise AssertionError("a project document save touched a native session")

    monkeypatch.setattr(runtime_registry, "agent_for", no_native_session)
    monkeypatch.setattr(agent_boot, "ensure_session_agent", no_native_session)
    WorkspaceService()
    file_edit.reset_for_tests()
    yield data
    file_edit.reset_for_tests()


def _project(name: str) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _page(project_id: str, kind: str, slug: str, content: str) -> Path:
    """A page in the project's own home. Plans go through the project document verb
    itself (as an agent or the project page would); that verb currently fails for
    docs/ and reports/ in plan_comments, so those pages are written as the ordinary
    Markdown files the document view lists."""
    if kind != "plans":
        import lens.domains.projects._helpers as helpers_mod

        page = Path(helpers_mod._project_internal_workspace_dir(project_id)) / kind / f"{slug}.md"
        page.write_text(content, encoding="utf-8")
        return page.resolve()
    from lens.domains.projects.docs import project_doc_write_impl
    from lens.schemas import ProjectDocWriteArgs

    doc = _run(
        project_doc_write_impl(
            ProjectDocWriteArgs(project_id=project_id, kind=kind, slug=slug, content=content),
            _FakeHandle(),
        )
    )
    return Path(doc.path)


def _sql(statement: str, *args: Any) -> None:
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    with _connect_ui_cache_db() as conn:
        conn.execute(statement, args)


def _read(path: Path, visit: str = "visit") -> None:
    _run(dispatch("workspace.read_workspace_file", {"path": str(path), "visit_id": visit}, object()))


def _begin(path: Path, visit: str = "visit") -> dict:
    _read(path, visit)
    return _run(dispatch("workspace.begin_file_edit", {"path": str(path), "visit_id": visit}, object())).model_dump()


def _save(grant_id: str, path: Path, content: str, action: str = "save", visit: str = "visit"):
    return _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": grant_id,
                "path": str(path),
                "content": content,
                "action_id": action,
                "confirmed": True,
                "visit_id": visit,
            },
            object(),
        )
    )


def test_a_project_created_page_saves_end_to_end_with_no_active_project_and_no_session(home):
    project_id = _project("Synthetic")
    page = _page(project_id, "plans", "agent-memory", "# Agent memory\n\nFirst draft.\n")
    assert page.parent.parent == (home / "projects" / project_id).resolve()
    sessions = home / "sessions"
    assert not sessions.exists() or not any(sessions.iterdir())

    opened = _begin(page)
    assert opened["editable"] is True, opened["reason"]
    assert opened["text"] == "# Agent memory\n\nFirst draft.\n"
    receipt = _save(opened["grant_id"], page, "# Agent memory\n\nSecond draft.\n")
    assert (receipt.status, receipt.written) == ("saved", True)
    assert page.read_text() == "# Agent memory\n\nSecond draft.\n"
    assert not sessions.exists() or not any(sessions.iterdir())


def test_generated_pages_dotfiles_and_other_internal_files_are_refused(home):
    project_id = _project("Synthetic")
    _page(project_id, "plans", "real-plan", "# Real plan\n")
    project_home = (home / "projects" / project_id).resolve()
    index = project_home / "plans" / "index.md"  # written by the document verb itself
    assert index.exists()
    script = project_home / "scripts" / "notes.md"
    script.write_text("# not a page\n")
    hidden = project_home / "plans" / ".draft.md"
    hidden.write_text("# hidden\n")
    nested = project_home / "plans" / "sub"
    nested.mkdir()
    (nested / "deep.md").write_text("# nested\n")
    for refused in (index, script, hidden, nested / "deep.md", project_home / "plans" / ".index.json"):
        before = refused.read_bytes()
        opened = _begin(refused)
        assert opened["editable"] is False, refused
        assert opened["grant_id"] is None
        assert refused.read_bytes() == before


def test_a_mismatched_internal_record_refuses_at_begin_and_at_publication(home):
    project_id = _project("Synthetic")
    page = _page(project_id, "docs", "guide", "# Guide\n")
    opened = _begin(page)
    assert opened["editable"] is True
    _sql(
        "UPDATE project_resources SET path = ? WHERE project_id = ? AND role = 'internal'",
        str(home / "elsewhere"),
        project_id,
    )
    receipt = _save(opened["grant_id"], page, "# Guide edited\n")
    assert receipt.status == "refused"
    assert page.read_text() == "# Guide\n"
    assert _begin(page, "visit-2")["editable"] is False


def test_an_untrusted_internal_record_is_refused(home):
    project_id = _project("Synthetic")
    page = _page(project_id, "docs", "guide", "# Guide\n")
    _sql("UPDATE project_resources SET trust_level = 'ask' WHERE project_id = ? AND role = 'internal'", project_id)
    assert _begin(page)["editable"] is False
    assert page.read_text() == "# Guide\n"


def test_a_retired_project_refuses_at_begin_and_at_publication(home):
    project_id = _project("Synthetic")
    page = _page(project_id, "reports", "weekly", "# Weekly\n")
    opened = _begin(page)
    assert opened["editable"] is True
    _sql("UPDATE projects SET status = 'archived' WHERE id = ?", project_id)
    receipt = _save(opened["grant_id"], page, "# Weekly edited\n")
    assert receipt.status == "refused"
    assert page.read_text() == "# Weekly\n"
    _sql("DELETE FROM projects WHERE id = ?", project_id)
    assert _begin(page, "visit-2")["editable"] is False


def test_a_more_specific_read_only_link_is_not_bypassed(home):
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas.projects import LinkProjectFolderArgs

    project_id = _project("Synthetic")
    page = _page(project_id, "plans", "roadmap", "# Roadmap\n")
    opened = _begin(page)
    assert opened["editable"] is True
    plans = page.parent
    other = _project("Reviewers")
    _run(link_project_folder_impl(LinkProjectFolderArgs(project_id=other, path=str(plans)), _FakeHandle()))
    _sql("UPDATE project_resources SET trust_level = 'readonly' WHERE path = ?", str(plans))
    receipt = _save(opened["grant_id"], page, "# Roadmap edited\n")
    assert receipt.status == "refused"
    assert page.read_text() == "# Roadmap\n"
    assert _begin(page, "visit-2")["editable"] is False


def test_a_symlinked_kind_folder_cannot_escape_the_home(home, tmp_path):
    project_id = _project("Synthetic")
    _page(project_id, "plans", "first", "# First\n")
    project_home = (home / "projects" / project_id).resolve()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "escape.md").write_text("# outside\n")
    docs = project_home / "docs"
    for child in docs.iterdir():
        child.unlink()
    docs.rmdir()
    docs.symlink_to(outside, target_is_directory=True)
    target = docs / "escape.md"
    assert _begin(target)["editable"] is False
    assert (outside / "escape.md").read_text() == "# outside\n"


def test_admission_never_creates_or_registers_anything(home):
    project_id = _project("Synthetic")
    page = _page(project_id, "plans", "quiet", "# Quiet\n")
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    with _connect_ui_cache_db() as conn:
        before = conn.execute("SELECT id, path, updated_at FROM project_resources ORDER BY id").fetchall()
    tree_before = sorted(str(p) for p in (home / "projects").rglob("*"))
    _begin(page)
    with _connect_ui_cache_db() as conn:
        after = conn.execute("SELECT id, path, updated_at FROM project_resources ORDER BY id").fetchall()
    assert after == before
    assert sorted(str(p) for p in (home / "projects").rglob("*")) == tree_before


def _policy_reads_fail(monkeypatch):
    import sqlite3

    from lens.stores import scaffold_cache

    def unavailable(*_args, **_kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(scaffold_cache, "_connect_ui_cache_db", unavailable)


def test_an_unavailable_policy_refuses_at_publication_without_publishing(home, monkeypatch):
    project_id = _project("Synthetic")
    page = _page(project_id, "docs", "guide", "# Guide\n")
    opened = _begin(page)
    assert opened["editable"] is True
    _policy_reads_fail(monkeypatch)
    receipt = _save(opened["grant_id"], page, "# Guide edited\n")
    assert receipt.status == "refused"
    assert receipt.refusal == "policy_unavailable"
    assert "try again" in receipt.message.lower()
    assert page.read_text() == "# Guide\n"
    assert not any(".lens-save-" in p.name for p in page.parent.iterdir())


def test_an_unavailable_policy_is_reported_as_such_at_begin(home, monkeypatch):
    project_id = _project("Synthetic")
    page = _page(project_id, "docs", "guide", "# Guide\n")
    _read(page)
    _policy_reads_fail(monkeypatch)
    opened = _run(dispatch("workspace.begin_file_edit", {"path": str(page), "visit_id": "visit"}, object())).model_dump()
    assert opened["editable"] is False
    assert "try again" in opened["reason"].lower()
