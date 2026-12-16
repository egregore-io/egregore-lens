"""Prototype ``lens projects ticket|thread`` commands (T-1171).

The running Lens owns all data access. This command never opens its database.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import socket
import stat
import struct
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import urlsplit

if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

STATES = ("backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled")
KINDS = ("note", "started", "sent_to_review", "held", "passed", "shipped", "blocked")


class CliError(RuntimeError):
    def __init__(self, message: str, code: int = 2):
        super().__init__(message)
        self.code = code


def _match_project_entry(projects: list[dict[str, Any]], hint: str) -> dict[str, Any] | None:
    needle = hint.strip()
    if not needle:
        return None
    for p in projects:
        if str(p.get("id") or "") == needle:
            return p
    folded = needle.casefold()
    active_matches = [
        p for p in projects
        if str(p.get("name") or "").strip().casefold() == folded
        and str(p.get("status") or "active") == "active"
    ]
    if active_matches:
        return active_matches[0]
    for p in projects:
        if str(p.get("name") or "").strip().casefold() == folded:
            return p
    return None


async def _resolve_ticket_project(
    client: Any,
    explicit_project: str,
    env: Mapping[str, str] | None = None,
) -> tuple[str, str]:
    """Resolve (egregoreProjectId, project_display_name) for CLI ticket creation (T-1673).

    Precedence:
      1. Explicit `--project` (matched by id or name against `projects.list_projects`).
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
        if isinstance(listed, dict) and isinstance(listed.get("projects"), list):
            projects = [p for p in listed["projects"] if isinstance(p, dict)]
    except Exception:
        projects = []

    if explicit_hint:
        matched = _match_project_entry(projects, explicit_hint)
        if matched is not None:
            return str(matched.get("id") or ""), str(matched.get("name") or "")
        return explicit_hint, explicit_hint

    for hint in env_hints:
        matched = _match_project_entry(projects, hint)
        if matched is not None:
            return str(matched.get("id") or ""), str(matched.get("name") or "")

    return "", ""


def check_manual_entry(kind: str, text: str) -> None:
    from lens.project_document_rules import check_message
    for issue in check_message(kind, text):
        if issue.level == "error":
            raise CliError(str(issue))
        print(f"lens: {issue}", file=sys.stderr)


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
    authentication. --who is attribution only until T-1108 supplies identity.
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
                        matches.append(candidate)
                    else:
                        await candidate.close()
                except (CliError, aiohttp.ClientError, TimeoutError, ValueError):
                    await candidate.close()
            if len(matches) != 1:
                for candidate in matches:
                    await candidate.close()
                raise CliError("expected one compatible Lens for --home; missing, incompatible or ambiguous app (no write sent)")
            self.ws = matches[0]
            return self
        except BaseException:
            await self.session.close()
            raise

    async def __aexit__(self, *exc):
        await self.session.close()

    async def invoke(self, method: str, args: dict):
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
                return value["value"]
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
    """Pure-stdlib (Python 3.10+, zero third-party deps) client for `lens inbox` and `lens msg`
    over the running Lens's 0600 Unix socket (`<home>/comment-reply/reply.sock`).
    Never opens ui-cache.sqlite3 directly."""

    _METHOD_TO_KIND = {
        "board.inbox_list": "board_inbox_list",
        "board.inbox_read": "board_inbox_read",
        "board.msg_send": "board_msg_send",
        "projects.needs_you_request": "needs_you_request",
        "projects.needs_you_resolve": "needs_you_resolve",
        "projects.needs_you_list": "needs_you_list",
    }

    def __init__(self, home: Path):
        self.home = Path(os.path.abspath(home.expanduser()))
        self.sock_path = self.home / "comment-reply" / "reply.sock"

    def _call(self, method: str, args: dict) -> dict:
        kind = self._METHOD_TO_KIND.get(method)
        if not kind:
            raise CliError(f"unsupported board unix-socket method {method!r}")
        try:
            st = os.lstat(self.sock_path)
        except FileNotFoundError as exc:
            raise CliError(
                f"Lens is not running for {self.home} (missing {self.sock_path}); start Lens first"
            ) from exc
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid() or (stat.S_IMODE(st.st_mode) & 0o077):
            raise CliError("Lens local endpoint has unsafe ownership or permissions")
        payload = {"v": 1, "kind": kind, **{k: v for k, v in args.items() if v is not None}}
        encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        frame = struct.pack(">I", len(encoded)) + encoded
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(15.0)
                sock.connect(str(self.sock_path))
                sock.sendall(frame)
                header = _recv_exact(sock, 4)
                (length,) = struct.unpack(">I", header)
                if length == 0 or length > 512 * 1024:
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
        if not isinstance(response, dict) or not response.get("ok"):
            message = response.get("message") if isinstance(response, dict) else None
            code = response.get("code") if isinstance(response, dict) else None
            raise CliError(str(message or code or "Lens refused the board inbox request"))
        return response

    async def invoke(self, method: str, args: dict):
        return self._call(method, args)


async def load(client, ref: str) -> dict:
    result = await client.invoke("projects.ref_lookup", {"ref": ticket_ref(ref)})
    item = result.get("task")
    if not item:
        raise CliError(f"{ref} not found")
    return item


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


async def execute(args, client, stdin) -> None:
    verb = args.verb
    if args.plugin == "msg":
        body_text = args.message if args.message is not None else stdin.read().strip()
        if not body_text:
            raise CliError("provide a message with -m or stdin")
        res = await client.invoke("board.msg_send", {
            "to": args.to,
            "priority": args.priority,
            "topic": args.topic,
            "body": body_text,
            "sender": args.who,
        })
        print(json.dumps(res, ensure_ascii=False))
        return
    if args.plugin == "inbox":
        recipient = (args.recipient or "").strip()
        if not recipient:
            raise CliError("recipient is required (pass <recipient> or set NEXUS_NAME / LENS_WHO)")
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
                "who": args.who,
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
                "who": args.who,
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
    if args.noun == "page" and verb == "link-decisions":
        from lens.appspace import resolve_lens_data_home
        from lens.project_decision_links import link_decisions
        result = await link_decisions(
            client, home=(args.home or resolve_lens_data_home()).expanduser(),
            project=args.project, slug=args.slug, who=args.who, expected_sha256=args.expected_sha256,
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
            "author": args.who, "content": content,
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
            "new_slug": args.new_slug or "", "author": args.who,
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
    if args.noun == "thread":
        match = re.fullmatch(r"(T-[1-9][0-9]*)/(TH-[1-9][0-9]*)", args.ref.upper())
        if not match:
            raise CliError("name a discussion like T-123/TH-4")
        if verb == "reply":
            body = stdin.read()
            if not body.strip() or len(body) > 8000:
                raise CliError("reply stdin must contain 1–8000 characters")
            result = await client.invoke("comments.agent_reply", {
                "ref": args.ref.upper(), "body": body, "who": args.who,
                "expected_profile_binding": client.binding,
            })
            print(json.dumps(result, ensure_ascii=False))
            return
        item = await load(client, match[1])
        page = next((p for p in await threads(client, item) if p["thread"]["ref"] == match[2]), None)
        if page is None:
            raise CliError(f"{args.ref} not found")
        print(json.dumps(page["thread"], ensure_ascii=False))
        entries, before = [], None
        while True:
            request = {"thread_id": page["thread"]["id"], "limit": 100}
            if before is not None:
                request["before"] = before
            result = await client.invoke("comments.entries_list", request)
            entries = result["entries"] + entries
            next_before = result.get("before")
            if next_before is None:
                break
            if before is not None and next_before >= before:
                raise CliError("Lens returned a non-advancing entry cursor")
            before = next_before
        for entry in entries:
            print(json.dumps(entry, ensure_ascii=False))
        return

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
                "actor": args.who,
            })
            print(json.dumps(res, ensure_ascii=False))
            return
        res = await client.invoke("projects.action_dedupe_sweep", {
            "project_id": args.project,
            "dry_run": bool(args.dry_run),
            "max_open": args.max_open,
            "actor": args.who,
        })
        print(json.dumps(res, ensure_ascii=False))
        return

    if verb == "list" and getattr(args, "archived", False):
        items = (await client.invoke("projects.action_items_archived_list", {
            "project_id": getattr(args, "project", None),
            "query": "",
        }))["items"]
        items.sort(key=lambda i: int(ticket_ref(i["ref"])[2:]) if i.get("ref") else 0, reverse=True)
        for item in items[:args.limit]:
            canon = f" -> {item['canonicalItemRef']}" if item.get("canonicalItemRef") else ""
            reason = f" ({item['archiveReason']})" if item.get("archiveReason") else ""
            print(f"{row(item)} [ARCHIVED{canon}]{reason}")
        print(f"({len(items)} archived; showing {min(len(items), args.limit)})", file=sys.stderr)
        return

    if verb in ("list", "search"):
        items = (await client.invoke("projects.action_items_list", {}))["items"]
    if verb == "list":
        items = [i for i in items if (args.all or (i.get("status") not in ("done", "cancelled") and not is_idea(i)))
                 and (not args.status or i.get("status") == args.status)
                 and (not args.assignee or assignee(i).lower() == args.assignee.lower())]
        items.sort(key=lambda i: int(ticket_ref(i["ref"])[2:]), reverse=True)
        for item in items[:args.limit]:
            print(row(item))
        print(f"({len(items)} matching; showing {min(len(items), args.limit)})", file=sys.stderr)
        return
    if verb == "search":
        print_hits(search(items, args.words, args.all), args.words, args.limit)
        return
    if verb == "create":
        description = stdin.read().strip()
        if not description:
            raise CliError("give the description on stdin (current truth only)")
        check_manual_entry("ticket", args.title)
        if getattr(args, "force", False) and not getattr(args, "distinct_reason", None):
            raise CliError(
                "--force bypass is removed (D-111a); choose --add-update-to T-N, --link-to T-N, or --distinct-reason '...'",
                3,
            )
        explicit_project = getattr(args, "project", None) or ""
        project_id, project_name = await _resolve_ticket_project(client, explicit_project)
        has_resolution = bool(
            getattr(args, "add_update_to", None)
            or getattr(args, "link_to", None)
            or getattr(args, "distinct_reason", None)
        )
        if not has_resolution:
            check = await client.invoke("projects.action_item_check_duplicates", {
                "title": args.title,
                "description": description,
                "labels": args.label or [],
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
                "labels": args.label or [], "parent_id": None,
                "egregoreProjectId": project_id, "project": project_name,
                "origin": {"type": "agent", "id": args.who}}
        if args.assignee:
            item["assignee"] = {"type": "user", "id": args.assignee}
        create_payload: dict[str, Any] = {"item": item}
        if dedupe_resolution is not None:
            create_payload["dedupe_resolution"] = dedupe_resolution
        result = await client.invoke("projects.action_item_create", create_payload)
        if not project_id:
            print(
                "lens: created ticket with no project (pass --project <id-or-name> or set NEXUS_PROJECT)",
                file=sys.stderr,
            )
        print(result["ref"])
        return

    item = await load(client, args.a if verb == "link" else args.ref)
    if verb == "show":
        print(row(item))
        print(f"labels: {', '.join(item.get('labels') or [])}   idea: {is_idea(item)}")
        print("\n" + (item.get("description") or "(no description)").strip() + "\n")
        updates = await client.invoke("projects.action_item_updates_list", {"item_id": item["id"]})
        if updates["updates"] and args.updates:
            print("Recent updates:")
            for update in updates["updates"][:args.updates]:
                print(f"  {update['author'] or '-'}: {' '.join(update['body'].split())[:220]}")
        pages = await threads(client, item)
        if pages:
            print("Comment threads: " + ", ".join(f"{p['thread']['ref']} ({p['thread']['state']}) {p['thread'].get('title') or ''}" for p in pages))
        return
    if verb == "update":
        body = " ".join(args.text.split())
        if not body or len(body) > 500:
            raise CliError("update must contain 1–500 characters after whitespace normalization")
        check_manual_entry("update", args.text)
        result = await client.invoke("projects.action_item_update_add", {
            "item_id": item["id"], "body": body, "kind": args.kind, "author": args.who, "source": "cli",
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
            "actor": args.who,
            "canonical_item_id": canonical_id,
            "link_kind": args.link_kind,
            "expected_project_id": item.get("egregoreProjectId") or "",
        })
    elif verb == "restore":
        result = await client.invoke("projects.action_item_restore", {
            "id": item["id"],
            "actor": args.who,
            "note": args.note or "",
            "expected_project_id": item.get("egregoreProjectId") or "",
        })
    elif verb == "link":
        target = await load(client, args.b)
        result = await client.invoke("projects.action_item_link_add", {
            "source_item_id": item["id"], "target_item_id": target["id"], "kind": args.kind, "created_by": args.who,
            "expected_source_project_id": item.get("egregoreProjectId") or "",
            "expected_target_project_id": target.get("egregoreProjectId") or "",
        })
    else:
        note: str | None = None
        if verb == "status":
            patch = {"status": args.state}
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
            "update_author": args.who, "update_source": "cli",
        }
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


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(prog="lens", description=__doc__)
    root.add_argument("--home", type=Path, help="Lens data home (must match the running Lens)")
    plugins = root.add_subparsers(dest="plugin", required=True)
    nouns = plugins.add_parser("projects").add_subparsers(dest="noun", required=True)
    pages = nouns.add_parser("page").add_subparsers(dest="verb", required=True)
    save = pages.add_parser("save", help="Write a page from stdin after validation")
    save.add_argument("project", type=nonempty)
    save.add_argument("kind", choices=("plans", "docs", "reports", "templates"))
    save.add_argument("slug", nargs="?", type=nonempty, help="Optional on --create-only (generated from title)")
    save.add_argument("--who", default=os.environ.get("LENS_WHO"))
    guard = save.add_mutually_exclusive_group(required=True)
    guard.add_argument("--create-only", action="store_true")
    guard.add_argument("--expected-sha256", type=nonempty)
    links = pages.add_parser("link-decisions", help="Link review questions in a saved plan to Board decisions")
    links.add_argument("project", type=nonempty)
    links.add_argument("slug", type=nonempty)
    links.add_argument("--expected-sha256", required=True, type=nonempty)
    links.add_argument("--who", default=os.environ.get("LENS_WHO"))
    rename = pages.add_parser("rename", help="Rename a page and keep a redirect from its old slug")
    rename.add_argument("project", type=nonempty)
    rename.add_argument("kind", choices=("plans", "docs", "reports", "templates"))
    rename.add_argument("slug", type=nonempty)
    rename.add_argument("new_slug", nargs="?", type=nonempty, help="Optional when --title is provided (generated from title)")
    rename.add_argument("--title", type=nonempty)
    rename.add_argument("--expected-sha256", type=nonempty)
    rename.add_argument("--who", default=os.environ.get("LENS_WHO"))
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
        "link",
        "archive",
        "restore",
        "dedupe-sweep",
        "create",
        "reattribute",
        "backfill-git-work",
    ):
        command = tickets.add_parser(verb)
        if verb not in ("list", "search", "check-duplicates", "dedupe-sweep", "create", "link", "reattribute", "backfill-git-work"):
            command.add_argument("ref")
        if verb == "list":
            command.add_argument("--status")
            command.add_argument("--assignee")
            command.add_argument("--archived", action="store_true", help="List archived tickets")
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
            command.add_argument("--updates", type=positive, default=8)
        if verb == "search":
            command.add_argument("words", type=nonempty)
        if verb == "update":
            command.add_argument("text")
            command.add_argument("--kind", choices=KINDS, default="note")
        if verb == "status":
            command.add_argument("state", choices=STATES)
        if verb in ("title", "create"):
            if verb == "create":
                command.add_argument("--title", required=True, type=nonempty)
            else:
                command.add_argument("title", type=nonempty)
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
        if verb == "create":
            command.add_argument("--assignee", type=nonempty)
            command.add_argument("--priority", default="medium")
            command.add_argument("--status", choices=STATES, default="todo")
            command.add_argument("--label", action="append")
            command.add_argument("--project", type=nonempty)
            command.add_argument("--add-update-to", type=nonempty, help="Append update to an existing ticket instead of filing a duplicate")
            command.add_argument("--link-to", type=nonempty, help="Create new ticket and link it to an existing ticket ref")
            command.add_argument("--link-kind", choices=("relates_to", "regression_of", "supersedes", "duplicates"), default="relates_to")
            command.add_argument("--distinct-reason", type=nonempty, help="Required rationale when filing a distinct ticket despite a strong match")
            command.add_argument("--force", action="store_true", help=argparse.SUPPRESS)
        if verb not in ("list", "show", "search", "check-duplicates", "backfill-git-work"):
            command.add_argument("--who", default=os.environ.get("LENS_WHO"))
    discussion = nouns.add_parser("thread").add_subparsers(dest="verb", required=True)
    for verb in ("history", "reply"):
        command = discussion.add_parser(verb)
        command.add_argument("ref")
        if verb == "reply":
            command.add_argument("--who", default=os.environ.get("LENS_WHO"))
    msg_cmd = plugins.add_parser("msg")
    msg_cmd.add_argument("to", type=nonempty)
    msg_cmd.add_argument("--priority", choices=("urgent", "normal"), default="normal")
    msg_cmd.add_argument("--topic", required=True, type=nonempty)
    msg_cmd.add_argument("-m", "--message")
    msg_cmd.add_argument("--who", default=os.environ.get("LENS_WHO", "user"))
    inbox_cmds = plugins.add_parser("inbox").add_subparsers(dest="verb", required=True)
    default_recipient = os.environ.get("NEXUS_NAME") or os.environ.get("LENS_WHO") or ""
    inbox_list = inbox_cmds.add_parser("list")
    inbox_list.add_argument("recipient", nargs="?", default=default_recipient)
    inbox_list.add_argument("--all", action="store_true")
    inbox_read = inbox_cmds.add_parser("read")
    inbox_read.add_argument("recipient", nargs="?", default=default_recipient)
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
    att_req.add_argument("--who", default=os.environ.get("LENS_WHO") or os.environ.get("NEXUS_NAME"))
    att_res = attention_cmds.add_parser("resolve", help="Clear or dismiss an open Needs-you item")
    att_res.add_argument("--id", default=None)
    att_res.add_argument("--dedupe-key", default=None)
    att_res.add_argument("--reason", default="", help="Resolution reason")
    att_res.add_argument("--dismiss", action="store_true")
    att_res.add_argument("--verify", action="store_true", default=None, help="Verify action completion before clearing")
    att_res.add_argument("--force", action="store_true", help="Clear even if verification fails (marks unverified)")
    att_res.add_argument("--notify-agent", action="store_true", default=None, help="Notify requesting agent over Nexus")
    att_res.add_argument("--who", default=os.environ.get("LENS_WHO") or os.environ.get("NEXUS_NAME") or "user")
    att_list = attention_cmds.add_parser("list", help="List cross-project Needs-you items oldest-first")
    att_list.add_argument("--project", default=None)
    att_list.add_argument("--type", choices=("decision", "conversation", "action"), default=None)
    att_list.add_argument("--include-resolved", action="store_true")
    att_list.add_argument("--limit", type=positive, default=None)
    return root


def main(argv: list[str] | None = None) -> int:
    words = sys.argv[1:] if argv is None else argv
    if words[:3] == ["projects", "page", "check"]:
        from lens.project_document_rules import main as check
        return check(words[3:])
    args = parser().parse_args(argv)
    try:
        if hasattr(args, "who"):
            args.who = (args.who or "").strip()
            if not args.who or len(args.who) > 120 or any(ord(c) < 32 or 127 <= ord(c) < 160 for c in args.who):
                raise CliError("--who NAME or LENS_WHO is required for writes (1–120 characters, no controls)")
        from lens.appspace import resolve_lens_data_home
        home = args.home or resolve_lens_data_home()

        if args.plugin in ("inbox", "msg", "attention"):
            # Pure-stdlib path over the running Lens's 0600 Unix socket: works on Python 3.10+
            # with zero third-party deps (no aiohttp, no pydantic, no CDP port needed).
            board_client = UnixSocketBoardClient(home)
            asyncio.run(execute(args, board_client, sys.stdin))
            return 0

        async def run():
            import aiohttp
            try:
                async def _inner():
                    async with LensClient(home.expanduser(), os.environ.get("LENS_CDP_URL", "http://127.0.0.1:9463")) as client:
                        await execute(args, client, sys.stdin)
                await asyncio.wait_for(_inner(), timeout=60)
            except (aiohttp.ClientError, TimeoutError, asyncio.TimeoutError) as exc:
                raise CliError("Lens connection failed or timed out; outcome may be unknown, not retried") from exc
        asyncio.run(run())
        return 0
    except (CliError, OSError, RuntimeError, ValueError, TimeoutError, asyncio.TimeoutError) as exc:
        print(f"lens: {exc}", file=sys.stderr)
        return exc.code if isinstance(exc, CliError) else 2


if __name__ == "__main__":
    raise SystemExit(main())
