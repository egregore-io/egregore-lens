"""Page-list attribution stays scoped, read-only and independent of Git authors."""
from contextlib import nullcontext
import json
import sqlite3

import pytest

from lens.domains.comments import file_ownership as owners, threads
from lens.domains.projects import docs, page_history as history


@pytest.fixture
def store(monkeypatch, tmp_path):
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE file_owners(path PRIMARY KEY, owner_kind, owner_id, owner_label,
            project_id, recipient_kind, recipient_source, recipient_target_id);
        CREATE TABLE session_events(kind, session_id, payload_json);
    """)
    monkeypatch.setattr(threads, "_comment_read", lambda: nullcontext(db))
    monkeypatch.setattr(owners.appspace, "CACHE_ROOT", tmp_path)
    monkeypatch.setattr(owners.SessionMetaStore, "read_optional", lambda self, sid: None)
    monkeypatch.setattr(history.nh, "_open_repo", lambda _: None)
    monkeypatch.setattr(history, "_project_internal_workspace_dir", lambda _: tmp_path)
    monkeypatch.setattr("lens.domains.projects.plan_comments._project_plan_open_comment_count", lambda *_: 0)
    yield db
    db.close()


def make_page(root, name, body, kind="docs"):
    path = root / (name + ".md")
    path.write_text(body, encoding="utf-8")
    return docs._project_doc_summary("p", kind, path)


def test_bylines_headers_legacy_plans_and_explicit_owner_clears(store, tmp_path):
    plan = make_page(tmp_path, "plan", "---\nowner: triager\n---\n# Roadmap\n", "plans")
    note = make_page(tmp_path, "note", "---\nauthors: [Tester, @Reviewer]\n---\n# Notes\n**By:** @tester & Alice · 2026\n")
    pages = docs._with_page_owners([plan, note])
    history.add_contributors("p", pages)
    assert pages[0].contributors == ["triager"] and pages[0].page_owner is None
    assert pages[1].contributors == ["Tester", "Reviewer", "Alice"]
    store.execute("INSERT INTO file_owners(path, owner_kind, owner_id, owner_label) VALUES (?, 'agent','a','Analyst')", (plan.path,))
    owned, = docs._with_page_owners([plan])
    assert (owned.contributors, owned.page_owner_source) == (["Analyst"], "record")
    store.execute("UPDATE file_owners SET owner_kind='none'")
    cleared, = docs._with_page_owners([plan])
    assert cleared.contributors == [] and cleared.page_owner is None


def test_skill_reports_never_invent_an_author(store, tmp_path):
    path = tmp_path / "example.md"
    path.write_text("---\nauthor: Impeccable\n---\n# Critique\nWritten by @Tester\n", encoding="utf-8")
    report = docs._impeccable_critique_summary("p", path)
    history.add_contributors("p", [report])
    assert (report.owner, report.last_author, report.contributors) == (None, "Tester", ["Tester"])
    assert history.page_authors({"skill": "ReviewTool", "author": "reviewtool"}, "Body\nBy unrelated") == []


def test_one_writer_scan_for_a_listing_and_no_cross_project_or_failed_writes(store, tmp_path):
    pages = [make_page(tmp_path, str(i), "---\nauthor: Analyst\n---\n# Note\n") for i in range(15)]
    def event(kind, **payload):
        store.execute("INSERT INTO session_events VALUES (?, 's', ?)", (kind, json.dumps(payload)))
    for i, page in enumerate(pages):
        event("tool_start", tool_call_id=str(i), name="edit_file", params={"path": page.path},
              agent_name="Tester", project_id="p" if i else "elsewhere")
        event("tool_end", tool_call_id=str(i), ok=True)
        event("tool_end", name="write", path=page.path, agent_name="Other", ok=False)
        event("tool_end", name="edit", path=page.path, agent_name="Other", remote=True, ok=True)
    queries = []
    store.set_trace_callback(queries.append)
    listed = docs._with_page_owners(pages)
    history.add_contributors("p", listed)
    assert listed[0].contributors == ["Analyst"]
    assert all(p.last_author == "Tester" and p.contributors == ["Analyst", "Tester"] for p in listed[1:])
    assert sum("FROM session_events" in q for q in queries) == 1
    assert sum("FROM file_owners" in q for q in queries) == 1
    event("tool_end", name="edit", path=pages[1].path, agent_name="New", project_id="p", ok=True)
    fresh = docs._with_page_owners(pages)
    history.add_contributors("p", fresh)
    assert fresh[1].last_author == "New" and fresh[1].contributors == ["Analyst", "New"]
