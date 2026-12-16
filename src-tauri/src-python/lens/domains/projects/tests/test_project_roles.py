"""Durable project role setup and global role defaults tests (T-1611, D-116, D-117a)."""
from __future__ import annotations

import os
import stat
from types import SimpleNamespace

import pytest

import lens.domains.projects._helpers as helpers
from lens.domains.projects.project_roles import (
    DEFAULT_BASE_SKILLS,
    ProjectRolesConflict,
    import_legacy_project_roles,
    read_global_role_defaults,
    read_project_roles,
    save_global_role_defaults,
    save_project_roles,
)
from lens.runtime.command import _REGISTRY


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(
        helpers,
        "_read_project",
        lambda project_id: SimpleNamespace(id=project_id) if project_id in ("p1", "p2") else None,
    )
    return tmp_path


def test_service_registers_durable_project_roles_commands():
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert {
        "projects.global_role_defaults_read",
        "projects.global_role_defaults_save",
        "projects.project_roles_read",
        "projects.project_roles_save",
        "projects.project_roles_import_legacy",
    } <= set(_REGISTRY)


def test_global_role_defaults_and_project_roles_round_trip_0600_and_conflict(home):
    empty_global = read_global_role_defaults()
    assert empty_global.exists is False
    assert empty_global.revision == 0
    assert empty_global.roles == {}

    saved_global = save_global_role_defaults(
        {
            "builder-backend": {
                "skills": ["buildbox-ops", "rust-check"],
                "mcpServers": {
                    "docs": {
                        "enabled": True,
                        "spec": {"type": "http", "url": "http://127.0.0.1:4199"},
                    }
                },
                "hubGrants": {"memory": "allow", "playwright": "allow"},
                "jobs": [{"name": "nightly-sweep", "run": "each"}],
            }
        },
        expected_revision=0,
        now_ms=1000,
    )
    assert saved_global.exists is True
    assert saved_global.revision == 1
    assert saved_global.roles["builder-backend"].hub_grants == {
        "memory": "allow",
        "playwright": "allow",
    }
    if os.name == "posix":
        assert stat.S_IMODE((home / "role-defaults.json").stat().st_mode) == 0o600

    # Stale expected_revision refused cleanly.
    with pytest.raises(ProjectRolesConflict):
        save_global_role_defaults({}, expected_revision=0)

    # Project roles starts empty with default base skills + exposes globalDefaults.
    empty_proj = read_project_roles("p1")
    assert empty_proj.exists is False
    assert empty_proj.base_skills == list(DEFAULT_BASE_SKILLS)
    assert "builder-backend" in empty_proj.global_defaults

    # Project tailoring can add MCP/Hub grants, tombstone global MCP without repeating spec,
    # disable a global skill, and record jobs + changes.
    saved_proj = save_project_roles(
        "p1",
        base_skills=["nexus-bus", "lens-commands", "crit"],
        roles={
            "builder-backend": {
                "skills": ["lens-ci"],
                "disabledSkills": ["rust-check"],
                "mcpServers": {
                    "docs": {"enabled": False},
                    "lens-sql": {
                        "enabled": True,
                        "spec": {"type": "stdio", "command": "/usr/local/bin/sql-mcp"},
                    },
                },
                "hubGrants": {"lens_tools": "allow", "playwright": "deny"},
                "jobs": [{"name": "lens-audit", "run": "one"}],
            }
        },
        jobs=[{"name": "lens-audit", "kind": "routine", "when": "daily", "summary": "Audit"}],
        changes=[
            {
                "id": "1-a_vector",
                "agentId": "a_vector",
                "agentName": "vector",
                "fromRoleId": None,
                "fromLabel": "No role",
                "toRoleId": "builder-backend",
                "toLabel": "Builder backend",
                "at": 1000,
                "by": "owner",
                "note": "Assigned",
                "noteStatus": "accepted",
            }
        ],
        expected_revision=0,
        now_ms=2000,
    )
    assert saved_proj.exists is True
    assert saved_proj.revision == 1
    assert saved_proj.base_skills == ["nexus-bus", "lens-commands", "crit"]
    bundle = saved_proj.roles["builder-backend"]
    assert bundle.skills == ["lens-ci"]
    assert bundle.disabled_skills == ["rust-check"]
    assert bundle.mcp_servers["docs"] == {"enabled": False}
    assert bundle.hub_grants == {"lens_tools": "allow", "playwright": "deny"}
    assert len(saved_proj.changes) == 1

    with pytest.raises(ProjectRolesConflict):
        save_project_roles("p1", base_skills=[], roles={}, jobs=[], changes=[], expected_revision=0)


def test_import_legacy_is_idempotent_and_never_clobbers_disk(home):
    first = import_legacy_project_roles(
        "p1",
        base_skills=["nexus-bus", "lens-commands", "legacy-skill"],
        roles={"pm": {"skills": ["board-pm"], "jobs": []}},
        jobs=[],
        changes=[],
        now_ms=3000,
    )
    assert first.exists is True
    assert first.imported is True
    assert first.revision == 1
    assert first.roles["pm"].skills == ["board-pm"]

    # Second import with stale browser data MUST return disk truth untouched.
    second = import_legacy_project_roles(
        "p1",
        base_skills=["nexus-bus"],
        roles={"pm": {"skills": ["stale-browser-skill"], "jobs": []}},
        jobs=[],
        changes=[],
        now_ms=4000,
    )
    assert second.revision == 1
    assert second.roles["pm"].skills == ["board-pm"]


def test_fail_closed_validation_refuses_reserved_nexus_bus_and_symlinks(home):
    with pytest.raises(ValueError, match="nexus-bus"):
        save_global_role_defaults(
            {
                "pm": {
                    "mcpServers": {
                        "nexus-bus": {
                            "enabled": True,
                            "spec": {"type": "stdio", "command": "/bin/false"},
                        }
                    }
                }
            }
        )
    with pytest.raises(ValueError, match="nexus-bus"):
        save_project_roles(
            "p1",
            base_skills=None,
            roles={
                "pm": {
                    "mcpServers": {
                        "Nexus_Bus": {
                            "enabled": True,
                            "spec": {"type": "http", "url": "http://127.0.0.1:9999"},
                        }
                    }
                }
            },
            jobs=[],
            changes=[],
        )
    with pytest.raises(ValueError, match="spec is required"):
        save_global_role_defaults({"pm": {"mcpServers": {"docs": {"enabled": True}}}})
    with pytest.raises(ValueError, match="hubGrants"):
        save_global_role_defaults({"pm": {"hubGrants": {"bad/tool/extra": "allow"}}})
    with pytest.raises(RuntimeError, match="project not found"):
        read_project_roles("does-not-exist")

    # Refuse symlinked role-defaults.json
    real_target = home / "elsewhere.json"
    real_target.write_text("{}", encoding="utf-8")
    (home / "role-defaults.json").symlink_to(real_target)
    with pytest.raises(RuntimeError, match="could not be verified"):
        read_global_role_defaults()
