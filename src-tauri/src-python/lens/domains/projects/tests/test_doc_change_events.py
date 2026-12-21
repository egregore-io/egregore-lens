"""project document writes and admitted workspace saves emit projects_changed with doc metadata."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.docs import project_doc_write_impl
from lens.domains.workspace import file_edit
from lens.domains.workspace.service import WorkspaceService
from lens.runtime.command import dispatch
from lens.schemas import CreateProjectArgs, ProjectDocWriteArgs


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture()
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    data = tmp_path / "data"
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", data)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", data / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", data)

    emitted: list[tuple[str, dict[str, Any]]] = []

    def _capture(_handle: Any, kind: str, payload: dict[str, Any] | None = None) -> None:
        emitted.append((kind, dict(payload or {})))

    monkeypatch.setattr("lens.bridge_events.emit_change", _capture)
    monkeypatch.setattr("lens.domains.projects.docs.emit_change", _capture)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.docs._emit_project_doc_bus_fact", lambda **_k: None)

    WorkspaceService()
    file_edit.reset_for_tests()
    project = _run(create_project_impl(CreateProjectArgs(name="Nexus"), object()))
    emitted.clear()
    yield {"data": data, "project_id": project.id, "emitted": emitted, "tmp": tmp_path}
    file_edit.reset_for_tests()


def test_project_doc_write_emits_enriched_projects_changed(isolated_home: dict[str, Any]) -> None:
    project_id = isolated_home["project_id"]
    emitted = isolated_home["emitted"]

    saved = _run(
        project_doc_write_impl(
            ProjectDocWriteArgs(
                project_id=project_id,
                kind="reports",
                slug="agent-rca-report",
                author="researcher",
                content=(
                    "---\ntemplate: rca\nsection: reports\n---\n\n"
                    "# Agent RCA report\n\n## Impact\n\nEmpty strip.\n\n"
                    "## Cause\n\nMissing event.\n\n## Fix\n\nEmit event.\n"
                ),
                create_only=True,
            ),
            object(),
        )
    )

    assert len(emitted) == 1
    kind, payload = emitted[0]
    assert kind == "projects_changed"
    assert payload == {
        "id": project_id,
        "doc_kind": "reports",
        "slug": "agent-rca-report",
        "sha256": saved.sha256,
        "section": "reports",
        "page_saved": True,
        "author": "researcher",
    }


def test_workspace_save_file_edit_emits_projects_changed_only_for_project_docs(
    isolated_home: dict[str, Any],
) -> None:
    project_id = isolated_home["project_id"]
    emitted = isolated_home["emitted"]

    # 1. Seed a project report page and edit it through workspace.save_file_edit.
    saved = _run(
        project_doc_write_impl(
            ProjectDocWriteArgs(
                project_id=project_id,
                kind="reports",
                slug="editable-report",
                content="# Editable report\n\nOriginal.\n",
                create_only=True,
            ),
            object(),
        )
    )
    emitted.clear()

    _run(dispatch("workspace.read_workspace_file", {"path": saved.path, "visit_id": "v1"}, object()))
    grant = _run(dispatch("workspace.begin_file_edit", {"path": saved.path, "visit_id": "v1"}, object())).model_dump()
    result = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": grant["grant_id"],
                "path": saved.path,
                "content": "# Editable report\n\nUpdated via Files.\n",
                "action_id": "act-1",
                "confirmed": True,
                "visit_id": "v1",
            },
            object(),
        )
    )
    assert result.status == "saved" and result.written is True
    assert len(emitted) == 1
    kind, payload = emitted[0]
    assert kind == "projects_changed"
    assert payload == {
        "id": project_id,
        "doc_kind": "reports",
        "slug": "editable-report",
        "page_saved": True,
        **({"sha256": result.sha256} if result.sha256 else {}),
    }

    # 2. Ordinary non-project file edits must NOT emit projects_changed.
    emitted.clear()
    other = isolated_home["tmp"] / "notes.md"
    other.write_text("hello\n", encoding="utf-8")
    _run(dispatch("workspace.read_workspace_file", {"path": str(other), "visit_id": "v2"}, object()))
    grant2 = _run(dispatch("workspace.begin_file_edit", {"path": str(other), "visit_id": "v2"}, object())).model_dump()
    result2 = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": grant2["grant_id"],
                "path": str(other),
                "content": "updated\n",
                "action_id": "act-2",
                "confirmed": True,
                "visit_id": "v2",
            },
            object(),
        )
    )
    assert result2.status == "saved" and result2.written is True
    assert emitted == []
