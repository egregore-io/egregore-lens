"""Lens project, ticket, task-board and communication commands.

The running Lens owns all data access. This command never opens its database.
"""
from __future__ import annotations

import argparse
import asyncio
import difflib
import json
import os
import re
import socket
import stat
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Mapping, NamedTuple
from urllib.parse import parse_qs, urlsplit

if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_TICKET_COMMANDS = {
    "done-check": "projects.ticket_done_check",
    "review": "projects.ticket_review",
    "nudge": "projects.ticket_nudge",
}
STATES = ("backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled")
KINDS = ("note", "started", "sent_to_review", "held", "passed", "shipped", "blocked")


class CliError(RuntimeError):
    def __init__(self, message: str, code: int = 2):
        super().__init__(message)
        self.code = code


class Caller(NamedTuple):
    id: str
    name: str
    session_id: str
    kind: str


def resolve_caller() -> Caller:
    """Ask Nexus once per invocation. Only Nexus handles the session proof."""
    try:
        result = subprocess.run(
            [os.environ.get("NEXUS_BIN") or "nexus", "--json", "whoami"],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=5, check=True,
        )
        identity = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise CliError("Cannot verify the caller. Start Nexus and check nexus --json whoami.") from exc
    if not isinstance(identity, dict):
        raise CliError("Invalid Nexus response. Check nexus --json whoami.")
    session = identity.get("sessionId")
    actor = identity.get("id")
    name = identity.get("name") or actor
    if any(not isinstance(value, str) or not value.strip() or not value.isprintable()
           for value in (session, actor, name)):
        raise CliError("Nexus did not return a verified identity. Update Nexus and run nexus --json whoami.")
    agent = identity.get("agentId")
    if session == "local-operator":
        kind = "user"
        if agent or identity.get("tier") != "admin" or any(
            os.environ.get(key) for key in ("NEXUS_SESSION_ID", "NEXUS_AGENT_ID", "NEXUS_CLIENT_KEY", "NEXUS_NAME")
        ):
            raise CliError("Nexus returned the operator for an agent session. Reopen the agent in Nexus.")
    elif identity.get("tier") == "system":
        kind = "script"
    elif agent == actor:
        kind = "agent"
    else:
        raise CliError("Nexus identity is incomplete. Reopen the session in Nexus.")
    if any(os.environ.get(key) and os.environ[key] != actual for key, actual in (
        ("NEXUS_SESSION_ID", session), ("NEXUS_AGENT_ID", actor),
    )):
        raise CliError("Nexus session changed. Reopen the session and check nexus --json whoami.")
    return Caller(actor, name if len(name) <= 120 else actor, session, kind)


def checked_result(value: Any) -> Any:
    """A successful transport can still carry a refused command."""
    if isinstance(value, dict) and value.get("cleared") is False:
        verification = value.get("verification")
        if isinstance(verification, dict) and verification.get("status") == "failed":
            detail = verification.get("detail") or "Action verification failed"
            raise CliError(f"Action still open: {detail}. Complete the action and retry with --verify.")
        # Resolving an already cleared item is an idempotent success.
        item = value.get("item")
        if isinstance(item, dict) and item.get("status") == "open":
            raise CliError("Action still open. Check lens-cmd attention list and retry.")
    if isinstance(value, dict) and (
        value.get("ok") is False or value.get("success") is False or value.get("isError") is True
        or value.get("status") == "refused"
    ):
        raise CliError(str(value.get("message") or value.get("error") or value.get("code") or "Lens refused the command"))
    return value


class UnsupportedSocketKindError(CliError):
    """Raised when the running Lens reply.sock predates ``cli_invoke`` support."""


def _supports_unix_peer_socket() -> bool:
    return hasattr(os, "geteuid") and hasattr(socket, "AF_UNIX")


def _supports_win32_peer_pipe() -> bool:
    return os.name == "nt" and os.environ.get("LENS_DISABLE_WIN32_PIPE") != "1"


def _supports_local_peer_transport() -> bool:
    return _supports_unix_peer_socket() or _supports_win32_peer_pipe()


def _windows_unsupported_message(
    plugin: str | None = None,
    noun: str | None = None,
    method: str | None = None,
) -> str:
    if (
        plugin == "task-board"
        or (plugin == "projects" and noun == "ticket")
        or (method and method.startswith(("board.", "projects.ticket")))
    ):
        return "This lens-cmd ticket command does not work on Windows yet; tell the person what needs updating instead."
    if (plugin == "projects" and noun == "page") or (method and method.startswith("projects.page")):
        return "This lens-cmd page command does not work on Windows yet; save a Markdown file in the project and send the path instead."
    if (plugin == "projects" and noun == "mockups") or (method and method.startswith("projects.project_mockups_")):
        return "This lens-cmd mockups command does not work on Windows yet; use bare 'lens-cmd mockups check|publish' or ask the person for the folder instead."
    if (
        plugin in ("thread", "msg", "msg-admin", "inbox")
        or noun == "thread"
        or (method and method.startswith("comments."))
    ):
        return "This lens-cmd thread command does not work on Windows yet; answer in the chat instead."
    return "This lens-cmd command does not work on Windows yet; tell the person in the chat instead."


def _match_project_entry(projects: list[dict[str, Any]], hint: str) -> dict[str, Any] | None:
    needle = hint.strip()
    if not needle:
        return None
    for p in projects:
        if str(p.get("id") or "") == needle:
            return p
    folded = needle.casefold()
    all_matches = [
        p for p in projects
        if str(p.get("name") or "").strip().casefold() == folded
    ]
    if not all_matches:
        return None
    active_matches = [
        p for p in all_matches
        if str(p.get("status") or "active").strip().lower() == "active"
    ]
    if len(active_matches) == 1:
        return active_matches[0]
    if len(active_matches) > 1:
        ids = ", ".join(str(p.get("id") or "") for p in active_matches)
        raise CliError(f"ambiguous project name {needle!r}; specify one of these project IDs: {ids}")
    if len(all_matches) == 1:
        return all_matches[0]
    ids = ", ".join(str(p.get("id") or "") for p in all_matches)
    raise CliError(f"ambiguous project name {needle!r}; specify one of these project IDs: {ids}")


async def _resolve_ticket_project(
    client: Any,
    explicit_project: str,
    env: Mapping[str, str] | None = None,
) -> tuple[str, str]:
    """Resolve (egregoreProjectId, project_display_name) for CLI ticket creation.

    Precedence:
      1. Explicit `--project` (matched by id or unambiguous name against `projects.list_projects`).
         Ambiguous names, unknown values, or lookup failures raise :class:`CliError` so
         display names never leak into persisted `project_id` fields.
      2. Caller's environment (`LENS_PROJECT_ID`, `LENS_PROJECT`, `NEXUS_PROJECT`).
      3. Empty `("", "")` when no project can be determined (caller notifies on stderr).
    """
    environ = os.environ if env is None else env
    explicit_hint = explicit_project.strip()
    env_hints = [
        (environ.get(key) or "").strip()
        for key in ("LENS_PROJECT_ID", "LENS_PROJECT", "NEXUS_PROJECT")
    ]
    env_hints = [h for h in env_hints if h]
    if not explicit_hint and not env_hints:
        return "", ""

    projects: list[dict[str, Any]] = []
    try:
        listed = await client.invoke("projects.list_projects", {})
        if not isinstance(listed, dict) or not isinstance(listed.get("projects"), list):
            raise CliError("project list lookup returned an invalid response")
        projects = [p for p in listed["projects"] if isinstance(p, dict)]
    except CliError:
        raise
    except Exception as exc:
        target = explicit_hint or env_hints[0]
        raise CliError(
            f"could not resolve project {target!r}: projects.list_projects failed ({type(exc).__name__}: {exc})"
        ) from exc

    if explicit_hint:
        matched = _match_project_entry(projects, explicit_hint)
        if matched is None:
            raise CliError(f"no project with id or name {explicit_hint!r}")
        return str(matched.get("id") or ""), str(matched.get("name") or "")

    for hint in env_hints:
        matched = _match_project_entry(projects, hint)
        if matched is not None:
            return str(matched.get("id") or ""), str(matched.get("name") or "")

    return "", ""


async def _resolve_project_id(client: Any, hint: str) -> str:
    """A project id from an id or a name (matched as `ticket create --project` does)."""
    projects: list[dict[str, Any]] = []
    listed = await client.invoke("projects.list_projects", {})
    if isinstance(listed, dict) and isinstance(listed.get("projects"), list):
        projects = [p for p in listed["projects"] if isinstance(p, dict)]
    matched = _match_project_entry(projects, hint)
    if matched is None:
        raise CliError(f"no project with id or name {hint.strip()!r}")
    return str(matched.get("id") or "")


_MOCKUP_TOPIC_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def mockup_topic(value: str) -> str:
    """kebab-case topic; a trailing `-mockups` is dropped (Lens checks it again)."""
    clean = value.strip()
    if clean.endswith("-mockups"):
        clean = clean[: -len("-mockups")]
    if not clean or len(clean) > 80 or not _MOCKUP_TOPIC_RE.fullmatch(clean):
        raise argparse.ArgumentTypeError(
            f"bad topic {value!r}: use kebab-case (lowercase letters, digits, single hyphens), e.g. t1747-project-folder"
        )
    return clean


def check_manual_entry(kind: str, text: str) -> None:
    from lens.project_document_rules import check_message
    for issue in check_message(kind, text):
        if issue.level == "error":
            raise CliError(str(issue))
        print(f"lens-cmd: {issue}", file=sys.stderr)


def ticket_ref(value: str) -> str:
    value = value.upper()
    if not re.fullmatch(r"T-[1-9][0-9]*", value):
        raise CliError(f"bad ticket ref {value!r} (want T-123)")
    return value


def is_idea(item: dict) -> bool:
    return bool(item.get("idea")) or "idea" in (item.get("labels") or []) or str(item.get("title", "")).lower().startswith("idea")


def assignee(item: dict) -> str:
    value = item.get("assignee") or {}
    return str(value.get("id", "")) if isinstance(value, dict) else str(value)


def row(item: dict) -> str:
    return f"{item.get('ref', '?'):>7}  {item.get('status', ''):<11} {item.get('priority') or '':<7} {assignee(item) or '-':<9} {str(item.get('title') or '')[:90]}"


def search(items: list[dict], words: str, include_ideas: bool = False) -> list[tuple[int, dict]]:
    tokens = words.lower().split()
    hits = []
    for item in items:
        hay = f"{item.get('title') or ''} {item.get('description') or ''}".lower()
        score = sum(token in hay for token in tokens)
        if score and (include_ideas or not is_idea(item)):
            hits.append((score, item))
    return sorted(hits, key=lambda hit: (-hit[0], -int(ticket_ref(hit[1]['ref'])[2:])))


def print_hits(hits: list[tuple[int, dict]], words: str, limit: int) -> None:
    for score, item in hits[:limit]:
        print(f"[{score}/{len(words.split())}] {row(item)}")
    if not hits:
        print("no matches")


class LensClient:
    """One local CDP connection; no fallback target and no mutation retries.

    CDP access is the interim command's trusted local-user transport, not agent
    authentication. Nexus supplies attribution.
    """
    def __init__(self, home: Path, endpoint: str):
        from lens.domains.comments.authority import profile_binding_for_home
        self.binding = profile_binding_for_home(home)
        parsed = urlsplit(endpoint)
        if (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "localhost", "::1")
                or parsed.username or parsed.password or parsed.query or parsed.fragment
                or parsed.path not in ("", "/")):
            raise CliError("LENS_CDP_URL must be a loopback http origin")
        self.endpoint = endpoint.rstrip("/")
        self.sequence = 0
        self.session = self.ws = None

    async def __aenter__(self):
        import aiohttp
        self.session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30), trust_env=False)
        try:
            async with self.session.get(self.endpoint + "/json", allow_redirects=False) as response:
                response.raise_for_status()
                targets = await response.json()
            # A missing or ambiguous app bridge is a refusal, never an arbitrary
            # browser-tab fallback. Only a read-only identity probe is sent here.
            matches = []
            for target in targets:
                if target.get("type") != "page":
                    continue
                url = target.get("webSocketDebuggerUrl", "")
                parsed = urlsplit(url)
                if parsed.scheme != "ws" or parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
                    continue
                candidate = await self.session.ws_connect(url, max_msg_size=4 * 1024 * 1024)
                self.ws = candidate
                try:
                    context = await self.invoke("projects.cli_context", {})
                    if context.get("profile_binding") == self.binding:
                        matches.append((candidate, urlsplit(target.get("url", ""))))
                    else:
                        await candidate.close()
                except (CliError, aiohttp.ClientError, TimeoutError, ValueError):
                    await candidate.close()
            if len(matches) > 1:
                # Windows popped out of one app load its address with their own id.
                # They are that app, and its main window answers for it.
                main = [match for match in matches if "lensWindow" not in parse_qs(match[1].query)]
                if len(main) == 1 and all(address[:3] == main[0][1][:3] for _, address in matches):
                    for candidate, _ in matches:
                        if candidate is not main[0][0]:
                            await candidate.close()
                    matches = main
            if len(matches) != 1:
                for candidate, _ in matches:
                    await candidate.close()
                raise CliError("expected one compatible Lens for --home; missing, incompatible or ambiguous app (no write sent)")
            self.ws = matches[0][0]
            return self
        except BaseException:
            await self.session.close()
            raise

    async def __aexit__(self, *exc):
        await self.session.close()

    async def invoke(self, method: str, args: dict):
        if method == "comments.entries_list" and getattr(self, "shared_discussions", None) is False:
            if await self.invoke("board.shared_discussions_enabled", {}) is not False:
                raise CliError("Discussion store changed while reading history")
        self.sequence += 1
        request_id = self.sequence
        expression = "window.lensElectron.invoke(" + json.dumps(method) + "," + json.dumps(args, ensure_ascii=True) + ")"

        async def _eval():
            await self.ws.send_json({"id": request_id, "method": "Runtime.evaluate", "params": {
                "expression": expression, "awaitPromise": True, "returnByValue": True,
            }})
            async for message in self.ws:
                if message.type.name != "TEXT":
                    raise CliError("Lens IPC disconnected; outcome may be unknown, not retried")
                result = json.loads(message.data)
                if result.get("id") != request_id:
                    continue
                evaluation = result.get("result", {})
                if result.get("error") or evaluation.get("exceptionDetails"):
                    detail = result.get("error") or evaluation["exceptionDetails"]
                    raise CliError("Lens IPC failed (not retried): " + json.dumps(detail, ensure_ascii=False))
                value = evaluation.get("result", {})
                if "value" not in value:
                    raise CliError("Lens IPC returned no result (not retried)")
                return checked_result(value["value"])
            raise CliError("Lens IPC closed; outcome may be unknown, not retried")

        return await asyncio.wait_for(_eval(), timeout=30)


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            raise OSError("unexpected EOF from Lens local endpoint")
        buf.extend(chunk)
    return bytes(buf)


class UnixSocketBoardClient:
    """Pure-stdlib (Python 3.10+, zero third-party deps) client over the running Lens's
    0600 Unix socket (``<home>/comment-reply/reply.sock``). Used for ``inbox``, ``msg``,
    ``attention``, and fast ``projects`` ticket/thread/page CLI calls.
    Never opens ui-cache.sqlite3 directly."""

    _CLI_RESPONSE_FRAME_MAX = 16 * 1024 * 1024
    _LEGACY_RESPONSE_FRAME_MAX = 512 * 1024

    _METHOD_TO_KIND = {
        "board.inbox_list": "board_inbox_list",
        "board.inbox_read": "board_inbox_read",
        "board.msg_send": "board_msg_send",
        "board.msg_infraction_record": "board_msg_infraction_record",
        "board.msg_shadow_ban_lift": "board_msg_shadow_ban_lift",
        "board.msg_attention_list": "board_msg_attention_list",
        "board.msg_attention_mark_reported": "board_msg_attention_mark_reported",
        "projects.needs_you_request": "needs_you_request",
        "projects.needs_you_resolve": "needs_you_resolve",
        "projects.needs_you_list": "needs_you_list",
    }

    _CLI_INVOKE_METHODS = frozenset({
        "projects.list_projects",
        "projects.ref_lookup",
        "projects.action_items_list",
        "projects.action_items_archived_list",
        "projects.search_content",
        "projects.command_scope",
        "projects.action_items_search",
        "projects.action_items_search_rebuild",
        "projects.action_item_create",
        "projects.action_item_update",
        "projects.action_item_label",
        "projects.action_item_updates_list",
        "projects.action_item_update_add",
        "projects.action_item_archive",
        "projects.action_item_restore",
        "projects.action_item_link_add",
        "projects.ticket_done_check",
        "projects.ticket_review",
        "projects.ticket_work_link",
        "task_board.invoke",
        "plugins.tool_invoke",
        "projects.ticket_nudge",
        "projects.action_item_check_duplicates",
        "projects.action_dedupe_sweep",
        "projects.action_dedupe_sweep_schedule_get",
        "projects.action_dedupe_sweep_schedule_set",
        "projects.project_doc_write",
        "projects.project_doc_rename",
        "projects.project_mockups_path",
        "projects.project_mockups_new",
        "comments.thread_resolve",
        "comments.threads_list",
        "comments.entries_list",
        "comments.agent_reply",
        "board.links_list",
        "board.link_reattribute",
        "board.backfill_git_work",
        "board.jira_connections",
        "board.jira_status",
        "board.jira_connect",
        "board.jira_list_projects",
        "board.jira_project_links",
        "board.jira_link_project",
        "board.jira_set_inbound",
        "board.jira_resolve_conflict",
        "board.jira_list_statuses",
        "board.jira_set_project",
        "board.jira_set_status_mapping",
        "board.jira_list_users",
        "board.jira_list_people",
        "board.jira_upsert_person",
        "board.jira_link_person",
        "board.jira_disconnect_impact",
        "board.jira_disconnect",
        "board.jira_sync_now",
        "activity.review_reminder_check",
    })

    binding: str | None = None

    def __init__(self, home: Path):
        self.home = Path(os.path.abspath(home.expanduser()))
        self.sock_path = self.home / "comment-reply" / "reply.sock"
        self.shared_discussions: bool | None = None

    def _call(self, method: str, args: dict) -> Any:
        use_win32_pipe = _supports_win32_peer_pipe()
        if not use_win32_pipe and not _supports_unix_peer_socket():
            raise CliError(_windows_unsupported_message(method=method))
        kind = self._METHOD_TO_KIND.get(method)
        is_cli_invoke = False
        if kind is not None:
            payload = {"v": 1, "kind": kind, **{k: v for k, v in args.items() if v is not None}}
            max_resp = self._LEGACY_RESPONSE_FRAME_MAX
        elif method in self._CLI_INVOKE_METHODS:
            is_cli_invoke = True
            if method == "comments.entries_list" and self.shared_discussions is not None:
                args = {**args, "expected_shared_discussions": self.shared_discussions}
            payload = {"v": 1, "kind": "cli_invoke", "method": method, "args": args}
            max_resp = self._CLI_RESPONSE_FRAME_MAX
        else:
            raise CliError(f"unsupported board unix-socket method {method!r}")
        encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        frame = struct.pack(">I", len(encoded)) + encoded
        if use_win32_pipe:
            from lens.domains.comments.win32_peer_pipe import (
                pipe_name_for_home,
                win32_named_pipe_round_trip,
            )

            pipe_path = pipe_name_for_home(self.home)
            try:
                response = win32_named_pipe_round_trip(
                    pipe_path,
                    frame,
                    timeout=30.0 if is_cli_invoke else 15.0,
                    max_response=max_resp,
                )
            except FileNotFoundError as exc:
                raise CliError(
                    f"Lens is not running for {self.home} (missing {pipe_path}); start Lens first"
                ) from exc
            except (EOFError, TimeoutError, OSError, ValueError) as exc:
                raise CliError(f"Could not reach Lens local endpoint: {exc}") from exc
        else:
            try:
                st = os.lstat(self.sock_path)
            except FileNotFoundError as exc:
                raise CliError(
                    f"Lens is not running for {self.home} (missing {self.sock_path}); start Lens first"
                ) from exc
            if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid() or (stat.S_IMODE(st.st_mode) & 0o077):
                raise CliError("Lens local endpoint has unsafe ownership or permissions")
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                    sock.settimeout(30.0 if is_cli_invoke else 15.0)
                    sock.connect(str(self.sock_path))
                    sock.sendall(frame)
                    header = _recv_exact(sock, 4)
                    (length,) = struct.unpack(">I", header)
                    if length == 0 or length > max_resp:
                        raise CliError("Invalid response length from Lens local endpoint")
                    raw = _recv_exact(sock, length)
            except (FileNotFoundError, ConnectionRefusedError) as exc:
                raise CliError(f"Lens is not running for {self.home}; start Lens first") from exc
            except OSError as exc:
                raise CliError(f"Could not reach Lens local endpoint: {exc}") from exc
            try:
                response = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise CliError("Invalid JSON response from Lens local endpoint") from exc
        if method in {"comments.thread_resolve", "comments.entries_list"} and isinstance(response, dict):
            mode = response.get("shared_discussions")
            if method == "comments.thread_resolve":
                # Only a positive legacy answer may use the former task lookup.
                self.shared_discussions = mode if type(mode) is bool else None
            elif self.shared_discussions is not None and mode is not self.shared_discussions:
                raise CliError("Discussion store changed while reading history")
        if not isinstance(response, dict) or not response.get("ok"):
            message = response.get("message") if isinstance(response, dict) else None
            code = response.get("code") if isinstance(response, dict) else None
            if is_cli_invoke and code == "invalid" and not message:
                raise UnsupportedSocketKindError("Running Lens predates cli_invoke over reply.sock")
            raise CliError(str(message or code or "Lens refused the local CLI request"))
        if is_cli_invoke:
            return checked_result(response.get("result"))
        return checked_result(response)

    async def invoke(self, method: str, args: dict):
        return self._call(method, args)


async def load(client, ref: str) -> dict:
    result = await client.invoke("projects.ref_lookup", {"ref": ticket_ref(ref)})
    item = result.get("task")
    if not item:
        raise CliError(f"{ref} not found")
    if not _ticket(item):
        raise CliError(f"{ref} is a general item. Use lens-cmd task-board get {item['id']}")
    return item


def _ticket(item):
    return (item.get("metadata") or {}).get("workShape") != "general"


async def _required_project(client, project):
    hint = project.strip() if project is not None else next((os.getenv(k, "").strip() for k in
                            ("LENS_PROJECT_ID", "LENS_PROJECT", "NEXUS_PROJECT")
                            if os.getenv(k, "").strip()), "")
    projects = (await client.invoke("projects.list_projects", {}))["projects"]
    names = sorted(p["name"] for p in projects if p.get("id") and (p.get("name") or "").strip())
    match = _match_project_entry(projects, hint) if hint else None
    if not match or not match.get("id") or not (match.get("name") or "").strip():
        if not hint:
            raise CliError("missing --project. Valid projects: " + (", ".join(names) or "(none)"))
        nearest = difflib.get_close_matches(hint, names, n=5, cutoff=0)
        raise CliError(f"unknown project {hint!r}. Nearest projects: " + (", ".join(nearest) or "(none)"))
    return match["id"], match["name"]


async def threads(client, item: dict) -> list[dict]:
    result, before = [], None
    while True:
        args = {"subject": {"kind": "task", "taskId": item["id"]}, "entry_limit": 1, "thread_limit": 50}
        if before is not None:
            args["threads_before"] = before
        page = await client.invoke("comments.threads_list", args)
        result.extend(page["threads"])
        next_before = page.get("threads_before")
        if next_before is None:
            return result
        if before is not None and next_before >= before:
            raise CliError("Lens returned a non-advancing thread cursor")
        before = next_before


_THREAD_REF_RE = re.compile(r"(?:([TD]-[1-9][0-9]{0,15})/)?(TH-[1-9][0-9]{0,15})(?::(?!000)[0-9a-f]{3}){0,32}")


async def _execute_thread_command(args: argparse.Namespace, client: Any, stdin: Any) -> None:
    root, colon, suffix = args.ref.strip().partition(":")
    # Only legacy root aliases are case-insensitive. Preserve the suffix
    # byte-for-byte for the shared address parser in the host.
    ref = root.upper() + colon + suffix
    match = _THREAD_REF_RE.fullmatch(ref)
    if not match or any(int(part.split("-")[1]) > 2**53 - 1 for part in match.groups() if part):
        raise CliError("name a discussion like TH-628, T-123/TH-4, or D-12/TH-3")
    if args.verb == "reply":
        raw_text = getattr(args, "text", None)
        body = raw_text if raw_text is not None else stdin.read()
        if not body.strip() or len(body) > 8000:
            raise CliError("reply body must contain 1–8000 characters")
        result = await client.invoke("comments.agent_reply", {
            "ref": ref,
            "body": body,
            "who": args.caller.name,
            "expected_profile_binding": client.binding,
        })
        print(json.dumps(result, ensure_ascii=False))
        return

    subject_ref, thread_ref = match.group(1), match.group(2)
    resolved_thread: dict[str, Any] | None = None
    details: dict[str, Any] = {}
    try:
        resolved = await client.invoke("comments.thread_resolve", {"ref": ref})
        if isinstance(resolved, dict) and isinstance(resolved.get("thread"), dict):
            resolved_thread = resolved["thread"]
            details = {k: resolved[k] for k in ("location", "entry", "pendingFor") if resolved.get(k) is not None}
    except (CliError, RuntimeError, ValueError, KeyError) as exc:
        if (not colon and getattr(client, "shared_discussions", None) is False
                and subject_ref and subject_ref.startswith("T-") and "invalid" in str(exc).lower()):
            item = await load(client, subject_ref)
            page = next((p for p in await threads(client, item) if p["thread"]["ref"] == thread_ref), None)
            if page is not None:
                resolved_thread = page["thread"]
        else:
            raise
    if resolved_thread is None:
        raise CliError(f"{ref} not found")
    # Where it is and what it is about come first: the message to the agent names only the place.
    header = {**{k: details[k] for k in ("location",) if k in details}, **resolved_thread, **details}
    entries, before = [], None
    while True:
        request = {"thread_id": resolved_thread["id"], "limit": 100}
        if before is not None:
            request["before"] = before
        result = await client.invoke("comments.entries_list", request)
        if (result.get("thread_id") != resolved_thread["id"] and
                ("thread_id" in result or getattr(client, "shared_discussions", None) is True)):
            raise CliError("Lens returned history for another discussion")
        entries = result["entries"] + entries
        next_before = result.get("before")
        if next_before is None:
            break
        if type(next_before) is not int or next_before < 1 or (before is not None and next_before >= before):
            raise CliError("Lens returned a non-advancing entry cursor")
        before = next_before
    print(json.dumps(header, ensure_ascii=False))
    for entry in entries:
        print(json.dumps(entry, ensure_ascii=False))


async def execute(args, client, stdin) -> None:
    verb = getattr(args, "verb", None)
    if args.plugin == "search":
        if args.caller.kind == "script":
            raise CliError("Search requires a verified agent or operator. Run nexus --json whoami.")
        if not 1 <= args.limit <= 50 or not 1 <= len(args.query.strip()) <= 200:
            raise CliError("Use 1–200 search characters and --limit 1–50. Try lens-cmd search --help.")
        result = await client.invoke("projects.search_content", {
            "query": args.query.strip(), "limit": args.limit, "expectedActor": args.caller.id,
        })
        if args.json:
            print(json.dumps(result, ensure_ascii=False))
        else:
            for hit in result["matches"]:
                location = f'  {hit["file"]}:{hit["line"]}' if "file" in hit else ""
                print(f'{hit["kind"]}  {hit["title"]}{location}  {hit["link"]}')
                if hit["snippet"]:
                    print(f'  {hit["snippet"]}')
            if not result["matches"]:
                print("No matching project content.")
        return
    if args.plugin == "task-board":
        from lens import cli_task_board
        return await cli_task_board.execute(args, client)
    if args.plugin == "activity":
        from lens import cli_activity
        return await cli_activity.execute(args, client)
    if args.plugin == "thread":
        return await _execute_thread_command(args, client, stdin)
    if args.plugin == "msg":
        if getattr(args, "require_urgency", False) and not getattr(args, "urgency", None):
            raise CliError(
                "--urgency is required for 'lens-cmd msg send' (choices: normal, high). Nothing was sent."
            )
        if getattr(args, "urgency", None) is not None and not str(getattr(args, "reason", "") or "").strip():
            raise CliError("--reason is required with --urgency. Nothing was sent.")
        body_text = args.message if args.message is not None else stdin.read().strip()
        if not body_text.strip():
            raise CliError("provide a message with -m or stdin")
        payload = {
            "to": args.to,
            "priority": args.priority,
            "topic": args.topic,
            "body": body_text,
            "sender": args.caller.name,
        }
        if getattr(args, "urgency", None) is not None:
            payload["urgency"] = args.urgency
        if getattr(args, "reason", None) is not None:
            payload["reason"] = args.reason
        if getattr(args, "expect_answer", False):
            payload["answerExpected"] = True
        if getattr(args, "reply_with", ""):
            payload["replyWith"] = args.reply_with
        if getattr(args, "link", ""):
            payload["link"] = args.link
        if getattr(args, "envelope", False):
            payload["envelope"] = True
        res = await client.invoke("board.msg_send", payload)
        if isinstance(res, dict) and res.get("ticketHint"):
            print(f"lens-cmd: {res['ticketHint']}", file=sys.stderr)
        print(json.dumps(res, ensure_ascii=False))
        return
    if args.plugin == "msg-admin":
        if args.verb == "infraction":
            payload = {
                "agentId": args.agent,
                "reason": args.reason,
                "issuedBy": args.caller.name,
            }
            if args.message_id:
                payload["messageId"] = args.message_id
            if args.note:
                payload["note"] = args.note
            res = await client.invoke("board.msg_infraction_record", payload)
            print(json.dumps(res, ensure_ascii=False))
            return
        if args.verb == "shadow-ban-lift":
            res = await client.invoke("board.msg_shadow_ban_lift", {
                "agentId": args.agent,
                "liftedBy": args.caller.name,
            })
            print(json.dumps(res, ensure_ascii=False))
            return
        if args.verb == "attention":
            payload = {
                "unreportedOnly": not args.all,
            }
            if args.recipient:
                payload["recipient"] = args.recipient
            if args.limit is not None:
                payload["limit"] = args.limit
            res = await client.invoke("board.msg_attention_list", payload)
            if args.json:
                print(json.dumps(res, ensure_ascii=False))
                return
            items = res.get("items") or []
            if not items:
                print("(no held attention items)")
                return
            for item in items:
                link_part = f" ({item['link']})" if item.get("link") else ""
                print(f"{item['id']}  {item['from']}: {item['reason']} — {item['line']}{link_part}")
            return
    if args.plugin == "inbox":
        recipient = (args.recipient or args.caller.name).strip()
        if not recipient:
            raise CliError("Pass a nonempty recipient.")
        if args.verb == "list":
            res = await client.invoke("board.inbox_list", {
                "recipient": recipient,
                "unreadOnly": not args.all,
            })
            msgs = res.get("messages") or []
            if not msgs:
                print("(inbox empty)")
                return
            for m in msgs:
                print(f"{m.get('id', '-')}  [{m['topic']}] ({m['priority']}) {m['senderId']}: {m['body']}")
            return
        if args.verb == "read":
            res = await client.invoke("board.inbox_read", {
                "recipient": recipient,
                "messageIds": args.ids or None,
            })
            print(json.dumps(res, ensure_ascii=False))
            return
    if args.plugin == "attention":
        if args.verb == "request":
            metadata = None
            if args.metadata is not None:
                try:
                    parsed = json.loads(args.metadata)
                except ValueError as exc:
                    raise CliError(f"--metadata must be valid JSON: {exc}") from exc
                if not isinstance(parsed, dict):
                    raise CliError("--metadata must be a JSON object")
                metadata = parsed
            payload: dict = {
                "type": args.type,
                "reason": args.reason,
                "who": args.caller.name,
            }
            if args.link:
                payload["link"] = args.link
            if args.detail:
                payload["detail"] = args.detail
            if args.project is not None:
                payload["projectId"] = args.project
            if args.dedupe_key:
                payload["dedupeKey"] = args.dedupe_key
            if args.version_key:
                payload["versionKey"] = args.version_key
            if args.action_kind:
                payload["actionKind"] = args.action_kind
            if args.command:
                payload["command"] = args.command
            if args.cwd:
                payload["cwd"] = args.cwd
            if args.sign_in_url:
                payload["signInUrl"] = args.sign_in_url
            ask_user = None
            if args.ask_user is not None:
                try:
                    parsed_ask = json.loads(args.ask_user)
                except ValueError as exc:
                    raise CliError(f"--ask-user must be valid JSON: {exc}") from exc
                if not isinstance(parsed_ask, dict):
                    raise CliError("--ask-user must be a JSON object")
                ask_user = parsed_ask
            if args.session_id:
                payload["sessionId"] = args.session_id
            if args.message_id:
                payload["messageId"] = args.message_id
            if args.gateway_url:
                payload["gatewayUrl"] = args.gateway_url
            if ask_user is not None:
                payload["askUser"] = ask_user
            if args.ask_user_set_id:
                payload["askUserSetId"] = args.ask_user_set_id
            if metadata is not None:
                payload["metadata"] = metadata
            res = await client.invoke("projects.needs_you_request", payload)
            print(json.dumps(res, ensure_ascii=False))
            return
        if args.verb == "resolve":
            if not args.id and not args.dedupe_key:
                raise CliError("provide --id or --dedupe-key to resolve an attention item")
            payload = {
                "who": args.caller.name,
                "dismiss": bool(args.dismiss),
            }
            if args.id:
                payload["id"] = args.id
            if args.dedupe_key:
                payload["dedupeKey"] = args.dedupe_key
            if args.reason:
                payload["resolutionReason"] = args.reason
            if args.verify is not None:
                payload["verify"] = bool(args.verify)
            if args.force:
                payload["force"] = True
            if args.notify_agent is not None:
                payload["notifyAgent"] = bool(args.notify_agent)
            res = await client.invoke("projects.needs_you_resolve", payload)
            print(json.dumps(res, ensure_ascii=False))
            return
        if args.verb == "list":
            payload = {"includeResolved": bool(args.include_resolved)}
            if args.project:
                payload["projectId"] = args.project
            if args.type:
                payload["types"] = [args.type]
            if args.limit is not None:
                payload["limit"] = args.limit
            res = await client.invoke("projects.needs_you_list", payload)
            print(json.dumps(res, ensure_ascii=False))
            return
    if args.noun == "mockups":
        # each project's own mock-ups folder (`<project home>/mockups/<topic>-mockups/`).
        project_id = await _resolve_project_id(client, args.project)
        if verb == "path":
            result = await client.invoke("projects.project_mockups_path", {"project_id": project_id})
        else:
            result = await client.invoke("projects.project_mockups_new", {
                "project_id": project_id,
                "topic": args.topic,
                "owner": args.caller.name,
            })
        print(result["path"])
        return
    if args.noun == "page" and verb == "link-decisions":
        from lens.appspace import resolve_lens_data_home
        from lens.project_decision_links import link_decisions
        result = await link_decisions(
            client, home=(args.home or resolve_lens_data_home()).expanduser(),
            project=args.project, slug=args.slug, who=args.caller.name, expected_sha256=args.expected_sha256,
        )
        print(json.dumps(result, ensure_ascii=False))
        return
    if args.noun == "page" and verb == "save":
        content = stdin.read()
        if not content.strip():
            raise CliError("Provide the whole page on stdin.")
        if not args.slug and not args.create_only:
            raise CliError("Provide the existing page slug when updating with --expected-sha256.")
        result = await client.invoke("projects.project_doc_write", {
            "project_id": args.project, "kind": args.kind, "slug": args.slug or "",
            "author": args.caller.name, "content": content,
            **({"create_only": True} if args.create_only else {"expected_sha256": args.expected_sha256}),
        })
        payload = {"path": result["path"], "sha256": result["sha256"]}
        if result.get("slug"):
            payload["slug"] = result["slug"]
        if result.get("kind") in ("plans", "docs", "reports") and result.get("project_id") and result.get("slug"):
            payload["link"] = f"lens://project/{result['project_id']}/{result['kind']}/{result['slug']}"
        print(json.dumps(payload, ensure_ascii=False))
        return
    if args.noun == "page" and verb == "rename":
        if not args.new_slug and not args.title:
            raise CliError("Provide --title (to generate the new file name) or a target slug.")
        result = await client.invoke("projects.project_doc_rename", {
            "project_id": args.project, "kind": args.kind, "slug": args.slug,
            "new_slug": args.new_slug or "", "author": args.caller.name,
            **({"new_title": args.title} if args.title else {}),
            **({"expected_sha256": args.expected_sha256} if args.expected_sha256 else {}),
        })
        payload = {"path": result["path"], "slug": result["slug"], "sha256": result["sha256"]}
        if result.get("redirected_from"):
            payload["redirected_from"] = result["redirected_from"]
        if result.get("kind") in ("plans", "docs", "reports") and result.get("project_id") and result.get("slug"):
            payload["link"] = f"lens://project/{result['project_id']}/{result['kind']}/{result['slug']}"
        print(json.dumps(payload, ensure_ascii=False))
        return
    if args.noun == "jira":
        if verb == "connections":
            res = await client.invoke("board.jira_connections", {})
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "project-links":
            res = await client.invoke("board.jira_project_links", {
                "includeDefault": bool(getattr(args, "include_default", False)),
            })
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "disconnect-impact":
            res = await client.invoke("board.jira_disconnect_impact", {"connectionId": args.connection})
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Failed to inspect Jira disconnect impact"))
            print(json.dumps(res, ensure_ascii=False))
            return
        connection_id = str(getattr(args, "connection", "") or "").strip()
        raw_project = getattr(args, "project", None) or ""
        project_id = ""
        if raw_project or not connection_id:
            project_id, _project_name = await _resolve_ticket_project(client, raw_project)
        if verb == "status":
            res = await client.invoke("board.jira_status", {"projectId": project_id})
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "connect":
            token = ""
            if getattr(args, "token_file", None):
                token = Path(args.token_file).expanduser().read_text(encoding="utf-8").strip()
            elif os.environ.get("LENS_JIRA_TOKEN"):
                token = os.environ["LENS_JIRA_TOKEN"].strip()
            elif not stdin.isatty():
                token = stdin.read().strip()
            payload_c: dict[str, Any] = {}
            if connection_id:
                payload_c["connectionId"] = connection_id
            elif raw_project:
                payload_c["projectId"] = project_id
            if getattr(args, "label", None) is not None:
                payload_c["label"] = args.label
            if getattr(args, "site_url", None):
                payload_c["siteUrl"] = args.site_url
            if getattr(args, "email", None):
                payload_c["email"] = args.email
            if token:
                payload_c["token"] = token
            elif not connection_id:
                raise CliError("Provide Jira API token via --token-file, LENS_JIRA_TOKEN, or stdin")
            res = await client.invoke("board.jira_connect", payload_c)
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Jira connect failed"))
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "projects":
            payload_lp = {"connectionId": connection_id} if connection_id else {"projectId": project_id}
            res = await client.invoke("board.jira_list_projects", payload_lp)
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Failed to list Jira projects"))
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "link-project":
            payload_link: dict[str, Any] = {
                "projectId": project_id,
                "connectionId": connection_id or None,
                "jiraProjectKey": getattr(args, "jira_project_key", None) or None,
            }
            if getattr(args, "project_name", None):
                payload_link["jiraProjectName"] = args.project_name
            res = await client.invoke("board.jira_link_project", payload_link)
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Failed to link Jira project"))
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "set-project":
            payload_sp: dict[str, Any] = {
                "projectId": project_id,
                "projectKey": args.project_key,
            }
            if getattr(args, "project_name", None):
                payload_sp["projectName"] = args.project_name
            res = await client.invoke("board.jira_set_project", payload_sp)
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Failed to set Jira project"))
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "disconnect":
            payload_d = {"connectionId": connection_id} if connection_id else {"projectId": project_id}
            res = await client.invoke("board.jira_disconnect", payload_d)
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Failed to disconnect Jira"))
            print(json.dumps(res, ensure_ascii=False))
            return
        if verb == "sync":
            payload_sy: dict[str, Any] = {
                "includeDone": bool(getattr(args, "include_done", False)),
            }
            if connection_id:
                payload_sy["connectionId"] = connection_id
            if raw_project or not connection_id:
                payload_sy["projectId"] = project_id
            if getattr(args, "item", None):
                target_item = await load(client, args.item)
                payload_sy["itemId"] = target_item["id"]
            res = await client.invoke("board.jira_sync_now", payload_sy)
            print(json.dumps(res, ensure_ascii=False))
            if not res.get("ok"):
                raise CliError(str(res.get("error") or "Jira sync finished with errors"))
            return
    if args.noun == "thread":
        return await _execute_thread_command(args, client, stdin)

    if verb == "reattribute":
        target = ticket_ref(args.target)
        from_ref = ticket_ref(args.from_ticket) if args.from_ticket else None
        subject = args.subject.strip()
        payload: dict = {"toItemRef": target, "fromItemRef": from_ref}
        if subject.startswith("lnk_"):
            payload["linkId"] = subject
        elif re.fullmatch(r"[0-9a-fA-F]{7,40}", subject):
            payload["commitSha"] = subject
        else:
            payload["toRef"] = subject
        result = await client.invoke("board.link_reattribute", payload)
        if not result.get("ok"):
            raise CliError(str(result.get("message") or "reattribute failed"))
        print(json.dumps(result, ensure_ascii=False))
        return
    if verb == "backfill-git-work":
        payload = {
            "since": args.since,
            "dryRun": bool(args.dry_run),
            "maxFiles": args.max_files,
        }
        if args.recordings_dir:
            payload["recordingsDirs"] = [str(Path(p).expanduser()) for p in args.recordings_dir]
        result = await client.invoke("board.backfill_git_work", payload)
        if not result.get("ok"):
            raise CliError(str(result.get("message") or "backfill failed"))
        print(json.dumps(result, ensure_ascii=False))
        return

    if verb == "check-duplicates":
        desc = args.description if args.description is not None else ""
        check = await client.invoke("projects.action_item_check_duplicates", {
            "title": args.title,
            "description": desc,
            "project_id": args.project or "",
            "include_cross_project": not bool(args.project),
            "limit": args.limit,
        })
        print(json.dumps(check, ensure_ascii=False))
        return
    if verb == "dedupe-sweep":
        if getattr(args, "status_only", False):
            res = await client.invoke("projects.action_dedupe_sweep_schedule_get", {})
            print(json.dumps(res, ensure_ascii=False))
            return
        if getattr(args, "pause", False) or getattr(args, "resume", False):
            res = await client.invoke("projects.action_dedupe_sweep_schedule_set", {
                "paused": bool(args.pause),
                "max_open": args.max_open,
                "actor": args.caller.name,
            })
            print(json.dumps(res, ensure_ascii=False))
            return
        res = await client.invoke("projects.action_dedupe_sweep", {
            "project_id": args.project,
            "dry_run": bool(args.dry_run),
            "max_open": args.max_open,
            "actor": args.caller.name,
        })
        print(json.dumps(res, ensure_ascii=False))
        return

    if verb == "list" and getattr(args, "archived", False):
        items = (await client.invoke("projects.action_items_archived_list", {
            "project_id": getattr(args, "project", None),
            "query": "",
        }))["items"]
        items = [i for i in items if _ticket(i)]
        items.sort(key=lambda i: int(ticket_ref(i["ref"])[2:]) if i.get("ref") else 0, reverse=True)
        page = items[:args.limit]
        if getattr(args, "as_json", False):
            print(json.dumps({"items": page, "total": len(items), "truncated": len(items) > len(page)}, ensure_ascii=False))
            return
        for item in page:
            canon = f" -> {item['canonicalItemRef']}" if item.get("canonicalItemRef") else ""
            reason = f" ({item['archiveReason']})" if item.get("archiveReason") else ""
            print(f"{row(item)} [ARCHIVED{canon}]{reason}")
        print(f"({len(items)} archived; showing {len(page)})", file=sys.stderr)
        return

    if verb == "list":
        items = (await client.invoke("projects.action_items_list", {}))["items"]
        if getattr(args, "project", None):
            items = [i for i in items if i.get("egregoreProjectId") == args.project]
        items = [i for i in items if _ticket(i) and (args.all or args.status or (i.get("status") not in ("done", "cancelled") and not is_idea(i)))
                 and (not args.status or i.get("status") == args.status)
                 and (not args.assignee or assignee(i).lower() == args.assignee.lower())]
        items.sort(key=lambda i: int(ticket_ref(i["ref"])[2:]), reverse=True)
        page = items[:args.limit]
        if getattr(args, "as_json", False):
            print(json.dumps({"items": page, "total": len(items), "truncated": len(items) > len(page)}, ensure_ascii=False))
            return
        for item in page:
            print(row(item))
        print(f"({len(items)} matching; showing {len(page)})", file=sys.stderr)
        return
    if verb == "search":
        if getattr(args, "rebuild", False):
            res = await client.invoke("projects.action_items_search_rebuild", {})
            print(json.dumps(res, ensure_ascii=False))
            return
        if not getattr(args, "words", None):
            raise CliError("provide search words or --rebuild")
        search_payload: dict[str, Any] = {
            "query": args.words,
            "include_closed": True,
            "include_ideas": bool(args.all),
            "include_archived": False,
            "limit": args.limit,
        }
        if getattr(args, "project", None):
            search_payload["project_id"] = await _resolve_project_id(client, args.project)
        try:
            res = await client.invoke("projects.action_items_search", search_payload)
        except CliError as exc:
            # Graceful fallback only when connected to an older Lens binary lacking action_items_search.
            if "unknown" not in str(exc).lower() and "not allowed" not in str(exc).lower() and "method" not in str(exc).lower():
                raise
            items = (await client.invoke("projects.action_items_list", {}))["items"]
            print_hits(search([i for i in items if _ticket(i)], args.words, args.all), args.words, args.limit)
            return
        if getattr(args, "as_json", False):
            print(json.dumps(res, ensure_ascii=False))
            return
        matches = res.get("matches") or []
        if not matches:
            print("no matches")
            return
        for m in matches[:args.limit]:
            score = float(m.get("score") or 0.0)
            kind = str(m.get("matchKind") or "lexical")
            ref_str = str(m.get("ref") or "?")
            status_str = str(m.get("status") or "")
            prio_str = str(m.get("priority") or "")
            title_str = str(m.get("title") or "")[:90]
            print(f"[{score:.2f} {kind}] {ref_str:>7}  {status_str:<11} {prio_str:<7} {title_str}")
        return
    if verb == "create":
        description = stdin.read().strip()
        if not description:
            raise CliError("give the description on stdin (current truth only)")
        check_manual_entry("ticket", args.title)
        from lens.domains.projects.action_item_labels import validate_labels_for_write
        try:
            validated_labels = validate_labels_for_write(args.label or [])
        except ValueError as exc:
            raise CliError(str(exc)) from exc
        if getattr(args, "force", False) and not getattr(args, "distinct_reason", None):
            raise CliError(
                "--force bypass is removed (D-111a); choose --add-update-to T-N, --link-to T-N, or --distinct-reason '...'",
                3,
            )
        parent = await load(client, args.parent) if args.parent else None
        if parent:
            if parent.get("parent_id"):
                raise CliError("subtasks cannot have subtasks")
            if not parent.get("egregoreProjectId"):
                raise CliError("set the parent ticket project first")
            project_id, project_name = await _required_project(client, args.project if args.project is not None else parent["egregoreProjectId"])
            if project_id != parent["egregoreProjectId"]:
                raise CliError("subtask project must match its parent")
        else:
            project_id, project_name = await _required_project(client, args.project)
        has_resolution = bool(
            getattr(args, "add_update_to", None)
            or getattr(args, "link_to", None)
            or getattr(args, "distinct_reason", None)
        )
        if not has_resolution:
            check = await client.invoke("projects.action_item_check_duplicates", {
                "title": args.title,
                "description": description,
                "labels": validated_labels,
                "project_id": project_id,
                "include_cross_project": not bool(project_id),
                "limit": 5,
            })
            matches = check.get("matches") or []
            if matches:
                print(f"Similar tickets ({check.get('mode', 'lexical_fallback')}):")
                for m in matches[:5]:
                    ref = m.get("ref") or m.get("item_id")
                    cls = m.get("classification", "")
                    score = m.get("score", 0)
                    anchors = ", ".join(m.get("shared_anchors") or [])
                    anc_s = f" anchors=[{anchors}]" if anchors else ""
                    via_s = f" (via archived {m['via_archived_ref']})" if m.get("via_archived_ref") else ""
                    print(f"  {ref} [{cls} {score:.2f}] ({m.get('status','')}) {m.get('title','')}{via_s}{anc_s}")
            if check.get("blocked"):
                raise CliError(
                    "likely duplicate above (D-111a); re-run with --add-update-to T-N, --link-to T-N [--link-kind ...], or --distinct-reason '...'",
                    3,
                )
        dedupe_resolution: dict[str, Any] | None = None
        if getattr(args, "add_update_to", None):
            target = await load(client, args.add_update_to)
            dedupe_resolution = {"action": "add_update", "target_item_id": target["id"]}
        elif getattr(args, "link_to", None):
            target = await load(client, args.link_to)
            dedupe_resolution = {
                "action": "link_and_create",
                "target_item_id": target["id"],
                "link_kind": getattr(args, "link_kind", None) or "relates_to",
            }
        elif getattr(args, "distinct_reason", None):
            dedupe_resolution = {
                "action": "create_distinct",
                "reason": args.distinct_reason,
            }
        now = int(time.time() * 1000)
        item = {"id": "board-" + uuid.uuid4().hex, "title": args.title, "description": description,
                "createdAt": now, "updatedAt": now, "status": args.status, "priority": args.priority,
                "labels": validated_labels, "parent_id": parent["id"] if parent else None,
                "metadata": {"ticketType": args.type}, "idea": args.type == "idea",
                "egregoreProjectId": project_id, "project": project_name,
                "origin": {"type": "user" if args.caller.kind == "user" else "agent", "id": args.caller.id}}
        if args.assignee:
            item["assignee"] = {"type": "user", "id": args.assignee}
        if getattr(args, "reviewer", None):
            raw_rev = str(args.reviewer).strip()
            item["reviewerId"] = "" if raw_rev.lower() == "none" else raw_rev
        create_payload: dict[str, Any] = {"item": item}
        if dedupe_resolution is not None:
            create_payload["dedupe_resolution"] = dedupe_resolution
        result = await client.invoke("projects.action_item_create", create_payload)
        print(("Inherited project" if parent else "Project") + f": {project_name}", file=sys.stderr)
        print(result["ref"])
        return

    item = await load(client, args.a if verb == "link" else args.ref)
    if verb == "show":
        updates = await client.invoke("projects.action_item_updates_list", {"item_id": item["id"], "include_done_check": True})
        # The ticket is worth reading without its comments, but never as if it had none.
        pages, unread = [], ""
        try:
            pages = await threads(client, item)
        except CliError as exc:
            unread = f"Comments cannot be read now. {exc}"
        links = None
        if getattr(args, "links", False):
            links = (await client.invoke("board.links_list", {"itemId": item["id"]}))["links"]
        if getattr(args, "as_json", False):
            payload = dict(item)
            if links is not None:
                payload["workLinks"] = links
            payload["doneCheck"] = updates.get("doneCheck")
            payload["updates"] = (updates.get("updates") or [])[:args.updates]
            payload["threads"] = [p["thread"] for p in pages]
            if unread:
                payload["threadsError"] = unread
            print(json.dumps(payload, ensure_ascii=False))
            return
        print(row(item))
        for link in links or []:
            print(f"{link['toType']}: {link['toRef']}")
        print("type: " + ((item.get("metadata") or {}).get("ticketType") or "issue"))
        active_rev_id = ((item.get("activeReview") or {}).get("reviewerId") or "").strip() if isinstance(item.get("activeReview"), dict) else ""
        planned_rev_id = str(item.get("plannedReviewerId") or "").strip()
        if str(item.get("status") or "") == "in_review" and active_rev_id:
            print(f"reviewer: {active_rev_id}")
        elif item.get("status") not in ("in_review", "done", "cancelled") and planned_rev_id:
            print(f"reviewer: {planned_rev_id} (will review it)")
        jira_meta = (item.get("metadata") or {}).get("jira") if isinstance(item.get("metadata"), dict) else None
        if isinstance(jira_meta, dict) and jira_meta.get("issueKey"):
            print(f"jira: {jira_meta['issueKey']} ({jira_meta.get('syncState', 'synced')}) {jira_meta.get('url', '')}")
        print(f"labels: {', '.join(item.get('labels') or [])}   idea: {is_idea(item)}")
        active_review = item.get("activeReview") if isinstance(item.get("activeReview"), dict) else None
        last_verdict = (
            active_review.get("lastVerdict")
            if isinstance(active_review, dict) and isinstance(active_review.get("lastVerdict"), dict)
            else None
        )
        if last_verdict and last_verdict.get("verdict"):
            v_kind = str(last_verdict["verdict"]).upper()
            v_who = str(last_verdict.get("actorName") or last_verdict.get("actor") or "unknown").strip()
            v_at_raw = last_verdict.get("at")
            v_when = ""
            if isinstance(v_at_raw, (int, float)) and v_at_raw > 0:
                sec = v_at_raw / 1000.0 if v_at_raw >= 1_000_000_000_000 else float(v_at_raw)
                v_when = time.strftime("%Y-%m-%d %H:%M", time.localtime(sec))
            verdict_parts = [f"last verdict: {v_kind} by {v_who}"]
            if v_when:
                verdict_parts.append(f"at {v_when}")
            reason_bits: list[str] = []
            v_body = " ".join(str(last_verdict.get("body") or "").split())
            if v_body:
                reason_bits.append(v_body)
            for tag in last_verdict.get("holdReasons") or []:
                clean_tag = str(tag or "").strip()
                if clean_tag and clean_tag not in v_body:
                    reason_bits.append(clean_tag)
            verdict_line = " ".join(verdict_parts)
            if reason_bits:
                verdict_line += " — " + "; ".join(reason_bits)
            print(verdict_line)
        print("\n" + (item.get("description") or "(no description)").strip() + "\n")
        if updates["updates"] and args.updates:
            print("Recent updates:")
            for update in updates["updates"][:args.updates]:
                print(f"  {update['author'] or '-'}: {' '.join(update['body'].split())[:220]}")
        if unread:
            print(unread)
        if pages:
            print("Comment threads: " + ", ".join(f"{p['thread']['ref']} ({p['thread']['state']}) {p['thread'].get('title') or ''}" for p in pages))
        return
    if verb in _TICKET_COMMANDS:
        limit = 500 if verb == "nudge" else 200
        if len(args.note) > limit:
            raise CliError(f"note must contain at most {limit} characters")
        payload = {
            "item_id": item["id"],
            "expected_project_id": item.get("egregoreProjectId") or "",
            "expected_updated_at": item["updatedAt"],
            "note": args.note,
        }
        for field in ("answer", "request_id", "reviewer_id", "verdict", "round_ref",
                      "commit", "merge_commit", "assignee", "operation"):
            value = getattr(args, field, None)
            if value is not None:
                payload[field] = value
        if getattr(args, "confirm_document", False):
            payload["confirm_change_document"] = True
        result = await client.invoke(_TICKET_COMMANDS[verb], payload)
    elif verb == "link-work":
        result = await client.invoke("projects.ticket_work_link", {
            "item_id": item["id"], "kind": args.kind, "target": args.target, "author": args.caller.name,
            "expected_project_id": item.get("egregoreProjectId") or "", "expected_updated_at": item["updatedAt"],
        })
    elif verb == "update":
        raw_text = getattr(args, "text", None)
        raw_reviewer = getattr(args, "reviewer", None)
        if not raw_text and not raw_reviewer:
            raise CliError("give an update message or --reviewer")
        body: str | None = None
        if raw_text:
            body = update_body(raw_text)
            check_manual_entry("update", raw_text)
        if raw_reviewer:
            rev_val = "" if raw_reviewer.strip().lower() == "none" else raw_reviewer.strip()
            update_payload: dict[str, Any] = {
                "id": item["id"],
                "patch": {"reviewerId": rev_val},
                "expected_updated_at": item["updatedAt"],
                "expected_project_id": item.get("egregoreProjectId") or "",
                "update_author": args.caller.id or args.caller.name,
                "update_source": "cli",
            }
            if body is not None and args.kind == "note":
                update_payload["update_note"] = body
            result = await client.invoke("projects.action_item_update", update_payload)
            if body is not None and args.kind != "note":
                await client.invoke("projects.action_item_update_add", {
                    "item_id": item["id"], "body": body, "kind": args.kind, "author": args.caller.id or args.caller.name, "source": "cli",
                    "expected_project_id": item.get("egregoreProjectId") or "",
                })
        else:
            result = await client.invoke("projects.action_item_update_add", {
                "item_id": item["id"], "body": body, "kind": args.kind, "author": args.caller.id or args.caller.name, "source": "cli",
                "expected_project_id": item.get("egregoreProjectId") or "",
            })
    elif verb == "archive":
        canonical_id = None
        if getattr(args, "canonical", None):
            canonical_item = await load(client, args.canonical)
            canonical_id = canonical_item["id"]
        result = await client.invoke("projects.action_item_archive", {
            "id": item["id"],
            "reason": args.reason,
            "actor": args.caller.name,
            "canonical_item_id": canonical_id,
            "link_kind": args.link_kind,
            "expected_project_id": item.get("egregoreProjectId") or "",
        })
    elif verb == "restore":
        result = await client.invoke("projects.action_item_restore", {
            "id": item["id"],
            "actor": args.caller.name,
            "note": args.note or "",
            "expected_project_id": item.get("egregoreProjectId") or "",
        })
    elif verb == "link":
        target = await load(client, args.b)
        result = await client.invoke("projects.action_item_link_add", {
            "source_item_id": item["id"], "target_item_id": target["id"], "kind": args.kind, "created_by": args.caller.name,
            "expected_source_project_id": item.get("egregoreProjectId") or "",
            "expected_target_project_id": target.get("egregoreProjectId") or "",
        })
    elif verb == "label":
        from lens.domains.projects.action_item_labels import normalize_label
        try:
            normalized_label = normalize_label(args.label)
        except ValueError as exc:
            raise CliError(str(exc)) from exc
        result = await client.invoke("projects.action_item_label", {
            "id": item["id"],
            "action": args.label_action,
            "label": normalized_label,
            "expected_updated_at": item["updatedAt"],
            "expected_project_id": item.get("egregoreProjectId") or "",
            "update_author": args.caller.name,
            "update_source": "cli",
        })
    else:
        note: str | None = None
        if verb == "status":
            patch = {"status": args.state}
            if args.reviewer:
                raw_rev = str(args.reviewer).strip()
                patch["reviewerId"] = "" if raw_rev.lower() == "none" else raw_rev
        elif verb == "project":
            project_id, name = await _required_project(client, args.project)
            patch, note = {"egregoreProjectId": project_id}, f"Project changed to {name}"
        elif verb == "describe":
            text = stdin.read().strip()
            if not text:
                raise CliError("give the new description on stdin")
            patch, note = {"description": text}, "Description rewritten (current scope)"
        elif verb == "title":
            check_manual_entry("ticket", args.title)
            patch, note = {"title": args.title}, "Title changed"
        else:
            patch = {"assignee": {"type": "user", "id": args.agent}}
        update_payload: dict[str, Any] = {
            "id": item["id"], "patch": patch, "expected_updated_at": item["updatedAt"],
            "expected_project_id": item.get("egregoreProjectId") or "",
            "update_author": args.caller.name, "update_source": "cli",
        }
        if getattr(args, "confirm_document", False):
            update_payload["confirm_change_document"] = True
        if note is not None:
            update_payload["update_note"] = note
        result = await client.invoke("projects.action_item_update", update_payload)
    print(json.dumps(result, ensure_ascii=False))


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must not be empty")
    return value.strip()


def positive(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("must be nonnegative")
    return number


def update_body(text: str) -> str:
    body = " ".join(text.split())
    if not 1 <= len(body) <= 500:
        raise CliError(f"Update not stored ({len(body)} characters). Use 1–500 characters or split it into separate updates.")
    return body


class CommandParser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, allow_abbrev=False, **kwargs)

    def parse_known_args(self, args=None, namespace=None):
        parsed, extra = super().parse_known_args(args, namespace)
        if not hasattr(parsed, "_command"):
            parsed._command = self.prog
        return parsed, extra

    def _check_value(self, action, value):
        if isinstance(action, argparse._SubParsersAction) and value not in action.choices:
            nearest = difflib.get_close_matches(value, action.choices, n=1, cutoff=0.45)
            if self.prog.endswith("projects ticket") and value == "get":
                nearest = ["show"]
            hint = f"{self.prog} {nearest[0]}" if nearest else self.prog
            self.error(f"Unknown command {value!r}. Try {hint} --help.")
        super()._check_value(action, value)

    def parse_args(self, args=None, namespace=None):
        parsed, extra = self.parse_known_args(args, namespace)
        if extra:
            if any(word.split("=", 1)[0] == "--who" for word in extra):
                self.error("Remove --who. Nexus identifies the caller.")
            self.error(f"Unexpected argument {extra[0]!r}. Try {parsed._command} --help.")
        return parsed

    def error(self, message):
        hint = "" if "--help" in message else f" Try {self.prog} --help."
        self.exit(2, f"lens-cmd: {message}{hint}\n")


def parser() -> argparse.ArgumentParser:
    root = CommandParser(prog="lens-cmd", description=__doc__)
    root.add_argument("--home", type=Path, help="Lens data home (must match the running Lens)")
    plugins = root.add_subparsers(dest="plugin", required=True)
    content = plugins.add_parser("search", help="Find readable tickets, pages, decisions, comments, mockups, changes, documentation and code")
    content.add_argument("query", type=nonempty)
    content.add_argument("--limit", type=int, default=20)
    content.add_argument("--json", action="store_true")
    from lens import cli_task_board
    cli_task_board.add_parser(plugins)
    from lens import cli_activity
    cli_activity.add_parser(plugins)
    nouns = plugins.add_parser("projects").add_subparsers(dest="noun", required=True)
    pages = nouns.add_parser("page").add_subparsers(dest="verb", required=True)
    save = pages.add_parser("save", help="Write a page from stdin after validation")
    save.add_argument("project", type=nonempty)
    save.add_argument("kind", choices=("plans", "docs", "reports", "templates"))
    save.add_argument("slug", nargs="?", type=nonempty, help="Optional on --create-only (generated from title)")
    guard = save.add_mutually_exclusive_group(required=True)
    guard.add_argument("--create-only", action="store_true")
    guard.add_argument("--expected-sha256", type=nonempty)
    links = pages.add_parser("link-decisions", help="Link review questions in a saved plan to Board decisions")
    links.add_argument("project", type=nonempty)
    links.add_argument("slug", type=nonempty)
    links.add_argument("--expected-sha256", required=True, type=nonempty)
    rename = pages.add_parser("rename", help="Rename a page and keep a redirect from its old slug")
    rename.add_argument("project", type=nonempty)
    rename.add_argument("kind", choices=("plans", "docs", "reports", "templates"))
    rename.add_argument("slug", type=nonempty)
    rename.add_argument("new_slug", nargs="?", type=nonempty, help="Optional when --title is provided (generated from title)")
    rename.add_argument("--title", type=nonempty)
    rename.add_argument("--expected-sha256", type=nonempty)
    pages.add_parser("check", help="Check Markdown or print a starter without contacting Lens")
    tickets = nouns.add_parser("ticket").add_subparsers(dest="verb", required=True)
    for verb in (
        "list",
        "show",
        "search",
        "check-duplicates",
        "update",
        "status",
        "describe",
        "title",
        "assign",
        "project",
        "link-work",
        "link",
        "archive",
        "restore",
        "dedupe-sweep",
        "create",
        "reattribute",
        "backfill-git-work",
        "label",
        *_TICKET_COMMANDS,
    ):
        command = tickets.add_parser(verb)
        if verb not in ("list", "search", "check-duplicates", "dedupe-sweep", "create", "link", "reattribute", "backfill-git-work", "label"):
            command.add_argument("ref")
        if verb == "list":
            command.add_argument("--status")
            command.add_argument("--assignee")
            command.add_argument("--archived", action="store_true", help="List archived tickets")
            command.add_argument("--project", help="Filter to a project ID")
            command.add_argument("--json", dest="as_json", action="store_true", help="Output JSON")
        if verb in ("list", "search"):
            command.add_argument("--all", action="store_true")
            command.add_argument("--limit", type=positive, default=50 if verb == "list" else 20)
        if verb == "check-duplicates":
            command.add_argument("title", type=nonempty)
            command.add_argument("--description", default="")
            command.add_argument("--project", default="")
            command.add_argument("--limit", type=positive, default=5)
        if verb == "archive":
            command.add_argument("--reason", required=True, type=nonempty)
            command.add_argument("--canonical", type=nonempty, help="Optional canonical ticket ref (e.g. T-100)")
            command.add_argument("--link-kind", choices=("duplicates", "supersedes"), default="duplicates")
        if verb == "restore":
            command.add_argument("--note", default="")
        if verb == "dedupe-sweep":
            command.add_argument("--project", default=None)
            command.add_argument("--dry-run", action="store_true")
            command.add_argument("--max-open", type=positive, default=5)
            sched_group = command.add_mutually_exclusive_group()
            sched_group.add_argument("--status", dest="status_only", action="store_true", help="Show weekly sweep schedule status")
            sched_group.add_argument("--pause", action="store_true", help="Pause the weekly duplicate sweep")
            sched_group.add_argument("--resume", action="store_true", help="Resume the weekly duplicate sweep")
        if verb == "show":
            command.add_argument("--links", action="store_true", help="Include active board links")
            command.add_argument("--updates", type=positive, default=8)
            command.add_argument("--json", dest="as_json", action="store_true", help="Output JSON")
        if verb == "search":
            command.add_argument("words", nargs="?", type=nonempty)
            command.add_argument("--project", default=None, help="Filter search to one project id or name")
            command.add_argument("--json", dest="as_json", action="store_true", help="Output JSON")
            command.add_argument("--rebuild", action="store_true", help="Rebuild the local ticket search index from scratch")
        if verb in _TICKET_COMMANDS:
            command.add_argument("--note", default="", required=verb == "nudge")
        if verb in ("done-check", "nudge"):
            command.add_argument("--request", dest="request_id", required=verb == "nudge", type=nonempty)
        if verb == "done-check":
            command.add_argument("answer", choices=("yes", "no"), help="Yes requests review. No keeps work active.")
            command.add_argument("--reviewer", dest="reviewer_id", type=nonempty, help="Independent agent ID for a yes claim")
            command.add_argument("--confirm-document", dest="confirm_document", action="store_true", help="Confirm your change document is up to date and send to the reviewer")
        if verb == "review":
            command.add_argument("verdict", choices=("pass", "reject", "merge"))
            command.add_argument("--round", dest="round_ref", default=None, type=nonempty, help="Optional review round ref (defaults to the open review round)")
            command.add_argument("--commit", default=None, type=nonempty, help="Exact commit SHA reviewed for pass/reject verdicts")
            command.add_argument("--merge-commit", type=nonempty, help="Full merge SHA for the merge verdict")
        if verb == "nudge":
            command.add_argument("--assignee", required=True, type=nonempty)
            command.add_argument("--reviewer", dest="reviewer_id", type=nonempty)
            command.add_argument("--operation", choices=("ask", "expire", "sent", "escalate"), default="ask")
        if verb == "update":
            command.add_argument("text", nargs="?", default=None)
            command.add_argument("--kind", choices=KINDS, default="note")
            command.add_argument("--reviewer", type=nonempty, help="Who will review this ticket (an agent, 'you', or 'none' to clear)")
        if verb == "status":
            command.add_argument("state", choices=STATES)
            command.add_argument("--reviewer", type=nonempty, help="Who will review it (with in_review, overrides for this round; otherwise sets the ticket's reviewer; 'you' or 'none')")
            command.add_argument("--confirm-document", dest="confirm_document", action="store_true", help="With in_review: confirm your change document is up to date and send to the reviewer")
        if verb in ("title", "create"):
            if verb == "create":
                command.add_argument("--title", required=True, type=nonempty)
            else:
                command.add_argument("title", type=nonempty)
        if verb == "project":
            command.add_argument("project", type=nonempty)
        if verb == "link-work":
            command.add_argument("kind", choices=("branch", "worktree"))
            command.add_argument("target", type=nonempty)
        if verb == "assign":
            command.add_argument("agent", type=nonempty)
        if verb == "link":
            command.add_argument("a")
            command.add_argument("kind")
            command.add_argument("b")
        if verb == "reattribute":
            command.add_argument("subject", type=nonempty, help="Commit SHA, link ID (lnk_...), or branch/worktree ref")
            command.add_argument("target", type=nonempty, help="Target ticket ref (e.g. T-1454)")
            command.add_argument("--from", dest="from_ticket", help="Optional source ticket ref to disambiguate")
        if verb == "backfill-git-work":
            command.add_argument("--since", default="7d", help="Lookback window (default: 7d; e.g. 24h, 7d, 30d, all, YYYY-MM-DD)")
            command.add_argument("--recordings-dir", action="append", help="Override PACT recording root(s)")
            command.add_argument("--max-files", type=positive, default=200)
            command.add_argument("--dry-run", action="store_true")
        if verb == "label":
            label_actions = command.add_subparsers(dest="label_action", required=True)
            for laction in ("add", "remove"):
                lcmd = label_actions.add_parser(laction)
                lcmd.add_argument("ref")
                lcmd.add_argument("label", type=nonempty)
        if verb == "create":
            command.add_argument("--type", required=True, choices=("issue","bug","feature","idea","research","other"))
            command.add_argument("--parent", type=nonempty)
            command.add_argument("--assignee", type=nonempty)
            command.add_argument("--reviewer", type=nonempty, help="Who will review this ticket (an agent or 'you')")
            command.add_argument("--priority", default="medium")
            command.add_argument("--status", choices=STATES, default="todo")
            command.add_argument("--label", action="append")
            command.add_argument("--project")
            command.add_argument("--add-update-to", type=nonempty, help="Append update to an existing ticket instead of filing a duplicate")
            command.add_argument("--link-to", type=nonempty, help="Create new ticket and link it to an existing ticket ref")
            command.add_argument("--link-kind", choices=("relates_to", "regression_of", "supersedes", "duplicates"), default="relates_to")
            command.add_argument("--distinct-reason", type=nonempty, help="Required rationale when filing a distinct ticket despite a strong match")
            command.add_argument("--force", action="store_true", help=argparse.SUPPRESS)
    mockups = nouns.add_parser("mockups", help="A project's own mock-ups folder").add_subparsers(dest="verb", required=True)
    mockups_path = mockups.add_parser("path", help="Print the project's mock-ups folder")
    mockups_path.add_argument("project", type=nonempty, help="Project id or name")
    mockups_new = mockups.add_parser("new", help="Create <topic>-mockups/ with .mockup-owner (idempotent) and print its path")
    mockups_new.add_argument("project", type=nonempty, help="Project id or name")
    mockups_new.add_argument("topic", type=mockup_topic, help="kebab-case topic, e.g. t1747-project-folder")
    for owner in (nouns, plugins):
        discussion = owner.add_parser("thread", help="Read or reply on a Lens comment thread").add_subparsers(dest="verb", required=True)
        for verb in ("history", "reply"):
            command = discussion.add_parser(verb)
            command.add_argument("ref", type=nonempty)
            if verb == "reply":
                command.add_argument("text", nargs="?", default=None, help="Reply body (reads stdin when omitted)")
    jira_cmds = nouns.add_parser("jira", help="Action Board <-> Jira Cloud sync").add_subparsers(dest="verb", required=True)
    for jverb in (
        "connections",
        "project-links",
        "link-project",
        "disconnect-impact",
        "status",
        "connect",
        "projects",
        "set-project",
        "disconnect",
        "sync",
    ):
        jcmd = jira_cmds.add_parser(jverb)
        if jverb == "project-links":
            jcmd.add_argument("--include-default", action="store_true", help="Include default unassigned board row")
            continue
        if jverb == "connections":
            continue
        if jverb == "disconnect-impact":
            jcmd.add_argument("--connection", required=True, type=nonempty, help="Jira connection id")
            continue
        jcmd.add_argument("--project", default="", help="Lens project id or name (defaults to env or default board)")
        if jverb in ("connect", "projects", "link-project", "disconnect", "sync"):
            jcmd.add_argument("--connection", default="", help="Board-level Jira connection id")
        if jverb == "connect":
            jcmd.add_argument("--label", default=None, help="Optional human label for the Jira connection")
            jcmd.add_argument("--site-url", default="", help="Jira Cloud site URL (https://<site>.atlassian.net)")
            jcmd.add_argument("--email", default="", help="Atlassian account email")
            jcmd.add_argument("--token-file", type=Path, help="Path to file containing the Jira API token (or use LENS_JIRA_TOKEN / stdin)")
        if jverb == "link-project":
            jcmd.add_argument("jira_project_key", nargs="?", default="", help="Jira project key (omit to unlink)")
            jcmd.add_argument("--name", dest="project_name", default="", help="Optional Jira project display name")
        if jverb == "set-project":
            jcmd.add_argument("project_key", type=nonempty, help="Jira project key (e.g. DEMO)")
            jcmd.add_argument("--name", dest="project_name", default="", help="Optional Jira project display name")
        if jverb == "sync":
            jcmd.add_argument("--item", default="", help="Optional ticket ref (e.g. T-42) to sync individually")
            jcmd.add_argument("--include-done", action="store_true", help="Also push unlinked done/cancelled tickets")
    msg_cmd = plugins.add_parser("msg")
    msg_cmd.add_argument("to", type=nonempty)
    msg_cmd.add_argument("--priority", choices=("urgent", "normal"), default="normal")
    msg_cmd.add_argument("--urgency", choices=("normal", "high"), default=None)
    msg_cmd.add_argument("--reason", default=None)
    msg_cmd.add_argument("--expect-answer", action="store_true")
    msg_cmd.add_argument("--reply-with", default="")
    msg_cmd.add_argument("--link", default="")
    msg_cmd.add_argument("--envelope", action="store_true", help=argparse.SUPPRESS)
    msg_cmd.add_argument("--require-urgency", action="store_true", help=argparse.SUPPRESS)
    msg_cmd.add_argument("--topic", required=True, type=nonempty)
    msg_cmd.add_argument("-m", "--message")
    msg_admin_cmds = plugins.add_parser("msg-admin", help=argparse.SUPPRESS).add_subparsers(dest="verb", required=True)
    msg_inf = msg_admin_cmds.add_parser("infraction")
    msg_inf.add_argument("agent", type=nonempty)
    msg_inf.add_argument("--reason", required=True, type=nonempty)
    msg_inf.add_argument("--message-id", required=True, type=nonempty)
    msg_inf.add_argument("--note", default="")
    msg_lift = msg_admin_cmds.add_parser("shadow-ban-lift")
    msg_lift.add_argument("agent", type=nonempty)
    msg_attn = msg_admin_cmds.add_parser("attention")
    msg_attn.add_argument("--recipient", default=None)
    msg_attn.add_argument("--all", action="store_true")
    msg_attn.add_argument("--limit", type=positive, default=None)
    msg_attn.add_argument("--json", action="store_true")
    inbox_cmds = plugins.add_parser("inbox").add_subparsers(dest="verb", required=True)
    inbox_list = inbox_cmds.add_parser("list")
    inbox_list.add_argument("recipient", nargs="?", default=None)
    inbox_list.add_argument("--all", action="store_true")
    inbox_read = inbox_cmds.add_parser("read")
    inbox_read.add_argument("recipient", nargs="?", default=None)
    inbox_read.add_argument("ids", nargs="*")
    attention_cmds = plugins.add_parser("attention").add_subparsers(dest="verb", required=True)
    att_req = attention_cmds.add_parser("request", help="Request the operator's attention (Needs you)")
    att_req.add_argument("--type", required=True, choices=("decision", "conversation", "action"))
    att_req.add_argument("--reason", required=True, type=nonempty)
    att_req.add_argument("--link", default="")
    att_req.add_argument("--detail", default="")
    att_req.add_argument("--project", default=None)
    att_req.add_argument("--dedupe-key", default=None)
    att_req.add_argument("--version-key", default="")
    att_req.add_argument("--action-kind", choices=("command", "sign_in", "general"), default=None)
    att_req.add_argument("--command", default=None)
    att_req.add_argument("--cwd", default=None)
    att_req.add_argument("--sign-in-url", default=None)
    att_req.add_argument("--session-id", default=None)
    att_req.add_argument("--message-id", default=None)
    att_req.add_argument("--gateway-url", default=None)
    att_req.add_argument("--ask-user", default=None, help="JSON object of an AskUser question set")
    att_req.add_argument("--ask-user-set-id", default=None, help="Reference to an AskUser set id")
    att_req.add_argument("--metadata", default=None, help="JSON object of extra metadata")
    att_res = attention_cmds.add_parser("resolve", help="Clear or dismiss an open Needs-you item")
    att_res.add_argument("--id", default=None)
    att_res.add_argument("--dedupe-key", default=None)
    att_res.add_argument("--reason", default="", help="Resolution reason")
    att_res.add_argument("--dismiss", action="store_true")
    att_res.add_argument("--verify", action="store_true", default=None, help="Verify action completion before clearing")
    att_res.add_argument("--force", action="store_true", help="Clear even if verification fails (marks unverified)")
    att_res.add_argument("--notify-agent", action="store_true", default=None, help="Notify requesting agent over Nexus")
    att_list = attention_cmds.add_parser("list", help="List cross-project Needs-you items oldest-first")
    att_list.add_argument("--project", default=None)
    att_list.add_argument("--type", choices=("decision", "conversation", "action"), default=None)
    att_list.add_argument("--include-resolved", action="store_true")
    att_list.add_argument("--limit", type=positive, default=None)
    ask_cmd = plugins.add_parser(
        "ask",
        help="Print an ask-user Nexus chat card envelope without contacting Lens",
        description=(
            "Print one ask-user Lens command. Send the printed line, unchanged and alone, as an "
            "ordinary message to the operator. Answers come back as a message starting "
            "[lens_ask_user <id> · answers]."
        ),
    )
    ask_cmd.add_argument("--source", default="agent", help="Who is asking (your name or role)")
    ask_cmd.add_argument("--id", help="The set id answers will name (default: a new ask_<hex>)")
    ask_cmd.add_argument("--file", help='JSON: {"questions": [...]} as for lens_ask_user, or a list; - for stdin')
    ask_cmd.add_argument("--header", help="One question: its chip, at most 12 characters")
    ask_cmd.add_argument("--question", help="One question: the full question")
    ask_cmd.add_argument("--option", action="append", help="One question: an option (2-4); end one with (Recommended)")
    ask_cmd.add_argument("--multi", action="store_true", help="One question: allow several options")
    ask_cmd.add_argument("--mode", choices=("interactive", "sterile"), help="sterile: shown, nothing sent back")
    ask_cmd.add_argument("--expires", type=int, help="Seconds until the questions count as cancelled")
    return root


def _run_ask_command(argv: list[str]) -> int:
    """Offline ``lens-cmd ask``: print one validated ask-user command envelope for Nexus chat."""
    import re
    import secrets
    from lens.mcp import ask_user as ask_rules

    max_command_bytes = 65_536
    control_re = re.compile(r"[\x00-\x1f\x7f]")
    set_id_re = re.compile(r"[A-Za-z0-9_-]{1,64}")

    ask_parser = CommandParser(
        prog="lens-cmd ask",
        description=(
            "Print one ask-user Lens command. Send the printed line, unchanged and alone, as an "
            "ordinary message to the operator. Answers come back as a message starting "
            "[lens_ask_user <id> · answers]."
        ),
    )
    ask_parser.add_argument("--source", default="agent", help="Who is asking (your name or role)")
    ask_parser.add_argument("--id", help="The set id answers will name (default: a new ask_<hex>)")
    ask_parser.add_argument("--file", help='JSON: {"questions": [...]} as for lens_ask_user, or a list; - for stdin')
    ask_parser.add_argument("--header", help="One question: its chip, at most 12 characters")
    ask_parser.add_argument("--question", help="One question: the full question")
    ask_parser.add_argument("--option", action="append", help="One question: an option (2-4); end one with (Recommended)")
    ask_parser.add_argument("--multi", action="store_true", help="One question: allow several options")
    ask_parser.add_argument("--mode", choices=("interactive", "sterile"), help="sterile: shown, nothing sent back")
    ask_parser.add_argument("--expires", type=int, help="Seconds until the questions count as cancelled")
    args = ask_parser.parse_args(argv)
    try:
        if args.file is not None:
            if args.header or args.question or args.option:
                raise CliError("give either --file or --header/--question/--option, not both")
            raw_text = sys.stdin.read() if args.file == "-" else Path(args.file).read_text(encoding="utf-8")
            try:
                data = json.loads(raw_text)
            except json.JSONDecodeError as error:
                raise CliError(f"{args.file}: not JSON ({error.msg})") from None
            data = {"questions": data} if isinstance(data, list) else data
        else:
            if not (args.header and args.question and args.option):
                raise CliError("give --file, or --header, --question and at least two --option")
            data = {
                "questions": [
                    {
                        "header": args.header,
                        "question": args.question,
                        "options": [{"label": label} for label in args.option],
                        **({"multiSelect": True} if args.multi else {}),
                    }
                ]
            }
        if not isinstance(data, dict):
            raise CliError('the questions file holds {"questions": [...]} or a list of questions')
        if args.mode is not None:
            data["mode"] = args.mode
        if args.expires is not None:
            data["expires_in_seconds"] = args.expires
        try:
            ask_rules.validate_ask_user(data)
        except ask_rules.AskUserInputError as error:
            raise CliError(str(error)) from None
        set_id = args.id or f"ask_{secrets.token_hex(6)}"
        if not set_id_re.fullmatch(set_id):
            raise CliError("--id: 1-64 letters, digits, '_' or '-'")
        source = (args.source or "").strip()
        if not source or len(source) > 64 or control_re.search(source):
            raise CliError("source: one line, 1-64 characters (who is sending)")
        body = json.dumps(
            {"type": "ask-user", "source": source, "payload": {"id": set_id, **data}},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        if len(body.encode("utf-8")) > max_command_bytes:
            raise CliError(f"the command is longer than {max_command_bytes} bytes")
        print(body)
        return 0
    except (CliError, OSError) as error:
        print(f"lens-cmd ask: {error}", file=sys.stderr)
        return 2


def _command_home(explicit: Path | None) -> Path:
    """Use the active release profile, never guess from build cache timestamps."""
    from lens.appspace import resolve_lens_data_home
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    profile = state / "lens-lane-tools" / "data-home"
    if not profile.is_symlink():
        return explicit or resolve_lens_data_home()
    selected = profile.resolve()
    override = os.environ.get("LENS_DATA_HOME") or os.environ.get("EGREGORE_LENS_DATA_HOME")
    target = explicit or (Path(override) if override else selected)
    target = target.expanduser().resolve()
    if target != selected:
        message = f"selected data home {target} differs from the Lens release data home {selected}"
        if not explicit:
            raise CliError(message + ". Pass --home explicitly to use another board.")
        print(f"lens-cmd: {message}", file=sys.stderr)
    return target


def main(argv: list[str] | None = None) -> int:
    words = list(sys.argv[1:] if argv is None else argv)
    if words[:1] == ["tool-search"]:
        from lens.command_registry import run_tool_search
        return run_tool_search(words[1:])
    if len(words) >= 2 and words[0] == "msg":
        sub = words[1]
        tail = words[2:]
        has_topic_flag = any(tok == "--topic" or tok.startswith("--topic=") for tok in tail)
        is_plugin_msg = (
            (sub == "send" and bool(tail) and not tail[0].startswith("-"))
            or (sub == "inbox" and bool(tail) and tail[0] in ("list", "read", "-h", "--help"))
            or (sub == "ask" and not has_topic_flag)
            or (sub == "infraction" and bool(tail) and not tail[0].startswith("-") and not has_topic_flag)
            or (sub == "shadow-ban" and len(tail) >= 2 and tail[0] == "lift" and not has_topic_flag)
            or (sub == "attention" and not has_topic_flag)
        )
        if is_plugin_msg:
            from lens.command_registry import translate_plugin_first_argv
            words = translate_plugin_first_argv(words)
            argv = words
    if words[:2] == ["proj", "tickets"]:
        from lens.command_registry import default_registry, translate_plugin_first_argv
        if len(words) == 2 or words[2] in ("-h", "--help"):
            words = ["projects", "ticket", "--help"]
        else:
            if words[2] == "get":
                sug = default_registry().suggest("proj tickets get", limit=1)
                hint = sug[0].name if sug else "proj tickets show"
                print(f"lens-cmd: Unknown command 'get'. Try lens-cmd {hint} --help.", file=sys.stderr)
                return 2
            words = translate_plugin_first_argv(words)
            argv = words
    if words[:1] == ["tasks"] or (words[:1] == ["proj"] and words[1:2] != ["tickets"]):
        from lens.command_registry import translate_plugin_first_argv
        words = translate_plugin_first_argv(words)
    if words[:3] == ["projects", "page", "check"]:
        from lens.project_document_rules import main as check
        return check(words[3:])
    if words[:1] == ["mockups"]:
        # Design runs publish on disk (C47 R3); no running Lens is needed.
        from lens.domains.design_runs.manifest import main as mockups
        return mockups(words[1:])
    if words[:1] == ["ask"]:
        # Build ask-user Nexus chat envelopes offline (works identically on Linux, macOS, Windows).
        return _run_ask_command(words[1:])
    args = parser().parse_args(words)
    try:
        if not _supports_local_peer_transport() and not os.environ.get("LENS_CDP_URL"):
            raise CliError(
                _windows_unsupported_message(
                    plugin=getattr(args, "plugin", None),
                    noun=getattr(args, "noun", None),
                )
            )
        if args.plugin == "projects" and args.noun == "ticket" and args.verb == "update":
            update_body(args.text)
        if args.plugin == "msg":
            if getattr(args, "require_urgency", False) and not getattr(args, "urgency", None):
                raise CliError(
                    "--urgency is required for 'lens-cmd msg send' (choices: normal, high). Nothing was sent."
                )
            if getattr(args, "urgency", None) is not None and not str(getattr(args, "reason", "") or "").strip():
                raise CliError("--reason is required with --urgency. Nothing was sent.")
        args.caller = resolve_caller()
        home = _command_home(args.home)

        if args.plugin in ("search", "inbox", "msg", "msg-admin", "attention", "task-board", "activity"):
            # Pure-stdlib path over the running Lens's 0600 Unix socket: works on Python 3.10+
            # with zero third-party deps (no aiohttp, no pydantic, no CDP port needed).
            board_client = UnixSocketBoardClient(home)
            asyncio.run(execute(args, board_client, sys.stdin))
            return 0

        if args.plugin == "projects" and args.noun == "ticket" and args.verb in _TICKET_COMMANDS:
            # A CDP caller has no kernel peer identity. Never downgrade these writes.
            asyncio.run(execute(args, UnixSocketBoardClient(home), sys.stdin))
            return 0

        thread = args.plugin == "thread" or getattr(args, "noun", None) == "thread"
        if thread and (":" in args.ref or not os.environ.get("LENS_CDP_URL")):
            # A shared reply is bound to the kernel peer. Never retry through CDP.
            asyncio.run(execute(args, UnixSocketBoardClient(home), sys.stdin))
            return 0

        use_fast_socket = (
            args.plugin in ("projects","thread")
            and not os.environ.get("LENS_CDP_URL")
            and not (getattr(args, "noun", None) == "page" and getattr(args, "verb", None) == "link-decisions")
        )
        if use_fast_socket:
            # route `lens-cmd projects ticket|thread|page save|rename` through the pure-stdlib
            # 0600 Unix socket (`reply.sock`), avoiding ~320ms of pydantic/aiohttp/CDP overhead.
            # Falls back to CDP ONLY if the running Lens predates `cli_invoke` (before execution).
            sock_client = UnixSocketBoardClient(home)
            try:
                asyncio.run(execute(args, sock_client, sys.stdin))
                return 0
            except UnsupportedSocketKindError:
                pass

        async def run():
            try:
                import aiohttp
            except ImportError as exc:
                raise CliError("This command needs the Lens Python runtime. Use the bundled lens-cmd.") from exc
            try:
                async def _inner():
                    async with LensClient(home.expanduser(), os.environ.get("LENS_CDP_URL", "http://127.0.0.1:9463")) as client:
                        if thread:
                            if await client.invoke("board.shared_discussions_enabled", {}) is not False:
                                raise CliError("Shared discussions require the local Lens socket. Unset LENS_CDP_URL.")
                            client.shared_discussions = False
                        await execute(args, client, sys.stdin)
                await asyncio.wait_for(_inner(), timeout=60)
            except (aiohttp.ClientError, TimeoutError, asyncio.TimeoutError) as exc:
                raise CliError("Lens connection failed or timed out; outcome may be unknown, not retried") from exc
        asyncio.run(run())
        return 0
    except (CliError, OSError, RuntimeError, ValueError, TimeoutError, asyncio.TimeoutError) as exc:
        print(f"lens-cmd: {exc} Try {args._command} --help.", file=sys.stderr)
        return (exc.code or 2) if isinstance(exc, CliError) else 2


if __name__ == "__main__":
    raise SystemExit(main())
