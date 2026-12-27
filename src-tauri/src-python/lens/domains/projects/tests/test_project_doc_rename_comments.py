"""Project page rename preserves legacy plan comments and reports renamed_from_path."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.docs.emit_change", lambda *a, **k: None)
    return tmp_path


def _create_project(name: str = "Demo") -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def test_plan_auto_rename_and_explicit_rename_preserve_comments_and_report_old_path(
    isolated_env: Path,
) -> None:
    from lens.domains.projects.docs import project_doc_rename_impl, project_doc_write_impl
    from lens.domains.projects.plan_comments import (
        plan_comments_add_impl,
        plan_comments_get_impl,
    )
    from lens.schemas import (
        ProjectDocRenameArgs,
        ProjectDocWriteArgs,
        ProjectPlanCommentAddArgs,
        ProjectPlanCommentsGetArgs,
    )

    project_id = _create_project("Pages")
    initial = _run(
        project_doc_write_impl(
            ProjectDocWriteArgs(
                project_id=project_id,
                kind="plans",
                slug="initial-plan",
                content="# Initial Plan\n\nFirst paragraph of the plan.\n",
                create_only=True,
                author="operator",
            ),
            _FakeHandle(),
        )
    )
    old_path = initial.path

    _run(
        plan_comments_add_impl(
            ProjectPlanCommentAddArgs(
                project_id=project_id,
                kind="plans",
                slug="initial-plan",
                quote="First paragraph",
                body="Keep this note across renames.",
                author={"type": "user", "id": "operator"},
            ),
            _FakeHandle(),
        )
    )

    # Auto-rename triggered by editing `# Initial Plan` -> `# Updated Strategy`
    auto_renamed = _run(
        project_doc_write_impl(
            ProjectDocWriteArgs(
                project_id=project_id,
                kind="plans",
                slug="initial-plan",
                content="# Updated Strategy\n\nFirst paragraph of the plan.\n",
                expected_sha256=initial.sha256,
                author="operator",
            ),
            _FakeHandle(),
        )
    )
    assert auto_renamed.slug != "initial-plan"
    assert auto_renamed.renamed_from_path == old_path
    after_auto = _run(
        plan_comments_get_impl(
            ProjectPlanCommentsGetArgs(project_id=project_id, kind="plans", slug=auto_renamed.slug),
            _FakeHandle(),
        )
    )
    assert len(after_auto.comments) == 1
    assert after_auto.comments[0].body == "Keep this note across renames."

    # Explicit rename via project_doc_rename
    explicit_old_path = auto_renamed.path
    explicit = _run(
        project_doc_rename_impl(
            ProjectDocRenameArgs(
                project_id=project_id,
                kind="plans",
                slug=auto_renamed.slug,
                new_title="Final Roadmap",
                expected_sha256=auto_renamed.sha256,
                author="operator",
            ),
            _FakeHandle(),
        )
    )
    assert explicit.slug != auto_renamed.slug
    assert explicit.renamed_from_path == explicit_old_path
    after_explicit = _run(
        plan_comments_get_impl(
            ProjectPlanCommentsGetArgs(project_id=project_id, kind="plans", slug=explicit.slug),
            _FakeHandle(),
        )
    )
    assert len(after_explicit.comments) == 1
    assert after_explicit.comments[0].body == "Keep this note across renames."


def test_plan_comment_mutations_serialize_with_page_write_lock(isolated_env: Path) -> None:
    import threading
    from lens.domains.projects import docs
    from lens.domains.projects.docs import project_doc_write_impl
    from lens.domains.projects.plan_comments import (
        plan_comments_add_impl,
        plan_comments_get_impl,
        _reanchor_project_plan_comments,
    )
    from lens.schemas import (
        ProjectDocWriteArgs,
        ProjectPlanCommentAddArgs,
        ProjectPlanCommentsGetArgs,
    )

    project_id = _create_project("Locked")
    _run(
        project_doc_write_impl(
            ProjectDocWriteArgs(
                project_id=project_id,
                kind="plans",
                slug="sync-plan",
                content="# Sync Plan\n\nAlpha line.\n\nBeta line.\n",
                create_only=True,
                author="operator",
            ),
            _FakeHandle(),
        )
    )
    _run(
        plan_comments_add_impl(
            ProjectPlanCommentAddArgs(
                project_id=project_id,
                kind="plans",
                slug="sync-plan",
                quote="Alpha line",
                body="First note",
                author={"type": "user", "id": "operator"},
            ),
            _FakeHandle(),
        )
    )

    entered = threading.Event()
    release = threading.Event()
    done = threading.Event()

    def hold_reanchor() -> None:
        with docs._PAGE_WRITE_LOCK:
            entered.set()
            release.wait(timeout=5)
            _reanchor_project_plan_comments(
                project_id, "plans", "sync-plan", "# Sync Plan\n\nAlpha line.\n\nBeta line.\n"
            )

    def add_second() -> None:
        _run(
            plan_comments_add_impl(
                ProjectPlanCommentAddArgs(
                    project_id=project_id,
                    kind="plans",
                    slug="sync-plan",
                    quote="Beta line",
                    body="Second note",
                    author={"type": "user", "id": "operator"},
                ),
                _FakeHandle(),
            )
        )
        done.set()

    t1 = threading.Thread(target=hold_reanchor)
    t1.start()
    assert entered.wait(timeout=5)
    t2 = threading.Thread(target=add_second)
    t2.start()
    assert not done.wait(timeout=0.15)
    release.set()
    t1.join(timeout=5)
    t2.join(timeout=5)
    assert done.is_set()

    loaded = _run(
        plan_comments_get_impl(
            ProjectPlanCommentsGetArgs(project_id=project_id, kind="plans", slug="sync-plan"),
            _FakeHandle(),
        )
    )
    assert sorted(c.body for c in loaded.comments) == ["First note", "Second note"]
