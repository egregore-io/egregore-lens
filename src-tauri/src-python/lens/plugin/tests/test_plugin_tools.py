"""Tests for Lens Plugin MCP Contract, local-direct policy, focus switches, remote refusal, and Action Board tools."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from lens.plugin.generated_schema import agent_tool_wire_name
from lens.plugin.loader import load_bundled_plugins
from lens.plugin.manifest import load_manifest
from lens.plugin.tool_commands import PluginToolsService
from lens.plugin.tool_permissions import (
    PluginToolCaller,
    PluginToolPermissionStore,
)
from lens.plugin.tools import (
    MAX_TOOL_RESPONSE_BYTES,
    PluginToolError,
    PluginToolRegistry,
    ToolConflictError,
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
    with sc._connect_ui_cache_db() as conn:
        from lens.stores.action_board_schema import ensure_action_board_schema
        from lens.stores.comment_threads_schema import ensure_comment_threads_schema

        ensure_action_board_schema(conn)
        ensure_comment_threads_schema(conn)
        conn.executemany(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
            [(name, name) for name in ("proj-a", "proj-b", "proj-x", "egregore")],
        )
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


def _caller(
    agent_id: str = "agent-triager",
    name: str = "Triager",
    *,
    session_id: str | None = "sess-1",
    origin: str = "local",
    project_id: str | None = None,
    role: str | None = None,
) -> PluginToolCaller:
    return PluginToolCaller(
        agent_id=agent_id,
        name=name,
        session_id=session_id,
        role=role,
        origin=origin,  # type: ignore[arg-type]
        project_id=project_id,
    )


# ---------------------------------------------------------------------------
# 1. Manifest contract + client-neutral wire names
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
        "label_item",
        "close_item",
        "comment_item",
        "add_update",
        "done_check",
        "review",
        "link_item",
        "delete_item",
        "request_attention",
        "resolve_attention",
    ]
    for tool_id in tool_ids:
        wire = agent_tool_wire_name(manifest.id, tool_id)
        assert wire == f"action_board__{tool_id}"
        assert "lens" not in wire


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
        audits = store.list_audit(agent_id="agent-triager", limit=10)
        error_codes = {a["errorCode"] for a in audits}
        assert {"timeout", "invalid_output", "response_too_large"} <= error_codes
    finally:
        unsub()
        store.close()


def test_permissions_db_path_honors_egregore_lens_data_home_alias(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lens.plugin.tools import _default_permissions_db_path

    alt_root = tmp_path / "egregore-alt-root"
    monkeypatch.delenv("LENS_DATA_HOME", raising=False)
    monkeypatch.setenv("EGREGORE_LENS_DATA_HOME", str(alt_root))
    assert _default_permissions_db_path() == alt_root / "plugin-tools" / "permissions.sqlite3"


# ---------------------------------------------------------------------------
# 3. Trusted local direct execution, remote refusal stub, and focus switches
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_trusted_local_read_write_destructive_run_directly_with_audit(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    local = _caller("agent-local-direct", "LocalDirect", session_id="s-direct")

    # No rules, grants, or prompts: every effect evaluates directly to allow.
    for tool_name, args in (
        ("action_board__list_items", {}),
        ("action_board__create_item", {"type": "issue", "title": "Eval create", "projectId": "proj-a"}),
    ):
        ev = await action_board_registry.evaluate_call(tool_name, args, local)
        assert ev["decision"] == "allow"
        assert ev["source"] == "trusted_local"

    # Read runs directly
    listed = await action_board_registry.call_tool("action_board__list_items", {}, local, app_handle=app)
    assert listed["ok"] is True
    assert listed["decision"] == "allow"
    assert listed["structuredContent"]["items"] == []

    # Write runs directly with caller attribution
    created = await action_board_registry.call_tool(
        "action_board__create_item",
        {"type": "issue", "title": "Direct local create", "projectId": "proj-a"},
        local,
        app_handle=app,
    )
    assert created["ok"] is True
    assert created["decision"] == "allow"
    assert created["resourceScope"] == "mcp:action_board/write/proj-a"
    ticket_id = created["structuredContent"]["item"]["id"]
    assert created["structuredContent"]["item"]["origin"] == {"type": "agent", "id": "agent-local-direct"}
    assert created["structuredContent"]["createdByAgentName"] == "LocalDirect"

    # Destructive delete runs directly without any approval card or grant
    del_eval = await action_board_registry.evaluate_call(
        "action_board__delete_item",
        {"itemId": ticket_id},
        local,
    )
    assert del_eval["decision"] == "allow"
    assert del_eval["source"] == "trusted_local"
    assert del_eval["resourceScope"] == "mcp:action_board/delete/proj-a"

    deleted = await action_board_registry.call_tool(
        "action_board__delete_item",
        {"itemId": ticket_id},
        local,
        app_handle=app,
    )
    assert deleted["ok"] is True
    assert deleted["decision"] == "allow"
    assert deleted["structuredContent"]["deleted"] is True
    assert deleted["structuredContent"]["deletedByAgentId"] == "agent-local-direct"
    assert deleted["structuredContent"]["deletedByAgentName"] == "LocalDirect"

    # Zero approval prompts emitted
    assert app.emitted("plugin_tool_permission_requested") == []
    assert app.emitted("plugin_tool_permission_resolved") == []

    # Every call attributed to the calling agent in the audit log
    audits = action_board_registry.permissions.list_audit(agent_id="agent-local-direct", limit=10)
    assert len(audits) == 3
    assert {a["toolName"] for a in audits} == {
        "action_board__list_items",
        "action_board__create_item",
        "action_board__delete_item",
    }
    assert all(a["agentName"] == "LocalDirect" and a["origin"] == "local" and a["ok"] for a in audits)


@pytest.mark.asyncio
async def test_remote_callers_are_unconditionally_refused_even_with_legacy_grants_and_focus_on(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    local = _caller("agent-seed", "Seeder", session_id="s-seed")
    remote = _caller("agent-remote", "RemoteBot", session_id="s-remote", origin="remote", project_id="proj-a")

    seeded = await action_board_registry.call_tool(
        "action_board__create_item",
        {"type": "issue", "title": "Untouchable ticket", "projectId": "proj-a"},
        local,
        app_handle=app,
    )
    ticket_id = seeded["structuredContent"]["item"]["id"]

    # Simulate pre-existing legacy SQLite grant rows from the earlier approval model
    # AND explicit focus enabled=True rows for the remote caller.
    db = action_board_registry.permissions.db
    db.execute("BEGIN IMMEDIATE")
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS agent_tool_rules (
            agent_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            scope_pattern TEXT NOT NULL,
            decision TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            updated_by TEXT NOT NULL,
            PRIMARY KEY (agent_id, tool_name, scope_pattern)
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS agent_plugin_rules (
            agent_id TEXT NOT NULL,
            plugin_id TEXT NOT NULL,
            effect TEXT NOT NULL,
            decision TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            updated_by TEXT NOT NULL,
            PRIMARY KEY (agent_id, plugin_id, effect)
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS tool_session_grants (
            agent_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            tool_name TEXT NOT NULL,
            resource_scope TEXT NOT NULL,
            decision TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (agent_id, session_id, tool_name, resource_scope)
        )
        """
    )
    for tool_name, scope in (
        ("action_board__list_items", "mcp:action_board/read"),
        ("action_board__get_item", "mcp:action_board/read"),
        ("action_board__create_item", "mcp:action_board/write/proj-a"),
        ("action_board__update_item", "mcp:action_board/write/proj-a"),
        ("action_board__delete_item", "mcp:action_board/delete/proj-a"),
    ):
        db.execute(
            "INSERT OR REPLACE INTO agent_tool_rules VALUES (?, ?, ?, 'allow', 1, 'legacy')",
            (remote.agent_id, tool_name, scope),
        )
        db.execute(
            "INSERT OR REPLACE INTO agent_tool_rules VALUES (?, ?, '*', 'allow', 1, 'legacy')",
            (remote.agent_id, tool_name),
        )
        db.execute(
            "INSERT OR REPLACE INTO tool_session_grants VALUES (?, ?, ?, ?, 'allow', 1)",
            (remote.agent_id, remote.session_id, tool_name, scope),
        )
    for eff in ("*", "read", "write", "destructive"):
        db.execute(
            "INSERT OR REPLACE INTO agent_plugin_rules VALUES (?, 'lens.action-board', ?, 'allow', 1, 'legacy')",
            (remote.agent_id, eff),
        )
    db.execute("COMMIT")

    action_board_registry.permissions.set_plugin_focus(
        agent_id=remote.agent_id,
        plugin_id="lens.action-board",
        enabled=True,
    )
    action_board_registry.permissions.set_tool_focus(
        agent_id=remote.agent_id,
        tool_name="action_board__list_items",
        enabled=True,
    )

    # Remote caller sees zero tools when filtered and deny on every tool
    assert action_board_registry.list_tools(caller=remote, filter_denied=True) == []
    unfiltered = action_board_registry.list_tools(caller=remote, filter_denied=False)
    assert len(unfiltered) == 14
    assert all(
        t["permission"]["decision"] == "deny" and t["permission"]["source"] == "remote_refused"
        for t in unfiltered
    )

    # Remote caller is refused on read, write, AND destructive calls
    for tool_name, args in (
        ("action_board__list_items", {}),
        ("action_board__get_item", {"itemId": ticket_id}),
        ("action_board__create_item", {"type": "issue", "title": "Remote inject", "projectId": "proj-a"}),
        ("action_board__update_item", {"itemId": ticket_id, "title": "Hijacked"}),
        ("action_board__add_update", {"itemId": ticket_id, "kind": "note", "body": "Nope"}),
        ("action_board__comment_item", {"itemId": ticket_id, "body": "Nope"}),
        ("action_board__close_item", {"itemId": ticket_id, "note": "Nope"}),
        ("action_board__delete_item", {"itemId": ticket_id}),
    ):
        ev = await action_board_registry.evaluate_call(tool_name, args, remote)
        assert ev["decision"] == "deny"
        assert ev["source"] == "remote_refused"
        with pytest.raises(ToolPermissionDeniedError):
            await action_board_registry.call_tool(tool_name, args, remote, app_handle=app)

    # Zero approval requests emitted, and the board was NOT mutated
    assert app.emitted("plugin_tool_permission_requested") == []
    after_list = await action_board_registry.call_tool("action_board__list_items", {}, local, app_handle=app)
    assert after_list["structuredContent"]["total"] == 1
    assert after_list["structuredContent"]["items"][0]["title"] == "Untouchable ticket"
    after_detail = await action_board_registry.call_tool(
        "action_board__get_item",
        {"itemId": ticket_id},
        local,
        app_handle=app,
    )
    assert after_detail["structuredContent"]["updates"] == []
    assert after_detail["structuredContent"]["threads"] == []

    # Every refused remote attempt is audited
    remote_audits = action_board_registry.permissions.list_audit(agent_id=remote.agent_id, limit=20)
    assert len(remote_audits) == 8
    assert all(
        a["origin"] == "remote"
        and a["decision"] == "deny"
        and a["ok"] is False
        and a["errorCode"] == "permission_denied"
        for a in remote_audits
    )


@pytest.mark.asyncio
async def test_per_agent_focus_toggle_hides_discovery_without_blocking_trusted_local_dispatch(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    agent_a = _caller("agent-focus-a", "AgentA", session_id="s-a")
    agent_b = _caller("agent-focus-b", "AgentB", session_id="s-b")

    # Both local agents see all tools by default
    assert len(action_board_registry.list_tools(caller=agent_a, filter_denied=True)) == 14
    assert len(action_board_registry.list_tools(caller=agent_b, filter_denied=True)) == 14

    # Turn off a single tool for Agent A (hide-only focus)
    action_board_registry.permissions.set_tool_focus(
        agent_id=agent_a.agent_id,
        tool_name="action_board__delete_item",
        enabled=False,
    )
    a_names = {t["name"] for t in action_board_registry.list_tools(caller=agent_a, filter_denied=True)}
    assert "action_board__delete_item" not in a_names
    assert len(a_names) == 13
    assert len(action_board_registry.list_tools(caller=agent_b, filter_denied=True)) == 14
    unfiltered_a = {t["name"]: t for t in action_board_registry.list_tools(caller=agent_a, filter_denied=False)}
    assert unfiltered_a["action_board__delete_item"]["focus"]["visible"] is False
    assert unfiltered_a["action_board__delete_item"]["permission"]["decision"] == "allow"

    created = await action_board_registry.call_tool(
        "action_board__create_item",
        {"type": "issue", "title": "Focus test ticket", "projectId": "proj-a"},
        agent_a,
        app_handle=app,
    )
    ticket_id = created["structuredContent"]["item"]["id"]

    # Direct trusted-local call to a hidden tool STILL validates, executes, and audits!
    direct_del = await action_board_registry.call_tool(
        "action_board__delete_item",
        {"itemId": ticket_id},
        agent_a,
        app_handle=app,
    )
    assert direct_del["ok"] is True
    assert direct_del["structuredContent"]["deleted"] is True

    # Turning off the whole plugin for Agent A hides all Action Board tools from discovery for A only,
    # while direct trusted-local calls still succeed and audit.
    action_board_registry.permissions.set_plugin_focus(
        agent_id=agent_a.agent_id,
        plugin_id="lens.action-board",
        enabled=False,
    )
    assert action_board_registry.list_tools(caller=agent_a, filter_denied=True) == []
    assert len(action_board_registry.list_tools(caller=agent_b, filter_denied=True)) == 14

    direct_list = await action_board_registry.call_tool("action_board__list_items", {}, agent_a, app_handle=app)
    assert direct_list["ok"] is True

    # Turning plugin & tool focus back on restores discovery exposure for Agent A
    action_board_registry.permissions.set_plugin_focus(
        agent_id=agent_a.agent_id,
        plugin_id="lens.action-board",
        enabled=True,
    )
    assert action_board_registry.permissions.reset_tool_focus(
        agent_id=agent_a.agent_id,
        tool_name="action_board__delete_item",
    )
    assert len(action_board_registry.list_tools(caller=agent_a, filter_denied=True)) == 14


# ---------------------------------------------------------------------------
# 4. Input validation & exact resource consistency checks (independent of policy)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_resource_consistency_and_input_validation_preserved(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    worker = _caller("agent-consistency", "Worker", project_id="proj-a")
    unbound = _caller("agent-unbound", "Unbound", project_id=None)

    # 1. create_item uses caller.project_id when projectId omitted and records exact scope
    res_default = await action_board_registry.call_tool(
        "action_board__create_item",
        {"type": "issue", "title": "Default project ticket"},
        worker,
        app_handle=app,
    )
    assert res_default["resourceScope"] == "mcp:action_board/write/proj-a"
    assert res_default["structuredContent"]["item"]["egregoreProjectId"] == "proj-a"
    ticket_a = res_default["structuredContent"]["item"]

    # 2. create_item refuses unscoped creation when neither projectId nor caller.project_id is set
    with pytest.raises(ToolInvalidInputError):
        await action_board_registry.call_tool(
            "action_board__create_item",
            {"type": "issue", "title": "Unscoped ticket"},
            unbound,
            app_handle=app,
        )

    # 3. create_item enforces same-project parent story invariant
    story_b = await action_board_registry.call_tool(
        "action_board__create_item",
        {"type": "issue", "title": "Story B", "projectId": "proj-b"},
        worker,
        app_handle=app,
    )
    with pytest.raises(PluginToolError):
        await action_board_registry.call_tool(
            "action_board__create_item",
            {
                "type": "issue", "title": "Cross-project subtask",
                "projectId": "proj-a",
                "parentId": story_b["structuredContent"]["item"]["id"],
            },
            worker,
            app_handle=app,
        )

    # 4. expectedProjectId mismatch is rejected cleanly with ToolConflictError and no mutation
    with pytest.raises(ToolConflictError) as mismatch_exc:
        await action_board_registry.call_tool(
            "action_board__update_item",
            {
                "itemId": ticket_a["id"],
                "title": "Wrong expected project",
                "expectedProjectId": "proj-b",
            },
            worker,
            app_handle=app,
        )
    assert mismatch_exc.value.error_code == "project_mismatch"

    with pytest.raises(ToolConflictError):
        await action_board_registry.call_tool(
            "action_board__close_item",
            {
                "itemId": ticket_a["id"],
                "note": "Wrong project close",
                "expectedProjectId": "proj-b",
            },
            worker,
            app_handle=app,
        )

    # 5. Stale expectedUpdatedAt is rejected cleanly
    with pytest.raises(PluginToolError, match="changed"):
        await action_board_registry.call_tool(
            "action_board__update_item",
            {
                "itemId": ticket_a["id"],
                "title": "Stale edit",
                "expectedUpdatedAt": max(0, int(ticket_a["updatedAt"]) - 1),
            },
            worker,
            app_handle=app,
        )

    # 6. Deleting a story with subtasks is rejected (no implicit cascade)
    subtask = await action_board_registry.call_tool(
        "action_board__create_item",
        {"type": "issue", "title": "Subtask A1", "projectId": "proj-a", "parentId": ticket_a["id"]},
        worker,
        app_handle=app,
    )
    assert subtask["structuredContent"]["item"]["parent_id"] == ticket_a["id"]
    with pytest.raises(PluginToolError, match="subtasks"):
        await action_board_registry.call_tool(
            "action_board__delete_item",
            {"itemId": ticket_a["id"]},
            worker,
            app_handle=app,
        )

    # 7. Ticket remains intact after all rejected consistency checks
    check = await action_board_registry.call_tool(
        "action_board__get_item",
        {"itemId": ticket_a["id"]},
        worker,
        app_handle=app,
    )
    assert check["structuredContent"]["item"]["title"] == "Default project ticket"


# ---------------------------------------------------------------------------
# 5. Full Action Board end-to-end tool lifecycle + calling-agent attribution
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_action_board_full_lifecycle_and_agent_attribution(
    action_board_registry: PluginToolRegistry,
) -> None:
    app = FakeAppHandle()
    nel = _caller("agent-nel", "Nel", session_id="s-nel", role="pm")
    agent_caller = _caller("agent-builder", "Builder", session_id="s-builder", role="agent")

    # No grants or rules needed: local agents execute directly with attribution!
    # 1. Create two tickets attributed to Nel
    c1 = await action_board_registry.call_tool(
        "action_board__create_item",
        {
            "type": "issue", "title": "Build plugin MCP host",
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
        {"type": "issue", "title": "Wire Gateway transport", "projectId": "egregore", "priority": "medium"},
        nel,
        app_handle=app,
    )
    item2 = c2["structuredContent"]["item"]
    assert item2["ref"] == "T-2"

    # 2. List & search
    searched = await action_board_registry.call_tool(
        "action_board__list_items",
        {"projectId": "egregore", "query": "plugin MCP"},
        agent_caller,
        app_handle=app,
    )
    assert searched["structuredContent"]["total"] == 1
    assert searched["structuredContent"]["items"][0]["ref"] == "T-1"

    # 3. O12: non-PM agent caller (Reviewer) is refused start/pause; PM (Nel) succeeds
    with pytest.raises(PluginToolError) as pm_only_exc:
        await action_board_registry.call_tool(
            "action_board__update_item",
            {"itemId": "T-1", "status": "in_progress"},
            agent_caller,
            app_handle=app,
        )
    assert pm_only_exc.value.error_code == "PM_ONLY"

    upd = await action_board_registry.call_tool(
        "action_board__update_item",
        {
            "itemId": "T-1",
            "status": "in_progress",
            "priority": "urgent",
            "assigneeId": "builder",
            "assigneeType": "agent",
            "updateNote": "Handing off to Builder for independent verification.",
        },
        nel,
        app_handle=app,
    )
    assert upd["structuredContent"]["item"]["status"] == "in_progress"
    assert upd["structuredContent"]["item"]["priority"] == "urgent"
    assert upd["structuredContent"]["updatedByAgentName"] == "Nel"

    # 4. Add typed progress update (held with findings) attributed to Reviewer
    held = await action_board_registry.call_tool(
        "action_board__add_update",
        {
            "itemId": "T-1",
            "kind": "held",
            "body": "Two controls need follow-up before pass.",
            "findings": ["Verify remote refuse stub", "Verify local direct execution"],
        },
        agent_caller,
        app_handle=app,
    )
    assert held["structuredContent"]["update"]["author"] == "Builder"
    assert held["structuredContent"]["update"]["kind"] == "held"
    assert len(held["structuredContent"]["update"]["findings"]) == 2

    # 5. Open a task comment thread (Nel) and reply to it (Reviewer)
    opened = await action_board_registry.call_tool(
        "action_board__comment_item",
        {
            "itemId": "T-1",
            "title": "Scope check",
            "body": "Local direct execution and remote refusal stub are active.",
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
        agent_caller,
        app_handle=app,
    )
    assert replied["structuredContent"]["action"] == "replied"
    assert replied["structuredContent"]["authorId"] == "agent-builder"
    assert replied["structuredContent"]["authorName"] == "Builder"

    # Foreign thread check: replying to T-1's thread while targeting T-2 must fail!
    with pytest.raises(ToolInvalidInputError, match="does not belong to ticket"):
        await action_board_registry.call_tool(
            "action_board__comment_item",
            {
                "itemId": "T-2",
                "threadRef": opened["structuredContent"]["threadId"],
                "body": "Cross-ticket injection attempt",
            },
            agent_caller,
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
        agent_caller,
        app_handle=app,
    )
    d = detail["structuredContent"]
    assert d["item"]["ref"] == "T-1"
    authors_by_kind = {(u["kind"], u["author"]) for u in d["updates"]}
    assert ("status_change", "Nel") in authors_by_kind
    assert ("assignee_change", "Nel") in authors_by_kind
    assert ("note", "Nel") in authors_by_kind
    assert ("held", "Builder") in authors_by_kind
    assert len(d["associations"]["documents"]) == 1
    assert len(d["associations"]["links"]) == 1
    assert len(d["threads"]) == 1
    thread_entries = d["threads"][0]["entries"]
    assert [e["author"]["label"] for e in thread_entries] == ["Nel", "Builder"]
    assert [e["author"]["id"] for e in thread_entries] == ["agent-nel", "agent-builder"]

    # T-2 shows blocked by T-1
    detail2 = await action_board_registry.call_tool(
        "action_board__get_item",
        {"itemId": "T-2"},
        agent_caller,
        app_handle=app,
    )
    assert detail2["structuredContent"]["associations"]["blocked"] is True
    assert detail2["structuredContent"]["associations"]["blockedByRefs"] == ["T-1"]

    # 8. Close T-1 with a closing note attributed to Nel
    closed = await action_board_registry.call_tool(
        "action_board__close_item",
        {"itemId": "T-1", "note": "Shipped and verified by Builder.", "disposition": "done"},
        nel,
        app_handle=app,
    )
    assert closed["structuredContent"]["closedStatus"] == "done"
    assert closed["structuredContent"]["closedByAgentName"] == "Nel"

    # includeClosed=False hides T-1, leaves T-2
    open_only = await action_board_registry.call_tool(
        "action_board__list_items",
        {"projectId": "egregore", "includeClosed": False},
        agent_caller,
        app_handle=app,
    )
    assert [i["ref"] for i in open_only["structuredContent"]["items"]] == ["T-2"]

    # Commenting on closed T-1 is refused (discussions follow ticket lifecycle)
    with pytest.raises(PluginToolError):
        await action_board_registry.call_tool(
            "action_board__comment_item",
            {"itemId": "T-1", "body": "Late comment after close"},
            agent_caller,
            app_handle=app,
        )

    # 9. Delete T-1 directly as trusted local caller with full attribution
    deleted = await action_board_registry.call_tool(
        "action_board__delete_item",
        {"itemId": "T-1", "deleteThreads": True},
        nel,
        app_handle=app,
    )
    assert deleted["structuredContent"]["deleted"] is True
    assert deleted["structuredContent"]["deletedByAgentId"] == "agent-nel"
    assert deleted["structuredContent"]["deletedByAgentName"] == "Nel"

    # Audit log has full trail attributed to Nel and Reviewer
    audits = action_board_registry.permissions.list_audit(limit=50)
    assert len(audits) >= 12
    assert {a["agentName"] for a in audits} >= {"Nel", "Builder"}


# ---------------------------------------------------------------------------
# 6. IPC command bridge (`plugins.tools_*`) and `lens.mcp.server` integration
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
        # IPC catalog listing: all Action Board tools allowed directly for local caller
        listed = await dispatch(
            "plugins.tools_list",
            {"caller": {"agentId": "agent-triager", "name": "Triager", "origin": "local"}},
            app,
        )
        assert len(listed["tools"]) == 14
        by_name = {t["name"]: t for t in listed["tools"]}
        assert by_name["action_board__list_items"]["permission"]["decision"] == "allow"
        assert by_name["action_board__create_item"]["permission"]["decision"] == "allow"
        assert by_name["action_board__delete_item"]["permission"]["decision"] == "allow"
        assert by_name["action_board__delete_item"]["annotations"]["destructiveHint"] is True

        # IPC direct write call without any grant setup
        call_res = await dispatch(
            "plugins.tools_call",
            {
                "tool": "action_board__create_item",
                "arguments": {"type": "issue", "title": "Via IPC bridge", "projectId": "proj-x"},
                "caller": {"agentId": "agent-triager", "name": "Triager", "origin": "local"},
            },
            app,
        )
        assert call_res["ok"] is True
        assert call_res["structuredContent"]["item"]["title"] == "Via IPC bridge"
        ticket_id = call_res["structuredContent"]["item"]["id"]

        # IPC focus toggle hides a tool from discovery while direct local call still runs & audits
        focus_off = await dispatch(
            "plugins.tools_focus_set",
            {
                "agentId": "agent-triager",
                "toolName": "action_board__delete_item",
                "enabled": False,
            },
            app,
        )
        assert focus_off["ok"] is True
        focus_list = await dispatch(
            "plugins.tools_focus_list",
            {"agentId": "agent-triager"},
            app,
        )
        assert len(focus_list["toolFocus"]) == 1
        assert focus_list["toolFocus"][0]["enabled"] is False

        filtered_list = await dispatch(
            "plugins.tools_list",
            {
                "caller": {"agentId": "agent-triager", "name": "Triager", "origin": "local"},
                "filterDenied": True,
            },
            app,
        )
        assert len(filtered_list["tools"]) == 13
        assert not any(t["name"] == "action_board__delete_item" for t in filtered_list["tools"])

        # Direct trusted-local call to the hidden tool still succeeds (focus is hide-only)
        direct_create = await dispatch(
            "plugins.tools_call",
            {
                "tool": "action_board__create_item",
                "arguments": {"type": "issue", "title": "Delete me while hidden", "projectId": "proj-x"},
                "caller": {"agentId": "agent-triager", "name": "Triager", "origin": "local"},
            },
            app,
        )
        temp_id = direct_create["structuredContent"]["item"]["id"]
        direct_del = await dispatch(
            "plugins.tools_call",
            {
                "tool": "action_board__delete_item",
                "arguments": {"itemId": temp_id},
                "caller": {"agentId": "agent-triager", "name": "Triager", "origin": "local"},
            },
            app,
        )
        assert direct_del["ok"] is True
        assert direct_del["structuredContent"]["deleted"] is True

        # Reset focus -> discovery exposes all tools again
        reset_res = await dispatch(
            "plugins.tools_focus_reset",
            {
                "agentId": "agent-triager",
                "toolName": "action_board__delete_item",
            },
            app,
        )
        assert reset_res == {"ok": True, "reset": True}

        # Remote caller refused over IPC even if focus is explicitly enabled
        await dispatch(
            "plugins.tools_focus_set",
            {
                "agentId": "agent-remote-ipc",
                "pluginId": "lens.action-board",
                "enabled": True,
            },
            app,
        )
        remote_call = await dispatch(
            "plugins.tools_call",
            {
                "tool": "action_board__list_items",
                "arguments": {},
                "caller": {"agentId": "agent-remote-ipc", "name": "RemoteIPC", "origin": "remote"},
            },
            app,
        )
        assert remote_call["ok"] is False
        assert remote_call["errorCode"] == "permission_denied"

        audit_res = await dispatch(
            "plugins.tools_audit_list",
            {"agentId": "agent-triager", "limit": 10},
            app,
        )
        assert any(e["toolName"] == "action_board__create_item" and e["ok"] for e in audit_res["entries"])
        assert any(e["toolName"] == "action_board__delete_item" and e["ok"] for e in audit_res["entries"])

        # MCP server omits plugin tools and fails closed without caller identity
        for key in (
            "LENS_MCP_AGENT_ID",
            "LENS_MCP_AGENT_NAME",
            "LENS_MCP_ORIGIN",
            "LENS_MCP_SESSION_ID",
            "LENS_MCP_PROJECT_ID",
            "NEXUS_AGENT_ID",
            "NEXUS_NAME",
            "NEXUS_SESSION_ID",
            "NEXUS_PROJECT",
        ):
            monkeypatch.delenv(key, raising=False)
        no_caller_tools = await mcp_server._diagnostic_tools()
        assert not any(t.name.startswith("action_board__") for t in no_caller_tools)
        unauth = await mcp_server.run_tool("action_board__list_items", {})
        assert unauth["ok"] is False
        assert unauth["errorCode"] == "unauthenticated"

        # MCP server lists all client-neutral Action Board tools for local caller
        monkeypatch.setenv("LENS_MCP_AGENT_ID", "agent-triager")
        monkeypatch.setenv("LENS_MCP_AGENT_NAME", "Triager")
        monkeypatch.setenv("LENS_MCP_ORIGIN", "local")
        mcp_tools = await mcp_server._diagnostic_tools()
        mcp_names = {t.name for t in mcp_tools}
        assert "action_board__list_items" in mcp_names
        assert "action_board__close_item" in mcp_names
        assert "action_board__delete_item" in mcp_names

        # MCP server executes local read, write, and destructive calls directly
        mcp_ok = await mcp_server.run_tool("action_board__list_items", {"projectId": "proj-x"})
        assert mcp_ok["ok"] is True
        assert mcp_ok["result"]["total"] == 1
        mcp_del = await mcp_server.run_tool("action_board__delete_item", {"itemId": ticket_id})
        assert mcp_del["ok"] is True
        assert mcp_del["result"]["deleted"] is True

        # MCP server hides plugin tools and refuses calls for remote (or unknown non-local) origin
        for bad_origin in ("remote", "REMOTE", "external"):
            monkeypatch.setenv("LENS_MCP_ORIGIN", bad_origin)
            remote_tools = await mcp_server._diagnostic_tools()
            assert not any(t.name.startswith("action_board__") for t in remote_tools)
            remote_res = await mcp_server.run_tool("action_board__list_items", {})
            assert remote_res["ok"] is False
            assert remote_res["errorCode"] == "permission_denied"
    finally:
        set_default_tool_registry(None)
        for wire in list(_REGISTRY):
            if wire.startswith("plugins.tools_"):
                _REGISTRY.pop(wire, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("focus_kind", ["plugin", "tool"])
async def test_soft_focus_hides_but_does_not_deny_known_local_mcp_call(
    action_board_registry: PluginToolRegistry,
    monkeypatch: pytest.MonkeyPatch,
    focus_kind: str,
) -> None:
    from lens.mcp import server as mcp_server

    agent_id = "agent-review-local"
    wire = "action_board__create_item"
    monkeypatch.setenv("LENS_MCP_AGENT_ID", agent_id)
    monkeypatch.setenv("LENS_MCP_AGENT_NAME", "Review local")
    monkeypatch.setenv("LENS_MCP_ORIGIN", "local")
    set_default_tool_registry(action_board_registry)
    try:
        assert wire in {tool.name for tool in await mcp_server._diagnostic_tools()}
        if focus_kind == "plugin":
            action_board_registry.permissions.set_plugin_focus(
                agent_id=agent_id, plugin_id="lens.action-board", enabled=False,
            )
        else:
            action_board_registry.permissions.set_tool_focus(
                agent_id=agent_id, tool_name=wire, enabled=False,
            )
        assert wire not in {tool.name for tool in await mcp_server._diagnostic_tools()}
        call = await mcp_server.run_tool(wire, {"type": "issue", "title": "Known local tool", "projectId": "proj-a"})
        assert call["ok"] is True, call
        audit = action_board_registry.permissions.list_audit(agent_id=agent_id, limit=1)
        assert audit[0]["origin"] == "local" and audit[0]["ok"] is True
    finally:
        set_default_tool_registry(None)


@pytest.mark.asyncio
@pytest.mark.parametrize("cold", [True, False])
async def test_stdio_does_not_advertise_plugin_tools_without_a_caller(
    action_board_registry: PluginToolRegistry,
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    cold: bool,
) -> None:
    from lens.mcp import server as mcp_server

    for key in (
        "LENS_MCP_AGENT_ID",
        "LENS_MCP_AGENT_NAME",
        "LENS_MCP_ORIGIN",
        "LENS_MCP_SESSION_ID",
        "LENS_MCP_PROJECT_ID",
        "NEXUS_AGENT_ID",
        "NEXUS_NAME",
        "NEXUS_SESSION_ID",
        "NEXUS_PROJECT",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("LENS_BUNDLED_PLUGINS_DIR", str(isolated_env / "bundled-plugins"))
    registry = (
        PluginToolRegistry(permission_store=action_board_registry.permissions)
        if cold else action_board_registry
    )
    set_default_tool_registry(registry)
    try:
        if not cold:
            refused = await mcp_server.run_tool("action_board__list_items", {})
            assert refused["ok"] is False and refused["errorCode"] == "unauthenticated"
        advertised = {tool.name for tool in await mcp_server._diagnostic_tools()}
        assert set(mcp_server.TOOL_SPECS) <= advertised
        assert not any(name.startswith("action_board__") for name in advertised), advertised
    finally:
        set_default_tool_registry(None)


@pytest.mark.asyncio
async def test_cold_manifest_discovery_respects_local_focus_hide(
    action_board_registry: PluginToolRegistry,
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from lens.mcp import server as mcp_server

    agent_id = "agent-cold-focus"
    monkeypatch.setenv("LENS_MCP_AGENT_ID", agent_id)
    monkeypatch.setenv("LENS_MCP_AGENT_NAME", "ColdFocus")
    monkeypatch.setenv("LENS_MCP_ORIGIN", "local")
    monkeypatch.setenv("LENS_BUNDLED_PLUGINS_DIR", str(isolated_env / "bundled-plugins"))
    cold_registry = PluginToolRegistry(permission_store=action_board_registry.permissions)
    cold_registry.permissions.set_tool_focus(
        agent_id=agent_id,
        tool_name="action_board__delete_item",
        enabled=False,
    )
    set_default_tool_registry(cold_registry)
    try:
        advertised = {tool.name for tool in await mcp_server._diagnostic_tools()}
        assert "action_board__list_items" in advertised
        assert "action_board__delete_item" not in advertised
    finally:
        set_default_tool_registry(None)


@pytest.mark.asyncio
@pytest.mark.parametrize("with_name", [True, False], ids=["named-nexus-agent", "id-only-nexus-agent"])
async def test_inherited_nexus_env_allows_local_tool_discovery_and_calls(
    action_board_registry: PluginToolRegistry,
    isolated_env: Path,
    monkeypatch: pytest.MonkeyPatch,
    with_name: bool,
) -> None:
    from lens.mcp import server as mcp_server

    for key in (
        "LENS_MCP_AGENT_ID",
        "LENS_MCP_AGENT_NAME",
        "LENS_MCP_ORIGIN",
        "LENS_MCP_SESSION_ID",
        "LENS_MCP_ROLE",
        "LENS_MCP_GATEWAY_URL",
        "LENS_MCP_PROJECT_ID",
        "NEXUS_AGENT_ID",
        "NEXUS_NAME",
        "NEXUS_SESSION_ID",
        "NEXUS_PROJECT",
    ):
        monkeypatch.delenv(key, raising=False)

    agent_id = "a_s_nel_live"
    monkeypatch.setenv("NEXUS_AGENT_ID", agent_id)
    if with_name:
        monkeypatch.setenv("NEXUS_NAME", "nel")
    monkeypatch.setenv("NEXUS_SESSION_ID", "s_nel_live")
    monkeypatch.setenv("NEXUS_PROJECT", "default")
    monkeypatch.setenv("LENS_BUNDLED_PLUGINS_DIR", str(isolated_env / "bundled-plugins"))

    # 1. Cold manifest discovery advertises Action Board tools for inherited Nexus local agent,
    #    without treating NEXUS_PROJECT (bus namespace) as a Lens project binding.
    caller = mcp_server._mcp_caller_from_env()
    assert caller is not None
    assert caller.agent_id == agent_id
    assert caller.name == ("nel" if with_name else agent_id)
    assert caller.project_id is None

    cold_registry = PluginToolRegistry(permission_store=action_board_registry.permissions)
    set_default_tool_registry(cold_registry)
    try:
        cold_names = {tool.name for tool in await mcp_server._diagnostic_tools()}
        assert "action_board__list_items" in cold_names
        assert "action_board__create_item" in cold_names
    finally:
        set_default_tool_registry(None)

    # 2. Warm execution refuses implicit create without a Lens project (never writes to "default"),
    #    while explicit projectId succeeds with full caller attribution.
    set_default_tool_registry(action_board_registry)
    try:
        from lens.domains.projects.crud import create_project_impl
        from lens.schemas.projects import CreateProjectArgs

        warm_names = {tool.name for tool in await mcp_server._diagnostic_tools()}
        assert "action_board__create_item" in warm_names

        project = await create_project_impl(CreateProjectArgs(name="Review board"), mcp_server.APP_HANDLE)
        assert project.id != "default"

        implicit = await mcp_server.run_tool(
            "action_board__create_item",
            {"type": "issue", "title": "No Lens project supplied"},
        )
        assert implicit["ok"] is False, implicit
        assert implicit["errorCode"] == "invalid_input"
        assert "projectId" in implicit["error"]

        created = await mcp_server.run_tool(
            "action_board__create_item",
            {"type": "issue", "title": "Created by inherited Nexus env", "projectId": project.id},
        )
        assert created["ok"] is True, created
        assert created["resourceScope"] == f"mcp:action_board/write/{project.id}"
        scoped = await mcp_server.run_tool("action_board__list_items", {"projectId": project.id})
        assert scoped["ok"] is True
        assert any(item["title"] == "Created by inherited Nexus env" for item in scoped["result"]["items"])
        assert not any(item["title"] == "No Lens project supplied" for item in scoped["result"]["items"])

        audit = action_board_registry.permissions.list_audit(agent_id=agent_id, limit=1)
        assert audit[0]["agentId"] == agent_id
        assert audit[0]["agentName"] == ("nel" if with_name else agent_id)
        assert audit[0]["sessionId"] == "s_nel_live"
        assert audit[0]["origin"] == "local"
        assert audit[0]["ok"] is True

        # 3. Explicit LENS_MCP_PROJECT_ID provides an authoritative Lens project binding.
        monkeypatch.setenv("LENS_MCP_PROJECT_ID", project.id)
        bound_created = await mcp_server.run_tool(
            "action_board__create_item",
            {"type": "issue", "title": "Created via bound Lens project"},
        )
        assert bound_created["ok"] is True, bound_created
        assert bound_created["resourceScope"] == f"mcp:action_board/write/{project.id}"
        monkeypatch.delenv("LENS_MCP_PROJECT_ID", raising=False)

        # 4. Explicit LENS_MCP_* overrides inherited NEXUS_* without leaking session/project.
        monkeypatch.setenv("LENS_MCP_AGENT_ID", "agent-explicit")
        monkeypatch.setenv("LENS_MCP_AGENT_NAME", "ExplicitCaller")
        monkeypatch.setenv("LENS_MCP_ORIGIN", "local")
        explicit_caller = mcp_server._mcp_caller_from_env()
        assert explicit_caller is not None
        assert explicit_caller.agent_id == "agent-explicit"
        assert explicit_caller.name == "ExplicitCaller"
        assert explicit_caller.session_id is None
        assert explicit_caller.project_id is None

        # 5. Space-containing NEXUS_PROJECT display name does not break unscoped reads.
        monkeypatch.delenv("LENS_MCP_AGENT_ID", raising=False)
        monkeypatch.delenv("LENS_MCP_AGENT_NAME", raising=False)
        monkeypatch.setenv("NEXUS_PROJECT", "My Display Project")
        listed = await mcp_server.run_tool("action_board__list_items", {})
        assert listed["ok"] is True, listed

        # 6. Explicit non-local origin refuses even when NEXUS_AGENT_ID is inherited.
        monkeypatch.setenv("LENS_MCP_ORIGIN", "remote")
        assert not any(
            tool.name.startswith("action_board__")
            for tool in await mcp_server._diagnostic_tools()
        )
        refused = await mcp_server.run_tool("action_board__list_items", {})
        assert refused["ok"] is False
        assert refused["errorCode"] == "permission_denied"
    finally:
        set_default_tool_registry(None)


@pytest.mark.asyncio
async def test_completion_tool_uses_bound_agent_and_project(action_board_registry):
    from lens.domains.projects.done_check import ticket_command_impl
    from lens.domains.projects.action_items import action_item_create_impl, action_items_list_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs
    from lens.schemas.projects import TicketNudgeArgs

    app = FakeAppHandle()
    ticket = await action_item_create_impl(ActionItemCreateArgs(item=ActionItem(
        id="work", title="Check completion", status="in_progress",
        createdAt=100, updatedAt=100, assignee={"type": "profile", "id": "builder"},
    )), app)
    await ticket_command_impl(TicketNudgeArgs(
        item_id=ticket.id, expected_project_id="", expected_updated_at=ticket.updatedAt,
        assignee="builder", request_id="pending", operation="ask", note="Ready?",
    ), app, actor="service", name="service", role="service")
    [pending] = (await action_items_list_impl(app)).items
    args = {"itemId": ticket.id, "expectedUpdatedAt": pending.updatedAt,
            "requestId": "pending", "answer": "yes", "reviewerId": "checker"}
    call = action_board_registry.call_tool
    builder = _caller("builder", "Builder")
    checker = _caller("checker", "Checker")
    with pytest.raises(ToolInvalidInputError):
        await call("action_board__done_check", {**args, "who": "builder"}, checker, app_handle=app)
    with pytest.raises(ToolInvalidInputError, match="assignee"):
        await call("action_board__done_check", args, checker, app_handle=app)
    claim = await call("action_board__done_check", args, builder, app_handle=app)
    assert claim["structuredContent"]["status"] == "in_review"
    [review] = (await action_items_list_impl(app)).items
    result = await call("action_board__review", {
        "itemId": ticket.id, "expectedUpdatedAt": review.updatedAt,
        "roundRef": claim["structuredContent"]["roundRef"], "verdict": "reject",
    }, checker, app_handle=app)
    assert result["structuredContent"]["status"] == "in_progress"
