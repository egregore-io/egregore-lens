"""Iteration 6 Nerve Center pages backend: search (C-029), sections and
templates (C-038, C-039), create a page (C-040), Mark read (C-043), the write
guard (C-048) and decision backlinks (C-075).

Runs under ``scripts/test-python`` (the data home is a sandbox), so every test
makes a real project through the real wire.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from lens import electron_bridge
from lens.domains.projects import docs, page_reads, page_templates
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.docs import ProjectPageRefused, _decision_refs, search_project_docs
from lens.domains.projects.service import ProjectsService
from lens.runtime.command import _REGISTRY

NEW_WIRES = {
    "projects.project_docs_search",
    "projects.project_decision_backlinks",
    "projects.project_sections_read",
    "projects.project_section_add",
    "projects.project_section_update",
    "projects.project_page_templates",
    "projects.project_page_create",
    "projects.project_page_reads",
    "projects.project_page_mark_read",
}


def _bridge(command: str, args: dict) -> dict:
    response = asyncio.run(
        electron_bridge._invoke_response({"type": "invoke", "id": 1, "command": command, "args": args}, object())
    )
    output = io.StringIO()
    stdout = electron_bridge.sys.stdout
    electron_bridge.sys.stdout = output
    try:
        electron_bridge.write_line(response)
    finally:
        electron_bridge.sys.stdout = stdout
    return json.loads(output.getvalue().splitlines()[0])


def _ok(command: str, args: dict) -> dict:
    reply = _bridge(command, args)
    assert reply["ok"] is True, reply
    return reply["result"]


@pytest.fixture
def project(request) -> str:
    ProjectsService()
    return _ok("projects.create_project", {"name": f"Nerve {request.node.name}"})["id"]


def _write(project_id: str, kind: str, slug: str, content: str) -> dict:
    return _ok("projects.project_doc_write", {"project_id": project_id, "kind": kind, "slug": slug, "content": content})


def _home(project_id: str) -> Path:
    return _project_internal_workspace_dir(project_id)


def test_service_registers_every_new_wire() -> None:
    ProjectsService()
    assert NEW_WIRES <= set(_REGISTRY)


# --- C-029 search ------------------------------------------------------------


def test_search_finds_title_and_body_matches_title_first(project) -> None:
    _write(project, "docs", "gateway", "# Restart the Gateway\n\nStop it first.\n")
    _write(project, "plans", "rollout", "# Rollout\n\nWe restart the gateway on T-603 after the fix.\n")
    _write(project, "reports", "other", "# Other\n\nNothing here.\n")
    result = search_project_docs(project, "Gateway")
    assert [(hit.slug, hit.match) for hit in result.results] == [("gateway", "title"), ("rollout", "body")]
    body_hit = result.results[1]
    assert body_hit.line == 3 and "restart the gateway" in body_hit.snippet
    assert body_hit.section == "plans" and body_hit.kind == "plans"
    assert result.truncated is False


def test_search_finds_ticket_ids_in_bodies_and_skips_the_header(project) -> None:
    _write(project, "docs", "brief", "---\nsection: briefs\nowner: T-999\n---\n# Brief\n\nCloses T-603.\n")
    assert [hit.slug for hit in search_project_docs(project, "t-603").results] == ["brief"]
    assert search_project_docs(project, "T-999").results == []


def test_search_caps_results_and_says_so(project) -> None:
    for index in range(5):
        _write(project, "docs", f"page-{index}", f"# Page {index}\n\nshared word\n")
    result = search_project_docs(project, "shared", limit=2)
    assert len(result.results) == 2 and result.truncated is True


def test_search_reads_at_most_the_file_cap(project, monkeypatch) -> None:
    monkeypatch.setattr(docs, "_SEARCH_FILE_BYTES", 64)
    _write(project, "docs", "long", "# Long\n\n" + "x" * 200 + "\nneedle at the end\n")
    result = search_project_docs(project, "needle")
    assert result.results == [] and result.truncated is True


def test_search_clips_long_snippets(project) -> None:
    _write(project, "docs", "wide", "# Wide\n\n" + "a " * 200 + "needle" + " b" * 200 + "\n")
    snippet = search_project_docs(project, "needle").results[0].snippet
    assert "needle" in snippet and len(snippet) <= 162 and snippet.startswith("…") and snippet.endswith("…")


def test_search_refuses_an_empty_query(project) -> None:
    reply = _bridge("projects.project_docs_search", {"project_id": project, "query": "   "})
    assert reply["ok"] is False and "[lens:empty_query]" in reply["error"]


def test_search_over_the_wire(project) -> None:
    _write(project, "docs", "gateway", "# Restart the Gateway\n")
    result = _ok("projects.project_docs_search", {"project_id": project, "query": "gateway", "limit": 5})
    assert result["results"][0]["slug"] == "gateway"


# --- C-038 sections ----------------------------------------------------------


def test_sections_are_seeded_with_seven_sections_and_written_to_the_home(project) -> None:
    result = _ok("projects.project_sections_read", {"project_id": project})
    ids = [section["id"] for section in result["sections"]]
    assert ids == ["plans", "specs", "briefs", "reports", "documents", "decisions", "rcas"]
    specs = result["sections"][1]
    assert specs["label"] == "Specs" and specs["template"] == "design" and specs["kind"] == "docs"
    assert all(section["source"] == "seeded" and section["created_by"] == "Lens" for section in result["sections"])
    stored = json.loads((_home(project) / "sections.json").read_text())
    assert stored["schema"] == "lens.project_sections.v1"
    assert "page_count" not in stored["sections"][0]


def test_sections_count_pages_by_their_section(project) -> None:
    _write(project, "docs", "a", "---\nsection: briefs\n---\n# A\n")
    _write(project, "plans", "b", "# B\n")
    _write(project, "docs", "c", "# C\n")
    counts = {s.id: s.page_count for s in page_templates.read_sections(project).sections}
    assert counts["briefs"] == 1 and counts["plans"] == 1 and counts["specs"] == 0 and counts["documents"] == 1


def test_add_rename_and_hide_a_section(project) -> None:
    added = _ok("projects.project_section_add", {
        "project_id": project, "label": "Field notes", "template": "brief", "created_by": "Operator",
    })
    notes = added["sections"][-1]
    assert notes["id"] == "field-notes" and notes["source"] == "project" and notes["created_by"] == "Operator"
    renamed = _ok("projects.project_section_update", {"project_id": project, "section_id": "field-notes", "label": "Notes"})
    assert renamed["sections"][-1]["label"] == "Notes" and renamed["sections"][-1]["id"] == "field-notes"
    hidden = _ok("projects.project_section_update", {"project_id": project, "section_id": "specs", "hidden": True})
    assert [s["hidden"] for s in hidden["sections"] if s["id"] == "specs"] == [True]
    cleared = _ok("projects.project_section_update", {
        "project_id": project, "section_id": "field-notes", "clear_template": True,
    })
    assert cleared["sections"][-1]["template"] is None


def test_section_refusals(project) -> None:
    exists = _bridge("projects.project_section_add", {"project_id": project, "label": "Briefs"})
    assert exists["ok"] is False and "[lens:section_exists" in exists["error"]
    empty = _bridge("projects.project_section_add", {"project_id": project, "label": "  "})
    assert "[lens:invalid_section]" in empty["error"]
    bad_template = _bridge("projects.project_section_add", {"project_id": project, "label": "X", "template": "nope"})
    assert "[lens:unknown_template" in bad_template["error"]
    unknown = _bridge("projects.project_section_update", {"project_id": project, "section_id": "gone", "hidden": True})
    assert "[lens:unknown_section" in unknown["error"]


def test_an_unreadable_sections_file_is_left_alone(project) -> None:
    path = _home(project) / "sections.json"
    path.write_text("{not json", encoding="utf-8")
    assert len(page_templates.read_sections(project).sections) == 7
    assert path.read_text(encoding="utf-8") == "{not json"


# --- C-039 templates ---------------------------------------------------------


def test_built_in_templates_have_header_and_tags() -> None:
    expected = {"brief", "report", "report-24h", "note", "decision", "rca", "design-review", "install-steps", "plan", "design", "runbook", "contract"}
    assert set(page_templates.BUILT_IN_TEMPLATES) == expected
    for template_id in expected:
        text = (page_templates.BUILT_IN_TEMPLATE_DIR / f"{template_id}.md").read_text()
        header = docs._document_header(text)
        assert header["template"] == template_id
        assert isinstance(header.get("plugins"), list)
        assert header["section"] in {"briefs", "reports", "plans", "specs", "documents", "decisions", "rcas"}
        assert "# {{title}}" in text and "<BottomLine />" in text
    findings_report = (page_templates.BUILT_IN_TEMPLATE_DIR / "report.md").read_text()
    for heading in ("## Summary", "## Findings", "## Fix order", "## Evidence"):
        assert heading in findings_report
    report = (page_templates.BUILT_IN_TEMPLATE_DIR / "report-24h.md").read_text()
    assert "range: {{range}}" in report
    brief = docs._document_header((page_templates.BUILT_IN_TEMPLATE_DIR / "brief.md").read_text())
    assert "comments" not in brief


def test_templates_list_built_ins_then_project_ones_with_overrides(project) -> None:
    _write(project, "templates", "brief", "---\nlabel: Our brief\nsection: briefs\nplugins: [nexus]\n---\n# {{title}}\n")
    _write(project, "templates", "postmortem", "---\nsection: reports\n---\n# {{title}}\n")
    result = _ok("projects.project_page_templates", {"project_id": project})
    ids = [template["id"] for template in result["templates"]]
    assert ids == [*page_templates.BUILT_IN_TEMPLATES, "postmortem"]
    brief = result["templates"][0]
    assert brief["source"] == "project" and brief["label"] == "Our brief" and brief["plugins"] == ["nexus"]
    assert result["templates"][1]["source"] == "built_in" and result["templates"][1]["label"] == "Report"
    assert result["templates"][-1]["label"] == "Postmortem"


def test_templates_are_a_doc_kind(project) -> None:
    _write(project, "templates", "postmortem", "# {{title}}\n")
    listed = _ok("projects.project_docs_list", {"project_id": project, "kind": "templates"})
    assert [doc["slug"] for doc in listed["docs"]] == ["postmortem"]


# --- C-040 create a page -----------------------------------------------------


def test_create_writes_the_template_into_the_section(project) -> None:
    result = _ok("projects.project_page_create", {
        "project_id": project, "section": "specs", "title": "Obsidian tokens", "template": "design",
    })
    page = result["page"]
    assert result["section"] == "specs" and result["template"] == "design"
    assert page["kind"] == "docs" and page["slug"] == "obsidian-tokens" and page["section"] == "specs"
    assert page["title"] == "Obsidian tokens"
    text = Path(page["path"]).read_text()
    assert text.startswith("---\ntemplate: design\nsection: specs\n")
    assert "# Obsidian tokens" in text and "{{" not in text
    assert page["sha256"] == hashlib.sha256(text.encode()).hexdigest()


def test_create_uses_the_section_template_and_a_free_slug(project) -> None:
    first = page_templates.create_project_page(project, "briefs", "Weekly")
    second = page_templates.create_project_page(project, "briefs", "Weekly")
    assert first.template == "brief" and first.page.slug == "weekly"
    assert second.page.slug == "weekly-2"
    assert Path(first.page.path).read_text() != "" and Path(first.page.path).exists()


def test_create_reports_defaults_to_findings_report_and_keeps_report_24h(project) -> None:
    default_report = page_templates.create_project_page(project, "reports", "Architecture audit")
    assert default_report.template == "report"
    assert default_report.page.kind == "reports" and default_report.page.header["template"] == "report"
    default_text = Path(default_report.page.path).read_text()
    assert "## Summary" in default_text and "## Findings" in default_text
    assert "## Fix order" in default_text and "## Evidence" in default_text

    now = datetime(2026, 12, 2, 8, 0, tzinfo=timezone.utc)
    result = page_templates.create_project_page(project, "reports", "24-hour report", template="report-24h", now=now)
    header = result.page.header
    assert result.page.kind == "reports" and header["template"] == "report-24h"
    assert header["range"].endswith("/ " + now.astimezone().isoformat(timespec="minutes"))
    body = Path(result.page.path).read_text().split("---\n", 2)[-1]
    assert header["range"] not in body
    assert now.astimezone().strftime("%d %b %Y, %H:%M") in body


def test_create_a_blank_page_and_records_the_author(project) -> None:
    result = page_templates.create_project_page(project, "plans", "Loose ends", template="", created_by="Operator")
    text = Path(result.page.path).read_text()
    assert result.template is None
    assert text == "---\nsection: plans\ntitle: Loose ends\nauthor: Operator\n---\n\n# Loose ends\n"


def test_create_refusals(project) -> None:
    with pytest.raises(ProjectPageRefused) as section:
        page_templates.create_project_page(project, "nowhere", "X")
    assert section.value.code == "unknown_section"
    with pytest.raises(ProjectPageRefused) as template:
        page_templates.create_project_page(project, "briefs", "X", template="missing")
    assert template.value.code == "unknown_template"
    with pytest.raises(ProjectPageRefused) as title:
        page_templates.create_project_page(project, "briefs", "  \n ")
    assert title.value.code == "empty_title"


def test_create_refuses_a_section_folder_that_leaves_the_home(project, tmp_path) -> None:
    home = _home(project)
    docs_dir = home / "docs"
    docs_dir.rmdir()
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    docs_dir.symlink_to(outside, target_is_directory=True)
    with pytest.raises(ProjectPageRefused) as refused:
        page_templates.create_project_page(project, "briefs", "Escape")
    assert refused.value.code == "destination_refused"
    assert list(outside.iterdir()) == []


# --- C-048 write guard -------------------------------------------------------


def test_guard_accepts_the_exact_bytes_of_an_unchanged_crlf_page(project) -> None:
    written = _write(project, "docs", "page", "# Page\n")
    source = b"# Page\r\n\r\none\r\n"
    Path(written["path"]).write_bytes(source)
    read = _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "page"})
    saved = _ok("projects.project_doc_write", {
        "project_id": project, "kind": "docs", "slug": "page", "content": "# Page\n\ntwo\n",
        "expected_sha256": read["sha256"],
    })
    assert saved["body"].endswith("two\n")
    assert read["sha256"] == hashlib.sha256(source).hexdigest()


def test_colliding_long_title_receipts_open_two_distinct_pages(project) -> None:
    first = page_templates.create_project_page(project, "briefs", "a" * 60)
    second = page_templates.create_project_page(project, "briefs", "a" * 60)
    assert first.page.path != second.page.path
    for page in [first.page, second.page]:
        read = _ok("projects.project_doc_read", {
            "project_id": project, "kind": page.kind, "slug": page.slug,
        })
        assert read["path"] == page.path


def test_guarded_write_saves_on_the_read_base(project) -> None:
    written = _write(project, "docs", "page", "# Page\n\none\n")
    saved = _ok("projects.project_doc_write", {
        "project_id": project, "kind": "docs", "slug": "page", "content": "# Page\n\ntwo\n",
        "expected_sha256": written["sha256"],
    })
    assert saved["body"].endswith("two\n")
    assert saved["sha256"] == hashlib.sha256(b"# Page\n\ntwo\n").hexdigest()


def test_guarded_write_refuses_a_changed_page(project) -> None:
    written = _write(project, "docs", "page", "# Page\n\none\n")
    Path(written["path"]).write_text("# Page\n\nsomeone else\n", encoding="utf-8")
    reply = _bridge("projects.project_doc_write", {
        "project_id": project, "kind": "docs", "slug": "page", "content": "# Page\n\nmine\n",
        "expected_sha256": written["sha256"],
    })
    current = hashlib.sha256(b"# Page\n\nsomeone else\n").hexdigest()
    assert reply["ok"] is False
    assert f"[lens:page_changed current={current}]" in reply["error"]
    assert Path(written["path"]).read_text() == "# Page\n\nsomeone else\n"


def test_guarded_write_refuses_a_missing_page(project) -> None:
    written = _write(project, "docs", "page", "# Page\n")
    Path(written["path"]).unlink()
    reply = _bridge("projects.project_doc_write", {
        "project_id": project, "kind": "docs", "slug": "page", "content": "# Page\n",
        "expected_sha256": written["sha256"],
    })
    assert reply["ok"] is False and "[lens:page_missing]" in reply["error"]
    assert not Path(written["path"]).exists()


def test_unguarded_write_still_overwrites(project) -> None:
    written = _write(project, "docs", "page", "# Page\n")
    Path(written["path"]).write_text("# Changed\n", encoding="utf-8")
    assert _write(project, "docs", "page", "# Mine\n")["title"] == "Mine"


def test_read_returns_the_sha256_of_its_bytes(project) -> None:
    _write(project, "docs", "page", "# Page\n\nbody\n")
    read = _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "page"})
    assert read["sha256"] == hashlib.sha256(read["content"].encode()).hexdigest()


# --- C-043 Mark read ---------------------------------------------------------


def test_mark_read_is_durable_and_notices_a_change(project) -> None:
    page = _write(project, "docs", "page", "# Page\n")
    marked = _ok("projects.project_page_mark_read", {"project_id": project, "path": page["path"]})
    assert marked["read"]["read_sha256"] == page["sha256"]
    reads = _ok("projects.project_page_reads", {"project_id": project})["reads"]
    assert [(r["path"], r["changed_since_read"]) for r in reads] == [(page["path"], False)]
    Path(page["path"]).write_text("# Page\n\nnew line\n", encoding="utf-8")
    assert page_reads.list_page_reads(project).reads[0].changed_since_read is True


def test_mark_unread_removes_the_receipt(project) -> None:
    page = _write(project, "docs", "page", "# Page\n")
    page_reads.mark_page_read(project, page["path"])
    result = page_reads.mark_page_read(project, page["path"], read=False)
    assert result.read is None and page_reads.list_page_reads(project).reads == []


def test_mark_read_refuses_a_file_that_is_not_a_page(project, tmp_path) -> None:
    stray = tmp_path / "stray.md"
    stray.write_text("# Stray\n")
    with pytest.raises(ProjectPageRefused) as refused:
        page_reads.mark_page_read(project, str(stray))
    assert refused.value.code == "not_a_page"


def test_receipts_are_per_project(project) -> None:
    other = _ok("projects.create_project", {"name": "Nerve other project"})["id"]
    page = _write(project, "docs", "page", "# Page\n")
    page_reads.mark_page_read(project, page["path"])
    assert page_reads.list_page_reads(other).reads == []


# --- C-075 decision backlinks ------------------------------------------------


def test_decision_refs_are_whole_tokens_outside_code() -> None:
    body = 'See D-112 and <Decision id="D-526" />, not TD-1, D-1a or D-0.\n```\nD-9\n```\nD-112 again.\n'
    assert _decision_refs(body) == ["D-112", "D-526"]


def test_backlinks_collect_pages_citing_each_decision(project) -> None:
    # Legacy pages may still contain old, no-longer-resolvable references.
    (_home(project) / "docs" / "weekly.md").write_text('---\nsection: briefs\n---\n# Weekly brief\n\n<Decision id="D-112" />\n')
    _write(project, "reports", "daily", "# Daily\n\nWaiting on D-112 and D-526.\n")
    result = _ok("projects.project_decision_backlinks", {"project_id": project})["backlinks"]
    assert sorted(result) == ["D-112", "D-526"]
    assert {link["title"] for link in result["D-112"]} == {"Weekly brief", "Daily"}
    assert result["D-526"][0]["section"] == "reports" and result["D-526"][0]["kind"] == "reports"
    index = _ok("projects.project_doc_index", {"project_id": project})
    assert sorted(index["decision_backlinks"]) == ["D-112", "D-526"]
    summary = _ok("projects.project_docs_list", {"project_id": project, "kind": "reports"})["docs"][0]
    assert summary["decision_refs"] == ["D-112", "D-526"]


# --- Page owners (iteration 6 gaps): the file owner, else the header author ---


def test_page_summaries_name_the_file_owner_else_the_header_author(project) -> None:
    from lens.domains.comments.service import CommentsService

    CommentsService()
    owned = _write(project, "docs", "owned", "---\nauthor: Recorder\n---\n\n# Owned\n")
    _write(project, "docs", "authored", "---\nauthor: '@Recorder'\n---\n\n# Authored\n")
    cleared = _write(project, "docs", "cleared", "---\nauthor: Recorder\n---\n\n# Cleared\n")
    _write(project, "docs", "nobody", "# Nobody\n")
    _ok("comments.file_owner_set", {"path": owned["path"], "owner": {"kind": "agent", "id": "reporter", "label": "reporter"}})
    _ok("comments.file_owner_set", {"path": cleared["path"], "owner": None})

    docs_by_slug = {
        doc["slug"]: (doc.get("page_owner"), doc.get("page_owner_source"))
        for doc in _ok("projects.project_docs_list", {"project_id": project, "kind": "docs"})["docs"]
    }
    assert docs_by_slug == {
        "owned": ("reporter", "record"),
        "authored": ("Recorder", "page_author"),
        "cleared": (None, "none"),
        "nobody": (None, "none"),
    }

    read = _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "owned"})
    assert (read["page_owner"], read["page_owner_source"]) == ("reporter", "record")


def test_a_created_page_names_its_author_as_owner_until_one_is_set(project) -> None:
    result = page_templates.create_project_page(project, "briefs", "Ship it", created_by="triager")
    assert (result.page.page_owner, result.page.page_owner_source) == ("triager", "page_author")


# --- C-041 quick New brief: starter fields -----------------------------------


def test_create_fills_the_brief_starter_fields_into_its_header(project) -> None:
    result = _ok("projects.project_page_create", {
        "project_id": project,
        "section": "briefs",
        "title": "Telemetry retention",
        "fields": {"ticket": "T-526", "bottom_line": "Keep 30 days,\n  drop the rest."},
    })
    page = result["page"]
    text = Path(page["path"]).read_text()
    assert "related: [T-526]\n" in text
    assert "bottom_line: Keep 30 days, drop the rest.\n" in text
    assert "{{" not in text
    assert page["related"] == ["T-526"]
    assert page["header"]["bottom_line"] == "Keep 30 days, drop the rest."


def test_create_without_starter_fields_leaves_no_empty_header_lines(project) -> None:
    result = page_templates.create_project_page(project, "briefs", "Plain brief")
    text = Path(result.page.path).read_text()
    assert "{{" not in text
    assert "related:" not in text and "bottom_line:" not in text
    assert "<BottomLine />" in text and "# Plain brief" in text
    partial = page_templates.create_project_page(project, "briefs", "Only a ticket", fields={"ticket": "T-7", "bottom_line": ""})
    text = Path(partial.page.path).read_text()
    assert "related: [T-7]\n" in text and "bottom_line:" not in text


def test_create_refuses_a_starter_field_a_template_cannot_take(project) -> None:
    for fields in ({"title": "x"}, {"Bad Name": "x"}, {f"f{i}": "x" for i in range(9)}):
        with pytest.raises(ProjectPageRefused) as refused:
            page_templates.create_project_page(project, "briefs", "X", fields=fields)
        assert refused.value.code == "bad_field"


def test_starter_fields_fill_any_template_placeholder_and_unknown_ones_go_empty() -> None:
    text = "---\ntemplate: t\nowner: {{owner}}\nnote: [{{note}}]\n---\n\n# {{title}}\n\nFor {{owner}}: {{missing}}.\n"
    filled = page_templates._fill_fields(text, {"owner": "reporter"})
    assert filled == "---\ntemplate: t\nowner: reporter\n---\n\n# {{title}}\n\nFor reporter: .\n"
