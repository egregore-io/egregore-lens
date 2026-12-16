"""T-1508 regression tests: rename legacy >64-char slugs and skip legacy body checks on rename."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path

import pytest

from lens import electron_bridge
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.docs import _page_or_redirect_exists
from lens.domains.projects.service import ProjectsService


def _bridge(command: str, args: dict | None = None) -> dict:
    response = asyncio.run(
        electron_bridge._invoke_response({"type": "invoke", "id": 1, "command": command, "args": args or {}}, object())
    )
    output = io.StringIO()
    stdout = electron_bridge.sys.stdout
    electron_bridge.sys.stdout = output
    try:
        electron_bridge.write_line(response)
    finally:
        electron_bridge.sys.stdout = stdout
    return json.loads(output.getvalue().splitlines()[0])


def _ok(command: str, args: dict | None = None) -> dict:
    reply = _bridge(command, args)
    assert reply["ok"] is True, reply
    return reply["result"]


@pytest.fixture
def project(request) -> str:
    ProjectsService()
    return _ok("projects.create_project", {"name": f"T1508 {request.node.name}"})["id"]


def _home(project_id: str) -> Path:
    return _project_internal_workspace_dir(project_id)


def test_read_and_rename_legacy_long_slug_preserves_redirect_and_links(project: str):
    long_slug = "board-scheduler-ephemeral-event-loops-corrupt-nexus-http-pool-and-auth"
    assert len(long_slug) > 64

    reports_dir = _home(project) / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    legacy_body = (
        "---\n"
        "title: Board scheduler ephemeral event loops corrupt Nexus HTTP pool and auth\n"
        "section: reports\n"
        "---\n\n"
        "# Board scheduler ephemeral event loops corrupt Nexus HTTP pool and auth\n\n"
        "## Root Cause And Legacy Heading With `code`\n\n"
        "Mentions `one`, `two`, `three`, and `four` plus /home/developer/Projects/legacy.py.\n"
    )
    legacy_file = reports_dir / f"{long_slug}.md"
    legacy_file.write_text(legacy_body, encoding="utf-8")

    # 1. Reading the legacy >64-char slug works directly without truncation.
    loaded = _ok(
        "projects.project_doc_read",
        {"project_id": project, "kind": "reports", "slug": long_slug},
    )
    assert loaded["slug"] == long_slug
    assert loaded.get("redirected_from") is None
    assert _page_or_redirect_exists(project, "reports", long_slug) is True

    # 2. Renaming the legacy >64-char slug succeeds despite legacy body violations.
    renamed = _ok(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "reports",
            "slug": long_slug,
            "new_title": "Board scheduler event loops corrupt Nexus HTTP pool",
            "expected_sha256": loaded["sha256"],
            "author": "vector",
        },
    )
    new_slug = "board-scheduler-event-loops-corrupt-nexus-http-pool"
    assert len(new_slug) <= 60
    assert renamed["slug"] == new_slug
    assert renamed["title"] == "Board scheduler event loops corrupt Nexus HTTP pool"
    assert renamed["redirected_from"] == long_slug
    assert not legacy_file.exists()
    assert (reports_dir / f"{new_slug}.md").exists()
    # Body lines remain untouched.
    assert "## Root Cause And Legacy Heading With `code`" in renamed["content"]
    assert "/home/developer/Projects/legacy.py" in renamed["content"]

    # 3. Redirect table records the full >64-char old slug and both old & new reads work.
    redirects_raw = json.loads((_home(project) / ".redirects.json").read_text(encoding="utf-8"))
    assert redirects_raw["redirects"][f"reports/{long_slug}"]["slug"] == new_slug

    via_old = _ok(
        "projects.project_doc_read",
        {"project_id": project, "kind": "reports", "slug": long_slug},
    )
    assert via_old["slug"] == new_slug
    assert via_old["redirected_from"] == long_slug

    via_new = _ok(
        "projects.project_doc_read",
        {"project_id": project, "kind": "reports", "slug": new_slug},
    )
    assert via_new["slug"] == new_slug
    assert via_new.get("redirected_from") is None

    # 4. Other pages linking to the old >64-char lens:// URI still validate cleanly.
    assert _page_or_redirect_exists(project, "reports", long_slug) is True
    assert _page_or_redirect_exists(project, "reports", new_slug) is True
    referrer = (
        "---\n"
        "title: Follow up index\n"
        "section: docs\n"
        "---\n\n"
        f"See [Old link](lens://project/{project}/reports/{long_slug}) and "
        f"[New link](lens://project/{project}/reports/{new_slug}).\n"
    )
    saved_ref = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "content": referrer, "create_only": True},
    )
    assert saved_ref["slug"] == "follow-up-index"


def test_rename_skips_legacy_body_checks_but_still_enforces_title_mismatch_and_slug(project: str):
    docs_dir = _home(project) / "docs"
    docs_dir.mkdir(parents=True, exist_ok=True)
    legacy_path = docs_dir / "legacy-page.md"
    legacy_content = (
        "---\n"
        "title: Legacy Page — Complete Overview\n"
        "section: docs\n"
        "---\n\n"
        "# Legacy Page — Complete Overview\n\n"
        "## Title Case Legacy Section\n\n"
        "Paragraph with `a`, `b`, `c`, `d` and /home/developer/Projects/raw.txt.\n"
    )
    legacy_path.write_text(legacy_content, encoding="utf-8")

    # Regular write still refuses legacy body violations (save-time gate unchanged).
    write_refused = _bridge(
        "projects.project_doc_write",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "legacy-page",
            "content": legacy_content.replace("Legacy Page — Complete Overview", "Legacy page overview"),
        },
    )
    assert write_refused["ok"] is False

    # Rename still refuses bad new_title (em-dash / Title Case / ticket ID / >60 chars).
    bad_title = _bridge(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "legacy-page",
            "new_title": "T-1400 — Bad Title Case Heading",
        },
    )
    assert bad_title["ok"] is False
    assert "title" in bad_title["error"].lower()

    # Rename still refuses explicit mismatched new_slug when new_title is provided.
    bad_slug = _bridge(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "legacy-page",
            "new_title": "Legacy page overview",
            "new_slug": "unrelated-file-name",
        },
    )
    assert bad_slug["ok"] is False
    assert "slug" in bad_slug["error"].lower() or "does not match" in bad_slug["error"].lower()

    # Rename still refuses mismatched front matter title vs # heading when new_title is omitted.
    mismatch_path = docs_dir / "mismatched.md"
    mismatch_path.write_text(
        "---\ntitle: Front matter title\n---\n\n# Different heading\n\nBody.\n",
        encoding="utf-8",
    )
    mismatch_refused = _bridge(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "mismatched",
            "new_slug": "front-matter-title",
        },
    )
    assert mismatch_refused["ok"] is False
    assert "do not match" in mismatch_refused["error"].lower()

    # Rename with valid new_title succeeds despite legacy body lines.
    renamed = _ok(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "legacy-page",
            "new_title": "Legacy page overview",
        },
    )
    assert renamed["slug"] == "legacy-page-overview"
    assert renamed["title"] == "Legacy page overview"
    assert renamed["redirected_from"] == "legacy-page"


def test_new_slug_still_capped_and_truncated_read_fallback_preserved(project: str):
    # Writing with a >64-char slug still caps at 60 chars.
    long_new = "a" * 80
    created = _ok(
        "projects.project_doc_write",
        {
            "project_id": project,
            "kind": "inbox",
            "slug": long_new,
            "content": "---\ntitle: Short title\n---\n\nBody.\n",
        },
    )
    assert len(created["slug"]) == 60

    # Reading by the >64-char input still resolves the 60-char on-disk file via fallback.
    loaded = _ok(
        "projects.project_doc_read",
        {"project_id": project, "kind": "inbox", "slug": long_new},
    )
    assert loaded["slug"] == created["slug"]

    # Renaming to an explicit >64-char new_slug still caps new_slug at 60 chars.
    renamed = _ok(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "inbox",
            "slug": created["slug"],
            "new_slug": "b" * 80,
            "expected_sha256": created["sha256"],
        },
    )
    assert len(renamed["slug"]) == 60
    assert renamed["slug"] == "b" * 60
