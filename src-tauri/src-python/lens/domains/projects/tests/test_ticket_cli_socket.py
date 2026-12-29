"""Exercise release command processes through a real temporary Lens socket and store."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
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
async def test_message_reaches_disposable_inbox(run, monkeypatch):
    from lens.domains.projects import ticket_caller

    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_sender", "agent"))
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
    previous = await _read(run, source)
    await run("title", source, "Faster rendering")
    client = cli.UnixSocketBoardClient(appspace.LENS_DATA_HOME)
    with pytest.raises(cli.CliError):
        await asyncio.to_thread(client._call, "projects.ticket_work_link", {
            "item_id": previous["id"], "kind": "branch", "target": "fix/outdated",
            "author": "sender", "expected_project_id": previous["egregoreProjectId"],
            "expected_updated_at": previous["updatedAt"],
        })
    branch = "fix/rendering"
    await run("link-work", source, "branch", branch)
    await run("link-work", source, "worktree", str(tmp_path))
    links = json.loads(await run("show", source, "--json", "--links"))["workLinks"]
    assert all(link["toRef"] != "fix/outdated" for link in links)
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
async def test_search_only_returns_projects_proven_for_the_socket_peer(run, monkeypatch, tmp_path):
    from lens.domains.projects import ticket_caller

    ref = await _create(run, "Coral exporter")
    await run("assign", ref, "a_s_sender")
    ticket = await _read(run, ref)
    project = ticket["egregoreProjectId"]
    home = _helpers._project_internal_workspace_dir(project)
    for folder in ("docs", "mockups"):
        (home / folder).mkdir(parents=True, exist_ok=True)
    (home / "docs/reef.md").write_text("---\nstatus: active\n---\n# Reef\nCoral notes")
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
    workspace = tmp_path / "workspace"
    private = workspace / "other"
    private.mkdir(parents=True)
    (workspace / "docs").mkdir()
    (workspace / "docs/guide.md").write_text("# Guide\n\nCoral examples")
    (workspace / "reef.py").write_text("# reef\ndef coral(): pass")
    (private / "notes.md").write_text("Coral unshared")
    (workspace / "alias.md").symlink_to(private / "notes.md")
    (workspace / "alias").symlink_to(private, target_is_directory=True)
    (workspace / "binary.py").write_bytes(b"coral unshared\x00")
    (workspace / ".hidden.py").write_text("coral unshared")
    for owner, root in ((project, workspace), (other, private)):
        await dispatch("projects.link_project_folder", {"project_id": owner, "path": str(root)}, None)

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
    assert set(links) == {"ticket", "page", "decision", "mockup", "comment", "code", "document"}
    files = [(hit["file"], hit["line"]) for hit in result["matches"] if hit["kind"] in ("code", "document")]
    assert sorted(files) == [(str(workspace / "docs/guide.md"), 3), (str(workspace / "reef.py"), 2)]
    text = await run("search", "coral", ticket=False)
    assert "reef.py:2" in text and "guide.md:3" in text
    page = next(hit for hit in result["matches"] if hit["kind"] == "page")
    assert (page["file"], page["line"]) == (str(home / "docs/reef.md"), 5)
    assert links["ticket"].endswith("/" + ref)
    assert links["page"] == f"lens://project/{project}/docs/reef"
    assert all(hit["projectId"] == project for hit in result["matches"])
    assert "unshared" not in json.dumps(result).lower()
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_other", "agent"))
    await run("search", "coral", "--json", ticket=False, refused=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["agent", "operator", "script"])
async def test_published_commands_across_caller_and_service_changes(run, monkeypatch, role):
    from lens.command_registry import build_default_registry
    from lens.domains.projects import ticket_caller

    first = await _create(run, "Delivery timeout")
    second = await _create(run, "Offline settings")
    monkeypatch.setenv("LENS_PROJECT", "Desk")
    for key in ("NEXUS_SESSION_ID", "NEXUS_AGENT_ID", "NEXUS_NAME"):
        monkeypatch.delenv(key, raising=False)
    whoami = Path(os.environ["NEXUS_BIN"])
    identities = {
        "agent": dict(id="a_s_sender", agentId="a_s_sender", name="sender", tier="agent", sessionId="s_new"),
        "operator": dict(id="operator", name="operator", tier="admin", sessionId="local-operator"),
        "script": dict(id="program", name="program", tier="system", sessionId="s_program"),
    }

    def identify(pid, service):
        if role == "agent":
            return "a_s_sender", "agent"
        raise ValueError("No locally verified agent")

    monkeypatch.setattr(ticket_caller, "identify", identify)
    commands = build_default_registry().catalog()
    offline = {"tool-search", "msg ask", "proj page check"}
    guarded = {
        "msg infraction", "msg shadow-ban lift", "msg attention",
        "proj tickets done-check", "proj tickets review pass",
        "proj tickets review reject", "proj tickets review merge",
    }
    if role != "agent":
        guarded.update({"search", "msg send"})

    # This profile has no Jira connection, discussion, page, CDP or plugin
    # tools. Require the specific downstream refusal, not a parser failure.
    unavailable = {
        "proj page save": "bad_field",
        "proj page rename": "project not found",
        "proj page link-decisions": "Lens connection failed",
        "proj thread history": "TH-1 not found",
        "proj thread reply": "Unknown Action Board thread",
        "proj jira projects": "Jira is not connected",
        "proj jira sync": "Jira is not connected",
        "tasks list": "action_board__list_items",
        "tasks show": "action_board__get_item",
        "tasks create": "action_board__create_item",
        "tasks edit": "action_board__update_item",
        "tasks status done": "action_board__close_item",
        "tasks note": "action_board__comment_item",
        "tasks link": "action_board__link_item",
        "activity show": "activity__list",
        "activity change note": "activity__change_builder_note",
        "activity change list": "activity__changes_list",
        "activity change template": "activity__change_plan_template",
        "activity change add-note": "activity__change_document_add",
        "activity change approve-architecture": "activity__change_architecture_approval",
        "activity change approve-all": "activity__change_approve_all",
        **{f"activity change {verb}": f"activity__change_{verb}"
           for verb in ("explain", "verdict", "assign", "resolve")},
    }
    guarded.update(unavailable)

    # Replay a missing identity during restart and then the fresh Nexus reply.
    whoami.write_text("#!/bin/sh\nexit 1\n")
    for command in commands:
        words = shlex.split(command.example)[1:]
        if command.name not in offline:
            await run(*words, ticket=False, refused=True)
    whoami.write_text(
        '#!/bin/sh\n[ "$*" = "--json whoami" ] || exit 2\n'
        + "echo '" + json.dumps(identities[role]) + "'\n"
    )

    if role == "agent":
        with monkeypatch.context() as stale:
            stale.setenv("NEXUS_SESSION_ID", "s_previous")
            await run("update", first, "Stale note", refused=True)
        monkeypatch.setenv("NEXUS_SESSION_ID", identities[role]["sessionId"])

    # A closed profile has no listening socket. Offline commands still work.
    with monkeypatch.context() as closed:
        closed.setenv("LENS_DATA_HOME", str(whoami.parent / "closed"))
        for command in commands:
            words = shlex.split(command.example)[1:]
            output = await run(*words, ticket=False, stdin="Investigate retry scheduling",
                               refused=command.name not in offline)
            assert output, command.name

    # Exercise the installed launcher, argument translation and real host handlers.
    params = {"T-1": first, "T-2": second}
    for command in commands:
        words = [params.get(word, word) for word in shlex.split(command.example)[1:]]
        if command.name == "attention request":
            words[words.index("decision")] = "conversation"
        result = await run(*words, ticket=False, stdin="Investigate retry scheduling",
                           refused=command.name in guarded)
        if command.name in unavailable:
            assert unavailable[command.name] in result, (command.name, result)
        if command.name == "attention request":
            params["ny_1"] = json.loads(result)["item"]["id"]
        if command.name == "attention resolve":
            assert json.loads(result)["cleared"] is True
        if command.name == "msg send" and role == "agent":
            assert json.loads(result)["delivered"] == "inbox"
        if command.name == "proj tickets note":
            item = await _read(run, first)
            notes = [entry for entry in item["updates"] if entry["kind"] == "note"]
            assert [(entry["body"], entry["author"]) for entry in notes] == [
                ("Tests green on nightly.", identities[role]["id"])
            ]


@pytest.mark.asyncio
async def test_mcp_project_commands_follow_live_team_and_socket_identity(run, monkeypatch):
    from lens.domains.projects import ticket_caller
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    ref = await _create(run, "Coral exporter")
    await run("assign", ref, "a_s_sender")
    project = (await _read(run, ref))["egregoreProjectId"]
    monkeypatch.setenv("LENS_PROJECT_ID", project)
    monkeypatch.setenv("NEXUS_ROLE", "reviewer")
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_sender", "agent"))
    command = "proj tickets review pass"
    server = StdioServerParameters(command=sys.executable, args=["-P", "-m", "lens.mcp.server"],
                                    env=dict(os.environ))
    async with stdio_client(server) as streams, ClientSession(*streams) as session:
        await session.initialize()
        tools = await session.list_tools()
        assert [tool.name for tool in tools.tools] == ["search", "execute"]

        async def matches():
            result = await session.call_tool("search", {"query": command})
            assert not result.isError, result.content
            return json.loads(result.content[0].text)

        async def cli_matches():
            response = await run("tool-search", command, "--json", ticket=False)
            return json.loads(response)["results"]

        assert command not in {item["name"] for item in await matches()}
        assert await cli_matches() == await matches()
        with monkeypatch.context() as closed:
            closed.setenv("LENS_DATA_HOME", str(Path(os.environ["LENS_DATA_HOME"]) / "closed"))
            results = await cli_matches()
            assert command not in {item["name"] for item in results}
            plain = await run("tool-search", "proj tickets review pas", ticket=False)
            assert plain.strip() and command not in plain
        denied = await session.call_tool("execute", {"command": command, "params": {"ref": ref}})
        assert denied.isError and "builder" in denied.content[0].text and "reviewer" in denied.content[0].text
        result = await session.call_tool("execute", {
            "command": "proj tickets show", "params": {"ref": ref, "--json": True},
        })
        assert not result.isError and "Coral exporter" in result.content[0].text
        hidden = await session.call_tool("execute", {
            "command": "proj tickets show", "project": "Tools", "params": {"ref": ref},
        })
        assert hidden.isError and "Coral exporter" not in hidden.content[0].text
        home = _helpers._project_internal_workspace_dir(project)
        home.mkdir(parents=True, exist_ok=True)
        (home / "team-roles.json").write_text(json.dumps({"memberRoles": {"a_s_sender": "reviewer"}}))
        assert await cli_matches() == await matches()
        hit = (await matches())[0]
        assert hit["name"] == command and hit["params"][0]["required"]
        # Read the project designation again even in an existing MCP session.
        with scaffold_cache._connect_ui_cache_db() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO project_role_policies (project_id, policy_json, revision, updated_at) "
                "VALUES (?, ?, 1, 1)", (project, json.dumps({"pm": "a_s_sender"})),
            )
            conn.commit()
        with scaffold_cache._connect_ui_cache_db() as conn:
            conn.execute(
                "INSERT INTO jira_configs (connection_id, site_url, email, created_at_ms, updated_at_ms) "
                "VALUES ('other', 'https://example.invalid', 'team@example.invalid', 1, 1)"
            )
            conn.execute(
                "INSERT INTO jira_project_links (project_id, connection_id, jira_project_key, updated_at_ms) "
                "SELECT id, 'other', 'OTHER', 1 FROM projects WHERE name='Tools'"
            )
            conn.commit()
        command = "jira"
        jira = {item["name"] for item in await matches() if item["thing"] == "jira"}
        assert jira == {"proj jira status"}
        for verb in ("connections", "project-links", "projects", "sync"):
            params = {"--connection": "other"} if verb in ("projects", "sync") else {}
            denied = await session.call_tool("execute", {"command": f"proj jira {verb}", "params": params})
            assert denied.isError and "OTHER" not in denied.content[0].text
        command = "proj tickets edit"
        edit = next(item for item in await matches() if item["name"] == command)
        assert "--project" not in {param["name"] for param in edit["params"]}
        denied = await session.call_tool("execute", {
            "command": command, "params": {"ref": ref, "--project": "Tools"},
        })
        assert denied.isError and (await _read(run, ref))["egregoreProjectId"] == project
        command = "proj tickets create"
        assert (await matches())[0]["name"] == command
        created = await session.call_tool("execute", {
            "command": command, "params": {"--type": "issue", "--title": "Review findings"},
            "stdin": "Review rendering in the editor and record any regressions.",
        })
        assert not created.isError, created.content
        assert "Review findings" in await run("list")
        monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_other", "agent"))
        assert (await session.call_tool("search", {"query": command})).isError
