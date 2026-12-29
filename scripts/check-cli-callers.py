"""Exercise the packaged CLI against a real Nexus daemon and Lens socket inside an offline container.

Run with a copied nexus executable in the checkout and the Python host dependencies installed
(pydantic, anyio, pillow, python-dotenv, aiohttp, markdown-it-py, httpx).
All daemon, Lens, app and CLI processes use a new private profile. No desktop or remote Jira
account is needed. A missing target can legitimately refuse a command on the empty board.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
NEXUS = ROOT / "nexus"
CLI = ROOT / "scripts/lens-cmd"
EXAMPLES = {
    "task-board": (
        "list", "get item", "create --title sample", "update item --title changed",
        "label item --action add --label sample", "close item --note finished",
        "comment item --body reply", "add-update item --kind note --body progress",
        "link item --target-item-id target --link-kind relates_to", "delete item",
        "request-attention --type decision --reason sample", "resolve-attention --id item",
    ),
    "activity": ("show {ref}", "set {ref} --source lens.build --kind build --key build --state running"),
    "activity change": (
        "list --project sample", "note --project sample --change branch --note ready",
        "explain --project sample --change branch --title ready",
        "verdict --project sample --change branch pass",
        "assign --project sample --change branch --builder none",
        "resolve --project sample --change branch clear",
    ),
    "projects ticket": (
        "list", "show {ref}", "search sample", "check-duplicates sample", "update {ref} progress",
        "status {ref} todo", "describe {ref}", "title {ref} changed", "assign {ref} sender",
        "project {ref} sample", "link-work {ref} branch fix/example", "link {ref} blocks {other}",
        "archive {ref} --reason complete", "restore {ref}", "dedupe-sweep --dry-run",
        "create --project sample --type issue --title sample --distinct-reason independent", "reattribute fix/example {ref}",
        "backfill-git-work --dry-run", "label add {ref} sample", "label remove {ref} sample",
        "done-check {ref} no", "review {ref} reject --note revise",
        "nudge {ref} --assignee sender --request request --note status",
    ),
    "projects page": (
        "save {project} docs sample --create-only", "link-decisions {project} sample --expected-sha256 " + "0" * 64,
        "rename {project} docs sample renamed", "check --starter plan",
    ),
    "projects mockups": ("path sample", "new sample example"),
    "projects jira": (
        "connections", "project-links", "link-project SAMPLE --connection sample",
        "disconnect-impact --connection sample", "status", "connect --site-url https://example.invalid --email test@example.invalid",
        "projects", "set-project SAMPLE", "disconnect", "sync",
    ),
    "thread": ("history {ref}/TH-{thread}", "reply {ref}/TH-{thread} reply"),
    "projects thread": ("history {ref}/TH-{thread}", "reply {ref}/TH-{thread} reply"),
    "inbox": ("list", "read"),
    "attention": ("request --type decision --reason sample", "resolve --id item", "list"),
    "": ("msg operator --topic sample -m note", "ask --header Choice --question Choose --option A --option B"),
}
OFFLINE = {"ask", "projects page check", "mockups check", "mockups publish"}


def commands(ticket, other, project):
    from lens import cli

    def leaves(parser, prefix=()):
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                for name, child in action.choices.items():
                    yield from leaves(child, (*prefix, name))
                return
        yield prefix

    cases = {}
    examples = [
        (prefix + " " + example).format(ref=ticket, other=other, project=project, thread=1).split()
        for prefix, items in EXAMPLES.items() for example in items
    ]
    parser = cli.parser()
    for name in leaves(parser):
        (argv,) = [words for words in examples if tuple(words[:len(name)]) == name]
        if " ".join(name) not in OFFLINE:
            parser.parse_args(argv)
        cases[" ".join(name)] = argv
    cases["mockups publish"] = ["mockups", "publish", "preview", "-"]
    cases["mockups check"] = ["mockups", "check", "preview"]
    return cases


async def exercise(work: Path):
    from lens.domains.board.inbox import list_inbox
    from lens.domains.design_runs.fixtures import publish_fixture
    from lens.domains.board.service import BoardService
    from lens.domains.comments.reply_ingress import ReplyIngress
    from lens.domains.comments.service import CommentsService
    from lens.domains.projects.service import ProjectsService

    from lens.plugin.loader import load_bundled_plugins
    from lens.runtime.command import dispatch

    BoardService()
    CommentsService()
    ProjectsService()
    plugins = work / "plugins"
    plugins.mkdir()
    for plugin in ("lens.action-board", "lens.activity"):
        (plugins / plugin).symlink_to(ROOT / "plugins" / plugin, target_is_directory=True)
    registry = load_bundled_plugins(plugins)
    assert len(registry.plugins) == 2 and all(p.ok for p in registry.plugins), [
        (p.plugin_id, p.error) for p in registry.plugins
    ]
    project = await dispatch("projects.create_project", {"name": "sample"}, None)
    publish_fixture(work / "preview", screens=1, ticket=None)
    failures = []
    reported = set()
    callers = {"operator": {}, "agent": {"NEXUS_NAME": "sender"}, "script": {"NEXUS_NAME": "sync"}}
    for kind, env in callers.items():
        if kind != "operator":
            env.update(NEXUS_AGENT="other", NEXUS_CLIENT_KEY=secrets.token_hex(24), NEXUS_PROJECT="default")
            subprocess.run([NEXUS, "register", "--kind", "app" if kind == "script" else "agent",
                            "--agent", "other", "--name", env["NEXUS_NAME"], "--client-key", env["NEXUS_CLIENT_KEY"]],
                           stdout=subprocess.DEVNULL, check=True)

    async def run(argv, env, stdin=b"# Sample\n\nBody\n"):
        proc = await asyncio.create_subprocess_exec(
            CLI, *argv, cwd=work, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(proc.communicate(stdin), timeout=35)
        assert proc.returncode >= 0 and b"Traceback" not in err, (argv, err)
        return proc.returncode, out, err

    ingress = ReplyIngress(app_handle=None)
    for phase in ("connected", "closed", "restarted"):
        if phase != "closed":
            status = await ingress.start()
            assert status.state == "listening", status
        if phase == "connected":
            from lens.domains.projects.needs_you import (
                NeedsYouVerificationResult, register_needs_you_action_verifier,
            )

            target = work / "requested-file"
            def verify_file(item):
                if item.dedupe_key == "create-file" and not target.is_file():
                    return NeedsYouVerificationResult(
                        status="failed", detail="Requested file is missing", checker="file", checked_at=1,
                    )

            unregister = register_needs_you_action_verifier(verify_file)
            try:
                rc, out, err = await run([
                    "attention", "request", "--type", "action", "--reason", "Create file",
                    "--dedupe-key", "create-file", "--action-kind", "command", "--command", "touch requested-file",
                ], os.environ)
                assert not rc, (out, err)
                rc, out, err = await run([
                    "attention", "resolve", "--dedupe-key", "create-file", "--verify",
                ], os.environ)
                assert rc and not out and b"Requested file is missing" in err, (rc, out, err)
                assert b"attention resolve --help" in err, err
                rc, out, err = await run(["attention", "list"], os.environ)
                assert not rc and b"create-file" in out, (rc, out, err)
                print("Verified refusal left action open", flush=True)
            finally:
                unregister()
            refs = []
            for title in ("Sample request", "Companion task"):
                rc, out, err = await run([
                    "projects", "ticket", "create", "--project", "sample", "--type", "issue",
                    "--title", title, "--distinct-reason", "independent fixture",
                ], os.environ)
                assert not rc and out.strip(), (rc, out, err)
                refs.append(out.decode().strip())
            cases = commands(*refs, project.id)
        if phase == "restarted":
            subprocess.run([NEXUS, "daemon", "restart"], check=True)
        for role, markers in callers.items():
            env = os.environ | markers
            who = subprocess.run([NEXUS, "--json", "whoami"], env=env, capture_output=True, text=True)
            identity = json.loads(who.stdout) if not who.returncode else {}
            print(phase, role, identity.get("tier"), identity.get("presence"), flush=True)
            if role != "script":
                assert identity.get("id") and identity["name"] == markers.get("NEXUS_NAME", "operator")
            else:
                assert not identity.get("id") and identity.get("sessionId") != "local-operator"
            ticket = cases["projects ticket show"][-1]
            for words, hint in (
                (["get", ticket], b"projects ticket show"),
                (["show", ticket, "--status", "todo"], b"projects ticket show --help"),
                (["update", ticket, "x" * 501], b"500"),
                (["update", ticket, "note", "--who", "override"], b"--who"),
            ):
                rc, out, err = await run(["projects", "ticket", *words], env)
                assert rc and not out and hint in err, (words, rc, out, err)

            passed = []
            for name, argv in cases.items():
                if name == "mockups publish":
                    rc, out, err = await run(argv, env, b'{"expectedGeneration":0}')
                    assert rc and json.loads(err)["code"] == "stale_generation"
                    continue
                rc, out, err = await run(argv, env)
                if not rc:
                    passed.append(name)
                if name in OFFLINE:
                    assert not rc and out, (name, rc, err)
                    continue
                if rc and f"lens-cmd {name} --help".encode() not in err:
                    failures.append((phase, role, name, "no hint", err[-250:]))
                if rc and phase == "connected" and role != "script" and name not in reported:
                    reported.add(name)
                    print(name, err.decode(errors="replace").strip()[:190], flush=True)
                if role == "script":
                    assert rc and b"Nexus" in err, (phase, name, err)
                elif phase == "closed":
                    assert rc and b"whoami" not in err, (name, rc, err)
                elif name in {"task-board list", "projects ticket list", "projects ticket show", "projects ticket search", "msg", "inbox list", "attention list"}:
                    assert not rc, (phase, role, name, err)
                if role != "script" and phase != "closed" and name == "msg":
                    entry = next(m for m in list_inbox("operator", unread_only=False) if m["id"] == json.loads(out)["inboxId"])
                    assert entry["senderId"] == identity["name"], entry
            print(phase, role, "ran", len(cases), "succeeded", passed, flush=True)
        rc, _, err = await run(["projects", "ticket", "list"], os.environ | {"NEXUS_CLIENT_KEY": secrets.token_hex(24)})
        assert rc and b"Nexus" in err, err
        if phase != "closed":
            await ingress.stop()
    print("unexpected:", failures, flush=True)
    assert not failures


def main():
    if not Path("/.dockerenv").exists() or set(os.listdir("/sys/class/net")) != {"lo"}:
        raise SystemExit("Run only in an offline disposable container.")
    with TemporaryDirectory(prefix="cli-") as folder:
        work = Path(folder)
        os.environ.clear()
        os.environ.update(HOME=folder, NEXUS_HOME=str(work / "nexus"), LENS_DATA_HOME=str(work / "lens"),
                          NEXUS_BIN=str(NEXUS), LENS_PYTHON=sys.executable, PATH=f"{ROOT}:/usr/local/bin:/usr/bin:/bin")
        (work / "lens").mkdir(mode=0o700)
        sys.path.insert(0, str(ROOT / "src-tauri/src-python"))
        subprocess.run([NEXUS, "daemon", "start"], check=True)
        try:
            asyncio.run(exercise(work))
        finally:
            subprocess.run([NEXUS, "daemon", "stop"], check=True)


if __name__ == "__main__":
    main()
