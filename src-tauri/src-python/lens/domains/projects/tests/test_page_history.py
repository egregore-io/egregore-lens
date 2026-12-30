"""Exercise the real page bridge, one isolated project home per test."""
from pathlib import Path
import shutil
from lens.domains.projects import nerve_history as nh
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_nerve_pages import _bridge


def invoke(verb, **data):
    return _bridge("projects." + verb, data)


def ok(verb, **data):
    reply = invoke(verb, **data)
    assert reply["ok"], reply
    return reply["result"]


def page(name):
    ProjectsService()
    ident = ok("create_project", name=name)["id"]
    return dict(project_id=ident, kind="docs", slug="weekly")


def _unenrolled_page(name):
    """Create a synthetic project and strip its default .git to exercise manual C45 enrollment."""
    doc = page(name)
    dot_git = _project_internal_workspace_dir(doc["project_id"]) / ".git"
    if dot_git.exists():
        shutil.rmtree(dot_git)
    return doc


def test_default_project_git_repo_and_no_cross_project_stale_write():
    from lens.domains.projects import project_git

    a, b = page("Bound one"), page("Bound two")
    first = ok("project_doc_write", **a, content="# First\n", author="Steward")
    second = ok("project_doc_write", **b, content="# Second\n", author="Steward")
    home_a = _project_internal_workspace_dir(a["project_id"])
    assert (home_a / ".git").is_dir()
    assert project_git.flush_project_git_commits(home_a, timeout=5.0)
    history = ok("project_page_history", **a)
    assert history["state"] == "ok" and len(history["entries"]) == 1
    assert history["entries"][0]["source"] == "save"
    assert history["entries"][0]["recorded_by_lens"] is True
    assert history["entries"][0]["writer_label"] == "Steward"
    refused = invoke("project_doc_write", **b, expected_sha256=first["sha256"], content="# Bad\n")
    assert not refused["ok"] and "page_changed" in refused["error"]
    assert Path(second["path"]).read_text() == "# Second\n"


def test_project_page_history_validates_limits_and_scope():
    doc = page("History inputs")
    for override in (dict(limit=101), dict(kind="inbox"), dict(slug="../other"), dict(before="HEAD")):
        assert not invoke("project_page_history", **{**doc, **override})["ok"]
    assert not invoke("project_page_diff", **doc, commit="HEAD")["ok"]


def test_history_capture_pages_and_diff_from_real_git():
    doc = _unenrolled_page("History writer")
    path = Path(ok("project_doc_write", **doc, content="# Weekly\n\nFirst\n")["path"])
    home = path.parent.parent
    runner = nh.GitRunner(home)
    enrollment = nh.enroll(home, digest=nh.inventory(home, runner=runner).digest, confirmed=True, runner=runner)
    assert enrollment.status == "enrolled", enrollment
    ok("project_doc_write", **doc, content="# Weekly\n\nSecond\n", author="Steward")
    latest = ok("project_page_history", **doc, limit=1)
    assert latest["state"] == "ok" and latest["has_more"]
    entry, = latest["entries"]
    assert entry["recorded_by_lens"] and entry["source"] == "save"
    assert "Steward" in entry["writer_label"]
    older = ok("project_page_history", **doc, before=latest["next_before"])
    assert older["entries"][0]["commit"] == enrollment.baseline_commit
    assert older["entries"][0]["source"] == "baseline"
    diff = ok("project_page_diff", **doc, commit=entry["commit"])
    assert (diff["added"], diff["removed"], diff["content"]) == (1, 1, "# Weekly\n\nSecond\n")
    assert "-First\n+Second" in diff["text"]
    assert not invoke("project_page_diff", **{**doc, "slug": "elsewhere"}, commit=entry["commit"])["ok"]


def test_explicit_enrollment_confirmation_stale_inventory_and_counts():
    doc = _unenrolled_page("Earlier project")
    scope = {"project_id": doc["project_id"]}
    snapshot = ok("project_page_inventory", **scope)
    assert snapshot["state"] == "not_enrolled"
    assert ok("project_page_enroll", **scope, digest=snapshot["digest"], confirmed=False)["status"] == "refused"
    ok("project_doc_write", **doc, content="# Weekly\n\nNew\n")
    assert ok("project_page_enroll", **scope, digest=snapshot["digest"], confirmed=True)["status"] == "refused"
    snapshot = ok("project_page_inventory", **scope)
    assert snapshot["tracked_count"] == 1
    assert ok("project_page_enroll", **scope, digest=snapshot["digest"], confirmed=True)["status"] == "enrolled"
    ok("project_doc_write", **doc, content="# Weekly\n\nChanged\n", author="Steward")
    only, = ok("project_docs_list", **scope, kind="docs")["docs"]
    assert (only["added"], only["removed"]) == (1, 1)
    assert "Steward" in only["last_author"]


def test_malformed_mdx_refused_without_mutating_existing_markdown():
    doc = page("Rule checks")
    first = ok("project_doc_write", **doc, content="# First\n")
    refused = invoke("project_doc_write", **doc, expected_sha256=first["sha256"],
                     content="---\ntemplate: note\n---\n# Second\n<Ticket id=\"T-77\" />")
    assert not refused["ok"] and "action-board" in refused["error"] and "line 5" in refused["error"]
    assert Path(first["path"]).read_text() == "# First\n"


def test_custom_template_review_bound_to_bytes_and_project():
    doc = page("Template review")
    scope = dict(project_id=doc["project_id"])
    draft = {**scope, "kind": "templates", "slug": "proposal"}
    args = dict(section="plans", template="proposal", title="Ideas", **scope)
    first = ok("project_doc_write", **draft, content="# {{title}}\n")
    assert not invoke("project_page_create", **args)["ok"]
    review = dict(**scope, template="proposal", sha256=first["sha256"], confirmed=True)
    assert ok("project_page_template_review", **review)["templates"][-1]["approved"]
    assert ok("project_page_create", **args)["page"]["title"] == "Ideas"
    ok("project_doc_write", **draft, content="# {{title}}\nRevised")
    assert not invoke("project_page_template_review", **review)["ok"]
    assert not invoke("project_page_create", **args)["ok"]


def test_theme_template_create_only_refuses_clobbering_a_local_file():
    project = page("Shared layouts")
    param = dict(project_id=project["project_id"], kind="templates", slug="first", create_only=True)
    first = ok("project_doc_write", **param, content="# {{title}}\n")
    assert not invoke("project_doc_write", **param, content="# Changed\n")["ok"]
    assert Path(first["path"]).read_text() == "# {{title}}\n"


def test_generated_report_uses_real_scoped_activity_and_distinct_dated_pages():
    from time import time
    here = page("Our project")["project_id"]
    there = page("Their project")["project_id"]
    now = int(time()*1000)
    for project, title in [(here, "Read the notes"), (there, "Do not include this")]:
        ok("action_item_create", item={
            "id": "action-" + project, "title": title, "egregoreProjectId": project,
            "status": "in_progress", "updatedAt": now, "createdAt": now,
        })
    first, second = [ok("project_page_create", project_id=here, section="reports", title="Today")["page"]
                     for _ in range(2)]
    assert first["path"] != second["path"]
    text = Path(first["path"]).read_text()
    assert "Read the notes" in text
    assert "Do not include this" not in text
    assert first["header"]["range"] in text and first["date"]
    for heading in ("Ongoing", "Completed", "Actions", "Reviews", "Holds", "Decisions", "Contributions", "Usage"):
        assert "## " + heading in text


def test_component_palette_only_gets_the_approved_version():
    scope = {"project_id": page("Components")["project_id"]}
    draft = dict(**scope, kind="templates", slug="component-graph")
    source = "# Path\n<Flowchart>\nOne -> Two\n</Flowchart>"
    first = ok("project_doc_write", **draft, content=source)
    review = dict(**scope, template=draft["slug"], sha256=first["sha256"], confirmed=True)
    entry = ok("project_page_template_review", **review)["templates"][-1]
    assert entry["approved_content"] == source and not entry["pending_content"]
    ok("project_doc_write", **draft, content=source + "\nChanged")
    entry = ok("project_page_templates", **scope)["templates"][-1]
    assert not entry["approved_content"] and entry["pending_content"].endswith("Changed")


def test_missing_enrollment_receipt_is_not_labeled_as_lens_baseline(monkeypatch):
    doc = _unenrolled_page("Lost enrollment receipt")
    path = Path(ok("project_doc_write", **doc, content="# First\n")["path"])
    home = path.parent.parent
    runner = nh.GitRunner(home)
    assert nh.enroll(home, digest=nh.inventory(home, runner=runner).digest, confirmed=True, runner=runner).status == "enrolled"
    original = nh._receipts
    monkeypatch.setattr(nh, "_receipts", lambda repo: [r for r in original(repo) if r["kind"] != "enrollment"])
    entry, = ok("project_page_history", **doc)["entries"]
    assert not entry["recorded_by_lens"]
    assert entry["source"] == "outside_commit" and entry["writer_kind"] == "claimed"


def test_linked_reports_are_scoped_to_exact_source_and_same_named_files(tmp_path, monkeypatch):
    from lens.domains.projects import docs
    project = page("Several sources")["project_id"]
    unrelated = page("Unrelated")["project_id"]
    roots = [tmp_path / "one", tmp_path / "two"]
    outside = tmp_path / "outside.md"
    outside.write_text("# Private")
    for root in roots:
        folder = root / ".impeccable" / "critique"
        folder.mkdir(parents=True)
        (folder / "weekly.md").write_text("# Weekly " + root.name)
        (folder / "alias.md").symlink_to(outside)
    linked = {project: roots[:], unrelated: []}
    monkeypatch.setattr(docs, "_project_attached_repo_paths", linked.get)
    first, second = ok("project_docs_list", project_id=project, kind="reports")["docs"]
    assert first["slug"] != second["slug"]
    hits = ok("project_docs_search", project_id=project, query="Weekly")["results"]
    assert {hit["slug"] for hit in hits} == {first["slug"], second["slug"]}
    assert not ok("project_docs_search", project_id=project, query="Private")["results"]
    for report in first, second:
        args = dict(project_id=project, kind="reports", slug=report["slug"])
        assert ok("project_doc_read", **args)["path"] == report["path"]
        assert not invoke("project_doc_read", **{**args, "project_id": unrelated})["ok"]
        assert not invoke("project_doc_write", **args, content="# Shadow")["ok"]
    linked[project].remove(Path(first["path"]).parents[2])
    assert not invoke("project_doc_read", project_id=project, kind="reports", slug=first["slug"])["ok"]


def test_previous_mark_does_not_hash_a_path_replaced_by_a_link(tmp_path):
    doc = page("Read markers")
    current = ok("project_doc_write", **doc, content="# Old")
    ok("project_page_mark_read", project_id=doc["project_id"], path=current["path"])
    path = Path(current["path"])
    path.unlink()
    other = tmp_path / "unrelated.md"
    other.write_text("# Other")
    path.symlink_to(other)
    assert not ok("project_page_reads", project_id=doc["project_id"])["reads"]


def test_promoted_reports_cannot_skip_validation():
    scope = {"project_id": page("Report gate")["project_id"]}
    draft = ok("project_doc_write", **scope, kind="inbox", slug="new", content="---\ntemplate: plan\n---\n# Test")
    assert not invoke("project_doc_promote", **scope, slug="new", target_kind="reports")["ok"]
    assert Path(draft["path"]).is_file()


def test_template_must_have_a_selectable_identifier_and_size():
    scope = dict(project_id=page("Shared theme")["project_id"], kind="templates", create_only=True)
    for slug, content in [("a" * 65, "# Title"), ("valid", "# Title\n" + "a" * (256 * 1024))]:
        assert not invoke("project_doc_write", **scope, slug=slug, content=content)["ok"]


def test_saving_history_does_not_block_the_ipc_loop(monkeypatch):
    import asyncio
    from contextlib import contextmanager
    from lens.domains.projects import page_history
    doc = page("Background saves")
    calls = []

    @contextmanager
    def capture(*args, **kwargs):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            calls.append("worker")
        else:
            calls.append("loop")
        yield

    monkeypatch.setattr(page_history, "saving", capture)
    ok("project_doc_write", **doc, content="# Edited")
    ok("project_page_create", project_id=doc["project_id"], section="documents", title="New")
    assert calls == ["worker", "worker"]


def test_section_setup_does_not_follow_a_redirected_project_home(tmp_path):
    from lens.domains.projects._helpers import _project_internal_workspace_dir
    project = page("Folder reassigned")["project_id"]
    original = _project_internal_workspace_dir(project)
    original.rename(original.with_name(original.name + "-saved"))
    other = tmp_path / "other"
    other.mkdir()
    original.symlink_to(other, target_is_directory=True)
    assert not invoke("project_sections_read", project_id=project)["ok"]
    assert not list(other.iterdir())


def test_history_reuses_log_until_tip_changes(monkeypatch):
    doc = _unenrolled_page("Cached history")
    path = Path(ok("project_doc_write", **doc, content="# Weekly\n\nFirst\n")["path"])
    home = path.parent.parent
    runner = nh.GitRunner(home)
    enrollment = nh.enroll(home, digest=nh.inventory(home, runner=runner).digest, confirmed=True, runner=runner)
    assert enrollment.status == "enrolled"
    logs = []
    run = nh.GitRunner.run

    def count_log(self, *args, **kwargs):
        if nh._LOG_FORMAT in args:
            logs.append(args)
        return run(self, *args, **kwargs)

    monkeypatch.setattr(nh.GitRunner, "run", count_log)
    first = ok("project_page_history", **doc)
    assert first["state"] == "ok"
    assert ok("project_page_history", **doc) == first
    assert len(logs) == 1
    ok("project_doc_write", **doc, content="# Weekly\n\nSecond\n", author="Steward")
    assert ok("project_page_history", **doc)["entries"][0]["commit"] != enrollment.baseline_commit
    assert len(logs) == 2


def test_listing_plans_reads_one_kind_and_preserves_explicit_index(monkeypatch):
    from lens.domains.projects import docs
    doc = {**page("Read plans once"), "kind": "plans"}
    path = Path(ok("project_doc_write", **doc, content="# First\n")["path"])
    generated = path.parent / ".index.json"
    previous = generated.read_bytes()
    calls = []
    summaries = docs._project_doc_summaries

    def counted(project_id, kind):
        calls.append(kind)
        return summaries(project_id, kind)

    monkeypatch.setattr(docs, "_project_doc_summaries", counted)
    assert ok("project_docs_list", project_id=doc["project_id"], kind="plans")["docs"]
    assert calls == ["plans"]
    assert generated.read_bytes() == previous
    calls.clear()
    assert ok("project_doc_index", project_id=doc["project_id"])["plans"]
    assert sorted(calls) == ["docs", "plans", "reports"]


def test_files_save_hook_captures_local_user_commit_and_retries_when_locked():
    from lens.domains.workspace.service import WorkspaceService

    WorkspaceService()
    doc = _unenrolled_page("Files hook-up")
    scope = {"project_id": doc["project_id"]}
    created = ok("project_doc_write", **doc, content="# Weekly\n\nBaseline\n")
    path = Path(created["path"])
    home = path.parent.parent

    # Enroll project explicitly
    inv = ok("project_page_inventory", **scope)
    assert ok("project_page_enroll", **scope, digest=inv["digest"], confirmed=True)["status"] == "enrolled"
    state = ok("project_page_state", **scope)
    assert state["repository"] == "lens" and state["head_branch"] == "main" and state["index_locked"] is False

    # Save through Files (read_workspace_file -> begin_file_edit -> save_file_edit)
    assert _bridge("workspace.read_workspace_file", {"path": str(path), "visit_id": "v-files-1"})["ok"]
    grant = _bridge("workspace.begin_file_edit", {"path": str(path), "visit_id": "v-files-1"})
    assert grant["ok"] and grant["result"]["editable"], grant
    saved = _bridge("workspace.save_file_edit", {
        "grant_id": grant["result"]["grant_id"],
        "path": str(path),
        "content": "# Weekly\n\nEdited in Files\n",
        "action_id": "files-edit-1",
        "confirmed": True,
        "visit_id": "v-files-1",
    })
    assert saved["ok"] and saved["result"]["status"] == "saved", saved
    assert path.read_text(encoding="utf-8") == "# Weekly\n\nEdited in Files\n"

    hist = ok("project_page_history", **doc)
    assert hist["state"] == "ok" and len(hist["entries"]) == 2
    latest = hist["entries"][0]
    assert latest["recorded_by_lens"] is True
    assert latest["source"] == "save"
    assert latest["writer_kind"] == "local_user"
    diff = ok("project_page_diff", **doc, commit=latest["commit"])
    assert "-Baseline\n+Edited in Files" in diff["text"]

    # When git index.lock is held, Files save still succeeds and queues pending history
    lock = home / ".git" / "index.lock"
    lock.write_bytes(b"busy")
    assert _bridge("workspace.read_workspace_file", {"path": str(path), "visit_id": "v-files-2"})["ok"]
    grant2 = _bridge("workspace.begin_file_edit", {"path": str(path), "visit_id": "v-files-2"})
    assert grant2["ok"] and grant2["result"]["editable"], grant2
    saved2 = _bridge("workspace.save_file_edit", {
        "grant_id": grant2["result"]["grant_id"],
        "path": str(path),
        "content": "# Weekly\n\nSaved while locked\n",
        "action_id": "files-edit-2",
        "confirmed": True,
        "visit_id": "v-files-2",
    })
    assert saved2["ok"] and saved2["result"]["status"] == "saved", saved2
    assert path.read_text(encoding="utf-8") == "# Weekly\n\nSaved while locked\n"
    assert ok("project_page_state", **scope)["index_locked"] is True
    hist_locked = ok("project_page_history", **doc)
    assert len(hist_locked["pending"]) == 1 and hist_locked["pending"][0]["state"] == "pending"

    # Once the person removes the lock, explicit capture_pending records the queued save
    lock.unlink()
    retried = ok("project_page_capture_pending", **scope)
    assert [o["state"] for o in retried["outcomes"]] == ["recorded"]
    hist_after = ok("project_page_history", **doc)
    assert hist_after["pending"] == [] and len(hist_after["entries"]) == 3
    assert hist_after["entries"][0]["writer_kind"] == "local_user"
    diff2 = ok("project_page_diff", **doc, commit=hist_after["entries"][0]["commit"])
    assert "-Edited in Files\n+Saved while locked" in diff2["text"]


def test_finish_partial_wire_command_requires_confirmation():
    from lens.domains.projects.tests import nerve_history_fixtures as fx

    doc = _unenrolled_page("Finish partial wire")
    scope = {"project_id": doc["project_id"]}
    created = ok("project_doc_write", **doc, content="# Weekly\n\nV1\n")
    home = Path(created["path"]).parent.parent
    inv = ok("project_page_inventory", **scope)
    assert ok("project_page_enroll", **scope, digest=inv["digest"], confirmed=True)["status"] == "enrolled"

    runner = nh.GitRunner(home)
    base = nh.save_base(home, "docs/weekly.md", runner=runner)
    crashing = fx.crash_after(runner, "update-ref")
    try:
        nh.capture_save(
            home, "docs/weekly.md", b"# Weekly\n\nV2\n",
            action_id="act-wire-partial", saved_at_ms=1700000000000,
            writer=nh.Writer("local_user"), base=base, runner=crashing,
        )
    except fx.SimulatedCrash:
        pass
    (home / ".git" / "index.lock").unlink()

    assert ok("project_page_history", **doc)["pending"][0]["state"] == "partial"
    assert ok("project_page_finish_partial", **scope, action_id="act-wire-partial", confirmed=False)["state"] == "partial"
    done = ok("project_page_finish_partial", **scope, action_id="act-wire-partial", confirmed=True)
    assert done["state"] == "recorded" and done["commit"]
    assert ok("project_page_history", **doc)["pending"] == []
