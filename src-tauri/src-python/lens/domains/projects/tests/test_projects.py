"""Tests for the projects domain."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

import pytest

from lens.domains.projects._helpers import (
    _json_object,
    _normalize_project_name,
    _project_ms,
    _validate_project_id,
)
from lens.domains.projects.dashboards import _normalize_dashboard_layout_content
from lens.domains.projects.docs import (
    _checklist_counts,
    _document_header,
    _frontmatter_values,
    _project_doc_summary,
    _project_doc_title,
    _project_doc_wikilinks,
    _slugify_project_doc_slug,
    _split_frontmatter,
)
from lens.domains.projects.git import _parse_project_git_status_z
from lens.domains.projects.plan_comments import _comment_round
from lens.runtime.command import _REGISTRY


# ---------------------------------------------------------------------------
# 1. ProjectsService registers expected wire names
# ---------------------------------------------------------------------------

def test_service_registers_wire_names():
    from lens.domains.projects.service import ProjectsService
    ProjectsService()
    expected = {
        "projects.project_docs_list",
        "projects.project_doc_read",
        "projects.project_doc_write",
        "projects.project_doc_promote",
        "projects.project_doc_index",
        "projects.project_dashboard_layout_read",
        "projects.project_dashboard_layout_write",
        "projects.project_git_changes",
        "projects.plan_comments_get",
        "projects.plan_comments_add",
        "projects.plan_comments_reply",
        "projects.plan_comments_resolve",
        "projects.open_project_workspace",
    }
    assert expected <= set(_REGISTRY)


# ---------------------------------------------------------------------------
# 2. _validate_project_id
# ---------------------------------------------------------------------------

def test_validate_project_id_accepts_valid():
    assert _validate_project_id("my-project") == "my-project"
    assert _validate_project_id("abc123") == "abc123"
    assert _validate_project_id("A_B-C") == "A_B-C"


def test_validate_project_id_rejects_empty():
    with pytest.raises(RuntimeError, match="invalid project id"):
        _validate_project_id("")


def test_validate_project_id_rejects_bad_chars():
    with pytest.raises(RuntimeError, match="invalid project id"):
        _validate_project_id("my project")  # space not allowed

    with pytest.raises(RuntimeError, match="invalid project id"):
        _validate_project_id("my/project")  # slash not allowed


def test_validate_project_id_rejects_start_with_dash():
    with pytest.raises(RuntimeError, match="invalid project id"):
        _validate_project_id("-bad")


# ---------------------------------------------------------------------------
# 3. _slugify_project_doc_slug
# ---------------------------------------------------------------------------

def test_slugify_strips_md_extension():
    assert _slugify_project_doc_slug("my-plan.md") == "my-plan"


def test_slugify_lowercases_and_collapses():
    assert _slugify_project_doc_slug("My  Plan") == "my-plan"


def test_slugify_max_120():
    long = "a" * 200
    result = _slugify_project_doc_slug(long)
    assert len(result) <= 120


def test_slugify_raises_on_empty():
    with pytest.raises(RuntimeError, match="slug cannot be empty"):
        _slugify_project_doc_slug("")


def test_slugify_strips_trailing_dashes():
    result = _slugify_project_doc_slug("a" * 119 + "!")
    assert not result.endswith("-")


# ---------------------------------------------------------------------------
# 4. _json_object
# ---------------------------------------------------------------------------

def test_json_object_dict_passthrough():
    assert _json_object({"a": 1}) == {"a": 1}


def test_json_object_parses_string():
    assert _json_object('{"x": 2}') == {"x": 2}


def test_json_object_empty_string():
    assert _json_object("") == {}


def test_json_object_non_dict_json():
    # JSON array → not a dict → empty
    assert _json_object("[1, 2, 3]") == {}


def test_json_object_invalid_json():
    assert _json_object("not json") == {}


def test_json_object_none():
    assert _json_object(None) == {}


# ---------------------------------------------------------------------------
# 5. _project_ms
# ---------------------------------------------------------------------------

def test_project_ms_converts_float():
    assert _project_ms(1.5) == 1500


def test_project_ms_none():
    assert _project_ms(None) == 0


def test_project_ms_string():
    assert _project_ms("2.0") == 2000


def test_project_ms_invalid():
    assert _project_ms("nope") == 0


# ---------------------------------------------------------------------------
# 6. _split_frontmatter
# ---------------------------------------------------------------------------

def test_split_frontmatter_parses():
    content = "---\nstatus: active\nimportance: high\n---\n# Title\nBody here."
    meta, body = _split_frontmatter(content)
    assert meta["status"] == "active"
    assert meta["importance"] == "high"
    assert "# Title" in body


def test_split_frontmatter_no_frontmatter():
    content = "# Hello\nWorld"
    meta, body = _split_frontmatter(content)
    assert meta == {}
    assert body == content


def test_split_frontmatter_ignores_unknown_keys():
    content = "---\nunknown_key: foo\nstatus: draft\n---\nbody"
    meta, body = _split_frontmatter(content)
    assert "unknown_key" not in meta
    assert meta["status"] == "draft"


def test_split_frontmatter_unclosed():
    content = "---\nstatus: active\n"
    meta, body = _split_frontmatter(content)
    assert meta == {}


# ---------------------------------------------------------------------------
# 7. _frontmatter_values
# ---------------------------------------------------------------------------

def test_frontmatter_values_all_keys():
    content = "---\nstatus: draft\nowner: alice\ncategory: feature\nrepo: myrepo\n---\nbody"
    values = _frontmatter_values(content)
    assert values["status"] == "draft"
    assert values["owner"] == "alice"
    assert values["category"] == "feature"
    assert values["repo"] == "myrepo"


def test_frontmatter_values_no_frontmatter():
    assert _frontmatter_values("# Hello") == {}


def test_frontmatter_values_strips_quotes():
    content = '---\nstatus: "active"\n---\nbody'
    values = _frontmatter_values(content)
    assert values["status"] == "active"


CONTROL_CENTER_HEADER = """---
status: draft
importance: critical
category: workbench
repo: egregore-lens
owner: triager
date: 2026-11-23
depends_on: []
related: [T-119, T-115, T-114]
supersedes: "wiki-panel"
topic:
  - projects
  - documents
---

# Control Center

- [x] Combine the three audit reports
- [ ] Turn the gap list into phases
* [X] Rename
- [] not a box
```md
- [ ] a box inside a code fence is an example, not a task
```
"""


def test_document_header_keeps_every_key_in_order_with_lists():
    header = _document_header(CONTROL_CENTER_HEADER)
    assert list(header) == [
        "status", "importance", "category", "repo", "owner", "date",
        "depends_on", "related", "supersedes", "topic",
    ]
    assert header["date"] == "2026-11-23"
    assert header["depends_on"] == []
    assert header["related"] == ["T-119", "T-115", "T-114"]
    # An unknown key is kept as written, never rejected.
    assert header["supersedes"] == "wiki-panel"
    assert header["topic"] == ["projects", "documents"]


def test_document_header_without_a_block_is_empty():
    assert _document_header("# Just a title\n") == {}
    assert _document_header("---\nstatus: draft\nno closing line") == {}


def test_checklist_counts_ticked_and_total_outside_code_fences():
    assert _checklist_counts(CONTROL_CENTER_HEADER) == (2, 3)
    assert _checklist_counts("No tasks here.") == (0, 0)


def test_project_doc_summary_reads_date_depends_on_related_header_and_progress(tmp_path):
    path = tmp_path / "control-center.md"
    path.write_text(CONTROL_CENTER_HEADER.replace("depends_on: []", "depends_on: [01-nerve-center]"), encoding="utf-8")
    summary = _project_doc_summary("project-1", "docs", path)
    assert (summary.status, summary.importance, summary.owner) == ("draft", "critical", "triager")
    assert summary.date == "2026-11-23"
    assert summary.depends_on == ["01-nerve-center"]
    assert summary.related == ["T-119", "T-115", "T-114"]
    assert summary.header["supersedes"] == "wiki-panel"
    assert (summary.checklist_done, summary.checklist_total) == (2, 3)


def test_project_doc_summary_extracts_lead_and_word_count(tmp_path):
    with_bottom = tmp_path / "with-bottom.md"
    with_bottom.write_text(
        "# Plan title\n\n<BottomLine>\nKeep **every** [request](https://example.test) bounded.\n</BottomLine>\n\n## Goals\n\nMore prose words here.\n",
        encoding="utf-8",
    )
    summary = _project_doc_summary("project-1", "plans", with_bottom, comments_dir=tmp_path)
    assert summary.lead == "Keep every request bounded."
    assert summary.word_count is not None and summary.word_count > 5

    plain = tmp_path / "plain.md"
    plain.write_text("# Plain title\n\nOpening summary sentence for the page.\n", encoding="utf-8")
    plain_summary = _project_doc_summary("project-1", "docs", plain)
    assert plain_summary.lead == "Opening summary sentence for the page."
    assert plain_summary.word_count is not None and plain_summary.word_count >= 7


# ---------------------------------------------------------------------------
# 8. _project_doc_title
# ---------------------------------------------------------------------------

def test_project_doc_title_from_heading():
    assert _project_doc_title("# My Plan\nsome body", "my-plan") == "My Plan"


def test_project_doc_title_fallback_to_slug():
    # Display titles come from front matter or `# `, never from the file name.
    assert _project_doc_title("some body without heading", "my-plan") == "Untitled page"


def test_project_doc_title_empty_body():
    assert _project_doc_title("", "hello-world") == "Untitled page"


def test_project_doc_title_skips_h2():
    # ## heading should NOT be used — only # or front matter title
    assert _project_doc_title("## Sub\nbody", "my-slug") == "Untitled page"


# ---------------------------------------------------------------------------
# 9. _project_doc_wikilinks
# ---------------------------------------------------------------------------

def test_project_doc_wikilinks_basic():
    content = "See [[my-plan]] and [[another-doc]]."
    links = _project_doc_wikilinks(content)
    assert "my-plan" in links
    assert "another-doc" in links


def test_project_doc_wikilinks_deduplicates():
    content = "[[foo]] and [[foo]] again"
    links = _project_doc_wikilinks(content)
    assert links.count("foo") == 1


def test_project_doc_wikilinks_none():
    assert _project_doc_wikilinks("No links here.") == []


def test_project_doc_wikilinks_with_alias():
    content = "[[my-plan|My Plan]] is here"
    links = _project_doc_wikilinks(content)
    assert "my-plan" in links


# ---------------------------------------------------------------------------
# 10. _normalize_dashboard_layout_content
# ---------------------------------------------------------------------------

def test_normalize_dashboard_layout_sets_schema():
    result = _normalize_dashboard_layout_content({})
    assert result["schema"] == "lens.projects.dashboard-layout.v1"


def test_normalize_dashboard_layout_sets_empty_layout():
    result = _normalize_dashboard_layout_content({})
    assert result["layout"] == []


def test_normalize_dashboard_layout_preserves_existing():
    result = _normalize_dashboard_layout_content({"layout": [{"id": "a"}]})
    assert result["layout"] == [{"id": "a"}]


def test_normalize_dashboard_layout_non_dict_input():
    result = _normalize_dashboard_layout_content(None)
    assert result["layout"] == []
    assert "schema" in result


def test_normalize_dashboard_layout_invalid_layout_type():
    # layout must be a list; if it's a string, reset to []
    result = _normalize_dashboard_layout_content({"layout": "bad"})
    assert result["layout"] == []


# ---------------------------------------------------------------------------
# 11. _parse_project_git_status_z
# ---------------------------------------------------------------------------

def test_parse_git_status_z_modified():
    output = " M src/foo.py\0"
    result = _parse_project_git_status_z(output)
    assert result.get("src/foo.py") == "M"


def test_parse_git_status_z_untracked():
    output = "?? src/new.py\0"
    result = _parse_project_git_status_z(output)
    assert result.get("src/new.py") == "?"


def test_parse_git_status_z_multiple():
    output = " M foo.py\0?? bar.py\0"
    result = _parse_project_git_status_z(output)
    assert "foo.py" in result
    assert "bar.py" in result


def test_parse_git_status_z_empty():
    assert _parse_project_git_status_z("") == {}


def test_parse_git_status_z_added():
    output = "A  staged.py\0"
    result = _parse_project_git_status_z(output)
    assert result.get("staged.py") == "A"


# ---------------------------------------------------------------------------
# 12. _project_plan_comments_payload (filesystem)
# ---------------------------------------------------------------------------

def test_project_plan_comments_payload_creates_empty(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    # Re-resolve LENS_DATA_HOME so the patched env is picked up
    import lens.appspace as _appspace
    original_home = _appspace.LENS_DATA_HOME
    monkeypatch.setattr(_appspace, "LENS_DATA_HOME", tmp_path)

    from lens.domains.projects import _helpers
    monkeypatch.setattr(_helpers, "LENS_DATA_HOME", tmp_path)

    # Make a minimal project dir so _project_doc_dir won't fail
    project_id = "test-proj"
    plans_dir = tmp_path / "projects" / project_id / "plans"
    plans_dir.mkdir(parents=True, exist_ok=True)
    comments_dir = plans_dir / ".comments"
    comments_dir.mkdir(exist_ok=True)

    # Patch _project_doc_dir to return our tmp plans dir directly
    from lens.domains.projects import plan_comments as pc_mod
    monkeypatch.setattr(pc_mod, "_project_doc_dir", lambda pid, kind: plans_dir)

    result = pc_mod._project_plan_comments_payload(project_id, "plans", "my-plan")
    assert result.project_id == project_id
    assert result.slug == "my-plan"
    assert result.comments == []
    assert result.open_count == 0


# ---------------------------------------------------------------------------
# 13. _comment_round
# ---------------------------------------------------------------------------

def test_comment_round_uses_body():
    assert _comment_round(3, 1) == 3


def test_comment_round_uses_fallback():
    assert _comment_round(None, 5) == 5


def test_comment_round_minimum_one():
    assert _comment_round(0, 0) == 1


def test_comment_round_negative_clamped():
    assert _comment_round(-5, -3) == 1


def test_plan_comment_notification_does_not_instruct_agent_tool_reply():
    from lens.domains.projects.plan_comments import _project_plan_comment_notification_message
    from lens.schemas import ProjectPlanComment

    message = _project_plan_comment_notification_message(
        event="created",
        kind="plans",
        project_id="p1",
        slug="roadmap",
        owner="session-1",
        comment=ProjectPlanComment(id="c1", body="please check", created_at=1, updated_at=1),
    )

    assert "plan_comment_reply" not in message
    assert "Reply with the" not in message


# ---------------------------------------------------------------------------
# 14. plan_comments round-trip (add / resolve) against temp directory
# ---------------------------------------------------------------------------

class _FakeHandle:
    pass


def _make_comment_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, defer=False) -> tuple[str, str]:
    """Set up a minimal temp filesystem for comment operations. Returns (project_id, slug)."""
    project_id = "round-trip-proj"
    slug = "my-plan"

    plans_dir = tmp_path / "projects" / project_id / "plans"
    plans_dir.mkdir(parents=True, exist_ok=True)
    comments_dir = plans_dir / ".comments"
    comments_dir.mkdir(exist_ok=True)

    # Write a minimal plan file so _project_doc_from_path works for routing
    (plans_dir / f"{slug}.md").write_text("# My Plan\n\nsome content\n", encoding="utf-8")

    from lens.domains.projects import plan_comments as pc_mod
    monkeypatch.setattr(pc_mod, "_project_doc_dir", lambda pid, kind: plans_dir)
    monkeypatch.setattr(
        "lens.domains.projects.plan_comments.emit_change",
        lambda *a, **k: None,
    )
    import lens.domains.projects.docs as docs_mod
    if defer:
        from types import SimpleNamespace

        monkeypatch.setattr(docs_mod, "_project_doc_path", lambda *args: plans_dir / f"{slug}.md")
        monkeypatch.setattr(docs_mod, "_project_doc_from_path", lambda *args: SimpleNamespace(owner="writer"))
        monkeypatch.setattr("lens.runtime.egregore_adapter.agent_factory.notify_runtime_session", lambda *a, **k: False)
    else:
        monkeypatch.setattr(pc_mod, "_route_project_plan_comment_notification", lambda *a, **k: None)
    monkeypatch.setattr(docs_mod, "_emit_project_doc_bus_fact", lambda **k: None)

    return project_id, slug


def test_plan_comment_notification_delivers_to_live_runtime(monkeypatch):
    from lens.domains.projects import plan_comments as pc_mod
    from lens.domains.projects.plan_comments import _deliver_project_plan_comment_notification
    from lens.schemas import ProjectPlanComment

    calls = []
    queued = []
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.notify_runtime_session",
        lambda session_id, message, *, source, level, app_handle=None: calls.append(
            (session_id, message, source, level)
        ) or True,
    )
    monkeypatch.setattr(
        pc_mod,
        "_enqueue_project_plan_comment_notification",
        lambda **kwargs: queued.append(kwargs),
    )

    delivered = _deliver_project_plan_comment_notification(
        project_id="p1",
        kind="plans",
        slug="roadmap",
        owner="session-1",
        event="created",
        comment=ProjectPlanComment(id="c1", body="please check", created_at=1, updated_at=1),
    )

    assert delivered is True
    assert queued == []
    assert len(calls) == 1
    assert calls[0][0] == "session-1"
    assert calls[0][2:] == ("lens.project_plan_comments", "info")
    assert "please check" in calls[0][1]


def test_plan_comment_notification_falls_back_to_pending_when_runtime_missing(monkeypatch):
    from lens.domains.projects import plan_comments as pc_mod
    from lens.domains.projects.plan_comments import _deliver_project_plan_comment_notification
    from lens.schemas import ProjectPlanComment

    queued = []
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.notify_runtime_session",
        lambda *args, **kwargs: False,
    )
    monkeypatch.setattr(
        pc_mod,
        "_enqueue_project_plan_comment_notification",
        lambda **kwargs: queued.append(kwargs),
    )

    delivered = _deliver_project_plan_comment_notification(
        project_id="p1",
        kind="plans",
        slug="roadmap",
        owner="session-1",
        event="reply",
        comment=ProjectPlanComment(id="c1", body="follow up", created_at=1, updated_at=1),
    )

    assert delivered is False
    assert len(queued) == 1
    assert queued[0]["owner"] == "session-1"
    assert queued[0]["event"] == "reply"
    assert "follow up" in queued[0]["message"]


def test_code_comment_notification_routes_to_explicit_session(monkeypatch):
    from lens.domains.projects import plan_comments as pc_mod
    from lens.domains.projects.plan_comments import _route_project_plan_comment_notification
    from lens.schemas import ProjectPlanComment, ProjectPlanCommentsResult

    calls = []
    queued = []
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.notify_runtime_session",
        lambda session_id, message, *, source, level, app_handle=None: calls.append(
            (session_id, message, source, level)
        ) or True,
    )
    monkeypatch.setattr(
        pc_mod,
        "_enqueue_project_plan_comment_notification",
        lambda **kwargs: queued.append(kwargs),
    )

    _route_project_plan_comment_notification(
        ProjectPlanCommentsResult(
            project_id="p1",
            kind="code",
            slug="src/app.py",
            path="",
            comments=[],
            open_count=0,
        ),
        ProjectPlanComment(
            id="c1",
            body="code issue",
            anchor='{"file":"src/app.py","line":12}',
            created_at=1,
            updated_at=1,
        ),
        "created",
        session_id="session-code",
    )

    assert queued == []
    assert len(calls) == 1
    assert calls[0][0] == "session-code"
    assert calls[0][2:] == ("lens.project_code_comments", "info")
    assert "code issue" in calls[0][1]
    assert "plan_comment_reply" not in calls[0][1]


def test_plan_comment_notification_delivers_via_nexus_agent_id_when_app_handle_present(monkeypatch):
    import asyncio
    from lens.domains.board import delivery as board_delivery
    from lens.domains.projects import plan_comments as pc_mod
    from lens.schemas import ProjectPlanComment

    sent = []
    runtime_calls = []

    async def fake_deliver(app_handle, recipient, message, *, priority="normal", idempotency_key):
        sent.append((app_handle, recipient, message, priority, idempotency_key))
        return "m_test"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", fake_deliver)
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.notify_runtime_session",
        lambda *a, **k: runtime_calls.append((a, k)) or False,
    )

    handle = object()
    delivered = asyncio.run(
        pc_mod._deliver_project_plan_comment_notification_async(
            project_id="p1",
            kind="plans",
            slug="one-door",
            owner="writer",
            event="created",
            comment=ProjectPlanComment(id="c9", body="check owner delivery", created_at=1, updated_at=1),
            app_handle=handle,
        )
    )
    assert delivered is True
    assert runtime_calls == []
    assert len(sent) == 1
    assert sent[0][0] is handle
    assert sent[0][1] == "writer"
    assert "check owner delivery" in sent[0][2]
    assert len(sent[0][4]) == 32


def test_plan_comment_replies_use_distinct_keys_and_stable_retry_key(tmp_path, monkeypatch):
    import asyncio
    from lens.domains.board import delivery as board_delivery
    from lens.domains.projects import docs as docs_mod, plan_comments as pc_mod
    from lens.schemas import ProjectPlanCommentAddArgs, ProjectPlanCommentReplyArgs

    project_id, slug = _make_comment_env(tmp_path, monkeypatch, defer=True)
    monkeypatch.setattr(docs_mod, "_project_doc_path", lambda pid, kind, s: tmp_path / f"{s}.md")
    monkeypatch.setattr(
        docs_mod,
        "_project_doc_from_path",
        lambda pid, kind, path: type("Doc", (), {"owner": "writer"})(),
    )

    sent = []

    async def fake_deliver(app_handle, recipient, message, *, priority="normal", idempotency_key):
        sent.append((recipient, idempotency_key, message))
        return f"m_{len(sent)}"

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", fake_deliver)
    handle = _FakeHandle()

    added = asyncio.run(
        pc_mod.plan_comments_add_impl(
            ProjectPlanCommentAddArgs(project_id=project_id, kind="plans", slug=slug, body="Initial"),
            handle,
        )
    )
    parent = added.comments[0]
    first = asyncio.run(
        pc_mod.plan_comments_reply_impl(
            ProjectPlanCommentReplyArgs(
                project_id=project_id, kind="plans", slug=slug, comment_id=parent.id, body="First reply"
            ),
            handle,
        )
    )
    first_reply_id = first.comments[0].replies[-1].id
    second = asyncio.run(
        pc_mod.plan_comments_reply_impl(
            ProjectPlanCommentReplyArgs(
                project_id=project_id, kind="plans", slug=slug, comment_id=parent.id, body="Second reply"
            ),
            handle,
        )
    )
    second_reply_id = second.comments[0].replies[-1].id

    assert len(sent) == 3
    created_key, first_key, second_key = (row[1] for row in sent)
    created_msg, first_msg, second_msg = (row[2] for row in sent)
    assert first_reply_id != second_reply_id
    assert len({created_key, first_key, second_key}) == 3
    assert "Comment: Initial" in created_msg
    assert "Reply: First reply" in first_msg
    assert first_reply_id in first_msg
    assert "Initial" not in first_msg
    assert "Second reply" not in first_msg
    assert "Reply: Second reply" in second_msg
    assert second_reply_id in second_msg
    assert "Initial" not in second_msg
    assert "First reply" not in second_msg

    # Retrying the first reply against the latest snapshot (which includes both
    # replies) produces the exact same idempotency key and message body.
    retried = asyncio.run(
        pc_mod._deliver_project_plan_comment_notification_async(
            project_id=project_id,
            kind="plans",
            slug=slug,
            owner="writer",
            event="reply",
            comment=second.comments[0],
            reply_id=first_reply_id,
            app_handle=handle,
        )
    )
    assert retried is True
    assert sent[-1][1] == first_key
    assert sent[-1][2] == first_msg

    # Code comment replies also format the resolved reply body (not parent body).
    from lens.schemas import ProjectPlanComment, ProjectPlanCommentReply
    code_msg = pc_mod._project_plan_comment_notification_message(
        event="reply",
        kind="code",
        project_id=project_id,
        slug="src/app.py",
        owner="session-code",
        comment=ProjectPlanComment(
            id="c-code",
            body="Parent code note",
            anchor='{"file":"src/app.py","line":12}',
            created_at=1,
            updated_at=2,
            replies=[
                ProjectPlanCommentReply(id="r1", body="First code reply", created_at=2),
                ProjectPlanCommentReply(id="r2", body="Second code reply", created_at=3),
            ],
        ),
        reply_id="r1",
    )
    assert "Reply id: r1." in code_msg
    assert "Reply: First code reply" in code_msg
    assert "Parent code note" not in code_msg
    assert "Second code reply" not in code_msg


@pytest.mark.parametrize("initial", [None, {}, {"notifications": None}])
def test_first_deferred_plan_comment_and_reply(tmp_path, monkeypatch, initial):
    from lens.domains.projects import plan_comments as pc

    project_id, slug = _make_comment_env(tmp_path, monkeypatch, defer=True)
    queue = pc._project_plan_comment_notifications_path(project_id)
    if initial is not None:
        queue.write_text(json.dumps(initial))
    target = dict(project_id=project_id, slug=slug)
    result = asyncio.run(pc.plan_comments_add_impl(pc.ProjectPlanCommentAddArgs(**target, body="Review"), _FakeHandle()))
    assert result.open_count == 1
    comment_id = result.comments[0].id
    reply = pc.ProjectPlanCommentReplyArgs(**target, comment_id=comment_id, body="Follow up")
    asyncio.run(pc.plan_comments_reply_impl(reply, _FakeHandle()))
    saved = pc._project_plan_comments_payload(project_id, "plans", slug)
    assert len(saved.comments) == 1
    assert [r.body for r in saved.comments[0].replies] == ["Follow up"]
    assert [(n["event"], n["comment_id"]) for n in pc._read_project_plan_comment_notifications(project_id)] == [
        ("created", comment_id), ("reply", comment_id),
    ]


def test_saved_comment_survives_notification_storage_failure(tmp_path, monkeypatch, caplog):
    from lens.domains.projects import plan_comments as pc

    project_id, slug = _make_comment_env(tmp_path, monkeypatch, defer=True)
    changes = []
    monkeypatch.setattr(pc, "emit_change", lambda handle, event, payload: changes.append(event))

    def unavailable(*args, **kwargs):
        raise OSError("queue unavailable")

    monkeypatch.setattr(pc, "_write_project_plan_comment_notifications", unavailable)
    args = pc.ProjectPlanCommentAddArgs(project_id=project_id, slug=slug, body="Review")
    result = asyncio.run(pc.plan_comments_add_impl(args, _FakeHandle()))
    assert result.open_count == 1
    assert result.comments[0].id in caplog.text
    assert changes == ["projects_changed"]


def test_plan_comment_add_round_trip(tmp_path, monkeypatch):
    from lens.domains.projects.plan_comments import (
        ProjectPlanCommentAddArgs,
        plan_comments_add_impl,
        plan_comments_get_impl,
        ProjectPlanCommentsGetArgs,
    )

    project_id, slug = _make_comment_env(tmp_path, monkeypatch)
    loop = asyncio.new_event_loop()

    add_args = ProjectPlanCommentAddArgs(
        project_id=project_id,
        kind="plans",
        slug=slug,
        body="This needs attention",
        quote="some content",
        quote_offset=None,
        anchor="",
        round=None,
        session_id=None,
    )
    result = loop.run_until_complete(plan_comments_add_impl(add_args, _FakeHandle()))
    assert result.open_count == 1
    assert result.comments[0].body == "This needs attention"
    assert result.comments[0].body == "This needs attention"

    get_args = ProjectPlanCommentsGetArgs(project_id=project_id, kind="plans", slug=slug)
    fetched = loop.run_until_complete(plan_comments_get_impl(get_args, _FakeHandle()))
    assert fetched.open_count == 1
    loop.close()


def test_plan_comment_resolve_round_trip(tmp_path, monkeypatch):
    from lens.domains.projects.plan_comments import (
        ProjectPlanCommentAddArgs,
        ProjectPlanCommentResolveArgs,
        plan_comments_add_impl,
        plan_comments_resolve_impl,
    )

    project_id, slug = _make_comment_env(tmp_path, monkeypatch)
    loop = asyncio.new_event_loop()

    add_args = ProjectPlanCommentAddArgs(
        project_id=project_id,
        kind="plans",
        slug=slug,
        body="To fix",
        quote="",
        quote_offset=None,
        anchor="",
        round=None,
        session_id=None,
    )
    added = loop.run_until_complete(plan_comments_add_impl(add_args, _FakeHandle()))
    comment_id = added.comments[0].id

    resolve_args = ProjectPlanCommentResolveArgs(
        project_id=project_id,
        kind="plans",
        slug=slug,
        comment_id=comment_id,
        resolved=True,
        round=None,
        session_id=None,
    )
    resolved = loop.run_until_complete(plan_comments_resolve_impl(resolve_args, _FakeHandle()))
    assert resolved.open_count == 0
    assert resolved.comments[0].resolved is True
    loop.close()
