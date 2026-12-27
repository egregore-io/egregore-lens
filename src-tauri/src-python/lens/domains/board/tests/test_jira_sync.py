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
        self.workflow_statuses: list[tuple[str, str, str]] = [
            ("11", "To Do", "new"),
            ("21", "In Progress", "indeterminate"),
            ("31", "In Review", "indeterminate"),
            ("41", "Done", "done"),
            ("51", "Cancelled", "done"),
        ]
        self._lock = threading.RLock()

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
                    self._send_json(200, {
                        "accountId": "acc-operator-1",
                        "displayName": state.account_name,
                        "emailAddress": state.valid_email,
                    })
                    return

                if method == "GET" and path == "/rest/api/3/project/search":
                    self._send_json(200, {"values": list(state.projects)})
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

                if method == "POST" and path == "/rest/api/3/issue":
                    fields = (body or {}).get("fields") or {}
                    pkey = str((fields.get("project") or {}).get("key") or "DEMO")
                    key = f"{pkey}-{state.next_issue_num}"
                    iid = str(10000 + state.next_issue_num)
                    state.next_issue_num += 1
                    init_tid, init_name, init_cat = state.workflow_statuses[0]
                    issue = {
                        "id": iid,
                        "key": key,
                        "fields": {
                            "summary": fields.get("summary", ""),
                            "description": fields.get("description"),
                            "priority": fields.get("priority", {"name": "Medium"}),
                            "labels": list(fields.get("labels") or []),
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
                    self._send_json(200, {"issues": list(state.issues.values())})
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
        "board.jira_list_statuses",
        "board.jira_set_project",
        "board.jira_set_status_mapping",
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
    p = cli.parser()
    args = p.parse_args([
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

    args_sp = p.parse_args(["projects", "jira", "set-project", "DEMO", "--project", "Demo"])
    asyncio.run(cli.execute(args_sp, FakeClient(), io.StringIO("")))
    sp_call = next(c for c in calls if c[0] == "board.jira_set_project")
    assert sp_call[1]["projectId"] == "proj-1"
    assert sp_call[1]["projectKey"] == "DEMO"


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
