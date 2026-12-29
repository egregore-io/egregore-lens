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

    # 3. Multi-project isolation during live sync: adding a second project syncs BOTH projects
    # inside clearly separated sections without mixing roles, and removing the first project
    # drops it completely and promotes the remaining project to single-project delivery.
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
    assert len(put_calls) == 3
    multi_inst = put_calls[2][1]["launchConfig"]["instructions"]
    assert "projectId" not in multi_inst
    assert "roleId" not in multi_inst
    assert "## Project Roles" in multi_inst["text"]
    assert "## Project: proj-uuid-1" in multi_inst["text"]
    assert "No role assigned in this project." in multi_inst["text"]
    assert "## Project: proj-uuid-2" in multi_inst["text"]
    assert "Reviewer" in multi_inst["text"]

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
    assert len(put_calls) == 4
    promoted_inst = put_calls[3][1]["launchConfig"]["instructions"]
    assert promoted_inst["projectId"] == "proj-uuid-2"
    assert promoted_inst["roleId"] == "reviewer"
    assert "Reviewer" in promoted_inst["text"]
    assert "proj-uuid-1" not in promoted_inst["text"]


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


def test_multi_project_agent_delivers_isolated_roles_skills_and_live_sync_without_mixing(
    tmp_path: Path, monkeypatch
):
    import sqlite3
    from lens_nexus_plugin.bridge_models import NexusAgentConfigSetProjectMemberArgs

    data_home = tmp_path / "lens-data"
    _write_text(data_home / "team-rules.md", "Shared team charter.")
    _write_text(
        data_home / "projects" / "proj-alpha" / "skills" / "lens-projects" / "SKILL.md",
        "Alpha repository rules.",
    )
    _write_text(
        data_home / "projects" / "proj-alpha" / "skills" / "role-pm" / "SKILL.md",
        "Alpha PM brief.",
    )
    _write_text(
        data_home / "projects" / "proj-beta" / "skills" / "lens-projects" / "SKILL.md",
        "Beta repository rules.",
    )
    _write_text(
        data_home / "projects" / "proj-beta" / "skills" / "role-reviewer" / "SKILL.md",
        "Beta reviewer brief.",
    )
    _write_text(
        data_home / "projects" / "proj-alpha" / "skills" / "alpha-plan" / "SKILL.md",
        "---\nname: alpha-plan\n---\nAlpha planning skill.",
    )
    _write_text(
        data_home / "projects" / "proj-beta" / "skills" / "beta-audit" / "SKILL.md",
        "---\nname: beta-audit\n---\nBeta auditing skill.",
    )
    _write_text(
        data_home / "projects" / "proj-beta" / "skills" / "global-blocked" / "SKILL.md",
        "---\nname: global-blocked\n---\nBlocked globally.",
    )
    _write_json(
        data_home / "projects" / "proj-alpha" / "roles.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {"pm": {"skills": ["alpha-plan"]}},
        },
    )
    _write_json(
        data_home / "projects" / "proj-beta" / "roles.json",
        {
            "version": 1,
            "revision": 1,
            "roles": {"reviewer": {"skills": ["beta-audit", "global-blocked"]}},
        },
    )

    # Seed read-only ui-cache.sqlite3 with display names for both projects.
    cache_db = data_home / "cache" / "ui-cache.sqlite3"
    cache_db.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(cache_db) as conn:
        conn.execute("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, status TEXT)")
        conn.execute("INSERT INTO projects VALUES ('proj-alpha', 'Alpha App', 'active')")
        conn.execute("INSERT INTO projects VALUES ('proj-beta', 'Beta Service', 'active')")

    host = _FakeHost(_MemStorage({"gatewayUrl": "http://127.0.0.1:7777"}))
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", staticmethod(lambda: data_home))
    store = backend._require_agent_config_store()

    # Assign one agent to Alpha as PM (default) and Beta as Reviewer, with distinct member addenda.
    store.set_project_member("proj-alpha", "a_shared", role_id="pm", set_default_project=True)
    store.set_project_member("proj-beta", "a_shared", role_id="reviewer")
    store.set_scope("agent:a_shared", instructions="Agent global note.", skills={"global-blocked": {"enabled": False}})
    store.set_scope("project:proj-alpha/agent:a_shared", instructions="Alpha-only member note.")
    store.set_scope("project:proj-beta/agent:a_shared", instructions="Beta-only member note.")

    # 1. Single-project UI preview stays strictly isolated per project (no bleed between projects).
    alpha_view = store.resolve_effective_view(harness="agy", project="proj-alpha", agent_id="a_shared")
    beta_view = store.resolve_effective_view(harness="agy", project="proj-beta", agent_id="a_shared")
    assert alpha_view["roleId"] == "pm"
    assert "Alpha PM brief." in alpha_view["launchConfig"]["instructions"]["text"]
    assert "Beta reviewer brief." not in alpha_view["launchConfig"]["instructions"]["text"]
    assert "Beta-only member note." not in alpha_view["launchConfig"]["instructions"]["text"]
    assert beta_view["roleId"] == "reviewer"
    assert "Beta reviewer brief." in beta_view["launchConfig"]["instructions"]["text"]
    assert "Alpha PM brief." not in beta_view["launchConfig"]["instructions"]["text"]
    assert "Alpha-only member note." not in beta_view["launchConfig"]["instructions"]["text"]

    # 2. Runtime launchConfig delivers BOTH projects with explicit isolation, display names,
    #    both role skills, global team rules once, and respects agent-level disables.
    runtime_lc = backend.resolve_agent_launch_config(harness="agy", project="proj-alpha", agent_id="a_shared")
    assert runtime_lc is not None
    inst = runtime_lc["instructions"]
    assert "projectId" not in inst
    assert "roleId" not in inst
    text = inst["text"]
    assert text.count("Shared team charter.") == 1
    assert text.count("Agent global note.") == 1
    assert "## Project Roles" in text
    assert "**Alpha App (proj-alpha)**: **PM** (`pm`)" in text
    assert "**Beta Service (proj-beta)**: **Reviewer** (`reviewer`)" in text
    assert "## Project: Alpha App (proj-alpha)" in text
    assert "Alpha repository rules." in text
    assert "Alpha PM brief." in text
    assert "Alpha-only member note." in text
    assert "## Project: Beta Service (proj-beta)" in text
    assert "Beta repository rules." in text
    assert "Beta reviewer brief." in text
    assert "Beta-only member note." in text
    skill_names = {s["name"] for s in runtime_lc.get("skills") or []}
    assert "alpha-plan" in skill_names
    assert "beta-audit" in skill_names
    assert "global-blocked" not in skill_names

    # 3. Live sync on secondary project role update, role clear, and removal pushes to Nexus
    #    while preserving Alpha as primary; set_agent_job_role on Beta never clobbers global metadata,
    #    validates expectedGatewayUrl before writing, retains pinned source through dispatch, and surfaces
    #    persistence errors instead of returning ok=True.
    import httpx
    import pytest
    PluginCommandError = backend_module.PluginCommandError

    put_calls: list[dict[str, Any]] = []
    patch_calls: list[tuple[str, dict[str, Any]]] = []

    class _FakePortable:
        class _Agents:
            async def show(self, _aid: str):
                class _Shown:
                    def model_dump(self, by_alias: bool = True):
                        return {
                            "agent": {"agentId": "a_shared", "defaultHarness": "agy"},
                            "runtimes": [
                                {"runtimeId": "s_shared_1", "harness": "agy", "transport": "acp", "active": True, "remote": False}
                            ],
                        }
                return _Shown()
        agents = _Agents()

    async def _fake_nexus():
        return _FakePortable()

    async def _fake_put(_path: str, payload: dict[str, Any], **_kw: Any):
        put_calls.append(payload)
        return {"report": {"harness": "agy", "mode": "headless", "liveUpdateApplied": True, "restartRequired": False, "limitations": []}}

    async def _fake_patch(path: str, payload: dict[str, Any], **_kw: Any):
        patch_calls.append((path, payload))
        return {"ok": True}

    class _FakeClient:
        configured_gateway = "http://127.0.0.1:7777"
        auth = None
        agents = _FakePortable._Agents()

    async def _fake_source_client(_url: Any):
        return _FakeClient()

    async def _fake_check_scope(_url: str, _auth: Any):
        return None

    monkeypatch.setattr(backend, "_nexus", _fake_nexus)
    monkeypatch.setattr(backend, "_put_json", _fake_put)
    monkeypatch.setattr(backend, "_patch_json", _fake_patch)
    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_check_captured_source", _fake_check_scope)

    # Secondary project edit via set_agent_job_role does NOT patch global metadata.role,
    # keeps Alpha as primary (passing full store.snapshot(), not summary), and live-syncs Beta's new role!
    asyncio.run(
        backend.set_agent_job_role(
            NexusSetAgentJobRoleArgs(agentRef="a_shared", jobRole="designer", project="proj-beta"),
            None,  # type: ignore[arg-type]
        )
    )
    assert patch_calls == []
    assert len(put_calls) == 1
    after_designer = put_calls[0]["launchConfig"]["instructions"]["text"]
    assert "**Alpha App (proj-alpha)**: **PM** (`pm`)" in after_designer
    assert "**Beta Service (proj-beta)**: **Designer** (`designer`)" in after_designer
    assert after_designer.index("## Project: Alpha App (proj-alpha)") < after_designer.index("## Project: Beta Service (proj-beta)")
    assert "Beta reviewer brief." not in after_designer

    # Persistence error on set_agent_job_role raises PluginCommandError instead of returning ok=True.
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(agentRef="a_shared", jobRole="bad role with spaces!", project="proj-beta"),
                None,  # type: ignore[arg-type]
            )
        )
    assert store.snapshot()["projectMembers"]["proj-beta"]["a_shared"]["roleId"] == "designer"

    # Invalid primary-project role or project id must fail BEFORE either Gateway metadata
    # or local AgentConfigStore is written (zero remote writes, zero local mutations).
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(agentRef="a_shared", jobRole="bad role", project="proj-alpha"),
                None,  # type: ignore[arg-type]
            )
        )
    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(agentRef="a_shared", jobRole="reviewer", project="bad/project"),
                None,  # type: ignore[arg-type]
            )
        )
    assert patch_calls == []
    assert len(put_calls) == 1
    assert store.snapshot()["projectMembers"]["proj-alpha"]["a_shared"]["roleId"] == "pm"

    # If Gateway metadata PATCH succeeds but local persistence fails unexpectedly, report
    # partial persistence explicitly instead of hiding the split state.
    def _boom_set_member(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise OSError("disk full")

    with monkeypatch.context() as scoped_mp:
        scoped_mp.setattr(AgentConfigStore, "set_project_member", _boom_set_member)
        with pytest.raises(PluginCommandError, match="Partial persistence") as partial_exc:
            asyncio.run(
                backend.set_agent_job_role(
                    NexusSetAgentJobRoleArgs(agentRef="a_shared", jobRole="reviewer", project="proj-alpha"),
                    None,  # type: ignore[arg-type]
                )
            )
        assert "disk full" in str(partial_exc.value)
        assert partial_exc.value.kind == "internal"
        assert len(patch_calls) == 1
        assert patch_calls[0][1] == {"metadata": {"role": "reviewer"}}
        assert store.snapshot()["projectMembers"]["proj-alpha"]["a_shared"]["roleId"] == "pm"
    patch_calls.clear()

    # Removing Beta from membership removes Beta completely from live launchConfig, returning to single-project Alpha PM.
    asyncio.run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(projectId="proj-beta", agentId="a_shared", remove=True),
            None,  # type: ignore[arg-type]
        )
    )
    assert len(put_calls) == 2
    after_remove_beta = put_calls[1]["launchConfig"]["instructions"]
    assert after_remove_beta["projectId"] == "proj-alpha"
    assert after_remove_beta["roleId"] == "pm"
    assert "Beta Service" not in after_remove_beta["text"]
    assert "Beta-only member note." not in after_remove_beta["text"]
    assert "beta-audit" not in {s["name"] for s in put_calls[1]["launchConfig"].get("skills") or []}
    assert "alpha-plan" in {s["name"] for s in put_calls[1]["launchConfig"].get("skills") or []}

    # 4. Stale Gateway secondary edit via set_agent_job_role (G1 pane after switch to G2) fails
    #    before saving with ZERO local writes and ZERO HTTP calls to G2.
    gw_storage = _MemStorage(
        {
            "gatewayUrl": "http://127.0.0.1:4200",
            "authGatewayUrl": "http://127.0.0.1:4200",
            "humanCookie": "cookie_g2",
            "csrfToken": "csrf_g2",
        }
    )
    gw_backend = backend_module.NexusBackend(_FakeHost(gw_storage))
    monkeypatch.setattr(gw_backend, "_standing_instructions_data_home", staticmethod(lambda: data_home))
    monkeypatch.setattr(gw_backend, "_ensure_local_operator_auth", lambda *_a, **_kw: asyncio.sleep(0))
    gw_store = gw_backend._require_agent_config_store()
    gw_store.set_project_member("proj-alpha", "a_gw", role_id="pm", set_default_project=True)
    gw_store.set_project_member("proj-beta", "a_gw", role_id="reviewer")

    seen_http: list[str] = []
    real_async_client = backend_module.httpx.AsyncClient

    def _reject_any_http(**kwargs):
        def _handler(req: httpx.Request) -> httpx.Response:
            seen_http.append(f"{req.method} {req.url}")
            return httpx.Response(500, json={"error": "unexpected HTTP request"})

        kwargs["transport"] = httpx.MockTransport(_handler)
        return real_async_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", _reject_any_http)

    with pytest.raises(PluginCommandError, match="gateway"):
        asyncio.run(
            gw_backend.set_agent_job_role(
                NexusSetAgentJobRoleArgs(
                    agentRef="a_gw",
                    jobRole="designer",
                    project="proj-beta",
                    expectedGatewayUrl="http://127.0.0.1:4100",
                ),
                None,  # type: ignore[arg-type]
            )
        )
    assert gw_store.snapshot()["projectMembers"]["proj-beta"]["a_gw"]["roleId"] == "reviewer"
    assert [req for req in seen_http if not req.endswith("/api/v1/health")] == []


def test_multi_project_role_addenda_symmetric_reenables_and_over_limit_bounds(tmp_path: Path):
    import pytest
    from lens_nexus_plugin.agent_config import MAX_LAUNCH_MCP_SERVERS, MAX_LAUNCH_SKILLS

    data_home = tmp_path / "lens-sym"
    _write_text(data_home / "team-rules.md", "Team rules.")
    _write_text(
        data_home / "projects" / "proj-a" / "skills" / "skill-a" / "SKILL.md",
        "---\nname: skill-a\n---\nSkill A.",
    )
    _write_text(
        data_home / "projects" / "proj-b" / "skills" / "skill-b" / "SKILL.md",
        "---\nname: skill-b\n---\nSkill B.",
    )
    _write_text(
        data_home / "projects" / "proj-b" / "skills" / "reenabled-skill" / "SKILL.md",
        "---\nname: reenabled-skill\n---\nRe-enabled in project B.",
    )
    _write_text(
        data_home / "projects" / "proj-b" / "skills" / "still-blocked" / "SKILL.md",
        "---\nname: still-blocked\n---\nDisabled at agent scope.",
    )

    store = AgentConfigStore(_MemStorage(), data_home=data_home)
    store.set_project_member("proj-a", "a_sym", role_id="reviewer", set_default_project=True)
    store.set_project_member("proj-b", "a_sym", role_id="builder")

    # Distinct role:<id>.instructions addenda must each live ONLY inside their matching project section.
    store.set_scope("role:reviewer", instructions="Reviewer role addendum only.")
    store.set_scope("role:builder", instructions="Builder role addendum only.")
    store.set_scope("agent:a_sym", instructions="Global agent addendum.")

    # Agent disables both `reenabled-skill`/`reenabled-mcp` and `still-blocked`/`still-blocked-mcp`.
    # Project B explicitly re-enables `reenabled-skill` and `reenabled-mcp` (overrides after agent scope).
    store.set_scope(
        "role:reviewer",
        skills={"skill-a": {"enabled": True}},
        mcp_servers={"mcp-a": {"enabled": True, "spec": {"type": "stdio", "command": "npx", "args": ["a"]}}},
    )
    store.set_scope(
        "role:builder",
        skills={"skill-b": {"enabled": True}, "still-blocked": {"enabled": True}},
        mcp_servers={
            "mcp-b": {"enabled": True, "spec": {"type": "stdio", "command": "npx", "args": ["b"]}},
            "still-blocked-mcp": {"enabled": True, "spec": {"type": "stdio", "command": "npx", "args": ["sb"]}},
        },
    )
    store.set_scope(
        "agent:a_sym",
        skills={"reenabled-skill": {"enabled": False}, "still-blocked": {"enabled": False}},
        mcp_servers={"reenabled-mcp": {"enabled": False}, "still-blocked-mcp": {"enabled": False}},
    )
    store.set_scope(
        "project:proj-b/agent:a_sym",
        skills={"reenabled-skill": {"enabled": True}},
        mcp_servers={
            "reenabled-mcp": {"enabled": True, "spec": {"type": "stdio", "command": "npx", "args": ["rb"]}},
        },
    )

    def _assert_project_scoped(lc: dict[str, Any]) -> tuple[set[str], set[str]]:
        text = lc["instructions"]["text"]
        assert text.count("Global agent addendum.") == 1
        assert "\n## Standing Instructions Addendum (role:reviewer)" not in text
        assert "\n## Standing Instructions Addendum (role:builder)" not in text
        assert "### Standing Instructions Addendum (role:reviewer)" in text
        assert "### Standing Instructions Addendum (role:builder)" in text
        # Split sections by top-level "## Project:" / "## Standing Instructions Addendum (agent:"
        pos_a = text.index("## Project: proj-a")
        pos_b = text.index("## Project: proj-b")
        pos_global = text.index("## Standing Instructions Addendum (agent:a_sym)")
        if pos_a < pos_b:
            sec_a = text[pos_a:pos_b]
            sec_b = text[pos_b:pos_global]
        else:
            sec_b = text[pos_b:pos_a]
            sec_a = text[pos_a:pos_global]
        assert "Reviewer role addendum only." in sec_a
        assert "Builder role addendum only." not in sec_a
        assert "Builder role addendum only." in sec_b
        assert "Reviewer role addendum only." not in sec_b
        skills = {s["name"] for s in lc.get("skills") or []}
        mcps = set((lc.get("mcpServers") or {}).keys())
        return skills, mcps

    # Primary = proj-a (reviewer)
    lc_a_first = store.resolve_launch_config(harness="agy", project="proj-a", agent_id="a_sym")
    assert lc_a_first is not None
    skills_a, mcps_a = _assert_project_scoped(lc_a_first)

    # Reverse default to proj-b (builder): identical skills, identical MCP servers, and symmetric role scoping!
    store.set_project_member("proj-b", "a_sym", role_id="builder", set_default_project=True)
    lc_b_first = store.resolve_launch_config(harness="agy", project="proj-b", agent_id="a_sym")
    assert lc_b_first is not None
    skills_b, mcps_b = _assert_project_scoped(lc_b_first)

    assert skills_a == skills_b
    assert {"skill-a", "skill-b", "reenabled-skill"}.issubset(skills_a)
    assert "still-blocked" not in skills_a
    assert mcps_a == mcps_b == {"mcp-a", "mcp-b", "reenabled-mcp"}

    # Over-limit secondary skills raise ValueError instead of being silently dropped.
    overflow_skills_store = AgentConfigStore(_MemStorage(), data_home=data_home)
    overflow_skills_store.set_project_member("proj-a", "a_lim", role_id="reviewer", set_default_project=True)
    overflow_skills_store.set_project_member("proj-b", "a_lim", role_id="builder")
    half = (MAX_LAUNCH_SKILLS // 2) + 2
    overflow_skills_store.set_scope(
        "project:proj-a",
        skills={f"sa-{i}": {"enabled": True, "content": f"---\nname: sa-{i}\n---\nA {i}"} for i in range(half)},
    )
    overflow_skills_store.set_scope(
        "project:proj-b",
        skills={f"sb-{i}": {"enabled": True, "content": f"---\nname: sb-{i}\n---\nB {i}"} for i in range(half)},
    )
    with pytest.raises(ValueError, match="launchConfig.skills exceeds limit"):
        overflow_skills_store.resolve_launch_config(harness="agy", project="proj-a", agent_id="a_lim")

    # Over-limit secondary MCP servers raise ValueError instead of being silently dropped.
    overflow_mcp_store = AgentConfigStore(_MemStorage(), data_home=data_home)
    overflow_mcp_store.set_project_member("proj-a", "a_mlim", role_id="reviewer", set_default_project=True)
    overflow_mcp_store.set_project_member("proj-b", "a_mlim", role_id="builder")
    mhalf = (MAX_LAUNCH_MCP_SERVERS // 2) + 2
    overflow_mcp_store.set_scope(
        "project:proj-a",
        mcp_servers={f"ma-{i}": {"enabled": True, "spec": {"type": "stdio", "command": "npx", "args": [f"a{i}"]}} for i in range(mhalf)},
    )
    overflow_mcp_store.set_scope(
        "project:proj-b",
        mcp_servers={f"mb-{i}": {"enabled": True, "spec": {"type": "stdio", "command": "npx", "args": [f"b{i}"]}} for i in range(mhalf)},
    )
    with pytest.raises(ValueError, match="launchConfig.mcpServers exceeds limit"):
        overflow_mcp_store.resolve_launch_config(harness="agy", project="proj-a", agent_id="a_mlim")


def test_multi_project_default_reviewer_guide_in_either_position_and_custom_role_file(tmp_path: Path):
    from lens.domains.projects.review_checklist import default_reviewer_role_guide

    guide = default_reviewer_role_guide()
    data_home = tmp_path / "lens-rev"
    _write_text(data_home / "team-rules.md", "Team rules.")

    # 1. Reviewer in primary position (proj-a) without a custom role file keeps the default
    #    reviewer checklist when project B is added.
    store = AgentConfigStore(_MemStorage(), data_home=data_home)
    store.set_project_member("proj-a", "a_rev", role_id="reviewer", set_default_project=True)
    store.set_project_member("proj-b", "a_rev", role_id="pm")

    lc_primary = store.resolve_launch_config(harness="agy", project="proj-a", agent_id="a_rev")
    assert lc_primary is not None
    text_primary = lc_primary["instructions"]["text"]
    pos_a = text_primary.index("## Project: proj-a")
    pos_b = text_primary.index("## Project: proj-b")
    sec_a = text_primary[pos_a:pos_b]
    sec_b = text_primary[pos_b:]
    assert guide in sec_a
    assert guide not in sec_b

    # 2. Reviewer in secondary position (proj-b) without a custom role file also gets the
    #    default reviewer checklist, isolated to proj-b.
    store.set_project_member("proj-a", "a_rev", role_id="pm", set_default_project=True)
    store.set_project_member("proj-b", "a_rev", role_id="reviewer")

    lc_secondary = store.resolve_launch_config(harness="agy", project="proj-a", agent_id="a_rev")
    assert lc_secondary is not None
    text_secondary = lc_secondary["instructions"]["text"]
    pos_a2 = text_secondary.index("## Project: proj-a")
    pos_b2 = text_secondary.index("## Project: proj-b")
    sec_a2 = text_secondary[pos_a2:pos_b2]
    sec_b2 = text_secondary[pos_b2:]
    assert guide not in sec_a2
    assert guide in sec_b2

    # 3. When a custom role-reviewer/SKILL.md file exists on disk for proj-b, keep the custom
    #    file intact instead of substituting the default reviewer fallback.
    _write_text(
        data_home / "projects" / "proj-b" / "skills" / "role-reviewer" / "SKILL.md",
        "Custom project B reviewer checklist and rules.",
    )
    lc_custom = store.resolve_launch_config(harness="agy", project="proj-a", agent_id="a_rev")
    assert lc_custom is not None
    text_custom = lc_custom["instructions"]["text"]
    pos_a3 = text_custom.index("## Project: proj-a")
    pos_b3 = text_custom.index("## Project: proj-b")
    sec_b3 = text_custom[pos_b3:]
    assert "Custom project B reviewer checklist and rules." in sec_b3
    assert guide not in sec_b3
    assert guide not in text_custom[pos_a3:pos_b3]

