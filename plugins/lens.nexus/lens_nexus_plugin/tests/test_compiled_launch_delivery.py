"""tests: end-to-end revision 2 compiled launchConfig revision 1 delivery into Nexus launch,
resume, restart, durable role skills cascade, and multi-project role assignment."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.agent_config import AgentConfigStore
from lens_nexus_plugin.bridge_models import (
    NexusAgentLaunchArgs,
    NexusAgentLifecycleSubmitArgs,
    NexusSetAgentJobRoleArgs,
)


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage: _MemStorage) -> None:
        self.storage = storage
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any) -> None:
        self.commands[fn.__name__] = fn


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_durable_role_skills_participate_in_cascade_provenance_and_project_delta(
    tmp_path: Path,
) -> None:
    storage = _MemStorage()
    store = AgentConfigStore(storage, data_home=tmp_path)
    store.set_project_member("proj-lens", "a-bystander", role_id="builder", set_default_project=True)

    _write_json(
        tmp_path / "role-defaults.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {
                "builder": {
                    "skills": ["crit", "code-review"],
                    "hubGrants": {"playwright": "allow"},
                }
            },
        },
    )
    _write_json(
        tmp_path / "projects" / "proj-lens" / "roles.json",
        {
            "version": 1,
            "revision": 1,
            "baseSkills": ["nexus-bus", "lens-commands"],
            "roles": {
                "builder": {
                    "skills": ["lens-qa"],
                    "disabledSkills": ["code-review"],
                }
            },
        },
    )

    # Agent globally turns off `crit` (role default)
    store.set_scope("agent:a-bystander", skills={"crit": {"enabled": False}})
    # Project re-enables `crit` for Reviewer here, and disables `lens-qa` here
    store.set_scope(
        "project:proj-lens/agent:a-bystander",
        skills={
            "crit": {"enabled": True},
            "lens-qa": {"enabled": False},
        },
    )

    eff = store.resolve_effective_view(
        harness="claude", project="proj-lens", agent_id="a-bystander"
    )
    skills_prov = eff["provenance"]["skills"]
    assert skills_prov["crit"]["state"] == "added_here"
    assert skills_prov["crit"]["reEnabledHere"] is True
    assert skills_prov["crit"]["originSource"] == "role:builder"
    assert skills_prov["lens-qa"]["state"] == "removed_here"
    assert skills_prov["lens-qa"]["originSource"] == "project:proj-lens/role:builder"
    assert skills_prov["code-review"]["enabled"] is False
    assert eff["projectDelta"]["added"]["skills"] == ["crit"]
    assert eff["projectDelta"]["removed"]["skills"] == ["lens-qa"]
    assert "nexus-bus" in eff["effectiveSkillNames"]
    assert "crit" in eff["effectiveSkillNames"]
    assert "lens-qa" not in eff["effectiveSkillNames"]


def test_agent_launch_delivers_compiled_launch_config_and_registers_project_member(
    tmp_path: Path, monkeypatch
) -> None:
    data_home = tmp_path / "lens-data"
    _write_text(data_home / "team-rules.md", "Global team rule.")
    _write_text(
        data_home / "projects" / "proj-lens" / "skills" / "lens-projects" / "SKILL.md",
        "Project lens instructions.",
    )
    _write_text(
        data_home / "projects" / "proj-lens" / "skills" / "role-builder" / "SKILL.md",
        "Builder role brief.",
    )
    _write_json(
        data_home / "role-defaults.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {
                "builder": {
                    "skills": ["crit"],
                    "mcpServers": {
                        "github": {
                            "enabled": True,
                            "spec": {"type": "http", "url": "https://api.github.com/mcp"},
                        }
                    },
                    "hubGrants": {"playwright": "allow", "memory": "allow"},
                }
            },
        },
    )

    storage = _MemStorage({"project": "wrong-default-project"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: data_home)

    store = backend._require_agent_config_store()
    # Pre-stage agent-level custom MCP tombstone + per-member project override for named launch `reviewer`
    store.set_scope(
        "agent:bystander",
        mcp_servers={"github": {"enabled": False}},
    )
    store.set_scope(
        "project:proj-lens/agent:bystander",
        instructions="Member addendum for bystander in proj-lens.",
    )

    captured_spawn: dict[str, Any] = {}

    async def _fake_launch_ingress(spawn_request, **kwargs):
        captured_spawn.update(spawn_request)
        return {"sessionId": "s_bystander_1", "agentId": "a_bystander_1", "name": "bystander"}

    async def _fake_patch_affordances(*args, **kwargs):
        return None

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", _fake_launch_ingress)
    monkeypatch.setattr(backend, "_patch_lens_agent_affordances", _fake_patch_affordances)

    res = asyncio.run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="claude",
                name="bystander",
                project="proj-lens",
                role="builder",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert res.name == "bystander"
    assert res.session_id == "s_bystander_1"

    lc = captured_spawn["launchConfig"]
    assert lc["version"] == 1
    # Shipped Claude default preserved
    assert lc["settings"]["promptSuggestionEnabled"] is False
    # Agent tombstoned github, not re-enabled in project -> absent from wire mcpServers
    assert "mcpServers" not in lc
    # Nexus MCP Hub is the sole grant authority: launchConfig must never carry hubGrants.
    assert "hubGrants" not in lc
    # Standing instructions compiled from disk + member addendum
    inst_text = lc["instructions"]["text"]
    assert "Global team rule." in inst_text
    assert "Project lens instructions." in inst_text
    assert "Builder role brief." in inst_text
    assert "Member addendum for bystander in proj-lens." in inst_text
    assert lc["instructions"]["roleId"] == "builder"
    assert lc["instructions"]["projectId"] == "proj-lens"

    # Launched agent registered in multi-project `projectMembers` + `agentDefaultProject`
    snap = store.snapshot()
    member_rec = snap["projectMembers"]["proj-lens"]["a_bystander_1"]
    assert member_rec["roleId"] == "builder"
    assert isinstance(member_rec.get("joinedAt"), int) and member_rec["joinedAt"] > 0
    assert snap["agentDefaultProject"]["a_bystander_1"] == "proj-lens"


def test_agent_lifecycle_submit_delivers_launch_config_without_extra_show_round_trip(
    tmp_path: Path, monkeypatch
) -> None:
    data_home = tmp_path / "lens-data"
    _write_text(
        data_home / "projects" / "proj-a" / "skills" / "role-reviewer" / "SKILL.md",
        "Reviewer instructions for proj-a.",
    )
    _write_json(
        data_home / "role-defaults.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {
                "reviewer": {
                    "hubGrants": {"memory": "allow"},
                }
            },
        },
    )

    storage = _MemStorage({"project": "proj-b"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: data_home)

    store = backend._require_agent_config_store()
    store.set_project_member("proj-a", "a_tester", role_id="reviewer", set_default_project=True)
    store.set_scope(
        "agent:a_tester",
        settings={"claude": {"verbose": True}},
    )
    store.set_scope(
        "project:proj-a/agent:a_tester",
        instructions="Proj-a reviewer override.",
    )

    submitted_calls: list[dict[str, Any]] = []
    show_calls = 0

    class _FakePortable:
        def __init__(self, data: dict[str, Any]) -> None:
            self._data = data

        def model_dump(self, by_alias: bool = True) -> dict[str, Any]:
            return self._data

    class _FakeAgents:
        async def show(self, agent_id: str) -> _FakePortable:
            nonlocal show_calls
            show_calls += 1
            raise AssertionError("agent_lifecycle_submit must not issue extra agents.show calls")

        async def submit_lifecycle(self, agent_id, session_id, action, **kwargs):
            submitted_calls.append(
                {
                    "agent_id": agent_id,
                    "session_id": session_id,
                    "action": action,
                    "kwargs": kwargs,
                }
            )
            return _FakePortable(
                {
                    "commandId": f"cmd_{action}",
                    "status": "pending",
                    "createdAt": 1000,
                    "revision": 1,
                    "seq": 1,
                }
            )

    class _FakeClient:
        agents = _FakeAgents()

    async def _fake_lifecycle_client(**kwargs):
        return _FakeClient(), (lambda: None)

    monkeypatch.setattr(backend, "_lifecycle_operation_client", _fake_lifecycle_client)

    for action in ("resume", "restart"):
        asyncio.run(
            backend.agent_lifecycle_submit(
                NexusAgentLifecycleSubmitArgs(
                    agentId="a_tester",
                    sessionId="s_tester_live",
                    harness="claude",
                    action=action,  # type: ignore[arg-type]
                ),
                None,  # type: ignore[arg-type]
            )
        )

    assert show_calls == 0
    assert len(submitted_calls) == 2
    for call in submitted_calls:
        lc = call["kwargs"]["launch_config"]
        # Harness settings delivered cleanly when caller supplies harness from in-memory snapshot
        assert lc["settings"]["promptSuggestionEnabled"] is False
        assert lc["settings"]["verbose"] is True
        # Used durable project `proj-a` (NOT host.storage["project"] == "proj-b")
        assert lc["instructions"]["projectId"] == "proj-a"
        assert lc["instructions"]["roleId"] == "reviewer"
        assert "Reviewer instructions for proj-a." in lc["instructions"]["text"]
        assert "Proj-a reviewer override." in lc["instructions"]["text"]
        assert "hubGrants" not in lc


def test_set_agent_job_role_with_project_updates_only_that_project_member(
    monkeypatch,
) -> None:
    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    store = backend._require_agent_config_store()
    store.set_project_member("proj-a", "a_auditor", role_id="builder", set_default_project=True)
    store.set_project_member("proj-b", "a_auditor", role_id="reviewer")

    class _FakeClient:
        configured_gateway = "http://127.0.0.1:7777"
        auth = None

    async def _fake_source_client(_url):
        return _FakeClient()

    async def _fake_patch_json(*args, **kwargs):
        return {"ok": True}

    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_patch_json", _fake_patch_json)

    asyncio.run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(
                agentRef="a_auditor",
                jobRole="pm",
                project="proj-b",
            ),
            None,  # type: ignore[arg-type]
        )
    )

    snap = store.snapshot()
    assert snap["projectMembers"]["proj-a"]["a_auditor"]["roleId"] == "builder"
    assert snap["projectMembers"]["proj-b"]["a_auditor"]["roleId"] == "pm"
    assert isinstance(snap["projectMembers"]["proj-b"]["a_auditor"].get("joinedAt"), int)
    assert snap["agentDefaultProject"]["a_auditor"] == "proj-a"

    # Per-member extra instructions surface on effective.memberInstructions (Project Team)
    store.set_scope(
        "project:proj-b/agent:a_auditor",
        instructions="Always coordinate release notes with PM before tagging.",
    )
    eff_with = store.resolve_effective_view(
        harness="claude", project="proj-b", agent_id="a_auditor"
    )
    assert eff_with["memberInstructions"] == "Always coordinate release notes with PM before tagging."
    assert eff_with["provenance"]["instructions"]["hasMemberInstructions"] is True
    assert "Always coordinate release notes with PM before tagging." in eff_with["launchConfig"]["instructions"]["text"]

    store.set_scope("project:proj-b/agent:a_auditor", clear_instructions=True)
    eff_cleared = store.resolve_effective_view(
        harness="claude", project="proj-b", agent_id="a_auditor"
    )
    assert eff_cleared["memberInstructions"] is None
    assert eff_cleared["provenance"]["instructions"]["hasMemberInstructions"] is False


def test_role_change_and_removal_sync_live_launch_config_and_canonical_project_id(
    tmp_path: Path, monkeypatch
):
    from lens_nexus_plugin.bridge_models import NexusAgentConfigSetProjectMemberArgs

    data_home = tmp_path / "lens-data"
    (data_home / "team-rules.md").parent.mkdir(parents=True, exist_ok=True)
    (data_home / "team-rules.md").write_text("# Team Rules\nFollow checks.", encoding="utf-8")

    host = _FakeHost(_MemStorage())
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(
        backend, "_standing_instructions_data_home", staticmethod(lambda: data_home)
    )

    # 1. Launching with projectId stores membership under canonical projectId while tagging display project name.
    spawn_calls: list[dict] = []
    affordance_patches: list[tuple[str, dict]] = []

    async def fake_spawn(spawn_req, **_kw):
        spawn_calls.append(spawn_req)
        return {"sessionId": "s_worker_1", "agentId": "a_worker_1", "name": "worker"}

    async def fake_patch_affordances(agent_ref, patch, **_kw):
        affordance_patches.append((agent_ref, patch))

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_spawn)
    monkeypatch.setattr(backend, "_patch_lens_agent_affordances", fake_patch_affordances)

    asyncio.run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="agy",
                name="worker",
                project="Workspace Display",
                projectId="proj-uuid-1",
                role="reviewer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    snap = backend._agent_config_store().snapshot()
    assert snap["projectMembers"]["proj-uuid-1"]["a_worker_1"]["roleId"] == "reviewer"
    assert "Workspace Display" not in snap["projectMembers"]
    assert affordance_patches == [("worker", {"project": "Workspace Display", "role": "reviewer"})]
    assert spawn_calls[0]["launchConfig"]["instructions"]["projectId"] == "proj-uuid-1"
    assert spawn_calls[0]["launchConfig"]["instructions"]["roleId"] == "reviewer"

    # 2. Live role switch and removal push PUT /api/v1/agents/:id/launch-config with updated or cleared role.
    put_calls: list[tuple[str, dict]] = []

    class _Shown:
        def model_dump(self, by_alias: bool = True):
            return {
                "agent": {"agentId": "a_worker_1", "defaultHarness": "agy"},
                "runtimes": [
                    {
                        "runtimeId": "s_worker_1",
                        "harness": "agy",
                        "transport": "acp",
                        "active": True,
                        "remote": False,
                    }
                ],
            }

    class _Agents:
        async def show(self, agent_id: str):
            return _Shown()

    class _Nexus:
        agents = _Agents()

    async def fake_nexus():
        return _Nexus()

    async def fake_put(path: str, payload: dict, **_kw):
        put_calls.append((path, payload))
        return {
            "sessionId": payload["sessionId"],
            "applied": True,
            "report": {
                "harness": "agy",
                "mode": "headless",
                "instructions": {
                    "support": "workaround",
                    "mechanism": "AGENTS.md",
                    "survivesCompaction": True,
                },
                "skills": {"support": "native", "mechanism": "skills", "survivesCompaction": True},
                "mcpTools": {"support": "native", "mechanism": "hub", "survivesCompaction": True},
                "builtinTools": {
                    "support": "unsupported",
                    "mechanism": "none",
                    "survivesCompaction": False,
                },
                "liveUpdateApplied": True,
                "restartRequired": False,
                "limitations": ["Antigravity cannot restrict built-in tools per role."],
            },
        }

    monkeypatch.setattr(backend, "_nexus", fake_nexus)
    monkeypatch.setattr(backend, "_put_json", fake_put)

    changed = asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-uuid-1",
                agentId="a_worker_1",
                roleId="designer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert changed.role_delivery is not None
    assert changed.role_delivery["liveUpdateApplied"] is True
    assert len(put_calls) == 1
    assert put_calls[0][0] == "/api/v1/agents/a_worker_1/launch-config"
    assert put_calls[0][1]["sessionId"] == "s_worker_1"
    assert put_calls[0][1]["launchConfig"]["instructions"]["roleId"] == "designer"
    assert "Designer" in put_calls[0][1]["launchConfig"]["instructions"]["text"]

    # Remove the role: pushed launchConfig drops roleId and role text cleanly.
    asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-uuid-1",
                agentId="a_worker_1",
                roleId=None,
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert len(put_calls) == 2
    cleared_inst = put_calls[1][1]["launchConfig"]["instructions"]
    assert "roleId" not in cleared_inst
    assert "Designer" not in cleared_inst["text"]
    assert "Follow checks." in cleared_inst["text"]

    # 3. Two-project isolation during live sync: secondary project edit does not overwrite active
    # project's live session, while removing the active default project promotes and syncs the
    # remaining project's role.
    asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-uuid-2",
                agentId="a_worker_1",
                roleId="reviewer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert len(put_calls) == 2  # proj-uuid-1 is still default, so proj-uuid-2 did not overwrite live session

    asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-uuid-1",
                agentId="a_worker_1",
                remove=True,
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert len(put_calls) == 3
    promoted_inst = put_calls[2][1]["launchConfig"]["instructions"]
    assert promoted_inst["projectId"] == "proj-uuid-2"
    assert promoted_inst["roleId"] == "reviewer"
    assert "Reviewer" in promoted_inst["text"]


def test_live_role_sync_rejects_gateway_or_viewer_switch_ambiguous_or_inactive_runtime_and_compile_error(
    tmp_path: Path, monkeypatch
):
    import httpx
    from lens_nexus_plugin.bridge_models import NexusAgentConfigSetProjectMemberArgs

    # 1. Gateway / viewer switch between agents.show and PUT refuses PUT while keeping saved membership.
    storage = _MemStorage(
        {
            "gatewayUrl": "http://127.0.0.1:4100",
            "authGatewayUrl": "http://127.0.0.1:4100",
            "humanCookie": "cookie_operator_a",
            "csrfToken": "csrf_operator_a",
        }
    )
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", staticmethod(lambda: tmp_path))
    monkeypatch.setattr(backend, "_ensure_local_operator_auth", lambda *_a, **_kw: asyncio.sleep(0))

    seen_requests: list[tuple[str, str]] = []
    switch_mode = {"kind": "viewer"}

    def _switch_handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append((request.method, str(request.url)))
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_switch":
            # Simulate a viewer or Gateway switch landing mid-sync before PUT is dispatched.
            if switch_mode["kind"] == "viewer":
                storage.set("humanCookie", "cookie_operator_b")
                storage.set("csrfToken", "csrf_operator_b")
            else:
                storage.set("gatewayUrl", "http://127.0.0.1:4200")
            return httpx.Response(
                200,
                json={
                    "agent": {
                        "agentId": "a_switch",
                        "name": "switcher",
                        "defaultHarness": "agy",
                    },
                    "runtimes": [
                        {
                            "runtimeId": "s_switch_1",
                            "harness": "agy",
                            "transport": "acp",
                            "active": True,
                            "remote": False,
                        }
                    ],
                },
            )
        return httpx.Response(500, json={"error": "unexpected PUT after switch"})

    real_async_client = backend_module.httpx.AsyncClient

    def _mock_async_client(**kwargs):
        kwargs["transport"] = httpx.MockTransport(_switch_handler)
        return real_async_client(**kwargs)

    async def _fake_resolve_gateway():
        return storage.get("gatewayUrl"), "configured"

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", _mock_async_client)
    monkeypatch.setattr(backend, "_resolve_gateway", _fake_resolve_gateway)

    switch_res = asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-switch",
                agentId="a_switch",
                roleId="reviewer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert switch_res.project_members["proj-switch"]["a_switch"]["roleId"] == "reviewer"
    assert switch_res.role_delivery is not None
    assert switch_res.role_delivery["liveUpdateApplied"] is False
    assert any(method == "GET" and "/api/v1/agents/a_switch" in url for method, url in seen_requests)
    assert all(method != "PUT" for method, _ in seen_requests)

    # 1b. Gateway URL switch mid-sync also refuses PUT while keeping saved membership.
    seen_requests.clear()
    switch_mode["kind"] = "gateway"
    gw_switch_res = asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-switch",
                agentId="a_switch",
                roleId="designer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert gw_switch_res.project_members["proj-switch"]["a_switch"]["roleId"] == "designer"
    assert gw_switch_res.role_delivery is not None
    assert gw_switch_res.role_delivery["liveUpdateApplied"] is False
    assert any(method == "GET" and "/api/v1/agents/a_switch" in url for method, url in seen_requests)
    assert all(method != "PUT" for method, _ in seen_requests)

    # 2. Inactive-only and ambiguous (2 active local) runtimes never dispatch PUT.
    put_calls: list[tuple[str, dict]] = []
    runtimes_fixture: list[dict] = []

    class _Shown:
        def model_dump(self, by_alias: bool = True):
            return {
                "agent": {"agentId": "a_rt", "defaultHarness": "agy"},
                "runtimes": list(runtimes_fixture),
            }

    class _Agents:
        async def show(self, agent_id: str):
            return _Shown()

    class _Nexus:
        agents = _Agents()

    async def _fake_nexus():
        backend._portable_scope = None
        return _Nexus()

    async def _fake_put(path: str, payload: dict, **_kw):
        put_calls.append((path, payload))
        return {"applied": True}

    host2 = _FakeHost(_MemStorage())
    backend2 = backend_module.NexusBackend(host2)
    monkeypatch.setattr(backend2, "_standing_instructions_data_home", staticmethod(lambda: tmp_path))
    monkeypatch.setattr(backend2, "_nexus", _fake_nexus)
    monkeypatch.setattr(backend2, "_put_json", _fake_put)

    # 2a. Only inactive local runtime -> deferred, no PUT.
    runtimes_fixture[:] = [
        {
            "runtimeId": "s_offline",
            "harness": "agy",
            "transport": "acp",
            "active": False,
            "remote": False,
        }
    ]
    inactive_res = asyncio.run(
        backend2.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-rt",
                agentId="a_rt",
                roleId="reviewer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert inactive_res.project_members["proj-rt"]["a_rt"]["roleId"] == "reviewer"
    assert inactive_res.role_delivery is not None
    assert inactive_res.role_delivery["liveUpdateApplied"] is False
    assert put_calls == []

    # 2b. Two active local runtimes (ambiguous) -> deferred, no PUT.
    runtimes_fixture[:] = [
        {"runtimeId": "s_act_1", "harness": "agy", "transport": "acp", "active": True, "remote": False},
        {"runtimeId": "s_act_2", "harness": "agy", "transport": "acp", "active": True, "remote": False},
    ]
    ambig_res = asyncio.run(
        backend2.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-rt",
                agentId="a_rt",
                roleId="designer",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert ambig_res.project_members["proj-rt"]["a_rt"]["roleId"] == "designer"
    assert ambig_res.role_delivery is not None
    assert ambig_res.role_delivery["liveUpdateApplied"] is False
    assert put_calls == []

    # 3. Compilation error after membership save returns saved membership with live update deferred.
    runtimes_fixture[:] = [
        {"runtimeId": "s_act_only", "harness": "agy", "transport": "acp", "active": True, "remote": False},
    ]

    def _boom_compile(**_kw):
        raise ValueError("compiled standing instructions exceed limit")

    monkeypatch.setattr(backend2, "resolve_agent_launch_config", _boom_compile)
    compile_err_res = asyncio.run(
        backend2.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-rt",
                agentId="a_rt",
                roleId="pm",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert compile_err_res.project_members["proj-rt"]["a_rt"]["roleId"] == "pm"
    assert compile_err_res.role_delivery is not None
    assert compile_err_res.role_delivery["liveUpdateApplied"] is False
    assert put_calls == []
