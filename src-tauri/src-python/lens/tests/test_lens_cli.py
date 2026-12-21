"""The public CLI preserves attribution, concurrency checks and IPC ownership."""
import asyncio
import io
import json
import re
import sys
from types import SimpleNamespace

import pytest

from lens import cli


def ticket(number=12, **changes):
    item = dict(id=f"item-{number}", ref=f"T-{number}", title="Repair bridge",
                description="Current scope", status="todo", updatedAt=71,
                egregoreProjectId="project-1")
    item.update(changes)
    return item


class Client:
    binding = "pb1:chosen-home"

    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    async def invoke(self, method, args):
        self.calls.append((method, args))
        expected, result = self.replies.pop(0)
        assert method == expected
        if isinstance(result, Exception):
            raise result
        return result


def execute(words, replies=(), stdin="", noun="ticket"):
    client = Client(replies)
    args = cli.parser().parse_args(["projects", noun, *words])
    asyncio.run(cli.execute(args, client, io.StringIO(stdin)))
    assert not client.replies
    return client.calls


@pytest.mark.parametrize("noun,words", [
    ("ticket", ["list", "--all", "--status", "todo", "--assignee", "Tester", "--limit", "3"]),
    ("ticket", ["show", "T-12", "--updates", "0"]),
    ("ticket", ["search", "bridge repair", "--all", "--limit", "2"]),
    ("ticket", ["update", "T-12", "working", "--kind", "started", "--who", "Tester"]),
    ("ticket", ["status", "T-12", "in_review", "--who", "Tester"]),
    ("ticket", ["describe", "T-12", "--who", "Tester"]),
    ("ticket", ["title", "T-12", "New title", "--who", "Tester"]),
    ("ticket", ["assign", "T-12", "Operator", "--who", "Tester"]),
    ("ticket", ["link", "T-12", "blocks", "T-13", "--who", "Tester"]),
    ("ticket", ["create", "--title", "New work", "--label", "one", "--label", "two",
                "--assignee", "Operator", "--priority", "high", "--status", "backlog", "--force", "--who", "Tester"]),
    ("thread", ["history", "T-12/TH-2"]),
    ("thread", ["reply", "T-12/TH-2", "--who", "Tester"]),
])
def test_public_command_grammar(noun, words, tmp_path):
    args = cli.parser().parse_args(["--home", str(tmp_path), "projects", noun, *words])
    assert (args.home, args.plugin, args.noun, args.verb) == (tmp_path, "projects", noun, words[0])


@pytest.mark.parametrize("words", [
    ["status", "T-12", "invented"], ["update", "T-12", "text", "--kind", "invented"],
    ["list", "--limit", "-1"], ["search", "  "], ["create", "--title", "  "],
])
def test_invalid_flags_are_refused(words):
    with pytest.raises(SystemExit) as error:
        cli.parser().parse_args(["projects", "ticket", *words])
    assert error.value.code == 2


@pytest.mark.parametrize("who", [None, " ", "x" * 121, "Tester\nOther", "Tester\x7f"])
def test_invalid_attribution_fails_before_connecting(monkeypatch, who, capsys):
    monkeypatch.delenv("LENS_WHO", raising=False)
    monkeypatch.setattr(cli, "LensClient", lambda *a: pytest.fail("opened transport before validating --who"))
    words = ["projects", "ticket", "status", "T-12", "done"]
    if who is not None:
        words += ["--who", who]
    assert cli.main(words) == 2
    assert "--who" in capsys.readouterr().err


@pytest.mark.parametrize("flags,expected", [
    ([], [15, 12]), (["--assignee", "TESTER"], [12]),
    (["--all", "--status", "done"], [14]), (["--all", "--limit", "2"], [16, 15]),
])
def test_list_filters_and_numeric_order(flags, expected, capsys):
    items = [ticket(), ticket(14, status="done"), ticket(13, labels=["idea"]),
             ticket(16, status="cancelled"), ticket(15)]
    items[0]["assignee"] = {"type": "user", "id": "Tester"}
    execute(["list", *flags], [("projects.action_items_list", {"items": items})])
    output = capsys.readouterr()
    assert re.findall(r"T-(\d+)", output.out) == [str(n) for n in expected]
    assert "matching; showing" in output.err


@pytest.mark.parametrize("flags,include_ideas,expected", [
    ([], False, [14, 12, 15]),
    (["--all"], True, [16, 14, 12, 15]),
])
def test_search_ranks_words_in_title_and_description_and_filters_ideas(flags, include_ideas, expected, capsys):
    matches = [
        {"itemId": f"item-{n}", "ref": f"T-{n}", "title": f"Match {n}", "status": "todo", "priority": "medium", "score": 0.9 - i * 0.1, "matchKind": "hybrid", "passage": ""}
        for i, n in enumerate(expected)
    ]
    calls = execute(
        ["search", "bridge scope", *flags],
        [("projects.action_items_search", {"matches": matches, "mode": "hybrid", "modelId": "bge", "total": len(matches), "elapsedMs": 12.3})],
    )
    assert calls == [(
        "projects.action_items_search",
        {
            "query": "bridge scope",
            "include_closed": True,
            "include_ideas": include_ideas,
            "include_archived": False,
            "limit": 20,
        },
    )]
    assert re.findall(r"T-(\d+)", capsys.readouterr().out) == [str(n) for n in expected]


def test_update_accepts_500_normalized_characters_with_author_and_project():
    calls = execute(["update", "t-12", "  " + "x" * 500 + "\n", "--kind", "started", "--who", "Tester"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update_add", {"ok": True}),
    ])
    assert calls == [
        ("projects.ref_lookup", {"ref": "T-12"}),
        ("projects.action_item_update_add", {"item_id": "item-12", "body": "x" * 500,
         "kind": "started", "author": "Tester", "source": "cli", "expected_project_id": "project-1"}),
    ]


@pytest.mark.parametrize("body", ["x" * 501, " \n\t "])
def test_invalid_update_never_mutates(body):
    client = Client([("projects.ref_lookup", {"task": ticket()})])
    args = cli.parser().parse_args(["projects", "ticket", "update", "T-12", body, "--who", "Tester"])
    with pytest.raises(cli.CliError, match="1–500"):
        asyncio.run(cli.execute(args, client, io.StringIO()))
    assert len(client.calls) == 1


@pytest.mark.parametrize("words,stdin,patch,note", [
    (["status", "done"], "", {"status": "done"}, None),
    (["title", "New title"], "", {"title": "New title"}, "Title changed"),
    (["describe"], "\nNew current scope\n", {"description": "New current scope"}, "Description rewritten (current scope)"),
    (["assign", "Operator"], "", {"assignee": {"type": "user", "id": "Operator"}}, None),
])
def test_patch_uses_cas_and_atomic_attributed_note(words, stdin, patch, note):
    calls = execute([words[0], "T-12", *words[1:], "--who", "Tester"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update", {"ok": True}),
    ], stdin)
    expected = {
        "id": "item-12", "patch": patch, "expected_updated_at": 71,
        "expected_project_id": "project-1", "update_author": "Tester", "update_source": "cli",
    }
    if note is not None:
        expected["update_note"] = note
    assert calls[-1] == ("projects.action_item_update", expected)
    assert len(calls) == 2


def test_stale_patch_failure_propagates_without_fallback_or_note_write():
    client = Client([("projects.ref_lookup", {"task": ticket()}),
                     ("projects.action_item_update", cli.CliError("stale revision"))])
    args = cli.parser().parse_args(["projects", "ticket", "status", "T-12", "done", "--who", "Tester"])
    with pytest.raises(cli.CliError, match="stale revision"):
        asyncio.run(cli.execute(args, client, io.StringIO()))
    assert [method for method, _ in client.calls] == ["projects.ref_lookup", "projects.action_item_update"]


def test_duplicate_create_refuses_before_template_lookup_or_write(monkeypatch):
    for key in ("LENS_PROJECT_ID", "LENS_PROJECT", "NEXUS_PROJECT"):
        monkeypatch.delenv(key, raising=False)
    client = Client([(
        "projects.action_item_check_duplicates",
        {
            "mode": "hybrid",
            "blocked": True,
            "verdict": "block",
            "matches": [{"item_id": "item-12", "ref": "T-12", "title": "Repair bridge", "status": "todo", "score": 0.92, "classification": "strong_duplicate"}],
        },
    )])
    args = cli.parser().parse_args(["projects", "ticket", "create", "--title", "Repair bridge", "--who", "Tester"])
    with pytest.raises(cli.CliError, match="likely duplicate") as error:
        asyncio.run(cli.execute(args, client, io.StringIO("Current scope")))
    assert error.value.code == 3
    assert [m for m, _ in client.calls] == ["projects.action_item_check_duplicates"]


def test_forced_create_keeps_origin_author_and_user_assignee(capsys, monkeypatch):
    for key in ("LENS_PROJECT_ID", "LENS_PROJECT", "NEXUS_PROJECT"):
        monkeypatch.delenv(key, raising=False)
    calls = execute(["create", "--title", "Repair bridge", "--project", "project-1",
                     "--distinct-reason", "Separate transport path",
                     "--assignee", "Operator", "--label", "bug", "--who", "Tester"], [
        ("projects.list_projects", {"projects": [{"id": "project-1", "name": "Board", "status": "active"}]}),
        ("projects.action_item_create", {"ref": "T-1200"}),
    ], "  Current truth\n")
    item = calls[-1][1]["item"]
    assert item["origin"] == {"type": "agent", "id": "Tester"}
    assert item["assignee"] == {"type": "user", "id": "Operator"}
    assert calls[-1][1]["dedupe_resolution"] == {"action": "create_distinct", "reason": "Separate transport path"}
    assert (item["description"], item["labels"], item["egregoreProjectId"], item["project"]) == (
        "Current truth", ["bug"], "project-1", "Board")
    assert item["id"].startswith("board-") and item["createdAt"] == item["updatedAt"]
    assert capsys.readouterr().out.rstrip().endswith("T-1200")


def test_link_checks_both_project_owners_and_keeps_author():
    target = ticket(13)
    target["egregoreProjectId"] = "project-2"
    calls = execute(["link", "T-12", "blocks", "T-13", "--who", "Tester"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.ref_lookup", {"task": target}),
        ("projects.action_item_link_add", {"ok": True}),
    ])
    assert calls[-1] == ("projects.action_item_link_add", {
        "source_item_id": "item-12", "target_item_id": "item-13", "kind": "blocks", "created_by": "Tester",
        "expected_source_project_id": "project-1", "expected_target_project_id": "project-2",
    })


def test_thread_history_paginates_threads_and_emits_entries_oldest_first(capsys):
    thread = {"id": "thread-2", "ref": "TH-2"}
    calls = execute(["history", "t-12/th-2"], [
        ("projects.ref_lookup", {"task": ticket()}),
        ("comments.threads_list", {"threads": [{"thread": {"id": "thread-3", "ref": "TH-3"}}], "threads_before": 30}),
        ("comments.threads_list", {"threads": [{"thread": thread}], "threads_before": None}),
        ("comments.entries_list", {"entries": [{"id": "newer"}, {"id": "newest"}], "before": 20}),
        ("comments.entries_list", {"entries": [{"id": "oldest"}], "before": None}),
    ], noun="thread")
    assert calls[2][1]["threads_before"] == 30
    assert calls[3][1] == {"thread_id": "thread-2", "limit": 100}
    assert calls[4][1] == {"thread_id": "thread-2", "limit": 100, "before": 20}
    assert [json.loads(line)["id"] for line in capsys.readouterr().out.splitlines()] == [
        "thread-2", "oldest", "newer", "newest"]


def test_thread_reply_carries_selected_profile_binding_without_lookups():
    calls = execute(["reply", "t-12/th-2", "--who", "Tester"], [
        ("comments.agent_reply", {"ok": True}),
    ], "  café reply\n    indented\n", noun="thread")
    assert calls == [("comments.agent_reply", {"ref": "T-12/TH-2", "body": "  café reply\n    indented\n", "who": "Tester",
                                              "expected_profile_binding": Client.binding})]


def test_history_refuses_nonadvancing_cursor():
    page = {"threads": [], "threads_before": 30}
    client = Client([("comments.threads_list", page), ("comments.threads_list", page)])
    with pytest.raises(cli.CliError, match="non-advancing thread cursor"):
        asyncio.run(cli.threads(client, ticket()))
    assert len(client.calls) == 2
    assert all(args["thread_limit"] == 50 for _, args in client.calls)


class Socket:
    def __init__(self, binding=None, error=None):
        self.binding, self.error = binding, error
        self.sent = []
        self.closed = False

    async def send_json(self, request):
        self.sent.append(request)

    def __aiter__(self):
        async def messages():
            payload = {"id": self.sent[-1]["id"]}
            if self.error:
                payload["error"] = {"message": self.error}
            else:
                payload["result"] = {"result": {"value": {"profile_binding": self.binding}}}
            yield SimpleNamespace(type=SimpleNamespace(name="TEXT"), data=json.dumps(payload))
        return messages()

    async def close(self):
        self.closed = True


@pytest.mark.parametrize("bindings", [["wrong-home"], ["matching", "matching"]])
def test_cdp_refuses_wrong_or_ambiguous_profile_without_mutations(monkeypatch, tmp_path, bindings):
    from lens.domains.comments.authority import profile_binding_for_home

    expected = profile_binding_for_home(tmp_path)
    sockets = [Socket(expected if binding == "matching" else binding) for binding in bindings]

    class Response:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            pass

        def raise_for_status(self):
            pass

        async def json(self):
            return [{"type": "page", "webSocketDebuggerUrl": f"ws://localhost/{i}"} for i in range(len(sockets))]

    class Session:
        closed = False

        def get(self, *args, **kwargs):
            return Response()

        async def ws_connect(self, url, **kwargs):
            return sockets[int(url.rsplit("/", 1)[1])]

        async def close(self):
            self.closed = True

    session = Session()
    monkeypatch.setitem(sys.modules, "aiohttp", SimpleNamespace(
        ClientSession=lambda **kwargs: session, ClientTimeout=lambda **kwargs: None, ClientError=OSError))
    with pytest.raises(cli.CliError, match="expected one compatible Lens"):
        asyncio.run(cli.LensClient(tmp_path, "http://localhost:9463").__aenter__())
    assert session.closed and all(socket.closed for socket in sockets)
    assert all(len(socket.sent) == 1 for socket in sockets)
    assert all('"projects.cli_context"' in socket.sent[0]["params"]["expression"] for socket in sockets)


def test_cdp_mutation_error_is_not_retried(tmp_path):
    client = cli.LensClient(tmp_path, "http://localhost:9463")
    client.ws = Socket(error="stale revision")
    with pytest.raises(cli.CliError, match="stale revision"):
        asyncio.run(client.invoke("projects.action_item_update", {"id": "item-12", "patch": {"status": "done"}}))
    assert len(client.ws.sent) == 1


def test_inbox_list_and_read_work_with_system_python_stdlib_over_unix_socket(monkeypatch, tmp_path):
    """follow-up: `lens inbox list|read` works out of the box via the packaged
    `scripts/lens-cli` entry point AND via system Python 3.10+ (`python3 -I`, stdlib only,
    no aiohttp/pydantic/asyncio.timeout) over the running Lens's 0600 Unix socket,
    never opening SQLite directly from outside Lens."""
    import os
    import shutil
    import subprocess
    import threading
    from pathlib import Path
    from lens import appspace
    from lens.domains.board import inbox as board_inbox
    from lens.domains.comments import reply_ingress
    from lens.stores import scaffold_cache as sc
    from lens.stores.board_schema import ensure_board_schema

    home = tmp_path / "lens-home"
    cache_dir = home / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(home, 0o700)
    db_path = cache_dir / "ui-cache.sqlite3"
    monkeypatch.setenv("LENS_DATA_HOME", str(home))
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", home)
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    conn = sc._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
    finally:
        conn.close()

    board_inbox.send_message(
        to="engineer",
        topic="Assigned: T-1285",
        body="First message body",
        priority="normal",
        sender_id="lens.action-board",
    )
    board_inbox.send_message(
        to="engineer",
        topic="Mentioned on T-1055",
        body="Second message body",
        priority="normal",
        sender_id="triager",
    )

    repo_root = Path(__file__).resolve().parents[4]
    launcher = repo_root / "scripts" / "lens-cli"
    cli_script = repo_root / "src-tauri" / "src-python" / "lens" / "cli.py"

    # Run ReplyIngress in a background thread so synchronous subprocesses can talk to it.
    started = threading.Event()
    stop_event = threading.Event()
    server_err: list[BaseException] = []

    def _serve_thread() -> None:
        async def _main() -> None:
            ingress = reply_ingress.ReplyIngress(SimpleNamespace(emit=lambda *a, **k: None))
            await ingress.start()
            started.set()
            try:
                while not stop_event.is_set():
                    await asyncio.sleep(0.02)
            finally:
                await ingress.stop()

        try:
            asyncio.run(_main())
        except BaseException as exc:  # noqa: BLE001
            server_err.append(exc)
            started.set()

    thread = threading.Thread(target=_serve_thread, daemon=True)
    thread.start()
    assert started.wait(timeout=5.0), "ReplyIngress failed to start"
    assert not server_err, f"ReplyIngress error: {server_err[0]!r}"

    try:
        # 1. Packaged `scripts/lens-cli` must exist and be executable.
        assert launcher.is_file() and os.access(launcher, os.X_OK), f"missing executable {launcher}"

        # 2. System python3 -I (stdlib-only, no aiohttp/pydantic/3.11+) lists unread items.
        sys_py = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else (shutil.which("python3") or sys.executable)
        env_clean = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "VIRTUAL_ENV", "LENS_WHO")}
        env_clean["NEXUS_NAME"] = "engineer"

        r_list = subprocess.run(
            [sys_py, "-I", str(cli_script), "--home", str(home), "inbox", "list"],
            env=env_clean,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert r_list.returncode == 0, f"inbox list failed: stdout={r_list.stdout!r} stderr={r_list.stderr!r}"
        assert "Assigned: T-1285" in r_list.stdout
        assert "Mentioned on T-1055" in r_list.stdout

        # 3. Packaged `scripts/lens-cli` marks them read (defaulting recipient from NEXUS_NAME).
        r_read = subprocess.run(
            [str(launcher), "--home", str(home), "inbox", "read"],
            env=env_clean,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert r_read.returncode == 0, f"inbox read failed: stdout={r_read.stdout!r} stderr={r_read.stderr!r}"
        payload = json.loads(r_read.stdout)
        assert payload.get("markedRead") == 2

        # 4. Subsequent list is empty!
        r_empty = subprocess.run(
            [str(launcher), "--home", str(home), "inbox", "list"],
            env=env_clean,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert r_empty.returncode == 0, f"inbox list after read failed: stderr={r_empty.stderr!r}"
        assert "(inbox empty)" in r_empty.stdout
    finally:
        stop_event.set()
        thread.join(timeout=5.0)


def test_projects_page_save_outputs_canonical_link(monkeypatch, capsys):
    import io

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

        async def invoke(self, command, args):
            assert command == "projects.project_doc_write"
            return {
                "project_id": args["project_id"],
                "kind": args["kind"],
                "slug": args["slug"],
                "path": f"/tmp/projects/{args['project_id']}/{args['kind']}/{args['slug']}.md",
                "sha256": "abc123",
            }

    monkeypatch.setattr(cli, "LensClient", lambda *a, **k: FakeClient())
    monkeypatch.setattr(sys, "stdin", io.StringIO("# Screen Inventory\n"))
    rc = cli.main(
        ["projects", "page", "save", "proj_1", "reports", "screen-inventory", "--create-only", "--who", "Tester"],
    )
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out == {
        "path": "/tmp/projects/proj_1/reports/screen-inventory.md",
        "slug": "screen-inventory",
        "sha256": "abc123",
        "link": "lens://project/proj_1/reports/screen-inventory",
    }

    monkeypatch.setattr(sys, "stdin", io.StringIO("# Template\n"))
    rc_tpl = cli.main(
        ["projects", "page", "save", "proj_1", "templates", "my-tpl", "--create-only", "--who", "Tester"],
    )
    assert rc_tpl == 0
    out_tpl = json.loads(capsys.readouterr().out)
    assert "link" not in out_tpl
