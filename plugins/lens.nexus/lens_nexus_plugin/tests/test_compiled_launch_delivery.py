"""T-1614 tests: end-to-end v2 compiled launchConfig v1 delivery into Nexus launch,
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
    store.set_project_member("proj-lens", "a-kernel", role_id="builder", set_default_project=True)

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
    store.set_scope("agent:a-kernel", skills={"crit": {"enabled": False}})
    # Project re-enables `crit` for Kernel here, and disables `lens-qa` here
    store.set_scope(
        "project:proj-lens/agent:a-kernel",
        skills={
            "crit": {"enabled": True},
            "lens-qa": {"enabled": False},
        },
    )

    eff = store.resolve_effective_view(
        harness="claude", project="proj-lens", agent_id="a-kernel"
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
    # Pre-stage agent-level tombstone + per-member project override for named launch `kernel`
    store.set_scope(
        "agent:kernel",
        hub_grants={"playwright": "deny"},
        mcp_servers={"github": {"enabled": False}},
    )
    store.set_scope(
        "project:proj-lens/agent:kernel",
        hub_grants={"playwright": "allow"},
        instructions="Member addendum for kernel in proj-lens.",
    )

    captured_spawn: dict[str, Any] = {}

    async def _fake_launch_ingress(spawn_request, **kwargs):
        captured_spawn.update(spawn_request)
        return {"sessionId": "s_kernel_1", "agentId": "a_kernel_1", "name": "kernel"}

    async def _fake_patch_affordances(*args, **kwargs):
        return None

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", _fake_launch_ingress)
    monkeypatch.setattr(backend, "_patch_lens_agent_affordances", _fake_patch_affordances)

    res = asyncio.run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="claude",
                name="kernel",
                project="proj-lens",
                role="builder",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert res.name == "kernel"
    assert res.session_id == "s_kernel_1"

    lc = captured_spawn["launchConfig"]
    assert lc["version"] == 1
    # Shipped Claude default preserved
    assert lc["settings"]["promptSuggestionEnabled"] is False
    # Agent tombstoned github, not re-enabled in project -> absent from wire mcpServers
    assert "mcpServers" not in lc
    # Agent denied playwright, project/agent re-enabled playwright -> allow wins!
    grants_map = {g["target"]: g["effect"] for g in lc["hubGrants"]}
    assert grants_map == {"memory": "allow", "playwright": "allow"}
    # Standing instructions compiled from disk + member addendum
    inst_text = lc["instructions"]["text"]
    assert "Global team rule." in inst_text
    assert "Project lens instructions." in inst_text
    assert "Builder role brief." in inst_text
    assert "Member addendum for kernel in proj-lens." in inst_text
    assert lc["instructions"]["roleId"] == "builder"
    assert lc["instructions"]["projectId"] == "proj-lens"

    # Launched agent registered in multi-project `projectMembers` + `agentDefaultProject`
    snap = store.snapshot()
    member_rec = snap["projectMembers"]["proj-lens"]["a_kernel_1"]
    assert member_rec["roleId"] == "builder"
    assert isinstance(member_rec.get("joinedAt"), int) and member_rec["joinedAt"] > 0
    assert snap["agentDefaultProject"]["a_kernel_1"] == "proj-lens"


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
    store.set_project_member("proj-a", "a_runner", role_id="reviewer", set_default_project=True)
    store.set_scope(
        "agent:a_runner",
        settings={"claude": {"verbose": True}},
    )
    store.set_scope(
        "project:proj-a/agent:a_runner",
        hub_grants={"playwright": "allow"},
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
                    agentId="a_runner",
                    sessionId="s_runner_live",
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
        grants_map = {g["target"]: g["effect"] for g in lc["hubGrants"]}
        assert grants_map == {"memory": "allow", "playwright": "allow"}


def test_set_agent_job_role_with_project_updates_only_that_project_member(
    monkeypatch,
) -> None:
    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    store = backend._require_agent_config_store()
    store.set_project_member("proj-a", "a_vector", role_id="builder", set_default_project=True)
    store.set_project_member("proj-b", "a_vector", role_id="reviewer")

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
                agentRef="a_vector",
                jobRole="pm",
                project="proj-b",
            ),
            None,  # type: ignore[arg-type]
        )
    )

    snap = store.snapshot()
    assert snap["projectMembers"]["proj-a"]["a_vector"]["roleId"] == "builder"
    assert snap["projectMembers"]["proj-b"]["a_vector"]["roleId"] == "pm"
    assert isinstance(snap["projectMembers"]["proj-b"]["a_vector"].get("joinedAt"), int)
    assert snap["agentDefaultProject"]["a_vector"] == "proj-a"

    # Per-member extra instructions surface on effective.memberInstructions (Project Team v7 / T-1628)
    store.set_scope(
        "project:proj-b/agent:a_vector",
        instructions="Always coordinate release notes with PM before tagging.",
    )
    eff_with = store.resolve_effective_view(
        harness="claude", project="proj-b", agent_id="a_vector"
    )
    assert eff_with["memberInstructions"] == "Always coordinate release notes with PM before tagging."
    assert eff_with["provenance"]["instructions"]["hasMemberInstructions"] is True
    assert "Always coordinate release notes with PM before tagging." in eff_with["launchConfig"]["instructions"]["text"]

    store.set_scope("project:proj-b/agent:a_vector", clear_instructions=True)
    eff_cleared = store.resolve_effective_view(
        harness="claude", project="proj-b", agent_id="a_vector"
    )
    assert eff_cleared["memberInstructions"] is None
    assert eff_cleared["provenance"]["instructions"]["hasMemberInstructions"] is False
