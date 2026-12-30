"""Plugin host + gate + loader: the wave-1 backend contract, mechanized.

Covers the gate error contract (id → locus → problem → fix), namespace
derivation, capability enforcement, failure isolation, and nexus loading
end-to-end through the loader with a mocked gateway."""

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from lens.plugin.gate import PluginGateError
from lens.plugin.host import BackendHost
from lens.plugin.loader import load_bundled_plugins
from lens.plugin.manifest import load_manifest
from lens.runtime.command import _REGISTRY, dispatch

REPO_PLUGINS = Path(__file__).resolve().parents[5] / "plugins"
NEXUS_COMMANDS = {
    "accounts_get",
    "accounts_list",
    "accounts_login_cancel",
    "accounts_login_harnesses",
    "accounts_login_start",
    "accounts_login_status",
    "accounts_pause",
    "accounts_refresh_usage",
    "accounts_removal",
    "accounts_remove",
    "accounts_rename",
    "accounts_resume",
    "accounts_set_proxy",
    "accounts_show_kept",
    "add_thread_member",
    "admin_memory_usage",
    "admin_proxy_activity",
    "admin_proxy_policy",
    "admin_secrets_list",
    "agent_access_summary",
    "agent_activity_history",
    "agent_auto_approve_get",
    "agent_auto_approve_set",
    "agent_config_library",
    "agent_config_read",
    "agent_config_set_groups",
    "agent_config_set_project_member",
    "agent_config_set_scope",
    "agent_doctor",
    "agent_launch",
    "agent_lifecycle_status",
    "agent_lifecycle_submit",
    "agent_memory_settings_get",
    "agent_memory_settings_set",
    "agent_runtimes",
    "agent_show",
    "agent_tool_requirements",
    "approval_rule_delete",
    "approval_rule_set_enabled",
    "approval_rules_list",
    "asks_list",
    "banner_silence_get",
    "banner_silence_set",
    "channel_roster",
    "chat_cache_clear",
    "chat_cache_read",
    "chat_cache_write",
    "command",
    "commands",
    "compact",
    "compact_status",
    "configure_model",
    "configure_option",
    "create_thread",
    "delete_agent",
    "delete_thread",
    "device_approve_enrollment",
    "device_issue_enrollment",
    "device_refuse_enrollment",
    "device_revoke",
    "device_update_grants",
    "devices_overview",
    "dlq_discard",
    "dlq_retry",
    "dm",
    "dm_agent",
    "dm_history",
    "evict_agent",
    "fork_session",
    "gateway_probe",
    "harness_availability",
    "harness_install_action",
    "harness_installations",
    "harness_models",
    "hook_request_always_allow",
    "hook_request_reply",
    "hook_request_try_rule",
    "hook_requests_capacity",
    "hook_requests_global",
    "hook_requests_snapshot",
    "hook_requests_unwatch",
    "hook_requests_watch",
    "identity_attach_account",
    "identity_detach_account",
    "identity_get_proxy",
    "identity_set_proxy",
    "inbox_marks",
    "inbox_seen",
    "inbox_times",
    "dm_recency",
    "interrupt",
    "kill_agent",
    "link_accept",
    "link_visibility_set",
    "link_accept_preview",
    "link_approve",
    "link_detail",
    "link_invite_create",
    "link_invite_revoke",
    "link_invites_list",
    "link_refuse",
    "link_remove",
    "link_thread_share",
    "link_thread_unshare",
    "link_threads_list",
    "link_upsert",
    "links_list",
    "list_active_agents",
    "login",
    "loops_adopt",
    "loops_delete",
    "loops_history",
    "loops_list",
    "loops_run",
    "loops_save",
    "loops_set_enabled",
    "mcp_grants_audit",
    "mcp_grants_effective",
    "mcp_grants_grant",
    "mcp_grants_global",
    "mcp_grants_set_global",
    "mcp_grants_list",
    "mcp_grants_reset",
    "mcp_grants_revoke",
    "members",
    "model_cancel",
    "model_cleanup",
    "model_finish",
    "model_listen",
    "model_pull",
    "model_ready",
    "model_registry",
    "model_speak",
    "model_upload",
    "models",
    "notifications_list",
    "notifications_mark_read",
    "notify_board_agent",
    "message_arrived",
    "notify_quota",
    "observe_park",
    "observe_release_client",
    "observe_retry",
    "observe_stop",
    "observe_tail",
    "opencode_key_check",
    "opencode_key_remove",
    "opencode_key_save",
    "opencode_keys",
    "operator_profile_get",
    "operator_profile_update",
    "owner_auth_state",
    "owner_passkey_revoke",
    "owner_signup_challenge",
    "owner_signup_register",
    "post",
    "prompt",
    "queue_dismiss",
    "queue_mutate",
    "queue_snapshot",
    "rail_seen",
    "rail_unread",
    "read_message",
    "reconcile_native_queued",
    "recording_root_set",
    "register",
    "remote_access_get",
    "remote_access_update",
    "remove_thread_member",
    "rename_agent",
    "rename_thread",
    "rewind_session",
    "runtime_unwatch",
    "runtime_watch",
    "runtimes",
    "search",
    "send_now",
    "session_artifacts",
    "session_hitl_status",
    "session_presence",
    "session_skills",
    "session_subagents",
    "session_transcript",
    "session_transcript_cached",
    "session_transcript_recording",
    "set_agent_avatar",
    "set_agent_job_role",
    "set_gateway_url",
    "set_thread_description",
    "skill_pack",
    "skill_pack_fetch",
    "skill_pack_file",
    "skill_pack_folder",
    "skill_packs",
    "skill_read",
    "skill_save",
    "skill_shelf",
    "status",
    "steer",
    "stop_diag",
    "submission_recovery",
    "switch_mode",
    "system_checkup",
    "system_dlq_dismiss",
    "system_dlq_retry",
    "system_identities_list",
    "system_identity_restore",
    "system_identity_revoke",
    "system_identity_show",
    "system_status",
    "terminal_attach",
    "terminal_detach",
    "terminal_input",
    "terminal_resize",
    "terminal_start",
    "thread_history",
    "thread_history_cached",
    "thread_metadata",
    "threads",
    "voice_binding",
    "voice_cleanup",
    "voice_configure",
    "voice_model_set_enabled",
    "voice_models",
    "voice_speak",
    "voice_transcribe",
}


def _write_manifest(plugin_dir: Path, overrides: dict | None = None) -> None:
    manifest = {
        "id": plugin_dir.name,
        "name": "Test",
        "version": "0.0.1",
        "capabilities": ["storage"],
    }
    manifest.update(overrides or {})
    plugin_dir.mkdir(parents=True, exist_ok=True)
    (plugin_dir / "lens-plugin.json").write_text(json.dumps(manifest))


def _manifest_for(tmp_path: Path, plugin_id: str, overrides: dict | None = None):
    plugin_dir = tmp_path / plugin_id
    _write_manifest(plugin_dir, overrides)
    return load_manifest(plugin_dir)


# -- gate: error contract -----------------------------------------------------

def test_gate_missing_header_inset_names_the_fix(tmp_path):
    plugin_dir = tmp_path / "lens.bad"
    _write_manifest(plugin_dir, {
        "contributes": {"surfaces": [{"id": "x", "slot": "main"}]},
    })
    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    message = str(err.value)
    assert message.startswith("[plugin-gate] lens.bad:")
    assert "surfaces[0]" in message and "headerInset" in message
    assert 'Add "headerInset"' in message  # the exact fix


def test_gate_unknown_capability(tmp_path):
    plugin_dir = tmp_path / "lens.bad"
    _write_manifest(plugin_dir, {"capabilities": ["telepathy"]})
    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    assert 'unknown capability "telepathy"' in str(err.value)


def test_gate_sidecar_requires_capability(tmp_path):
    plugin_dir = tmp_path / "lens.bad"
    _write_manifest(plugin_dir, {
        "sidecars": [{"id": "d", "command": ["sleep", "1"]}],
        "capabilities": [],
    })
    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    assert '"sidecar"' in str(err.value)


def test_gate_folder_must_match_id(tmp_path):
    plugin_dir = tmp_path / "wrong-folder"
    _write_manifest(plugin_dir, {"id": "lens.other"})
    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    assert "must match the manifest id" in str(err.value)


# -- host: namespace + capabilities -------------------------------------------

def test_command_wire_is_derived_from_last_segment(tmp_path):
    manifest = _manifest_for(tmp_path, "lens.testns")
    host = BackendHost(manifest)

    async def hello(body, app_handle):
        return {"ok": True}

    host.command(hello)
    assert "testns.hello" in _REGISTRY
    result = asyncio.new_event_loop().run_until_complete(
        dispatch("testns.hello", {}, object())
    )
    assert result == {"ok": True}


def test_capability_enforced_on_storage(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    manifest = _manifest_for(tmp_path, "lens.nostore", {"capabilities": []})
    host = BackendHost(manifest)
    with pytest.raises(PluginGateError) as err:
        _ = host.storage_dir
    assert 'Add "storage"' in str(err.value)


def test_storage_scoped_per_plugin(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    host_a = BackendHost(_manifest_for(tmp_path, "lens.aaa"))
    host_b = BackendHost(_manifest_for(tmp_path, "lens.bbb"))
    host_a.storage.set("k", "from-a")
    assert host_a.storage.get("k") == "from-a"
    assert host_b.storage.get("k") is None
    assert host_a.storage_dir != host_b.storage_dir


def test_lane_subscribe_requires_lane_uses(tmp_path):
    # replaced the never-delivering subscribe/emit streams with lanes:
    # subscribing is gated by the manifest's laneUses (same property: gated).
    from lens.bus import LaneBus
    from lens.bus.registry import BusRefused

    bus = LaneBus(tmp_path / "data")
    owner = _manifest_for(tmp_path, "lens.owner", {"lanes": [{"name": "items", "kind": "event", "types": {"item.changed": {"type": "object"}}}]})
    bus.registry.register("lens.owner", *__import__("lens.bus.declarations", fromlist=["x"]).parse_manifest_lanes(owner.id, owner.lanes, owner.lane_uses))
    stranger = _manifest_for(tmp_path, "lens.noevents", {"capabilities": []})
    bus.registry.register("lens.noevents", [], [])
    host = BackendHost(stranger, lane_bus=bus)
    with pytest.raises(BusRefused) as err:
        host.lanes.subscribe("lens.owner/items", lambda e: None)
    assert err.value.reason == "undeclared_use"
    bus.close()


# -- loader: failure isolation + end-to-end -----------------------------------

def test_loader_isolates_failing_plugin(tmp_path):
    good = tmp_path / "lens.good"
    _write_manifest(good)
    bad = tmp_path / "lens.bad"
    _write_manifest(bad, {"capabilities": ["telepathy"]})
    registry = load_bundled_plugins(tmp_path)
    by_id = {p.plugin_id: p for p in registry.plugins}
    assert by_id["lens.good"].ok
    assert not by_id["lens.bad"].ok
    assert "telepathy" in by_id["lens.bad"].error


def test_loader_backend_registration_error_fails_alone(tmp_path):
    plugin_dir = tmp_path / "lens.boom"
    _write_manifest(plugin_dir, {
        "backend": {"kind": "python", "module": "lens_boom.backend"},
    })
    package = plugin_dir / "lens_boom"
    package.mkdir()
    (package / "__init__.py").write_text("")
    (package / "backend.py").write_text(
        "def register(host):\n    raise RuntimeError('kaboom')\n"
    )
    registry = load_bundled_plugins(tmp_path)
    plugin = registry.get("lens.boom")
    assert plugin is not None and not plugin.ok
    assert "kaboom" in plugin.error


def test_nexus_loads_through_the_real_loader(monkeypatch, tmp_path):
    """End-to-end: the REAL bundled lens.nexus plugin registers through the
    loader; nexus.threads dispatches against a mocked gateway."""
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "http://localhost:19999")
    registry = load_bundled_plugins(REPO_PLUGINS)
    nexus = registry.get("lens.nexus")
    assert nexus is not None and nexus.ok, nexus and nexus.error
    slides = registry.get("lens.slides")
    assert slides is not None and slides.ok, slides and slides.error
    assert "nexus.status" in _REGISTRY
    assert "nexus.threads" in _REGISTRY
    assert {
        wire.removeprefix("nexus.")
        for wire in _REGISTRY
        if wire.startswith("nexus.")
    } == NEXUS_COMMANDS

    import lens_nexus_plugin.backend as backend_module

    rows = [{"name": "core-leads", "members": ["operator"], "lastAt": None}]
    real_client = httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(
            lambda request: httpx.Response(200, json={"threads": rows})
        )
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    result = asyncio.new_event_loop().run_until_complete(
        dispatch("nexus.threads", {}, object())
    )
    payload = result.model_dump(by_alias=True)
    assert payload["threads"][0]["name"] == "core-leads"


# -- reviewer's audit (conformance gaps in 1027b86) ----------------------------

def test_loader_rejects_namespace_segment_collision(tmp_path):
    """lens.alpha + other.alpha share the wire namespace 'alpha' — the second
    plugin must fail its gate, not silently share the namespace."""
    _write_manifest(tmp_path / "lens.alpha")
    _write_manifest(tmp_path / "other.alpha")
    registry = load_bundled_plugins(tmp_path)
    by_id = {p.plugin_id: p for p in registry.plugins}
    assert by_id["lens.alpha"].ok
    assert not by_id["other.alpha"].ok
    assert 'already owned by plugin "lens.alpha"' in by_id["other.alpha"].error


def test_lane_publish_is_gated_to_declared_lanes(tmp_path):
    # publishing replaces emit; a plugin publishes only on lanes it may.
    from lens.bus import LaneBus
    from lens.bus.registry import BusRefused

    bus = LaneBus(tmp_path / "data")
    manifest = _manifest_for(tmp_path, "lens.noemit", {"capabilities": []})
    bus.registry.register("lens.noemit", [], [])
    host = BackendHost(manifest, lane_bus=bus)
    with pytest.raises(BusRefused) as err:
        host.lanes.publish("lens.core/plugins", "plugin.loaded", {"pluginId": "x"})
    assert err.value.reason == "publisher_not_allowed"
    bus.close()


def test_manifest_gate_refuses_a_bad_lane_with_the_fix(tmp_path):
    plugin_dir = tmp_path / "lens.badlane"
    _write_manifest(plugin_dir, {"lanes": [{"name": "Items", "kind": "event", "types": {"t": {"type": "object"}}}]})
    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    assert "lens-plugin.json#lanes[0].name" in str(err.value)
    assert "Use lowercase letters" in str(err.value)


def test_loader_registers_lanes_and_announces_plugins(tmp_path):
    from lens.bus import LaneBus

    bus = LaneBus(tmp_path / "data")
    seen = []
    bus.registry.register("lens.watch", [], __import__("lens.bus.declarations", fromlist=["x"]).parse_lane_uses("lens.watch", [{"lane": "lens.core/plugins"}]))
    bus.subscribe("lens.watch", "lens.core/plugins", seen.append)
    root = tmp_path / "plugins"
    _write_manifest(root / "lens.laned", {"lanes": [{"name": "items", "kind": "event", "types": {"item.changed": {"type": "object"}}}]})
    load_bundled_plugins(root, lane_bus=bus)
    assert bus.registry.lane("lens.laned/items") is not None
    assert [(e.type, e.payload["pluginId"]) for e in seen] == [("plugin.loaded", "lens.laned")]
    bus.close()


def test_gate_process_backend_requires_command(tmp_path):
    plugin_dir = tmp_path / "lens.proc"
    _write_manifest(plugin_dir, {"backend": {"kind": "process"}})
    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    assert 'requires a command' in str(err.value)


def test_gate_rejects_loose_sidecar_shapes(tmp_path):
    plugin_dir = tmp_path / "lens.loose"
    _write_manifest(plugin_dir, {
        "capabilities": ["sidecar"],
        "sidecars": [{"id": "d", "command": ["x"], "restart": "no"}],
    })
    with pytest.raises(PluginGateError):
        load_manifest(plugin_dir)
    _write_manifest(plugin_dir, {
        "capabilities": ["sidecar"],
        "sidecars": [{"id": "d", "command": ["x"],
                      "health": {"kind": "tcp", "url": "x"}}],
    })
    with pytest.raises(PluginGateError):
        load_manifest(plugin_dir)


# -- nexus P2 writes + observe (through the loader-registered wires) -----------

def _nexus_env(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "http://localhost:19999")
    storage = tmp_path / "data" / "plugins" / "lens.nexus" / "storage.json"
    storage.parent.mkdir(parents=True, exist_ok=True)
    storage.write_text(json.dumps({
        "bearer": "test-token",
        "bearerGatewayUrl": "http://localhost:19999",
    }))
    load_bundled_plugins(REPO_PLUGINS)
    import lens_nexus_plugin.backend as backend_module
    return backend_module


def test_nexus_manual_gateway_command_registers_and_dispatches(monkeypatch, tmp_path):
    _nexus_env(monkeypatch, tmp_path)
    result = asyncio.new_event_loop().run_until_complete(
        dispatch("nexus.set_gateway_url", {"url": None}, object())
    )
    assert result == {"ok": True, "url": None, "source": "auto"}


def test_nexus_post_uses_the_messages_route(monkeypatch, tmp_path):
    backend_module = _nexus_env(monkeypatch, tmp_path)
    seen = {}

    # Provide the desktop identity normally supplied by the local daemon.
    async def carrier(origin):
        return "nx_sys_test_lens"

    def proof(target, body, action):
        assert (target, body, action) == ({"verb": "post", "thread": "core-leads"}, "hi", "human_send")
        return "test-proof"

    monkeypatch.setattr(backend_module.program_authority, "program_token", carrier)
    monkeypatch.setattr(backend_module.program_authority, "operator_proof", proof)

    def handler(request):
        assert request.headers["x-nexus-carrier-token"] == "nx_sys_test_lens"
        assert request.headers["x-nexus-operator-proof"] == "test-proof"
        seen["path"] = request.url.path
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"ok": True})

    real_client = httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    result = asyncio.new_event_loop().run_until_complete(
        dispatch("nexus.post", {"thread": "core-leads", "message": "hi"}, object())
    )
    assert result.model_dump()["ok"] is True
    assert seen["path"] == "/api/v1/messages"
    assert seen["body"] == {
        "to": {"verb": "post", "thread": "core-leads"},
        "body": "hi",
    }


def test_nexus_rename_thread_patches_the_thread_route(monkeypatch, tmp_path):
    """CH-1 regression: _patch_json once called self._client() without await
    ('cannot unpack non-iterable coroutine object'), killing rename_thread
    AND set_thread_description. This drives the PATCH path end-to-end."""
    backend_module = _nexus_env(monkeypatch, tmp_path)
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["path"] = request.url.path
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"ok": True})

    real_client = httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    result = asyncio.new_event_loop().run_until_complete(
        dispatch(
            "nexus.rename_thread",
            {"name": "smoke_thread", "newName": "smoke-renamed"},
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen["method"] == "PATCH"
    assert seen["path"] == "/api/v1/threads/smoke_thread"
    assert seen["body"] == {"name": "smoke-renamed"}


def test_nexus_compact_uses_the_structured_session_command(monkeypatch, tmp_path):
    """The real plugin host keeps Compact on the structured session lane;
    it never injects a literal ``/compact`` prompt."""
    _nexus_env(monkeypatch, tmp_path)
    import lens_nexus_plugin.projections.observe as observe_module

    seen = {}

    class Reader:
        def send_command(self, command, *, args, client_command_id):
            seen.update({
                "command": command,
                "args": args,
                "clientCommandId": client_command_id,
            })

        def command_result(self, client_command_id):
            if client_command_id != seen.get("clientCommandId"):
                return None
            return {
                "t": "command.done",
                "clientCommandId": client_command_id,
                "ok": True,
            }

    monkeypatch.setattr(
        observe_module.ObserveRegistry,
        "ensure",
        lambda self, *_args, **_kwargs: Reader(),
    )
    result = asyncio.new_event_loop().run_until_complete(
        dispatch(
            "nexus.compact",
            {"name": "ellie", "agentId": "a_ellie", "sessionId": "s_ellie"},
            object(),
        )
    )
    assert result.model_dump()["ok"] is True
    assert seen["command"] == "compact"
    assert seen["args"] is None


def test_nexus_register_posts_identity(monkeypatch, tmp_path):
    backend_module = _nexus_env(monkeypatch, tmp_path)
    seen = {}

    def handler(request):
        seen["path"] = request.url.path
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={})

    real_client = httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    asyncio.new_event_loop().run_until_complete(
        dispatch("nexus.register", {"name": "Operator One"}, object())
    )
    assert seen["path"] == "/api/v1/register"
    assert seen["body"] == {"name": "Operator One"}


def test_observe_tail_projects_reader_events(monkeypatch, tmp_path):
    _nexus_env(monkeypatch, tmp_path)
    import lens_nexus_plugin.projections.observe as observe_module

    class Reader:
        live = True
        turn_active = False

        @staticmethod
        def tail():
            return [
                {"type": "text", "text": "hello", "role": "agent", "when": 5},
                {"type": "text", "text": "status?", "role": "operator", "when": 4},
            ]

        @staticmethod
        def queue_snapshot():
            return {"commands": [], "turnActive": False}

    monkeypatch.setattr(
        observe_module.ObserveRegistry,
        "ensure",
        lambda self, *_args, **_kwargs: Reader(),
    )
    result = asyncio.new_event_loop().run_until_complete(
        dispatch("nexus.observe_tail", {"name": "liv"}, object())
    )
    events = result.model_dump(by_alias=True)["events"]
    assert {e["text"] for e in events} == {"hello", "status?"}
    roles = {e["text"]: e["role"] for e in events}
    assert roles["status?"] == "operator" and roles["hello"] == "agent"


def test_default_plugins_root_is_the_repo_plugins_dir():
    """Regression: parents[3] pointed at src-tauri/plugins — the bridge booted
    with ZERO plugins and every nexus.* invoke died 'unknown command'."""
    from lens.plugin.loader import _default_plugins_root

    root = _default_plugins_root()
    assert root == REPO_PLUGINS
    assert (root / "lens.nexus" / "lens-plugin.json").is_file()


def test_space_requires_manifest_declaration(tmp_path, monkeypatch):
    """C23 I1: folder spaces exist only when declared in dataSpaces."""
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    host = BackendHost(
        _manifest_for(tmp_path, "lens.nospace", {"capabilities": ["storage"]})
    )
    with pytest.raises(PluginGateError) as err:
        _ = host.space("sessions")
    assert "dataSpaces" in str(err.value)


def test_space_requires_storage_capability(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    host = BackendHost(
        _manifest_for(
            tmp_path,
            "lens.nocap",
            {"capabilities": [], "dataSpaces": [{"slug": "sessions"}]},
        )
    )
    with pytest.raises(PluginGateError) as err:
        _ = host.space("sessions")
    assert 'Add "storage"' in str(err.value)


def test_space_is_kernel_provisioned_and_plugin_scoped(tmp_path, monkeypatch):
    """C23 I2: the kernel owns WHERE — plugins never derive data paths."""
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    host = BackendHost(
        _manifest_for(
            tmp_path,
            "lens.spaced",
            {"capabilities": ["storage"], "dataSpaces": [{"slug": "sessions"}]},
        )
    )
    root = host.space("sessions")
    assert root.is_dir()
    assert root == tmp_path / "data" / "plugins" / "lens.spaced" / "spaces" / "sessions"



def test_pact_provision_requires_uses_declaration(tmp_path):
    host = BackendHost(_manifest_for(tmp_path, "lens.nopact", {"capabilities": []}))
    with pytest.raises(PluginGateError) as err:
        _ = host.pact
    assert 'Add "pact"' in str(err.value)


def test_pact_provision_hands_the_kernels_engine(tmp_path):
    host = BackendHost(_manifest_for(tmp_path, "lens.pactuser", {"uses": ["pact"]}))
    import pactree

    assert host.pact is pactree


@pytest.mark.asyncio
async def test_project_message_ingress_stamps_the_declared_provider_and_fleet_kind(monkeypatch):
    from unittest.mock import AsyncMock
    from lens.domains.comments import delivery

    host = BackendHost(load_manifest(REPO_PLUGINS / "lens.nexus"))
    filed = AsyncMock(return_value=True)
    monkeypatch.setattr(delivery, "file_thread_reply", filed, raising=False)
    evidence = dict(source="http://gateway", sender_id="a_sender", message_id="msg",
                    body="message", app_handle=object())
    assert await host.receive_project_message("nexus", kind="nexus-agent", **evidence)
    filed.assert_awaited_once_with(provider_id="lens.nexus", integration_id="nexus", kind="nexus-agent", **evidence)
    assert not await host.receive_project_message("other", kind="nexus-agent", **evidence)
    assert not await host.receive_project_message("nexus", kind="other", **evidence)
    assert filed.await_count == 1


@pytest.mark.asyncio
async def test_project_message_ingress_routes_ticket_update_with_declared_provider(monkeypatch):
    import json
    from unittest.mock import AsyncMock
    from lens.domains.projects import action_item_updates

    host = BackendHost(load_manifest(REPO_PLUGINS / "lens.nexus"))
    filed = AsyncMock(return_value=True)
    monkeypatch.setattr(action_item_updates, "file_ticket_update", filed, raising=False)
    envelope = json.dumps({
        "type": "ticket-update",
        "source": "action-board",
        "v": 1,
        "ticket": "T-278",
        "kind": "note",
        "body": "Progress update",
    })
    evidence = dict(source="http://gateway", sender_id="inspector", message_id="msg_u1",
                    body=envelope, app_handle=object(), channel="ticket-updates")
    assert await host.receive_project_message("nexus", kind="nexus-agent", **evidence)
    filed.assert_awaited_once_with(provider_id="lens.nexus", integration_id="nexus", kind="nexus-agent", **evidence)
    assert not await host.receive_project_message("other", kind="nexus-agent", **evidence)
    assert not await host.receive_project_message("nexus", kind="other", **evidence)
    assert filed.await_count == 1


def test_active_agent_inventory_seat_requires_fleet_capability_and_disposes(tmp_path):
    from lens.plugin import agent_inventory

    agent_inventory.clear_providers()
    try:
        denied = BackendHost(_manifest_for(tmp_path, "lens.nofleet", {"capabilities": ["storage"]}))
        with pytest.raises(PluginGateError) as err:
            denied.register_active_agent_inventory(lambda provider, app: {"status": "available", "agents": []})
        assert 'Add "events:fleet"' in str(err.value)
        assert agent_inventory.registered_providers() == []

        allowed = BackendHost(_manifest_for(tmp_path, "lens.fleet", {"capabilities": ["events:fleet"]}))
        contributor = lambda provider, app: {"status": "available", "agents": []}
        allowed.register_active_agent_inventory(contributor)
        assert agent_inventory.registered_providers() == [("lens.fleet", contributor)]

        allowed.dispose()
        assert agent_inventory.registered_providers() == []
    finally:
        agent_inventory.clear_providers()


def test_nexus_plugin_registers_active_agent_inventory_seat(monkeypatch, tmp_path):
    from lens.plugin import agent_inventory

    agent_inventory.clear_providers()
    try:
        _nexus_env(monkeypatch, tmp_path)
        assert any(plugin_id == "lens.nexus" for plugin_id, _ in agent_inventory.registered_providers())
    finally:
        agent_inventory.clear_providers()


def test_nexus_loads_as_core_module_and_emits_structured_log(monkeypatch, tmp_path):
    from lens import trace_context
    from lens.plugin import loader as plugin_loader

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", "http://localhost:19999")
    events = []
    monkeypatch.setattr(
        trace_context,
        "emit_lens_nexus_event",
        lambda event, **fields: events.append((event, fields)),
    )
    loaded = load_bundled_plugins(REPO_PLUGINS)
    assert "lens.nexus" in plugin_loader.CORE_MODULE_PLUGIN_IDS
    nexus_loaded = loaded.get("lens.nexus")
    assert nexus_loaded is not None
    assert nexus_loaded.is_core_module is True
    assert any(
        ev == "lens.core.module_loaded"
        and (fields.get("data") or {}).get("moduleId") == "lens.nexus"
        for ev, fields in events
    )
