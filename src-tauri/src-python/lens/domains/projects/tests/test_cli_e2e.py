"""Console-entry subprocesses over CDP into the real disposable domain store.

This is a launcher-level test, not a wheel-install test: the executable loads
the actual pyproject console entry through importlib.metadata.EntryPoint. No
package installation, external network, browser or JavaScript evaluator is used.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
import threading
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest
from aiohttp import WSMsgType, web
from pydantic import BaseModel

from lens.domains.board.service import BoardService
from lens.domains.comments.service import CommentsService
from lens.domains.comments.tests.test_comment_admission import (
    _FakeHandle,
    append,
    open_thread,
    project,
    run,
    store,  # noqa: F401  (fixture)
    task,
)
from lens.domains.projects.action_items import _write_transaction
from lens.domains.projects.service import ProjectsService
from lens.runtime.command import dispatch
from lens.stores.ref_counters import allocate_ref_number

pytestmark = pytest.mark.loopback

_METHODS = frozenset({
    "projects.cli_context", "projects.list_projects", "projects.action_items_list",
    "projects.action_items_search", "projects.action_items_search_rebuild", "projects.ref_lookup",
    "projects.action_item_check_duplicates",
    "projects.action_item_create", "projects.action_item_update",
    "projects.action_item_update_add", "projects.action_item_updates_list",
    "projects.action_item_link_add", "projects.action_item_associations_list",
    "board.shared_discussions_enabled",
    "comments.thread_resolve", "comments.threads_list", "comments.entries_list", "comments.agent_reply",
})


@pytest.fixture
def console_entry(tmp_path):
    pyproject = Path(__file__).resolve().parents[5] / "pyproject.toml"
    entry = tomllib.loads(pyproject.read_text())["project"]["scripts"]["lens-cmd"]
    launcher = tmp_path / "bin" / "lens"
    launcher.parent.mkdir()
    launcher.write_text(
        f"#!{sys.executable}\n"
        "from importlib.metadata import EntryPoint\n"
        "import sys\n"
        f"sys.exit(EntryPoint(name='lens-cmd', value={entry!r}, group='console_scripts').load()())\n"
    )
    launcher.chmod(0o700)
    return launcher


@pytest.fixture
def cdp_store(store, monkeypatch):
    # Keep the real schema, command registration, validation, transaction and
    # persistence paths; replace only the absent native window's event sink.
    monkeypatch.setattr("lens.log_bridge.install_frontend_log_handler", lambda *args: None)
    BoardService()
    ProjectsService()
    CommentsService()
    owner = project("CLI fixture project")
    with _write_transaction() as conn:
        for _ in range(1169):
            allocate_ref_number(conn, "task")
    template = task(owner.id, "Template anchor")
    assert template.ref == "T-1170"

    ready = threading.Event()
    state = SimpleNamespace(calls=[], error=None, endpoint=None, loop=None, stop=None)
    handle = _FakeHandle()

    async def targets(request):
        return web.json_response([{
            "type": "page", "url": state.endpoint + "/app",
            "webSocketDebuggerUrl": state.endpoint.replace("http://", "ws://") + "/devtools/page/lens",
        }])

    async def evaluate(request):
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        async for message in socket:
            if message.type != WSMsgType.TEXT:
                continue
            packet = json.loads(message.data)
            request_id = packet.get("id")
            try:
                assert packet["method"] == "Runtime.evaluate"
                params = packet["params"]
                assert params["awaitPromise"] is True and params["returnByValue"] is True
                expression = params["expression"]
                prefix = "window.lensElectron.invoke("
                assert expression.startswith(prefix) and expression.endswith(")")
                # JSON arguments only: no eval/exec and no general JS syntax.
                method, args = json.loads("[" + expression[len(prefix):-1] + "]")
                assert method in _METHODS and isinstance(args, dict)
                state.calls.append((method, args))
                result = await dispatch(method, args, handle)
                value = result.model_dump(mode="json") if isinstance(result, BaseModel) else result
                response = {"result": {"result": {"type": "object", "value": value}}}
            except Exception as exc:
                response = {"result": {"exceptionDetails": {"text": str(exc)}}}
            await socket.send_json({"id": request_id, **response})
        return socket

    async def serve():
        state.loop = asyncio.get_running_loop()
        state.stop = asyncio.Event()
        app = web.Application()
        app.router.add_get("/json", targets)
        app.router.add_get("/devtools/page/lens", evaluate)
        runner = web.AppRunner(app)
        await runner.setup()
        try:
            site = web.TCPSite(runner, "127.0.0.1", 0)
            await site.start()
            port = site._server.sockets[0].getsockname()[1]
            state.endpoint = f"http://127.0.0.1:{port}"
            ready.set()
            await state.stop.wait()
        finally:
            await runner.cleanup()

    def background():
        try:
            asyncio.run(serve())
        except BaseException as exc:
            state.error = exc
            ready.set()

    server = threading.Thread(target=background, daemon=True)
    server.start()
    assert ready.wait(10), "disposable CDP server did not start"
    if state.error is not None:
        raise state.error
    try:
        yield SimpleNamespace(**store, server=state, project=owner, template=template)
    finally:
        state.loop.call_soon_threadsafe(state.stop.set)
        server.join(10)
        assert not server.is_alive(), "disposable CDP server did not stop"
        if state.error is not None:
            raise state.error


def launch(console_entry, cdp_store, *words, stdin="", home=None, ok=True):
    env = {**os.environ, "LENS_CDP_URL": cdp_store.server.endpoint}
    env.pop("LENS_WHO", None)
    result = subprocess.run(
        [str(console_entry), "--home", str(home or cdp_store.home), "projects", *words],
        input=stdin, text=True, capture_output=True, timeout=30,
        cwd=console_entry.parent, env=env, check=False,
    )
    if ok:
        assert result.returncode == 0, result.stderr
    else:
        assert result.returncode != 0, result.stdout
    return result


def lookup(ref):
    return run(dispatch("projects.ref_lookup", {"ref": ref}, _FakeHandle())).task


def test_console_entry_round_trip_uses_canonical_store(console_entry, cdp_store):
    def ticket(*words, **kwargs):
        return launch(console_entry, cdp_store, "ticket", *words, **kwargs)

    created = ticket(
        "create", "--title", "Quartz routing repair", "--type", "bug", "--project", cdp_store.project.id,
        "--assignee", "Operator", "--priority", "high", "--label", "transport", "--who", "Tester",
        stdin="Current scope: repair the quartz route.\n",
    )
    ref = created.stdout.strip().splitlines()[-1]
    assert ref == "T-1171"
    item = lookup(ref)
    assert (item.egregoreProjectId, item.origin.id, item.assignee.id) == (cdp_store.project.id, "Tester", "Operator")
    assert item.description == "Current scope: repair the quartz route."
    assert "Quartz routing repair" in ticket("show", ref).stdout

    update = json.loads(ticket("update", ref, "  Work   started ", "--kind", "started", "--who", "Tester").stdout)
    assert (update["kind"], update["body"], update["author"]) == ("started", "Work started", "Tester")
    ticket("status", ref, "in_progress", "--who", "Tester")
    ticket("describe", ref, "--who", "Tester", stdin="Revised quartz scope.\nSecond paragraph.\n")
    ticket("title", ref, "Quartz transport completion", "--who", "Tester")
    ticket("assign", ref, "Auditor", "--who", "Tester")
    item = lookup(ref)
    assert (item.status, item.title, item.assignee.id) == ("in_progress", "Quartz transport completion", "Auditor")
    assert item.description == "Revised quartz scope.\nSecond paragraph."
    updates = run(dispatch("projects.action_item_updates_list", {"item_id": item.id}, _FakeHandle())).updates
    assert len(updates) == 5
    assert all(update.author == "Tester" for update in updates)
    assert {update.kind for update in updates} >= {"started", "note", "status_change", "assignee_change"}

    target = ticket(
        "create", "--title", "Secondary latch inspection", "--type", "issue",
        "--project", cdp_store.project.id, "--who", "Tester", stdin="Inspect the latch.\n",
    )
    target_ref = target.stdout.strip().splitlines()[-1]
    link = json.loads(ticket("link", ref, "blocks", target_ref, "--who", "Tester").stdout)
    assert link["created_by"] == "Tester" and link["target_ref"] == target_ref
    target_item = lookup(target_ref)
    associations = run(dispatch("projects.action_item_associations_list", {"item_id": target_item.id}, _FakeHandle()))
    assert associations.blocked is True and associations.blocked_by_refs == [ref]
    found = ticket("search", "quartz scope").stdout
    assert ref in found and target_ref not in found
    listed = ticket("list", "--status", "in_progress", "--assignee", "auditor").stdout
    assert re.findall(r"T-\d+", listed) == [ref]

    thread = open_thread(item.id)
    question = append(thread.id, "Please verify the route.")
    discussion = f"{ref}/{thread.ref}"
    history = launch(console_entry, cdp_store, "thread", "history", discussion)
    records = [json.loads(line) for line in history.stdout.splitlines()]
    assert records[0]["id"] == thread.id and records[1]["id"] == question.id
    replied = launch(console_entry, cdp_store, "thread", "reply", discussion,
                     "--who", "Tester", stdin="  Verified quartz route.\n    indented detail\n")
    reply = json.loads(replied.stdout)
    assert (reply["kind"], reply["source"], reply["author"]["type"], reply["author"]["id"]) == (
        "reply", "local_script", "agent", "Tester",
    )
    assert reply["body"] == "  Verified quartz route.\n    indented detail\n"
    history = launch(console_entry, cdp_store, "thread", "history", discussion)
    assert json.loads(history.stdout.splitlines()[-1])["id"] == reply["id"]
    show = ticket("show", ref).stdout
    assert "Tester: Work started" in show and thread.ref in show
    assert all(method in _METHODS for method, _ in cdp_store.server.calls)


def test_console_wrong_home_sends_no_mutation(console_entry, cdp_store, tmp_path):
    wrong = tmp_path / "another-profile"
    wrong.mkdir(mode=0o700)
    before = lookup("T-1170").model_dump()
    cdp_store.server.calls.clear()
    result = launch(console_entry, cdp_store, "ticket", "title", "T-1170", "Wrong destination",
                    "--who", "Tester", home=wrong, ok=False)
    assert "no write sent" in result.stderr
    assert [method for method, _ in cdp_store.server.calls] == ["projects.cli_context"]
    assert lookup("T-1170").model_dump() == before
    assert list(wrong.iterdir()) == []
