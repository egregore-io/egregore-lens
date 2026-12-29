"""Tests for Lens MCP Hub Slice 2B dynamic provider registration and invocation."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import httpx
import pytest

from lens.plugin.loader import load_bundled_plugins
from lens.plugin.mcp_hub_provider import (
    McpHubProviderHost,
    build_hub_tool_spec,
    caller_from_hub_payload,
    discover_hub,
    execute_hub_invocation,
    resolve_hub_state_dir,
    start_mcp_hub_providers,
    stop_mcp_hub_providers,
    validate_loopback_http_url,
)
from lens.plugin.tool_permissions import PluginToolPermissionStore
from lens.plugin.tools import PluginToolRegistry


class FakeAppHandle:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []

    def emit(self, event: str, payload: Any) -> None:
        self.events.append((event, payload))


async def _create_project(app_handle: Any) -> str:
    """Tickets are only accepted for a project that exists, so make one."""
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas.projects import CreateProjectArgs

    return (await create_project_impl(CreateProjectArgs(name="Hub tickets"), app_handle)).id


def _declared_tool_count() -> int:
    manifest = Path(__file__).resolve().parents[5] / "plugins/lens.action-board/lens-plugin.json"
    return len(json.loads(manifest.read_text(encoding="utf-8"))["contributes"]["agentTools"])


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Isolate Action Board SQLite, comments store, and plugin tool permissions DB."""
    import lens.domains.comments.threads as comments_threads
    import lens.domains.projects.action_items as action_items_mod
    import lens.stores.scaffold_cache as sc

    db_path = tmp_path / "ui_cache.sqlite3"
    data_home = tmp_path / "lens-data"
    data_home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("LENS_DATA_HOME", str(data_home))
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(action_items_mod, "_ACTION_BOARD_READY_PATH", None, raising=False)
    with sc._connect_ui_cache_db() as conn:
        from lens.stores.action_board_schema import ensure_action_board_schema
        from lens.stores.comment_threads_schema import ensure_comment_threads_schema

        ensure_action_board_schema(conn)
        ensure_comment_threads_schema(conn)
        conn.commit()
    monkeypatch.setattr(comments_threads, "_COMMENTS_READY_PATH", None, raising=False)
    return tmp_path


@pytest.fixture()
def action_board_registry(isolated_env: Path) -> PluginToolRegistry:
    """Load the real bundled lens.action-board plugin into an isolated PluginToolRegistry."""
    perm_store = PluginToolPermissionStore(isolated_env / "permissions.sqlite3")
    registry = PluginToolRegistry(permission_store=perm_store)
    plugins_dir = Path(__file__).resolve().parents[5] / "plugins"
    action_board_dir = plugins_dir / "lens.action-board"
    assert action_board_dir.is_dir(), f"missing {action_board_dir}"

    staging = isolated_env / "bundled-plugins"
    staging.mkdir()
    (staging / "lens.action-board").symlink_to(action_board_dir)

    loaded = load_bundled_plugins(staging, tool_registry=registry)
    rec = loaded.get("lens.action-board")
    assert rec is not None and rec.ok, f"lens.action-board failed to load: {rec.error if rec else 'missing'}"
    try:
        yield registry
    finally:
        perm_store.close()


def _write_hub_state(
    state_dir: Path,
    *,
    admin_base_url: str = "http://127.0.0.1:4102",
    admin_token: str = "adm_secret_token_1",
    ready: bool = True,
    pid: int = 12345,
) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "admin.token").write_text(admin_token + "\n", encoding="utf-8")
    (state_dir / "hub.json").write_text(
        json.dumps(
            {
                "pid": pid,
                "node": "local",
                "brokerMode": "live",
                "ready": ready,
                "bindAddr": admin_base_url.removeprefix("http://"),
                "mcpUrl": f"{admin_base_url}/mcp",
                "adminBaseUrl": admin_base_url,
                "adminTokenPath": str(state_dir / "admin.token"),
            }
        ),
        encoding="utf-8",
    )


def _verified_caller(
    *,
    agent_id: str = "a_nel_1",
    session_id: str = "s_nel_1",
    name: str = "nel",
    project: str = "default",
    role: str = "builder",
    origin: str = "local",
    node: str = "local",
) -> dict[str, Any]:
    return {
        "agentId": agent_id,
        "sessionId": session_id,
        "incarnationId": "inc_1",
        "name": name,
        "project": project,
        "role": role,
        "origin": origin,
        "node": node,
    }


class FakeMcpHub:
    """In-process Slice 2B control-plane server for deterministic httpx.MockTransport tests."""

    def __init__(self, *, base_url: str = "http://127.0.0.1:4102", admin_token: str = "adm_secret_token_1") -> None:
        self.base_url = base_url.rstrip("/")
        self.admin_token = admin_token
        self.reg_counter = 0
        self.providers: dict[str, dict[str, Any]] = {}
        self.register_calls: list[dict[str, Any]] = []
        self.catalog_updates: list[dict[str, Any]] = []
        self.heartbeats: list[dict[str, Any]] = []
        self.unregisters: list[dict[str, Any]] = []
        self.submitted_results: dict[str, dict[str, Any]] = {}
        self.poll_queues: dict[str, asyncio.Queue[dict[str, Any] | None]] = {}
        self.result_events: dict[str, asyncio.Event] = {}
        self.result_started_events: dict[str, asyncio.Event] = {}
        self.result_release_events: dict[str, asyncio.Event] = {}
        self.expired_result_ids: set[str] = set()
        self.poll_status_override: dict[str, int] = {}
        self.offline = False

    def enqueue_invocation(self, provider_id: str, payload: dict[str, Any] | None) -> asyncio.Event:
        q = self.poll_queues.setdefault(provider_id, asyncio.Queue())
        evt = asyncio.Event()
        if payload is not None:
            self.result_events[payload["requestId"]] = evt
        q.put_nowait(payload)
        return evt

    def reset_for_restart(self, *, base_url: str, admin_token: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.admin_token = admin_token
        self.providers.clear()
        self.poll_queues.clear()

    def _bearer(self, request: httpx.Request) -> str | None:
        raw = request.headers.get("authorization", "")
        if raw.startswith("Bearer "):
            return raw[7:].strip()
        return None

    async def handle(self, request: httpx.Request) -> httpx.Response:
        if self.offline:
            raise httpx.ConnectError("hub offline", request=request)

        url = str(request.url)
        if not url.startswith(self.base_url):
            return httpx.Response(401, json={"error": "wrong hub instance"})

        path = request.url.path
        method = request.method
        token = self._bearer(request)

        if method == "POST" and path == "/providers/register":
            if token != self.admin_token:
                return httpx.Response(403, json={"error": "invalid admin bearer token"})
            body = json.loads(request.content.decode("utf-8"))
            self.register_calls.append(body)
            pid = body["providerId"]
            self.reg_counter += 1
            reg_id = f"reg_{self.reg_counter}"
            prov_token = f"nxprov_tok_{self.reg_counter}"
            self.providers[pid] = {
                "providerId": pid,
                "displayName": body["displayName"],
                "version": body.get("version"),
                "invoke": body["invoke"],
                "tools": body["tools"],
                "registrationId": reg_id,
                "providerToken": prov_token,
                "leaseTtlSec": body.get("leaseTtlSec", 30),
            }
            self.poll_queues.setdefault(pid, asyncio.Queue())
            return httpx.Response(
                200,
                json={
                    "providerId": pid,
                    "registrationId": reg_id,
                    "providerToken": prov_token,
                    "leaseExpiresAtMs": 9_999_999_999_999,
                    "toolCount": len(body["tools"]),
                },
            )

        parts = [p for p in path.split("/") if p]
        if len(parts) >= 2 and parts[0] == "providers":
            pid = parts[1]
            prov = self.providers.get(pid)
            if prov is None:
                status = 404 if token == self.admin_token else 401
                return httpx.Response(status, json={"error": "provider not found"})
            if token != prov["providerToken"] and token != self.admin_token:
                return httpx.Response(403, json={"error": "invalid provider token"})

            # DELETE /providers/:id?registrationId=...
            if method == "DELETE" and len(parts) == 2:
                req_reg = request.url.params.get("registrationId")
                if req_reg and req_reg != prov["registrationId"]:
                    return httpx.Response(409, json={"error": "stale registration"})
                self.providers.pop(pid, None)
                self.unregisters.append({"providerId": pid, "registrationId": req_reg})
                return httpx.Response(204)

            # PUT /providers/:id/catalog
            if method == "PUT" and len(parts) == 3 and parts[2] == "catalog":
                body = json.loads(request.content.decode("utf-8"))
                if body.get("registrationId") and body["registrationId"] != prov["registrationId"]:
                    return httpx.Response(409, json={"error": "stale registration"})
                prov["tools"] = body["tools"]
                self.catalog_updates.append({"providerId": pid, **body})
                return httpx.Response(
                    200,
                    json={
                        "ok": True,
                        "providerId": pid,
                        "registrationId": prov["registrationId"],
                        "toolCount": len(body["tools"]),
                    },
                )

            # POST /providers/:id/heartbeat
            if method == "POST" and len(parts) == 3 and parts[2] == "heartbeat":
                body = json.loads(request.content.decode("utf-8")) if request.content else {}
                if body.get("registrationId") and body["registrationId"] != prov["registrationId"]:
                    return httpx.Response(409, json={"error": "stale registration"})
                self.heartbeats.append({"providerId": pid, **body})
                return httpx.Response(
                    200,
                    json={
                        "providerId": pid,
                        "registrationId": prov["registrationId"],
                        "leaseExpiresAtMs": 9_999_999_999_999,
                    },
                )

            # POST /providers/:id/invocations/poll
            if method == "POST" and len(parts) == 4 and parts[2] == "invocations" and parts[3] == "poll":
                override_status = self.poll_status_override.pop(pid, None)
                if override_status is not None:
                    return httpx.Response(override_status, json={"error": "poll registration closed"})
                body = json.loads(request.content.decode("utf-8")) if request.content else {}
                if body.get("registrationId") and body["registrationId"] != prov["registrationId"]:
                    return httpx.Response(409, json={"error": "stale registration"})
                q = self.poll_queues.setdefault(pid, asyncio.Queue())
                wait_sec = min(0.08, float(body.get("waitMs", 100)) / 1000.0)
                try:
                    item = await asyncio.wait_for(q.get(), timeout=wait_sec)
                except asyncio.TimeoutError:
                    return httpx.Response(204)
                if item is None:
                    return httpx.Response(204)
                return httpx.Response(200, json=item)

            # POST /providers/:id/invocations/:req_id/result
            if (
                method == "POST"
                and len(parts) == 5
                and parts[2] == "invocations"
                and parts[4] == "result"
            ):
                req_id = parts[3]
                body = json.loads(request.content.decode("utf-8"))
                started_evt = self.result_started_events.get(req_id)
                if started_evt is not None:
                    started_evt.set()
                release_evt = self.result_release_events.get(req_id)
                if release_evt is not None:
                    await release_evt.wait()
                if body.get("registrationId") and body["registrationId"] != prov["registrationId"]:
                    return httpx.Response(409, json={"error": "stale registration"})
                if req_id in self.expired_result_ids:
                    evt = self.result_events.get(req_id)
                    if evt is not None:
                        evt.set()
                    return httpx.Response(404, json={"error": f"unknown or expired invocation '{req_id}'"})
                self.submitted_results[req_id] = body
                evt = self.result_events.get(req_id)
                if evt is not None:
                    evt.set()
                return httpx.Response(200, json={"ok": True, "requestId": req_id})

        return httpx.Response(404, json={"error": f"unhandled route {method} {path}"})


# ---------------------------------------------------------------------------
# 1. Discovery & loopback URL security
# ---------------------------------------------------------------------------


def test_validate_loopback_http_url_strict() -> None:
    assert validate_loopback_http_url("http://127.0.0.1:4102/") == "http://127.0.0.1:4102"
    assert validate_loopback_http_url("http://localhost:4102") == "http://localhost:4102"
    assert validate_loopback_http_url("http://[::1]:4102/cb") == "http://[::1]:4102/cb"

    invalid = [
        "",
        "https://127.0.0.1:4102",
        "http://127.0.0.1",
        "http://127.0.0.1:0",
        "http://192.168.1.10:4102",
        "http://example.com:4102",
        "http://user@127.0.0.1:4102",
        "http://127.0.0.1:4102?x=1",
        "http://127.0.0.1:4102#frag",
        "http://127.0.0.1:4102\\evil",
        "http://127.0.0.1:4102\n",
    ]
    for bad in invalid:
        with pytest.raises(ValueError):
            validate_loopback_http_url(bad)


def test_resolve_hub_state_dir_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    explicit = tmp_path / "explicit"
    override = tmp_path / "override"
    nexus_home = tmp_path / "nexus-home"
    monkeypatch.setenv("LENS_MCP_HUB_STATE_DIR", str(override))
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))

    assert resolve_hub_state_dir(explicit) == explicit
    assert resolve_hub_state_dir() == override

    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR")
    assert resolve_hub_state_dir() == nexus_home / "mcp-hub"


def test_discover_hub_valid_and_rejections(tmp_path: Path) -> None:
    state_dir = tmp_path / "mcp-hub"
    assert discover_hub(state_dir) is None

    _write_hub_state(state_dir, ready=False)
    assert discover_hub(state_dir) is None

    _write_hub_state(state_dir, admin_base_url="http://192.168.1.50:4102", ready=True)
    assert discover_hub(state_dir) is None

    _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4102", admin_token="tok_ok_1", ready=True, pid=777)
    found = discover_hub(state_dir)
    assert found is not None
    assert found.admin_base_url == "http://127.0.0.1:4102"
    assert found.admin_token == "tok_ok_1"
    assert found.pid == 777

    # Symlinked admin.token MUST be rejected.
    secret_elsewhere = tmp_path / "elsewhere.token"
    secret_elsewhere.write_text("stolen_secret\n", encoding="utf-8")
    (state_dir / "admin.token").unlink()
    (state_dir / "admin.token").symlink_to(secret_elsewhere)
    assert discover_hub(state_dir) is None

    # Symlinked hub.json MUST be rejected.
    (state_dir / "admin.token").unlink()
    (state_dir / "admin.token").write_text("tok_ok_1\n", encoding="utf-8")
    other_hub = tmp_path / "other-hub.json"
    other_hub.write_text((state_dir / "hub.json").read_text(encoding="utf-8"), encoding="utf-8")
    (state_dir / "hub.json").unlink()
    (state_dir / "hub.json").symlink_to(other_hub)
    assert discover_hub(state_dir) is None

    # Symlinked state_dir MUST be rejected.
    real_dir = tmp_path / "real-hub"
    _write_hub_state(real_dir)
    linked_dir = tmp_path / "linked-hub"
    linked_dir.symlink_to(real_dir)
    assert discover_hub(linked_dir) is None


# ---------------------------------------------------------------------------
# 2. Caller security, bus-namespace isolation, and real Action Board execution
# ---------------------------------------------------------------------------


def test_caller_from_hub_payload_never_maps_bus_namespace_to_project_id() -> None:
    local = caller_from_hub_payload(_verified_caller(project="default", origin="local"))
    assert local is not None
    assert local.agent_id == "a_nel_1"
    assert local.name == "nel"
    assert local.session_id == "s_nel_1"
    assert local.role == "builder"
    assert local.origin == "local"
    assert local.project_id is None

    # Remote and missing/unknown origins fail closed as remote.
    remote = caller_from_hub_payload(_verified_caller(origin="remote"))
    assert remote is not None and remote.origin == "remote"

    unknown_origin = caller_from_hub_payload(_verified_caller(origin="lan"))
    assert unknown_origin is not None and unknown_origin.origin == "remote"

    missing_origin = _verified_caller()
    missing_origin.pop("origin")
    parsed_missing = caller_from_hub_payload(missing_origin)
    assert parsed_missing is not None and parsed_missing.origin == "remote"

    assert caller_from_hub_payload(None) is None
    assert caller_from_hub_payload({"name": "nel"}) is None


@pytest.mark.asyncio
async def test_execute_hub_invocation_real_action_board_and_security_controls(
    action_board_registry: PluginToolRegistry,
) -> None:
    app_handle = FakeAppHandle()
    project_id = await _create_project(app_handle)
    local_caller = _verified_caller(agent_id="a_nel_7", name="nel", project="default", origin="local")

    # 1. invariant: caller.project="default" MUST NOT put a ticket onto a "default" board.
    missing_proj = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="create_item",
        arguments={"title": "Must fail without explicit projectId"},
        raw_caller=local_caller,
        app_handle=app_handle,
    )
    assert missing_proj["error"]["code"] == "invalid_arguments"

    # 2. Explicit Lens projectId creates ticket with verified calling-agent attribution + UI event + audit.
    # B3: the UI event is the board lane's board.changed (it replaced the agui notice).
    from lens.bus import default_bus

    bus = default_bus()
    bus.set_delivery("sync")
    lane_events: list[Any] = []
    unsubscribe, _ack = bus.subscribe("lens.core", "lens.action-board/items", lane_events.append)
    created = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="create_item",
        arguments={"projectId": project_id, "title": "Wire dynamic hub provider"},
        raw_caller=local_caller,
        app_handle=app_handle,
    )
    assert "error" not in created
    assert created["isError"] is False
    item = created["structuredContent"]["item"]
    assert item["egregoreProjectId"] == project_id
    assert item["title"] == "Wire dynamic hub provider"
    assert item["origin"] == {"type": "agent", "id": "a_nel_7"}
    assert created["structuredContent"]["createdByAgentName"] == "nel"
    assert json.loads(created["content"][0]["text"])["item"]["id"] == item["id"]
    assert [e.type for e in lane_events] == ["board.changed", "item.created"]
    assert lane_events[0].payload == {"id": item["id"], "created": True}
    assert lane_events[1].payload["itemId"] == item["id"]
    assert lane_events[1].payload["title"] == "Wire dynamic hub provider"
    unsubscribe()

    # 3. Remote caller is refused fail-closed before handler runs and audited.
    remote_caller = _verified_caller(agent_id="a_remote_1", name="remote-bot", origin="remote")
    denied = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="list_items",
        arguments={"projectId": project_id},
        raw_caller=remote_caller,
        app_handle=app_handle,
    )
    assert denied["error"]["code"] == "permission_denied"
    audit = action_board_registry.permissions.list_audit(limit=10)
    assert any(
        row["agentId"] == "a_remote_1" and row["decision"] == "deny" and row["errorCode"] == "permission_denied"
        for row in audit
    )
    assert any(
        row["agentId"] == "a_nel_7" and row["toolName"] == "action_board__create_item" and row["ok"] is True
        for row in audit
    )

    # 4. Spoofed caller fields in arguments are rejected by strict schema and never override VerifiedCaller.
    spoofed = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="list_items",
        arguments={"projectId": project_id, "caller": {"agentId": "a_admin", "name": "admin"}},
        raw_caller=local_caller,
        app_handle=app_handle,
    )
    assert spoofed["error"]["code"] == "invalid_arguments"

    # 5. Missing tool returns unknown_tool; missing ticket returns MCP tool isError=True.
    unknown = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="no_such_tool",
        arguments={},
        raw_caller=local_caller,
        app_handle=app_handle,
    )
    assert unknown["error"]["code"] == "unknown_tool"

    not_found = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="get_item",
        arguments={"itemId": "T-999999"},
        raw_caller=local_caller,
        app_handle=app_handle,
    )
    assert not_found["isError"] is True
    assert json.loads(not_found["content"][0]["text"])["errorCode"] == "not_found"


# ---------------------------------------------------------------------------
# 3. Full pull lifecycle: register, heartbeat, poll/result, catalog swap,
#    hub restart recovery, and clean shutdown unregister
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pull_provider_full_lifecycle_against_mock_hub(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    project_id = await _create_project(FakeAppHandle())
    state_dir = tmp_path / "mcp-hub"
    _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4102", admin_token="adm_1", pid=1001)
    hub = FakeMcpHub(base_url="http://127.0.0.1:4102", admin_token="adm_1")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    app_handle = FakeAppHandle()

    host = McpHubProviderHost(
        action_board_registry,
        app_handle=app_handle,
        state_dir=state_dir,
        transport="pull",
        lease_ttl_sec=10,
        heartbeat_interval_sec=0.05,
        poll_wait_ms=100,
        initial_retry_sec=0.05,
        max_retry_sec=0.2,
        http_client=client,
    )
    try:
        host.start()

        # Wait for initial registration.
        for _ in range(50):
            if "action_board" in host.active_registrations:
                break
            await asyncio.sleep(0.02)

        assert "action_board" in host.active_registrations
        reg_id_1 = host.active_registrations["action_board"]
        assert len(hub.register_calls) == 1
        reg_body = hub.register_calls[0]
        assert reg_body["providerId"] == "action_board"
        assert reg_body["displayName"] == "Action Board"
        assert reg_body["version"] == "0.1.0"
        assert reg_body["invoke"] == {"transport": "pull"}
        tool_map = {t["id"]: t for t in reg_body["tools"]}
        assert len(tool_map) == _declared_tool_count()
        assert tool_map["list_items"]["effect"] == "read"
        assert tool_map["list_items"]["annotations"]["readOnlyHint"] is True
        assert tool_map["delete_item"]["effect"] == "destructive"
        assert tool_map["delete_item"]["annotations"]["destructiveHint"] is True
        assert "outputSchema" in tool_map["create_item"]

        # Wait for at least one heartbeat.
        for _ in range(50):
            if hub.heartbeats:
                break
            await asyncio.sleep(0.02)
        assert hub.heartbeats[0]["registrationId"] == reg_id_1

        # Enqueue an idle 204 followed by a real create_item invocation + list_items invocation.
        hub.enqueue_invocation("action_board", None)
        create_done = hub.enqueue_invocation(
            "action_board",
            {
                "requestId": "req_create_1",
                "providerId": "action_board",
                "registrationId": reg_id_1,
                "toolId": "create_item",
                "arguments": {"projectId": project_id, "title": "Pulled via MCP Hub"},
                "caller": _verified_caller(agent_id="a_builder", name="Builder", project="default", origin="local"),
                "timeoutMs": 15000,
            },
        )
        await asyncio.wait_for(create_done.wait(), timeout=2.0)
        create_res = hub.submitted_results["req_create_1"]
        assert create_res["registrationId"] == reg_id_1
        assert create_res["isError"] is False
        assert create_res["structuredContent"]["item"]["title"] == "Pulled via MCP Hub"
        assert create_res["structuredContent"]["item"]["origin"] == {"type": "agent", "id": "a_builder"}
        assert create_res["structuredContent"]["createdByAgentName"] == "Builder"

        # 404 on /invocations/:req/result (timed-out call on hub) MUST NOT drop registration.
        hub.expired_result_ids.add("req_expired_1")
        expired_done = hub.enqueue_invocation(
            "action_board",
            {
                "requestId": "req_expired_1",
                "providerId": "action_board",
                "registrationId": reg_id_1,
                "toolId": "list_items",
                "arguments": {"projectId": project_id},
                "caller": _verified_caller(),
                "timeoutMs": 15000,
            },
        )
        await asyncio.wait_for(expired_done.wait(), timeout=2.0)
        await asyncio.sleep(0.05)
        assert host.active_registrations.get("action_board") == reg_id_1

        # Disabling plugin unregisters provider; re-enabling registers it again.
        action_board_registry.set_plugin_enabled("lens.action-board", False)
        for _ in range(50):
            if "action_board" not in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        assert "action_board" not in host.active_registrations
        assert any(u["providerId"] == "action_board" and u["registrationId"] == reg_id_1 for u in hub.unregisters)

        action_board_registry.set_plugin_enabled("lens.action-board", True)
        for _ in range(50):
            if "action_board" in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        reg_id_2 = host.active_registrations["action_board"]
        assert reg_id_2 != reg_id_1

        # Simulate hub restart on a new port + new admin token + new pid.
        hub.reset_for_restart(base_url="http://127.0.0.1:4199", admin_token="adm_2")
        _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4199", admin_token="adm_2", pid=2002)
        for _ in range(80):
            if host.active_registrations.get("action_board") not in (None, reg_id_2):
                break
            await asyncio.sleep(0.02)
        reg_id_3 = host.active_registrations["action_board"]
        assert reg_id_3 != reg_id_2

        # Verify invocations work after restart recovery.
        list_done = hub.enqueue_invocation(
            "action_board",
            {
                "requestId": "req_list_after_restart",
                "providerId": "action_board",
                "registrationId": reg_id_3,
                "toolId": "list_items",
                "arguments": {"projectId": project_id},
                "caller": _verified_caller(),
                "timeoutMs": 15000,
            },
        )
        await asyncio.wait_for(list_done.wait(), timeout=2.0)
        list_res = hub.submitted_results["req_list_after_restart"]
        assert list_res["isError"] is False
        assert list_res["structuredContent"]["total"] == 1
    finally:
        await host.stop()
        await client.aclose()

    # Stop MUST cleanly send DELETE /providers/action_board.
    assert "action_board" not in hub.providers
    assert host.active_registrations == {}


@pytest.mark.asyncio
async def test_catalog_update_and_late_hub_startup(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "mcp-hub-late"
    hub = FakeMcpHub(base_url="http://127.0.0.1:4105", admin_token="adm_late")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    host = McpHubProviderHost(
        action_board_registry,
        state_dir=state_dir,
        lease_ttl_sec=10,
        heartbeat_interval_sec=0.5,
        poll_wait_ms=100,
        initial_retry_sec=0.05,
        max_retry_sec=0.1,
        http_client=client,
    )
    try:
        # Start while hub is absent — must not crash and must stay empty.
        host.start()
        await asyncio.sleep(0.08)
        assert host.active_registrations == {}

        # Hub comes online later -> supervisor discovers and registers.
        _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4105", admin_token="adm_late", pid=3003)
        for _ in range(60):
            if "action_board" in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        assert "action_board" in host.active_registrations
        reg_id = host.active_registrations["action_board"]

        # Mutate the registered tool catalog in place (e.g. plugin reload adds/changes a tool description)
        # and trigger registry list_changed -> PUT /providers/action_board/catalog.
        original_tool = action_board_registry._tools["action_board__list_items"]
        updated_tool = type(original_tool)(
            **{**original_tool.__dict__, "description": "Updated Action Board list description"}
        )
        action_board_registry._tools["action_board__list_items"] = updated_tool
        action_board_registry._notify_list_changed()

        for _ in range(60):
            if hub.catalog_updates:
                break
            await asyncio.sleep(0.02)
        assert len(hub.catalog_updates) == 1
        assert hub.catalog_updates[0]["registrationId"] == reg_id
        assert host.active_registrations["action_board"] == reg_id
        assert any(
            t["id"] == "list_items" and t["description"] == "Updated Action Board list description"
            for t in hub.providers["action_board"]["tools"]
        )
    finally:
        await host.stop()
        await client.aclose()


# ---------------------------------------------------------------------------
# 4. http_callback transport & auth verification + env opt-out
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_http_callback_transport_authentication_and_dispatch(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "mcp-hub-cb"
    _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4110", admin_token="adm_cb", pid=4004)
    hub = FakeMcpHub(base_url="http://127.0.0.1:4110", admin_token="adm_cb")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    host = McpHubProviderHost(
        action_board_registry,
        state_dir=state_dir,
        transport="http_callback",
        callback_url="http://127.0.0.1:49123/providers/action_board/invoke",
        lease_ttl_sec=10,
        heartbeat_interval_sec=5.0,
        http_client=client,
    )
    try:
        assert await host.reconcile_once() is True
        reg_body = hub.register_calls[0]
        assert reg_body["invoke"]["transport"] == "http_callback"
        assert reg_body["invoke"]["url"] == "http://127.0.0.1:49123/providers/action_board/invoke"
        cb_token = reg_body["invoke"]["bearerToken"]
        assert isinstance(cb_token, str) and len(cb_token) >= 32
        reg_id = host.active_registrations["action_board"]

        valid_payload = {
            "requestId": "req_cb_1",
            "providerId": "action_board",
            "registrationId": reg_id,
            "toolId": "list_items",
            "arguments": {},
            "caller": _verified_caller(),
            "timeoutMs": 15000,
        }

        status, _ = await host.handle_http_callback(
            provider_id="action_board",
            authorization_header=None,
            payload=valid_payload,
        )
        assert status == 401

        status, _ = await host.handle_http_callback(
            provider_id="action_board",
            authorization_header="Bearer wrong-token",
            payload=valid_payload,
        )
        assert status == 403

        status, _ = await host.handle_http_callback(
            provider_id="action_board",
            authorization_header=f"Bearer {cb_token}",
            payload={**valid_payload, "registrationId": "reg_stale"},
        )
        assert status == 409

        status, body = await host.handle_http_callback(
            provider_id="action_board",
            authorization_header=f"Bearer {cb_token}",
            payload=valid_payload,
        )
        assert status == 200
        assert body["registrationId"] == reg_id
        assert body["isError"] is False
        assert body["structuredContent"]["total"] == 0
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_env_disable_opt_out(monkeypatch: pytest.MonkeyPatch, action_board_registry: PluginToolRegistry) -> None:
    monkeypatch.setenv("LENS_DISABLE_MCP_HUB_PROVIDER", "1")
    try:
        host = await start_mcp_hub_providers(registry=action_board_registry)
        assert host is None
    finally:
        await stop_mcp_hub_providers()


def test_build_hub_tool_spec_matches_expected_fields(action_board_registry: PluginToolRegistry) -> None:
    catalogs = action_board_registry.provider_catalogs()
    assert list(catalogs) == ["action_board"]
    snap = catalogs["action_board"]
    assert snap.display_name == "Action Board"
    assert snap.version == "0.1.0"
    specs = [build_hub_tool_spec(t) for t in snap.tools]
    assert len(specs) == _declared_tool_count()
    for spec in specs:
        assert set(spec.keys()) <= {
            "id",
            "title",
            "description",
            "inputSchema",
            "outputSchema",
            "effect",
            "annotations",
            "resourceScope",
            "timeoutMs",
        }
        assert "__" not in spec["id"]
        assert spec["inputSchema"]["type"] == "object"


@pytest.mark.asyncio
async def test_hub_restart_same_port_same_admin_token_new_pid_reregisters(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    """Real nexus mcp-hub persists admin.token across restarts; new pid must still trigger re-register."""
    state_dir = tmp_path / "mcp-hub-pid"
    _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4102", admin_token="adm_persist", pid=5001)
    hub = FakeMcpHub(base_url="http://127.0.0.1:4102", admin_token="adm_persist")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    host = McpHubProviderHost(
        action_board_registry,
        state_dir=state_dir,
        transport="http_callback",
        callback_url="http://127.0.0.1:49124/cb",
        lease_ttl_sec=30,
        heartbeat_interval_sec=30.0,
        http_client=client,
    )
    try:
        assert await host.reconcile_once() is True
        reg_1 = host.active_registrations["action_board"]

        # Hub restarts on the same port and with the same persisted admin.token, wiping in-memory providers.
        hub.reset_for_restart(base_url="http://127.0.0.1:4102", admin_token="adm_persist")
        _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4102", admin_token="adm_persist", pid=5002)

        assert await host.reconcile_once() is True
        reg_2 = host.active_registrations["action_board"]
        assert reg_2 != reg_1
        assert "action_board" in hub.providers
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_concurrent_polled_invocations_both_complete(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    project_id = await _create_project(FakeAppHandle())
    state_dir = tmp_path / "mcp-hub-concurrent"
    _write_hub_state(state_dir, admin_base_url="http://127.0.0.1:4120", admin_token="adm_conc", pid=6001)
    hub = FakeMcpHub(base_url="http://127.0.0.1:4120", admin_token="adm_conc")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    host = McpHubProviderHost(
        action_board_registry,
        state_dir=state_dir,
        lease_ttl_sec=10,
        heartbeat_interval_sec=5.0,
        poll_wait_ms=100,
        http_client=client,
    )
    try:
        host.start()
        for _ in range(50):
            if "action_board" in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        reg_id = host.active_registrations["action_board"]

        e1 = hub.enqueue_invocation(
            "action_board",
            {
                "requestId": "req_c1",
                "providerId": "action_board",
                "registrationId": reg_id,
                "toolId": "create_item",
                "arguments": {"projectId": project_id, "title": "First concurrent"},
                "caller": _verified_caller(agent_id="a_1", name="AgentOne"),
                "timeoutMs": 15000,
            },
        )
        e2 = hub.enqueue_invocation(
            "action_board",
            {
                "requestId": "req_c2",
                "providerId": "action_board",
                "registrationId": reg_id,
                "toolId": "create_item",
                "arguments": {"projectId": project_id, "title": "Second concurrent"},
                "caller": _verified_caller(agent_id="a_2", name="AgentTwo"),
                "timeoutMs": 15000,
            },
        )
        await asyncio.wait_for(asyncio.gather(e1.wait(), e2.wait()), timeout=3.0)
        assert hub.submitted_results["req_c1"]["isError"] is False
        assert hub.submitted_results["req_c2"]["isError"] is False
        assert hub.submitted_results["req_c1"]["structuredContent"]["createdByAgentName"] == "AgentOne"
        assert hub.submitted_results["req_c2"]["structuredContent"]["createdByAgentName"] == "AgentTwo"
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_electron_bridge_mcp_hub_provider_lifecycle_hooks(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lens import electron_bridge
    from lens.plugin.mcp_hub_provider import get_mcp_hub_provider_host

    monkeypatch.delenv("LENS_DISABLE_MCP_HUB_PROVIDER", raising=False)
    monkeypatch.setenv("LENS_MCP_HUB_STATE_DIR", str(tmp_path / "absent-hub"))
    await stop_mcp_hub_providers()
    try:
        await electron_bridge._start_mcp_hub_providers(FakeAppHandle())
        assert get_mcp_hub_provider_host() is not None
    finally:
        await electron_bridge._stop_mcp_hub_providers()
    assert get_mcp_hub_provider_host() is None


# ---------------------------------------------------------------------------
# 5. R2 controls: pull backpressure, admission deadline, sandbox data-home
#    isolation, 403 displacement fencing, tilde expansion, wire-name validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pull_preserves_hub_queue_until_execution_capacity(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import lens.plugin.mcp_hub_provider as provider

    state_dir = tmp_path / "mcp-hub-capacity"
    base_url = "http://127.0.0.1:4120"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_test", pid=6001)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_test")
    started = asyncio.Event()
    release = asyncio.Event()

    async def held_read(*args: Any, **kwargs: Any) -> dict[str, Any]:
        started.set()
        await release.wait()
        return {"content": [], "isError": False}

    monkeypatch.setattr(provider, "execute_hub_invocation", held_read)
    async with httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False) as client:
        host = McpHubProviderHost(
            action_board_registry,
            state_dir=state_dir,
            poll_wait_ms=100,
            max_concurrent_invocations=1,
            http_client=client,
        )
        try:
            assert await host.reconcile_once()
            registration = host.active_registrations["action_board"]
            for i in (1, 2):
                hub.enqueue_invocation(
                    "action_board",
                    {
                        "requestId": f"req_read_{i}",
                        "providerId": "action_board",
                        "registrationId": registration,
                        "toolId": "list_items",
                        "arguments": {},
                        "caller": _verified_caller(),
                        "timeoutMs": 15000,
                    },
                )
            await asyncio.wait_for(started.wait(), timeout=1.0)
            await asyncio.sleep(0.05)
            # Request 2 MUST remain in the Hub queue while the single execution slot is held.
            assert hub.poll_queues["action_board"].qsize() == 1
        finally:
            release.set()
            await host.stop()


@pytest.mark.asyncio
async def test_admission_deadline_refuses_expired_write_before_execution(
    action_board_registry: PluginToolRegistry,
) -> None:
    local_caller = _verified_caller(agent_id="a_nel_deadline", name="nel", origin="local")
    expired = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="create_item",
        arguments={"projectId": "proj-deadline", "title": "Must not commit after deadline"},
        raw_caller=local_caller,
        timeout_ms=5000,
        deadline_at_ms=1000,
        now_ms=lambda: 1005,
    )
    assert expired["error"]["code"] == "timeout"

    # Also test enqueuedAtMs + timeoutMs fallback.
    expired_enq = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="create_item",
        arguments={"projectId": "proj-deadline", "title": "Must not commit after enqueue timeout"},
        raw_caller=local_caller,
        timeout_ms=500,
        enqueued_at_ms=1000,
        now_ms=lambda: 1600,
    )
    assert expired_enq["error"]["code"] == "timeout"

    # Confirm zero tickets were written to the board.
    listed = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="list_items",
        arguments={"projectId": "proj-deadline"},
        raw_caller=local_caller,
    )
    assert listed["isError"] is False
    assert listed["structuredContent"]["total"] == 0


@pytest.mark.asyncio
async def test_parallel_lens_data_home_does_not_implicitly_publish_to_shared_default_hub(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    from lens.plugin.mcp_hub_provider import check_mcp_hub_publish_eligibility

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.delenv("EGREGORE_LENS_DATA_HOME", raising=False)
    monkeypatch.delenv("NEXUS_HOME", raising=False)
    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR", raising=False)
    monkeypatch.delenv("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME", raising=False)
    monkeypatch.delenv("LENS_DISABLE_MCP_HUB_PROVIDER", raising=False)

    # Alternate sandbox LENS_DATA_HOME with shared default ~/.nexus/mcp-hub -> REFUSED.
    sandbox_data = tmp_path / "sandbox-data"
    sandbox_data.mkdir()
    monkeypatch.setenv("LENS_DATA_HOME", str(sandbox_data))
    eligible, reason = check_mcp_hub_publish_eligibility()
    assert eligible is False
    assert "alternate Lens data home" in reason
    assert await start_mcp_hub_providers(registry=action_board_registry) is None

    # Inheriting a non-default NEXUS_HOME alone STILL does not prove isolation from the desktop owner.
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "shared-nexus"))
    eligible_inherited, _ = check_mcp_hub_publish_eligibility()
    assert eligible_inherited is False

    # Explicit LENS_MCP_HUB_STATE_DIR or explicit opt-in allows publishing from an alternate data home.
    monkeypatch.setenv("LENS_MCP_HUB_STATE_DIR", str(tmp_path / "explicit-hub"))
    eligible_explicit, _ = check_mcp_hub_publish_eligibility()
    assert eligible_explicit is True
    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR", raising=False)

    monkeypatch.setenv("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME", "1")
    eligible_opt_in, _ = check_mcp_hub_publish_eligibility()
    assert eligible_opt_in is True
    monkeypatch.delenv("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME", raising=False)

    # Default LENS_DATA_HOME is eligible for both default and configured NEXUS_HOME.
    monkeypatch.delenv("LENS_DATA_HOME", raising=False)
    eligible_cfg, _ = check_mcp_hub_publish_eligibility()
    assert eligible_cfg is True
    monkeypatch.delenv("NEXUS_HOME", raising=False)
    eligible_def, _ = check_mcp_hub_publish_eligibility()
    assert eligible_def is True


@pytest.mark.asyncio
async def test_displaced_publisher_403_does_not_fight_until_hub_restarts(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "mcp-hub-displaced"
    base_url = "http://127.0.0.1:4125"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_disp", pid=7001)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_disp")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    host = McpHubProviderHost(
        action_board_registry,
        state_dir=state_dir,
        lease_ttl_sec=10,
        heartbeat_interval_sec=0.04,
        poll_wait_ms=100,
        initial_retry_sec=0.04,
        max_retry_sec=0.1,
        http_client=client,
    )
    try:
        host.start()
        for _ in range(50):
            if "action_board" in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        assert len(hub.register_calls) == 1

        # Simulate another publisher taking ownership of action_board on the SAME hub pid.
        hub.providers["action_board"]["providerToken"] = "nxprov_other_owner"
        for _ in range(50):
            if "action_board" not in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        assert "action_board" not in host.active_registrations

        # Wait across multiple supervisor cycles: displaced host MUST NOT fight/re-register.
        await asyncio.sleep(0.2)
        assert len(hub.register_calls) == 1
        assert "action_board" not in host.active_registrations

        # Once the hub actually restarts with a new pid, clean registration resumes.
        hub.reset_for_restart(base_url=base_url, admin_token="adm_disp")
        _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_disp", pid=7002)
        await host.reconcile_once()
        assert "action_board" in host.active_registrations
        assert len(hub.register_calls) == 2
    finally:
        await host.stop()
        await client.aclose()


def test_tilde_expansion_and_hub_wire_name_boundary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    from lens.plugin.mcp_hub_provider import build_provider_tool_specs
    from lens.plugin.tools import ProviderCatalogSnapshot

    fake_home = tmp_path / "u_home"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR", raising=False)
    monkeypatch.setenv("NEXUS_HOME", "~/.nexus-custom")
    assert resolve_hub_state_dir() == fake_home / ".nexus-custom" / "mcp-hub"

    # Incompatible tool ids (containing '__' or >64 wire chars) are skipped individually.
    valid_tool = action_board_registry._tools["action_board__list_items"]
    bad_double = type(valid_tool)(**{**valid_tool.__dict__, "tool_id": "bad__name"})
    bad_long = type(valid_tool)(**{**valid_tool.__dict__, "tool_id": "x" * 60})
    snap = ProviderCatalogSnapshot(
        provider_id="action_board",
        display_name="Action Board",
        version="0.1.0",
        tools=(valid_tool, bad_double, bad_long),
    )
    specs = build_provider_tool_specs(snap)
    assert [s["id"] for s in specs] == ["list_items"]


@pytest.mark.asyncio
async def test_electron_bridge_main_sigterm_unregisters_provider(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    """Sending real SIGTERM to electron_bridge.main() unwinds and DELETEs registered providers."""
    import io
    import os
    import signal
    import sys
    import threading
    from lens import electron_bridge
    import lens.plugin.mcp_hub_provider as provider_mod
    import lens.runtime.app as runtime_app

    state_dir = tmp_path / "mcp-hub-sigterm"
    base_url = "http://127.0.0.1:4130"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_sig", pid=8001)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_sig")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    # Fake blocking stdin that does NOT hit EOF on its own, proving SIGTERM alone unwinds cleanly.
    unblock_stdin = threading.Event()

    class _BlockingStdin(io.StringIO):
        def readline(self, *_args: Any, **_kwargs: Any) -> str:
            unblock_stdin.wait()
            return ""

    monkeypatch.setattr(sys, "stdin", _BlockingStdin())
    # The bridge now uses deferred startup. Keep unrelated domain imports
    # out of the real registration → SIGTERM → unregister lifecycle.
    from types import SimpleNamespace

    monkeypatch.setattr(runtime_app, "construct_services_fast", lambda: ([], SimpleNamespace(reconcile_once=lambda: None)))
    monkeypatch.setenv("LENS_BRIDGE_WARMUP_DELAY_S", "0")

    async def _noop_reply_door(_app: Any) -> None:
        return None

    monkeypatch.setattr(electron_bridge, "_start_comment_reply_door", _noop_reply_door)
    monkeypatch.setenv("LENS_MCP_HUB_STATE_DIR", str(state_dir))
    monkeypatch.delenv("LENS_DISABLE_MCP_HUB_PROVIDER", raising=False)

    orig_host_cls = provider_mod.McpHubProviderHost

    def _patched_host(*args: Any, **kwargs: Any) -> McpHubProviderHost:
        kwargs["registry"] = action_board_registry
        kwargs["http_client"] = client
        kwargs["poll_wait_ms"] = 100
        kwargs["heartbeat_interval_sec"] = 5.0
        return orig_host_cls(*args, **kwargs)

    monkeypatch.setattr(provider_mod, "McpHubProviderHost", _patched_host)
    await stop_mcp_hub_providers()

    main_task = asyncio.create_task(electron_bridge.main())
    try:
        # the isolated LENS_DATA_HOME is an alternate data home, and LENS_MCP_HUB_STATE_DIR
        # pairs it explicitly, so it publishes the suffixed id action_board_<tag>, never the bare
        # desktop id (before an opted-in alternate home published bare action_board).
        pid = ""
        for _ in range(500):  # the bridge needs a few seconds to start on a busy machine
            tag, _issue = provider_mod.read_mcp_hub_pairing()
            pid = provider_mod.hub_provider_id_for("action_board", tag) if tag else ""
            if pid and pid in hub.providers:
                break
            await asyncio.sleep(0.02)
        assert pid.startswith("action_board_") and pid in hub.providers
        assert "action_board" not in hub.providers
        reg_id = hub.providers[pid]["registrationId"]

        # Deliver real POSIX SIGTERM while stdin is still open and blocked.
        os.kill(os.getpid(), signal.SIGTERM)
        await asyncio.wait_for(main_task, timeout=2.0)

        assert pid not in hub.providers
        assert any(
            u["providerId"] == pid and u["registrationId"] == reg_id
            for u in hub.unregisters
        )
    finally:
        unblock_stdin.set()
        if not main_task.done():
            main_task.cancel()
            try:
                await main_task
            except asyncio.CancelledError:
                pass
        await stop_mcp_hub_providers()
        await client.aclose()


# ---------------------------------------------------------------------------
# 6. R3 controls: per-invocation permit accounting + bounded result sends,
#    end-to-end scope+handler deadline enforcement, canonical Hub publisher
#    locking across data roots / XDG_DATA_HOME, and HTTP 410 displacement
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_two_overlapping_reads_each_release_their_own_capacity(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import lens.plugin.mcp_hub_provider as provider

    state_dir = tmp_path / "mcp-hub-capacity-reuse"
    base_url = "http://127.0.0.1:4120"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_test", pid=6001)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_test")
    entered = {i: asyncio.Event() for i in range(4)}
    release = {i: asyncio.Event() for i in range(4)}

    async def held_read(*args: Any, **kwargs: Any) -> dict[str, Any]:
        i = kwargs["arguments"]["probe"]
        entered[i].set()
        await release[i].wait()
        return {"content": [], "isError": False}

    monkeypatch.setattr(provider, "execute_hub_invocation", held_read)
    async with httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False) as client:
        host = McpHubProviderHost(
            action_board_registry,
            state_dir=state_dir,
            poll_wait_ms=100,
            max_concurrent_invocations=2,
            http_client=client,
        )
        try:
            assert await host.reconcile_once()
            registration = host.active_registrations["action_board"]

            def enqueue(i: int) -> asyncio.Event:
                return hub.enqueue_invocation(
                    "action_board",
                    {
                        "requestId": f"req_read_{i}",
                        "providerId": "action_board",
                        "registrationId": registration,
                        "toolId": "list_items",
                        "arguments": {"probe": i},
                        "caller": _verified_caller(),
                        "timeoutMs": 15000,
                    },
                )

            result0, result1 = enqueue(0), enqueue(1)
            await asyncio.wait_for(asyncio.gather(entered[0].wait(), entered[1].wait()), 1.0)
            release[0].set()
            await asyncio.wait_for(result0.wait(), 1.0)
            release[1].set()
            await asyncio.wait_for(result1.wait(), 1.0)
            enqueue(2)
            enqueue(3)
            await asyncio.wait_for(entered[2].wait(), 1.0)
            # Both prior handlers returned their own permits, so request 3 enters
            # concurrently while request 2 is still held.
            await asyncio.wait_for(entered[3].wait(), 0.5)
        finally:
            for event in release.values():
                event.set()
            await host.stop()


@pytest.mark.asyncio
async def test_outstanding_result_sends_are_bounded_by_invocation_capacity(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import lens.plugin.mcp_hub_provider as provider

    state_dir = tmp_path / "mcp-hub-result-bound"
    base_url = "http://127.0.0.1:4121"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_test", pid=6002)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_test")
    result0_started = asyncio.Event()
    result0_release = asyncio.Event()
    hub.result_started_events["req_r_0"] = result0_started
    hub.result_release_events["req_r_0"] = result0_release

    entered_1 = asyncio.Event()

    async def fast_read(*args: Any, **kwargs: Any) -> dict[str, Any]:
        if kwargs["arguments"].get("probe") == 1:
            entered_1.set()
        return {"content": [], "isError": False}

    monkeypatch.setattr(provider, "execute_hub_invocation", fast_read)
    async with httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False) as client:
        host = McpHubProviderHost(
            action_board_registry,
            state_dir=state_dir,
            poll_wait_ms=100,
            max_concurrent_invocations=1,
            http_client=client,
        )
        try:
            assert await host.reconcile_once()
            registration = host.active_registrations["action_board"]
            res0 = hub.enqueue_invocation(
                "action_board",
                {
                    "requestId": "req_r_0",
                    "providerId": "action_board",
                    "registrationId": registration,
                    "toolId": "list_items",
                    "arguments": {"probe": 0},
                    "caller": _verified_caller(),
                    "timeoutMs": 15000,
                },
            )
            res1 = hub.enqueue_invocation(
                "action_board",
                {
                    "requestId": "req_r_1",
                    "providerId": "action_board",
                    "registrationId": registration,
                    "toolId": "list_items",
                    "arguments": {"probe": 1},
                    "caller": _verified_caller(),
                    "timeoutMs": 15000,
                },
            )
            await asyncio.wait_for(result0_started.wait(), 1.0)
            await asyncio.sleep(0.05)
            # While req_r_0's /result POST is still blocked in flight, req_r_1 stays queued.
            assert not entered_1.is_set()
            assert hub.poll_queues["action_board"].qsize() == 1

            result0_release.set()
            await asyncio.wait_for(asyncio.gather(res0.wait(), res1.wait()), 1.0)
            assert entered_1.is_set()
        finally:
            result0_release.set()
            await host.stop()


@pytest.mark.asyncio
async def test_handler_admission_rechecks_deadline_after_scope_resolution(
    action_board_registry: PluginToolRegistry,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_resolve = action_board_registry._resolve_authorization
    list_tool = action_board_registry.get_tool("action_board__list_items")
    assert list_tool is not None
    handler_calls = 0
    original_handler = list_tool.handler

    async def spy_handler(*args: Any, **kwargs: Any) -> Any:
        nonlocal handler_calls
        handler_calls += 1
        return await original_handler(*args, **kwargs)

    async def delayed_scope(*args: Any) -> Any:
        await asyncio.sleep(0.12)
        return await original_resolve(*args)

    monkeypatch.setattr(action_board_registry, "_resolve_authorization", delayed_scope)
    action_board_registry._tools["action_board__list_items"] = type(list_tool)(
        **{**list_tool.__dict__, "handler": spy_handler}
    )

    result = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="list_items",
        arguments={},
        raw_caller=_verified_caller(),
        deadline_at_ms=int(time.time() * 1000) + 60,
        timeout_ms=15000,
    )
    assert result.get("error", {}).get("code") == "timeout"
    assert handler_calls == 0

    # Also verify that when scope consumes part of the budget, handler only gets the remainder.
    async def short_scope(*args: Any) -> Any:
        await asyncio.sleep(0.05)
        return await original_resolve(*args)

    async def slow_handler(*args: Any, **kwargs: Any) -> Any:
        nonlocal handler_calls
        handler_calls += 1
        await asyncio.sleep(0.25)
        return await original_handler(*args, **kwargs)

    monkeypatch.setattr(action_board_registry, "_resolve_authorization", short_scope)
    action_board_registry._tools["action_board__list_items"] = type(list_tool)(
        **{**list_tool.__dict__, "handler": slow_handler}
    )
    partial = await execute_hub_invocation(
        action_board_registry,
        provider_id="action_board",
        tool_id="list_items",
        arguments={},
        raw_caller=_verified_caller(),
        deadline_at_ms=int(time.time() * 1000) + 100,
        timeout_ms=15000,
    )
    assert partial.get("error", {}).get("code") == "timeout"
    assert handler_calls == 1


@pytest.mark.asyncio
async def test_shared_hub_publisher_lock_and_xdg_data_home_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os
    from lens.plugin.mcp_hub_provider import (
        _acquire_publisher_lock,
        check_mcp_hub_publish_eligibility,
        resolve_publisher_lock_path,
    )

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.delenv("LENS_DATA_HOME", raising=False)
    monkeypatch.delenv("EGREGORE_LENS_DATA_HOME", raising=False)
    monkeypatch.delenv("NEXUS_HOME", raising=False)
    monkeypatch.delenv("LENS_MCP_HUB_STATE_DIR", raising=False)
    monkeypatch.delenv("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME", raising=False)
    monkeypatch.delenv("LENS_DISABLE_MCP_HUB_PROVIDER", raising=False)

    # Custom XDG_DATA_HOME MUST NOT look like the canonical default data home for shared ~/.nexus/mcp-hub.
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "alt-xdg"))
    eligible_xdg, _ = check_mcp_hub_publish_eligibility()
    assert eligible_xdg is False

    # Two distinct LENS_DATA_HOME + XDG_DATA_HOME roots inheriting the SAME non-default NEXUS_HOME
    # MUST contend on the exact same canonical Hub publisher lock.
    # the default home (bare ids) keeps this legacy per-Hub lock; paired homes add per-id locks.
    shared_nexus = tmp_path / "shared-nexus"
    other_nexus = tmp_path / "other-nexus"
    monkeypatch.setenv("NEXUS_HOME", str(shared_nexus))
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "lens-data-a"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg-a"))
    lock_path_a = resolve_publisher_lock_path()

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "lens-data-b"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg-b"))
    lock_path_b = resolve_publisher_lock_path()
    assert lock_path_a == lock_path_b

    fd_a = _acquire_publisher_lock()
    assert fd_a is not None
    try:
        # Second Lens instance with a different data root targeting the same Hub is blocked by lock.
        monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "lens-data-c"))
        assert _acquire_publisher_lock() is None

        # A distinct Hub gets a distinct lock and succeeds independently.
        monkeypatch.setenv("NEXUS_HOME", str(other_nexus))
        fd_other = _acquire_publisher_lock()
        assert fd_other is not None
        if fd_other >= 0:
            os.close(fd_other)
    finally:
        if fd_a >= 0:
            os.close(fd_a)


@pytest.mark.asyncio
async def test_displaced_running_poll_410_retires_without_takeover_loop(
    tmp_path: Path,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = tmp_path / "mcp-hub-displaced-410"
    base_url = "http://127.0.0.1:4126"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_410", pid=7101)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_410")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)

    host = McpHubProviderHost(
        action_board_registry,
        state_dir=state_dir,
        lease_ttl_sec=10,
        heartbeat_interval_sec=5.0,
        poll_wait_ms=100,
        initial_retry_sec=0.04,
        max_retry_sec=0.1,
        http_client=client,
    )
    try:
        host.start()
        for _ in range(50):
            if "action_board" in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        assert len(hub.register_calls) == 1

        # Simulate Hub returning 410 Gone to an already-authenticated long-poll when
        # another publisher replaces action_board on the SAME live Hub pid.
        hub.poll_status_override["action_board"] = 410
        for _ in range(50):
            if "action_board" not in host.active_registrations:
                break
            await asyncio.sleep(0.02)
        assert "action_board" not in host.active_registrations

        # Across multiple supervisor cycles, displaced host MUST NOT fight in a re-register loop.
        await asyncio.sleep(0.2)
        assert len(hub.register_calls) == 1
        assert "action_board" not in host.active_registrations

        # Once the Hub actually restarts (new pid), clean registration resumes.
        hub.reset_for_restart(base_url=base_url, admin_token="adm_410")
        _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_410", pid=7102)
        await host.reconcile_once()
        assert "action_board" in host.active_registrations
        assert len(hub.register_calls) == 2

        # Conversely, if Hub-reported lease expiry has passed, 410 DOES recover cleanly.
        reg = host._registrations["action_board"]
        reg.hub_lease_expires_at_ms = int(time.time() * 1000) - 100
        hub.poll_status_override["action_board"] = 410
        for _ in range(80):
            if len(hub.register_calls) >= 3:
                break
            await asyncio.sleep(0.02)
        assert len(hub.register_calls) == 3
        assert "action_board" in host.active_registrations
    finally:
        await host.stop()
        await client.aclose()


@pytest.mark.asyncio
async def test_inherited_shared_nexus_home_does_not_let_sandbox_claim_owner_first(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os
    from lens.plugin.mcp_hub_provider import (
        _acquire_publisher_lock,
        check_mcp_hub_publish_eligibility,
    )

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    # Both launchers inherit the same configured Nexus home. Neither explicitly
    # chooses a Hub or enables publication for alternate data.
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "shared-configured-nexus"))
    for name in (
        "XDG_DATA_HOME",
        "EGREGORE_LENS_DATA_HOME",
        "LENS_MCP_HUB_LOCK_DIR",
        "LENS_MCP_HUB_STATE_DIR",
        "LENS_MCP_HUB_ALLOW_ALT_DATA_HOME",
        "LENS_DISABLE_MCP_HUB_PROVIDER",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "sandbox"))
    sandbox_lock = None
    desktop_lock = None
    try:
        if check_mcp_hub_publish_eligibility()[0]:
            sandbox_lock = _acquire_publisher_lock()

        monkeypatch.delenv("LENS_DATA_HOME")
        assert check_mcp_hub_publish_eligibility()[0]
        desktop_lock = _acquire_publisher_lock()
        assert desktop_lock is not None, "an implicit sandbox publisher occupied the shared Hub first"
    finally:
        for fd in (sandbox_lock, desktop_lock):
            if fd is not None and fd >= 0:
                os.close(fd)
