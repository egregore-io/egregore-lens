"""The config reads the agent profile's assignment tests are built on.

`tests/fixtures/skill_assignments.json` holds what the real store answers for
one agent in two projects, first with no project named (the store then uses the
agent's default project) and then for each project. The profile's own tests read
the same file, so a change in how the store resolves scopes fails here first.

Rewrite the file after a deliberate change:
    python plugins/lens.nexus/lens_nexus_plugin/tests/test_skill_assignment_reads.py
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from lens_nexus_plugin.agent_config import AgentConfigStore

FIXTURE = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "skill_assignments.json"
AGENT = "a_designer"
HOME_PROJECT = "p1"
OTHER_PROJECT = "p2"
DISCOVERED = [
    {"name": "graph-user", "description": "", "allowedTools": ["mcp__graph__delete"], "requiredMcpServers": []},
]
SCOPES: dict[str, dict[str, dict[str, Any]]] = {
    "defaults": {"default-on": {"enabled": True}, "default-muted": {"enabled": True}},
    f"project:{HOME_PROJECT}/role:designer": {
        name: {"enabled": True} for name in ("role-owned", "role-muted", "role-restored")
    },
    f"agent:{AGENT}": {
        "agent-wide": {"enabled": True},
        "off-here": {"enabled": True},
        "role-muted": {"enabled": False},
        "role-restored": {"enabled": False},
        "default-muted": {"enabled": False},
    },
    f"project:{HOME_PROJECT}": {"whole-project": {"enabled": True}},
    f"project:{HOME_PROJECT}/agent:{AGENT}": {
        "project-only": {"enabled": True},
        "graph-user": {"enabled": True},
        "off-here": {"enabled": False},
        "role-restored": {"enabled": True},
        "written-here": {"enabled": True, "content": "Follow the house style."},
    },
}
MEMBER = f"project:{HOME_PROJECT}/agent:{AGENT}"
AGENT_SCOPE = f"agent:{AGENT}"
# One switch each: what the profile writes, and what the agent then gets in each project.
WRITES: list[dict[str, Any]] = [
    {"name": "project-only", "scope": MEMBER, "next": False, "value": None, "after": [False, False]},
    {"name": "agent-wide", "scope": AGENT_SCOPE, "next": False, "value": None, "after": [False, False]},
    {"name": "role-owned", "scope": MEMBER, "next": False, "value": {"enabled": False}, "after": [False, False]},
    {"name": "role-restored", "scope": AGENT_SCOPE, "next": True, "value": {"enabled": True}, "after": [True, True]},
    {"name": "off-here", "scope": MEMBER, "next": True, "value": {"enabled": True}, "after": [True, True]},
    {"name": "default-muted", "scope": AGENT_SCOPE, "next": True, "value": None, "after": [True, True]},
    {"name": "default-on", "scope": AGENT_SCOPE, "next": False, "value": {"enabled": False}, "after": [False, False]},
    {"name": "written-here", "scope": MEMBER, "next": False, "value": {"enabled": False}, "after": [False, False]},
]


class _MemStorage:
    def __init__(self) -> None:
        self._data: dict[str, Any] = {}

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


def _store() -> AgentConfigStore:
    store = AgentConfigStore(_MemStorage())
    store.set_project_member(HOME_PROJECT, AGENT, role_id="designer", set_default_project=True, now=1.0)
    store.set_project_member(OTHER_PROJECT, AGENT, role_id="reviewer", now=1.0)
    for scope, skills in SCOPES.items():
        store.set_scope(scope, skills=skills)
    return store


def _read(store: AgentConfigStore, project: str | None) -> dict[str, Any]:
    snap = store.snapshot()
    view = store.resolve_effective_view(harness="codex", project=project, agent_id=AGENT, discovered_skills=DISCOVERED)
    return {
        **{key: snap[key] for key in ("version", "multiGroupMode", "groups", "agentGroups", "scopes")},
        "projectMembers": snap["projectMembers"],
        "agentDefaultProject": snap["agentDefaultProject"],
        "effective": {
            **{key: view[key] for key in ("harness", "cascade", "roleId", "projectId", "roleBundle")},
            "launchConfig": None,
            "provenance": {"skills": view["provenance"]["skills"], "mcpServers": view["provenance"]["mcpServers"]},
        },
    }


def _fixture() -> dict[str, Any]:
    store = _store()
    return json.loads(json.dumps({
        "agentId": AGENT,
        "discovered": DISCOVERED,
        "reads": {
            "unscoped": _read(store, None),
            HOME_PROJECT: _read(store, HOME_PROJECT),
            OTHER_PROJECT: _read(store, OTHER_PROJECT),
        },
        "requirements": {
            project: store.compute_agent_tool_requirements(
                agent_id=AGENT, project_id=project, harness="codex", discovered_skills=DISCOVERED
            )
            for project in (HOME_PROJECT, OTHER_PROJECT)
        },
        "writes": WRITES,
    }))


def _enabled(store: AgentConfigStore, project: str | None, name: str) -> bool:
    skills = store.resolve_effective_view(harness="codex", project=project, agent_id=AGENT)["provenance"]["skills"]
    return bool(skills.get(name, {}).get("enabled"))


def test_the_profile_fixture_is_what_the_store_answers() -> None:
    assert json.loads(FIXTURE.read_text(encoding="utf-8")) == _fixture()


def test_a_read_without_a_project_mixes_in_the_default_project() -> None:
    store = _store()
    assert _enabled(store, None, "project-only") is True
    assert "project-only" not in store.snapshot()["scopes"][AGENT_SCOPE]["skills"]
    assert _enabled(store, OTHER_PROJECT, "project-only") is False


@pytest.mark.parametrize("write", WRITES, ids=lambda w: f"{w['name']}-{'on' if w['next'] else 'off'}")
def test_each_profile_write_has_the_effect_the_switch_shows(write: dict[str, Any]) -> None:
    store = _store()
    store.set_scope(write["scope"], skills={write["name"]: write["value"]})
    assert [_enabled(store, project, write["name"]) for project in (HOME_PROJECT, OTHER_PROJECT)] == write["after"]


if __name__ == "__main__":
    FIXTURE.write_text(json.dumps(_fixture(), indent=2, sort_keys=True) + "\n", encoding="utf-8")
