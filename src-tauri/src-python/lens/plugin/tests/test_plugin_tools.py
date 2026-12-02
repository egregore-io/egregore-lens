"""Tests for T-781: Lens Plugin MCP Contract, permissions/approval flow, and Action Board tools."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from lens.plugin.gate import PluginGateError
from lens.plugin.generated_schema import agent_tool_wire_name
from lens.plugin.loader import load_bundled_plugins
from lens.plugin.manifest import load_manifest
from lens.plugin.tool_commands import PluginToolsService
from lens.plugin.tool_permissions import (
    ApprovalResolution,
    PluginToolApprovalBroker,
    PluginToolCaller,
    PluginToolPermissionStore,
)
from lens.plugin.tools import (
    MAX_TOOL_RESPONSE_BYTES,
    PluginToolError,
    PluginToolRegistry,
    ToolInvalidInputError,
    ToolNotFoundError,
    ToolOutputInvalidError,
    ToolPermissionDeniedError,
    ToolTimeoutError,
    set_default_tool_registry,
)
from lens.runtime.command import _REGISTRY, dispatch


class FakeAppHandle:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []

    def emit(self, event: str, payload: Any) -> None:
        self.events.append((event, payload))

    def emitted(self, event_name: str) -> list[Any]:
        matched: list[Any] = []
        for channel, payload in self.events:
            if channel == event_name:
                matched.append(payload)
                continue
            if channel == "agui" and isinstance(payload, str):
                for line in payload.splitlines():
                    if line.startswith("data:"):
                        parsed = json.loads(line[5:].strip())
                        if parsed.get("name") == event_name:
                            matched.append(parsed.get("value"))
        return matched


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
    # Ensure schema initializes cleanly on first use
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

    # Load only lens.action-board via a temporary directory symlink so sibling plugins don't touch global state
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


def _caller(
    agent_id: str = "agent-trisha",
    name: str = "Trisha",
    *,
    session_id: str | None = "sess-1",
    origin: str = "local",
    project_id: str | None = None,
) -> PluginToolCaller:
    return PluginToolCaller(
        agent_id=agent_id,
        name=name,
        session_id=session_id,
        origin=origin,  # type: ignore[arg-type]
        project_id=project_id,
    )


# ---------------------------------------------------------------------------
# 1. Manifest contract + fixture validation
# ---------------------------------------------------------------------------


def test_real_action_board_manifest_validates_and_derives_wire_names() -> None:
    plugin_dir = Path(__file__).resolve().parents[5] / "plugins" / "lens.action-board"
    manifest = load_manifest(plugin_dir)
    assert manifest.id == "lens.action-board"
    assert manifest.namespace == "action_board"
    assert "mcp:tools" in manifest.capabilities
    tool_ids = [t.id for t in manifest.contributes.agent_tools]
    assert tool_ids == [
        "list_items",
        "get_item",
        "create_item",
        "update_item",
        "close_item",
        "comment_item",
        "add_update",
        "link_item",
        "delete_item",
    ]
    assert agent_tool_wire_name(manifest.id, "list_items") == "action_board__list_items"


def test_loader_rejects_plugin_with_unbound_agent_tool(tmp_path: Path) -> None:
    plugin_dir = tmp_path / "lens.unbound"
    pkg = plugin_dir / "unbound_pkg"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("")
    (pkg / "backend.py").write_text("def register(host):\n    pass\n")
    (plugin_dir / "lens-plugin.json").write_text(
        json.dumps(
            {
                "id": "lens.unbound",
                "name": "Unbound",
                "version": "0.1.0",
                "capabilities": ["mcp:tools"],
                "backend": {"kind": "python", "module": "unbound_pkg.backend"},
                "contributes": {
                    "agentTools": [
                        {
                            "id": "ping",
                            "title": "Ping",
                            "description": "Ping test.",
                            "command": "unbound.ping",
                            "effect": "read",
                            "resourceScope": "mcp:unbound/read",
                            "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
                        }
                    ]
                },
            }
        )
    )
    store = PluginToolPermissionStore(tmp_path / "perm.sqlite3")
    reg = PluginToolRegistry(permission_store=store)
    try:
        loaded = load_bundled_plugins(tmp_path, tool_registry=reg)
        rec = loaded.get("lens.unbound")
        assert rec is not None and not rec.ok
        assert "has no bound backend handler" in (rec.error or "")
        assert reg.list_tools() == []
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 2. Registry enforcement: enable/disable, schema, timeout, response ceiling
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_registry_enforces_enable_disable_timeout_output_schema_and_size(tmp_path: Path) -> None:
    plugin_dir = tmp_path / "lens.guardtest"
    pkg = plugin_dir / "guardtest_pkg"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("")
    (pkg / "backend.py").write_text(
        "import asyncio\n"
        "async def slow(args, caller, app):\n"
        "    await asyncio.sleep(0.5)\n"
        "    return {'ok': True}\n"
        "def bad_output(args, caller, app):\n"
        "    return {'unexpected': 123}\n"
        "def huge(args, caller, app):\n"
        "    return {'blob': 'x' * 300000}\n"
        "def register(host):\n"
        "    host.tool('slow', slow)\n"
        "    host.tool('bad_output', bad_output)\n"
        "    host.tool('huge', huge)\n"
    )
    (plugin_dir / "lens-plugin.json").write_text(
        json.dumps(
            {
                "id": "lens.guardtest",
                "name": "Guard Test",
                "version": "0.1.0",
                "capabilities": ["mcp:tools"],
                "backend": {"kind": "python", "module": "guardtest_pkg.backend"},
                "contributes": {
                    "agentTools": [
                        {
                            "id": "slow",
                            "title": "Slow",
                            "description": "Slow read tool.",
                            "command": "guardtest.slow",
                            "effect": "read",
                            "resourceScope": "mcp:guardtest/read",
                            "timeoutMs": 100,
                            "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
                        },
                        {
                            "id": "bad_output",
                            "title": "Bad output",
                            "description": "Returns non-matching output.",
                            "command": "guardtest.bad_output",
                            "effect": "read",
                            "resourceScope": "mcp:guardtest/read",
                            "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
                            "outputSchema": {
                                "type": "object",
                                "additionalProperties": False,
                                "required": ["ok"],
                                "properties": {"ok": {"type": "boolean"}},
                            },
                        },
                        {
                            "id": "huge",
                            "title": "Huge",
                            "description": "Exceeds 256 KiB cap.",
                            "command": "guardtest.huge",
                            "effect": "read",
                            "resourceScope": "mcp:guardtest/read",
                            "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}},
                        },
                    ]
                },
            }
        )
    )
    store = PluginToolPermissionStore(tmp_path / "perm.sqlite3")
    reg = PluginToolRegistry(permission_store=store)
    revisions: list[int] = []
    unsub = reg.on_list_changed(revisions.append)
    try:
        loaded = load_bundled_plugins(tmp_path, tool_registry=reg)
        assert loaded.get("lens.guardtest") and loaded.get("lens.guardtest").ok
        assert len(revisions) == 1

        # Input schema rejects unknown field
        with pytest.raises(ToolInvalidInputError):
            await reg.call_tool("guardtest__slow", {"extra": True}, _caller())

        # Timeout enforcement
        with pytest.raises(ToolTimeoutError):
            await reg.call_tool("guardtest__slow", {}, _caller())

        # Output schema enforcement
        with pytest.raises(ToolOutputInvalidError):
            await reg.call_tool("guardtest__bad_output", {}, _caller())

        # Response ceiling enforcement (>256 KiB)
        with pytest.raises(ToolOutputInvalidError, match=str(MAX_TOOL_RESPONSE_BYTES)):
            await reg.call_tool("guardtest__huge", {}, _caller())

        # Disable hides tools and notifies list_changed
        assert reg.set_plugin_enabled("lens.guardtest", False) is True
        assert reg.list_tools() == []
        assert len(revisions) == 2
        with pytest.raises(ToolNotFoundError):
            await reg.call_tool("guardtest__slow", {}, _caller())

        # Re-enable restores tools
        assert reg.set_plugin_enabled("lens.guardtest", True) is True
        assert len(reg.list_tools()) == 3

        # Audit log recorded all three failures
        audits = store.list_audit(agent_id="agent-trisha", limit=10)
        error_codes = {a["errorCode"] for a in audits}
        assert {"timeout", "invalid_output", "response_too_large"} <= error_codes
    finally:
        unsub()
        store.close()


# ---------------------------------------------------------------------------
# 3. Permissions, live Lens approval flow, remote fail-closed, project scoping
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_approval_flow_once_session_always_deny_and_remote_fail_closed(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    trisha = _caller("agent-trisha", "Trisha", session_id="s-1")
    trisha_s2 = _caller("agent-trisha", "Trisha", session_id="s-2")
    remote = _caller("agent-remote", "RemoteBot", session_id="s-r", origin="remote")

    # 1. Local read works immediately without prompting
    res = await action_board_registry.call_tool("action_board__list_items", {}, trisha, app_handle=app)
    assert res["ok"] is True
    assert res["decision"] == "allow"
    assert res["structuredContent"]["items"] == []

    # 2. Remote caller is denied even on read by default (fail-closed)
    with pytest.raises(ToolPermissionDeniedError):
        await action_board_registry.call_tool("action_board__list_items", {}, remote, app_handle=app)
    assert action_board_registry.list_tools(caller=remote, filter_denied=True) == []

    # Explicitly grant remote read -> succeeds; revoke -> denied again
    action_board_registry.permissions.set_tool_rule(
        agent_id=remote.agent_id,
        tool_name="action_board__list_items",
        scope_pattern="mcp:action_board/read",
        decision="allow",
    )
    remote_res = await action_board_registry.call_tool("action_board__list_items", {}, remote, app_handle=app)
    assert remote_res["ok"] is True
    assert action_board_registry.permissions.revoke_tool_rule(
        agent_id=remote.agent_id,
        tool_name="action_board__list_items",
        scope_pattern="mcp:action_board/read",
    )
    with pytest.raises(ToolPermissionDeniedError):
        await action_board_registry.call_tool("action_board__list_items", {}, remote, app_handle=app)

    # 3. Evaluate mode returns approval_required without pausing (Gateway Hub preflight)
    preflight = await action_board_registry.call_tool(
        "action_board__create_item",
        {"title": "Preflight ticket", "projectId": "proj-a"},
        trisha,
        app_handle=app,
        permission_mode="evaluate",
    )
    assert preflight["ok"] is False
    assert preflight["decision"] == "ask"
    assert preflight["errorCode"] == "approval_required"
    assert preflight["resourceScope"] == "mcp:action_board/write/proj-a"

    # 4. Live Lens approval flow: write pauses, emits event, resolves with remember="once"
    async def _approve_next(decision: str, remember: str) -> dict[str, Any]:
        for _ in range(50):
            pending = action_board_registry.approvals.list_pending()
            if pending:
                req = pending[0]
                action_board_registry.approvals.resolve(
                    req["requestId"],
                    decision,  # type: ignore[arg-type]
                    remember=remember,  # type: ignore[arg-type]
                    resolved_by="earl",
                    app_handle=app,
                )
                return req
            await asyncio.sleep(0.01)
        raise AssertionError("timed out waiting for pending permission request")

    call_task = asyncio.create_task(
        action_board_registry.call_tool(
            "action_board__create_item",
            {"title": "Approved once", "projectId": "proj-a"},
            trisha,
            app_handle=app,
        )
    )
    req1 = await _approve_next("allow", "once")
    assert req1["agentId"] == "agent-trisha"
    assert req1["toolName"] == "action_board__create_item"
    assert req1["resourceScope"] == "mcp:action_board/write/proj-a"
    created1 = await call_task
    assert created1["ok"] is True
    assert created1["decision"] == "approved_once"
    assert len(app.emitted("plugin_tool_permission_requested")) == 1
    assert len(app.emitted("plugin_tool_permission_resolved")) == 1

    # 5. remember="session" allows subsequent calls in s-1 ONLY (s-2 still asks)
    call_task2 = asyncio.create_task(
        action_board_registry.call_tool(
            "action_board__create_item",
            {"title": "Approved session", "projectId": "proj-a"},
            trisha,
            app_handle=app,
        )
    )
    await _approve_next("allow", "session")
    created2 = await call_task2
    assert created2["decision"] == "approved_session"

    # Same session s-1 + same project -> immediate allow, no prompt
    created3 = await action_board_registry.call_tool(
        "action_board__create_item",
        {"title": "Session auto-allowed", "projectId": "proj-a"},
        trisha,
        app_handle=app,
    )
    assert created3["ok"] is True
    assert created3["decision"] == "allow"

    # Different session s-2 -> still prompts! Deny it.
    call_task4 = asyncio.create_task(
        action_board_registry.call_tool(
            "action_board__create_item",
            {"title": "Denied in s2", "projectId": "proj-a"},
            trisha_s2,
            app_handle=app,
        )
    )
    await _approve_next("deny", "once")
    with pytest.raises(ToolPermissionDeniedError):
        await call_task4

    # 6. Plugin-wide wildcard allow NEVER auto-allows destructive delete_item
    action_board_registry.permissions.set_plugin_rule(
        agent_id=trisha.agent_id,
        plugin_id="lens.action-board",
        effect="*",
        decision="allow",
    )
    del_eval = await action_board_registry.evaluate_call(
        "action_board__delete_item",
        {"itemId": created1["structuredContent"]["item"]["id"]},
        trisha,
    )
    assert del_eval["decision"] == "ask"
    assert del_eval["effect"] == "destructive"


@pytest.mark.asyncio
async def test_project_scoped_write_isolation_and_cross_project_move_defense(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    admin = _caller("agent-admin", "Admin", session_id="s-admin")
    worker = _caller("agent-worker", "Worker", session_id="s-worker")

    # Allow admin to seed tickets in proj-a and proj-b
    action_board_registry.permissions.set_plugin_rule(
        agent_id=admin.agent_id,
        plugin_id="lens.action-board",
        effect="write",
        decision="allow",
    )
    res_a = await action_board_registry.call_tool(
        "action_board__create_item",
        {"title": "Proj A ticket", "projectId": "proj-a"},
        admin,
        app_handle=app,
    )
    res_b = await action_board_registry.call_tool(
        "action_board__create_item",
        {"title": "Proj B ticket", "projectId": "proj-b"},
        admin,
        app_handle=app,
    )
    id_a = res_a["structuredContent"]["item"]["id"]
    id_b = res_b["structuredContent"]["item"]["id"]

    # Worker has write ONLY on proj-a, and explicit deny on proj-b
    for tool_name in (
        "action_board__update_item",
        "action_board__comment_item",
        "action_board__link_item",
        "action_board__close_item",
    ):
        action_board_registry.permissions.set_tool_rule(
            agent_id=worker.agent_id,
            tool_name=tool_name,
            scope_pattern="mcp:action_board/write/proj-a",
            decision="allow",
        )
        action_board_registry.permissions.set_tool_rule(
            agent_id=worker.agent_id,
            tool_name=tool_name,
            scope_pattern="mcp:action_board/write/proj-b",
            decision="deny",
        )

    # Worker CAN update proj-a ticket
    ok_upd = await action_board_registry.call_tool(
        "action_board__update_item",
        {"itemId": id_a, "title": "Proj A updated by Worker"},
        worker,
        app_handle=app,
    )
    assert ok_upd["ok"] is True

    # Worker CANNOT update proj-b ticket (scope resolved from stored ticket!)
    with pytest.raises(ToolPermissionDeniedError) as exc_info:
        await action_board_registry.call_tool(
            "action_board__update_item",
            {"itemId": id_b, "title": "Unauthorized edit"},
            worker,
            app_handle=app,
        )
    assert exc_info.value.resource_scope == "mcp:action_board/write/proj-b"

    # Worker CANNOT move proj-a ticket into proj-b
    with pytest.raises(ToolPermissionDeniedError) as move_exc:
        await action_board_registry.call_tool(
            "action_board__update_item",
            {"itemId": id_a, "projectId": "proj-b"},
            worker,
            app_handle=app,
        )
    assert move_exc.value.resource_scope == "mcp:action_board/write/proj-b"

    # Worker CANNOT link proj-a ticket to proj-b ticket
    with pytest.raises(ToolPermissionDeniedError) as link_exc:
        await action_board_registry.call_tool(
            "action_board__link_item",
            {"itemId": id_a, "targetItemId": id_b, "linkKind": "blocks"},
            worker,
            app_handle=app,
        )
    assert link_exc.value.resource_scope == "mcp:action_board/write/proj-b"


# ---------------------------------------------------------------------------
# 3b. R2 security & live cross-process approval controls (Bob's T-781 hold)
# ---------------------------------------------------------------------------


async def _wait_for_pending_tool_approval(registry: PluginToolRegistry) -> dict[str, Any]:
    for _ in range(50):
        pending = registry.approvals.list_pending()
        if pending:
            return pending[0]
        await asyncio.sleep(0.01)
    raise AssertionError("expected an approval request")


@pytest.mark.asyncio
async def test_review_create_permission_matches_written_default_project(
    action_board_registry: PluginToolRegistry,
) -> None:
    registry = action_board_registry
    worker = _caller("review-worker", "Worker", project_id="proj-a")
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name="action_board__create_item",
        scope_pattern="mcp:action_board/write/proj-a",
        decision="allow",
    )
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name="action_board__create_item",
        scope_pattern="mcp:action_board/write/_",
        decision="deny",
    )
    result = await registry.call_tool(
        "action_board__create_item",
        {"title": "Default project"},
        worker,
        app_handle=FakeAppHandle(),
    )
    assert result["resourceScope"] == "mcp:action_board/write/proj-a"
    assert result["structuredContent"]["item"]["egregoreProjectId"] == "proj-a"

    # Never write unscoped when neither projectId nor caller.project_id is set.
    unbound = _caller("review-unbound", "Unbound", project_id=None)
    registry.permissions.set_plugin_rule(
        agent_id=unbound.agent_id,
        plugin_id="lens.action-board",
        effect="write",
        decision="allow",
    )
    with pytest.raises(ToolInvalidInputError):
        await registry.call_tool(
            "action_board__create_item",
            {"title": "Unscoped attempt"},
            unbound,
            app_handle=FakeAppHandle(),
        )


@pytest.mark.asyncio
async def test_review_create_checks_linked_parent_project_authority(
    action_board_registry: PluginToolRegistry,
) -> None:
    registry = action_board_registry
    app = FakeAppHandle()
    admin = _caller("review-admin-p", "Admin")
    worker = _caller("review-worker-p", "Worker", project_id="proj-a")
    registry.permissions.set_plugin_rule(
        agent_id=admin.agent_id,
        plugin_id="lens.action-board",
        effect="write",
        decision="allow",
    )
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name="action_board__create_item",
        scope_pattern="mcp:action_board/write/proj-a",
        decision="allow",
    )
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name="action_board__create_item",
        scope_pattern="mcp:action_board/write/proj-b",
        decision="deny",
    )
    parent_b = await registry.call_tool(
        "action_board__create_item",
        {"title": "Story B", "projectId": "proj-b"},
        admin,
        app_handle=app,
    )
    with pytest.raises(ToolPermissionDeniedError) as exc:
        await registry.call_tool(
            "action_board__create_item",
            {"title": "Cross-project subtask", "projectId": "proj-a", "parentId": parent_b["structuredContent"]["item"]["id"]},
            worker,
            app_handle=app,
        )
    assert exc.value.resource_scope == "mcp:action_board/write/proj-b"


@pytest.mark.asyncio
async def test_review_approval_does_not_follow_ticket_moved_to_denied_project(
    action_board_registry: PluginToolRegistry,
) -> None:
    registry = action_board_registry
    app = FakeAppHandle()
    admin, worker = _caller("review-admin", "Admin"), _caller("review-worker", "Worker")
    registry.permissions.set_plugin_rule(
        agent_id=admin.agent_id,
        plugin_id="lens.action-board",
        effect="write",
        decision="allow",
    )
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name="action_board__update_item",
        scope_pattern="mcp:action_board/write/proj-b",
        decision="deny",
    )
    created = await registry.call_tool(
        "action_board__create_item",
        {"title": "Original", "projectId": "proj-a"},
        admin,
        app_handle=app,
    )
    ticket = created["structuredContent"]["item"]["id"]
    call = asyncio.create_task(
        registry.call_tool(
            "action_board__update_item",
            {"itemId": ticket, "title": "Unauthorized edit"},
            worker,
            app_handle=app,
            approval_timeout_s=2,
        )
    )
    pending = await _wait_for_pending_tool_approval(registry)
    assert pending["resourceScope"] == "mcp:action_board/write/proj-a"
    await registry.call_tool(
        "action_board__update_item",
        {"itemId": ticket, "projectId": "proj-b"},
        admin,
        app_handle=app,
    )
    registry.approvals.resolve(
        pending["requestId"], "allow", remember="once", resolved_by="operator", app_handle=app
    )
    with pytest.raises(ToolPermissionDeniedError):
        await call
    item = await registry.call_tool("action_board__get_item", {"itemId": ticket}, admin, app_handle=app)
    assert item["structuredContent"]["item"]["title"] == "Original"


@pytest.mark.asyncio
async def test_review_approval_revalidates_against_new_deny_rule_and_transactional_fence(
    action_board_registry: PluginToolRegistry,
) -> None:
    registry = action_board_registry
    app = FakeAppHandle()
    admin = _caller("review-admin-2", "Admin")
    worker = _caller("review-worker-2", "Worker")
    registry.permissions.set_plugin_rule(
        agent_id=admin.agent_id,
        plugin_id="lens.action-board",
        effect="write",
        decision="allow",
    )
    created = await registry.call_tool(
        "action_board__create_item",
        {"title": "Before rule change", "projectId": "proj-a"},
        admin,
        app_handle=app,
    )
    ticket = created["structuredContent"]["item"]["id"]
    call = asyncio.create_task(
        registry.call_tool(
            "action_board__update_item",
            {"itemId": ticket, "title": "After deny"},
            worker,
            app_handle=app,
            approval_timeout_s=2,
        )
    )
    pending = await _wait_for_pending_tool_approval(registry)
    # Admin adds explicit deny rule while approval is pending.
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name="action_board__update_item",
        scope_pattern="mcp:action_board/write/proj-a",
        decision="deny",
    )
    registry.approvals.resolve(
        pending["requestId"], "allow", remember="once", resolved_by="operator", app_handle=app
    )
    with pytest.raises(ToolPermissionDeniedError):
        await call
    item = await registry.call_tool("action_board__get_item", {"itemId": ticket}, admin, app_handle=app)
    assert item["structuredContent"]["item"]["title"] == "Before rule change"


@pytest.mark.asyncio
async def test_r2_review_revoking_first_scope_during_second_scope_approval_refuses(
    action_board_registry: PluginToolRegistry,
) -> None:
    registry = action_board_registry
    admin = _caller("review-r2-admin", "Admin")
    worker = _caller("review-r2-worker", "Worker")
    tool = "action_board__update_item"
    source_scope = "mcp:action_board/write/proj-a"
    registry.permissions.set_plugin_rule(
        agent_id=admin.agent_id,
        plugin_id="lens.action-board",
        effect="write",
        decision="allow",
    )
    ticket = await registry.call_tool(
        "action_board__create_item",
        {"title": "Move me", "projectId": "proj-a"},
        admin,
    )
    registry.permissions.set_tool_rule(
        agent_id=worker.agent_id,
        tool_name=tool,
        scope_pattern=source_scope,
        decision="allow",
    )
    call = asyncio.create_task(
        registry.call_tool(
            tool,
            {"itemId": ticket["structuredContent"]["item"]["id"], "projectId": "proj-b"},
            worker,
            approval_timeout_s=2,
        )
    )
    pending = await _wait_for_pending_tool_approval(registry)
    assert pending["resourceScope"] == "mcp:action_board/write/proj-b"
    assert registry.permissions.revoke_tool_rule(
        agent_id=worker.agent_id,
        tool_name=tool,
        scope_pattern=source_scope,
    )
    assert (
        registry.permissions.evaluate(
            worker,
            plugin_id="lens.action-board",
            tool_name=tool,
            effect="write",
            resource_scope=source_scope,
        ).decision
        == "ask"
    )
    registry.approvals.resolve(pending["requestId"], "allow", remember="once")
    with pytest.raises(ToolPermissionDeniedError):
        await call
    saved = await registry.call_tool(
        "action_board__get_item",
        {"itemId": ticket["structuredContent"]["item"]["id"]},
        admin,
    )
    assert saved["structuredContent"]["item"]["egregoreProjectId"] == "proj-a"


@pytest.mark.asyncio
async def test_r2_review_cancelled_call_expires_pending_shared_approval(
    action_board_registry: PluginToolRegistry,
) -> None:
    registry = action_board_registry
    worker = _caller("review-r2-cancel-worker", "Worker")
    call = asyncio.create_task(
        registry.call_tool(
            "action_board__create_item",
            {"title": "Canceled write", "projectId": "proj-a"},
            worker,
            approval_timeout_s=2,
        )
    )
    pending = await _wait_for_pending_tool_approval(registry)
    call.cancel()
    with pytest.raises(asyncio.CancelledError):
        await call
    with pytest.raises(RuntimeError, match="not found or already settled"):
        registry.approvals.resolve(pending["requestId"], "allow", remember="always")
    assert (
        registry.permissions.evaluate(
            worker,
            plugin_id="lens.action-board",
            tool_name="action_board__create_item",
            effect="write",
            resource_scope="mcp:action_board/write/proj-a",
        ).decision
        == "ask"
    )
    assert not registry.approvals.list_pending()


@pytest.mark.asyncio
async def test_r3_followups_disabled_tool_during_wait_and_egregore_data_home_alias(
    action_board_registry: PluginToolRegistry,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Disabling the plugin while an approval is pending refuses dispatch after allow.
    registry = action_board_registry
    worker = _caller("review-r3-disable-worker", "Worker")
    call = asyncio.create_task(
        registry.call_tool(
            "action_board__create_item",
            {"title": "Disabled mid-wait", "projectId": "proj-a"},
            worker,
            approval_timeout_s=2,
        )
    )
    pending = await _wait_for_pending_tool_approval(registry)
    registry.set_plugin_enabled("lens.action-board", False)
    registry.approvals.resolve(pending["requestId"], "allow", remember="once")
    with pytest.raises(ToolNotFoundError):
        await call
    registry.set_plugin_enabled("lens.action-board", True)

    # 2. Canonical appspace resolver honors EGREGORE_LENS_DATA_HOME when LENS_DATA_HOME is unset.
    from lens.plugin.tools import _default_permissions_db_path

    alt_root = tmp_path / "egregore-alt-root"
    monkeypatch.delenv("LENS_DATA_HOME", raising=False)
    monkeypatch.setenv("EGREGORE_LENS_DATA_HOME", str(alt_root))
    assert _default_permissions_db_path() == alt_root / "plugin-tools" / "permissions.sqlite3"


@pytest.mark.asyncio
async def test_review_mcp_default_ask_round_trip_across_processes(
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Prove default Ask works end-to-end between separate MCP stdio and Desktop
    host processes sharing permissions.sqlite3, including allow, deny, timeout,
    and queue headroom enforcement."""
    from lens.mcp import server as mcp_server
    from lens.plugin.tool_commands import PluginToolsService
    from lens.plugin.tool_permissions import PluginToolApprovalBroker
    from lens.runtime.command import _REGISTRY, dispatch

    db_path = isolated_env / "shared-permissions.sqlite3"
    plugins_dir = Path(__file__).resolve().parents[5] / "plugins"
    action_board_dir = plugins_dir / "lens.action-board"
    staging = isolated_env / "bundled-plugins-cross-proc"
    staging.mkdir()
    (staging / "lens.action-board").symlink_to(action_board_dir)

    # Process A: stdio MCP server registry
    mcp_store = PluginToolPermissionStore(db_path)
    mcp_registry = PluginToolRegistry(
        permission_store=mcp_store,
        approvals=PluginToolApprovalBroker(mcp_store, poll_interval_s=0.02, max_pending=2),
    )
    loaded_mcp = load_bundled_plugins(staging, tool_registry=mcp_registry)
    rec_mcp = loaded_mcp.get("lens.action-board")
    assert rec_mcp is not None and rec_mcp.ok

    # Process B: separate Lens Desktop backend registry & IPC service
    desktop_store = PluginToolPermissionStore(db_path)
    desktop_registry = PluginToolRegistry(
        permission_store=desktop_store,
        approvals=PluginToolApprovalBroker(desktop_store, poll_interval_s=0.02, max_pending=2),
    )
    loaded_desktop = load_bundled_plugins(staging, tool_registry=desktop_registry)
    rec_desktop = loaded_desktop.get("lens.action-board")
    assert rec_desktop is not None and rec_desktop.ok

    saved_cmds = dict(_REGISTRY)
    _REGISTRY.clear()
    try:
        PluginToolsService(registry=desktop_registry)
        app = FakeAppHandle()
        monkeypatch.setattr("lens.plugin.tools.default_tool_registry", lambda: mcp_registry)
        monkeypatch.setattr(mcp_server, "_PLUGINS_READY", True)

        # Seed a ticket via Desktop admin
        admin = _caller("desktop-admin", "Admin")
        desktop_registry.permissions.set_plugin_rule(
            agent_id=admin.agent_id,
            plugin_id="lens.action-board",
            effect="write",
            decision="allow",
        )
        created = await desktop_registry.call_tool(
            "action_board__create_item",
            {"title": "MCP Ask Target", "projectId": "proj-live"},
            admin,
            app_handle=app,
        )
        ticket_id = created["structuredContent"]["item"]["id"]

        # 1. MCP stdio worker invokes default-Ask update_item -> Desktop lists and approves!
        monkeypatch.setenv("LENS_MCP_AGENT_ID", "mcp-worker-1")
        monkeypatch.setenv("LENS_MCP_AGENT_NAME", "McpWorker")
        monkeypatch.setenv("LENS_MCP_SESSION_ID", "sess-live-1")
        monkeypatch.setenv("LENS_MCP_ORIGIN", "local")
        monkeypatch.setenv("LENS_MCP_PROJECT_ID", "proj-live")

        mcp_call = asyncio.create_task(
            mcp_server.run_tool(
                "action_board__update_item",
                {"itemId": ticket_id, "title": "Approved from Desktop HITL"},
                approval_timeout_s=3.0,
            )
        )

        pending_req = None
        for _ in range(100):
            listed = await dispatch("plugins.tools_pending_permissions", {}, app)
            if listed["requests"]:
                pending_req = listed["requests"][0]
                break
            await asyncio.sleep(0.02)
        assert pending_req is not None
        assert pending_req["toolName"] == "action_board__update_item"
        assert pending_req["resourceScope"] == "mcp:action_board/write/proj-live"

        resolved = await dispatch(
            "plugins.tools_permission_resolve",
            {
                "requestId": pending_req["requestId"],
                "decision": "allow",
                "remember": "once",
                "resolvedBy": "earl",
            },
            app,
        )
        assert resolved["ok"] is True
        mcp_result = await mcp_call
        assert mcp_result["ok"] is True
        assert mcp_result["decision"] == "approved_once"
        assert mcp_result["result"]["item"]["title"] == "Approved from Desktop HITL"

        # 2. Timeout fails closed when nobody answers in Desktop
        timed_out = await mcp_server.run_tool(
            "action_board__update_item",
            {"itemId": ticket_id, "title": "Should time out"},
            approval_timeout_s=0.1,
        )
        assert timed_out["ok"] is False
        assert timed_out["errorCode"] == "permission_denied"
        assert "timed out" in timed_out["error"]

        # 3. Queue headroom cap rejects overflow cleanly
        worker_q = _caller("mcp-worker-q", "QueueWorker")
        hold1 = asyncio.create_task(
            desktop_registry.call_tool(
                "action_board__update_item",
                {"itemId": ticket_id, "title": "Q1"},
                worker_q,
                app_handle=app,
                approval_timeout_s=2.0,
            )
        )
        hold2 = asyncio.create_task(
            desktop_registry.call_tool(
                "action_board__update_item",
                {"itemId": ticket_id, "title": "Q2"},
                worker_q,
                app_handle=app,
                approval_timeout_s=2.0,
            )
        )
        for _ in range(50):
            if len(desktop_registry.approvals.list_pending()) >= 2:
                break
            await asyncio.sleep(0.01)
        with pytest.raises(ToolPermissionDeniedError, match="too many pending"):
            await desktop_registry.call_tool(
                "action_board__update_item",
                {"itemId": ticket_id, "title": "Q3 overflow"},
                worker_q,
                app_handle=app,
                approval_timeout_s=2.0,
            )
        for req in desktop_registry.approvals.list_pending():
            desktop_registry.approvals.resolve(req["requestId"], "deny", remember="once", app_handle=app)
        for task in (hold1, hold2):
            with pytest.raises(ToolPermissionDeniedError):
                await task
    finally:
        _REGISTRY.clear()
        _REGISTRY.update(saved_cmds)
        mcp_store.close()
        desktop_store.close()


# ---------------------------------------------------------------------------
# 4. Full Action Board end-to-end tool lifecycle + calling-agent attribution
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_action_board_full_lifecycle_and_agent_attribution(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    nel = _caller("agent-nel", "Nel", session_id="s-nel")
    bob = _caller("agent-bob", "Bob", session_id="s-bob")

    for c in (nel, bob):
        action_board_registry.permissions.set_plugin_rule(
            agent_id=c.agent_id,
            plugin_id="lens.action-board",
            effect="write",
            decision="allow",
        )

    # 1. Create two tickets attributed to Nel
    c1 = await action_board_registry.call_tool(
        "action_board__create_item",
        {
            "title": "Build plugin MCP host",
            "description": "Implement manifest agentTools and Action Board tools.",
            "projectId": "egregore",
            "priority": "high",
            "assigneeId": "nel",
            "assigneeType": "agent",
            "labels": ["mcp", "plugins"],
        },
        nel,
        app_handle=app,
    )
    item1 = c1["structuredContent"]["item"]
    assert item1["ref"] == "T-1"
    assert item1["origin"] == {"type": "agent", "id": "agent-nel"}
    assert item1["metadata"]["createdByAgentId"] == "agent-nel"
    assert item1["metadata"]["createdByAgentName"] == "Nel"

    c2 = await action_board_registry.call_tool(
        "action_board__create_item",
        {"title": "Wire Gateway MCP Hub", "projectId": "egregore", "priority": "medium"},
        nel,
        app_handle=app,
    )
    item2 = c2["structuredContent"]["item"]
    assert item2["ref"] == "T-2"

    # 2. List & search
    searched = await action_board_registry.call_tool(
        "action_board__list_items",
        {"projectId": "egregore", "query": "plugin MCP"},
        bob,
        app_handle=app,
    )
    assert searched["structuredContent"]["total"] == 1
    assert searched["structuredContent"]["items"][0]["ref"] == "T-1"

    # 3. Update status, fields, and note — attributed to Nel
    upd = await action_board_registry.call_tool(
        "action_board__update_item",
        {
            "itemId": "T-1",
            "status": "in_progress",
            "priority": "urgent",
            "assigneeId": "bob",
            "assigneeType": "agent",
            "updateNote": "Handing off to Bob for independent verification.",
        },
        nel,
        app_handle=app,
    )
    assert upd["structuredContent"]["item"]["status"] == "in_progress"
    assert upd["structuredContent"]["item"]["priority"] == "urgent"
    assert upd["structuredContent"]["updatedByAgentName"] == "Nel"

    # 4. Add typed progress update (held with findings) attributed to Bob
    held = await action_board_registry.call_tool(
        "action_board__add_update",
        {
            "itemId": "T-1",
            "kind": "held",
            "body": "Two controls need follow-up before pass.",
            "findings": ["Verify cross-project link scope", "Check destructive wildcard block"],
        },
        bob,
        app_handle=app,
    )
    assert held["structuredContent"]["update"]["author"] == "Bob"
    assert held["structuredContent"]["update"]["kind"] == "held"
    assert len(held["structuredContent"]["update"]["findings"]) == 2

    # 5. Open a task comment thread (Nel) and reply to it (Bob)
    opened = await action_board_registry.call_tool(
        "action_board__comment_item",
        {
            "itemId": "T-1",
            "title": "Scope check",
            "body": "Both cross-project link and destructive wildcard controls are now enforced.",
        },
        nel,
        app_handle=app,
    )
    assert opened["structuredContent"]["action"] == "opened"
    assert opened["structuredContent"]["threadRef"] == "T-1/TH-1"
    assert opened["structuredContent"]["authorId"] == "agent-nel"
    assert opened["structuredContent"]["authorName"] == "Nel"

    replied = await action_board_registry.call_tool(
        "action_board__comment_item",
        {
            "itemId": "T-1",
            "threadRef": "T-1/TH-1",
            "body": "Confirmed green independently.",
        },
        bob,
        app_handle=app,
    )
    assert replied["structuredContent"]["action"] == "replied"
    assert replied["structuredContent"]["authorId"] == "agent-bob"
    assert replied["structuredContent"]["authorName"] == "Bob"

    # Foreign thread check: replying to T-1's thread while targeting T-2 must fail!
    with pytest.raises(ToolInvalidInputError, match="does not belong to ticket"):
        await action_board_registry.call_tool(
            "action_board__comment_item",
            {
                "itemId": "T-2",
                "threadRef": opened["structuredContent"]["threadId"],
                "body": "Cross-ticket injection attempt",
            },
            bob,
            app_handle=app,
        )

    # 6. Link ticket T-1 blocks T-2, and attach a URL document to T-1
    t_link = await action_board_registry.call_tool(
        "action_board__link_item",
        {"itemId": "T-1", "targetItemId": "T-2", "linkKind": "blocks"},
        nel,
        app_handle=app,
    )
    assert t_link["structuredContent"]["kind"] == "ticket_link"
    assert t_link["structuredContent"]["record"]["created_by"] == "Nel"

    d_link = await action_board_registry.call_tool(
        "action_board__link_item",
        {
            "itemId": "T-1",
            "documentKind": "url",
            "target": "https://example.com/design/t781",
            "label": "T-781 Design Note",
        },
        nel,
        app_handle=app,
    )
    assert d_link["structuredContent"]["kind"] == "document"
    assert d_link["structuredContent"]["record"]["created_by"] == "Nel"

    # 7. Get full ticket details by T-1 ref and inspect everything
    detail = await action_board_registry.call_tool(
        "action_board__get_item",
        {"itemId": "T-1"},
        bob,
        app_handle=app,
    )
    d = detail["structuredContent"]
    assert d["item"]["ref"] == "T-1"
    # Updates include status_change (Nel), assignee_change (Nel), updateNote (Nel), and held (Bob)
    authors_by_kind = {(u["kind"], u["author"]) for u in d["updates"]}
    assert ("status_change", "Nel") in authors_by_kind
    assert ("assignee_change", "Nel") in authors_by_kind
    assert ("note", "Nel") in authors_by_kind
    assert ("held", "Bob") in authors_by_kind
    assert len(d["associations"]["documents"]) == 1
    assert len(d["associations"]["links"]) == 1
    assert len(d["threads"]) == 1
    thread_entries = d["threads"][0]["entries"]
    assert [e["author"]["label"] for e in thread_entries] == ["Nel", "Bob"]
    assert [e["author"]["id"] for e in thread_entries] == ["agent-nel", "agent-bob"]

    # T-2 shows blocked by T-1
    detail2 = await action_board_registry.call_tool(
        "action_board__get_item",
        {"itemId": "T-2"},
        bob,
        app_handle=app,
    )
    assert detail2["structuredContent"]["associations"]["blocked"] is True
    assert detail2["structuredContent"]["associations"]["blockedByRefs"] == ["T-1"]

    # 8. Close T-1 with a closing note attributed to Nel
    closed = await action_board_registry.call_tool(
        "action_board__close_item",
        {"itemId": "T-1", "note": "Shipped and verified by Bob.", "disposition": "done"},
        nel,
        app_handle=app,
    )
    assert closed["structuredContent"]["closedStatus"] == "done"
    assert closed["structuredContent"]["closedByAgentName"] == "Nel"

    # includeClosed=False hides T-1, leaves T-2
    open_only = await action_board_registry.call_tool(
        "action_board__list_items",
        {"projectId": "egregore", "includeClosed": False},
        bob,
        app_handle=app,
    )
    assert [i["ref"] for i in open_only["structuredContent"]["items"]] == ["T-2"]

    # Commenting on closed T-1 is refused (discussions follow ticket lifecycle)
    with pytest.raises(PluginToolError):
        await action_board_registry.call_tool(
            "action_board__comment_item",
            {"itemId": "T-1", "body": "Late comment after close"},
            bob,
            app_handle=app,
        )

    # 9. Delete T-1 requires explicit destructive approval
    async def _approve_delete() -> None:
        for _ in range(50):
            pending = action_board_registry.approvals.list_pending()
            if pending:
                action_board_registry.approvals.resolve(
                    pending[0]["requestId"],
                    "allow",
                    remember="once",
                    resolved_by="earl",
                    app_handle=app,
                )
                return
            await asyncio.sleep(0.01)
        raise AssertionError("expected destructive approval prompt")

    del_task = asyncio.create_task(
        action_board_registry.call_tool(
            "action_board__delete_item",
            {"itemId": "T-1", "deleteThreads": True},
            nel,
            app_handle=app,
        )
    )
    await _approve_delete()
    deleted = await del_task
    assert deleted["structuredContent"]["deleted"] is True

    # Audit log has full trail attributed to Nel and Bob
    audits = action_board_registry.permissions.list_audit(limit=50)
    assert len(audits) >= 10
    assert {a["agentName"] for a in audits} >= {"Nel", "Bob"}


# ---------------------------------------------------------------------------
# 5. IPC command bridge (`plugins.tools_*`) and `lens.mcp.server` integration
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_plugin_tools_ipc_commands_and_mcp_server_dispatch(
    action_board_registry: PluginToolRegistry,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lens.mcp import server as mcp_server

    app = FakeAppHandle()
    PluginToolsService(action_board_registry)
    set_default_tool_registry(action_board_registry)
    try:
        # IPC catalog listing
        listed = await dispatch(
            "plugins.tools_list",
            {"caller": {"agentId": "agent-trisha", "name": "Trisha", "origin": "local"}},
            app,
        )
        assert len(listed["tools"]) == 9
        by_name = {t["name"]: t for t in listed["tools"]}
        assert by_name["action_board__list_items"]["permission"]["decision"] == "allow"
        assert by_name["action_board__create_item"]["permission"]["decision"] == "ask"
        assert by_name["action_board__delete_item"]["annotations"]["destructiveHint"] is True

        # IPC permission set + call + audit list
        set_res = await dispatch(
            "plugins.tools_permission_set",
            {
                "agentId": "agent-trisha",
                "toolName": "action_board__create_item",
                "scopePattern": "mcp:action_board/write/proj-x",
                "decision": "allow",
            },
            app,
        )
        assert set_res["ok"] is True

        call_res = await dispatch(
            "plugins.tools_call",
            {
                "tool": "action_board__create_item",
                "arguments": {"title": "Via IPC bridge", "projectId": "proj-x"},
                "caller": {"agentId": "agent-trisha", "name": "Trisha", "origin": "local"},
            },
            app,
        )
        assert call_res["ok"] is True
        assert call_res["structuredContent"]["item"]["title"] == "Via IPC bridge"

        audit_res = await dispatch(
            "plugins.tools_audit_list",
            {"agentId": "agent-trisha", "limit": 10},
            app,
        )
        assert any(e["toolName"] == "action_board__create_item" and e["ok"] for e in audit_res["entries"])

        # MCP server lists all 9 Action Board tools alongside built-in tools
        mcp_tools = await mcp_server.handle_list_tools()
        mcp_names = {t.name for t in mcp_tools}
        assert "action_board__list_items" in mcp_names
        assert "action_board__close_item" in mcp_names

        # MCP server fails closed without caller identity
        monkeypatch.delenv("LENS_MCP_AGENT_ID", raising=False)
        monkeypatch.delenv("LENS_MCP_AGENT_NAME", raising=False)
        unauth = await mcp_server.run_tool("action_board__list_items", {})
        assert unauth["ok"] is False
        assert unauth["errorCode"] == "unauthenticated"

        # MCP server succeeds with verified caller from env
        monkeypatch.setenv("LENS_MCP_AGENT_ID", "agent-trisha")
        monkeypatch.setenv("LENS_MCP_AGENT_NAME", "Trisha")
        mcp_ok = await mcp_server.run_tool("action_board__list_items", {"projectId": "proj-x"})
        assert mcp_ok["ok"] is True
        assert mcp_ok["result"]["total"] == 1
    finally:
        set_default_tool_registry(None)
        for wire in list(_REGISTRY):
            if wire.startswith("plugins.tools_"):
                _REGISTRY.pop(wire, None)
