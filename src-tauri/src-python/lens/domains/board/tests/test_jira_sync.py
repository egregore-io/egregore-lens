"""End-to-end tests for Action Board <-> Jira Cloud REST revision 3 sync."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import sqlite3
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest

from lens.bus import default_bus
from lens.domains.board import jira_sync
from lens.domains.board import store as board_store
from lens.domains.board.scheduler import BoardScheduler
from lens.domains.board.service import BoardService, _AnyArgs
from lens.domains.comments import reply_ingress
from lens.domains.projects import board_lane
from lens.stores import scaffold_cache as sc


class MockJiraState:
    """In-memory Jira Cloud REST revision 3 server state for hermetic E2E tests."""

    def __init__(self, *, valid_email: str, valid_token: str) -> None:
        self.valid_email = valid_email
        self.valid_token = valid_token
        self.account_name = "Operator Demo"
        self.projects: list[dict[str, str]] = [
            {"key": "DEMO", "name": "Action Board Demo"},
            {"key": "ENG", "name": "Engineering"},
        ]
        self.next_issue_num = 1
        self.issues: dict[str, dict[str, Any]] = {}
        self.remote_links: dict[str, list[dict[str, Any]]] = {}
        self.requests: list[tuple[str, str, Any]] = []
        self.fail_next_status: int | None = None
        self.fail_body_echo_secret: str | None = None
        self.redirect_path: str | None = None
        self.expired_key_mode: str | None = None  # "empty_list" | "http_400"
        self.assignable_users: list[dict[str, Any]] = [
            {
                "accountId": "acc-operator-1",
                "displayName": "Operator Demo",
                "emailAddress": "operator@example.com",
                "accountType": "atlassian",
                "active": True,
                "avatarUrls": {"48x48": "https://avatar.example.com/operator.png"},
            },
            {
                "accountId": "acc-collab-1",
                "displayName": "Windows Maintainer",
                "emailAddress": "maintainer@example.com",
                "accountType": "atlassian",
                "active": True,
                "avatarUrls": {"48x48": "https://avatar.example.com/collab.png"},
            },
            {
                "accountId": "acc-collab-2",
                "displayName": "Release Reviewer",
                "emailAddress": "reviewer@example.com",
                "accountType": "atlassian",
                "active": True,
                "avatarUrls": {"48x48": "https://avatar.example.com/reviewer.png"},
            },
            {
                "accountId": "acc-bot-1",
                "displayName": "Automation Bot",
                "accountType": "app",
                "active": True,
            },
            {
                "accountId": "acc-inactive-1",
                "displayName": "Former Member",
                "accountType": "atlassian",
                "active": False,
            },
        ]
        self.workflow_statuses: list[tuple[str, str, str]] = [
            ("11", "To Do", "new"),
            ("10", "Backlog", "new"),
            ("21", "In Progress", "indeterminate"),
            ("31", "In Review", "indeterminate"),
            ("41", "Done", "done"),
            ("51", "Cancelled", "done"),
        ]
        self._lock = threading.RLock()

    def add_remote_issue(
        self,
        *,
        project_key: str = "DEMO",
        summary: str,
        description: Any = None,
        priority: str = "Medium",
        status_name: str = "To Do",
        status_category: str = "new",
        created: str,
        updated: str | None = None,
        creator: dict[str, Any] | None = None,
        assignee: dict[str, Any] | None = None,
        labels: list[str] | None = None,
    ) -> str:
        with self._lock:
            key = f"{project_key}-{self.next_issue_num}"
            iid = str(20000 + self.next_issue_num)
            self.next_issue_num += 1
            sid = self.status_id_for_name(status_name)
            status_obj: dict[str, Any] = {
                "name": status_name,
                "statusCategory": {"key": status_category},
            }
            if sid:
                status_obj["id"] = sid
            fields: dict[str, Any] = {
                "summary": summary,
                "description": description,
                "priority": {"name": priority},
                "labels": list(labels or []),
                "status": status_obj,
                "created": created,
                "updated": updated or created,
                "assignee": assignee,
            }
            if creator is not None:
                fields["creator"] = creator
                fields["reporter"] = creator
            self.issues[key] = {"id": iid, "key": key, "fields": fields}
            return key

    def status_id_for_name(self, status_name: str) -> str:
        low = status_name.strip().lower()
        for tid, name, _cat in self.workflow_statuses:
            if name.strip().lower() == low:
                return f"100{tid}"
        return ""

    def set_issue_status(
        self,
        key: str,
        status_name: str,
        category_key: str,
        *,
        status_id: str | None = None,
        updated: str | None = None,
    ) -> None:
        with self._lock:
            issue = self.issues[key]
            sid = status_id if status_id is not None else self.status_id_for_name(status_name)
            status_obj: dict[str, Any] = {
                "name": status_name,
                "statusCategory": {"key": category_key},
            }
            if sid:
                status_obj["id"] = sid
            issue["fields"]["status"] = status_obj
            issue["fields"]["updated"] = updated or f"2026-12-17T12:00:{self.next_issue_num:02d}.{int(time.time() * 1000) % 1000:03d}+0000"


def _start_mock_jira(state: MockJiraState) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, code: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization") or ""
            expected_raw = f"{state.valid_email}:{state.valid_token}".encode("utf-8")
            expected = "Basic " + base64.b64encode(expected_raw).decode("ascii")
            if auth != expected:
                self._send_json(401, {"errorMessages": ["Unauthorized"]})
                return False
            return True

        def _read_body(self) -> Any:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return None
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def _dispatch(self, method: str) -> None:
            parsed = urlsplit(self.path)
            path = parsed.path
            body = self._read_body() if method in ("POST", "PUT") else None
            with state._lock:
                state.requests.append((method, path, body))
                if state.redirect_path and path == state.redirect_path:
                    self.send_response(302)
                    self.send_header("Location", "https://evil.example/steal")
                    self.end_headers()
                    return
                if not self._check_auth():
                    return
                if state.fail_next_status is not None:
                    code = state.fail_next_status
                    state.fail_next_status = None
                    msg = f"Injected error {state.fail_body_echo_secret or ''}".strip()
                    self._send_json(code, {"errorMessages": [msg]})
                    return

                if method == "GET" and path == "/rest/api/3/myself":
                    if state.expired_key_mode is not None:
                        self._send_json(401, {"errorMessages": ["Unauthorized"]})
                        return
                    self._send_json(200, {
                        "accountId": "acc-operator-1",
                        "displayName": state.account_name,
                        "emailAddress": state.valid_email,
                    })
                    return

                if method == "GET" and path == "/rest/api/3/project/search":
                    if state.expired_key_mode == "empty_list":
                        self._send_json(200, {"values": []})
                        return
                    if state.expired_key_mode == "http_400":
                        self._send_json(400, {"errorMessages": ["Bad request"]})
                        return
                    self._send_json(200, {"values": list(state.projects)})
                    return

                if method == "GET" and path.startswith("/rest/api/3/project/") and not path.endswith("/statuses"):
                    if state.expired_key_mode is not None:
                        self._send_json(401, {"errorMessages": ["Unauthorized"]})
                        return
                    pkey = path[len("/rest/api/3/project/"):].strip("/")
                    found = next((p for p in state.projects if p["key"].upper() == pkey.upper()), None)
                    if found is None:
                        self._send_json(404, {"errorMessages": ["Project not found"]})
                    else:
                        self._send_json(200, found)
                    return

                if method == "GET" and path.startswith("/rest/api/3/project/") and path.endswith("/statuses"):
                    statuses_payload = [
                        {
                            "id": f"100{tid}",
                            "name": name,
                            "statusCategory": {"key": cat},
                        }
                        for tid, name, cat in state.workflow_statuses
                    ]
                    # Return two issue types sharing statuses to exercise deduplication & ordering.
                    self._send_json(200, [
                        {"id": "10001", "name": "Task", "statuses": list(reversed(statuses_payload))},
                        {"id": "10002", "name": "Bug", "statuses": statuses_payload},
                    ])
                    return

                if method == "GET" and path == "/rest/api/3/user/assignable/search":
                    from urllib.parse import parse_qs

                    qs = parse_qs(parsed.query)
                    q = (qs.get("query") or [""])[0].strip().lower()
                    matched = [
                        dict(u)
                        for u in state.assignable_users
                        if not q or q in str(u.get("displayName") or "").lower()
                    ]
                    self._send_json(200, matched)
                    return

                if method == "POST" and path == "/rest/api/3/issue":
                    fields = (body or {}).get("fields") or {}
                    pkey = str((fields.get("project") or {}).get("key") or "DEMO")
                    key = f"{pkey}-{state.next_issue_num}"
                    iid = str(10000 + state.next_issue_num)
                    state.next_issue_num += 1
                    init_tid, init_name, init_cat = state.workflow_statuses[0]
                    raw_assignee = fields.get("assignee")
                    resolved_assignee = None
                    if isinstance(raw_assignee, dict) and raw_assignee.get("accountId"):
                        aid = str(raw_assignee["accountId"])
                        found_u = next((u for u in state.assignable_users if u.get("accountId") == aid), None)
                        resolved_assignee = (
                            dict(found_u)
                            if found_u is not None
                            else {"accountId": aid, "displayName": aid}
                        )
                    issue = {
                        "id": iid,
                        "key": key,
                        "fields": {
                            "summary": fields.get("summary", ""),
                            "description": fields.get("description"),
                            "priority": fields.get("priority", {"name": "Medium"}),
                            "labels": list(fields.get("labels") or []),
                            "assignee": resolved_assignee,
                            "status": {
                                "id": f"100{init_tid}",
                                "name": init_name,
                                "statusCategory": {"key": init_cat},
                            },
                            "updated": f"2026-12-17T12:00:00.{state.next_issue_num:03d}+0000",
                        },
                    }
                    state.issues[key] = issue
                    self._send_json(201, {"id": iid, "key": key})
                    return

                if path.startswith("/rest/api/3/issue/"):
                    rest = path[len("/rest/api/3/issue/"):]
                    parts = rest.split("/")
                    key = parts[0]
                    if key not in state.issues:
                        self._send_json(404, {"errorMessages": [f"Issue {key} does not exist"]})
                        return
                    if len(parts) == 1 and method == "GET":
                        self._send_json(200, state.issues[key])
                        return
                    if len(parts) == 1 and method == "PUT":
                        fields = (body or {}).get("fields") or {}
                        cur = state.issues[key]["fields"]
                        for k in ("summary", "description", "priority", "labels"):
                            if k in fields:
                                cur[k] = fields[k]
                        if "assignee" in fields:
                            raw_a = fields["assignee"]
                            if raw_a is None:
                                cur["assignee"] = None
                            elif isinstance(raw_a, dict) and raw_a.get("accountId"):
                                aid = str(raw_a["accountId"])
                                found_u = next((u for u in state.assignable_users if u.get("accountId") == aid), None)
                                cur["assignee"] = (
                                    dict(found_u)
                                    if found_u is not None
                                    else {"accountId": aid, "displayName": aid}
                                )
                        cur["updated"] = f"2026-12-17T12:01:{len(state.requests):02d}.000+0000"
                        self._send_json(204, {})
                        return
                    if len(parts) == 2 and parts[1] == "transitions" and method == "GET":
                        transitions = [
                            {
                                "id": tid,
                                "name": name,
                                "to": {"id": f"100{tid}", "name": name, "statusCategory": {"key": cat}},
                            }
                            for tid, name, cat in state.workflow_statuses
                        ]
                        self._send_json(200, {"transitions": transitions})
                        return
                    if len(parts) == 2 and parts[1] == "transitions" and method == "POST":
                        tid = str(((body or {}).get("transition") or {}).get("id") or "")
                        match = next((t for t in state.workflow_statuses if t[0] == tid), None)
                        if match is None:
                            self._send_json(400, {"errorMessages": ["Invalid transition"]})
                            return
                        state.issues[key]["fields"]["status"] = {
                            "id": f"100{match[0]}",
                            "name": match[1],
                            "statusCategory": {"key": match[2]},
                        }
                        state.issues[key]["fields"]["updated"] = (
                            f"2026-12-17T12:02:{len(state.requests):02d}.000+0000"
                        )
                        self._send_json(204, {})
                        return
                    if len(parts) == 2 and parts[1] == "remotelink" and method == "POST":
                        links = state.remote_links.setdefault(key, [])
                        gid = (body or {}).get("globalId")
                        links[:] = [l for l in links if l.get("globalId") != gid]
                        links.append(body)
                        self._send_json(200, {"id": len(links)})
                        return

                if method == "POST" and path == "/rest/api/3/search/jql":
                    if state.expired_key_mode == "empty_list":
                        self._send_json(200, {"issues": [], "isLast": True})
                        return
                    if state.expired_key_mode == "http_400":
                        self._send_json(400, {"errorMessages": ["The value 'DEMO' does not exist for the field 'project'."]})
                        return
                    self._send_json(200, {"issues": list(state.issues.values()), "isLast": True})
                    return

                self._send_json(404, {"errorMessages": [f"Unhandled route {method} {path}"]})

        def do_GET(self) -> None:
            self._dispatch("GET")

        def do_POST(self) -> None:
            self._dispatch("POST")

        def do_PUT(self) -> None:
            self._dispatch("PUT")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


def _seed_test_projects(*project_ids: str) -> None:
    conn = sc._connect_ui_cache_db()
    try:
        for pid in project_ids:
            conn.execute(
                "INSERT OR IGNORE INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?)",
                (pid, pid, 1_760_000_000_000, 1_760_000_000_000, "active"),
            )
        conn.commit()
    finally:
        conn.close()


@pytest.fixture
def isolated_board_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    jira_sync._LAST_POLL_BY_PROJECT.clear()
    jira_sync._RETRY_BACKOFF_BY_ITEM.clear()
    conn = sc._connect_ui_cache_db()
    try:
        board_store.ensure_board_schema(conn)
    finally:
        conn.close()
    yield db_path
    jira_sync._LAST_POLL_BY_PROJECT.clear()
    jira_sync._RETRY_BACKOFF_BY_ITEM.clear()


def test_status_priority_adf_and_kanban_mapping() -> None:
    # URL normalization & security
    with pytest.raises(jira_sync.JiraSyncError, match="https://"):
        jira_sync.normalize_site_url("http://example.atlassian.net")
    with pytest.raises(jira_sync.JiraSyncError, match="credentials"):
        jira_sync.normalize_site_url("https://user:pass@example.atlassian.net")
    with pytest.raises(jira_sync.JiraSyncError, match="invalid port"):
        jira_sync.normalize_site_url("https://demo.atlassian.net:99999")
    with pytest.raises(jira_sync.JiraSyncError, match="invalid port"):
        jira_sync.normalize_site_url("https://demo.atlassian.net:abc")
    bad_port = jira_sync.connect_jira(
        "proj-port",
        site_url="https://demo.atlassian.net:abc",
        email="operator@example.com",
        token="tok_port_secret",
    )
    assert bad_port["ok"] is False
    assert "invalid port" in bad_port["error"].lower()
    assert "tok_port_secret" not in bad_port["error"]
    assert jira_sync.normalize_site_url("operatorworkspace-44931117.atlassian.net/") == (
        "https://operatorworkspace-44931117.atlassian.net"
    )

    # Company-managed Kanban transitions (Backlog / Selected for Development / In Progress / Done)
    kanban_transitions = [
        {"id": "1", "name": "Backlog", "to": {"id": "1001", "name": "Backlog", "statusCategory": {"key": "new"}}},
        {"id": "2", "name": "Selected for Development", "to": {"id": "1002", "name": "Selected for Development", "statusCategory": {"key": "new"}}},
        {"id": "3", "name": "In Progress", "to": {"id": "1003", "name": "In Progress", "statusCategory": {"key": "indeterminate"}}},
        {"id": "4", "name": "Done", "to": {"id": "1004", "name": "Done", "statusCategory": {"key": "done"}}},
    ]
    assert jira_sync.pick_jira_transition("backlog", kanban_transitions)["id"] == "1"
    assert jira_sync.pick_jira_transition("todo", kanban_transitions)["id"] == "2"
    assert jira_sync.pick_jira_transition("in_progress", kanban_transitions)["id"] == "3"
    assert jira_sync.pick_jira_transition("in_review", kanban_transitions)["id"] == "3"  # indeterminate fallback
    assert jira_sync.pick_jira_transition("done", kanban_transitions)["id"] == "4"
    # under auto mode, blocked & cancelled do not force coarse category transitions.
    assert jira_sync.pick_jira_transition("blocked", kanban_transitions) is None
    assert jira_sync.pick_jira_transition("cancelled", kanban_transitions) is None
    # Explicit ID-keyed status mapping overrides name & category even after renames.
    assert jira_sync.pick_jira_transition("cancelled", kanban_transitions, status_mapping={"cancelled": "1004"})["id"] == "4"
    assert jira_sync.pick_jira_transition("blocked", kanban_transitions, status_mapping={"blocked": "9999"}) is None

    # Jira -> Lens status mapping (explicit inverse ID wins + canonical priority for many-to-one)
    assert jira_sync.jira_status_to_board_status("Selected for Development", "new") == "todo"
    assert jira_sync.jira_status_to_board_status("Backlog", "new") == "backlog"
    assert jira_sync.jira_status_to_board_status("In Progress", "indeterminate") == "in_progress"
    assert jira_sync.jira_status_to_board_status("In Review", "indeterminate") == "in_review"
    assert jira_sync.jira_status_to_board_status("Done", "done") == "done"
    assert jira_sync.jira_status_to_board_status("Won't Do", "done") == "cancelled"
    assert (
        jira_sync.jira_status_to_board_status(
            "Renamed Weird Column",
            "indeterminate",
            status_id="1003",
            status_mapping={"blocked": "1003"},
        )
        == "blocked"
    )
    assert (
        jira_sync.jira_status_to_board_status(
            "Shared Column",
            "new",
            status_id="1002",
            status_mapping={"backlog": "1002", "todo": "1002"},
        )
        == "todo"
    )
    assert jira_sync.compute_status_mapping_errors(
        {"todo": "1002", "blocked": "9999"},
        [{"id": "1002", "name": "Selected", "category": "new"}],
    ) == [{"lensStatus": "blocked", "jiraStatusId": "9999"}]

    # Priority, labels, and ADF
    assert jira_sync.board_priority_to_jira("urgent") == "Highest"
    assert jira_sync.board_priority_to_jira("high") == "High"
    assert jira_sync.board_priority_to_jira("low") == "Low"
    assert jira_sync.build_jira_labels(["demo", "my label"], "validator") == ["demo", "my-label", "agent:validator"]
    adf = jira_sync.text_to_adf("First line\nSecond line\n\nSecond paragraph")
    assert adf["type"] == "doc" and adf["version"] == 1
    assert len(adf["content"]) == 2
    assert adf["content"][0]["content"][1] == {"type": "hardBreak"}


@pytest.mark.loopback
def test_redirect_rejection(isolated_board_env: Path) -> None:
    # 3xx redirects are refused (never forward Basic auth header to redirect target).
    state = MockJiraState(valid_email="operator@example.com", valid_token="tok_secret_redirect_12345")
    state.redirect_path = "/rest/api/3/myself"
    server, base_url = _start_mock_jira(state)
    try:
        res = jira_sync.connect_jira(
            "proj-1",
            site_url=base_url,
            email="operator@example.com",
            token="tok_secret_redirect_12345",
        )
        assert res["ok"] is False
        assert "redirect" in res["error"].lower()
        assert "tok_secret_redirect_12345" not in res["error"]
        assert not jira_sync.has_jira_token("proj-1")
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_e2e_connect_push_poll_error_and_disconnect(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_token = "ATATT3xFfGF0_SUPER_SECRET_DEMO_TOKEN_987654321"
    state = MockJiraState(valid_email="operator@example.com", valid_token=secret_token)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    project_id = "proj-demo-1"
    _seed_test_projects(project_id, "proj-other-2")

    # Capture board.changed emissions via monkeypatching board_lane.stage to verify live UI refreshes.
    staged_events: list[tuple[str, str, dict[str, Any]]] = []
    real_stage = board_lane.stage

    def _spy_stage(conn: Any, kind: str, record_id: str, payload: dict[str, Any], **kw: Any) -> Any:
        staged_events.append((kind, record_id, dict(payload)))
        return real_stage(conn, kind, record_id, payload, **kw)

    monkeypatch.setattr(board_lane, "stage", _spy_stage)

    try:
        # 1. Disconnected initial status.
        st0 = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st0 == {"ok": True, "connected": False, "tokenSet": False, "polling": False}

        # 2. Invalid credentials rejected BEFORE saving anything.
        bad = asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token="wrong_tok_abc"),
                None,
            )
        )
        assert bad["ok"] is False
        assert "401" in bad["error"]
        assert "wrong_tok_abc" not in bad["error"]
        assert not jira_sync.has_jira_token(project_id)
        assert not (isolated_board_env.parent / "jira-secrets.json").exists()

        # 3. Valid connect succeeds, saves token ONLY in 0600 file, never in SQLite or status response.
        ok = asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token=secret_token),
                None,
            )
        )
        assert ok["ok"] is True
        assert ok["accountName"] == "Operator Demo"
        assert ok["siteUrl"] == base_url
        assert str(ok.get("connectionId") or "").startswith("jira_")
        assert ok.get("label")

        secrets_file = isolated_board_env.parent / "jira-secrets.json"
        assert secrets_file.exists()
        assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600
        # Verify token is NEVER in SQLite database bytes!
        assert secret_token.encode("utf-8") not in isolated_board_env.read_bytes()

        st1 = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st1["ok"] is True
        assert st1["connected"] is True
        assert st1["tokenSet"] is True
        assert st1["accountName"] == "Operator Demo"
        assert st1["polling"] is False  # no Jira project selected yet
        assert secret_token not in json.dumps(st1)

        # 4. List projects & select DEMO.
        plist = asyncio.run(svc.jira_list_projects(_AnyArgs(projectId=project_id), None))
        assert plist["ok"] is True
        assert [p["key"] for p in plist["projects"]] == ["DEMO", "ENG"]

        pset = asyncio.run(svc.jira_set_project(_AnyArgs(projectId=project_id, projectKey="DEMO"), None))
        assert pset["ok"] is True
        assert pset["projectKey"] == "DEMO"
        assert pset["projectName"] == "Action Board Demo"
        assert pset["connectionId"] == ok["connectionId"]

        st2 = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st2["projectKey"] == "DEMO"
        assert st2["projectName"] == "Action Board Demo"
        assert st2["polling"] is True

        # 5. Create ticket via Lens Action Board -> auto-queues outbound push -> scheduler pushes to Jira.
        created = asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-jira-demo-1",
                        "title": "Build Action Board Jira sync demo",
                        "description": "Line one\n\nLine two with details",
                        "status": "in_progress",
                        "priority": "high",
                        "egregoreProjectId": project_id,
                        "labels": ["demo", "interview prep"],
                        "assignee": {"type": "profile", "id": "validator"},
                        "createdAt": 1_760_000_000_000,
                        "updatedAt": 1_760_000_000_000,
                    },
                ),
                None,
            )
        )
        assert created["id"] == "item-jira-demo-1"
        assert created["metadata"]["jira"]["syncState"] == "pending"

        # Run one scheduler pass to drain outbound push.
        sched = BoardScheduler(sender_factory=lambda: (lambda *_a, **_kw: None), runtime_facts_provider=lambda: {})
        tick_res = sched.run_once(now_ms=int(time.time() * 1000))
        assert tick_res["jiraSync"]["pushed"] == 1
        assert tick_res["jiraSync"]["errors"] == []

        # Verify Jira issue DEMO-1 was created with ADF, priority, assignee label, status transition, and remote link.
        assert "DEMO-1" in state.issues
        jissue = state.issues["DEMO-1"]["fields"]
        assert jissue["summary"] == "Build Action Board Jira sync demo"
        assert jissue["description"]["type"] == "doc"
        assert jissue["description"]["version"] == 1
        assert len(jissue["description"]["content"]) == 2
        assert jissue["priority"]["name"] == "High"
        assert "agent:validator" in jissue["labels"]
        assert "interview-prep" in jissue["labels"]
        assert jissue["status"]["name"] == "In Progress"

        rlinks = state.remote_links.get("DEMO-1") or []
        assert len(rlinks) == 1
        assert rlinks[0]["globalId"] == "egregore-lens:item-jira-demo-1"
        assert "T-" in rlinks[0]["object"]["title"]

        # Verify Lens projection carries metadata.jira and does NOT duplicate DEMO-1 into boardLinks.
        listed = asyncio.run(svc.items_list(_AnyArgs(projection="lens", projectId=project_id), None))
        proj_item = next(it for it in listed["items"] if it["id"] == "item-jira-demo-1")
        jmeta = proj_item["metadata"]["jira"]
        assert jmeta["issueKey"] == "DEMO-1"
        assert jmeta["url"] == f"{base_url}/browse/DEMO-1"
        assert jmeta["syncState"] == "synced"
        assert isinstance(jmeta["lastSyncedAt"], int)
        assert "error" not in jmeta
        assert not any(l.get("toRef") == "DEMO-1" for l in proj_item.get("boardLinks") or [])

        # 6. Whole-item echo update (including nested metadata.jira!) must NOT raise primitive-metadata error
        #    and must push updated title + priority + status to Jira.
        updated = asyncio.run(
            svc.item_update(
                _AnyArgs(
                    projection="lens",
                    id="item-jira-demo-1",
                    patch={
                        "title": "Build Action Board Jira sync demo (updated)",
                        "priority": "urgent",
                        "status": "in_review",
                        "metadata": proj_item["metadata"],  # nested jira object echoed by UI!
                    },
                ),
                None,
            )
        )
        assert updated["status"] == "in_review"
        assert updated["metadata"]["jira"]["syncState"] == "pending"

        sync_res = asyncio.run(svc.jira_sync_now(_AnyArgs(projectId=project_id), None))
        assert sync_res["ok"] is True
        assert sync_res["pushed"] == 1
        assert state.issues["DEMO-1"]["fields"]["summary"] == "Build Action Board Jira sync demo (updated)"
        assert state.issues["DEMO-1"]["fields"]["priority"]["name"] == "Highest"
        assert state.issues["DEMO-1"]["fields"]["status"]["name"] == "In Review"

        # 7. Non-status Jira edit (updated timestamp changes, status stays In Review) must NOT modify Lens or echo.
        req_count_before = len(state.requests)
        state.set_issue_status("DEMO-1", "In Review", "indeterminate", updated="2026-12-17T12:10:00.000+0000")
        poll_noop = jira_sync.poll_project(project_id)
        assert poll_noop["ok"] is True
        assert poll_noop["pulled"] == 0

        # 8. Move DEMO-1 to Done on Jira -> inbound poll updates Lens ticket + emits board.changed + zero echo loop!
        staged_events.clear()
        state.set_issue_status("DEMO-1", "Done", "done", updated="2026-12-17T12:15:00.000+0000")
        poll_res = jira_sync.poll_project(project_id)
        assert poll_res["ok"] is True
        assert poll_res["pulled"] == 1
        assert any(k == "item" and rid == "item-jira-demo-1" for k, rid, _ in staged_events)

        reloaded = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-jira-demo-1"), None))
        assert reloaded["status"] == "done"
        assert reloaded["metadata"]["jira"]["syncState"] == "synced"

        # Running scheduler immediately after inbound poll must NOT echo any PUT/POST back to Jira!
        reqs_after_poll = len(state.requests)
        tick_after = sched.run_once(now_ms=int(time.time() * 1000))
        assert tick_after["jiraSync"]["pushed"] == 0
        mutating_echoes = [
            (m, p) for m, p, _ in state.requests[reqs_after_poll:] if m in ("PUT", "POST") and "/search/" not in p
        ]
        assert mutating_echoes == []

        # 9. Error handling: Jira 500 sets syncState='error', strips any echoed secret, and recovers on sync_now.
        state.fail_next_status = 500
        state.fail_body_echo_secret = f"leaked {secret_token} end"
        asyncio.run(
            svc.item_update(
                _AnyArgs(
                    projection="lens",
                    id="item-jira-demo-1",
                    patch={"title": "Trigger temporary Jira 500"},
                ),
                None,
            )
        )
        push_err = jira_sync.push_item("item-jira-demo-1")
        assert push_err["ok"] is False
        assert secret_token not in push_err["error"]
        assert "[redacted]" in push_err["error"]

        err_item = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-jira-demo-1"), None))
        assert err_item["metadata"]["jira"]["syncState"] == "error"
        assert secret_token not in err_item["metadata"]["jira"]["error"]

        # Retry recovers cleanly!
        retry_res = asyncio.run(svc.jira_sync_now(_AnyArgs(projectId=project_id), None))
        assert retry_res["ok"] is True
        assert retry_res["pushed"] == 1
        recovered = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-jira-demo-1"), None))
        assert recovered["metadata"]["jira"]["syncState"] == "synced"
        assert "error" not in recovered["metadata"]["jira"]

        # Final SQLite byte check: secret token NEVER landed in SQLite at any point.
        assert secret_token.encode("utf-8") not in isolated_board_env.read_bytes()

        # 9b. Cross-project itemId passed to sync_now is refused cleanly without pushing.
        other_item = asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-other-project-1",
                        "title": "Other project ticket",
                        "description": "Should not sync under proj-demo-1",
                        "status": "todo",
                        "priority": "medium",
                        "egregoreProjectId": "proj-other-2",
                        "createdAt": 1_760_000_000_000,
                        "updatedAt": 1_760_000_000_000,
                    },
                ),
                None,
            )
        )
        cross_res = asyncio.run(
            svc.jira_sync_now(_AnyArgs(projectId=project_id, itemId=other_item["id"]), None)
        )
        assert cross_res["ok"] is False
        assert "does not belong" in cross_res["error"].lower()
        assert cross_res["pushed"] == 0
        assert len(state.issues) == 1  # still only DEMO-1

        # 10. Disconnect removes token & stops polling.
        disc = asyncio.run(svc.jira_disconnect(_AnyArgs(projectId=project_id), None))
        assert disc == {"ok": True}
        assert not jira_sync.has_jira_token(project_id)
        st_end = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st_end == {"ok": True, "connected": False, "tokenSet": False, "polling": False}

        # 11. connect_jira rolls back the saved token if the DB commit fails.
        def _boom_schema(_conn: Any) -> None:
            raise sqlite3.OperationalError("simulated db failure")

        monkeypatch.setattr(board_store, "ensure_board_schema", _boom_schema)
        db_fail = jira_sync.connect_jira(
            project_id,
            site_url=base_url,
            email="operator@example.com",
            token=secret_token,
        )
        assert db_fail["ok"] is False
        assert secret_token not in db_fail["error"]
        assert not jira_sync.has_jira_token(project_id)
    finally:
        server.shutdown()


def test_cli_allowlist_and_jira_subcommands(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from lens import cli

    for method in (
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
    ):
        assert method in reply_ingress._CLI_INVOKE_ALLOWED_METHODS
        assert method in cli.UnixSocketBoardClient._CLI_INVOKE_METHODS
    assert cli.UnixSocketBoardClient._CLI_INVOKE_METHODS == reply_ingress._CLI_INVOKE_ALLOWED_METHODS

    calls: list[tuple[str, dict[str, Any]]] = []

    class FakeClient:
        async def invoke(self, method: str, args: dict[str, Any]) -> dict[str, Any]:
            calls.append((method, dict(args)))
            if method == "projects.list_projects":
                return {"projects": [{"id": "proj-1", "name": "Demo", "status": "active"}]}
            if method == "board.jira_connect":
                return {"ok": True, "accountName": "Operator", "siteUrl": args["siteUrl"]}
            if method == "board.jira_status":
                return {"ok": True, "connected": True, "tokenSet": True, "polling": True}
            if method == "board.jira_set_project":
                return {"ok": True, "projectKey": args["projectKey"], "projectName": "Action Board Demo"}
            return {"ok": True, "pushed": 1, "pulled": 0, "errors": []}

    tok_file = tmp_path / "jira.tok"
    tok_file.write_text("CLI_SECRET_TOKEN_XYZ\n", encoding="utf-8")
    from lens.tests.test_lens_cli import connected_args

    args = connected_args([
        "projects", "jira", "connect",
        "--project", "Demo",
        "--site-url", "https://operatorworkspace-44931117.atlassian.net",
        "--email", "operator@example.com",
        "--token-file", str(tok_file),
    ])
    asyncio.run(cli.execute(args, FakeClient(), io.StringIO("")))
    out = capsys.readouterr().out
    assert "CLI_SECRET_TOKEN_XYZ" not in out
    connect_call = next(c for c in calls if c[0] == "board.jira_connect")
    assert connect_call[1]["projectId"] == "proj-1"
    assert connect_call[1]["token"] == "CLI_SECRET_TOKEN_XYZ"

    args_sp = connected_args(["projects", "jira", "set-project", "DEMO", "--project", "Demo"])
    asyncio.run(cli.execute(args_sp, FakeClient(), io.StringIO("")))
    sp_call = next(c for c in calls if c[0] == "board.jira_set_project")
    assert sp_call[1]["projectId"] == "proj-1"
    assert sp_call[1]["projectKey"] == "DEMO"


@pytest.mark.loopback
def test_jira_status_mapping_counts_and_stale_ids(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_token = "ATATT3x_MAP_TOKEN_999"
    state = MockJiraState(valid_email="operator@example.com", valid_token=secret_token)
    state.workflow_statuses = [
        ("11", "Intake Queue", "new"),
        ("21", "Active Dev", "indeterminate"),
        ("31", "QA Gate", "indeterminate"),
        ("41", "Waiting External", "indeterminate"),
        ("51", "Shipped", "done"),
    ]
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    project_id = "proj-jira-map"
    _seed_test_projects(project_id)

    staged_events: list[tuple[str, str, dict[str, Any]]] = []
    orig_stage = board_lane.stage

    def _spy_stage(conn: Any, kind: str, record_id: str, payload: dict[str, Any]) -> None:
        staged_events.append((kind, record_id, dict(payload)))
        orig_stage(conn, kind, record_id, payload)

    monkeypatch.setattr(board_lane, "stage", _spy_stage)

    try:
        assert asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token=secret_token),
                None,
            )
        )["ok"] is True
        assert asyncio.run(svc.jira_set_project(_AnyArgs(projectId=project_id, projectKey="DEMO"), None))["ok"] is True

        # 1. list_statuses returns deduplicated statuses ordered new -> indeterminate -> done.
        st_list = asyncio.run(svc.jira_list_statuses(_AnyArgs(projectId=project_id), None))
        assert st_list["ok"] is True
        ids = [s["id"] for s in st_list["statuses"]]
        assert ids == ["10011", "10021", "10031", "10041", "10051"]
        assert [s["category"] for s in st_list["statuses"]] == [
            "new", "indeterminate", "indeterminate", "indeterminate", "done",
        ]

        # 2. set_status_mapping validates against live Jira status IDs.
        bad_map = asyncio.run(
            svc.jira_set_status_mapping(
                _AnyArgs(projectId=project_id, statusMapping={"in_review": "999999"}),
                None,
            )
        )
        assert bad_map["ok"] is False
        assert "999999" in bad_map["error"]

        staged_events.clear()
        saved = asyncio.run(
            svc.jira_set_status_mapping(
                _AnyArgs(
                    projectId=project_id,
                    statusMapping={
                        "todo": "10011",
                        "in_progress": "10021",
                        "in_review": "10031",
                        "blocked": "10041",
                        "done": "10051",
                        "cancelled": "",  # empty clears to auto
                    },
                ),
                None,
            )
        )
        assert saved == {
            "ok": True,
            "statusMapping": {
                "todo": "10011",
                "in_progress": "10021",
                "in_review": "10031",
                "blocked": "10041",
                "done": "10051",
            },
            "statusMappingErrors": [],
        }
        assert any(k == "jira" and rid == project_id for k, rid, _ in staged_events)

        # 3. Rename QA Gate -> "Peer Signoff" in Jira; ID 10031 still drives outbound push cleanly.
        state.workflow_statuses = [
            ("11", "Intake Queue", "new"),
            ("21", "Active Dev", "indeterminate"),
            ("31", "Peer Signoff", "indeterminate"),
            ("41", "Waiting External", "indeterminate"),
            ("51", "Shipped", "done"),
        ]
        asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-map-1",
                        "title": "Mapped workflow ticket",
                        "description": "Tests ID-keyed status mapping",
                        "status": "in_review",
                        "priority": "high",
                        "egregoreProjectId": project_id,
                        "createdAt": 1_760_000_000_000,
                        "updatedAt": 1_760_000_000_000,
                    },
                ),
                None,
            )
        )
        push_res = jira_sync.push_item("item-map-1")
        assert push_res["ok"] is True
        assert state.issues["DEMO-1"]["fields"]["status"]["id"] == "10031"
        assert state.issues["DEMO-1"]["fields"]["status"]["name"] == "Peer Signoff"

        # 4. Inbound poll maps custom status ID 10041 ("Waiting External") -> blocked & updates counts.
        state.set_issue_status(
            "DEMO-1",
            "Waiting External",
            "indeterminate",
            status_id="10041",
            updated="2026-12-17T12:20:00.000+0000",
        )
        poll_res = jira_sync.poll_project(project_id)
        assert poll_res["ok"] is True
        assert poll_res["pulled"] == 1
        item_after = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-map-1"), None))
        assert item_after["status"] == "blocked"

        st = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st["authState"] == "ok"
        assert st["tokenRejected"] is False
        assert st["pushedCount"] == 1
        assert st["pulledCount"] == 1
        assert st["linkedCount"] == 1
        assert st["statusMapping"]["blocked"] == "10041"
        assert st["statusMappingErrors"] == []

        # 5. If Jira removes status ID 10041, list_statuses refreshes cache and jira_status reports statusMappingErrors.
        state.workflow_statuses = [
            ("11", "Intake Queue", "new"),
            ("21", "Active Dev", "indeterminate"),
            ("31", "Peer Signoff", "indeterminate"),
            ("51", "Shipped", "done"),
        ]
        assert asyncio.run(svc.jira_list_statuses(_AnyArgs(projectId=project_id), None))["ok"] is True
        st_stale = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st_stale["statusMappingErrors"] == [
            {"lensStatus": "blocked", "jiraStatusId": "10041"}
        ]

        # 6. Switching Jira project resets statusMapping, cached statuses, and counts cleanly.
        assert asyncio.run(svc.jira_set_project(_AnyArgs(projectId=project_id, projectKey="ENG"), None))["ok"] is True
        st_eng = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st_eng["projectKey"] == "ENG"
        assert st_eng["statusMapping"] == {}
        assert st_eng["statusMappingErrors"] == []
        assert st_eng["pushedCount"] == 0
        assert st_eng["pulledCount"] == 0
        assert st_eng["linkedCount"] == 0
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_token_rejected_state_and_pause_switch(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    initial_token = "ATATT3x_INITIAL_111"
    rotated_token = "ATATT3x_ROTATED_222"
    state = MockJiraState(valid_email="operator@example.com", valid_token=initial_token)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    project_id = "proj-jira-auth"
    _seed_test_projects(project_id)

    try:
        assert asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token=initial_token),
                None,
            )
        )["ok"] is True
        assert asyncio.run(svc.jira_set_project(_AnyArgs(projectId=project_id, projectKey="DEMO"), None))["ok"] is True
        assert asyncio.run(
            svc.jira_set_status_mapping(_AnyArgs(projectId=project_id, statusMapping={"done": "10041"}), None)
        )["ok"] is True

        # Create + push one ticket so poll makes a real Jira request.
        asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-auth-1",
                        "title": "Auth test ticket",
                        "description": "Verify 401 token_rejected state",
                        "status": "todo",
                        "priority": "medium",
                        "egregoreProjectId": project_id,
                        "createdAt": 1_760_000_000_000,
                        "updatedAt": 1_760_000_000_000,
                    },
                ),
                None,
            )
        )
        assert jira_sync.push_item("item-auth-1")["ok"] is True

        # Revoke token on Jira -> poll hits 401 -> separate token_rejected state recorded.
        state.valid_token = rotated_token
        poll_401 = jira_sync.poll_project(project_id)
        assert poll_401["ok"] is False

        # Default switch PAUSE_SYNC_ON_TOKEN_REJECTED=True: polling stops & scheduler skips rejected project.
        assert jira_sync.PAUSE_SYNC_ON_TOKEN_REJECTED is True
        st_paused = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st_paused["authState"] == "token_rejected"
        assert st_paused["tokenRejected"] is True
        assert st_paused.get("authError")
        assert st_paused["polling"] is False

        reqs_before_pause = len(state.requests)
        tick_paused = jira_sync.scheduler_tick(now_ms=int(time.time() * 1000) + 120_000)
        assert len(state.requests) == reqs_before_pause
        assert tick_paused["errors"] == []

        # Flip single switch PAUSE_SYNC_ON_TOKEN_REJECTED=False: scheduler retries rejected project.
        monkeypatch.setattr(jira_sync, "PAUSE_SYNC_ON_TOKEN_REJECTED", False)
        st_rej = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st_rej["authState"] == "token_rejected"
        assert st_rej["tokenRejected"] is True
        assert st_rej["polling"] is True

        reqs_before_retry = len(state.requests)
        tick_keep = jira_sync.scheduler_tick(now_ms=int(time.time() * 1000) + 240_000)
        assert len(state.requests) > reqs_before_retry
        assert tick_keep["errors"]

        monkeypatch.setattr(jira_sync, "PAUSE_SYNC_ON_TOKEN_REJECTED", True)

        # Reconnect on same site with rotated token heals authState while keeping project & statusMapping.
        reconn = asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token=rotated_token),
                None,
            )
        )
        assert reconn["ok"] is True
        st_healed = asyncio.run(svc.jira_status(_AnyArgs(projectId=project_id), None))
        assert st_healed["authState"] == "ok"
        assert st_healed["tokenRejected"] is False
        assert "authError" not in st_healed
        assert st_healed["projectKey"] == "DEMO"
        assert st_healed["statusMapping"] == {"done": "10041"}
        assert st_healed["polling"] is True
        assert initial_token.encode("utf-8") not in isolated_board_env.read_bytes()
        assert rotated_token.encode("utf-8") not in isolated_board_env.read_bytes()
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_polish_retry_null_key_error_count_and_events(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_token = "ATATT3x_POLISH_777"
    state = MockJiraState(valid_email="operator@example.com", valid_token=secret_token)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    project_id = "proj-jira-polish"
    _seed_test_projects(project_id)

    staged_events: list[tuple[str, str, dict[str, Any]]] = []
    orig_stage = board_lane.stage

    def _spy_stage(conn: Any, kind: str, record_id: str, payload: dict[str, Any]) -> None:
        staged_events.append((kind, record_id, dict(payload)))
        orig_stage(conn, kind, record_id, payload)

    monkeypatch.setattr(board_lane, "stage", _spy_stage)

    try:
        # Polish #1: errorCount on early sync_now errors too.
        unconn_sync = asyncio.run(svc.jira_sync_now(_AnyArgs(projectId=project_id), None))
        assert unconn_sync["ok"] is False
        assert unconn_sync["errorCount"] == 1
        assert len(unconn_sync["errors"]) == 1

        assert asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token=secret_token),
                None,
            )
        )["ok"] is True
        assert asyncio.run(svc.jira_set_project(_AnyArgs(projectId=project_id, projectKey="DEMO"), None))["ok"] is True

        # Polish #3: Failed first create stores issueKey=None, url=None, syncState='error' (not empty string).
        state.fail_next_status = 500
        asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-first-create-fail",
                        "title": "Fails first create then auto-retries",
                        "description": "Verifies background retry + null issueKey",
                        "status": "todo",
                        "priority": "medium",
                        "egregoreProjectId": project_id,
                        "createdAt": 1_760_000_000_000,
                        "updatedAt": 1_760_000_000_000,
                    },
                ),
                None,
            )
        )
        t0 = int(time.time() * 1000)
        tick_fail = jira_sync.scheduler_tick(now_ms=t0)
        assert tick_fail["pushed"] == 0
        assert len(tick_fail["errors"]) == 1

        failed_item = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-first-create-fail"), None))
        jmeta = failed_item["metadata"]["jira"]
        assert jmeta["issueKey"] is None
        assert jmeta["url"] is None
        assert jmeta["syncState"] == "error"
        assert jmeta["error"]

        # Polish #2: Background retry respects backoff first, then succeeds automatically without manual Sync now.
        tick_early = jira_sync.scheduler_tick(now_ms=t0 + 1_000)
        assert tick_early["pushed"] == 0

        tick_retry = jira_sync.scheduler_tick(now_ms=t0 + jira_sync.RETRY_BACKOFF_BASE_MS + 5_000)
        assert tick_retry["pushed"] == 1
        assert tick_retry["errors"] == []

        retried_item = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-first-create-fail"), None))
        assert retried_item["metadata"]["jira"]["issueKey"] == "DEMO-1"
        assert retried_item["metadata"]["jira"]["syncState"] == "synced"

        # Polish #4 (no-churn): Background poll emits ZERO board.changed events when pulled == 0
        # and connection health did not change (lastSyncAt must not ride on board.changed).
        staged_events.clear()
        poll_noop = jira_sync.poll_project(project_id)
        assert poll_noop["ok"] is True
        assert poll_noop["pulled"] == 0
        assert staged_events == []

        # Polish #1: sync_now returns errorCount == 0 on clean sync and emits nothing on no-op.
        staged_events.clear()
        sync_ok = asyncio.run(svc.jira_sync_now(_AnyArgs(projectId=project_id), None))
        assert sync_ok["ok"] is True
        assert sync_ok["errorCount"] == 0
        assert sync_ok["errors"] == []
        assert staged_events == []
    finally:
        server.shutdown()


@pytest.mark.loopback
@pytest.mark.asyncio
async def test_cli_jira_live_unix_socket_bridge(
    nexus_cli_identity,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Real `lens-cmd projects jira ...` CLI subprocess -> 0600 reply.sock -> ReplyIngress -> BoardService."""
    import sys

    import lens.appspace as appspace
    from lens import cli
    from lens.domains.projects.service import ProjectsService

    home = tmp_path / "lens-home"
    home.mkdir(mode=0o700)
    db_path = home / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("LENS_DATA_HOME", str(home))
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", home)
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    jira_sync._LAST_POLL_BY_PROJECT.clear()
    jira_sync._RETRY_BACKOFF_BY_ITEM.clear()

    conn = sc._connect_ui_cache_db()
    try:
        board_store.ensure_board_schema(conn)
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?)",
            ("proj-cli-live", "Demo", 1_760_000_000_000, 1_760_000_000_000, "active"),
        )
        conn.commit()
    finally:
        conn.close()

    # Register real command services so ReplyIngress._admit_cli_invoke dispatches live.
    ProjectsService()
    board_svc = BoardService()

    secret_token = "ATATT3x_LIVE_SOCKET_BRIDGE_SECRET_9001"
    state = MockJiraState(valid_email="operator@example.com", valid_token=secret_token)
    server, base_url = _start_mock_jira(state)

    ingress = reply_ingress.ReplyIngress(app_handle=None)
    status = await ingress.start()
    assert status.state == "listening", status.reason

    cli_py = Path(cli.__file__).resolve()
    env = {
        **os.environ,
        "LENS_DATA_HOME": str(home),
    }
    env.pop("LENS_CDP_URL", None)
    env.pop("LENS_JIRA_TOKEN", None)

    async def run_cli(*argv: str) -> dict[str, Any]:
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            str(cli_py),
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        out_b, err_b = await proc.communicate()
        out = out_b.decode("utf-8")
        err = err_b.decode("utf-8")
        assert secret_token not in out
        assert secret_token not in err
        assert proc.returncode == 0, f"argv={argv} rc={proc.returncode} err={err!r} out={out!r}"
        return json.loads(out)

    try:
        # 1. `projects jira status` (disconnected) over live reply.sock
        st0 = await run_cli("projects", "jira", "status", "--project", "Demo")
        assert st0["ok"] is True
        assert st0["connected"] is False
        assert st0["tokenSet"] is False

        # 2. `projects jira connect` via --token-file over live reply.sock
        tok_file = tmp_path / "jira.tok"
        tok_file.write_text(secret_token + "\n", encoding="utf-8")
        conn_res = await run_cli(
            "projects",
            "jira",
            "connect",
            "--project",
            "Demo",
            "--site-url",
            base_url,
            "--email",
            "operator@example.com",
            "--token-file",
            str(tok_file),
        )
        assert conn_res["ok"] is True
        assert conn_res["accountName"] == "Operator Demo"
        assert jira_sync.has_jira_token("proj-cli-live")

        # 3. `projects jira projects` over live reply.sock
        projs = await run_cli("projects", "jira", "projects", "--project", "Demo")
        assert projs["ok"] is True
        assert [p["key"] for p in projs["projects"]] == ["DEMO", "ENG"]

        # 4. `projects jira set-project DEMO` over live reply.sock
        sp = await run_cli(
            "projects",
            "jira",
            "set-project",
            "DEMO",
            "--project",
            "Demo",
            "--name",
            "Action Board Demo",
        )
        assert sp["ok"] is True
        assert sp["projectKey"] == "DEMO"

        # 5. `board.jira_list_statuses` and `board.jira_set_status_mapping` over UnixSocketBoardClient
        sock_client = cli.UnixSocketBoardClient(home)
        statuses = await asyncio.to_thread(
            sock_client._call, "board.jira_list_statuses", {"projectId": "proj-cli-live"}
        )
        assert statuses["ok"] is True
        assert any(s["id"] == "10041" for s in statuses["statuses"])
        mapped = await asyncio.to_thread(
            sock_client._call,
            "board.jira_set_status_mapping",
            {"projectId": "proj-cli-live", "statusMapping": {"done": "10041"}},
        )
        assert mapped["ok"] is True
        assert mapped["statusMapping"] == {"done": "10041"}

        # 6. Create a ticket and run `projects jira sync` over live reply.sock
        await board_svc.item_create(
            _AnyArgs(
                projection="lens",
                item={
                    "metadata": {"ticketType": "issue"},
                    "id": "item-cli-socket-sync",
                    "title": "CLI live socket sync test",
                    "description": "Created to test projects jira sync over reply.sock",
                    "status": "todo",
                    "priority": "high",
                    "egregoreProjectId": "proj-cli-live",
                    "createdAt": 1_760_000_000_000,
                    "updatedAt": 1_760_000_000_000,
                },
            ),
            None,
        )
        synced = await run_cli("projects", "jira", "sync", "--project", "Demo")
        assert synced["ok"] is True
        assert synced["pushed"] == 1
        assert synced["errorCount"] == 0
        assert "DEMO-1" in state.issues

        # 7. `projects jira status` confirms connected + counts + mapping
        st1 = await run_cli("projects", "jira", "status", "--project", "Demo")
        assert st1["ok"] is True
        assert st1["connected"] is True
        assert st1["tokenSet"] is True
        assert st1["projectKey"] == "DEMO"
        assert st1["statusMapping"] == {"done": "10041"}
        assert st1["pushedCount"] >= 1
        assert st1["linkedCount"] == 1

        # 8. `projects jira disconnect` removes token cleanly over live reply.sock
        disc = await run_cli("projects", "jira", "disconnect", "--project", "Demo")
        assert disc["ok"] is True
        assert not jira_sync.has_jira_token("proj-cli-live")
        assert secret_token.encode("utf-8") not in db_path.read_bytes()

        # 9. Board-level multi-connection CLI verbs over live reply.sock:
        #    connect (no --project) -> connections -> link-project -> project-links -> disconnect-impact -> sync --connection -> disconnect --connection
        bc = await run_cli(
            "projects",
            "jira",
            "connect",
            "--label",
            "Work Jira",
            "--site-url",
            base_url,
            "--email",
            "operator@example.com",
            "--token-file",
            str(tok_file),
        )
        assert bc["ok"] is True
        cid = bc["connectionId"]
        assert bc["label"] == "Work Jira"

        conns = await run_cli("projects", "jira", "connections")
        assert conns["ok"] is True
        assert [c["connectionId"] for c in conns["connections"]] == [cid]

        linked = await run_cli(
            "projects",
            "jira",
            "link-project",
            "DEMO",
            "--project",
            "Demo",
            "--connection",
            cid,
        )
        assert linked["ok"] is True
        assert linked["linked"] is True
        assert linked["connectionId"] == cid

        plinks = await run_cli("projects", "jira", "project-links")
        assert plinks["ok"] is True
        demo_row = next(r for r in plinks["links"] if r["projectId"] == "proj-cli-live")
        assert demo_row["connectionId"] == cid
        assert demo_row["jiraProjectKey"] == "DEMO"

        csync = await run_cli("projects", "jira", "sync", "--connection", cid)
        assert csync["ok"] is True
        assert csync["errorCount"] == 0

        impact = await run_cli("projects", "jira", "disconnect-impact", "--connection", cid)
        assert impact["ok"] is True
        assert impact["projectIds"] == ["proj-cli-live"]
        assert impact["linkedTicketCount"] >= 1

        cdisc = await run_cli("projects", "jira", "disconnect", "--connection", cid)
        assert cdisc["ok"] is True
        assert cdisc["connectionId"] == cid
        assert not jira_sync.has_connection_token(cid)
        assert secret_token.encode("utf-8") not in db_path.read_bytes()
    finally:
        await ingress.stop()
        server.shutdown()
        jira_sync._LAST_POLL_BY_PROJECT.clear()
        jira_sync._RETRY_BACKOFF_BY_ITEM.clear()


@pytest.mark.loopback
def test_jira_multi_connection_routing_shared_project_and_disconnect_impact(
    isolated_board_env: Path,
) -> None:
    tok_a = "ATATT3x_MULTI_SITE_A_SECRET_111"
    tok_b = "ATATT3x_MULTI_SITE_B_SECRET_222"
    state_a = MockJiraState(valid_email="operator@work.example", valid_token=tok_a)
    state_a.account_name = "Operator Work"
    state_b = MockJiraState(valid_email="operator@client.example", valid_token=tok_b)
    state_b.account_name = "Operator Client"
    state_b.projects = [{"key": "ENG", "name": "Client Engineering"}]
    srv_a, url_a = _start_mock_jira(state_a)
    srv_b, url_b = _start_mock_jira(state_b)
    svc = BoardService()

    conn_db = sc._connect_ui_cache_db()
    try:
        for pid, pname, pstatus in (
            ("proj-lens", "Lens", "active"),
            ("proj-nexus", "Nexus", "active"),
            ("proj-client", "Client", "active"),
            ("proj-arch", "Old Archived", "archived"),
        ):
            conn_db.execute(
                "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?)",
                (pid, pname, 1_760_000_000_000, 1_760_000_000_000, pstatus),
            )
        conn_db.commit()
    finally:
        conn_db.close()

    try:
        # 1. Create two distinct board-level Jira connections.
        ca = asyncio.run(
            svc.jira_connect(
                _AnyArgs(label="Work Jira", siteUrl=url_a, email="operator@work.example", token=tok_a),
                None,
            )
        )
        assert ca["ok"] is True
        cid_a = ca["connectionId"]
        assert ca["label"] == "Work Jira"

        # Duplicate (siteUrl, email) rejected on create without connectionId.
        dup = asyncio.run(
            svc.jira_connect(
                _AnyArgs(label="Dup Work", siteUrl=url_a, email="OPERATOR@WORK.EXAMPLE", token=tok_a),
                None,
            )
        )
        assert dup["ok"] is False
        assert "already connected" in dup["error"].lower()

        cb = asyncio.run(
            svc.jira_connect(
                _AnyArgs(label="Client Jira", siteUrl=url_b, email="operator@client.example", token=tok_b),
                None,
            )
        )
        assert cb["ok"] is True
        cid_b = cb["connectionId"]
        assert cid_b != cid_a

        # 2. Label-only edit does NOT require re-entering token and makes zero Jira HTTP calls.
        req_count_before = len(state_a.requests)
        renamed = asyncio.run(
            svc.jira_connect(_AnyArgs(connectionId=cid_a, label="Work Cloud"), None)
        )
        assert renamed["ok"] is True
        assert renamed["label"] == "Work Cloud"
        assert len(state_a.requests) == req_count_before

        # 3. Default "" board omitted from project_links when unlinked, included when includeDefault=True.
        pl0 = asyncio.run(svc.jira_project_links(_AnyArgs(), None))
        assert pl0["ok"] is True
        pids0 = [r["projectId"] for r in pl0["links"]]
        assert set(pids0) == {"proj-lens", "proj-nexus", "proj-client"}
        assert "" not in pids0
        assert "proj-arch" not in pids0
        pl_def = asyncio.run(svc.jira_project_links(_AnyArgs(includeDefault=True), None))
        assert "" in [r["projectId"] for r in pl_def["links"]]

        # 4. Wire two Lens projects to the SAME Jira project (conn_a / DEMO) and one to conn_b / ENG.
        l1 = asyncio.run(
            svc.jira_link_project(_AnyArgs(projectId="proj-lens", connectionId=cid_a, jiraProjectKey="DEMO"), None)
        )
        assert l1["ok"] is True
        assert l1["sharedJiraProjectWarning"] is False
        assert l1["sharedWithProjectIds"] == []

        l2 = asyncio.run(
            svc.jira_link_project(_AnyArgs(projectId="proj-nexus", connectionId=cid_a, jiraProjectKey="DEMO"), None)
        )
        assert l2["ok"] is True
        assert l2["sharedJiraProjectWarning"] is True
        assert l2["sharedWithProjectIds"] == ["proj-lens"]

        l3 = asyncio.run(
            svc.jira_link_project(_AnyArgs(projectId="proj-client", connectionId=cid_b, jiraProjectKey="ENG"), None)
        )
        assert l3["ok"] is True
        assert l3["sharedJiraProjectWarning"] is False

        # 5. Create tickets in all three projects and sync connection A only -> site B untouched.
        for iid, pid, title in (
            ("item-lens-1", "proj-lens", "Lens ticket"),
            ("item-nexus-1", "proj-nexus", "Nexus ticket"),
            ("item-client-1", "proj-client", "Client ticket"),
        ):
            asyncio.run(
                svc.item_create(
                    _AnyArgs(
                        projection="lens",
                        item={
                            "metadata": {"ticketType": "issue"},
                            "id": iid,
                            "title": title,
                            "description": "Multi-conn test",
                            "status": "todo",
                            "priority": "medium",
                            "egregoreProjectId": pid,
                            "createdAt": 1_760_000_000_000,
                            "updatedAt": 1_760_000_000_000,
                        },
                    ),
                    None,
                )
            )
        sync_a = asyncio.run(svc.jira_sync_now(_AnyArgs(connectionId=cid_a), None))
        assert sync_a["ok"] is True
        assert sync_a["pushed"] == 2
        assert len(state_a.issues) == 2
        assert len(state_b.issues) == 0

        # Inbound status move on Lens's Jira issue updates ONLY proj-lens, never proj-nexus!
        lens_item = asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-lens-1"), None))
        lens_key = lens_item["metadata"]["jira"]["issueKey"]
        state_a.set_issue_status(lens_key, "Done", "done")
        sync_a2 = asyncio.run(svc.jira_sync_now(_AnyArgs(connectionId=cid_a), None))
        assert sync_a2["ok"] is True
        assert sync_a2["pulled"] == 1
        assert asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-lens-1"), None))["status"] == "done"
        assert asyncio.run(svc.item_get(_AnyArgs(projection="lens", id="item-nexus-1"), None))["status"] == "todo"

        # Sync connection B pushes client ticket to site B.
        sync_b = asyncio.run(svc.jira_sync_now(_AnyArgs(connectionId=cid_b), None))
        assert sync_b["ok"] is True
        assert sync_b["pushed"] == 1
        assert "ENG-1" in state_b.issues

        # 6. Connections summary reports aggregate linkedProjectsCount, pushedCount, pulledCount, linkedCount.
        conns = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        assert conns["ok"] is True
        by_cid = {c["connectionId"]: c for c in conns["connections"]}
        assert by_cid[cid_a]["label"] == "Work Cloud"
        assert by_cid[cid_a]["linkedProjectsCount"] == 2
        assert by_cid[cid_a]["linkedCount"] == 2
        assert by_cid[cid_a]["pushedCount"] == 2
        assert by_cid[cid_a]["pulledCount"] == 1
        assert by_cid[cid_b]["linkedProjectsCount"] == 1
        assert by_cid[cid_b]["linkedCount"] == 1

        # 7. Unlinking proj-nexus leaves conn_a & proj-lens intact and clears shared warning.
        unlinked = asyncio.run(
            svc.jira_link_project(_AnyArgs(projectId="proj-nexus", connectionId=None, jiraProjectKey=None), None)
        )
        assert unlinked["ok"] is True
        assert unlinked["linked"] is False
        pl_after = asyncio.run(svc.jira_project_links(_AnyArgs(), None))
        lens_row = next(r for r in pl_after["links"] if r["projectId"] == "proj-lens")
        nexus_row = next(r for r in pl_after["links"] if r["projectId"] == "proj-nexus")
        assert lens_row["sharedJiraProjectWarning"] is False
        assert lens_row["sharedWithProjectIds"] == []
        assert nexus_row["connectionId"] is None
        assert nexus_row["jiraProjectKey"] is None

        # 8. Disconnect impact preview & disconnect conn_a leaves conn_b untouched.
        impact = asyncio.run(svc.jira_disconnect_impact(_AnyArgs(connectionId=cid_a), None))
        assert impact == {
            "ok": True,
            "connectionId": cid_a,
            "projectIds": ["proj-lens"],
            "linkedTicketCount": 1,
        }
        disc_a = asyncio.run(svc.jira_disconnect(_AnyArgs(connectionId=cid_a), None))
        assert disc_a["ok"] is True
        assert disc_a["unlinkedProjectIds"] == ["proj-lens"]
        assert not jira_sync.has_connection_token(cid_a)
        assert jira_sync.has_connection_token(cid_b)

        conns_end = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        assert [c["connectionId"] for c in conns_end["connections"]] == [cid_b]
        assert tok_a.encode("utf-8") not in isolated_board_env.read_bytes()
        assert tok_b.encode("utf-8") not in isolated_board_env.read_bytes()
    finally:
        srv_a.shutdown()
        srv_b.shutdown()


@pytest.mark.loopback
def test_jira_lossless_legacy_migration_from_jira_connections(
    isolated_board_env: Path,
) -> None:
    """Existing per-project jira_connections + legacy <project_id> tokens + DEMO-1 links
    migrate losslessly into jira_configs + jira_project_links with zero duplicate issues."""
    tok_a = "ATATT3x_LEGACY_MIGRATE_A_777"
    tok_b = "ATATT3x_LEGACY_MIGRATE_B_888"
    state_a = MockJiraState(valid_email="operator@demo.example", valid_token=tok_a)
    state_b = MockJiraState(valid_email="other@siteb.example", valid_token=tok_b)
    state_b.projects = [{"key": "OPS", "name": "Ops"}]
    srv_a, url_a = _start_mock_jira(state_a)
    srv_b, url_b = _start_mock_jira(state_b)
    svc = BoardService()

    # Pre-seed an existing Jira issue DEMO-1 on site A so update sync proves zero duplicate creation.
    state_a.issues["DEMO-1"] = {
        "id": "9001",
        "key": "DEMO-1",
        "fields": {
            "summary": "Legacy ticket",
            "status": {"id": "10011", "name": "To Do", "statusCategory": {"key": "new"}},
            "updated": "2026-12-17T10:00:00.000+0000",
        },
    }
    state_a.next_issue_num = 2

    # Write legacy per-project secrets file (<project_id> keys, pre-multi-connection format).
    jira_sync._write_secrets_map({"proj-1": tok_a, "proj-2": tok_a, "proj-3": tok_b})

    conn = sc._connect_ui_cache_db()
    try:
        # Ensure jira_v3_legacy_migrated is absent and populate legacy jira_connections + jira_issue_links.
        conn.execute("DELETE FROM board_meta WHERE key = 'jira_v3_legacy_migrated'")
        for pid, pname in (("proj-1", "Lens"), ("proj-2", "Nexus"), ("proj-3", "Ops")):
            conn.execute(
                "INSERT INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, ?, ?, 'active')",
                (pid, pname, 1_760_000_000_000, 1_760_000_000_000),
            )
        conn.execute(
            """
            INSERT INTO jira_connections
            (project_id, site_url, email, account_name, project_key, project_name,
             polling, last_sync_at_ms, last_error, updated_at_ms,
             status_mapping_json, cached_statuses_json, auth_state, auth_error,
             last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count)
            VALUES
            ('proj-1', ?, 'operator@demo.example', 'Operator Demo', 'DEMO', 'Action Board Demo',
             1, 1760000100000, NULL, 1760000200000, '{"done":"10041"}', '[]', 'ok', NULL, 2, 1, 5, 3),
            ('proj-2', ?, 'operator@demo.example', 'Operator Demo', 'ENG', 'Engineering',
             1, 1760000050000, NULL, 1760000150000, '{}', '[]', 'ok', NULL, 0, 0, 1, 0),
            ('proj-3', ?, 'other@siteb.example', 'Other User', 'OPS', 'Ops',
             1, 1760000000000, NULL, 1760000100000, '{}', '[]', 'ok', NULL, 0, 0, 0, 0)
            """,
            (url_a, url_a, url_b),
        )
        conn.execute(
            """
            INSERT INTO jira_issue_links
            (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
             remote_status, remote_status_id, remote_updated, last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
            VALUES ('item-legacy-1', 'proj-1', '', 'DEMO-1', '9001', ?, 'synced', 0,
                    'To Do', '10011', '2026-12-17T10:00:00.000+0000', 1760000100000, 'oldhash', NULL, 1760000100000)
            """,
            (f"{url_a}/browse/DEMO-1",),
        )
        conn.commit()
    finally:
        conn.close()

    # Create the matching board_item for item-legacy-1 (with updated title to test seamless update push).
    asyncio.run(
        svc.item_create(
            _AnyArgs(
                projection="lens",
                item={
                    "metadata": {"ticketType": "issue"},
                    "id": "item-legacy-1",
                    "title": "Legacy ticket updated after migration",
                    "description": "Must update DEMO-1, never create DEMO-2",
                    "status": "done",
                    "priority": "high",
                    "egregoreProjectId": "proj-1",
                    "createdAt": 1_760_000_000_000,
                    "updatedAt": 1_760_000_300_000,
                },
            ),
            None,
        )
    )

    try:
        # 1. First read triggers lossless migration: 3 legacy rows -> 2 connections (site A deduped) + 3 links.
        conns = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        assert conns["ok"] is True
        assert len(conns["connections"]) == 2
        by_site = {c["siteUrl"]: c for c in conns["connections"]}
        cid_a = by_site[url_a]["connectionId"]
        cid_b = by_site[url_b]["connectionId"]
        assert by_site[url_a]["linkedProjectsCount"] == 2
        assert by_site[url_a]["pushedCount"] == 6  # 5 + 1
        assert by_site[url_a]["pulledCount"] == 3
        assert by_site[url_a]["linkedCount"] == 1
        assert by_site[url_a]["tokenSet"] is True
        assert by_site[url_b]["linkedProjectsCount"] == 1
        assert by_site[url_b]["tokenSet"] is True

        # Legacy per-project secret keys are cleaned up; connection:<cid> keys hold the tokens.
        smap = jira_sync._read_secrets_map()
        assert f"connection:{cid_a}" in smap
        assert f"connection:{cid_b}" in smap
        assert "proj-1" not in smap
        assert "proj-2" not in smap
        assert "proj-3" not in smap

        # Preserved status mapping & counts on proj-1.
        st1 = asyncio.run(svc.jira_status(_AnyArgs(projectId="proj-1"), None))
        assert st1["connected"] is True
        assert st1["connectionId"] == cid_a
        assert st1["projectKey"] == "DEMO"
        assert st1["statusMapping"] == {"done": "10041"}
        assert st1["pushedCount"] == 5
        assert st1["pulledCount"] == 3
        assert st1["linkedCount"] == 1

        # 2. Syncing proj-1 updates existing DEMO-1 in place (zero duplicate DEMO-2!) and transitions via preserved mapping.
        res_sync = asyncio.run(svc.jira_sync_now(_AnyArgs(projectId="proj-1"), None))
        assert res_sync["ok"] is True
        assert list(state_a.issues.keys()) == ["DEMO-1"]
        assert state_a.issues["DEMO-1"]["fields"]["summary"] == "Legacy ticket updated after migration"
        assert state_a.issues["DEMO-1"]["fields"]["status"]["id"] == "10041"

        # 3. Disconnecting both migrated connections does NOT re-import legacy jira_connections rows.
        assert asyncio.run(svc.jira_disconnect(_AnyArgs(connectionId=cid_a), None))["ok"] is True
        assert asyncio.run(svc.jira_disconnect(_AnyArgs(connectionId=cid_b), None))["ok"] is True
        conns_empty = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        assert conns_empty == {"ok": True, "connections": []}
    finally:
        srv_a.shutdown()
        srv_b.shutdown()


def test_jira_migrates_exact_legacy_schema_without_connection_id_column(
    isolated_board_env: Path,
) -> None:
    """Regression: opening an existing pre-board DB whose jira_issue_links lacks
    connection_id (and lacks jira_configs / jira_project_links) must migrate cleanly on open
    without throwing `no such column: connection_id`."""
    from lens.stores import scaffold_cache

    _ = isolated_board_env
    scaffold_cache._UI_CACHE_INITIALIZED.clear()

    # Bootstrap full DB first so all unrelated revision 2 tables exist, then downgrade Jira tables + meta
    # to the exact pre-(revision 2) production schema.
    conn = scaffold_cache._connect_ui_cache_db()
    try:
        conn.executescript(
            """
            DROP TABLE IF EXISTS jira_configs;
            DROP TABLE IF EXISTS jira_project_links;
            DROP TABLE IF EXISTS jira_issue_links;
            CREATE TABLE jira_issue_links (
                item_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL DEFAULT '',
                issue_key TEXT NOT NULL DEFAULT '',
                issue_id TEXT NOT NULL DEFAULT '',
                issue_url TEXT NOT NULL DEFAULT '',
                sync_state TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('synced', 'pending', 'error')),
                pending_push INTEGER NOT NULL DEFAULT 0 CHECK (pending_push IN (0, 1)),
                remote_status TEXT NOT NULL DEFAULT '',
                remote_updated TEXT NOT NULL DEFAULT '',
                last_synced_at_ms INTEGER,
                last_pushed_hash TEXT NOT NULL DEFAULT '',
                last_error TEXT,
                updated_at_ms INTEGER NOT NULL,
                remote_status_id TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX idx_jira_issue_links_project ON jira_issue_links (project_id, issue_key);
            CREATE INDEX idx_jira_issue_links_pending ON jira_issue_links (pending_push, updated_at_ms) WHERE pending_push = 1;
            DELETE FROM board_meta WHERE key = 'board_v2_jira_v3_multi';
            """
        )
        conn.execute(
            """
            INSERT INTO jira_issue_links (
                item_id, project_id, issue_key, issue_id, issue_url,
                sync_state, pending_push, remote_status, remote_updated,
                last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms, remote_status_id
            ) VALUES (
                'item-legacy-1', 'proj-1', 'DEMO-7', '10007', 'https://example.atlassian.net/browse/DEMO-7',
                'synced', 0, 'To Do', '2026-12-17T00:00:00Z',
                1700000000000, 'abc', NULL, 1700000000000, '10001'
            )
            """
        )
        conn.commit()
    finally:
        conn.close()

    # Clear in-process schema cache to simulate fresh Lens startup against existing DB.
    scaffold_cache._UI_CACHE_INITIALIZED.clear()

    migrated_conn = scaffold_cache._connect_ui_cache_db()
    try:
        tables = {
            row[0]
            for row in migrated_conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
        assert {"jira_configs", "jira_project_links", "jira_issue_links"}.issubset(tables)

        link_cols = {
            row[1]
            for row in migrated_conn.execute("PRAGMA table_info(jira_issue_links)").fetchall()
        }
        assert "connection_id" in link_cols

        indexes = {
            row[0]
            for row in migrated_conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jira_issue_links'"
            ).fetchall()
        }
        assert "idx_jira_issue_links_conn" in indexes

        multi_conn_meta = migrated_conn.execute(
            "SELECT value FROM board_meta WHERE key = 'board_v2_jira_v3_multi'"
        ).fetchone()
        assert multi_conn_meta is not None and str(multi_conn_meta[0]) == "1"

        # Existing legacy issue link row survived intact with default connection_id=''.
        preserved = migrated_conn.execute(
            "SELECT item_id, issue_key, connection_id FROM jira_issue_links WHERE item_id = 'item-legacy-1'"
        ).fetchone()
        assert preserved == ("item-legacy-1", "DEMO-7", "")
    finally:
        migrated_conn.close()

    # Verify BoardService Jira & ticket reads work cleanly on the migrated DB.
    svc = BoardService()
    conns_res = asyncio.run(svc.jira_connections(_AnyArgs(), None))
    assert conns_res == {"ok": True, "connections": []}
    links_res = asyncio.run(svc.jira_project_links(_AnyArgs(), None))
    assert links_res == {"ok": True, "links": []}


@pytest.mark.loopback
def test_jira_gaps_pre_save_statuses_port_label_and_check_timestamps(
    isolated_board_env: Path,
) -> None:
    """Covers live-run backend gaps:
    1. PAUSE_SYNC_ON_TOKEN_REJECTED defaults to True.
    2. jira_list_statuses supports {connectionId, jiraProjectKey} before any Lens project is linked.
    3. Per-connection lastCheckAt vs lastSuccessfulCheckAt: 401 updates lastCheckAt only, never lastSuccessfulCheckAt.
    4. Default connection label preserves non-default ports (e.g. 127.0.0.1:<port>) while omitting 443/80.
    """
    _ = isolated_board_env
    assert jira_sync.PAUSE_SYNC_ON_TOKEN_REJECTED is True
    assert jira_sync._default_label_for_site("https://operator.atlassian.net") == "operator.atlassian.net"
    assert jira_sync._default_label_for_site("https://operator.atlassian.net:443") == "operator.atlassian.net"
    assert jira_sync._default_label_for_site("http://127.0.0.1:18768") == "127.0.0.1:18768"
    assert jira_sync._default_label_for_site("http://[::1]:18768") == "[::1]:18768"

    tok1 = "ATATT3x_GAP_TOK_1"
    tok2 = "ATATT3x_GAP_TOK_2"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok1)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()

    try:
        # Connect at board level WITHOUT specifying a custom label -> label must keep host:port.
        conn_res = asyncio.run(
            svc.jira_connect(
                _AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok1),
                None,
            )
        )
        assert conn_res["ok"] is True
        cid = conn_res["connectionId"]
        expected_netloc = base_url.split("://", 1)[1]
        assert conn_res["label"] == expected_netloc

        conns_1 = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        assert conns_1["ok"] is True
        c1 = conns_1["connections"][0]
        assert c1["label"] == expected_netloc
        assert isinstance(c1.get("lastCheckAt"), int)
        assert isinstance(c1.get("lastSuccessfulCheckAt"), int)
        assert c1["lastCheckAt"] == c1["lastSuccessfulCheckAt"]
        first_ok_ts = c1["lastSuccessfulCheckAt"]

        # Pre-save status lookup works with {connectionId, jiraProjectKey} BEFORE linking any Lens project.
        time.sleep(0.01)
        st_pre = asyncio.run(
            svc.jira_list_statuses(_AnyArgs(connectionId=cid, jiraProjectKey="DEMO"), None)
        )
        assert st_pre["ok"] is True
        assert len(st_pre["statuses"]) >= 3

        conns_2 = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        c2 = conns_2["connections"][0]
        assert c2["lastSuccessfulCheckAt"] >= first_ok_ts
        second_ok_ts = c2["lastSuccessfulCheckAt"]

        # Revoke token -> pre-save status lookup hits 401 -> lastCheckAt advances, lastSuccessfulCheckAt stays frozen!
        state.valid_token = tok2
        time.sleep(0.01)
        st_401 = asyncio.run(
            svc.jira_list_statuses(_AnyArgs(connectionId=cid, jiraProjectKey="DEMO"), None)
        )
        assert st_401["ok"] is False

        conns_3 = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        c3 = conns_3["connections"][0]
        assert c3["authState"] == "token_rejected"
        assert c3["tokenRejected"] is True
        assert c3["polling"] is False
        assert c3["lastCheckAt"] > second_ok_ts
        assert c3["lastSuccessfulCheckAt"] == second_ok_ts
        assert "lastSyncAt" not in c3

        # Reconnect with rotated token heals authState and advances lastSuccessfulCheckAt.
        time.sleep(0.01)
        reconn = asyncio.run(
            svc.jira_connect(
                _AnyArgs(connectionId=cid, token=tok2),
                None,
            )
        )
        assert reconn["ok"] is True
        conns_4 = asyncio.run(svc.jira_connections(_AnyArgs(), None))
        c4 = conns_4["connections"][0]
        assert c4["authState"] == "ok"
        assert c4["tokenRejected"] is False
        assert c4["lastSuccessfulCheckAt"] > second_ok_ts
        assert c4["lastCheckAt"] == c4["lastSuccessfulCheckAt"]
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_sync_no_noop_churn_explicit_kind_60s_poll_and_board_open_pull(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Jira sync churn fix:
    1. No board.changed event on no-op poll (no links or pulled == 0) — lastSyncAt never rides on board.changed.
    2. Real changes carry explicit kind ('item' for ticket updates, 'jira' for real connection state transitions).
    3. Default fallback poll cadence is backed off to >= 60s (Jira Cloud webhooks require public HTTPS).
    4. Immediate pull-only refresh runs when Operator opens the Action Board (with short cooldown and zero unlinked pushes).
    """
    assert jira_sync.DEFAULT_JIRA_POLL_INTERVAL_SEC >= 60.0

    secret_token = "ATATT3x_NO_CHURN_60S_999"
    state = MockJiraState(valid_email="operator@example.com", valid_token=secret_token)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    project_id = "proj-no-churn"
    _seed_test_projects(project_id)

    staged_events: list[tuple[str, str, dict[str, Any]]] = []
    orig_stage = board_lane.stage

    def _spy_stage(conn: Any, kind: str, record_id: str, payload: dict[str, Any]) -> None:
        staged_events.append((kind, record_id, dict(payload)))
        orig_stage(conn, kind, record_id, payload)

    monkeypatch.setattr(board_lane, "stage", _spy_stage)

    try:
        assert asyncio.run(
            svc.jira_connect(
                _AnyArgs(projectId=project_id, siteUrl=base_url, email="operator@example.com", token=secret_token),
                None,
            )
        )["ok"] is True
        assert asyncio.run(svc.jira_set_project(_AnyArgs(projectId=project_id, projectKey="DEMO"), None))["ok"] is True

        # 1. Poll with zero linked issues emits ZERO board.changed events.
        staged_events.clear()
        empty_poll = jira_sync.poll_project(project_id)
        assert empty_poll["ok"] is True
        assert empty_poll["pulled"] == 0
        assert staged_events == []

        # Create one ticket and push it to Jira so we have a linked issue.
        asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-churn-1",
                        "title": "Linked ticket",
                        "description": "Tracks pull churn",
                        "status": "todo",
                        "priority": "medium",
                        "egregoreProjectId": project_id,
                        "createdAt": 1_760_000_000_000,
                        "updatedAt": 1_760_000_000_000,
                    },
                ),
                None,
            )
        )
        t0 = 1_760_100_000_000
        first_tick = jira_sync.scheduler_tick(now_ms=t0)
        assert first_tick["pushed"] == 1
        assert first_tick["pulled"] == 0

        # 2. Scheduler fallback cadence is >= 60s: 30s later does NOT poll Jira; 60s later DOES.
        def _search_count() -> int:
            return sum(1 for _, path, _ in state.requests if "/search" in path)

        searches_before = _search_count()
        staged_events.clear()
        early_tick = jira_sync.scheduler_tick(now_ms=t0 + 30_000)
        assert early_tick["pulled"] == 0
        assert _search_count() == searches_before
        assert staged_events == []

        due_tick = jira_sync.scheduler_tick(now_ms=t0 + 60_000)
        assert due_tick["pulled"] == 0
        assert _search_count() == searches_before + 1
        # No-op poll with pulled == 0 emits ZERO board.changed events!
        assert staged_events == []

        # 3. Real inbound status change emits ONLY explicit kind='item' (zero spurious kind='jira').
        issue_key = next(iter(state.issues.keys()))
        state.issues[issue_key]["fields"]["status"] = {
            "id": "10002",
            "name": "In Progress",
            "statusCategory": {"key": "indeterminate"},
        }
        state.issues[issue_key]["fields"]["updated"] = "2026-12-21T01:05:00.000+0000"

        staged_events.clear()
        changed_poll = jira_sync.poll_project(project_id)
        assert changed_poll["ok"] is True
        assert changed_poll["pulled"] == 1
        assert len(staged_events) == 1
        ev_kind, ev_id, ev_payload = staged_events[0]
        assert ev_kind == "item"
        assert ev_id == "item-churn-1"
        assert ev_payload.get("kind") == "item"
        assert not any(k == "jira" for k, _, _ in staged_events)

        # 4. Connection error transition emits kind='jira' ONCE; identical repeated error emits 0;
        #    recovery emits kind='jira' ONCE.
        state.fail_next_status = 500
        staged_events.clear()
        err_1 = jira_sync.poll_project(project_id)
        assert err_1["ok"] is False
        assert len(staged_events) == 1
        assert staged_events[0][0] == "jira"
        assert staged_events[0][2].get("kind") == "jira"
        assert staged_events[0][2].get("jira") is True

        state.fail_next_status = 500
        staged_events.clear()
        err_2 = jira_sync.poll_project(project_id)
        assert err_2["ok"] is False
        assert staged_events == []

        staged_events.clear()
        recovered = jira_sync.poll_project(project_id)
        assert recovered["ok"] is True
        assert recovered["pulled"] == 0
        assert len(staged_events) == 1
        assert staged_events[0][0] == "jira"
        assert staged_events[0][2].get("kind") == "jira"

        # 5. Board-open pull (pullOnly=True) pulls immediately even within 60s, respects short
        #    cooldown, resets the 60s timer, and does NOT push unlinked tickets.
        asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-unlinked-on-open",
                        "title": "Unlinked ticket must not push on board open",
                        "description": "",
                        "status": "todo",
                        "priority": "medium",
                        "egregoreProjectId": project_id,
                        "createdAt": 1_760_000_000_001,
                        "updatedAt": 1_760_000_000_001,
                    },
                ),
                None,
            )
        )
        # Move issue to Done in Jira while only 10s have elapsed since last poll (< 60s fallback).
        state.issues[issue_key]["fields"]["status"] = {
            "id": "10004",
            "name": "Done",
            "statusCategory": {"key": "done"},
        }
        state.issues[issue_key]["fields"]["updated"] = "2026-12-21T01:06:00.000+0000"
        issues_before_open = len(state.issues)

        staged_events.clear()
        open_res = jira_sync.pull_on_board_open(project_id, now_ms=t0 + 70_000)
        assert open_res["ok"] is True
        assert open_res["pulled"] == 1
        assert open_res["pushed"] == 0
        assert open_res["polledProjects"] == 1
        assert len(state.issues) == issues_before_open  # did NOT create Jira issue for unlinked ticket
        assert any(p.get("kind") == "item" and rid == "item-churn-1" for _, rid, p in staged_events)

        # Immediate repeat open within cooldown (1s later) is coalesced with zero Jira HTTP call.
        searches_after_open = _search_count()
        burst_res = jira_sync.pull_on_board_open(project_id, now_ms=t0 + 71_000)
        assert burst_res["ok"] is True
        assert burst_res["polledProjects"] == 0
        assert burst_res["skippedProjects"] == 1
        assert _search_count() == searches_after_open

        # RPC wire board.jira_sync_now with pullOnly=True delegates cleanly to pull_on_board_open.
        jira_sync._LAST_POLL_BY_PROJECT.clear()
        staged_events.clear()
        wire_open = asyncio.run(svc.jira_sync_now(_AnyArgs(projectId=project_id, pullOnly=True), None))
        assert wire_open["ok"] is True
        assert wire_open["pushed"] == 0
        assert wire_open["pulled"] == 0
        assert wire_open["polledProjects"] == 1
        assert staged_events == []
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_inbound_create_cutoff_external_reporter_and_unassigned_manual(
    isolated_board_env: Path,
) -> None:
    """New Jira issues created after inbound is enabled become unassigned manual Lens tickets
    with bidirectional link, first note, external reporter (never email), and zero agent triggers."""
    tok = "ATATT3x_INBOUND_CREATE_1"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid = "proj-inbound-main"
    _seed_test_projects(pid)

    try:
        conn_res = asyncio.run(svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None))
        assert conn_res["ok"] is True
        cid = conn_res["connectionId"]
        link_res = asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )
        assert link_res["ok"] is True
        assert link_res["inboundEnabled"] is True
        assert link_res["inboundReceiver"] is True
        since_ms = int(link_res["inboundSinceAt"])

        # Issue created BEFORE inbound was turned on must NOT be imported.
        old_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms - 60_000) / 1000.0))
        old_key = state.add_remote_issue(
            summary="Legacy issue before cutoff",
            created=old_iso,
            status_name="To Do",
        )

        # Issue created AFTER inbound was turned on MUST be imported.
        new_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 5_000) / 1000.0))
        adf_desc = {
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "paragraph",
                    "content": [
                        {"type": "text", "text": "Fix checkout flow for @builder_agent "},
                        {"type": "text", "text": "urgently", "marks": [{"type": "strong"}]},
                    ],
                },
            ],
        }
        new_key = state.add_remote_issue(
            summary="Checkout spinner hangs",
            description=adf_desc,
            priority="High",
            status_name="Backlog",
            created=new_iso,
            creator={
                "accountId": "atlassian-acc-42",
                "displayName": "Alex Rivera",
                "emailAddress": "secret.reporter@example.invalid",
                "avatarUrls": {"48x48": "https://avatar.example.invalid/alex.png"},
            },
        )

        poll = jira_sync.poll_project(pid)
        assert poll["ok"] is True
        assert poll["created"] == 1
        assert poll["pulled"] == 1

        # Verify remote web link sent back to Jira (bidirectional link) and zero comments sent.
        assert new_key in state.remote_links and len(state.remote_links[new_key]) == 1
        assert old_key not in state.remote_links
        assert not any("/comment" in path for _, path, _ in state.requests)

        # Verify persisted ticket fields, first note, external reporter (no email!), and zero mention hooks.
        conn = sc._connect_ui_cache_db()
        try:
            rows = conn.execute("SELECT id, title, description, status, priority, owner, metadata_json FROM board_items").fetchall()
            assert len(rows) == 1
            item_id, title, desc, status, priority, owner, meta_json = rows[0]
            assert title == "Checkout spinner hangs"
            assert "Fix checkout flow for @builder_agent **urgently**" in desc
            assert status == "backlog"
            assert priority == "high"
            assert owner == ""
            meta = json.loads(meta_json)
            assert meta["externalData"] is True
            assert meta["externalReporterSource"] == "jira"
            assert meta["externalReporterAccountId"] == "atlassian-acc-42"
            assert meta["externalReporterName"] == "Alex Rivera"
            assert meta["externalReporterAvatarUrl"] == "https://avatar.example.invalid/alex.png"

            # Email address must NEVER be stored anywhere in SQLite.
            raw_dump = "\n".join(conn.iterdump())
            assert "secret.reporter@example.invalid" not in raw_dump

            # Action item must be unassigned, manual, source=jira.
            arow = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
            assert arow is not None
            aobj = json.loads(arow[0])
            assert aobj["owner"] == "unassigned"
            assert aobj["assignee"]["id"] == ""
            assert aobj["executionMode"] == "manual"
            assert aobj["source"] == "jira"

            # First note is "made in Jira by Alex Rivera".
            updates = conn.execute(
                "SELECT body FROM action_item_updates WHERE item_id = ? ORDER BY created_at ASC",
                (item_id,),
            ).fetchall()
            assert updates and updates[0][0] == "made in Jira by Alex Rivera"

            # Jira projection carries externalReporterLabel "<name>, Jira".
            jmap = jira_sync.load_jira_metadata_map_conn(conn, [item_id])
            assert jmap[item_id]["issueKey"] == new_key
            assert jmap[item_id]["externalReporterLabel"] == "Alex Rivera, Jira"
            assert jmap[item_id]["externalReporter"]["accountId"] == "atlassian-acc-42"
            assert "email" not in jmap[item_id]["externalReporter"]

            # Untrusted @builder_agent in Jira text must NOT trigger mention hook signals!
            ev_rows = board_store.list_events(item_id)
            assert ev_rows
            for ev in ev_rows:
                assert (ev.get("payload") or {}).get("mentions", []) == []
        finally:
            conn.close()

        # Re-polling must never create a duplicate.
        poll2 = jira_sync.poll_project(pid)
        assert poll2["ok"] is True
        assert poll2["created"] == 0
        assert poll2["pulled"] == 0
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_shared_project_receiver_choice_and_dedupe_across_reconnect(
    isolated_board_env: Path,
) -> None:
    """When two Lens projects share one Jira project, neither imports until one receiver is chosen;
    already-imported issues and Lens-created issues are never duplicated after reconnect/restart."""
    tok1 = "ATATT3x_SHARED_1"
    tok2 = "ATATT3x_SHARED_2"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok1)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid_a, pid_b = "proj-shared-a", "proj-shared-b"
    _seed_test_projects(pid_a, pid_b)

    try:
        cid = asyncio.run(svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok1), None))["connectionId"]
        assert asyncio.run(svc.jira_link_project(_AnyArgs(projectId=pid_a, connectionId=cid, jiraProjectKey="DEMO"), None))["ok"] is True
        assert asyncio.run(svc.jira_link_project(_AnyArgs(projectId=pid_b, connectionId=cid, jiraProjectKey="DEMO"), None))["ok"] is True

        links = asyncio.run(svc.jira_project_links(_AnyArgs(), None))["links"]
        by_pid = {row["projectId"]: row for row in links}
        assert by_pid[pid_a]["needsInboundReceiverChoice"] is True
        assert by_pid[pid_b]["needsInboundReceiverChoice"] is True

        # Enable inbound on both without naming a receiver -> neither imports!
        en_a = asyncio.run(svc.jira_set_inbound(_AnyArgs(projectId=pid_a, inboundEnabled=True), None))
        en_b = asyncio.run(svc.jira_set_inbound(_AnyArgs(projectId=pid_b, inboundEnabled=True), None))
        assert en_a["inboundReceiver"] is False
        assert en_b["inboundReceiver"] is False
        since_ms = int(en_b["inboundSinceAt"])

        created_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 5_000) / 1000.0))
        state.add_remote_issue(summary="Shared board inbound item", created=created_iso)

        assert jira_sync.poll_project(pid_a)["created"] == 0
        assert jira_sync.poll_project(pid_b)["created"] == 0

        # Choose pid_b as the ONE receiver for DEMO.
        pick = asyncio.run(svc.jira_set_inbound(_AnyArgs(projectId=pid_b, inboundReceiver=True), None))
        assert pick["ok"] is True
        assert pick["inboundReceiver"] is True
        assert pick["needsInboundReceiverChoice"] is False

        assert jira_sync.poll_project(pid_a)["created"] == 0
        assert jira_sync.poll_project(pid_b)["created"] == 1

        # Create a ticket in Lens and push it; inbound poll must recognize it and never duplicate it.
        asyncio.run(
            svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={
                        "metadata": {"ticketType": "issue"},
                        "id": "item-origin-lens",
                        "title": "Created in Lens",
                        "description": "Outbound first",
                        "status": "todo",
                        "priority": "medium",
                        "egregoreProjectId": pid_b,
                        "createdAt": since_ms + 6_000,
                        "updatedAt": since_ms + 6_000,
                    },
                ),
                None,
            )
        )
        assert jira_sync.push_item("item-origin-lens")["ok"] is True
        assert jira_sync.poll_project(pid_b)["created"] == 0

        # Disconnect, reconnect with a brand new key, re-link with inboundEnabled + inboundReceiver
        # and backdated cutoff: jira_seen_issues MUST prevent re-importing any prior issue!
        assert asyncio.run(svc.jira_disconnect(_AnyArgs(connectionId=cid), None))["ok"] is True
        state.valid_token = tok2
        cid2 = asyncio.run(svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok2), None))["connectionId"]
        assert asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid_b, connectionId=cid2, jiraProjectKey="DEMO", inboundEnabled=True, inboundReceiver=True),
                None,
            )
        )["ok"] is True
        conn = sc._connect_ui_cache_db()
        try:
            conn.execute("UPDATE jira_project_links SET inbound_since_ms = ? WHERE project_id = ?", (since_ms - 10_000, pid_b))
            conn.commit()
        finally:
            conn.close()

        assert jira_sync.poll_project(pid_b)["created"] == 0
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_inbound_field_updates_conflicts_and_lossy_adf_preservation(
    isolated_board_env: Path,
) -> None:
    """Title/description/priority changes sync back from Jira, concurrent edits surface conflicts
    without overwriting, and lossy ADF formatting is preserved when Lens does not edit description."""
    tok = "ATATT3x_CONFLICT_LOSSY_1"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid = "proj-conflicts"
    _seed_test_projects(pid)

    try:
        cid = asyncio.run(svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None))["connectionId"]
        link_res = asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )
        since_ms = int(link_res["inboundSinceAt"])
        created_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 2_000) / 1000.0))

        # Rich ADF with a table and panel (lossy when converted to Markdown).
        rich_adf = {
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "panel",
                    "attrs": {"panelType": "info", "title": "Note"},
                    "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Keep formatting intact"}]}],
                },
                {
                    "type": "table",
                    "content": [
                        {
                            "type": "tableRow",
                            "content": [
                                {"type": "tableHeader", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Env"}]}]},
                                {"type": "tableHeader", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "State"}]}]},
                            ],
                        },
                        {
                            "type": "tableRow",
                            "content": [
                                {"type": "tableCell", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Prod"}]}]},
                                {"type": "tableCell", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Green"}]}]},
                            ],
                        },
                    ],
                },
            ],
        }
        key = state.add_remote_issue(
            summary="Initial summary",
            description=rich_adf,
            priority="Medium",
            created=created_iso,
        )
        assert jira_sync.poll_project(pid)["created"] == 1

        conn = sc._connect_ui_cache_db()
        try:
            item_id, desc_md = conn.execute("SELECT id, description FROM board_items").fetchone()
            assert "| Env | State |" in desc_md
            assert "Keep formatting intact" in desc_md
        finally:
            conn.close()

        # Priority-only change in Lens must push WITHOUT overwriting Jira's rich ADF description.
        conn_e = sc._connect_ui_cache_db()
        try:
            conn_e.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(conn_e, item_id=item_id, priority="high", now_ms=since_ms + 3_000)
            conn_e.execute("UPDATE jira_issue_links SET pending_push = 1 WHERE item_id = ?", (item_id,))
            conn_e.commit()
        finally:
            conn_e.close()
        assert jira_sync.push_item(item_id)["ok"] is True
        put_reqs = [body for m, p, body in state.requests if m == "PUT" and p == f"/rest/api/3/issue/{key}"]
        assert put_reqs and "description" not in (put_reqs[-1].get("fields") or {})
        assert state.issues[key]["fields"]["description"] == rich_adf

        # Remote-only title + priority update in Jira syncs cleanly into Lens.
        state.issues[key]["fields"]["summary"] = "Updated in Jira"
        state.issues[key]["fields"]["priority"] = {"name": "Highest"}
        state.issues[key]["fields"]["updated"] = "2026-12-28T08:10:00.000+0000"
        assert jira_sync.poll_project(pid)["pulled"] == 1

        conn = sc._connect_ui_cache_db()
        try:
            t, p = conn.execute("SELECT title, priority FROM board_items WHERE id = ?", (item_id,)).fetchone()
            assert t == "Updated in Jira"
            assert p == "urgent"
        finally:
            conn.close()

        # Concurrent edit on BOTH sides -> conflict surfaced, Lens title NOT overwritten!
        conn_c = sc._connect_ui_cache_db()
        try:
            conn_c.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(conn_c, item_id=item_id, title="Lens concurrent title", now_ms=since_ms + 5_000)
            conn_c.commit()
        finally:
            conn_c.close()
        state.issues[key]["fields"]["summary"] = "Jira concurrent title"
        state.issues[key]["fields"]["updated"] = "2026-12-28T08:15:00.000+0000"

        poll_c = jira_sync.poll_project(pid)
        assert poll_c["ok"] is True
        conn = sc._connect_ui_cache_db()
        try:
            t_after = conn.execute("SELECT title FROM board_items WHERE id = ?", (item_id,)).fetchone()[0]
            assert t_after == "Lens concurrent title"
            jmeta = jira_sync.load_jira_metadata_map_conn(conn, [item_id])[item_id]
            assert jmeta["syncState"] == "error"
            assert jmeta["conflict"]["fields"]["title"] == {
                "local": "Lens concurrent title",
                "remote": "Jira concurrent title",
            }
        finally:
            conn.close()

        # Resolve conflict choosing "remote" -> updates Lens title and clears conflict.
        res_remote = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices={"title": "remote"}), None)
        )
        assert res_remote["ok"] is True
        assert res_remote["resolved"] is True
        conn = sc._connect_ui_cache_db()
        try:
            assert conn.execute("SELECT title FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == "Jira concurrent title"
            jmeta = jira_sync.load_jira_metadata_map_conn(conn, [item_id])[item_id]
            assert jmeta["syncState"] == "synced"
            assert "conflict" not in jmeta
        finally:
            conn.close()

        # Second conflict resolved with "local" -> keeps Lens title and pushes to Jira!
        conn_c2 = sc._connect_ui_cache_db()
        try:
            conn_c2.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(conn_c2, item_id=item_id, title="Lens wins title", now_ms=since_ms + 7_000)
            conn_c2.commit()
        finally:
            conn_c2.close()
        state.issues[key]["fields"]["summary"] = "Jira loses title"
        state.issues[key]["fields"]["updated"] = "2026-12-28T08:20:00.000+0000"
        assert jira_sync.poll_project(pid)["ok"] is True

        res_local = asyncio.run(svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices="local"), None))
        assert res_local["ok"] is True
        assert res_local["pushed"] is True
        assert state.issues[key]["fields"]["summary"] == "Lens wins title"
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_deleted_issue_unlinks_and_expired_key_empty_or_400_is_detected(
    isolated_board_env: Path,
) -> None:
    """Deleting an issue in Jira removes only the link (never the Lens ticket); an expired key
    returning an empty list or HTTP 400 instead of 401 is caught via /myself and marked invalid."""
    tok = "ATATT3x_DEL_EXPIRED_1"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid = "proj-del-exp"
    _seed_test_projects(pid)

    try:
        cid = asyncio.run(svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None))["connectionId"]
        link_res = asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )
        since_ms = int(link_res["inboundSinceAt"])
        created_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 2_000) / 1000.0))
        key = state.add_remote_issue(
            summary="Will be deleted in Jira",
            created=created_iso,
            creator={"accountId": "acc-del-1", "displayName": "Maya Chen"},
        )
        assert jira_sync.poll_project(pid)["created"] == 1

        conn = sc._connect_ui_cache_db()
        try:
            item_id = conn.execute("SELECT id FROM board_items").fetchone()[0]
        finally:
            conn.close()

        # 1. Expired key returning empty list -> detected via /myself, does NOT unlink!
        state.expired_key_mode = "empty_list"
        proj_res = asyncio.run(svc.jira_list_projects(_AnyArgs(connectionId=cid), None))
        assert proj_res["ok"] is False
        assert proj_res["tokenRejected"] is True
        assert "no longer valid" in proj_res["error"].lower()

        poll_empty = jira_sync.poll_project(pid)
        assert poll_empty["ok"] is False
        assert poll_empty["tokenRejected"] is True
        assert "no longer valid" in poll_empty["error"].lower()

        # 2. Expired key returning HTTP 400 -> detected via /myself, marks token_rejected!
        state.expired_key_mode = "http_400"
        poll_400 = jira_sync.poll_project(pid)
        assert poll_400["ok"] is False
        assert poll_400["tokenRejected"] is True
        assert "no longer valid" in poll_400["error"].lower()
        conns = asyncio.run(svc.jira_connections(_AnyArgs(), None))["connections"]
        assert conns[0]["tokenRejected"] is True
        assert conns[0]["authState"] == "token_rejected"

        # 3. Restore valid key, delete the issue in Jira -> Lens ticket stays, link removed & noted!
        state.expired_key_mode = None
        del state.issues[key]
        poll_del = jira_sync.poll_project(pid)
        assert poll_del["ok"] is True
        assert poll_del["unlinked"] == 1

        conn = sc._connect_ui_cache_db()
        try:
            # Lens ticket still exists, link row is gone, deleted provenance & external reporter remain.
            row = conn.execute("SELECT title, metadata_json FROM board_items WHERE id = ?", (item_id,)).fetchone()
            assert row is not None and row[0] == "Will be deleted in Jira"
            meta = json.loads(row[1])
            assert meta["jiraDeletedKey"] == key
            assert meta["externalReporterName"] == "Maya Chen"
            assert conn.execute("SELECT 1 FROM jira_issue_links WHERE item_id = ?", (item_id,)).fetchone() is None
            notes = [r[0] for r in conn.execute("SELECT body FROM action_item_updates WHERE item_id = ?", (item_id,)).fetchall()]
            assert any("was deleted; link removed" in n for n in notes)
        finally:
            conn.close()
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_per_ticket_sync_preserves_conflicts_disjoint_edits_and_inflight_poll_races(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify four concurrency and conflict invariants:
    1. Per-ticket Sync now never overwrites an unresolved conflict; resolve_jira_conflict refuses
       stale local choices when Jira changed again before resolution.
    2. Disjoint edits (Lens priority + Jira title) merge cleanly without clobbering Jira's title.
    3. Switching receiver A -> B during a Jira search prevents A from importing.
    4. Queueing a Lens edit (pending_push=1) during a Jira search preserves pending_push.
    """
    tok = "ATATT3x_CONCURRENCY_1"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid_a, pid_b = "proj-race-a", "proj-race-b"
    _seed_test_projects(pid_a, pid_b)

    try:
        cid = asyncio.run(svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None))["connectionId"]
        assert asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid_a, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True, inboundReceiver=True),
                None,
            )
        )["ok"] is True
        link_b = asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid_b, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )
        assert link_b["ok"] is True
        since_ms = int(link_b["inboundSinceAt"])
        created_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 2_000) / 1000.0))

        # Seed one synced issue in pid_a.
        key = state.add_remote_issue(summary="Original title", priority="Medium", created=created_iso)
        assert jira_sync.poll_project(pid_a)["created"] == 1
        conn = sc._connect_ui_cache_db()
        try:
            item_id = conn.execute("SELECT id FROM board_items WHERE project_id = ?", (pid_a,)).fetchone()[0]
        finally:
            conn.close()

        # 1. Create a title conflict -> per-ticket Sync now MUST NOT overwrite Jira's title!
        conn_l = sc._connect_ui_cache_db()
        try:
            conn_l.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(conn_l, item_id=item_id, title="Lens conflicting title", now_ms=since_ms + 4_000)
            conn_l.commit()
        finally:
            conn_l.close()
        state.issues[key]["fields"]["summary"] = "Jira conflicting title"
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:00:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        sync_one = jira_sync.sync_now(project_id=pid_a, item_id=item_id)
        assert sync_one["ok"] is True
        assert sync_one["pushed"] == 0
        assert state.issues[key]["fields"]["summary"] == "Jira conflicting title"

        # If Jira changes AGAIN before the human applies a "local" choice, resolution refuses stale overwrite!
        state.issues[key]["fields"]["summary"] = "Jira even newer title"
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:02:00.000+0000"
        stale_res = jira_sync.resolve_jira_conflict(item_id, choices={"title": "local"})
        assert stale_res["ok"] is False
        assert stale_res.get("conflict") is True
        assert state.issues[key]["fields"]["summary"] == "Jira even newer title"

        # Now apply an explicit choice against the refreshed conflict -> succeeds cleanly!
        fresh_res = jira_sync.resolve_jira_conflict(item_id, choices={"title": "remote"})
        assert fresh_res["ok"] is True and fresh_res["resolved"] is True

        # 2. Disjoint edits: Lens edits priority -> urgent; Jira edits title -> "Jira renamed title".
        # Pushing Lens's priority MUST preserve Jira's new title on BOTH sides!
        conn_d = sc._connect_ui_cache_db()
        try:
            conn_d.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(conn_d, item_id=item_id, priority="urgent", now_ms=since_ms + 6_000)
            conn_d.execute("UPDATE jira_issue_links SET pending_push = 1 WHERE item_id = ?", (item_id,))
            conn_d.commit()
        finally:
            conn_d.close()
        state.issues[key]["fields"]["summary"] = "Jira renamed title"
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:05:00.000+0000"

        push_disjoint = jira_sync.push_item(item_id)
        assert push_disjoint["ok"] is True
        assert state.issues[key]["fields"]["summary"] == "Jira renamed title"
        assert state.issues[key]["fields"]["priority"]["name"] == "Highest"
        conn = sc._connect_ui_cache_db()
        try:
            t_now, p_now = conn.execute("SELECT title, priority FROM board_items WHERE id = ?", (item_id,)).fetchone()
            assert t_now == "Jira renamed title"
            assert p_now == "urgent"
        finally:
            conn.close()

        # 3 & 4. During search_project_issues for pid_a:
        #   - switch receiver A -> B, AND
        #   - queue a local Lens edit (pending_push = 1) on item_id.
        # pid_a MUST NOT import the new issue AND MUST NOT clear pending_push on item_id!
        race_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 9_000) / 1000.0))
        state.add_remote_issue(summary="Mid-search inbound issue", created=race_iso)
        orig_search = jira_sync.JiraClient.search_project_issues
        switched = {"done": False}

        def _raced_search(self: Any, project_key: str, **kwargs: Any) -> tuple[list[dict[str, Any]], bool]:
            res = orig_search(self, project_key, **kwargs)
            if not switched["done"]:
                switched["done"] = True
                assert jira_sync.set_jira_inbound_settings(pid_b, inbound_receiver=True)["ok"] is True
                conn_q = sc._connect_ui_cache_db()
                try:
                    conn_q.execute("BEGIN IMMEDIATE")
                    jira_sync._apply_local_item_fields_conn(conn_q, item_id=item_id, priority="low", now_ms=since_ms + 10_000)
                    conn_q.execute("UPDATE jira_issue_links SET sync_state = 'pending', pending_push = 1 WHERE item_id = ?", (item_id,))
                    conn_q.commit()
                finally:
                    conn_q.close()
            return res

        monkeypatch.setattr(jira_sync.JiraClient, "search_project_issues", _raced_search)
        poll_a = jira_sync.poll_project(pid_a)
        assert poll_a["ok"] is True
        assert poll_a["created"] == 0

        conn = sc._connect_ui_cache_db()
        try:
            # pid_a imported nothing; item_id kept pending_push=1 and sync_state='pending'!
            a_count = conn.execute("SELECT COUNT(*) FROM board_items WHERE project_id = ?", (pid_a,)).fetchone()[0]
            assert a_count == 1
            st_row = conn.execute("SELECT sync_state, pending_push FROM jira_issue_links WHERE item_id = ?", (item_id,)).fetchone()
            assert st_row == ("pending", 1)
        finally:
            conn.close()

        # Now pid_b (the new receiver) polls and imports the mid-search issue cleanly.
        poll_b = jira_sync.poll_project(pid_b)
        assert poll_b["ok"] is True
        assert poll_b["created"] == 1

        # 5. Editing a ticket while its outbound push is in flight MUST keep pending_push=1
        # so only the acknowledged edit revision is cleared.
        orig_update = jira_sync.JiraClient.update_issue
        edited_in_flight = {"done": False}

        def _raced_update(self: Any, issue_key_arg: str, **kwargs: Any) -> None:
            orig_update(self, issue_key_arg, **kwargs)
            if not edited_in_flight["done"]:
                edited_in_flight["done"] = True
                conn_e = sc._connect_ui_cache_db()
                try:
                    conn_e.execute("BEGIN IMMEDIATE")
                    jira_sync._apply_local_item_fields_conn(
                        conn_e, item_id=item_id, priority="high", now_ms=since_ms + 12_000
                    )
                    conn_e.execute(
                        "UPDATE jira_issue_links SET sync_state = 'pending', pending_push = 1 WHERE item_id = ?",
                        (item_id,),
                    )
                    conn_e.commit()
                finally:
                    conn_e.close()

        monkeypatch.setattr(jira_sync.JiraClient, "update_issue", _raced_update)
        push_raced = jira_sync.push_item(item_id)
        assert push_raced["ok"] is True
        conn = sc._connect_ui_cache_db()
        try:
            st_after_raced_push = conn.execute(
                "SELECT sync_state, pending_push FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert st_after_raced_push == ("pending", 1)
        finally:
            conn.close()
        # Follow-up push sends the newer in-flight revision and settles to synced.
        push_followup = jira_sync.push_item(item_id)
        assert push_followup["ok"] is True
        assert state.issues[key]["fields"]["priority"]["name"] == "High"
        conn = sc._connect_ui_cache_db()
        try:
            st_settled = conn.execute(
                "SELECT sync_state, pending_push FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert st_settled == ("synced", 0)
        finally:
            conn.close()

        # 6. Lens priority edit + Jira title edit, with a Lens title draft arriving during the
        # first get_issue(): merge MUST recompute inside the write tx and record a title conflict
        # without overwriting the new Lens title draft.
        conn_p = sc._connect_ui_cache_db()
        try:
            conn_p.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(
                conn_p, item_id=item_id, priority="urgent", now_ms=since_ms + 14_000
            )
            conn_p.execute(
                "UPDATE jira_issue_links SET sync_state = 'pending', pending_push = 1 WHERE item_id = ?",
                (item_id,),
            )
            conn_p.commit()
        finally:
            conn_p.close()
        state.issues[key]["fields"]["summary"] = "Jira title during push"
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:10:00.000+0000"

        orig_get = jira_sync.JiraClient.get_issue
        drafted_once = {"done": False}

        def _raced_get(self: Any, issue_key_arg: str) -> dict[str, Any]:
            res = orig_get(self, issue_key_arg)
            if not drafted_once["done"]:
                drafted_once["done"] = True
                conn_draft = sc._connect_ui_cache_db()
                try:
                    conn_draft.execute("BEGIN IMMEDIATE")
                    jira_sync._apply_local_item_fields_conn(
                        conn_draft,
                        item_id=item_id,
                        title="Lens fresh draft title",
                        now_ms=since_ms + 15_000,
                    )
                    conn_draft.commit()
                finally:
                    conn_draft.close()
            return res

        monkeypatch.setattr(jira_sync.JiraClient, "get_issue", _raced_get)
        push_draft_race = jira_sync.push_item(item_id)
        monkeypatch.setattr(jira_sync.JiraClient, "get_issue", orig_get)
        assert push_draft_race["ok"] is True
        assert push_draft_race.get("conflict") is True
        conn = sc._connect_ui_cache_db()
        try:
            live_t, live_p = conn.execute(
                "SELECT title, priority FROM board_items WHERE id = ?", (item_id,)
            ).fetchone()
            assert live_t == "Lens fresh draft title"
            assert live_p == "urgent"
        finally:
            conn.close()

        # 7. Choosing "remote" for title while Lens also has an unsent priority edit (urgent vs
        # Jira's High) MUST retain and push the unsent priority edit to Jira (Highest).
        res_remote_keep_prio = jira_sync.resolve_jira_conflict(item_id, choices={"title": "remote"})
        assert res_remote_keep_prio["ok"] is True
        assert res_remote_keep_prio["pushed"] is True
        assert state.issues[key]["fields"]["summary"] == "Jira title during push"
        assert state.issues[key]["fields"]["priority"]["name"] == "Highest"
        conn = sc._connect_ui_cache_db()
        try:
            t7, p7 = conn.execute(
                "SELECT title, priority FROM board_items WHERE id = ?", (item_id,)
            ).fetchone()
            assert t7 == "Jira title during push"
            assert p7 == "urgent"
            assert conn.execute(
                "SELECT sync_state, pending_push FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone() == ("synced", 0)
        finally:
            conn.close()

        # 8. Choosing "local" description against a changed rich/lossy Jira ADF MUST actually
        # send the chosen local description to Jira, and MUST NOT advance base_description if
        # Jira rejects the write before acknowledging.
        rich_panel_adf = {
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "panel",
                    "attrs": {"panelType": "info"},
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [{"type": "text", "text": "Remote rich panel body"}],
                        }
                    ],
                }
            ],
        }
        conn_d8 = sc._connect_ui_cache_db()
        try:
            conn_d8.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(
                conn_d8,
                item_id=item_id,
                description="Chosen local plain description",
                now_ms=since_ms + 18_000,
            )
            conn_d8.commit()
        finally:
            conn_d8.close()
        state.issues[key]["fields"]["description"] = rich_panel_adf
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:15:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        # First, simulate a transient update_issue failure: base_description must NOT advance!
        def _fail_update(self: Any, issue_key_arg: str, **kwargs: Any) -> None:
            raise jira_sync.JiraSyncError("simulated transient write failure", status_code=503)

        monkeypatch.setattr(jira_sync.JiraClient, "update_issue", _fail_update)
        res_fail_desc = jira_sync.resolve_jira_conflict(item_id, choices={"description": "local"})
        monkeypatch.setattr(jira_sync.JiraClient, "update_issue", orig_update)
        assert res_fail_desc["ok"] is False
        assert res_fail_desc["pushed"] is False
        conn = sc._connect_ui_cache_db()
        try:
            base_desc_unacked, pending_unacked = conn.execute(
                "SELECT base_description, pending_push FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert base_desc_unacked != "Chosen local plain description"
            assert pending_unacked == 1
        finally:
            conn.close()

        # Retry push after transient failure: local description MUST overwrite Jira's rich ADF
        # and only then advance base_description and clear remote_description_lossy!
        push_desc_ok = jira_sync.push_item(item_id)
        assert push_desc_ok["ok"] is True
        remote_desc_after, remote_lossy_after = jira_sync.adf_to_markdown(
            state.issues[key]["fields"]["description"]
        )
        assert "Chosen local plain description" in remote_desc_after
        assert remote_lossy_after is False
        conn = sc._connect_ui_cache_db()
        try:
            base_desc_acked, lossy_acked, pending_acked = conn.execute(
                "SELECT base_description, remote_description_lossy, pending_push FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert base_desc_acked == "Chosen local plain description"
            assert lossy_acked == 0
            assert pending_acked == 0
        finally:
            conn.close()

        # Also test direct resolve_jira_conflict("local") on a fresh rich-ADF conflict (no failure):
        rich_warning_adf = {
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "panel",
                    "attrs": {"panelType": "warning"},
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [{"type": "text", "text": "Second remote rich panel"}],
                        }
                    ],
                }
            ],
        }
        conn_d9 = sc._connect_ui_cache_db()
        try:
            conn_d9.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(
                conn_d9,
                item_id=item_id,
                description="Explicit local description replacement",
                now_ms=since_ms + 20_000,
            )
            conn_d9.commit()
        finally:
            conn_d9.close()
        state.issues[key]["fields"]["description"] = rich_warning_adf
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:20:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        res_direct_local = jira_sync.resolve_jira_conflict(item_id, choices={"description": "local"})
        assert res_direct_local["ok"] is True
        assert res_direct_local["pushed"] is True
        remote_desc_direct, _ = jira_sync.adf_to_markdown(state.issues[key]["fields"]["description"])
        assert "Explicit local description replacement" in remote_desc_direct

        # 9. Resolution race: title conflict exists with base priority Highest (urgent); Jira
        # changes priority to Medium while operator resolves title as "local"; during get_issue()
        # inside resolve_jira_conflict, Lens commits priority=high + pending_push=1.
        # Resolution MUST preserve Lens priority=high and surface the priority conflict before
        # pushing instead of clobbering Lens with Jira's Medium.
        conn_title_setup = sc._connect_ui_cache_db()
        try:
            conn_title_setup.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(
                conn_title_setup,
                item_id=item_id,
                title="Lens title before resolution race",
                now_ms=since_ms + 22_000,
            )
            conn_title_setup.commit()
        finally:
            conn_title_setup.close()
        state.issues[key]["fields"]["summary"] = "Jira title before resolution race"
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:25:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        # Now Jira also changes priority to Medium before resolve_jira_conflict runs.
        state.issues[key]["fields"]["priority"] = {"name": "Medium"}
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:26:00.000+0000"
        raced_prio = {"done": False}

        def _raced_resolve_get(self: Any, issue_key_arg: str) -> dict[str, Any]:
            res = orig_get(self, issue_key_arg)
            if not raced_prio["done"]:
                raced_prio["done"] = True
                conn_inflight_priority = sc._connect_ui_cache_db()
                try:
                    conn_inflight_priority.execute("BEGIN IMMEDIATE")
                    jira_sync._apply_local_item_fields_conn(
                        conn_inflight_priority,
                        item_id=item_id,
                        priority="high",
                        now_ms=since_ms + 23_000,
                    )
                    conn_inflight_priority.execute(
                        "UPDATE jira_issue_links SET pending_push = 1 WHERE item_id = ?",
                        (item_id,),
                    )
                    conn_inflight_priority.commit()
                finally:
                    conn_inflight_priority.close()
            return res

        monkeypatch.setattr(jira_sync.JiraClient, "get_issue", _raced_resolve_get)
        res_race = jira_sync.resolve_jira_conflict(item_id, choices={"title": "local"})
        monkeypatch.setattr(jira_sync.JiraClient, "get_issue", orig_get)
        assert res_race["ok"] is False
        assert res_race.get("conflict") is True
        assert res_race.get("pushed") is False
        conn = sc._connect_ui_cache_db()
        try:
            prio_after_race = conn.execute(
                "SELECT priority FROM board_items WHERE id = ?", (item_id,)
            ).fetchone()[0]
            assert prio_after_race == "high"
            cjson_after_race = json.loads(
                conn.execute(
                    "SELECT conflict_json FROM jira_issue_links WHERE item_id = ?",
                    (item_id,),
                ).fetchone()[0]
            )
            assert "priority" in cjson_after_race["fields"]
            assert cjson_after_race["fields"]["priority"] == {"local": "high", "remote": "medium"}
        finally:
            conn.close()

        # 10. Mixed resolution race: both title AND priority are already in conflict (Lens
        # priority=low, Jira priority=Medium); operator chooses title="local" and
        # priority="remote", and during get_issue() Lens commits priority=high + pending_push=1.
        # Resolution MUST detect the stale local priority value, preserve high, refresh conflict,
        # and abort before applying stale choices or pushing.
        conn_mixed_setup = sc._connect_ui_cache_db()
        try:
            conn_mixed_setup.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(
                conn_mixed_setup,
                item_id=item_id,
                priority="low",
                now_ms=since_ms + 25_000,
            )
            conn_mixed_setup.execute(
                "UPDATE jira_issue_links SET pending_push = 0 WHERE item_id = ?",
                (item_id,),
            )
            conn_mixed_setup.commit()
        finally:
            conn_mixed_setup.close()
        state.issues[key]["fields"]["updated"] = "2026-12-28T09:30:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        mixed_raced = {"done": False}

        def _raced_mixed_get(self: Any, issue_key_arg: str) -> dict[str, Any]:
            res = orig_get(self, issue_key_arg)
            if not mixed_raced["done"]:
                mixed_raced["done"] = True
                conn_mixed_edit = sc._connect_ui_cache_db()
                try:
                    conn_mixed_edit.execute("BEGIN IMMEDIATE")
                    jira_sync._apply_local_item_fields_conn(
                        conn_mixed_edit,
                        item_id=item_id,
                        priority="high",
                        now_ms=since_ms + 26_000,
                    )
                    conn_mixed_edit.execute(
                        "UPDATE jira_issue_links SET pending_push = 1 WHERE item_id = ?",
                        (item_id,),
                    )
                    conn_mixed_edit.commit()
                finally:
                    conn_mixed_edit.close()
            return res

        monkeypatch.setattr(jira_sync.JiraClient, "get_issue", _raced_mixed_get)
        res_mixed = jira_sync.resolve_jira_conflict(
            item_id, choices={"title": "local", "priority": "remote"}
        )
        monkeypatch.setattr(jira_sync.JiraClient, "get_issue", orig_get)
        assert res_mixed["ok"] is False
        assert res_mixed.get("conflict") is True
        assert res_mixed.get("pushed") is False
        conn = sc._connect_ui_cache_db()
        try:
            prio_after_mixed = conn.execute(
                "SELECT priority FROM board_items WHERE id = ?", (item_id,)
            ).fetchone()[0]
            assert prio_after_mixed == "high"
            cjson_after_mixed = json.loads(
                conn.execute(
                    "SELECT conflict_json FROM jira_issue_links WHERE item_id = ?",
                    (item_id,),
                ).fetchone()[0]
            )
            assert cjson_after_mixed["fields"]["priority"] == {"local": "high", "remote": "medium"}
        finally:
            conn.close()
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_person_assignee_bidirectional_sync_unknown_users_and_conflicts(
    isolated_board_env: Path,
) -> None:
    """Verify two-way person assignee sync, agent label preservation, unknown Jira assignees,
    project-stored people (independent of Jira unlink), assignee conflicts, and non-agent hook safety."""
    tok = "FAKE-jira-test-token-person-assignee"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid = "proj-people-sync"
    _seed_test_projects(pid)

    try:
        cid = asyncio.run(
            svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None)
        )["connectionId"]
        link_res = asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )
        assert link_res["ok"] is True
        since_ms = int(link_res["inboundSinceAt"])

        # 1. Assignable user discovery strips emails, inactive accounts, and app bots, and supports search.
        users_res = asyncio.run(svc.jira_list_users(_AnyArgs(projectId=pid), None))
        assert users_res["ok"] is True
        ids = [u["accountId"] for u in users_res["users"]]
        assert ids == ["acc-operator-1", "acc-collab-2", "acc-collab-1"]
        for u in users_res["users"]:
            assert "emailAddress" not in u and "email" not in u
        q_res = asyncio.run(svc.jira_list_users(_AnyArgs(projectId=pid, query="windows"), None))
        assert [u["accountId"] for u in q_res["users"]] == ["acc-collab-1"]

        # 2. Store project people independently of Jira, link You + Maintainer, enforce 1-to-1 Jira accounts.
        add_m = asyncio.run(svc.jira_upsert_person(_AnyArgs(projectId=pid, name="Windows Maintainer", kind="contact"), None))
        assert add_m["ok"] is True
        maint_id = add_m["personId"]
        assert maint_id.startswith("p_")

        add_unlinked = asyncio.run(svc.jira_upsert_person(_AnyArgs(projectId=pid, name="Local Contact", kind="contact"), None))
        assert add_unlinked["ok"] is True
        unlinked_id = add_unlinked["personId"]

        link_you = asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid,
                    personId="you",
                    jiraAccountId="acc-operator-1",
                    jiraDisplayName="Operator Demo",
                    jiraAvatarUrl="https://avatar.example.com/operator.png",
                ),
                None,
            )
        )
        assert link_you["ok"] is True and link_you["you"]["jiraLinked"] is True

        link_m = asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid,
                    personId=maint_id,
                    jiraAccountId="acc-collab-1",
                    jiraDisplayName="Windows Maintainer",
                    jiraAvatarUrl="https://avatar.example.com/collab.png",
                ),
                None,
            )
        )
        assert link_m["ok"] is True

        # Duplicate Jira account claim by another person is refused.
        dup_link = asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid,
                    personId=unlinked_id,
                    jiraAccountId="acc-collab-1",
                    jiraDisplayName="Windows Maintainer",
                ),
                None,
            )
        )
        assert dup_link["ok"] is False
        assert "already linked" in dup_link["error"].lower()

        # 3. Outbound: ticket assigned to mapped contact -> Jira assignee set, NO agent: label!
        item_person = board_store.create_item(
            item_type="ticket",
            title="Fix installer path",
            description="Check Windows path quoting.",
            status="todo",
            priority="high",
            owner=maint_id,
            project_id=pid,
            labels=["os-windows"],
        )
        push_p = jira_sync.push_item(item_person["id"])
        assert push_p["ok"] is True
        key_p = push_p["issueKey"]
        assert state.issues[key_p]["fields"]["assignee"]["accountId"] == "acc-collab-1"
        assert "os-windows" in state.issues[key_p]["fields"]["labels"]
        assert not any(lb.startswith("agent:") for lb in state.issues[key_p]["fields"]["labels"])

        # Non-agent hook safety: assigning to a project person does NOT enqueue an agent bus intent.
        conn_chk = sc._connect_ui_cache_db()
        try:
            intents = conn_chk.execute(
                "SELECT recipient_id FROM board_hook_intents WHERE item_id = ?",
                (item_person["id"],),
            ).fetchall()
            assert all(r[0] != maint_id for r in intents)
        finally:
            conn_chk.close()

        # 4. Outbound: reassign mapped person -> agent clears Jira assignee and writes agent: label.
        conn_a = sc._connect_ui_cache_db()
        try:
            conn_a.execute("BEGIN IMMEDIATE")
            conn_a.execute(
                "UPDATE board_items SET owner = 'a_s_builder_demo' WHERE id = ?",
                (item_person["id"],),
            )
            conn_a.execute(
                "UPDATE jira_issue_links SET pending_push = 1 WHERE item_id = ?",
                (item_person["id"],),
            )
            conn_a.commit()
        finally:
            conn_a.close()
        assert jira_sync.push_item(item_person["id"])["ok"] is True
        assert state.issues[key_p]["fields"]["assignee"] is None
        assert "agent:a_s_builder_demo" in state.issues[key_p]["fields"]["labels"]

        # Polling Jira with assignee=None MUST NOT wipe the agent owner in Lens!
        state.issues[key_p]["fields"]["updated"] = "2026-12-28T10:00:00.000+0000"
        assert jira_sync.poll_project(pid)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_person["id"],)).fetchone()[0] == "a_s_builder_demo"
        finally:
            conn_chk.close()

        # 5. Inbound: Jira reassigns ticket from agent to mapped person ("you") -> updates Lens owner to "you".
        state.issues[key_p]["fields"]["assignee"] = {
            "accountId": "acc-operator-1",
            "displayName": "Operator Demo",
        }
        state.issues[key_p]["fields"]["updated"] = "2026-12-28T10:05:00.000+0000"
        poll_you = jira_sync.poll_project(pid)
        assert poll_you["ok"] is True and poll_you["pulled"] == 1
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_person["id"],)).fetchone()[0] == "you"
        finally:
            conn_chk.close()

        # Inbound: Jira explicitly clears assignee on a synced person ticket -> unassigns in Lens.
        state.issues[key_p]["fields"]["assignee"] = None
        state.issues[key_p]["fields"]["updated"] = "2026-12-28T10:06:00.000+0000"
        assert jira_sync.poll_project(pid)["pulled"] == 1
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_person["id"],)).fetchone()[0] == ""
        finally:
            conn_chk.close()

        # 6. Inbound create: Jira issue assigned to an UNKNOWN Jira user stays unassigned and projects externalAssignee.
        created_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000+0000", time.gmtime((since_ms + 3_000) / 1000.0))
        key_ext = state.add_remote_issue(
            summary="Investigate signing script",
            created=created_iso,
            assignee={
                "accountId": "acc-collab-2",
                "displayName": "Release Reviewer",
                "avatarUrls": {"48x48": "https://avatar.example.com/reviewer.png"},
            },
        )
        poll_ext = jira_sync.poll_project(pid)
        assert poll_ext["ok"] is True and poll_ext["created"] == 1
        conn_chk = sc._connect_ui_cache_db()
        try:
            ext_row = conn_chk.execute(
                "SELECT b.id, b.owner FROM board_items b JOIN jira_issue_links l ON l.item_id = b.id WHERE l.issue_key = ?",
                (key_ext,),
            ).fetchone()
            assert ext_row is not None
            ext_item_id, ext_owner = str(ext_row[0]), str(ext_row[1])
            assert ext_owner == ""
            jmeta = jira_sync.load_jira_metadata_map_conn(conn_chk, [ext_item_id])[ext_item_id]
            assert jmeta["externalAssignee"] == {
                "source": "jira",
                "accountId": "acc-collab-2",
                "displayName": "Release Reviewer",
                "avatarUrl": "https://avatar.example.com/reviewer.png",
            }
        finally:
            conn_chk.close()

        # Unrelated Lens edit on an unassigned ticket with an unknown Jira assignee MUST NOT clear Jira's assignee!
        conn_u = sc._connect_ui_cache_db()
        try:
            conn_u.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(conn_u, item_id=ext_item_id, priority="urgent", now_ms=since_ms + 4_000)
            conn_u.execute("UPDATE jira_issue_links SET pending_push = 1 WHERE item_id = ?", (ext_item_id,))
            conn_u.commit()
        finally:
            conn_u.close()
        assert jira_sync.push_item(ext_item_id)["ok"] is True
        assert state.issues[key_ext]["fields"]["assignee"]["accountId"] == "acc-collab-2"

        # Linking that unknown Jira user creates a project person AND immediately claims the ticket without externalAssignee!
        link_ext = asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid,
                    jiraAccountId="acc-collab-2",
                    jiraDisplayName="Release Reviewer",
                    jiraAvatarUrl="https://avatar.example.com/reviewer.png",
                    personName="Release Reviewer",
                ),
                None,
            )
        )
        assert link_ext["ok"] is True
        rev_person_id = link_ext["personId"]
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (ext_item_id,)).fetchone()[0] == rev_person_id
            jmeta_after = jira_sync.load_jira_metadata_map_conn(conn_chk, [ext_item_id])[ext_item_id]
            assert "externalAssignee" not in jmeta_after
        finally:
            conn_chk.close()

        # 7. Concurrent assignee conflict: Lens reassigns to Maintainer while Jira reassigns to Operator.
        conn_cf = sc._connect_ui_cache_db()
        try:
            conn_cf.execute("BEGIN IMMEDIATE")
            jira_sync._apply_local_item_fields_conn(
                conn_cf, item_id=ext_item_id, set_owner=True, owner=maint_id, now_ms=since_ms + 6_000
            )
            conn_cf.commit()
        finally:
            conn_cf.close()
        state.issues[key_ext]["fields"]["assignee"] = {
            "accountId": "acc-operator-1",
            "displayName": "Operator Demo",
        }
        state.issues[key_ext]["fields"]["updated"] = "2026-12-28T10:15:00.000+0000"
        assert jira_sync.poll_project(pid)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            jmeta_cf = jira_sync.load_jira_metadata_map_conn(conn_chk, [ext_item_id])[ext_item_id]
            assert jmeta_cf["syncState"] == "error"
            assert "assignee" in jmeta_cf["conflict"]["fields"]
            assert jmeta_cf["conflict"]["fields"]["assignee"]["local"] == "Windows Maintainer"
            assert jmeta_cf["conflict"]["fields"]["assignee"]["remote"] == "You"
            # Neither side was silently overwritten.
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (ext_item_id,)).fetchone()[0] == maint_id
        finally:
            conn_chk.close()

        # Resolve conflict choosing "local" -> pushes Maintainer to Jira!
        res_loc = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=ext_item_id, choices={"assignee": "local"}), None)
        )
        assert res_loc["ok"] is True and res_loc["pushed"] is True
        assert state.issues[key_ext]["fields"]["assignee"]["accountId"] == "acc-collab-1"

        # 8. Unlink removes ONLY the Jira link: person stays in project_people and ticket keeps owner here!
        unlink_res = asyncio.run(
            svc.jira_link_person(_AnyArgs(projectId=pid, personId=maint_id, jiraAccountId=""), None)
        )
        assert unlink_res["ok"] is True
        maint_view = next(p for p in unlink_res["people"] if p["personId"] == maint_id)
        assert maint_view["jiraLinked"] is False
        assert maint_view["name"] == "Windows Maintainer"
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (ext_item_id,)).fetchone()[0] == maint_id
        finally:
            conn_chk.close()
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_jira_assignee_unknown_payloads_stale_link_conflicts_and_foreign_people(
    isolated_board_env: Path,
) -> None:
    """Verify omitted/malformed vs explicit-null assignee handling, link-change conflict revalidation,
    unmapped-person local resolution safety, and foreign project person rejection."""
    tok = "FAKE-jira-test-token-assignee-guards"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid_a = "proj-guard-a"
    pid_b = "proj-guard-b"
    _seed_test_projects(pid_a, pid_b)

    try:
        cid = asyncio.run(
            svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None)
        )["connectionId"]
        assert asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid_a, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )["ok"] is True

        # Link two project people in project A.
        p1_res = asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid_a,
                    personName="Maintainer One",
                    jiraAccountId="acc-collab-1",
                    jiraDisplayName="Collaborator Demo",
                ),
                None,
            )
        )
        p1_id = p1_res["personId"]
        p2_res = asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid_a,
                    personName="Maintainer Two",
                    jiraAccountId="acc-operator-1",
                    jiraDisplayName="Operator Demo",
                ),
                None,
            )
        )
        p2_id = p2_res["personId"]

        # Foreign p_* person ID from project A must be rejected on project B (and accepted on project A).
        from lens.domains.projects import action_items as proj_action_items

        conn_perm = sc._connect_ui_cache_db()
        try:
            with pytest.raises(ValueError, match="does not belong to project"):
                proj_action_items._resolve_assignee_in_tx(
                    conn_perm, p1_id, project_id=pid_b, snapshot=None
                )
            with pytest.raises(ValueError, match="Unknown project person"):
                proj_action_items._resolve_assignee_in_tx(
                    conn_perm, p1_id, project_id=None, snapshot=None
                )
            assert proj_action_items._resolve_assignee_in_tx(
                conn_perm, p1_id, project_id=pid_a, snapshot=None
            ) == (p1_id, "user")
        finally:
            conn_perm.close()

        # Create synced ticket owned by p1_id in project A.
        created = board_store.create_item(
            item_type="ticket",
            title="Guard synced owner",
            project_id=pid_a,
            owner=p1_id,
            actor="operator",
        )
        item_id = created["id"]
        assert jira_sync.push_item(item_id)["ok"] is True
        issue_key = next(iter(state.issues.keys()))
        assert state.issues[issue_key]["fields"]["assignee"]["accountId"] == "acc-collab-1"

        # 1a. Poll with omitted 'assignee' key preserves local owner & stored remote account.
        state.issues[issue_key]["fields"].pop("assignee", None)
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:00:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == p1_id
            lrow = conn_chk.execute(
                "SELECT remote_assignee_account_id, base_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert (lrow[0], lrow[1]) == ("acc-collab-1", "acc-collab-1")
        finally:
            conn_chk.close()

        # 1b. Poll with malformed 'assignee' (missing/non-string/oversized accountId & non-dict) preserves owner & remote account.
        from lens.domains.board.jira_format import normalize_jira_assignable_user, parse_jira_assignee_field

        nested_bad_account_ids: list[Any] = [12345, True, False, {"nested": "acc"}, ["acc-list"], "x" * 129, "   "]
        for bad_aid in nested_bad_account_ids:
            assert parse_jira_assignee_field({"assignee": {"accountId": bad_aid, "displayName": "Bad"}}) == (
                "malformed",
                None,
            )
            assert normalize_jira_assignable_user({"accountId": bad_aid, "displayName": "Bad", "active": True}) is None

        bad_assignee_payloads: list[tuple[Any, str]] = [
            ({"displayName": "No Account Id"}, "2026-12-28T11:01:00.000+0000"),
            ("not-a-dict", "2026-12-28T11:02:00.000+0000"),
            ({"accountId": 98765, "displayName": "Numeric Id"}, "2026-12-28T11:02:10.000+0000"),
            ({"accountId": True, "displayName": "Bool Id"}, "2026-12-28T11:02:20.000+0000"),
            ({"accountId": {"id": "nested"}, "displayName": "Dict Id"}, "2026-12-28T11:02:30.000+0000"),
            ({"accountId": ["acc-1"], "displayName": "List Id"}, "2026-12-28T11:02:40.000+0000"),
            ({"accountId": "a" * 129, "displayName": "Long Id"}, "2026-12-28T11:02:50.000+0000"),
        ]
        for bad_val, stamp in bad_assignee_payloads:
            state.issues[issue_key]["fields"]["assignee"] = bad_val
            state.issues[issue_key]["fields"]["updated"] = stamp
            assert jira_sync.poll_project(pid_a)["ok"] is True
            conn_chk = sc._connect_ui_cache_db()
            try:
                assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == p1_id
                lrow = conn_chk.execute(
                    "SELECT remote_assignee_account_id, base_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                    (item_id,),
                ).fetchone()
                assert (lrow[0], lrow[1]) == ("acc-collab-1", "acc-collab-1")
            finally:
                conn_chk.close()

        # 1c. Preflight GET during push with omitted 'assignee' preserves owner & remote account.
        state.issues[issue_key]["fields"].pop("assignee", None)
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:03:00.000+0000"
        board_store.update_item(item_id, title="Guard synced owner updated", actor="operator")
        assert jira_sync.push_item(item_id)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == p1_id
            assert conn_chk.execute(
                "SELECT remote_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()[0] == "acc-collab-1"
        finally:
            conn_chk.close()

        # 1d. Explicit null 'assignee' on poll DOES clear the synced person owner.
        state.issues[issue_key]["fields"]["assignee"] = None
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:04:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == ""
            assert conn_chk.execute(
                "SELECT remote_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()[0] == ""
        finally:
            conn_chk.close()

        # Re-establish synced p1_id <-> acc-collab-1, then create an assignee conflict (local=p1_id, remote=p2_id).
        board_store.update_item(item_id, owner=p1_id, actor="operator")
        assert jira_sync.push_item(item_id)["ok"] is True
        assert state.issues[issue_key]["fields"]["assignee"]["accountId"] == "acc-collab-1"

        # Seed a second synced ticket to test conflict refresh with omitted assignee & link-change invalidation.
        conn_cf = sc._connect_ui_cache_db()
        try:
            conn_cf.execute("BEGIN IMMEDIATE")
            conn_cf.execute(
                "UPDATE jira_issue_links SET base_owner = '', base_assignee_account_id = '' WHERE item_id = ?",
                (item_id,),
            )
            conn_cf.commit()
        finally:
            conn_cf.close()
        state.issues[issue_key]["fields"]["assignee"] = {
            "accountId": "acc-operator-1",
            "displayName": "Operator Demo",
        }
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:05:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        # 1d-ii. Repeated partial polls (omitted & malformed assignee) with an unresolved assignee conflict
        # MUST preserve the existing assignee conflict both when no other conflict arises AND when a second conflict arises.
        state.issues[issue_key]["fields"]["summary"] = "Remote clean title while assignee omitted"
        state.issues[issue_key]["fields"].pop("assignee", None)
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:05:10.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT title FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == "Remote clean title while assignee omitted"
            lrow = conn_chk.execute(
                "SELECT sync_state, conflict_json, remote_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert lrow[0] == "error"
            assert lrow[2] == "acc-operator-1"
            cf = json.loads(lrow[1])
            assert "assignee" in cf["fields"]
            assert cf["fields"]["assignee"]["remoteAccountId"] == "acc-operator-1"
            assert "title" not in cf["fields"]
        finally:
            conn_chk.close()

        # Second repeated partial poll with malformed nested accountId still preserves the assignee conflict.
        state.issues[issue_key]["fields"]["summary"] = "Remote clean title second partial poll"
        state.issues[issue_key]["fields"]["assignee"] = {"accountId": {"bad": 1}, "displayName": "Broken"}
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:05:20.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT title FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == "Remote clean title second partial poll"
            lrow = conn_chk.execute(
                "SELECT sync_state, conflict_json, remote_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert lrow[0] == "error"
            assert lrow[2] == "acc-operator-1"
            assert "assignee" in json.loads(lrow[1])["fields"]
        finally:
            conn_chk.close()

        # Partial poll with omitted assignee when a SECOND conflict (title) also arises MUST preserve assignee AND include title.
        board_store.update_item(item_id, title="Local conflicting title", actor="operator")
        state.issues[issue_key]["fields"]["summary"] = "Remote conflicting title"
        state.issues[issue_key]["fields"].pop("assignee", None)
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:05:30.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            lrow = conn_chk.execute(
                "SELECT sync_state, conflict_json, remote_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert lrow[0] == "error"
            assert lrow[2] == "acc-operator-1"
            cf = json.loads(lrow[1])
            assert set(cf["fields"].keys()) == {"assignee", "title"}
            assert cf["fields"]["assignee"]["remoteAccountId"] == "acc-operator-1"
            assert cf["fields"]["title"] == {
                "local": "Local conflicting title",
                "remote": "Remote conflicting title",
            }
        finally:
            conn_chk.close()

        # Restore clean single-field assignee conflict for 1e below.
        board_store.update_item(item_id, title="Guard synced owner updated", actor="operator")
        state.issues[issue_key]["fields"]["summary"] = "Guard synced owner updated"
        state.issues[issue_key]["fields"]["assignee"] = {
            "accountId": "acc-operator-1",
            "displayName": "Operator Demo",
        }
        conn_cf = sc._connect_ui_cache_db()
        try:
            conn_cf.execute("BEGIN IMMEDIATE")
            conn_cf.execute(
                "UPDATE jira_issue_links SET conflict_json = '', pending_push = 0, base_title = 'Guard synced owner updated', base_owner = '', base_assignee_account_id = '' WHERE item_id = ?",
                (item_id,),
            )
            conn_cf.commit()
        finally:
            conn_cf.close()
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:05:40.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        # 1e. Conflict refresh when live Jira GET omits 'assignee' preserves stored remote account.
        board_store.update_item(item_id, title="Local title moved", actor="operator")
        state.issues[issue_key]["fields"]["summary"] = "Remote title moved"
        state.issues[issue_key]["fields"].pop("assignee", None)
        res_omitted_cf = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices={"assignee": "local"}), None)
        )
        assert res_omitted_cf["ok"] is False
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute(
                "SELECT remote_assignee_account_id FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()[0] == "acc-operator-1"
        finally:
            conn_chk.close()

        # Restore live assignee and clean single-field conflict (local=p1_id, remote=p2_id).
        board_store.update_item(item_id, title="Guard synced owner updated", actor="operator")
        state.issues[issue_key]["fields"]["summary"] = "Guard synced owner updated"
        state.issues[issue_key]["fields"]["assignee"] = {
            "accountId": "acc-operator-1",
            "displayName": "Operator Demo",
        }
        conn_cf = sc._connect_ui_cache_db()
        try:
            conn_cf.execute("BEGIN IMMEDIATE")
            conn_cf.execute(
                "UPDATE jira_issue_links SET conflict_json = '', pending_push = 0, base_owner = '', base_assignee_account_id = '' WHERE item_id = ?",
                (item_id,),
            )
            conn_cf.commit()
        finally:
            conn_cf.close()
        state.issues[issue_key]["fields"]["updated"] = "2026-12-28T11:06:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True

        # 2a. Unlink local person p1_id before choosing 'local': must detect stale conflict and NEVER clear Jira assignee to null.
        assert asyncio.run(
            svc.jira_link_person(_AnyArgs(projectId=pid_a, personId=p1_id, jiraAccountId=""), None)
        )["ok"] is True
        put_count_before = len([r for r in state.requests if r[0] == "PUT" and f"/issue/{issue_key}" in r[1]])
        res_stale_local = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices={"assignee": "local"}), None)
        )
        assert res_stale_local["ok"] is False
        assert len([r for r in state.requests if r[0] == "PUT" and f"/issue/{issue_key}" in r[1]]) == put_count_before

        # Resolving the refreshed conflict as 'local' for the now-unmapped person must NOT send assignee=null to Jira.
        res_unmapped_local = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices={"assignee": "local"}), None)
        )
        assert res_unmapped_local["ok"] is True
        assert state.issues[issue_key]["fields"]["assignee"]["accountId"] == "acc-operator-1"

        # 2b. Re-link p1_id, recreate conflict (local=p1_id, remote=p2_id), unlink remote p2_id before choosing 'remote':
        # must detect stale conflict, refresh remoteOwnerId to '', and second 'remote' pick must NOT assign unlinked p2_id.
        assert asyncio.run(
            svc.jira_link_person(
                _AnyArgs(
                    projectId=pid_a,
                    personId=p1_id,
                    jiraAccountId="acc-collab-1",
                    jiraDisplayName="Collaborator Demo",
                ),
                None,
            )
        )["ok"] is True
        conn_cf = sc._connect_ui_cache_db()
        try:
            conn_cf.execute("BEGIN IMMEDIATE")
            conn_cf.execute(
                "UPDATE jira_issue_links SET conflict_json = '', pending_push = 0, base_owner = '', base_assignee_account_id = '' WHERE item_id = ?",
                (item_id,),
            )
            conn_cf.commit()
        finally:
            conn_cf.close()
        state.issues[issue_key]["fields"]["updated"] = "2026-12-29T11:07:00.000+0000"
        assert jira_sync.poll_project(pid_a)["ok"] is True
        conn_pre = sc._connect_ui_cache_db()
        try:
            cf_pre = json.loads(
                conn_pre.execute(
                    "SELECT conflict_json FROM jira_issue_links WHERE item_id = ?",
                    (item_id,),
                ).fetchone()[0]
            )
            assert cf_pre["fields"]["assignee"]["remoteOwnerId"] == p2_id
        finally:
            conn_pre.close()

        assert asyncio.run(
            svc.jira_link_person(_AnyArgs(projectId=pid_a, personId=p2_id, jiraAccountId=""), None)
        )["ok"] is True
        res_stale_remote = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices={"assignee": "remote"}), None)
        )
        assert res_stale_remote["ok"] is False
        conn_chk = sc._connect_ui_cache_db()
        try:
            refreshed_cf = json.loads(
                conn_chk.execute(
                    "SELECT conflict_json FROM jira_issue_links WHERE item_id = ?",
                    (item_id,),
                ).fetchone()[0]
            )
            assert refreshed_cf["fields"]["assignee"]["remoteOwnerId"] == ""
            assert "(from Jira)" in refreshed_cf["fields"]["assignee"]["remote"]
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == p1_id
        finally:
            conn_chk.close()

        # Second resolve after seeing refreshed conflict clears local owner to '' instead of stale p2_id.
        res_unlinked_remote = asyncio.run(
            svc.jira_resolve_conflict(_AnyArgs(itemId=item_id, choices={"assignee": "remote"}), None)
        )
        assert res_unlinked_remote["ok"] is True
        conn_chk = sc._connect_ui_cache_db()
        try:
            assert conn_chk.execute("SELECT owner FROM board_items WHERE id = ?", (item_id,)).fetchone()[0] == ""
        finally:
            conn_chk.close()
    finally:
        server.shutdown()


@pytest.mark.loopback
def test_existing_pre_assignee_board_db_migrates_missing_columns_and_tables_on_poll(
    isolated_board_env: Path,
) -> None:
    """Existing board DBs with board_jira_inbound_sync='1' must not short-circuit schema migration."""
    tok = "FAKE-jira-test-token-pre-assignee-upgrade"
    state = MockJiraState(valid_email="operator@example.com", valid_token=tok)
    server, base_url = _start_mock_jira(state)
    svc = BoardService()
    pid = "proj-pre-assignee-upgrade"
    _seed_test_projects(pid)

    try:
        cid = asyncio.run(
            svc.jira_connect(_AnyArgs(siteUrl=base_url, email="operator@example.com", token=tok), None)
        )["connectionId"]
        assert asyncio.run(
            svc.jira_link_project(
                _AnyArgs(projectId=pid, connectionId=cid, jiraProjectKey="DEMO", inboundEnabled=True),
                None,
            )
        )["ok"] is True

        created = board_store.create_item(
            item_type="ticket",
            title="Pre-upgrade synced ticket",
            description="Created before Jira person-assignee columns existed",
            status="todo",
            project_id=pid,
            actor="operator",
        )
        item_id = created["id"]
        assert jira_sync.push_item(item_id)["ok"] is True

        # Downgrade the DB in-place to the exact pre-assignee schema while keeping all earlier
        # board_meta keys set to '1' (including board_jira_inbound_sync='1') and existing link data.
        from lens.stores import board_schema, scaffold_cache as sc

        conn = sc._connect_ui_cache_db()
        try:
            existing_row = conn.execute(
                """
                SELECT item_id, project_id, connection_id, issue_key, issue_id, issue_url,
                       sync_state, pending_push, remote_status, remote_status_id, remote_updated,
                       remote_title, remote_description_md, remote_description_adf_hash,
                       remote_description_lossy, remote_priority, base_title, base_description,
                       base_priority, conflict_json, external_reporter_json,
                       last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms
                FROM jira_issue_links WHERE item_id = ?
                """,
                (item_id,),
            ).fetchone()
            assert existing_row is not None
            issue_key = str(existing_row[3])

            conn.execute("BEGIN IMMEDIATE")
            conn.execute("DROP TABLE project_people")
            conn.execute("DROP TABLE jira_person_links")
            conn.execute("DROP TABLE jira_issue_links")
            conn.execute(
                """
                CREATE TABLE jira_issue_links (
                    item_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL DEFAULT '',
                    connection_id TEXT NOT NULL DEFAULT '',
                    issue_key TEXT NOT NULL DEFAULT '',
                    issue_id TEXT NOT NULL DEFAULT '',
                    issue_url TEXT NOT NULL DEFAULT '',
                    sync_state TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('synced', 'pending', 'error')),
                    pending_push INTEGER NOT NULL DEFAULT 0 CHECK (pending_push IN (0, 1)),
                    remote_status TEXT NOT NULL DEFAULT '',
                    remote_status_id TEXT NOT NULL DEFAULT '',
                    remote_updated TEXT NOT NULL DEFAULT '',
                    remote_title TEXT NOT NULL DEFAULT '',
                    remote_description_md TEXT NOT NULL DEFAULT '',
                    remote_description_adf_hash TEXT NOT NULL DEFAULT '',
                    remote_description_lossy INTEGER NOT NULL DEFAULT 0 CHECK (remote_description_lossy IN (0, 1)),
                    remote_priority TEXT NOT NULL DEFAULT '',
                    base_title TEXT NOT NULL DEFAULT '',
                    base_description TEXT NOT NULL DEFAULT '',
                    base_priority TEXT NOT NULL DEFAULT '',
                    conflict_json TEXT NOT NULL DEFAULT '',
                    external_reporter_json TEXT NOT NULL DEFAULT '',
                    last_synced_at_ms INTEGER,
                    last_pushed_hash TEXT NOT NULL DEFAULT '',
                    last_error TEXT,
                    updated_at_ms INTEGER NOT NULL
                )
                """
            )
            conn.execute(
                """
                INSERT INTO jira_issue_links (
                    item_id, project_id, connection_id, issue_key, issue_id, issue_url,
                    sync_state, pending_push, remote_status, remote_status_id, remote_updated,
                    remote_title, remote_description_md, remote_description_adf_hash,
                    remote_description_lossy, remote_priority, base_title, base_description,
                    base_priority, conflict_json, external_reporter_json,
                    last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                existing_row,
            )
            conn.execute("DELETE FROM board_meta WHERE key = 'board_jira_person_assignee'")
            conn.commit()
            # Pre-seed both schema caches with the downgraded DB's schema_version to prove
            # neither cache short-circuits when board_jira_person_assignee is absent.
            downgraded_sv = int(conn.execute("PRAGMA schema_version").fetchone()[0])
            file_key = board_schema._conn_file_key(conn)
            if file_key is not None:
                with board_schema._BOARD_SCHEMA_CACHE_LOCK:
                    board_schema._BOARD_SCHEMA_READY[file_key] = downgraded_sv
            sc_key = sc._ui_cache_file_key(sc.UI_CACHE_DB_PATH)
            if sc_key is not None:
                with sc._UI_CACHE_SCHEMA_LOCK:
                    sc._UI_CACHE_INITIALIZED[sc_key] = (downgraded_sv, sc._ui_cache_schema_fingerprint())
        finally:
            conn.close()

        # Simulate Jira poll running against the pre-upgrade DB: must auto-migrate without
        # "no such column: remote_assignee_account_id" and sync the remote assignee.
        state.issues[issue_key]["fields"]["assignee"] = {
            "accountId": "acc-collab-1",
            "displayName": "Collaborator Demo",
        }
        state.issues[issue_key]["fields"]["updated"] = "2026-12-29T12:15:00.000+0000"
        poll_res = jira_sync.poll_project(pid)
        assert poll_res["ok"] is True

        conn_after = sc._connect_ui_cache_db()
        try:
            cols = {row[1] for row in conn_after.execute("PRAGMA table_info(jira_issue_links)").fetchall()}
            assert {
                "remote_assignee_account_id",
                "remote_assignee_name",
                "remote_assignee_avatar_url",
                "base_assignee_account_id",
                "base_owner",
            }.issubset(cols)
            assert board_schema._table_exists(conn_after, "project_people")
            assert board_schema._table_exists(conn_after, "jira_person_links")
            meta_val = conn_after.execute(
                "SELECT value FROM board_meta WHERE key = 'board_jira_person_assignee'"
            ).fetchone()
            assert meta_val is not None and str(meta_val[0]) == "1"
            link_row = conn_after.execute(
                "SELECT issue_key, remote_assignee_account_id, remote_assignee_name FROM jira_issue_links WHERE item_id = ?",
                (item_id,),
            ).fetchone()
            assert link_row == (issue_key, "acc-collab-1", "Collaborator Demo")
        finally:
            conn_after.close()

        people_view = jira_sync.list_project_people(pid)
        assert people_view["ok"] is True
    finally:
        server.shutdown()
