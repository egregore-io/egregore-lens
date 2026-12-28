"""Tests for Team role differences (team-roles.json) and default project reviewer policy."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.project_roles import (
    read_global_role_defaults,
    read_project_roles,
    save_global_role_defaults,
    save_project_roles,
)
from lens.domains.projects.role_policies import (
    resolve_reviewer_id,
    set_policy,
)
from lens.domains.projects.team_roles import (
    TEAM_ROLES_FILENAME,
    TeamRoleResetArgs,
    TeamRolesSaveArgs,
    TeamRolesUnsupportedVersion,
    TeamRoleToggleArgs,
    put_back_team_role,
    read_team_roles,
    reset_team_role_to_library,
    save_team_roles,
    take_out_team_role,
)
from lens.schemas import ActionItemCreateArgs, ActionItemUpdateArgs, CreateProjectArgs


class _FakeHandle:
    pass


def _run(coro):
    return asyncio.run(coro)


@pytest.fixture
def roles_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.appspace as appspace
    import lens.domains.projects._helpers as helpers
    import lens.stores.scaffold_cache as cache

    db_path = tmp_path / "ui_cache.db"
    monkeypatch.setattr(cache, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(helpers, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)

    handle = _FakeHandle()
    p1 = _run(create_project_impl(CreateProjectArgs(name="Alpha"), handle))
    p2 = _run(create_project_impl(CreateProjectArgs(name="Beta"), handle))
    p3 = _run(create_project_impl(CreateProjectArgs(name="Gamma"), handle))
    return (p1, p2, p3), tmp_path, handle


def test_migrates_three_distinct_legacy_roles_files_losslessly_without_touching_roles_json(roles_env):
    (p1, p2, p3), data_home, _ = roles_env

    # Seed global library defaults.
    save_global_role_defaults(
        {
            "reviewer": {
                "skills": ["role-reviewer", "explain-a-change"],
                "disabledSkills": [],
                "hubGrants": {"tickets/read": "allow", "changes/pass": "allow"},
                "mcpServers": {},
                "jobs": [{"name": "verdict-missing", "run": "each"}],
            },
            "pm": {
                "skills": ["role-pm"],
                "disabledSkills": [],
                "hubGrants": {"tickets/write": "allow"},
                "mcpServers": {},
                "jobs": [],
            },
        }
    )

    # Project 1: edits reviewer job run mode ("each" -> "one"), adds a skill, retires evaluator, keeps a skill file.
    save_project_roles(
        p1.id,
        base_skills=["nexus-bus", "lens-commands", "lens-design"],
        definitions=[
            {"id": "pm", "label": "PM", "icon": "compass", "color": "amber"},
            {"id": "reviewer", "label": "Change reviewer", "icon": "shield-check", "color": "blue"},
            {"id": "builder-ui", "label": "Builder UI", "icon": "layout", "color": "indigo"},
        ],
        retired_role_ids=["evaluator"],
        retired_definitions=[{"id": "evaluator", "label": "Evaluator", "icon": "gauge", "color": "green"}],
        member_roles={"agent-r": "reviewer", "agent-b": "builder-ui"},
        roles={
            "reviewer": {
                "skills": ["role-reviewer", "explain-a-change", "security-review"],
                "disabledSkills": [],
                "hubGrants": {"tickets/read": "allow", "changes/pass": "allow", "changes/stop": "allow"},
                "mcpServers": {},
                "jobs": [{"name": "verdict-missing", "run": "one"}],
            },
            "pm": {
                "skills": ["role-pm"],
                "disabledSkills": [],
                "hubGrants": {"tickets/write": "allow"},
                "mcpServers": {},
                "jobs": [],
            },
        },
        jobs=[{"name": "verdict-missing", "kind": "notice", "when": "When a ticket passed", "summary": "Check"}],
        changes=[],
    )
    guide_path = data_home / "projects" / p1.id / "skills" / "role-reviewer" / "SKILL.md"
    guide_path.parent.mkdir(parents=True, exist_ok=True)
    guide_text = "# Reviewer guide for Alpha\nKeep explanations plain.\n"
    guide_path.write_text(guide_text, encoding="utf-8")

    # Project 2: custom local role + MCP server + removed base skill + role change log.
    save_project_roles(
        p2.id,
        base_skills=["nexus-bus"],
        definitions=[
            {"id": "pm", "label": "PM", "icon": "compass", "color": "amber"},
            {"id": "release-captain", "label": "Release captain", "icon": "layers", "color": "green"},
        ],
        member_roles={"agent-c": "release-captain"},
        roles={
            "release-captain": {
                "skills": ["release-checklist"],
                "disabledSkills": ["old-skill"],
                "hubGrants": {"git/merge": "allow"},
                "mcpServers": {
                    "ci-box": {"enabled": True, "spec": {"type": "http", "url": "https://ci.local/mcp"}}
                },
                "jobs": [{"name": "nightly-check", "run": "one"}],
            }
        },
        jobs=[],
        changes=[
            {
                "id": "chg-1",
                "agentId": "agent-c",
                "agentName": "Captain",
                "fromRoleId": None,
                "fromLabel": "No role",
                "toRoleId": "release-captain",
                "toLabel": "Release captain",
                "at": 1700000000000,
                "by": "operator",
                "note": "Initial setup",
                "noteStatus": "accepted",
            }
        ],
    )

    # Project 3: policy has one held role ("quiet-live") and one unheld override ("ghost-role").
    set_policy(
        p3.id,
        {
            "pm": "agent-pm",
            "members": {"agent-q": {"roles": ["quiet-live"], "idleAlerts": False}},
            "roleOverrides": {
                "quiet-live": {"idleAlerts": False},
                "ghost-role": {"idleAlerts": False},
            },
        },
    )
    save_project_roles(
        p3.id,
        base_skills=None,
        definitions=[
            {"id": "pm", "label": "PM", "icon": "compass", "color": "amber"},
            {"id": "reviewer", "label": "Reviewer", "icon": "shield-check", "color": "purple"},
        ],
        member_roles={"agent-pm": "pm"},
        roles={},
        jobs=[],
        changes=[],
    )

    for project in (p1, p2, p3):
        legacy_path = data_home / "projects" / project.id / "roles.json"
        legacy_bytes_before = legacy_path.read_bytes()
        legacy_doc = read_project_roles(project.id)

        first = read_team_roles(project.id)
        second = read_team_roles(project.id)

        assert first.migrated is True
        assert second.migrated is False
        # Legacy roles.json must remain byte-for-byte untouched for rollback safety.
        assert legacy_path.read_bytes() == legacy_bytes_before
        assert (data_home / "projects" / project.id / TEAM_ROLES_FILENAME).is_file()

        # Second read yields the exact same effective view.
        assert first.model_dump(exclude={"migrated"}) == second.model_dump(exclude={"migrated"})

        # Base skills, member roles, and changes match field by field.
        assert first.effective_base_skills == legacy_doc.base_skills
        assert first.member_roles == legacy_doc.member_roles
        assert [c.model_dump() for c in first.changes] == [c.model_dump() for c in legacy_doc.changes]

        # Every active role's effective bundle matches the legacy effective bundle field by field.
        by_id = {r.id: r for r in first.resolved_roles}
        for legacy_def in legacy_doc.definitions:
            if legacy_def.id == "ghost-role":
                continue
            resolved = by_id[legacy_def.id]
            assert resolved.label == legacy_def.label
            assert resolved.icon == legacy_def.icon
            assert resolved.color == legacy_def.color
            expected_bundle = legacy_doc.roles.get(legacy_def.id) or legacy_doc.global_defaults.get(legacy_def.id)
            if expected_bundle is not None:
                assert resolved.bundle.skills == expected_bundle.skills
                assert resolved.bundle.disabled_skills == expected_bundle.disabled_skills
                assert resolved.bundle.hub_grants == expected_bundle.hub_grants
                assert resolved.bundle.mcp_servers == expected_bundle.mcp_servers
                assert [(j.name, j.run) for j in resolved.bundle.jobs] == [
                    (j.name, j.run) for j in expected_bundle.jobs
                ]

    # Verify project-specific assertions:
    p1_team = read_team_roles(p1.id)
    # Unchanged "pm" has NO project delta stored in team-roles.json.
    assert "pm" not in p1_team.role_deltas
    # Changed "reviewer" carries ONLY the differences and derives guide presence from disk without touching file bytes.
    assert p1_team.role_deltas["reviewer"].jobs_run == {"verdict-missing": "one"}
    assert p1_team.role_deltas["reviewer"].skills_add == ["security-review"]
    p1_rev = next(r for r in p1_team.resolved_roles if r.id == "reviewer")
    assert p1_rev.has_project_guide is True
    assert "guide" in p1_rev.differences
    assert "jobs" in p1_rev.differences
    assert guide_path.read_text(encoding="utf-8") == guide_text
    assert [t.id for t in p1_team.taken_out] == ["evaluator"]

    # Project 3 migrated held "quiet-live" into uses/localRoles, and did NOT promote unheld "ghost-role".
    p3_team = read_team_roles(p3.id)
    assert "quiet-live" in p3_team.uses
    assert "quiet-live" in p3_team.local_roles
    assert "ghost-role" not in p3_team.uses
    assert "ghost-role" not in p3_team.local_roles


def test_as_in_library_removes_one_difference_and_leaves_others_and_projects_untouched(roles_env):
    (p1, p2, _), _, _ = roles_env
    save_global_role_defaults(
        {
            "reviewer": {
                "skills": ["role-reviewer"],
                "disabledSkills": [],
                "hubGrants": {"changes/pass": "allow"},
                "mcpServers": {},
                "jobs": [{"name": "verdict-missing", "run": "each"}],
            }
        }
    )
    global_before = read_global_role_defaults().model_dump()

    # Edit p1 with differences on both reviewer and pm, plus member assignments.
    saved_p1 = save_team_roles(
        TeamRolesSaveArgs(
            projectId=p1.id,
            uses=["pm", "reviewer"],
            memberRoles={"agent-r": "reviewer", "agent-p": "pm"},
            roles={
                "reviewer": {
                    "source": "lens",
                    "label": "Custom reviewer",
                    "skillsAdd": ["extra-skill"],
                    "jobsRun": {"verdict-missing": "one"},
                },
                "pm": {
                    "source": "lens",
                    "skillsAdd": ["pm-extra"],
                },
            },
        )
    )
    # Edit p2 independently.
    save_team_roles(
        TeamRolesSaveArgs(
            projectId=p2.id,
            uses=["reviewer"],
            roles={"reviewer": {"source": "lens", "skillsAdd": ["beta-only"]}},
        )
    )

    # Reset ONLY reviewer in p1 ("As in the library").
    after_reset = reset_team_role_to_library(
        TeamRoleResetArgs(projectId=p1.id, roleId="reviewer", expectedRevision=saved_p1.revision)
    )
    assert "reviewer" not in after_reset.role_deltas
    # pm delta, uses order, and memberRoles stay intact.
    assert after_reset.role_deltas["pm"].skills_add == ["pm-extra"]
    assert after_reset.member_roles == {"agent-r": "reviewer", "agent-p": "pm"}
    assert after_reset.uses == ["pm", "reviewer"]
    rev = next(r for r in after_reset.resolved_roles if r.id == "reviewer")
    assert rev.label == "Reviewer"
    assert rev.bundle.skills == ["role-reviewer"]
    assert [(j.name, j.run) for j in rev.bundle.jobs] == [("verdict-missing", "each")]

    # Project 2 and global defaults were never modified.
    p2_after = read_team_roles(p2.id)
    assert p2_after.role_deltas["reviewer"].skills_add == ["beta-only"]
    assert read_global_role_defaults().model_dump() == global_before


def test_refuses_to_overwrite_newer_schema_version_and_preserves_unavailable_plugin_role(roles_env):
    (p1, p2, _), data_home, _ = roles_env

    # Newer version file on disk must neither be overwritten nor silently downgraded.
    future_path = data_home / "projects" / p1.id / TEAM_ROLES_FILENAME
    future_path.parent.mkdir(parents=True, exist_ok=True)
    future_bytes = json.dumps({"version": 99, "revision": 5, "uses": ["pm"]}).encode("utf-8")
    future_path.write_bytes(future_bytes)

    with pytest.raises(TeamRolesUnsupportedVersion):
        read_team_roles(p1.id)
    with pytest.raises(TeamRolesUnsupportedVersion):
        save_team_roles(TeamRolesSaveArgs(projectId=p1.id, uses=["pm"]))
    assert future_path.read_bytes() == future_bytes

    # Plugin-contributed role keeps knownAs name and all differences when plugin is absent.
    saved = save_team_roles(
        TeamRolesSaveArgs(
            projectId=p2.id,
            uses=["pm", "lens.video:editor"],
            roles={
                "lens.video:editor": {
                    "source": "plugin:lens.video",
                    "knownAs": {"label": "Video editor", "icon": "palette", "color": "pink"},
                    "skillsAdd": ["caption-style"],
                }
            },
        )
    )
    editor = next(r for r in saved.resolved_roles if r.id == "lens.video:editor")
    assert editor.plugin_unavailable is True
    assert editor.label == "Video editor"
    assert editor.icon == "palette"
    assert editor.color == "pink"
    assert editor.bundle.skills == ["caption-style"]

    # Taking out and putting back restores the plugin role and its delta intact.
    taken = take_out_team_role(
        TeamRoleToggleArgs(projectId=p2.id, roleId="lens.video:editor", expectedRevision=saved.revision)
    )
    assert "lens.video:editor" not in taken.uses
    assert any(t.id == "lens.video:editor" for t in taken.taken_out)

    restored = put_back_team_role(
        TeamRoleToggleArgs(projectId=p2.id, roleId="lens.video:editor", expectedRevision=taken.revision)
    )
    assert "lens.video:editor" in restored.uses
    restored_editor = next(r for r in restored.resolved_roles if r.id == "lens.video:editor")
    assert restored_editor.label == "Video editor"
    assert restored_editor.bundle.skills == ["caption-style"]


def test_default_reviewer_policy_fills_new_and_review_tickets_without_assigning_builder(roles_env):
    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import action_item_create_impl, action_item_update_impl

    (p1, _, _), _, handle = roles_env
    set_policy(p1.id, {"pm": "agent-pm", "reviewer": "agent-rev", "merger": "agent-mer"})

    assert resolve_reviewer_id({"reviewer": "agent-rev"}, builder_id="agent-bld") == "agent-rev"
    assert resolve_reviewer_id({"reviewer": "agent-rev"}, builder_id="agent-rev") is None

    def _item(item_id: str, title: str, **extra):
        return {
            "id": item_id,
            "title": title,
            "egregoreProjectId": p1.id,
            "createdAt": 1700000000000,
            "updatedAt": 1700000000000,
            **extra,
        }

    # 1. Creating a ticket without an explicit reviewer fills the project's default reviewer.
    created = _run(
        action_item_create_impl(
            ActionItemCreateArgs(item=_item("item-default-1", "Ship feature")),
            handle,
        )
    )
    assert created.metadata.get("reviewerId") == "agent-rev"

    # Moving that ticket to in_review assigns the default reviewer automatically.
    in_rev = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=created.id,
                patch={"status": "in_review", "assignee": {"type": "agent", "id": "agent-bld"}},
            ),
            handle,
        )
    )
    assert in_rev.activeReview is not None
    assert in_rev.activeReview["reviewerId"] == "agent-rev"

    # Explicit clear (reviewerId="") clears the reviewer rather than re-filling the default.
    cleared = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(id=created.id, patch={"reviewerId": ""}),
            handle,
        )
    )
    assert cleared.activeReview is not None
    assert cleared.activeReview["reviewerId"] is None

    # 2. Explicit reviewer always wins over the default.
    other = _run(
        action_item_create_impl(
            ActionItemCreateArgs(item=_item("item-explicit-2", "Explicit review")),
            handle,
        )
    )
    explicit = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=other.id,
                patch={"status": "in_review", "reviewerId": "agent-custom", "assignee": {"type": "agent", "id": "agent-bld"}},
            ),
            handle,
        )
    )
    assert explicit.activeReview is not None
    assert explicit.activeReview["reviewerId"] == "agent-custom"

    # 3. Builder is NEVER auto-assigned as reviewer (at create or when entering review).
    by_rev = _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=_item(
                    "item-builder-3",
                    "Built by default reviewer",
                    assignee={"type": "agent", "id": "agent-rev"},
                )
            ),
            handle,
        )
    )
    assert by_rev.metadata.get("reviewerId") is None

    by_rev_review = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(id=by_rev.id, patch={"status": "in_review"}),
            handle,
        )
    )
    assert by_rev_review.activeReview is None or by_rev_review.activeReview.get("reviewerId") is None

    # Even if created unassigned (receiving default metadata reviewerId) and later taken by the reviewer.
    taken_later = _run(
        action_item_create_impl(
            ActionItemCreateArgs(item=_item("item-taken-4", "Taken later by reviewer")),
            handle,
        )
    )
    assert taken_later.metadata.get("reviewerId") == "agent-rev"
    taken_later_review = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=taken_later.id,
                patch={"status": "in_review", "assignee": {"type": "agent", "id": "agent-rev"}},
            ),
            handle,
        )
    )
    assert taken_later_review.activeReview is None or taken_later_review.activeReview.get("reviewerId") is None

    # 4. Direct board store create_item / update_item also respects default reviewer and builder guard.
    direct = board_store.create_item(
        title="Direct board ticket",
        project_id=p1.id,
        owner="agent-bld",
        actor="user",
    )
    assert direct["metadata"].get("reviewerId") == "agent-rev"
    direct_rev = board_store.update_item(direct["id"], status="in_review", actor="user")
    assert direct_rev["activeReview"] is not None
    assert direct_rev["activeReview"]["reviewerId"] == "agent-rev"


def test_owner_change_supersedes_active_self_review_round(roles_env):
    from lens.domains.board import store as board_store
    from lens.domains.projects.action_items import action_item_create_impl, action_item_update_impl

    (p1, _, _), _, handle = roles_env
    set_policy(p1.id, {"pm": "agent-pm", "reviewer": "agent-rev", "merger": "agent-mer"})

    # 1. Via action_item_update_impl: active reviewer becomes owner -> active self-review round is superseded.
    created = _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item={
                    "id": "item-owner-flip-1",
                    "title": "Owner becomes reviewer",
                    "egregoreProjectId": p1.id,
                    "assignee": {"type": "agent", "id": "agent-bld"},
                    "createdAt": 1700000000000,
                    "updatedAt": 1700000000000,
                }
            ),
            handle,
        )
    )
    in_rev = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(id=created.id, patch={"status": "in_review"}),
            handle,
        )
    )
    assert in_rev.activeReview is not None
    assert in_rev.activeReview["reviewerId"] == "agent-rev"

    reassigned = _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=created.id,
                patch={"assignee": {"type": "agent", "id": "agent-rev"}},
            ),
            handle,
        )
    )
    assert reassigned.status == "in_review"
    assert reassigned.activeReview is None or reassigned.activeReview.get("reviewerId") != "agent-rev"

    # 2. Via board_store.update_item: explicit reviewer becomes owner -> replaced by non-builder default reviewer.
    direct = board_store.create_item(
        title="Direct owner flip",
        project_id=p1.id,
        owner="agent-bld",
        metadata={"reviewerId": "agent-other"},
        actor="user",
    )
    direct_in_rev = board_store.update_item(direct["id"], status="in_review", actor="user")
    assert direct_in_rev["activeReview"] is not None
    assert direct_in_rev["activeReview"]["reviewerId"] == "agent-other"
    flipped = board_store.update_item(direct["id"], owner="agent-other", actor="user")
    assert flipped["status"] == "in_review"
    assert flipped["activeReview"] is not None
    assert flipped["activeReview"]["reviewerId"] == "agent-rev"

    # Flipping owner again to the default reviewer clears active reviewer so builder never self-reviews.
    flipped_to_default = board_store.update_item(direct["id"], owner="agent-rev", actor="user")
    assert flipped_to_default["status"] == "in_review"
    assert (
        flipped_to_default["activeReview"] is None
        or flipped_to_default["activeReview"].get("reviewerId") is None
    )


def test_legacy_partial_override_preserves_inherited_skills_and_jobs_on_migration(roles_env):
    (p1, _, _), data_home, _ = roles_env
    save_global_role_defaults(
        {
            "reviewer": {
                "skills": ["role-reviewer", "explain-a-change"],
                "disabledSkills": [],
                "hubGrants": {"tickets/read": "allow"},
                "mcpServers": {},
                "jobs": [{"name": "verdict-missing", "run": "each"}],
            }
        }
    )
    # Write a legacy roles.json containing ONLY partial project overrides (without duplicating inherited globals).
    legacy_path = data_home / "projects" / p1.id / "roles.json"
    legacy_path.parent.mkdir(parents=True, exist_ok=True)
    legacy_path.write_text(
        json.dumps(
            {
                "version": 2,
                "definitions": [{"id": "reviewer", "label": "Reviewer", "icon": "shield-check", "color": "purple"}],
                "roles": {
                    "reviewer": {
                        "skills": ["security-audit"],
                        "disabledSkills": ["explain-a-change"],
                        "hubGrants": {"changes/pass": "allow"},
                        "mcpServers": {},
                        "jobs": [{"name": "extra-check", "run": "one"}],
                    }
                },
            }
        ),
        encoding="utf-8",
    )

    migrated = read_team_roles(p1.id)
    rev = next(r for r in migrated.resolved_roles if r.id == "reviewer")
    assert "role-reviewer" in rev.bundle.skills
    assert "security-audit" in rev.bundle.skills
    assert "explain-a-change" not in rev.bundle.skills
    assert "explain-a-change" in rev.bundle.disabled_skills
    assert rev.bundle.hub_grants == {"tickets/read": "allow", "changes/pass": "allow"}
    assert {(j.name, j.run) for j in rev.bundle.jobs} == {
        ("verdict-missing", "each"),
        ("extra-check", "one"),
    }


def test_jobs_run_applies_to_added_jobs_and_member_roles_keeps_plugin_role_ids(roles_env):
    (p1, _, _), _, _ = roles_env
    saved = save_team_roles(
        TeamRolesSaveArgs(
            projectId=p1.id,
            uses=["reviewer", "lens.video:editor"],
            memberRoles={"agent-v": "lens.video:editor", "agent-r": "reviewer"},
            roles={
                "reviewer": {
                    "source": "lens",
                    "jobsAdd": [{"name": "queue-check", "run": "each"}],
                    "jobsRun": {"queue-check": "one"},
                },
                "lens.video:editor": {
                    "source": "plugin:lens.video",
                    "knownAs": {"label": "Video editor", "icon": "sparkles", "color": "amber"},
                },
            },
        )
    )
    rev = next(r for r in saved.resolved_roles if r.id == "reviewer")
    assert [(j.name, j.run) for j in rev.bundle.jobs] == [("queue-check", "one")]
    assert saved.member_roles == {"agent-v": "lens.video:editor", "agent-r": "reviewer"}

    reread = read_team_roles(p1.id)
    assert reread.member_roles == {"agent-v": "lens.video:editor", "agent-r": "reviewer"}


def test_patch_policy_updates_single_holder_without_erasing_other_fields(roles_env):
    from lens.domains.projects.role_policies import get_policy, patch_policy

    (p1, _, _), _, _ = roles_env
    set_policy(
        p1.id,
        {
            "pm": "agent-pm",
            "reviewer": "agent-rev-1",
            "merger": "agent-mer",
            "idleThresholdSec": 900,
            "roleOverrides": {"pm": {"idleAlerts": False}},
            "members": {"agent-pm": {"roles": ["pm"], "idleAlerts": True}},
        },
    )
    updated = patch_policy(p1.id, {"reviewer": "agent-rev-2"})
    assert updated["reviewer"] == "agent-rev-2"
    assert updated["pm"] == "agent-pm"
    assert updated["merger"] == "agent-mer"
    assert updated["idleThresholdSec"] == 900
    assert updated["roleOverrides"] == {"pm": {"idleAlerts": False}}
    assert updated["members"] == {"agent-pm": {"roles": ["pm"], "idleAlerts": True}}
    assert get_policy(p1.id) == updated

