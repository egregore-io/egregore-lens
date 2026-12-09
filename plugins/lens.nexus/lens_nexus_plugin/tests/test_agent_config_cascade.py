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
    AgentConfigStore,
    LAUNCH_CONFIG_VERSION,
    MAX_LAUNCH_SETTINGS_BYTES,
    MAX_LAUNCH_SKILL_BYTES,
)
from lens_nexus_plugin.backend import NexusBackend, register
from lens_nexus_plugin.bridge_models import (
    NexusAgentConfigReadArgs,
    NexusAgentConfigSetGroupsArgs,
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
    # Provenance tracks exact winning level for every item.
    assert view["cascade"] == ["defaults", "project:egregore-nexus", "group:builders", "agent:a_nimbus"]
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
    assert {"agent_config_read", "agent_config_set_scope", "agent_config_set_groups"} <= set(host.commands)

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
        hub_grants={"playwright": "deny"},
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
        hub_grants={"playwright": "allow"},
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

    expected_launch_config = {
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
    }

    # 1. Resume without explicit harness: discovers harness via agents.show and sends 4-level config (incl. agent:a_nimbus).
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
    assert len(show_calls) == 1
    assert seen_posts[-1][1] == {
        "sessionId": "s_nimbus",
        "action": "resume",
        "launchConfig": expected_launch_config,
    }

    # 2. Restart with explicit harness: sends 4-level config without extra agents.show round-trip.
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
    assert len(show_calls) == 1
    assert seen_posts[-1][1] == {
        "sessionId": "s_nimbus",
        "action": "restart",
        "launchConfig": expected_launch_config,
    }

    # 3. Stop must NOT resolve or send launchConfig and must NOT call agents.show.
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
    assert len(show_calls) == 1
    assert seen_posts[-1][1] == {
        "sessionId": "s_nimbus",
        "action": "stop",
    }

    # 4. Resume for a session_id not present in agents.show runtimes omits launchConfig (no guessing runtimes[0]).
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
    assert len(show_calls) == 2
    assert seen_posts[-1][1] == {
        "sessionId": "s_other_unmatched",
        "action": "resume",
    }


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
