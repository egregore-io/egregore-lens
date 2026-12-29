"""Exercise release command processes through a real temporary Lens socket and store."""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import tempfile
from pathlib import Path

import pytest
import pytest_asyncio

from lens import appspace, cli
from lens.domains.board.service import BoardService
from lens.domains.comments.reply_ingress import ReplyIngress
from lens.domains.comments.service import CommentsService
from lens.domains.projects import _helpers, ticket_search_index
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests import board_lane_support
from lens.runtime.command import dispatch
from lens.stores import scaffold_cache


@pytest_asyncio.fixture
async def run(monkeypatch, nexus_cli_identity):
    # Keep the pathname below AF_UNIX's limit even on long pytest build paths.
    with tempfile.TemporaryDirectory(dir="/tmp") as temp:
        home = Path(temp)
        db = home / "ui-cache.sqlite3"
        monkeypatch.setenv("LENS_DATA_HOME", temp)
        monkeypatch.setenv("LENS_BOARD_SCHEDULER_DISABLED", "1")
        monkeypatch.setenv("LENS_TICKET_SEARCH_DISABLE_VECTOR", "1")
        monkeypatch.setenv("LENS_DEDUPE_DISABLE_VECTOR", "1")
        monkeypatch.setenv("LENS_PYTHON", sys.executable)
        for key in ("NEXUS_PROJECT", "LENS_PROJECT_ID", "LENS_PROJECT"):
            monkeypatch.delenv(key, raising=False)
        monkeypatch.delenv("LENS_CDP_URL", raising=False)
        monkeypatch.setattr(scaffold_cache, "UI_CACHE_DB_PATH", db)
        monkeypatch.setattr(appspace, "LENS_DATA_HOME", home)
        monkeypatch.setattr(appspace, "CACHE_ROOT", home / "cache")
        monkeypatch.setattr(_helpers, "LENS_DATA_HOME", home)
        ticket_search_index.reset_index_state()
        board_lane_support.attach(db)
        ProjectsService()
        CommentsService()
        BoardService()
        ingress = ReplyIngress(app_handle=None)
        try:
            status = await ingress.start()
            assert status.state == "listening", status.reason
            for project in ("Desk", "Tools"):
                await dispatch("projects.create_project", {"name": project}, None)

            async def invoke(*argv, stdin="", refused=False, ticket=True, notice=None):
                args = ["projects", "ticket", *argv] if ticket else list(argv)
                launcher = Path(__file__).resolve().parents[6] / "scripts" / "lens-cmd"
                proc = await asyncio.create_subprocess_exec(
                    str(launcher),
                    *args,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                out, err = await asyncio.wait_for(
                    proc.communicate(stdin.encode()), timeout=35
                )
                output, error = out.decode().strip(), err.decode().strip()
                assert "Traceback" not in error, (args, error)
                assert (proc.returncode != 0) == refused, (args, output, error)
                if refused:
                    assert error
                    return error
                if notice is not None:
                    assert notice in error
                return output

            yield invoke
        finally:
            await ingress.stop()
            ticket_search_index.reset_index_state()
            board_lane_support.detach()


@pytest.mark.asyncio
async def test_message_reaches_disposable_inbox(run):
    result = await run(
        "msg", "reader", "--topic", "Release", "-m", "Ready for review", ticket=False
    )
    assert json.loads(result)["delivered"] == "inbox"
    assert "Ready for review" in await run("inbox", "list", "reader", ticket=False)


@pytest.mark.asyncio
async def test_create_rejects_empty_or_unknown_fields(run):
    for project in (None, "", "  ", "Deskx"):
        options = [] if project is None else ["--project", project]
        error = await run(
            "create",
            "--title",
            "Relay",
            "--type",
            "feature",
            *options,
            stdin="Route safely",
            refused=True,
        )
        assert "project" in error.lower()
        assert "Desk" in error
    for title, kind in ((" ", "feature"), ("Relay", "  "), ("Relay", None)):
        options = [] if kind is None else ["--type", kind]
        await run(
            "create",
            "--title",
            title,
            "--project",
            "Desk",
            *options,
            stdin="Route safely",
            refused=True,
        )
    assert not json.loads(await run("list", "--all", "--json"))["items"]


@pytest.mark.asyncio
async def test_done_filter_includes_completed_tickets(run, monkeypatch):
    monkeypatch.setenv("LENS_PROJECT", "Desk")
    result = await run(
        "create",
        "--title",
        "Release",
        "--type",
        "feature",
        stdin="Ship when tests pass",
        notice="Project: Desk",
    )
    ref = re.search(r"T-\d+", result).group()
    await run("status", ref, "done")
    assert [
        item["ref"]
        for item in json.loads(await run("list", "--status", "done", "--json"))["items"]
    ] == [ref]


async def _create(run, title, *args):
    result = await run(
        "create",
        "--title",
        title,
        "--type",
        "feature",
        "--project",
        "Desk",
        *args,
        stdin=f"Implement {title.lower()} for active clients",
    )
    match = re.search(r"\bT-\d+\b", result)
    assert match, result
    return match.group()


async def _read(run, ref):
    result = json.loads(await run("show", ref, "--json"))
    assert result["ref"] == ref
    return result


@pytest.mark.asyncio
async def test_ticket_lifecycle_and_search(run):
    ref = await _create(run, "Telemetry exporter")
    await run("title", ref, "Database telemetry")
    await run("describe", ref, stdin="Collect database samples")
    await run("update", ref, "Exporter configured")
    await run("assign", ref, "builder")
    await run("label", "add", ref, "metrics")
    item = await _read(run, ref)
    assert item["title"] == "Database telemetry"
    assert item["description"] == "Collect database samples"
    assert item["assignee"]["id"] == "builder"
    assert "metrics" in item["labels"]
    assert "Exporter configured" in {row["body"] for row in item["updates"]}
    await run("label", "remove", ref, "metrics")
    assert "metrics" not in (await _read(run, ref))["labels"]
    await run("search", "--rebuild")
    matches = json.loads(await run("search", "telemetry", "--json"))["matches"]
    assert ref in {row["ref"] for row in matches}
    assert "matches" in json.loads(await run("check-duplicates", "Database telemetry"))
    assert json.loads(await run("dedupe-sweep", "--dry-run"))
    await run("archive", ref, "--reason", "Consolidated reports")
    assert ref in {
        item["ref"]
        for item in json.loads(await run("list", "--archived", "--json"))["items"]
    }
    await run("restore", ref)
    assert ref in {
        item["ref"] for item in json.loads(await run("list", "--json"))["items"]
    }


@pytest.mark.asyncio
async def test_work_links_and_ticket_links(run, tmp_path):
    source = await _create(run, "Rendering performance")
    target = await _create(run, "Timezone handling")
    assert json.loads(await run("link", source, "relates_to", target))
    branch = "fix/rendering"
    await run("link-work", source, "branch", branch)
    await run("link-work", source, "worktree", str(tmp_path))
    links = json.loads(await run("show", source, "--json", "--links"))["workLinks"]
    assert {("branch", branch), ("worktree", str(tmp_path))} <= {
        (link["toType"], link["toRef"]) for link in links
    }
    assert json.loads(await run("reattribute", branch, target, "--from", source))["ok"]
    records = tmp_path / "empty-recordings"
    records.mkdir()
    assert json.loads(
        await run("backfill-git-work", "--dry-run", "--recordings-dir", str(records))
    )["ok"]


@pytest.mark.asyncio
async def test_project_change_and_subtask_inheritance(run):
    ref = await _create(run, "Study indexing")
    original = await _read(run, ref)
    await run("project", ref, "Tools")
    parent = await _read(run, ref)
    assert (
        parent["egregoreProjectId"]
        and parent["egregoreProjectId"] != original["egregoreProjectId"]
    )
    result = await run(
        "create",
        "--title",
        "Benchmark reads",
        "--type",
        "research",
        "--parent",
        ref,
        stdin="Measure read throughput",
        notice="Inherited project: Tools",
    )
    child_ref = re.search(r"\bT-\d+\b", result).group()
    child = await _read(run, child_ref)
    assert child["egregoreProjectId"] == parent["egregoreProjectId"]
    assert child["parent_id"] == parent["id"]
    await run(
        "create",
        "--title",
        "Nested",
        "--type",
        "issue",
        "--parent",
        child_ref,
        stdin="Nested child",
        refused=True,
    )
    await run(
        "create",
        "--title",
        "Conflict",
        "--type",
        "issue",
        "--parent",
        ref,
        "--project",
        "Desk",
        stdin="Other project",
        refused=True,
    )


@pytest.mark.asyncio
async def test_completion_and_independent_review(run, monkeypatch, tmp_path):
    # Only the external Nexus roster is synthetic. The socket peer, identity
    # checks, guarded commands, review records and projections all run in Lens.
    doctor = tmp_path / "nexus"

    def roster(agent):
        report = json.dumps(
            {
                "agents": [
                    {
                        "agentId": agent,
                        "registryActive": True,
                        "observedPidAlive": True,
                        "registryOsPid": os.getpid(),
                    }
                ]
            }
        )
        doctor.write_text(
            "#!/bin/sh\n[ \"$*\" = 'agents doctor --json' ] || exit 2\necho '"
            + report
            + "'\n"
        )
        doctor.chmod(0o700)

    roster("builder")
    from lens.domains.projects import ticket_caller

    monkeypatch.setattr(ticket_caller, "_running_nexus", lambda: str(doctor))
    monkeypatch.setenv("LENS_DONE_CHECK_KEY", os.urandom(32).hex())
    ref = await _create(
        run, "Review workflow", "--assignee", "builder", "--status", "in_progress"
    )
    req = "check"
    ask = json.loads(
        await run(
            "nudge",
            ref,
            "--request",
            req,
            "--assignee",
            "builder",
            "--note",
            "Confirm completion",
        )
    )
    assert ask["allowed"] == ["yes", "no"]
    claim = json.loads(
        await run("done-check", ref, "yes", "--reviewer", "reviewer", "--request", req)
    )
    assert claim["status"] == "in_review"
    await run("review", ref, "pass", "--round", claim["roundRef"], refused=True)
    roster("reviewer")
    receipt = json.loads(
        await run(
            "review",
            ref,
            "reject",
            "--round",
            claim["roundRef"],
            "--note",
            "Missing proof",
        )
    )
    assert receipt["status"] == "in_progress"
    item = await _read(run, ref)
    assert item["status"] == "in_progress"
    assert [row["action"] for row in item["doneCheck"]["events"]] == [
        "ask",
        "yes",
        "reject",
    ]


@pytest.mark.asyncio
async def test_raw_socket_cannot_bypass_ticket_create_requirements(run):
    client = cli.UnixSocketBoardClient(appspace.LENS_DATA_HOME)
    for project, title, kind, reason in (
        ("", "Work", "bug", "Desk"),
        ("   ", "Work", "bug", "Desk"),
        ("Deskx", "Work", "bug", "Desk"),
        ("Desk", " ", "feature", "title"),
        ("Desk", "Work", None, "type"),
        ("Desk", "Work", "  ", "type"),
        ("Desk", "Work", "unsupported", "type"),
    ):
        item = {
            "id": "",
            "title": title,
            "egregoreProjectId": project,
            "createdAt": 1,
            "updatedAt": 1,
            "metadata": {"ticketType": kind} if kind is not None else {},
        }
        with pytest.raises(cli.CliError) as caught:
            await asyncio.to_thread(
                client._call, "projects.action_item_create", {"item": item}
            )
        assert reason.casefold() in str(caught.value).casefold()
    assert json.loads(await run("list", "--all", "--json"))["total"] == 0


@pytest.mark.asyncio
async def test_release_launchers_use_selected_profile_and_warn_on_override(
    run, tmp_path, monkeypatch
):
    home = Path(os.environ["LENS_DATA_HOME"])
    state = tmp_path / "state"
    config = state / "lens-lane-tools"
    config.mkdir(parents=True)
    (config / "data-home").symlink_to(home, target_is_directory=True)
    monkeypatch.setenv("XDG_STATE_HOME", str(state))
    monkeypatch.delenv("LENS_DATA_HOME")
    monkeypatch.delenv("EGREGORE_LENS_DATA_HOME", raising=False)
    scripts = Path(__file__).resolve().parents[6] / "scripts"
    for command in ("lens", "lens-cmd", "lens-cli"):
        link = tmp_path / command
        link.symlink_to(scripts / ("lens-cmd" if command == "lens" else command))
        help_proc = await asyncio.create_subprocess_exec(
            str(link), "task-board", "--help", stdout=asyncio.subprocess.PIPE
        )
        help_text, _ = await help_proc.communicate()
        assert help_proc.returncode == 0
        assert b"usage: lens-cmd task-board" in help_text
        assert b"lens-cmd projects ticket" in help_text
        proc = await asyncio.create_subprocess_exec(
            str(link),
            "projects",
            "ticket",
            "list",
            "--json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await proc.communicate()
        assert proc.returncode == 0, err
        assert json.loads(out)["total"] == 0
    other = tmp_path / "different"
    monkeypatch.setenv("LENS_DATA_HOME", str(other))
    error = await run("list", refused=True)
    assert error.startswith("lens-cmd:")
    assert str(other) in error and str(home) in error


@pytest.mark.asyncio
async def test_search_only_returns_projects_proven_for_the_socket_peer(run, monkeypatch):
    from lens.domains.projects import ticket_caller

    ref = await _create(run, "Coral exporter")
    await run("assign", ref, "a_s_sender")
    ticket = await _read(run, ref)
    project = ticket["egregoreProjectId"]
    home = _helpers._project_internal_workspace_dir(project)
    for folder in ("docs", "mockups"):
        (home / folder).mkdir(parents=True, exist_ok=True)
    (home / "docs/reef.md").write_text("# Reef\nCoral notes")
    (home / "mockups/design.html").write_text("<main>Coral design</main>")
    (home / "unshared.md").write_text("Coral unshared")
    (home / "docs/linked.md").symlink_to(home / "unshared.md")
    await dispatch("projects.action_decision_create", {
        "project_id": project, "title": "Coral decision",
    }, None)
    with scaffold_cache._connect_ui_cache_db() as conn:
        conn.execute("""INSERT INTO comment_threads
            (id, ref_number, subject_kind, subject_version, subject_key, subject_json, project_id, state, created_at)
            VALUES ('thread', 1, 'task', 1, ?, '{}', ?, 'open', 1)""", (ticket["id"], project))
        conn.execute("""INSERT INTO comment_entries
            (id, thread_id, number, kind, author_type, author_id, author_label, source, body, created_at)
            VALUES ('entry', 'thread', 1, 'note', 'user', 'operator', 'User', 'local_user', 'Coral comment', 1)""")
        conn.commit()
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    hidden = await run("create", "--title", "Coral unshared", "--project", "Tools",
                       "--type", "feature", stdin="Coral private notes")
    other = (await _read(run, re.search(r"T-\d+", hidden).group()))["egregoreProjectId"]
    remote = "http://127.0.0.1:4100"
    await add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
        project_id=other, source=remote, kind="nexus-agent", target_id="a_s_sender",
    ), None)

    async def roster(method, body, handle):
        if method == "nexus.status":
            return {"connected": True, "gatewayUrl": remote}
        if method == "nexus.members":
            return {"members": [{"agentId": "a_s_sender", "name": "Sender"}]}
        return await dispatch(method, body, handle)

    monkeypatch.setattr("lens.runtime.command.dispatch", roster)
    from lens.domains.projects import search
    original = search.search_for_peer

    async def with_handle(pid, args, app_handle):
        return await original(pid, args, object())

    monkeypatch.setattr(search, "search_for_peer", with_handle)
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_sender", "agent"))
    result = json.loads(await run("search", "coral", "--json", ticket=False))
    links = {hit["kind"]: hit["link"] for hit in result["matches"]}
    assert set(links) == {"ticket", "page", "decision", "mockup", "comment"}
    assert links["ticket"].endswith("/" + ref)
    assert links["page"] == f"lens://project/{project}/docs/reef"
    assert all(hit["projectId"] == project for hit in result["matches"])
    assert "unshared" not in json.dumps(result).lower()
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_other", "agent"))
    await run("search", "coral", "--json", ticket=False, refused=True)
