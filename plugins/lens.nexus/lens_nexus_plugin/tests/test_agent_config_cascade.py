"""T-1103 Phase 2 TDD: Lens Nexus plugin hierarchical agent config store, resolver & launch handoff.

Verifies:
- 4-level cascade: shipped/defaults -> project -> group(s) -> agent (keyed by immutable agentId).
- Single-group default with clean switch to ordered multi-group stacking (`multiGroupMode`).
- Deep-merge settings (explicit None deletes inherited keys), custom non-Hub MCP servers,
  T-921/T-913 Hub grants (higher tier wins; deny beats allow within same tier), and launch-local skills.
- Exact Phase 1 wire bounds & fail-closed validation (no reserved nexus-bus, no traversal, 0600 files).
- NexusBackend `agent_launch` handoff + registered `agent_config_*` commands.
"""

from __future__ import annotations

import asyncio
import json
import os
import stat
import threading
from pathlib import Path

import httpx
import pytest

from lens.plugin.host import _Storage as HostStorage
from lens_nexus import Nexus, NexusAuth
from lens_nexus_plugin import agent_config
from lens_nexus_plugin.agent_config import (
    AGENT_CONFIG_SCHEMA_VERSION,
    AGENT_CONFIG_STORAGE_KEY,
    AGENT_CONFIG_LEGACY_BACKUP_KEY,
    AgentConfigStore,
    LAUNCH_CONFIG_VERSION,
    MAX_LAUNCH_SETTINGS_BYTES,
    MAX_LAUNCH_SKILL_BYTES,
    migrate_legacy_agent_config,
)
from lens_nexus_plugin.backend import NexusBackend, register
from lens_nexus_plugin.bridge_models import (
    NexusAgentConfigReadArgs,
    NexusAgentConfigSetGroupsArgs,
    NexusAgentConfigSetProjectMemberArgs,
    NexusAgentConfigSetScopeArgs,
    NexusAgentLaunchArgs,
    NexusAgentLifecycleSubmitArgs,
)


class _Host:
    def __init__(self, storage_dir: Path, values=None):
        self.storage_dir = storage_dir
        self.storage = HostStorage(storage_dir / "storage.json")
        for k, v in (values or {}).items():
            self.storage.set(k, v)
        self.commands: list[str] = []

    def command(self, fn):
        self.commands.append(fn.__name__)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_shipped_claude_default_disables_prompt_suggestions_and_persists_0600(tmp_path: Path):
    storage_dir = tmp_path / "plugin-data"
    storage = HostStorage(storage_dir / "storage.json")
    store = AgentConfigStore(storage)

    # Fresh store ships Claude promptSuggestionEnabled=False (T-1099) without writing global config.
    claude_cfg = store.resolve_launch_config(harness="claude")
    assert claude_cfg == {
        "version": LAUNCH_CONFIG_VERSION,
        "settings": {"promptSuggestionEnabled": False},
    }
    # Codex has no shipped defaults, so empty config resolves to None (omitted on wire).
    assert store.resolve_launch_config(harness="codex") is None

    # Persisting reuses host.storage (storage.json, 0700 dir / 0600 file) with NO duplicate file store.
    store.set_scope(
        "defaults",
        settings={"claude": {"includeCoAuthoredBy": False}},
    )
    storage_file = storage_dir / "storage.json"
    assert storage_file.is_file()
    assert not (storage_dir / "agent-config").exists(), "must reuse host.storage, not create a second store"
    assert isinstance(storage.get("agentConfig"), dict)
    if os.name == "posix":
        assert stat.S_IMODE(storage_dir.stat().st_mode) == 0o700
        assert stat.S_IMODE(storage_file.stat().st_mode) == 0o600

    reloaded = AgentConfigStore(HostStorage(storage_file)).resolve_launch_config(harness="claude")
    assert reloaded == {
        "version": LAUNCH_CONFIG_VERSION,
        "settings": {
            "promptSuggestionEnabled": False,
            "includeCoAuthoredBy": False,
        },
    }


def test_four_level_cascade_deep_merge_null_unset_mcp_grants_skills_and_provenance(tmp_path: Path):
    store = AgentConfigStore(HostStorage(tmp_path / "storage.json"))

    # Level 1: defaults
    store.set_scope(
        "defaults",
        settings={"claude": {"nested": {"a": 1, "b": 2}, "cleanupPeriodDays": 14}},
        hub_grants={"chrome_devtools": "deny", "playwright": "deny"},
        mcp_servers={
            "base-docs": {
                "enabled": True,
                "spec": {"type": "stdio", "command": "/usr/local/bin/docs-mcp", "args": ["--ro"]},
            }
        },
        skills={
            "base-skill": {"enabled": True, "content": "# Base\n"},
            "review-helper": {"enabled": False, "content": "# Review\n"},
        },
    )

    # Level 2: project
    store.set_scope(
        "project:egregore-nexus",
        settings={"claude": {"nested": {"b": 20, "c": 3}}},
    )

    # Level 3: group
    store.upsert_group("builders", label="Builders")
    store.set_scope(
        "group:builders",
        hub_grants={"chrome_devtools": "allow"},
        skills={"buildbox-ops": {"enabled": True, "content": "# Buildbox\n"}},
    )

    # Level 4: agent (keyed by immutable agentId)
    store.assign_agent_groups("a_nimbus", ["builders"])
    store.set_scope(
        "agent:a_nimbus",
        settings={"claude": {"nested": {"a": None}, "cleanupPeriodDays": 30}},
        mcp_servers={"base-docs": {"enabled": False}},
        skills={"review-helper": {"enabled": True}},
    )

    view = store.resolve_effective_view(
        harness="claude",
        project="egregore-nexus",
        agent_id="a_nimbus",
    )
    resolved = view["launchConfig"]
    assert resolved == {
        "version": LAUNCH_CONFIG_VERSION,
        "settings": {
            "promptSuggestionEnabled": False,
            "cleanupPeriodDays": 30,
            "nested": {"b": 20, "c": 3},
        },
        "hubGrants": [
            {"target": "chrome_devtools", "effect": "allow"},
            {"target": "playwright", "effect": "deny"},
        ],
        "skills": [
            {"name": "base-skill", "content": "# Base\n"},
            {"name": "buildbox-ops", "content": "# Buildbox\n"},
            {"name": "review-helper", "content": "# Review\n"},
        ],
    }
    # Provenance tracks exact winning level under Owner's v2 cascade:
    # defaults -> [role] -> [project/role] -> [group] -> agent -> project -> project/agent.
    assert view["cascade"] == [
        "defaults",
        "group:builders",
        "agent:a_nimbus",
        "project:egregore-nexus",
        "project:egregore-nexus/agent:a_nimbus",
    ]
    assert view["provenance"]["settings"]["promptSuggestionEnabled"]["source"] == "shipped"
    assert view["provenance"]["settings"]["cleanupPeriodDays"]["source"] == "agent:a_nimbus"
    assert view["provenance"]["hubGrants"]["chrome_devtools"]["source"] == "group:builders"
    assert view["provenance"]["hubGrants"]["playwright"]["source"] == "defaults"
    assert view["provenance"]["skills"]["buildbox-ops"]["source"] == "group:builders"
    assert view["provenance"]["skills"]["review-helper"]["source"] == "agent:a_nimbus"

    # Clearing an agent grant override (None) falls back cleanly to group:builders.
    store.set_scope("agent:a_nimbus", hub_grants={"chrome_devtools": "deny"})
    assert store.resolve_launch_config(
        harness="claude", project="egregore-nexus", agent_id="a_nimbus"
    )["hubGrants"][0] == {"target": "chrome_devtools", "effect": "deny"}
    store.set_scope("agent:a_nimbus", hub_grants={"chrome_devtools": None})
    assert store.resolve_launch_config(
        harness="claude", project="egregore-nexus", agent_id="a_nimbus"
    )["hubGrants"][0] == {"target": "chrome_devtools", "effect": "allow"}


def test_single_group_default_and_ordered_multi_group_switch(tmp_path: Path):
    store = AgentConfigStore(HostStorage(tmp_path / "storage.json"))
    store.upsert_group("builders", label="Builders")
    store.upsert_group("reviewers", label="Reviewers")
    store.set_scope("group:builders", settings={"agy": {"approvalMode": "auto"}}, hub_grants={"playwright": "deny"})
    store.set_scope("group:reviewers", settings={"agy": {"approvalMode": "plan"}}, hub_grants={"playwright": "allow"})

    # Default multiGroupMode is False: >1 group is rejected fail-closed.
    with pytest.raises(ValueError, match="multiGroupMode"):
        store.assign_agent_groups("a_vector", ["builders", "reviewers"])

    # Flipping the single switch unlocks ordered multi-group stacking with zero schema change.
    store.set_multi_group_mode(True)
    store.assign_agent_groups("a_vector", ["builders", "reviewers"])

    cfg = store.resolve_launch_config(harness="agy", agent_id="a_vector")
    assert cfg == {
        "version": LAUNCH_CONFIG_VERSION,
        "settings": {"approvalMode": "plan"},
        "hubGrants": [{"target": "playwright", "effect": "allow"}],
    }

    # Reversing order flips precedence cleanly.
    store.assign_agent_groups("a_vector", ["reviewers", "builders"])
    cfg_rev = store.resolve_launch_config(harness="agy", agent_id="a_vector")
    assert cfg_rev == {
        "version": LAUNCH_CONFIG_VERSION,
        "settings": {"approvalMode": "auto"},
        "hubGrants": [{"target": "playwright", "effect": "deny"}],
    }


def test_fail_closed_validation_matches_wire_bounds(tmp_path: Path):
    store = AgentConfigStore(HostStorage(tmp_path / "storage.json"))

    with pytest.raises(ValueError, match="nexus-bus"):
        store.set_scope(
            "defaults",
            mcp_servers={"nexus-bus": {"enabled": True, "spec": {"type": "stdio", "command": "/bin/false"}}},
        )
    with pytest.raises(ValueError, match="nexus-bus"):
        store.set_scope(
            "defaults",
            mcp_servers={"Nexus_Bus": {"enabled": True, "spec": {"type": "stdio", "command": "/bin/false"}}},
        )
    with pytest.raises(ValueError, match="skill"):
        store.set_scope("defaults", skills={"../escape": {"enabled": True, "content": "# bad"}})
    with pytest.raises(ValueError, match="nexus-bus"):
        store.set_scope("defaults", skills={"nexus-bus": {"enabled": True, "content": "# reserved"}})
    with pytest.raises(ValueError, match="http"):
        store.set_scope(
            "defaults",
            mcp_servers={"bad-http": {"enabled": True, "spec": {"type": "http", "url": "file:///etc/passwd"}}},
        )
    with pytest.raises(ValueError, match="target"):
        store.set_scope("defaults", hub_grants={"bad/tool/extra": "allow"})
    with pytest.raises(ValueError, match="limit"):
        store.set_scope("defaults", settings={"claude": {"huge": "x" * (MAX_LAUNCH_SETTINGS_BYTES + 1)}})
    with pytest.raises(ValueError, match="limit"):
        store.set_scope("defaults", skills={"big-skill": {"enabled": True, "content": "x" * (MAX_LAUNCH_SKILL_BYTES + 1)}})


def test_backend_agent_launch_handoff_and_registered_config_commands(tmp_path: Path, monkeypatch):
    host = _Host(tmp_path, {"project": "egregore-nexus"})
    register(host)
    assert {
        "agent_config_read",
        "agent_config_set_scope",
        "agent_config_set_groups",
        "agent_config_set_project_member",
    } <= set(host.commands)

    backend = NexusBackend(host)
    _run(
        backend.agent_config_set_groups(
            NexusAgentConfigSetGroupsArgs(upsertGroup={"id": "builders", "label": "Builders"}),
            object(),
        )
    )
    _run(
        backend.agent_config_set_scope(
            NexusAgentConfigSetScopeArgs(
                scope="group:builders",
                hubGrants={"chrome_devtools": "allow"},
                skills={"buildbox-ops": {"enabled": True, "content": "# Buildbox\n"}},
            ),
            object(),
        )
    )

    spawns: list[dict] = []

    async def fake_launch(spawn_request):
        spawns.append(spawn_request)
        return {"sessionId": "s_worker1", "name": "worker1"}

    monkeypatch.setattr(backend, "_launch_via_cli_parity_ingress", fake_launch)

    _run(
        backend.agent_launch(
            NexusAgentLaunchArgs(
                kind="claude",
                name="worker1",
                project="egregore-nexus",
                groupIds=["builders"],
            ),
            object(),
        )
    )

    assert len(spawns) == 1
    assert spawns[0]["launchConfig"] == {
        "version": LAUNCH_CONFIG_VERSION,
        "settings": {"promptSuggestionEnabled": False},
        "hubGrants": [{"target": "chrome_devtools", "effect": "allow"}],
        "skills": [{"name": "buildbox-ops", "content": "# Buildbox\n"}],
    }

    # Read back effective view via registered command.
    read_res = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(harness="claude", project="egregore-nexus", groupIds=["builders"]),
            object(),
        )
    )
    dumped = read_res.model_dump(by_alias=True)
    assert dumped["effective"]["launchConfig"] == spawns[0]["launchConfig"]
    assert dumped["multiGroupMode"] is False

    # Unknown group id on launch fails closed before touching daemon launch ingress.
    with pytest.raises(Exception, match="unknown group"):
        _run(
            backend.agent_launch(
                NexusAgentLaunchArgs(
                    kind="claude",
                    name="worker2",
                    groupIds=["does-not-exist"],
                ),
                object(),
            )
        )
    assert len(spawns) == 1

    # Persisted agent group assignment resolves cleanly on future resume/restart handoff.
    resumed_cfg = backend.resolve_agent_launch_config(
        harness="claude",
        project="egregore-nexus",
        agent_id="a_s_worker1",
    )
    assert resumed_cfg == spawns[0]["launchConfig"]


def test_storage_atomic_0600_and_concurrent_updates_no_lost_writes(tmp_path: Path):
    storage_dir = tmp_path / "plugin-data"
    storage_path = storage_dir / "storage.json"
    storage = HostStorage(storage_path)
    storage.set("bearer", "secret-tok")
    if os.name == "posix":
        assert stat.S_IMODE(storage_dir.stat().st_mode) == 0o700
        assert stat.S_IMODE(storage_path.stat().st_mode) == 0o600

    # Refuses symlinked storage.json cleanly.
    sym_dir = tmp_path / "sym-dir"
    sym_dir.mkdir()
    real_target = tmp_path / "real.json"
    real_target.write_text("{}")
    sym_file = sym_dir / "storage.json"
    sym_file.symlink_to(real_target)
    with pytest.raises(ValueError, match="symlink"):
        HostStorage(sym_file).set("k", "v")

    # Concurrent AgentConfigStore read-modify-write calls through host.storage lose zero updates.
    store = AgentConfigStore(storage)
    store.upsert_group("builders", label="Builders")
    errors: list[BaseException] = []
    barrier = threading.Barrier(12)

    def worker(idx: int) -> None:
        try:
            barrier.wait()
            store.set_scope(
                f"agent:a_w{idx}",
                settings={"claude": {"workerIdx": idx}},
            )
            store.assign_agent_groups(f"a_w{idx}", ["builders"])
        except BaseException as exc:  # pragma: no cover - surfaced below
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    reloaded = AgentConfigStore(HostStorage(storage_path))
    for i in range(12):
        cfg = reloaded.resolve_launch_config(harness="claude", agent_id=f"a_w{i}")
        assert cfg is not None
        assert cfg["settings"]["workerIdx"] == i
        assert reloaded.snapshot()["agentGroups"].get(f"a_w{i}") == ["builders"]
    # Existing plugin secret survived untouched alongside agentConfig.
    assert HostStorage(storage_path).get("bearer") == "secret-tok"


def test_agent_lifecycle_resume_and_restart_carry_resolved_agent_launch_config(
    tmp_path: Path, monkeypatch
):
    host = _Host(tmp_path / "plugin-data", {"project": "egregore-nexus"})
    backend = NexusBackend(host)
    store = AgentConfigStore(host.storage)
    store.upsert_group("builders", label="Builders")
    store.set_scope(
        "project:egregore-nexus",
        settings={"claude": {"projectFlag": True}},
        hub_grants={"playwright": "allow"},
    )
    store.set_scope(
        "group:builders",
        hub_grants={"chrome_devtools": "allow"},
        skills={"buildbox-ops": {"enabled": True, "content": "# Buildbox\n"}},
    )
    store.assign_agent_groups("a_nimbus", ["builders"])
    store.set_scope(
        "agent:a_nimbus",
        settings={"claude": {"agentOverride": "strict"}},
        hub_grants={"playwright": "deny"},
    )

    seen_posts: list[tuple[str, dict]] = []
    show_calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_nimbus":
            show_calls.append(request.url.path)
            return httpx.Response(
                200,
                json={
                    "agent": {"agentId": "a_nimbus", "name": "nimbus", "disabled": False},
                    "runtimes": [
                        {
                            "agentId": "a_nimbus",
                            "runtimeId": "s_nimbus",
                            "active": False,
                            "presence": "offline",
                            "harness": "claude",
                        }
                    ],
                },
            )
        if request.method == "POST" and request.url.path == "/api/v1/agents/a_nimbus/lifecycle":
            body = json.loads(request.content)
            seen_posts.append((request.url.path, body))
            return httpx.Response(
                202,
                json={
                    "commandId": f"cmd_{len(seen_posts)}",
                    "status": "pending",
                    "createdAt": 1700000000000,
                    "revision": 1,
                    "seq": len(seen_posts),
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    client = Nexus(
        gateway="http://localhost:19999",
        auth=NexusAuth(bearer="op-tok", gateway="http://localhost:19999"),
        client_transport=httpx.MockTransport(handler),
    )

    async def fake_lifecycle_client(**_kwargs):
        return client, (lambda: None)

    monkeypatch.setattr(backend, "_lifecycle_operation_client", fake_lifecycle_client)

    # Updated Gateway lifecycle contract (D-115 next-boot delivery):
    # - resume & restart carry fresh resolved launchConfig (no extra agents.show round-trip)
    # - stop NEVER carries launchConfig
    # 1. Resume without explicit harness carries harness-agnostic hubGrants + skills (without guessing harness settings).
    _run(
        backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_nimbus",
                sessionId="s_nimbus",
                action="resume",
            ),
            object(),
        )
    )
    assert len(show_calls) == 0
    assert seen_posts[-1][1] == {
        "sessionId": "s_nimbus",
        "action": "resume",
        "launchConfig": {
            "version": LAUNCH_CONFIG_VERSION,
            "hubGrants": [
                {"target": "chrome_devtools", "effect": "allow"},
                {"target": "playwright", "effect": "allow"},
            ],
            "skills": [{"name": "buildbox-ops", "content": "# Buildbox\n"}],
        },
    }

    # 2. Restart with explicit harness carries full settings + hubGrants + skills.
    _run(
        backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_nimbus",
                sessionId="s_nimbus",
                action="restart",
                harness="claude",
            ),
            object(),
        )
    )
    assert len(show_calls) == 0
    assert seen_posts[-1][1] == {
        "sessionId": "s_nimbus",
        "action": "restart",
        "launchConfig": {
            "version": LAUNCH_CONFIG_VERSION,
            "settings": {
                "promptSuggestionEnabled": False,
                "projectFlag": True,
                "agentOverride": "strict",
            },
            "hubGrants": [
                {"target": "chrome_devtools", "effect": "allow"},
                {"target": "playwright", "effect": "allow"},
            ],
            "skills": [{"name": "buildbox-ops", "content": "# Buildbox\n"}],
        },
    }

    # 3. Stop must NEVER send launchConfig and must NOT call agents.show.
    _run(
        backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_nimbus",
                sessionId="s_nimbus",
                action="stop",
            ),
            object(),
        )
    )
    assert len(show_calls) == 0
    assert seen_posts[-1][1] == {
        "sessionId": "s_nimbus",
        "action": "stop",
    }

    # 4. Resume for any session_id resolves agent config without agents.show.
    _run(
        backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_nimbus",
                sessionId="s_other_unmatched",
                action="resume",
            ),
            object(),
        )
    )
    assert len(show_calls) == 0
    assert seen_posts[-1][1]["sessionId"] == "s_other_unmatched"
    assert seen_posts[-1][1]["action"] == "resume"
    assert "launchConfig" in seen_posts[-1][1]


def test_roles_standing_instructions_compile_four_tiers_and_loose_role_overrides(
    tmp_path: Path, monkeypatch
):
    import lens.domains.projects._helpers as proj_helpers

    data_home = tmp_path / "lens-home"
    (data_home / "projects" / "egregore-nexus" / "skills" / "lens-projects").mkdir(parents=True)
    (data_home / "projects" / "egregore-nexus" / "skills" / "role-builder").mkdir(parents=True)
    (data_home / "team-rules.md").write_text("# Team Rules\nAlways run RCA first.\n", encoding="utf-8")
    (data_home / "projects" / "egregore-nexus" / "skills" / "lens-projects" / "SKILL.md").write_text(
        "Project base guidance.\n", encoding="utf-8"
    )
    (data_home / "projects" / "egregore-nexus" / "skills" / "role-builder" / "SKILL.md").write_text(
        "Builder role checklist.\n", encoding="utf-8"
    )
    monkeypatch.setattr(proj_helpers, "LENS_DATA_HOME", data_home)

    host = _Host(tmp_path / "plugin-data", {"project": "egregore-nexus"})
    backend = NexusBackend(host)
    store = backend._require_agent_config_store()

    # D-116 loose role bundle: role grants defaults, individual agent overrides freely without leaving role.
    store.set_scope(
        "role:builder",
        hub_grants={"memory": "allow", "playwright": "allow"},
        mcp_servers={"docs": {"enabled": True, "spec": {"type": "http", "url": "http://127.0.0.1:4199"}}},
    )
    store.set_scope(
        "agent:a_vector",
        hub_grants={"playwright": "deny", "chrome_devtools": "allow"},
        mcp_servers={"docs": {"enabled": False}},
        instructions="Personal agent focus: verify offline builds.",
    )
    store.assign_agent_role("a_vector", "builder", project="egregore-nexus")

    read_res = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(harness="hermes", agentId="a_vector"),
            object(),
        )
    )
    eff = read_res.effective
    assert eff["cascade"] == [
        "defaults",
        "role:builder",
        "agent:a_vector",
        "project:egregore-nexus",
        "project:egregore-nexus/agent:a_vector",
    ]
    lc = eff["launchConfig"]
    assert lc["version"] == LAUNCH_CONFIG_VERSION
    assert "mcpServers" not in lc  # disabled by per-agent override without leaving role
    assert lc["hubGrants"] == [
        {"target": "chrome_devtools", "effect": "allow"},
        {"target": "memory", "effect": "allow"},
        {"target": "playwright", "effect": "deny"},
    ]
    inst = lc["instructions"]
    assert inst["roleId"] == "builder"
    assert inst["projectId"] == "egregore-nexus"
    assert len(inst["sha256"]) == 64
    assert inst["versionTag"].startswith("lens:")
    assert "Always run RCA first." in inst["text"]
    assert "Project base guidance." in inst["text"]
    assert "Builder role checklist." in inst["text"]
    assert "Personal agent focus: verify offline builds." in inst["text"]
    assert [s["tier"] for s in eff["provenance"]["instructions"]["sources"]] == [
        "team_rules",
        "project",
        "role",
        "agent_addendum",
    ]

    # Regression (r2): resume/restart without explicit body.project must honor durable
    # agentProjects[agent_id] instead of being shadowed by a different storage["project"].
    (data_home / "projects" / "other-project" / "skills" / "lens-projects").mkdir(parents=True)
    (data_home / "projects" / "other-project" / "skills" / "lens-projects" / "SKILL.md").write_text(
        "Wrong other-project guidance.\n", encoding="utf-8"
    )
    host.storage.set("project", "other-project")
    store.set_scope("project:egregore-nexus", hub_grants={"nexus_only": "allow"})
    store.set_scope("project:other-project", hub_grants={"wrong_proj": "allow"})

    seen_resume: list[dict] = []

    def resume_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/api/v1/agents/a_vector/lifecycle":
            seen_resume.append(json.loads(request.content))
            return httpx.Response(
                202,
                json={
                    "commandId": "cmd_r2",
                    "status": "pending",
                    "createdAt": 1700000000000,
                    "revision": 1,
                    "seq": 1,
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    resume_client = Nexus(
        gateway="http://localhost:19999",
        auth=NexusAuth(bearer="op-tok", gateway="http://localhost:19999"),
        client_transport=httpx.MockTransport(resume_handler),
    )

    async def fake_lifecycle_client(**_kwargs):
        return resume_client, (lambda: None)

    monkeypatch.setattr(backend, "_lifecycle_operation_client", fake_lifecycle_client)
    _run(
        backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_vector",
                sessionId="s_vector",
                action="resume",
                harness="claude",
            ),
            object(),
        )
    )
    assert len(seen_resume) == 1
    resumed_lc = seen_resume[0]["launchConfig"]
    assert resumed_lc["instructions"]["projectId"] == "egregore-nexus"
    assert "Project base guidance." in resumed_lc["instructions"]["text"]
    assert "Wrong other-project guidance." not in resumed_lc["instructions"]["text"]
    targets = {g["target"] for g in resumed_lc["hubGrants"]}
    assert "nexus_only" in targets
    assert "wrong_proj" not in targets


def test_separate_storage_instances_serialize_agent_config_and_bearer_writes(tmp_path: Path):
    storage_dir = tmp_path / "plugin-data"
    storage_path = storage_dir / "storage.json"
    HostStorage(storage_path).set("bearer", "initial-tok")

    # Separate _Storage(path) instances (like BackendHost.storage per call) must share one lock per path.
    errors: list[BaseException] = []
    workers = 16
    barrier = threading.Barrier(workers)

    def worker(idx: int) -> None:
        try:
            barrier.wait()
            for round_idx in range(4):
                # Fresh _Storage instance per call, mirroring host.storage property.
                inst = HostStorage(storage_path)
                if idx == 0:
                    inst.set("bearer", f"tok-{round_idx}")
                elif idx % 2 == 1:
                    inst.set(f"k_{idx}_{round_idx}", f"v_{idx}_{round_idx}")
                else:
                    AgentConfigStore(inst).set_scope(
                        f"agent:a_sep_{idx}_{round_idx}",
                        settings={"claude": {"idx": idx, "round": round_idx}},
                    )
        except BaseException as exc:  # pragma: no cover - surfaced below
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    reloaded = HostStorage(storage_path)
    assert reloaded.get("bearer") == "tok-3"
    cfg_store = AgentConfigStore(reloaded)
    for idx in range(1, workers):
        for round_idx in range(4):
            if idx % 2 == 1:
                assert reloaded.get(f"k_{idx}_{round_idx}") == f"v_{idx}_{round_idx}"
            else:
                resolved = cfg_store.resolve_launch_config(
                    harness="claude",
                    agent_id=f"a_sep_{idx}_{round_idx}",
                )
                assert resolved is not None
                assert resolved["settings"]["idx"] == idx
                assert resolved["settings"]["round"] == round_idx

    # Non-raising get() on symlinked storage returns default while set() still fails closed.
    sym_dir = tmp_path / "sym-read-dir"
    sym_dir.mkdir()
    real_target = tmp_path / "real-read.json"
    real_target.write_text('{"bearer": "leaked"}')
    sym_file = sym_dir / "storage.json"
    sym_file.symlink_to(real_target)
    assert HostStorage(sym_file).get("bearer", "safe-default") == "safe-default"
    with pytest.raises(ValueError, match="symlink"):
        HostStorage(sym_file).set("bearer", "nope")


def test_cascade_precedence_reenable_provenance_and_delta(tmp_path: Path):
    """Owner's v2 layering: Role defaults -> Project/Role -> Agent -> Project -> This project (member)."""
    store = AgentConfigStore(HostStorage(tmp_path / "storage.json"))

    # Role defaults (global + project tailoring per D-117a)
    store.set_scope(
        "role:builder-backend",
        mcp_servers={
            "docs": {"enabled": True, "spec": {"type": "http", "url": "http://127.0.0.1:4199"}},
            "sql-inspect": {"enabled": True, "spec": {"type": "stdio", "command": "/usr/local/bin/sql-mcp"}},
        },
        hub_grants={"playwright": "allow", "memory": "allow"},
        skills={
            "buildbox-ops": {"enabled": True, "content": "# Buildbox\n"},
            "rust-check": {"enabled": True, "content": "# Rust\n"},
        },
    )
    store.set_scope(
        "project:lens/role:builder-backend",
        hub_grants={"lens_tools": "allow"},
        skills={"lens-ci": {"enabled": True, "content": "# Lens CI\n"}},
    )

    # Agent's own changes (across all projects): disables `docs` MCP, denies `playwright`,
    # disables `rust-check` skill, adds personal `my-notes` skill.
    store.set_project_member("lens", "a_kernel", role_id="builder-backend", set_default_project=True)
    store.set_scope(
        "agent:a_kernel",
        mcp_servers={"docs": {"enabled": False}},
        hub_grants={"playwright": "deny"},
        skills={
            "rust-check": {"enabled": False},
            "my-notes": {"enabled": True, "content": "# Notes\n"},
        },
    )

    # Before project overrides: agent tombstones beat role defaults.
    before = store.resolve_effective_view(harness="claude", project="lens", agent_id="a_kernel")
    assert before["cascade"] == [
        "defaults",
        "role:builder-backend",
        "project:lens/role:builder-backend",
        "agent:a_kernel",
        "project:lens",
        "project:lens/agent:a_kernel",
    ]
    assert before["provenance"]["mcpServers"]["docs"]["state"] == "agent_off"
    assert before["provenance"]["mcpServers"]["docs"]["originSource"] == "role:builder-backend"
    assert before["provenance"]["hubGrants"]["playwright"]["state"] == "agent_off"
    assert before["provenance"]["skills"]["rust-check"]["state"] == "agent_off"
    assert before["provenance"]["skills"]["my-notes"]["state"] == "inherited"
    assert before["provenance"]["skills"]["my-notes"]["sourceKind"] == "agent"
    assert before["projectDelta"]["addedCount"] == 0
    assert before["projectDelta"]["removedCount"] == 0

    # Project-wide + per-member project overrides beat BOTH role and agent:
    # - re-enables `docs` MCP WITHOUT duplicating its spec
    # - re-enables `playwright` Hub grant
    # - re-enables `rust-check` skill
    # - disables `sql-inspect` MCP and `buildbox-ops` skill in this project only
    # - adds brand-new `lens-only` skill in this project only
    store.set_scope(
        "project:lens/agent:a_kernel",
        mcp_servers={
            "docs": {"enabled": True},
            "sql-inspect": {"enabled": False},
        },
        hub_grants={"playwright": "allow"},
        skills={
            "rust-check": {"enabled": True},
            "buildbox-ops": {"enabled": False},
            "lens-only": {"enabled": True, "content": "# Lens only\n"},
        },
        instructions="Focus on Lens UI cache regressions in this project.",
    )

    after = store.resolve_effective_view(harness="claude", project="lens", agent_id="a_kernel")
    lc = after["launchConfig"]
    assert set(lc["mcpServers"].keys()) == {"docs"}
    assert lc["mcpServers"]["docs"] == {"type": "http", "url": "http://127.0.0.1:4199"}
    assert lc["hubGrants"] == [
        {"target": "lens_tools", "effect": "allow"},
        {"target": "memory", "effect": "allow"},
        {"target": "playwright", "effect": "allow"},
    ]
    assert [s["name"] for s in lc["skills"]] == ["lens-ci", "lens-only", "my-notes", "rust-check"]

    # Provenance & delta reflect exact Team v2 states.
    prov = after["provenance"]
    assert prov["mcpServers"]["docs"]["state"] == "added_here"
    assert prov["mcpServers"]["docs"]["reEnabledHere"] is True
    assert prov["mcpServers"]["docs"]["preProjectSource"] == "agent:a_kernel"
    assert prov["mcpServers"]["sql-inspect"]["state"] == "removed_here"
    assert prov["mcpServers"]["sql-inspect"]["preProjectSource"] == "role:builder-backend"
    assert prov["hubGrants"]["playwright"]["state"] == "added_here"
    assert prov["hubGrants"]["playwright"]["reEnabledHere"] is True
    assert prov["skills"]["rust-check"]["state"] == "added_here"
    assert prov["skills"]["rust-check"]["reEnabledHere"] is True
    assert prov["skills"]["lens-only"]["state"] == "added_here"
    assert prov["skills"]["lens-only"].get("reEnabledHere") is None
    assert prov["skills"]["buildbox-ops"]["state"] == "removed_here"
    assert prov["instructions"]["sources"][-1]["tier"] == "project_agent_addendum"
    assert prov["instructions"]["sources"][-1]["scope"] == "project:lens/agent:a_kernel"

    delta = after["projectDelta"]
    assert delta["added"]["mcpServers"] == ["docs"]
    assert delta["removed"]["mcpServers"] == ["sql-inspect"]
    assert delta["added"]["hubGrants"] == ["playwright"]
    assert delta["added"]["skills"] == ["lens-only", "rust-check"]
    assert delta["removed"]["skills"] == ["buildbox-ops"]
    assert delta["addedCount"] == 4
    assert delta["removedCount"] == 2

    # Project-only setting introduced by project:<pid> and cleared by project:<pid>/agent:<aid>
    # must leave zero phantom entry in delta_added["settings"] or delta_removed["settings"].
    store.set_scope("project:lens", settings={"claude": {"tempProjectFlag": True}})
    store.set_scope("project:lens/agent:a_kernel", settings={"claude": {"tempProjectFlag": None}})
    cleared_view = store.resolve_effective_view(harness="claude", project="lens", agent_id="a_kernel")
    assert "tempProjectFlag" not in cleared_view["launchConfig"]["settings"]
    assert "tempProjectFlag" not in cleared_view["projectDelta"]["added"]["settings"]
    assert "tempProjectFlag" not in cleared_view["projectDelta"]["removed"]["settings"]

    # In a second project, Kernel's global agent disables still apply untouched!
    store.set_project_member("nexus", "a_kernel", role_id="builder-backend")
    other = store.resolve_effective_view(harness="claude", project="nexus", agent_id="a_kernel")
    assert set(other["launchConfig"]["mcpServers"].keys()) == {"sql-inspect"}
    assert {"target": "playwright", "effect": "deny"} in other["launchConfig"]["hubGrants"]
    assert [s["name"] for s in other["launchConfig"]["skills"]] == ["buildbox-ops", "my-notes"]
    assert other["projectDelta"]["addedCount"] == 0
    assert other["projectDelta"]["removedCount"] == 0


def test_multi_project_membership_and_unroled_member_isolation(tmp_path: Path):
    host = _Host(tmp_path / "plugin-data")
    backend = NexusBackend(host)
    store = backend._require_agent_config_store()
    store.set_scope("role:builder-backend", hub_grants={"memory": "allow"})
    store.set_scope("role:reviewer", hub_grants={"playwright": "allow"})

    # Same agent holds builder-backend in project A, reviewer in project B, and NO role in project C.
    _run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-a",
                agentId="a_rover",
                roleId="builder-backend",
                setDefaultProject=True,
            ),
            object(),
        )
    )
    _run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-b",
                agentId="a_rover",
                roleId="reviewer",
            ),
            object(),
        )
    )
    _run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-c",
                agentId="a_rover",
                roleId=None,
            ),
            object(),
        )
    )

    view_a = store.resolve_effective_view(harness="codex", project="proj-a", agent_id="a_rover")
    view_b = store.resolve_effective_view(harness="codex", project="proj-b", agent_id="a_rover")
    view_c = store.resolve_effective_view(harness="codex", project="proj-c", agent_id="a_rover")
    assert view_a["roleId"] == "builder-backend"
    assert view_a["launchConfig"]["hubGrants"] == [{"target": "memory", "effect": "allow"}]
    assert view_b["roleId"] == "reviewer"
    assert view_b["launchConfig"]["hubGrants"] == [{"target": "playwright", "effect": "allow"}]
    # Unroled member in proj-c MUST NOT inherit proj-a's builder-backend role.
    assert view_c["roleId"] is None
    assert view_c["launchConfig"] is None

    # Default project resolves to proj-a when project is omitted.
    default_view = store.resolve_effective_view(harness="codex", agent_id="a_rover")
    assert default_view["projectId"] == "proj-a"
    assert default_view["roleId"] == "builder-backend"

    # Removing proj-a rotates agentDefaultProject cleanly to next remaining project.
    store.set_scope("project:proj-a/agent:a_rover", hub_grants={"extra": "allow"})
    _run(
        backend.agent_config_set_project_member(
            NexusAgentConfigSetProjectMemberArgs(
                projectId="proj-a",
                agentId="a_rover",
                remove=True,
                clearOverrides=True,
            ),
            object(),
        )
    )
    snap = store.snapshot()
    assert "proj-a" not in snap["projectMembers"]
    assert "project:proj-a/agent:a_rover" not in snap["scopes"]
    assert snap["agentDefaultProject"]["a_rover"] == "proj-b"
    assert snap["agentRoles"]["a_rover"] == "reviewer"


def test_legacy_config_migration_preserves_conflicts_and_backup_idempotently(tmp_path: Path):
    """D-122a: automatic v1->v2 migration writes backup first and preserves winning v1 keys into project/agent."""
    storage_path = tmp_path / "plugin-data" / "storage.json"
    storage = HostStorage(storage_path)
    storage.set("bearer", "keep-secret")

    legacy_doc = {
        "version": 1,
        "multiGroupMode": False,
        "groups": {"builders": {"id": "builders", "label": "Builders"}},
        "agentGroups": {"a_nimbus": ["builders"]},
        "agentRoles": {"a_vector": "builder"},
        "agentProjects": {"a_vector": "egregore-nexus"},
        "scopes": {
            "defaults": {
                "settings": {"claude": {"nested": {"a": 1, "b": 2}, "cleanupPeriodDays": 14}},
                "mcpServers": {},
                "hubGrants": {"chrome_devtools": "deny"},
                "skills": {},
            },
            "project:egregore-nexus": {
                "settings": {"claude": {"nested": {"a": 10, "b": 20, "c": 3}, "projectOnly": True}},
                "mcpServers": {
                    "docs": {"enabled": True, "spec": {"type": "http", "url": "http://127.0.0.1:4101"}},
                },
                "hubGrants": {"playwright": "deny", "memory": "deny", "project_only": "allow"},
                "skills": {
                    "shared-skill": {"enabled": True, "content": "# Project version\n"},
                },
            },
            "role:builder": {
                "settings": {},
                "mcpServers": {},
                "hubGrants": {"memory": "allow"},
                "skills": {},
            },
            "group:builders": {
                "settings": {},
                "mcpServers": {},
                "hubGrants": {"playwright": "allow"},
                "skills": {},
            },
            "agent:a_vector": {
                # Conflicts with project on nested.a (None unset), nested.b (99), docs MCP, playwright, shared-skill.
                # Non-conflicting: agentOnly setting, agent_only grant.
                "settings": {"claude": {"nested": {"a": None, "b": 99}, "agentOnly": "yes"}},
                "mcpServers": {"docs": {"enabled": False}},
                "hubGrants": {"playwright": "allow", "agent_only": "allow"},
                "skills": {"shared-skill": {"enabled": False}},
            },
            "agent:a_nimbus": {
                # Unassigned legacy v1 agent: group:builders beat project on playwright; agent sets custom setting.
                "settings": {"claude": {"nimbusOnly": True}},
                "mcpServers": {},
                "hubGrants": {},
                "skills": {},
            },
        },
    }
    storage.set(AGENT_CONFIG_STORAGE_KEY, legacy_doc)

    # First read triggers automatic migration, writing immutable v1 backup BEFORE v2 doc.
    store = AgentConfigStore(storage)
    snap = store.snapshot()
    assert snap["version"] == AGENT_CONFIG_SCHEMA_VERSION
    assert storage.get(AGENT_CONFIG_LEGACY_BACKUP_KEY) == legacy_doc
    assert storage.get("bearer") == "keep-secret"

    # v2 resolution for a_vector preserves EVERY v1 winning outcome byte-for-byte!
    assigned_agent_launch_config = store.resolve_launch_config(
        harness="claude", project="egregore-nexus", agent_id="a_vector"
    )
    assert assigned_agent_launch_config["settings"] == {
        "promptSuggestionEnabled": False,
        "cleanupPeriodDays": 14,
        "nested": {"b": 99, "c": 3},  # nested.a deleted by preserved None tombstone; nested.b == 99!
        "projectOnly": True,
        "agentOnly": "yes",
    }
    assert "mcpServers" not in assigned_agent_launch_config  # docs stayed disabled
    assert assigned_agent_launch_config["hubGrants"] == [
        {"target": "agent_only", "effect": "allow"},
        {"target": "chrome_devtools", "effect": "deny"},
        {"target": "memory", "effect": "allow"},  # role:builder conflict vs project:deny preserved!
        {"target": "playwright", "effect": "allow"},  # agent:a_vector conflict vs project:deny preserved!
        {"target": "project_only", "effect": "allow"},
    ]
    assert "skills" not in assigned_agent_launch_config  # shared-skill stayed disabled

    # Non-conflicting keys were NOT copied into project:egregore-nexus/agent:a_vector.
    assigned_agent_override = snap["scopes"]["project:egregore-nexus/agent:a_vector"]
    assert "agentOnly" not in assigned_agent_override["settings"]["claude"]
    assert "agent_only" not in assigned_agent_override["hubGrants"]
    assert "project_only" not in assigned_agent_override["hubGrants"]

    # Unassigned legacy v1 agent a_nimbus kept group:builders' playwright=allow over project's deny!
    unassigned_agent_launch_config = store.resolve_launch_config(
        harness="claude", project="egregore-nexus", agent_id="a_nimbus"
    )
    assert {"target": "playwright", "effect": "allow"} in unassigned_agent_launch_config["hubGrants"]
    assert unassigned_agent_launch_config["settings"]["nimbusOnly"] is True

    # Migration metadata recorded conflicts and backup key.
    mig = snap["migrations"]["v1ToV2"]
    assert mig["fromVersion"] == 1
    assert mig["toVersion"] == 2
    assert mig["backupKey"] == AGENT_CONFIG_LEGACY_BACKUP_KEY
    assert len(mig["conflictsPreserved"]) >= 6

    # Re-running migrate_if_needed() is strictly idempotent and backup survives subsequent writes.
    second_report = store.migrate_if_needed()
    assert second_report["migrated"] is False
    store.set_scope("agent:a_vector", hub_grants={"new_tool": "allow"})
    assert storage.get(AGENT_CONFIG_LEGACY_BACKUP_KEY) == legacy_doc

    # Pure migrator on already-v2 doc is a no-op.
    same_doc, pure_report = migrate_legacy_agent_config(store.snapshot())
    assert pure_report["migrated"] is False
    assert same_doc["version"] == AGENT_CONFIG_SCHEMA_VERSION


def test_composite_scope_validation_fails_closed(tmp_path: Path):
    store = AgentConfigStore(HostStorage(tmp_path / "storage.json"))
    for bad_scope in (
        "project:../role:builder",
        "project:lens/role:Bad Role!",
        "project:lens/agent:..",
        "project:lens/unknown:foo",
        "project:lens/agent:a_1/extra",
        "project:/agent:a_1",
        "project:lens/agent:",
    ):
        with pytest.raises(ValueError):
            store.set_scope(bad_scope, hub_grants={"memory": "allow"})

    # Valid composite scopes succeed cleanly.
    store.set_scope("project:lens/role:builder-backend", hub_grants={"memory": "allow"})
    store.set_scope("project:lens/agent:a_vector", hub_grants={"playwright": "allow"})
    snap = store.snapshot()
    assert "project:lens/role:builder-backend" in snap["scopes"]
    assert "project:lens/agent:a_vector" in snap["scopes"]


def test_durable_role_bundles_feed_cascade_and_agent_overrides(tmp_path: Path):
    """D-116 & D-117a: role-defaults.json + projects/<pid>/roles.json feed role and project/role
    tiers automatically while keeping agent tombstones and per-member re-enable effortless."""
    data_home = tmp_path / "lens-home"
    data_home.mkdir(parents=True)
    (data_home / "role-defaults.json").write_text(
        json.dumps(
            {
                "version": 1,
                "revision": 1,
                "roles": {
                    "builder-backend": {
                        "skills": ["buildbox-ops", "rust-check"],
                        "mcpServers": {
                            "docs": {
                                "enabled": True,
                                "spec": {"type": "http", "url": "http://127.0.0.1:4199"},
                            },
                            "global-sql": {
                                "enabled": True,
                                "spec": {"type": "stdio", "command": "/usr/local/bin/sql-mcp"},
                            },
                        },
                        "hubGrants": {"memory": "allow", "playwright": "allow"},
                        "jobs": [{"name": "nightly-sweep", "run": "each"}],
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    proj_dir = data_home / "projects" / "lens"
    proj_dir.mkdir(parents=True)
    (proj_dir / "roles.json").write_text(
        json.dumps(
            {
                "version": 1,
                "revision": 1,
                "baseSkills": ["nexus-bus", "lens-commands", "crit"],
                "roles": {
                    "builder-backend": {
                        "skills": ["lens-ci"],
                        "disabledSkills": ["rust-check"],
                        "mcpServers": {
                            "global-sql": {"enabled": False},
                            "lens-inspector": {
                                "enabled": True,
                                "spec": {"type": "http", "url": "http://127.0.0.1:4201"},
                            },
                        },
                        "hubGrants": {"lens_tools": "allow"},
                        "jobs": [{"name": "lens-audit", "run": "one"}],
                    }
                },
                "jobs": [],
                "changes": [],
            }
        ),
        encoding="utf-8",
    )

    store = AgentConfigStore(HostStorage(tmp_path / "plugin-data" / "storage.json"), data_home=data_home)
    store.set_project_member("lens", "a_kernel", role_id="builder-backend", set_default_project=True)
    # Agent tombstones `docs` MCP and denies `playwright` globally (D-116 convenience, not shackles).
    store.set_scope(
        "agent:a_kernel",
        mcp_servers={"docs": {"enabled": False}},
        hub_grants={"playwright": "deny"},
    )

    before = store.resolve_effective_view(harness="claude", project="lens", agent_id="a_kernel")
    assert before["cascade"] == [
        "defaults",
        "role:builder-backend",
        "project:lens/role:builder-backend",
        "agent:a_kernel",
        "project:lens",
        "project:lens/agent:a_kernel",
    ]
    assert set(before["launchConfig"]["mcpServers"].keys()) == {"lens-inspector"}
    assert before["launchConfig"]["hubGrants"] == [
        {"target": "lens_tools", "effect": "allow"},
        {"target": "memory", "effect": "allow"},
        {"target": "playwright", "effect": "deny"},
    ]
    assert before["provenance"]["mcpServers"]["docs"]["state"] == "agent_off"
    assert before["provenance"]["mcpServers"]["docs"]["originSource"] == "role:builder-backend"
    assert before["provenance"]["mcpServers"]["lens-inspector"]["source"] == "project:lens/role:builder-backend"
    assert before["provenance"]["mcpServers"]["lens-inspector"]["sourceKind"] == "project_role"
    assert before["roleBundle"] == {
        "baseSkills": ["nexus-bus", "lens-commands", "crit"],
        "globalSkills": ["buildbox-ops", "rust-check"],
        "projectSkills": ["lens-ci"],
        "disabledSkills": ["rust-check"],
        "effectiveSkills": ["buildbox-ops", "lens-ci"],
        "jobs": [
            {"name": "lens-audit", "run": "one"},
            {"name": "nightly-sweep", "run": "each"},
        ],
    }

    # Per-member project override re-enables `docs` WITHOUT duplicating its spec from role-defaults.json!
    store.set_scope("project:lens/agent:a_kernel", mcp_servers={"docs": {"enabled": True}})
    after = store.resolve_effective_view(harness="claude", project="lens", agent_id="a_kernel")
    assert after["launchConfig"]["mcpServers"]["docs"] == {"type": "http", "url": "http://127.0.0.1:4199"}
    assert after["provenance"]["mcpServers"]["docs"]["state"] == "added_here"
    assert after["provenance"]["mcpServers"]["docs"]["reEnabledHere"] is True


def test_project_member_three_state_fence_joined_at_and_multi_project_isolation(tmp_path):
    """T-1770: Same agent holds independent roles across projects with three-state semantics
    (absent / explicit roleId=None / assigned), optimistic conflict checks distinguishing absent
    vs cleared, preserved joinedAt, reload durability, and zero legacy/cross-project bleed."""
    from lens.plugin import PluginCommandError
    from lens_nexus_plugin.agent_config import ProjectMemberRoleConflict

    host = _Host(tmp_path / "plugin-data")
    backend = NexusBackend(host)
    store = backend._require_agent_config_store()
    store.set_scope("role:pm", hub_grants={"board": "allow"}, instructions="PM standing instructions")
    store.set_scope("role:reviewer", hub_grants={"crit": "allow"}, instructions="Reviewer standing instructions")
    store.set_scope("role:builder-backend", hub_grants={"cargo": "allow"}, instructions="Backend standing instructions")

    # Seed legacy global role (pre-T-1770): both proj-a and proj-b initially absent -> fallback to builder-backend.
    store.assign_agent_role("a_kernel", "builder-backend")
    assert store.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_kernel")["roleId"] == "builder-backend"
    assert store.resolve_effective_view(harness="claude", project="proj-b", agent_id="a_kernel")["roleId"] == "builder-backend"

    # Assign proj-a to reviewer with absent-membership fence (`expectedMemberPresent=False`).
    res_a = store.set_project_member(
        "proj-a",
        "a_kernel",
        role_id="reviewer",
        expected_member_present=False,
        now=1000.0,
    )
    joined_at_a = res_a["joinedAt"]
    assert joined_at_a == 1_000_000

    # Stale absent fence now fails closed with ProjectMemberRoleConflict!
    with pytest.raises(ProjectMemberRoleConflict):
        store.set_project_member(
            "proj-a",
            "a_kernel",
            role_id="pm",
            expected_member_present=False,
        )

    # proj-b is STILL absent -> keeps its legacy fallback ("builder-backend"), untouched by proj-a!
    view_a = store.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_kernel")
    view_b = store.resolve_effective_view(harness="claude", project="proj-b", agent_id="a_kernel")
    assert view_a["roleId"] == "reviewer"
    assert view_a["launchConfig"]["hubGrants"] == [{"target": "crit", "effect": "allow"}]
    assert view_b["roleId"] == "builder-backend"
    assert view_b["launchConfig"]["hubGrants"] == [{"target": "cargo", "effect": "allow"}]

    # Clear proj-a to explicit roleId=None with exact fence (`expectedMemberPresent=True, expectedRoleId="reviewer"`).
    cleared_a = store.set_project_member(
        "proj-a",
        "a_kernel",
        role_id=None,
        expected_member_present=True,
        expected_role_id="reviewer",
        now=2000.0,
    )
    assert cleared_a["roleId"] is None
    assert cleared_a["joinedAt"] == joined_at_a  # joinedAt preserved across edits!

    # Explicit roleId=None MUST NEVER fall back to legacy "builder-backend", while proj-b stays "builder-backend"!
    assert store.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_kernel")["roleId"] is None
    assert store.resolve_effective_view(harness="claude", project="proj-b", agent_id="a_kernel")["roleId"] == "builder-backend"

    # Absent fence vs explicit-null fence are strictly distinct (no conflation of missing with cleared).
    with pytest.raises(ProjectMemberRoleConflict):
        store.set_project_member("proj-a", "a_kernel", role_id="pm", expected_member_present=False)
    with pytest.raises(ProjectMemberRoleConflict):
        store.set_project_member("proj-b", "a_kernel", role_id="pm", expected_member_present=True, expected_role_id=None)

    # Backend RPC surfaces ProjectMemberRoleConflict as kind="conflict".
    with pytest.raises(PluginCommandError) as exc_info:
        _run(
            backend.agent_config_set_project_member(
                NexusAgentConfigSetProjectMemberArgs(
                    projectId="proj-a",
                    agentId="a_kernel",
                    roleId="pm",
                    expectedMemberPresent=True,
                    expectedRoleId="reviewer",
                ),
                object(),
            )
        )
    assert exc_info.value.kind == "conflict"

    # Re-assign proj-a from explicit None -> pm with exact fence; joinedAt STILL preserved.
    reassigned_a = store.set_project_member(
        "proj-a",
        "a_kernel",
        role_id="pm",
        expected_member_present=True,
        expected_role_id=None,
        now=3000.0,
    )
    assert reassigned_a["roleId"] == "pm"
    assert reassigned_a["joinedAt"] == joined_at_a

    # Fenced remove_project_member rejects stale expected_role_id and succeeds with exact fence
    with pytest.raises(ProjectMemberRoleConflict):
        store.remove_project_member(
            "proj-a",
            "a_kernel",
            expected_member_present=True,
            expected_role_id="reviewer",
        )

    # Simulate full reload from disk: proj-a is pm (joinedAt preserved), proj-b still builder-backend!
    reloaded = NexusBackend(_Host(tmp_path / "plugin-data"))._require_agent_config_store()
    assert reloaded.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_kernel")["roleId"] == "pm"
    assert reloaded.resolve_effective_view(harness="claude", project="proj-b", agent_id="a_kernel")["roleId"] == "builder-backend"
    assert reloaded.snapshot()["projectMembers"]["proj-a"]["a_kernel"]["joinedAt"] == joined_at_a
    assert reloaded.snapshot()["agentRoles"]["a_kernel"] == "builder-backend"

    # Removing proj-a with exact fence restores absent membership without wiping legacy fleet fallback!
    assert reloaded.remove_project_member(
        "proj-a",
        "a_kernel",
        expected_member_present=True,
        expected_role_id="pm",
    ) is True
    assert "proj-a" not in reloaded.snapshot()["projectMembers"]
    assert reloaded.snapshot()["agentRoles"]["a_kernel"] == "builder-backend"
    assert reloaded.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_kernel")["roleId"] == "builder-backend"
