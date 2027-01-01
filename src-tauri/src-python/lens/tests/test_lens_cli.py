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


def caller():
    return cli.Caller("a_builder", "Tester", "s_builder", "agent")


def connected_args(words):
    args = cli.parser().parse_args(words)
    args.caller = caller()
    return args


def execute(words, replies=(), stdin="", noun="ticket"):
    client = Client(replies)
    args = connected_args(["projects", noun, *words])
    asyncio.run(cli.execute(args, client, io.StringIO(stdin)))
    assert not client.replies
    return client.calls


@pytest.mark.parametrize("noun,words", [
    ("ticket", ["list", "--all", "--status", "todo", "--assignee", "Tester", "--limit", "3"]),
    ("ticket", ["show", "T-12", "--updates", "0"]),
    ("ticket", ["search", "bridge repair", "--all", "--limit", "2"]),
    ("ticket", ["update", "T-12", "working", "--kind", "started"]),
    ("ticket", ["status", "T-12", "in_review"]),
    ("ticket", ["describe", "T-12"]),
    ("ticket", ["title", "T-12", "New title"]),
    ("ticket", ["assign", "T-12", "Operator"]),
    ("ticket", ["link", "T-12", "blocks", "T-13"]),
    ("ticket", ["create", "--title", "New work", "--type", "feature", "--project", "Board", "--label", "one", "--label", "two",
                "--assignee", "Operator", "--priority", "high", "--status", "backlog", "--force"]),
    ("thread", ["history", "T-12/TH-2"]),
    ("thread", ["reply", "T-12/TH-2"]),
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


@pytest.mark.parametrize("words,correction", [
    (["status", "T-12", "done", "--who", "someone"], "--who"),
    (["get", "T-12"], "lens-cmd projects ticket show"),
])
def test_invalid_ticket_command_offers_correction_before_connecting(monkeypatch, words, correction, capsys):
    monkeypatch.setattr(cli, "resolve_caller", lambda: pytest.fail("contacted Nexus for invalid input"))
    with pytest.raises(SystemExit) as error:
        cli.main(["projects", "ticket", *words])
    output = capsys.readouterr()
    assert error.value.code == 2
    assert not output.out
    assert correction in output.err


@pytest.mark.parametrize("flags,expected", [
    ([], [15, 12]), (["--assignee", "TESTER"], [12]),
    (["--status", "done"], [14]), (["--all", "--status", "done"], [14]), (["--all", "--limit", "2"], [16, 15]),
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
    calls = execute(["update", "t-12", "  " + "x" * 500 + "\n", "--kind", "started"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update_add", {"ok": True}),
    ])
    assert calls == [
        ("projects.ref_lookup", {"ref": "T-12"}),
        ("projects.action_item_update_add", {"item_id": "item-12", "body": "x" * 500,
         "kind": "started", "author": "a_builder", "source": "cli", "expected_project_id": "project-1"}),
    ]


@pytest.mark.parametrize("body", ["x" * 501, " \n\t "])
def test_invalid_update_reports_limit_and_never_mutates(body, monkeypatch, capsys):
    monkeypatch.delenv("LENS_CDP_URL", raising=False)
    monkeypatch.setattr(cli, "resolve_caller", caller)
    client = Client([("projects.ref_lookup", {"task": ticket()})])
    monkeypatch.setattr(cli, "UnixSocketBoardClient", lambda home: client)
    assert cli.main(["projects", "ticket", "update", "T-12", body]) == 2
    output = capsys.readouterr()
    assert not output.out
    assert "500" in output.err
    assert all(method == "projects.ref_lookup" for method, _ in client.calls)


@pytest.mark.parametrize("words,stdin,patch,note", [
    (["status", "done"], "", {"status": "done"}, None),
    (["title", "New title"], "", {"title": "New title"}, "Title changed"),
    (["describe"], "\nNew current scope\n", {"description": "New current scope"}, "Description rewritten (current scope)"),
    (["assign", "Operator"], "", {"assignee": {"type": "user", "id": "Operator"}}, None),
])
def test_patch_uses_cas_and_atomic_attributed_note(words, stdin, patch, note):
    calls = execute([words[0], "T-12", *words[1:]], [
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
    args = connected_args(["projects", "ticket", "status", "T-12", "done"])
    with pytest.raises(cli.CliError, match="stale revision"):
        asyncio.run(cli.execute(args, client, io.StringIO()))
    assert [method for method, _ in client.calls] == ["projects.ref_lookup", "projects.action_item_update"]


def test_duplicate_create_refuses_before_template_lookup_or_write(monkeypatch):
    for key in ("LENS_PROJECT_ID", "LENS_PROJECT", "NEXUS_PROJECT"):
        monkeypatch.delenv(key, raising=False)
    client = Client([("projects.list_projects", {"projects": [{"id": "project-1", "name": "Board"}]}), (
        "projects.action_item_check_duplicates",
        {
            "mode": "hybrid",
            "blocked": True,
            "verdict": "block",
            "matches": [{"item_id": "item-12", "ref": "T-12", "title": "Repair bridge", "status": "todo", "score": 0.92, "classification": "strong_duplicate"}],
        },
    )])
    args = connected_args(["projects", "ticket", "create", "--title", "Repair bridge", "--project", "Board", "--type", "bug"])
    with pytest.raises(cli.CliError, match="likely duplicate") as error:
        asyncio.run(cli.execute(args, client, io.StringIO("Current scope")))
    assert error.value.code == 3
    assert [m for m, _ in client.calls] == ["projects.list_projects", "projects.action_item_check_duplicates"]


def test_forced_create_keeps_origin_author_and_user_assignee(capsys, monkeypatch):
    for key in ("LENS_PROJECT_ID", "LENS_PROJECT", "NEXUS_PROJECT"):
        monkeypatch.delenv(key, raising=False)
    calls = execute(["create", "--title", "Repair bridge", "--type", "bug", "--project", "project-1",
                     "--distinct-reason", "Separate transport path",
                     "--assignee", "Operator", "--label", "bug"], [
        ("projects.list_projects", {"projects": [{"id": "project-1", "name": "Board", "status": "active"}]}),
        ("projects.action_item_create", {"ref": "T-1200"}),
    ], "  Current truth\n")
    item = calls[-1][1]["item"]
    assert item["metadata"]["ticketType"] == "bug"
    assert item["origin"] == {"type": "agent", "id": "a_builder"}
    assert item["assignee"] == {"type": "user", "id": "Operator"}
    assert calls[-1][1]["dedupe_resolution"] == {"action": "create_distinct", "reason": "Separate transport path"}
    assert (item["description"], item["labels"], item["egregoreProjectId"], item["project"]) == (
        "Current truth", ["bug"], "project-1", "Board")
    assert item["id"].startswith("board-") and item["createdAt"] == item["updatedAt"]
    assert capsys.readouterr().out.rstrip().endswith("T-1200")


def test_link_checks_both_project_owners_and_keeps_author():
    target = ticket(13)
    target["egregoreProjectId"] = "project-2"
    calls = execute(["link", "T-12", "blocks", "T-13"], [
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
        ("comments.thread_resolve", {"thread": thread, "location": None}),
        ("comments.entries_list", {"entries": [{"id": "newer"}, {"id": "newest"}], "before": 20}),
        ("comments.entries_list", {"entries": [{"id": "oldest"}], "before": None}),
    ], noun="thread")
    assert calls[0] == ("comments.thread_resolve", {"ref": "T-12/TH-2"})
    assert calls[1] == ("comments.entries_list", {"thread_id": "thread-2", "limit": 100})
    assert calls[2] == ("comments.entries_list", {"thread_id": "thread-2", "limit": 100, "before": 20})
    assert [json.loads(line)["id"] for line in capsys.readouterr().out.splitlines()] == [
        "thread-2", "oldest", "newer", "newest"]


def test_file_thread_reply_and_history_accept_bare_th_ref(capsys, monkeypatch):
    monkeypatch.setenv("LENS_WHO", "untrusted")
    monkeypatch.setenv("NEXUS_NAME", "untrusted")

    # 1. `lens-cmd projects thread reply TH-628 "<text>"` (positional text)
    calls = execute(["reply", "th-628", "Checked the file comment."], [
        ("comments.agent_reply", {"id": "ent_1", "ref": "TH-628#2"}),
    ], noun="thread")
    assert calls == [(
        "comments.agent_reply",
        {
            "ref": "TH-628",
            "body": "Checked the file comment.",
            "who": "Tester",
            "expected_profile_binding": Client.binding,
        },
    )]
    capsys.readouterr()

    # 2. Top-level `lens-cmd thread reply TH-628` (stdin)
    top_reply_client = Client([("comments.agent_reply", {"id": "ent_2", "ref": "TH-628#3"})])
    top_reply_args = connected_args(["thread", "reply", "TH-628"])
    asyncio.run(cli.execute(top_reply_args, top_reply_client, io.StringIO("From stdin")))
    assert top_reply_client.calls == [(
        "comments.agent_reply",
        {
            "ref": "TH-628",
            "body": "From stdin",
            "who": "Tester",
            "expected_profile_binding": Client.binding,
        },
    )]
    capsys.readouterr()

    # 3. Top-level `lens-cmd thread history TH-628` (file thread with location)
    thread = {"id": "thread-628", "ref": "TH-628", "subjectKind": "file"}
    location = {"path": "/tmp/spec.md", "start_line": 12, "end_line": 14}
    hist_client = Client([
        ("comments.thread_resolve", {"thread": thread, "location": location}),
        ("comments.entries_list", {"entries": [{"id": "e1", "body": "First note"}], "before": None}),
    ])
    hist_args = connected_args(["thread", "history", "TH-628"])
    asyncio.run(cli.execute(hist_args, hist_client, io.StringIO("")))
    assert hist_client.calls == [
        ("comments.thread_resolve", {"ref": "TH-628"}),
        ("comments.entries_list", {"thread_id": "thread-628", "limit": 100}),
    ]
    out = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert out[0]["id"] == "thread-628"
    assert out[0]["location"] == location
    assert out[1]["id"] == "e1"

    # 4. Decision thread `D-12/TH-3` is also accepted
    dec_client = Client([("comments.agent_reply", {"id": "ent_3"})])
    dec_args = connected_args(["projects", "thread", "reply", "D-12/TH-3", "Agreed"])
    asyncio.run(cli.execute(dec_args, dec_client, io.StringIO("")))
    assert dec_client.calls[0][1]["ref"] == "D-12/TH-3"


def test_thread_reply_carries_selected_profile_binding_without_lookups():
    calls = execute(["reply", "t-12/th-2"], [
        ("comments.agent_reply", {"ok": True}),
    ], "  café reply\n    indented\n", noun="thread")
    assert calls == [("comments.agent_reply", {"ref": "T-12/TH-2", "body": "  café reply\n    indented\n", "who": "Tester",
                                              "expected_profile_binding": Client.binding})]


@pytest.mark.parametrize("flags", [[], ["--json"]])
def test_a_ticket_is_shown_when_its_comments_cannot_be_read(flags, capsys):
    refusal = "Comments need Nexus, which cannot be reached right now."
    execute(["show", "T-12", *flags], [
        ("projects.ref_lookup", {"task": ticket()}),
        ("projects.action_item_updates_list", {"updates": [{"author": "Ada", "body": "Half done"}]}),
        ("comments.threads_list", cli.CliError(refusal)),
    ])
    out = capsys.readouterr().out
    if flags:
        shown = json.loads(out)
        assert (shown["id"], shown["threads"], shown["threadsError"]) == (
            "item-12", [], "Comments cannot be read now. " + refusal)
    else:
        assert "Half done" in out and "Comments cannot be read now. " + refusal in out
        assert "Comment threads" not in out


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


def serve_pages(monkeypatch, sockets, addresses):
    """The debug port of a running app: one page and one socket for each window."""

    class Response:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            pass

        def raise_for_status(self):
            pass

        async def json(self):
            return [{"type": "page", "url": address, "webSocketDebuggerUrl": f"ws://localhost/{i}"}
                    for i, address in enumerate(addresses)]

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
    return session


APP = "file:///opt/lens/dist/index.html"
POPPED_OUT = [f"{APP}?lensWindow=popout-1", f"{APP}?legacyChat=1&lensWindow=popout-2"]


@pytest.mark.parametrize("bindings,addresses", [
    (["wrong-home"], [APP]),
    (["matching", "matching"], [APP, APP]),
    (["matching", "matching"], [APP, "file:///opt/other/dist/index.html"]),
    (["matching", "matching"], [APP, "file:///opt/other/dist/index.html?lensWindow=popout-1"]),
    (["matching", "matching"], POPPED_OUT),
])
def test_cdp_refuses_wrong_or_ambiguous_profile_without_mutations(monkeypatch, tmp_path, bindings, addresses):
    from lens.domains.comments.authority import profile_binding_for_home

    expected = profile_binding_for_home(tmp_path)
    sockets = [Socket(expected if binding == "matching" else binding) for binding in bindings]
    session = serve_pages(monkeypatch, sockets, addresses)
    with pytest.raises(cli.CliError, match="expected one compatible Lens"):
        asyncio.run(cli.LensClient(tmp_path, "http://localhost:9463").__aenter__())
    assert session.closed and all(socket.closed for socket in sockets)
    assert all(len(socket.sent) == 1 for socket in sockets)
    assert all('"projects.cli_context"' in socket.sent[0]["params"]["expression"] for socket in sockets)


@pytest.mark.parametrize("place", [0, 1, 2])
def test_cdp_uses_the_main_window_when_others_are_popped_out(monkeypatch, tmp_path, place):
    from lens.domains.comments.authority import profile_binding_for_home

    addresses = [*POPPED_OUT]
    addresses.insert(place, APP)
    sockets = [Socket(profile_binding_for_home(tmp_path)) for _ in addresses]
    session = serve_pages(monkeypatch, sockets, addresses)
    client = asyncio.run(cli.LensClient(tmp_path, "http://localhost:9463").__aenter__())
    assert client.ws is sockets[place] and not session.closed
    assert [bool(socket.closed) for socket in sockets] == [i != place for i in range(3)]
    assert all(len(socket.sent) == 1 for socket in sockets)


def test_cdp_mutation_error_is_not_retried(tmp_path):
    client = cli.LensClient(tmp_path, "http://localhost:9463")
    client.ws = Socket(error="stale revision")
    with pytest.raises(cli.CliError, match="stale revision"):
        asyncio.run(client.invoke("projects.action_item_update", {"id": "item-12", "patch": {"status": "done"}}))
    assert len(client.ws.sent) == 1


def test_inbox_list_and_read_work_with_system_python_stdlib_over_unix_socket(monkeypatch, tmp_path):
    """follow-up: `lens-cmd inbox list|read` works out of the box via the packaged
    `scripts/lens-cmd` entry point AND via system Python 3.10+ (`python3 -I`, stdlib only,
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
        to="sender",
        topic="Assigned: T-1285",
        body="First message body",
        priority="normal",
        sender_id="lens.action-board",
    )
    board_inbox.send_message(
        to="sender",
        topic="Mentioned on T-1055",
        body="Second message body",
        priority="normal",
        sender_id="triager",
    )

    repo_root = Path(__file__).resolve().parents[4]
    launcher = repo_root / "scripts" / "lens-cmd"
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
        # 1. Packaged `scripts/lens-cmd` must exist and be executable.
        assert launcher.is_file() and os.access(launcher, os.X_OK), f"missing executable {launcher}"

        # 2. System python3 -I (stdlib-only, no aiohttp/pydantic/3.11+) lists unread items.
        sys_py = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else (shutil.which("python3") or sys.executable)
        # Replay a recorded Nexus agent identity without touching a real daemon.
        identity = {
            "id": "a_s_8ce8edbb17d8430ebce7b4ee91c295f4",
            "agentId": "a_s_8ce8edbb17d8430ebce7b4ee91c295f4",
            "name": "sender",
            "sessionId": "s_8ce8edbb17d8430ebce7b4ee91c295f4",
            "tier": "agent", "project": "default", "presence": "online",
        }
        nexus = tmp_path / "nexus"
        nexus.write_text(
            '#!/bin/sh\n[ "$*" = "--json whoami" ] || exit 2\n'
            f"echo '{json.dumps(identity)}'\n",
            encoding="utf-8",
        )
        nexus.chmod(0o700)
        env_clean = {k: v for k, v in os.environ.items()
                     if k not in ("PYTHONPATH", "VIRTUAL_ENV") and not k.startswith("NEXUS_")}
        env_clean.update(NEXUS_BIN=str(nexus), NEXUS_HOME=str(tmp_path / "nexus-home"),
                         NEXUS_SESSION_ID=identity["sessionId"], NEXUS_NAME=identity["name"],
                         LENS_WHO="untrusted")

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

        # 3. Packaged `scripts/lens-cmd` marks them read (defaulting recipient from the Nexus caller).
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
    monkeypatch.setattr(cli, "resolve_caller", caller)
    monkeypatch.setenv("LENS_WHO", "untrusted")

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

        async def invoke(self, command, args):
            assert command == "projects.project_doc_write"
            assert args["author"] == "Tester"
            return {
                "project_id": args["project_id"],
                "kind": args["kind"],
                "slug": args["slug"],
                "path": f"/tmp/projects/{args['project_id']}/{args['kind']}/{args['slug']}.md",
                "sha256": "abc123",
            }

    monkeypatch.setenv("LENS_CDP_URL", "http://127.0.0.1:9463")
    monkeypatch.setattr(cli, "LensClient", lambda *a, **k: FakeClient())
    monkeypatch.setattr(sys, "stdin", io.StringIO("# Screen Inventory\n"))
    rc = cli.main(
        ["projects", "page", "save", "proj_1", "reports", "screen-inventory", "--create-only"],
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
        ["projects", "page", "save", "proj_1", "templates", "my-tpl", "--create-only"],
    )
    assert rc_tpl == 0
    out_tpl = json.loads(capsys.readouterr().out)
    assert "link" not in out_tpl


@pytest.mark.parametrize("words,method,fields", [
    (["done-check", "T-12", "no", "--request", "pending"], "projects.ticket_done_check",
     {"answer": "no", "request_id": "pending"}),
    (["done-check", "T-12", "yes", "--reviewer", "checker"], "projects.ticket_done_check",
     {"answer": "yes", "reviewer_id": "checker"}),
    (["review", "T-12", "pass"], "projects.ticket_review",
     {"verdict": "pass"}),
    (["review", "T-12", "reject", "--round", "claim"], "projects.ticket_review",
     {"verdict": "reject", "round_ref": "claim"}),
    (["review", "T-12", "merge", "--round", "claim", "--merge-commit", "a"*40], "projects.ticket_review",
     {"verdict": "merge", "round_ref": "claim", "merge_commit": "a"*40}),
    (["nudge", "T-12", "--assignee", "builder", "--request", "pending"], "projects.ticket_nudge",
     {"assignee": "builder", "request_id": "pending", "operation": "ask"}),
])
def test_ticket_completion_uses_socket_identity_and_ticket_version(words, method, fields, monkeypatch):
    from lens.domains.comments.reply_ingress import _CLI_INVOKE_ALLOWED_METHODS

    monkeypatch.setenv("LENS_WHO", "untrusted")
    calls = execute([*words, "--note", "evidence"], [
        ("projects.ref_lookup", {"task": ticket()}), (method, {"ok": True}),
    ])
    assert method in cli.UnixSocketBoardClient._CLI_INVOKE_METHODS
    assert method in _CLI_INVOKE_ALLOWED_METHODS
    assert calls[-1] == (method, {
        "item_id": "item-12", "expected_project_id": "project-1",
        "expected_updated_at": 71, "note": "evidence", **fields,
    })


@pytest.mark.parametrize("words", [
    ["done-check", "T-12", "maybe"],
    ["done-check", "T-12", "yes", "--who", "someone"],
    ["review", "T-12", "maybe"],
    ["nudge", "T-12", "--note", "message"],
])
def test_ticket_completion_rejects_ambiguous_commands(words):
    with pytest.raises(SystemExit):
        cli.parser().parse_args(["projects", "ticket", *words])


def test_ticket_completion_never_falls_back_to_renderer(monkeypatch, capsys):
    monkeypatch.setenv("LENS_CDP_URL", "http://localhost:9999")
    monkeypatch.setattr(cli, "resolve_caller", caller)
    monkeypatch.setattr(cli, "LensClient", lambda *a: pytest.fail("unexpected renderer fallback"))
    client = Client([("projects.ref_lookup", cli.UnsupportedSocketKindError("old socket"))])
    monkeypatch.setattr(cli, "UnixSocketBoardClient", lambda home: client)
    assert cli.main(["projects", "ticket", "done-check", "T-12", "no"]) == 2
    assert "old socket" in capsys.readouterr().err


def test_ticket_reviewer_cli_create_update_status():
    # create --reviewer passes reviewerId in item
    create_calls = execute(
        ["create", "--project", "Lens", "--type", "feature", "--title", "Add review picker", "--reviewer", "checker"],
        [
            ("projects.list_projects", {"projects": [{"id": "project-1", "name": "Lens"}]}),
            ("projects.action_item_check_duplicates", {"matches": [], "blocked": False}),
            ("projects.action_item_create", {"ref": "T-99"}),
        ], stdin="Name the reviewer before review.",
    )
    assert create_calls[-1][0] == "projects.action_item_create"
    assert create_calls[-1][1]["item"]["reviewerId"] == "checker"

    # update --reviewer works without text
    upd_calls = execute(
        ["update", "T-12", "--reviewer", "checker"],
        [("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update", {"ref": "T-12"})],
    )
    assert upd_calls[-1][0] == "projects.action_item_update"
    assert upd_calls[-1][1]["patch"] == {"reviewerId": "checker"}

    # status --reviewer works before in_review too
    st_calls = execute(
        ["status", "T-12", "in_progress", "--reviewer", "checker"],
        [("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update", {"ref": "T-12"})],
    )
    assert st_calls[-1][0] == "projects.action_item_update"
    assert st_calls[-1][1]["patch"] == {"status": "in_progress", "reviewerId": "checker"}


@pytest.mark.parametrize("ref", [
    "T-2/TH-12:3", "D-4/TH-12:000", "TH-12:00A", "TH-12:1234", "TH-12:" + "001:" * 32 + "001",
    "direct-agent:a", "paper.pdf:123", "TH-9007199254740992:001",
])
def test_thread_cli_invalid_address_does_not_reach_host(ref):
    with pytest.raises(cli.CliError, match="name a discussion"):
        execute(["history", ref], noun="thread")


def test_thread_cli_keeps_hex_addresses_and_machine_focus(capsys):
    ref = "T-12/TH-1" + ":0af" * 32
    entry = {"id": "e", "number": 32, "address": ref.split("/")[1]}
    client = Client([
        ("comments.thread_resolve", {"thread": {"id": "t"}, "entry": entry}),
        ("comments.entries_list", {"thread_id": "t", "entries": [entry]}),
    ])
    args = connected_args(["thread", "history", ref])
    asyncio.run(cli.execute(args, client, io.StringIO()))
    assert client.calls[0] == ("comments.thread_resolve", {"ref": ref})
    assert [json.loads(line) for line in capsys.readouterr().out.splitlines()] == [
        {"id": "t", "entry": entry}, entry,
    ]
    calls = execute(["reply", "t-12/th-1:0af"], [
        ("comments.agent_reply", {"address": "TH-1:0af:001"}),
    ], "test", noun="thread")
    assert calls[0][1]["ref"] == "T-12/TH-1:0af"


def test_thread_cli_never_retries_shared_errors_or_prints_mixed_pages(capsys):
    args = connected_args(["thread", "history", "T-1/TH-1"])
    for replies in [
        [("comments.thread_resolve", cli.CliError("Invalid discussion"))],
        [("comments.thread_resolve", {"thread": {"id": "t"}}),
         ("comments.entries_list", {"thread_id": "other", "entries": []})],
    ]:
        client = Client(replies)
        client.shared_discussions = True
        with pytest.raises(cli.CliError):
            asyncio.run(cli.execute(args, client, io.StringIO()))
        assert not client.replies
        assert not capsys.readouterr().out


@pytest.mark.parametrize(
    ("argv", "expected"),
    [
        (["projects", "ticket", "show", "T-12"], "tell the person"),
        (["projects", "page", "save", "--create-only", "demo", "plans", "x"], "Markdown file"),
        (["projects", "mockups", "path", "demo"], "mockups check|publish"),
        (["projects", "mockups", "new", "demo", "sample-topic"], "mockups check|publish"),
        (["thread", "reply", "T-12/TH-1"], "answer in the chat"),
    ],
)
def test_windows_reports_plain_guidance_without_traceback(monkeypatch, capsys, argv, expected):
    monkeypatch.setattr(cli, "_supports_local_peer_transport", lambda: False)
    monkeypatch.delenv("LENS_CDP_URL", raising=False)
    rc = cli.main(argv)
    err = capsys.readouterr().err
    assert rc != 0
    assert "does not work on Windows yet" in err
    assert expected in err
    assert "Traceback" not in err


def test_windows_page_check_runs_offline(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(cli, "_supports_unix_peer_socket", lambda: False)
    monkeypatch.delenv("LENS_CDP_URL", raising=False)
    doc = tmp_path / "sample.md"
    doc.write_text("# Sample plan\n\nPlain body text.\n", encoding="utf-8")
    rc = cli.main(["projects", "page", "check", str(doc)])
    err = capsys.readouterr().err
    assert "does not work on Windows yet" not in err
    assert "Traceback" not in err
    assert rc in (0, 1)
