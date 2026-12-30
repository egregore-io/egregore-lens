"""Project Team role differences stored in ``team-roles.json``.

Three-layer resolution (nearest wins):
1. Lens built-in default roles (read-only in code; ``source == "lens"``) and
   plugin-contributed roles (``source == "plugin:<plugin_id>"``, id prefixed by
   ``<plugin_id>:``).
2. Global role library (``LENS_DATA_HOME/role-defaults.json``): user's own
   roles and global versions of defaults.
3. Project Team (``LENS_DATA_HOME/projects/<project_id>/team-roles.json``):
   explicit ``uses`` order plus ONLY what differs in this project.

Legacy ``roles.json`` is NEVER overwritten so rolling back to an earlier Lens
release stays lossless. Migration runs once when ``team-roles.json`` does not
exist yet, and files written by a newer schema version are refused rather than
overwritten. Per-role project guides live in ``role_skills.py`` skill files
(``skills/role-<id>/SKILL.md``) and are derived on read, never duplicated here.
"""
from __future__ import annotations

import copy
import json
import re
import threading
import time
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from lens.domains.projects.project_roles import (
    DEFAULT_BASE_SKILLS,
    DEFAULT_ROLE_DEFINITIONS,
    MAX_ROLE_DEFINITIONS,
    MAX_ROLE_HUB_GRANTS,
    MAX_ROLE_MCP_SERVERS,
    MAX_ROLE_SKILLS,
    PROJECT_ROLES_FILENAME,
    VALID_ROLE_COLORS,
    VALID_ROLE_ICONS,
    ProjectRolesConflict,
    RoleBundleModel,
    RoleChangeModel,
    RoleJobLinkModel,
    RoleJobModel,
    _humanize_role_id,
    _normalize_changes_list,
    _normalize_jobs_list,
    _normalize_role_definitions,
    _normalize_roles_map,
    _normalize_skill_list,
    _read_json_safe,
    _validate_mcp_server_name,
    _validate_mcp_server_spec,
    _write_json_atomic,
    read_global_role_defaults,
)

TEAM_ROLES_FILENAME = "team-roles.json"
TEAM_ROLES_SCHEMA_VERSION = 1

_PLAIN_ROLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_PLUGIN_ROLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,48}:[a-z0-9][a-z0-9_-]{0,48}$")
_PLUGIN_SOURCE_RE = re.compile(r"^plugin:([a-z0-9][a-z0-9._-]{0,48})$")
_JOB_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_HUB_GRANT_TARGET_RE = re.compile(r"^(\*|[A-Za-z0-9_-]{1,64}(/[A-Za-z0-9_-]{1,64})?)$")

_LOCK = threading.RLock()

_BUILTIN_SUMMARIES: dict[str, str] = {
    "pm": "Hands out the work and answers for the plan.",
    "designer": "Draws first, builds after a yes.",
    "builder-backend": "Builds backend changes on a branch of their own.",
    "builder-ui": "Builds interface changes on a branch of their own.",
    "reviewer": "Checks the code and the builder's change document, edits where needed, and passes or stops it.",
    "evaluator": "Tests behaviour and checks quality before release.",
    "integrator": "Brings passed changes into main and nothing else.",
    "researcher": "Finds out, with sources, and says what is not known.",
    "assistant": "Helps across project work as asked.",
}

LENS_BUILTIN_ROLES: dict[str, dict[str, Any]] = {
    item["id"]: {
        "id": item["id"],
        "source": "lens",
        "label": item["label"],
        "summary": _BUILTIN_SUMMARIES.get(item["id"], ""),
        "icon": item["icon"],
        "color": item["color"],
        "bundle": {
            "skills": [],
            "disabledSkills": [],
            "mcpServers": {},
            "hubGrants": {},
            "jobs": [],
        },
    }
    for item in DEFAULT_ROLE_DEFINITIONS
}
LENS_BUILTIN_ORDER: tuple[str, ...] = tuple(item["id"] for item in DEFAULT_ROLE_DEFINITIONS)


class TeamRolesUnsupportedVersion(RuntimeError):
    """Raised when team-roles.json was written by a newer Lens version."""


class _CamelModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)


class KnownRoleIdentityModel(_CamelModel):
    label: str
    icon: str = "tag"
    color: str = "neutral"


class BaseSkillsDeltaModel(_CamelModel):
    skills_add: list[str] = Field(default_factory=list, alias="skillsAdd")
    skills_remove: list[str] = Field(default_factory=list, alias="skillsRemove")


class TeamRoleDeltaModel(_CamelModel):
    source: str = "lens"
    known_as: KnownRoleIdentityModel | None = Field(default=None, alias="knownAs")
    label: str | None = None
    summary: str | None = None
    icon: str | None = None
    color: str | None = None
    skills_add: list[str] = Field(default_factory=list, alias="skillsAdd")
    skills_remove: list[str] = Field(default_factory=list, alias="skillsRemove")
    disabled_skills_add: list[str] = Field(default_factory=list, alias="disabledSkillsAdd")
    disabled_skills_remove: list[str] = Field(default_factory=list, alias="disabledSkillsRemove")
    hub_grants: dict[str, Literal["allow", "deny"]] = Field(default_factory=dict, alias="hubGrants")
    hub_grants_remove: list[str] = Field(default_factory=list, alias="hubGrantsRemove")
    mcp_servers: dict[str, dict[str, Any]] = Field(default_factory=dict, alias="mcpServers")
    mcp_servers_remove: list[str] = Field(default_factory=list, alias="mcpServersRemove")
    jobs_add: list[RoleJobLinkModel] = Field(default_factory=list, alias="jobsAdd")
    jobs_remove: list[str] = Field(default_factory=list, alias="jobsRemove")
    jobs_run: dict[str, Literal["each", "one"]] = Field(default_factory=dict, alias="jobsRun")
    jobs_disabled: list[str] = Field(default_factory=list, alias="jobsDisabled")


class TakenOutRoleModel(_CamelModel):
    id: str
    source: str = "lens"
    at: int = 0
    known_as: KnownRoleIdentityModel | None = Field(default=None, alias="knownAs")
    previous_delta: TeamRoleDeltaModel | None = Field(default=None, alias="previousDelta")


class LocalRoleDefinitionModel(_CamelModel):
    id: str
    source: str = "user"
    label: str
    summary: str = ""
    icon: str = "tag"
    color: str = "neutral"
    known_as: KnownRoleIdentityModel | None = Field(default=None, alias="knownAs")


class ResolvedTeamRoleModel(_CamelModel):
    id: str
    source: str
    label: str
    summary: str = ""
    icon: str = "tag"
    color: str = "neutral"
    plugin_unavailable: bool = Field(default=False, alias="pluginUnavailable")
    has_project_guide: bool = Field(default=False, alias="hasProjectGuide")
    differences: list[str] = Field(default_factory=list)
    disabled_jobs: list[str] = Field(default_factory=list, alias="disabledJobs")
    bundle: RoleBundleModel = Field(default_factory=RoleBundleModel)


class TeamRolesReadArgs(_CamelModel):
    project_id: str = Field(alias="projectId")


class TeamRolesSaveArgs(_CamelModel):
    project_id: str = Field(alias="projectId")
    uses: list[str] | None = None
    taken_out: list[dict[str, Any]] | None = Field(default=None, alias="takenOut")
    base: dict[str, Any] | None = None
    member_roles: dict[str, str | None] | None = Field(default=None, alias="memberRoles")
    roles: dict[str, dict[str, Any]] | None = None
    local_roles: dict[str, dict[str, Any]] | None = Field(default=None, alias="localRoles")
    jobs: list[dict[str, Any]] | None = None
    changes: list[dict[str, Any]] | None = None
    expected_revision: int | None = Field(default=None, alias="expectedRevision")


class TeamRoleResetArgs(_CamelModel):
    project_id: str = Field(alias="projectId")
    role_id: str = Field(alias="roleId")
    expected_revision: int | None = Field(default=None, alias="expectedRevision")


class TeamRoleToggleArgs(_CamelModel):
    project_id: str = Field(alias="projectId")
    role_id: str = Field(alias="roleId")
    expected_revision: int | None = Field(default=None, alias="expectedRevision")


class TeamRolesDocument(_CamelModel):
    version: int = TEAM_ROLES_SCHEMA_VERSION
    project_id: str = Field(alias="projectId")
    path: str
    exists: bool
    migrated: bool = False
    revision: int = 0
    updated_at: int | None = Field(default=None, alias="updatedAt")
    uses: list[str] = Field(default_factory=list)
    taken_out: list[TakenOutRoleModel] = Field(default_factory=list, alias="takenOut")
    base: BaseSkillsDeltaModel = Field(default_factory=BaseSkillsDeltaModel)
    effective_base_skills: list[str] = Field(default_factory=lambda: list(DEFAULT_BASE_SKILLS), alias="effectiveBaseSkills")
    member_roles: dict[str, str | None] = Field(default_factory=dict, alias="memberRoles")
    role_deltas: dict[str, TeamRoleDeltaModel] = Field(default_factory=dict, alias="roleDeltas")
    local_roles: dict[str, LocalRoleDefinitionModel] = Field(default_factory=dict, alias="localRoles")
    resolved_roles: list[ResolvedTeamRoleModel] = Field(default_factory=list, alias="resolvedRoles")
    jobs: list[RoleJobModel] = Field(default_factory=list)
    changes: list[RoleChangeModel] = Field(default_factory=list)


def _normalize_team_member_roles(raw: Any) -> dict[str, str | None]:
    """Normalize project member role assignments, accepting both plain and plugin role IDs."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str | None] = {}
    for raw_agent, raw_role in raw.items():
        if not isinstance(raw_agent, str):
            continue
        aid = raw_agent.strip()
        if not aid:
            continue
        if raw_role is None:
            out[aid] = None
            continue
        if isinstance(raw_role, str):
            clean = raw_role.strip().lower()
            if not clean:
                out[aid] = None
            elif _PLAIN_ROLE_ID_RE.fullmatch(clean) or _PLUGIN_ROLE_ID_RE.fullmatch(clean):
                out[aid] = clean
    return out


def _merge_legacy_bundle_over_base(
    base_bundle: dict[str, Any],
    legacy_bundle: dict[str, Any],
) -> dict[str, Any]:
    """Compute the legacy effective bundle (global defaults + additive project overrides)."""
    base_disabled = list(base_bundle.get("disabledSkills", []))
    legacy_disabled = list(legacy_bundle.get("disabledSkills", []))
    merged_disabled: list[str] = []
    for s in base_disabled + legacy_disabled:
        if s not in merged_disabled:
            merged_disabled.append(s)

    disabled_set = set(merged_disabled)
    merged_skills: list[str] = []
    for s in base_bundle.get("skills", []):
        if s not in disabled_set and s not in merged_skills:
            merged_skills.append(s)
    for s in legacy_bundle.get("skills", []):
        if s not in merged_skills:
            merged_skills.append(s)

    merged_grants = dict(base_bundle.get("hubGrants", {}))
    merged_grants.update(legacy_bundle.get("hubGrants", {}))

    merged_mcp = copy.deepcopy(base_bundle.get("mcpServers", {}))
    for k, v in (legacy_bundle.get("mcpServers") or {}).items():
        merged_mcp[k] = copy.deepcopy(v)

    merged_jobs_map: dict[str, str] = {j["name"]: j["run"] for j in base_bundle.get("jobs", [])}
    for j in legacy_bundle.get("jobs", []):
        merged_jobs_map[j["name"]] = j["run"]
    merged_jobs = [{"name": n, "run": r} for n, r in merged_jobs_map.items()]

    return {
        "skills": merged_skills,
        "disabledSkills": merged_disabled,
        "hubGrants": merged_grants,
        "mcpServers": merged_mcp,
        "jobs": merged_jobs,
    }


def _valid_role_id(raw: Any) -> str:
    if not isinstance(raw, str):
        raise ValueError(f"invalid role id {raw!r}")
    clean = raw.strip().lower()
    if not (_PLAIN_ROLE_ID_RE.fullmatch(clean) or _PLUGIN_ROLE_ID_RE.fullmatch(clean)):
        raise ValueError(f"invalid role id {raw!r}")
    return clean


def _normalize_source(raw: Any, role_id: str) -> str:
    if isinstance(raw, str):
        s = raw.strip()
        if s == "lens":
            return "lens"
        if s == "user":
            return "user"
        match = _PLUGIN_SOURCE_RE.fullmatch(s)
        if match:
            plugin_id = match.group(1)
            if not role_id.startswith(f"{plugin_id}:"):
                raise ValueError(f"plugin role id {role_id!r} must start with {plugin_id!r}:")
            return s
    if ":" in role_id:
        plugin_id = role_id.split(":", 1)[0]
        return f"plugin:{plugin_id}"
    return "lens" if role_id in LENS_BUILTIN_ROLES else "user"


def _normalize_known_as(raw: Any, fallback_label: str, fallback_icon: str = "tag", fallback_color: str = "neutral") -> dict[str, str]:
    if isinstance(raw, dict):
        label = str(raw.get("label") or "").strip()[:64] or fallback_label
        icon = raw.get("icon")
        color = raw.get("color")
        return {
            "label": label,
            "icon": icon if isinstance(icon, str) and icon in VALID_ROLE_ICONS else fallback_icon,
            "color": color if isinstance(color, str) and color in VALID_ROLE_COLORS else fallback_color,
        }
    return {"label": fallback_label, "icon": fallback_icon, "color": fallback_color}


def _team_roles_paths(project_id: str) -> tuple[str, Path, Path]:
    from lens.domains.projects._helpers import (
        _project_internal_workspace_dir,
        _read_project,
        _validate_project_id,
    )

    clean_pid = _validate_project_id(project_id)
    if _read_project(clean_pid) is None:
        raise RuntimeError(f"project not found: {clean_pid}")
    home = _project_internal_workspace_dir(clean_pid)
    team_path = home / TEAM_ROLES_FILENAME
    legacy_path = home / PROJECT_ROLES_FILENAME
    for candidate in (home, team_path, legacy_path):
        if candidate.is_symlink():
            raise RuntimeError("The project's roles file path could not be verified.")
    return clean_pid, team_path, legacy_path


def _check_supported_version(parsed: dict[str, Any]) -> None:
    version = parsed.get("version", 1)
    if not isinstance(version, int) or version < 1:
        raise ValueError("corrupt team-roles.json: version must be a positive integer")
    if version > TEAM_ROLES_SCHEMA_VERSION:
        raise TeamRolesUnsupportedVersion(
            "This project's team-roles.json was written by a newer version of Lens and cannot be overwritten."
        )


def _normalize_base_delta(raw: Any) -> dict[str, list[str]]:
    if not isinstance(raw, dict):
        return {"skillsAdd": [], "skillsRemove": []}
    add = _normalize_skill_list(raw.get("skillsAdd", raw.get("skills_add")), field_name="base.skillsAdd")
    remove = _normalize_skill_list(raw.get("skillsRemove", raw.get("skills_remove")), field_name="base.skillsRemove")
    remove = [s for s in remove if s not in add]
    return {"skillsAdd": add, "skillsRemove": remove}


def _normalize_delta(role_id: str, raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError(f"role delta for {role_id!r} must be an object")
    source = _normalize_source(raw.get("source"), role_id)
    out: dict[str, Any] = {"source": source}

    raw_known = raw.get("knownAs", raw.get("known_as"))
    if source != "lens" or raw_known is not None:
        fallback_label = str(raw.get("label") or "").strip() or _humanize_role_id(role_id.split(":")[-1])
        out["knownAs"] = _normalize_known_as(raw_known, fallback_label)

    if isinstance(raw.get("label"), str) and raw["label"].strip():
        out["label"] = raw["label"].strip()[:64]
    if isinstance(raw.get("summary"), str):
        out["summary"] = raw["summary"].strip()[:240]
    if isinstance(raw.get("icon"), str) and raw["icon"] in VALID_ROLE_ICONS:
        out["icon"] = raw["icon"]
    if isinstance(raw.get("color"), str) and raw["color"] in VALID_ROLE_COLORS:
        out["color"] = raw["color"]

    skills_add = _normalize_skill_list(raw.get("skillsAdd", raw.get("skills_add")), field_name=f"roles.{role_id}.skillsAdd")
    skills_remove = _normalize_skill_list(raw.get("skillsRemove", raw.get("skills_remove")), field_name=f"roles.{role_id}.skillsRemove")
    if skills_add:
        out["skillsAdd"] = skills_add
    if skills_remove:
        out["skillsRemove"] = [s for s in skills_remove if s not in skills_add]

    dis_add = _normalize_skill_list(raw.get("disabledSkillsAdd", raw.get("disabled_skills_add")), field_name=f"roles.{role_id}.disabledSkillsAdd")
    dis_remove = _normalize_skill_list(raw.get("disabledSkillsRemove", raw.get("disabled_skills_remove")), field_name=f"roles.{role_id}.disabledSkillsRemove")
    if dis_add:
        out["disabledSkillsAdd"] = dis_add
    if dis_remove:
        out["disabledSkillsRemove"] = [s for s in dis_remove if s not in dis_add]

    raw_grants = raw.get("hubGrants", raw.get("hub_grants")) or {}
    if isinstance(raw_grants, dict) and raw_grants:
        grants: dict[str, str] = {}
        for target, eff in raw_grants.items():
            if not isinstance(target, str) or not _HUB_GRANT_TARGET_RE.fullmatch(target.strip()):
                raise ValueError(f"invalid hubGrants target {target!r}")
            if eff not in ("allow", "deny"):
                raise ValueError(f"invalid hubGrants effect {eff!r}")
            grants[target.strip()] = eff
        if len(grants) > MAX_ROLE_HUB_GRANTS:
            raise ValueError(f"roles.{role_id}.hubGrants exceeds limit")
        if grants:
            out["hubGrants"] = grants

    raw_grants_rm = raw.get("hubGrantsRemove", raw.get("hub_grants_remove")) or []
    if isinstance(raw_grants_rm, list):
        rm_grants: list[str] = []
        for target in raw_grants_rm:
            if isinstance(target, str) and _HUB_GRANT_TARGET_RE.fullmatch(target.strip()):
                t = target.strip()
                if t not in rm_grants and t not in out.get("hubGrants", {}):
                    rm_grants.append(t)
        if rm_grants:
            out["hubGrantsRemove"] = rm_grants

    raw_mcp = raw.get("mcpServers", raw.get("mcp_servers")) or {}
    if isinstance(raw_mcp, dict) and raw_mcp:
        servers: dict[str, dict[str, Any]] = {}
        for name, entry in raw_mcp.items():
            _validate_mcp_server_name(name)
            if not isinstance(entry, dict):
                raise ValueError(f"roles.{role_id}.mcpServers.{name} must be an object")
            enabled = entry.get("enabled", True)
            if not isinstance(enabled, bool):
                raise ValueError(f"roles.{role_id}.mcpServers.{name}.enabled must be boolean")
            norm: dict[str, Any] = {"enabled": enabled}
            if "spec" in entry and entry["spec"] is not None:
                norm["spec"] = _validate_mcp_server_spec(name, entry["spec"])
            servers[name] = norm
        if len(servers) > MAX_ROLE_MCP_SERVERS:
            raise ValueError(f"roles.{role_id}.mcpServers exceeds limit")
        if servers:
            out["mcpServers"] = servers

    raw_mcp_rm = raw.get("mcpServersRemove", raw.get("mcp_servers_remove")) or []
    if isinstance(raw_mcp_rm, list):
        rm_mcp: list[str] = []
        for name in raw_mcp_rm:
            if isinstance(name, str) and name.strip():
                _validate_mcp_server_name(name.strip())
                if name.strip() not in rm_mcp and name.strip() not in out.get("mcpServers", {}):
                    rm_mcp.append(name.strip())
        if rm_mcp:
            out["mcpServersRemove"] = rm_mcp

    raw_jobs_add = raw.get("jobsAdd", raw.get("jobs_add")) or []
    if isinstance(raw_jobs_add, list):
        j_add: list[dict[str, str]] = []
        seen: set[str] = set()
        for item in raw_jobs_add:
            if not isinstance(item, dict):
                continue
            jname = str(item.get("name") or "").strip()
            if not jname or not _JOB_NAME_RE.fullmatch(jname) or jname in seen:
                continue
            seen.add(jname)
            j_add.append({"name": jname, "run": "one" if item.get("run") == "one" else "each"})
        if j_add:
            out["jobsAdd"] = j_add

    raw_jobs_rm = raw.get("jobsRemove", raw.get("jobs_remove")) or []
    if isinstance(raw_jobs_rm, list):
        j_rm = [str(x).strip() for x in raw_jobs_rm if isinstance(x, str) and _JOB_NAME_RE.fullmatch(x.strip())]
        j_rm = list(dict.fromkeys(j_rm))
        if j_rm:
            out["jobsRemove"] = j_rm

    raw_jobs_run = raw.get("jobsRun", raw.get("jobs_run")) or {}
    if isinstance(raw_jobs_run, dict):
        j_run: dict[str, str] = {}
        for jname, mode in raw_jobs_run.items():
            if isinstance(jname, str) and _JOB_NAME_RE.fullmatch(jname.strip()) and mode in ("each", "one"):
                j_run[jname.strip()] = mode
        if j_run:
            out["jobsRun"] = j_run

    raw_jobs_dis = raw.get("jobsDisabled", raw.get("jobs_disabled")) or []
    if isinstance(raw_jobs_dis, list):
        j_dis = [str(x).strip() for x in raw_jobs_dis if isinstance(x, str) and _JOB_NAME_RE.fullmatch(x.strip())]
        j_dis = list(dict.fromkeys(j_dis))
        if j_dis:
            out["jobsDisabled"] = j_dis

    return out


def _delta_is_empty(delta: dict[str, Any]) -> bool:
    for key in (
        "label",
        "summary",
        "icon",
        "color",
        "skillsAdd",
        "skillsRemove",
        "disabledSkillsAdd",
        "disabledSkillsRemove",
        "hubGrants",
        "hubGrantsRemove",
        "mcpServers",
        "mcpServersRemove",
        "jobsAdd",
        "jobsRemove",
        "jobsRun",
        "jobsDisabled",
    ):
        val = delta.get(key)
        if val is not None and val != [] and val != {}:
            return False
    return True


def _base_role_definition(
    role_id: str,
    global_defaults: dict[str, dict[str, Any]],
    local_roles: dict[str, dict[str, Any]],
    plugin_roles: dict[str, dict[str, Any]] | None,
) -> tuple[dict[str, Any] | None, bool]:
    """Return ``(base_role, plugin_unavailable)`` combining Lens/Plugin + Global Library."""
    if role_id in LENS_BUILTIN_ROLES:
        base = copy.deepcopy(LENS_BUILTIN_ROLES[role_id])
        plugin_unavailable = False
    elif plugin_roles and role_id in plugin_roles:
        base = copy.deepcopy(plugin_roles[role_id])
        plugin_unavailable = False
    elif role_id in local_roles:
        lr = local_roles[role_id]
        base = {
            "id": role_id,
            "source": lr.get("source", "user"),
            "label": lr["label"],
            "summary": lr.get("summary", ""),
            "icon": lr.get("icon", "tag"),
            "color": lr.get("color", "neutral"),
            "bundle": {
                "skills": [],
                "disabledSkills": [],
                "mcpServers": {},
                "hubGrants": {},
                "jobs": [],
            },
        }
        plugin_unavailable = False
    elif ":" in role_id:
        plugin_id = role_id.split(":", 1)[0]
        base = {
            "id": role_id,
            "source": f"plugin:{plugin_id}",
            "label": _humanize_role_id(role_id.split(":", 1)[1]),
            "summary": "",
            "icon": "tag",
            "color": "neutral",
            "bundle": {
                "skills": [],
                "disabledSkills": [],
                "mcpServers": {},
                "hubGrants": {},
                "jobs": [],
            },
        }
        plugin_unavailable = True
    else:
        return None, False

    # Layer 2: Global library defaults (read-only overlay from role-defaults.json).
    global_bundle = global_defaults.get(role_id)
    if isinstance(global_bundle, dict):
        b = base["bundle"]
        b["skills"] = list(global_bundle.get("skills", []))
        b["disabledSkills"] = list(global_bundle.get("disabledSkills", []))
        b["mcpServers"] = copy.deepcopy(global_bundle.get("mcpServers", {}))
        b["hubGrants"] = dict(global_bundle.get("hubGrants", {}))
        b["jobs"] = [dict(j) for j in global_bundle.get("jobs", [])]

    return base, plugin_unavailable


def _compute_delta_against_base(
    role_id: str,
    source: str,
    target_def: dict[str, Any],
    target_bundle: dict[str, Any],
    base_role: dict[str, Any],
) -> dict[str, Any]:
    """Diff a full legacy role definition + bundle against Lens + Global defaults."""
    delta: dict[str, Any] = {"source": source}
    if source != "lens":
        delta["knownAs"] = {
            "label": target_def["label"],
            "icon": target_def["icon"],
            "color": target_def["color"],
        }

    if target_def["label"] != base_role["label"]:
        delta["label"] = target_def["label"]
    if target_def["icon"] != base_role["icon"]:
        delta["icon"] = target_def["icon"]
    if target_def["color"] != base_role["color"]:
        delta["color"] = target_def["color"]

    base_b = base_role["bundle"]

    base_skills = list(base_b.get("skills", []))
    target_skills = list(target_bundle.get("skills", []))
    skills_add = [s for s in target_skills if s not in base_skills]
    skills_rm = [s for s in base_skills if s not in target_skills]
    if skills_add:
        delta["skillsAdd"] = skills_add
    if skills_rm:
        delta["skillsRemove"] = skills_rm

    base_dis = list(base_b.get("disabledSkills", []))
    target_dis = list(target_bundle.get("disabledSkills", []))
    dis_add = [s for s in target_dis if s not in base_dis]
    dis_rm = [s for s in base_dis if s not in target_dis]
    if dis_add:
        delta["disabledSkillsAdd"] = dis_add
    if dis_rm:
        delta["disabledSkillsRemove"] = dis_rm

    base_grants = dict(base_b.get("hubGrants", {}))
    target_grants = dict(target_bundle.get("hubGrants", {}))
    grants_set = {k: v for k, v in target_grants.items() if base_grants.get(k) != v}
    grants_rm = [k for k in base_grants if k not in target_grants]
    if grants_set:
        delta["hubGrants"] = grants_set
    if grants_rm:
        delta["hubGrantsRemove"] = grants_rm

    base_mcp = dict(base_b.get("mcpServers", {}))
    target_mcp = dict(target_bundle.get("mcpServers", {}))
    mcp_set = {k: copy.deepcopy(v) for k, v in target_mcp.items() if base_mcp.get(k) != v}
    mcp_rm = [k for k in base_mcp if k not in target_mcp]
    if mcp_set:
        delta["mcpServers"] = mcp_set
    if mcp_rm:
        delta["mcpServersRemove"] = mcp_rm

    base_jobs = {j["name"]: j["run"] for j in base_b.get("jobs", [])}
    target_jobs = {j["name"]: j["run"] for j in target_bundle.get("jobs", [])}
    jobs_add = [{"name": n, "run": r} for n, r in target_jobs.items() if n not in base_jobs]
    jobs_rm = [n for n in base_jobs if n not in target_jobs]
    jobs_run = {n: r for n, r in target_jobs.items() if n in base_jobs and base_jobs[n] != r}
    if jobs_add:
        delta["jobsAdd"] = jobs_add
    if jobs_rm:
        delta["jobsRemove"] = jobs_rm
    if jobs_run:
        delta["jobsRun"] = jobs_run

    return delta


def _discover_held_policy_roles(project_id: str) -> list[str]:
    """Return non-default role IDs actually held by a member in project_role_policies.

    Ignores ``roleOverrides`` entries that nobody holds so dead overrides never
    become local roles on migration.
    """
    found: list[str] = []
    seen: set[str] = set()
    try:
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        conn = _connect_ui_cache_db()
        try:
            row = conn.execute(
                "SELECT policy_json FROM project_role_policies WHERE project_id = ?",
                (project_id,),
            ).fetchone()
            if row and row[0]:
                policy = json.loads(row[0])
                members = policy.get("members") if isinstance(policy, dict) else None
                if isinstance(members, dict):
                    for cfg in members.values():
                        roles = cfg.get("roles") if isinstance(cfg, dict) else None
                        if isinstance(roles, list):
                            for raw_role in roles:
                                if not isinstance(raw_role, str):
                                    continue
                                clean = raw_role.strip().lower()
                                if clean and (_PLAIN_ROLE_ID_RE.fullmatch(clean) or _PLUGIN_ROLE_ID_RE.fullmatch(clean)):
                                    if clean not in seen:
                                        seen.add(clean)
                                        found.append(clean)
        finally:
            conn.close()
    except Exception:
        pass
    return found


def _has_project_role_skill_file(project_id: str, role_id: str) -> bool:
    """Derive whether this project has a role-specific guide file without duplicating text."""
    try:
        from lens.domains.projects._helpers import _project_internal_workspace_dir

        # Skill files live under <project>/skills/role-<slug>/SKILL.md.
        slug = role_id.replace(":", "-")
        candidate = _project_internal_workspace_dir(project_id) / "skills" / f"role-{slug}" / "SKILL.md"
        return candidate.is_file() and not candidate.is_symlink()
    except Exception:
        return False


def _migrate_from_legacy_roles(
    project_id: str,
    legacy_parsed: dict[str, Any],
    global_defaults: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Convert a legacy v2 ``roles.json`` object into a v1 ``team-roles.json`` payload.

    Never writes to ``roles.json``. Everything equal to Lens + Global defaults
    becomes no difference; everything else becomes an exact project delta.
    """
    legacy_base_skills = _normalize_skill_list(
        legacy_parsed.get("baseSkills", legacy_parsed.get("base_skills")),
        field_name="baseSkills",
    )
    if "baseSkills" not in legacy_parsed and "base_skills" not in legacy_parsed:
        legacy_base_skills = list(DEFAULT_BASE_SKILLS)

    base_delta = {
        "skillsAdd": [s for s in legacy_base_skills if s not in DEFAULT_BASE_SKILLS],
        "skillsRemove": [s for s in DEFAULT_BASE_SKILLS if s not in legacy_base_skills],
    }

    legacy_roles = _normalize_roles_map(legacy_parsed.get("roles"), allow_spec_less_enable=True)
    legacy_defs = _normalize_role_definitions(legacy_parsed.get("definitions"))
    legacy_retired_ids = [
        str(x).strip().lower()
        for x in (legacy_parsed.get("retiredRoleIds") or legacy_parsed.get("retired_role_ids") or [])
        if isinstance(x, str) and x.strip()
    ]
    legacy_retired_defs = {
        d["id"]: d
        for d in _normalize_role_definitions(
            legacy_parsed.get("retiredDefinitions", legacy_parsed.get("retired_definitions")) or [],
            field_name="retiredDefinitions",
        )
    }

    # Include roles referenced in legacy bundles or actively held by a policy member.
    active_by_id: dict[str, dict[str, str]] = {d["id"]: d for d in legacy_defs}
    retired_set = set(legacy_retired_ids)
    uses: list[str] = [d["id"] for d in legacy_defs]

    for extra_id in list(legacy_roles.keys()) + _discover_held_policy_roles(project_id):
        if extra_id in active_by_id or extra_id in retired_set:
            continue
        if extra_id in LENS_BUILTIN_ROLES:
            b = LENS_BUILTIN_ROLES[extra_id]
            active_by_id[extra_id] = {"id": extra_id, "label": b["label"], "icon": b["icon"], "color": b["color"]}
        else:
            active_by_id[extra_id] = {
                "id": extra_id,
                "label": _humanize_role_id(extra_id.split(":")[-1]),
                "icon": "tag",
                "color": "neutral",
            }
        uses.append(extra_id)

    local_roles: dict[str, dict[str, Any]] = {}
    role_deltas: dict[str, dict[str, Any]] = {}

    for rid in uses:
        tdef = active_by_id[rid]
        source = _normalize_source(None, rid)
        if source == "user":
            local_roles[rid] = {
                "id": rid,
                "source": "user",
                "label": tdef["label"],
                "summary": "",
                "icon": tdef["icon"],
                "color": tdef["color"],
                "knownAs": {"label": tdef["label"], "icon": tdef["icon"], "color": tdef["color"]},
            }
        base_role, _ = _base_role_definition(rid, global_defaults, local_roles, None)
        assert base_role is not None
        legacy_override = legacy_roles.get(rid)
        if legacy_override is None:
            # No legacy bundle override means it inherited global defaults untouched.
            tbundle = copy.deepcopy(base_role["bundle"])
        else:
            # Legacy roles.json merged project overrides additively on top of global defaults;
            # preserve inherited skills, jobs, hub grants, and MCP servers when computing deltas.
            tbundle = _merge_legacy_bundle_over_base(base_role["bundle"], legacy_override)
        delta = _compute_delta_against_base(rid, source, tdef, tbundle, base_role)
        if not _delta_is_empty(delta):
            role_deltas[rid] = delta

    now_ms = int(time.time() * 1000)
    taken_out: list[dict[str, Any]] = []
    for rid in legacy_retired_ids:
        if rid in uses:
            continue
        source = _normalize_source(None, rid)
        rdef = legacy_retired_defs.get(rid)
        entry: dict[str, Any] = {"id": rid, "source": source, "at": now_ms}
        if rdef is not None and source != "lens":
            entry["knownAs"] = {"label": rdef["label"], "icon": rdef["icon"], "color": rdef["color"]}
        taken_out.append(entry)

    return {
        "version": TEAM_ROLES_SCHEMA_VERSION,
        "revision": 1,
        "updatedAt": int(legacy_parsed.get("updatedAt") or now_ms),
        "uses": uses,
        "takenOut": taken_out,
        "base": base_delta,
        "memberRoles": _normalize_team_member_roles(
            legacy_parsed.get("memberRoles", legacy_parsed.get("member_roles"))
        ),
        "roles": role_deltas,
        "localRoles": local_roles,
        "jobs": _normalize_jobs_list(legacy_parsed.get("jobs")),
        "changes": _normalize_changes_list(legacy_parsed.get("changes")),
    }


def _resolve_team_payload(
    project_id: str,
    path: Path,
    payload: dict[str, Any],
    *,
    exists: bool,
    migrated: bool,
    global_defaults: dict[str, dict[str, Any]],
    plugin_roles: dict[str, dict[str, Any]] | None = None,
) -> TeamRolesDocument:
    uses: list[str] = list(payload.get("uses") or [])
    raw_deltas: dict[str, dict[str, Any]] = dict(payload.get("roles") or {})
    local_roles: dict[str, dict[str, Any]] = dict(payload.get("localRoles") or {})
    base_delta = _normalize_base_delta(payload.get("base"))

    effective_base_skills = [s for s in DEFAULT_BASE_SKILLS if s not in base_delta["skillsRemove"]]
    for s in base_delta["skillsAdd"]:
        if s not in effective_base_skills:
            effective_base_skills.append(s)

    resolved_roles: list[ResolvedTeamRoleModel] = []
    for rid in uses:
        delta = raw_deltas.get(rid)
        base_role, plugin_unavailable = _base_role_definition(rid, global_defaults, local_roles, plugin_roles)
        if base_role is None:
            # Unknown role id with no library/plugin entry: fall back to knownAs so raw ids never appear.
            known = (delta or {}).get("knownAs") or {}
            base_role = {
                "id": rid,
                "source": _normalize_source((delta or {}).get("source"), rid),
                "label": str(known.get("label") or _humanize_role_id(rid.split(":")[-1])),
                "summary": "",
                "icon": known.get("icon") if known.get("icon") in VALID_ROLE_ICONS else "tag",
                "color": known.get("color") if known.get("color") in VALID_ROLE_COLORS else "neutral",
                "bundle": {"skills": [], "disabledSkills": [], "mcpServers": {}, "hubGrants": {}, "jobs": []},
            }

        source = base_role["source"]
        known_as = (delta or {}).get("knownAs") if delta else None
        if plugin_unavailable and isinstance(known_as, dict):
            base_label = known_as.get("label") or base_role["label"]
            base_icon = known_as.get("icon") or base_role["icon"]
            base_color = known_as.get("color") or base_role["color"]
        else:
            base_label = base_role["label"]
            base_icon = base_role["icon"]
            base_color = base_role["color"]

        label = (delta or {}).get("label") or base_label
        summary = (delta or {}).get("summary") if (delta and "summary" in delta) else base_role.get("summary", "")
        icon = (delta or {}).get("icon") or base_icon
        color = (delta or {}).get("color") or base_color

        base_b = base_role["bundle"]
        skills = [s for s in base_b["skills"] if s not in (delta or {}).get("skillsRemove", [])]
        for s in (delta or {}).get("skillsAdd", []):
            if s not in skills:
                skills.append(s)

        disabled_skills = [s for s in base_b["disabledSkills"] if s not in (delta or {}).get("disabledSkillsRemove", [])]
        for s in (delta or {}).get("disabledSkillsAdd", []):
            if s not in disabled_skills:
                disabled_skills.append(s)

        hub_grants = dict(base_b["hubGrants"])
        for k in (delta or {}).get("hubGrantsRemove", []):
            hub_grants.pop(k, None)
        for k, v in ((delta or {}).get("hubGrants") or {}).items():
            hub_grants[k] = v

        mcp_servers = copy.deepcopy(base_b["mcpServers"])
        for k in (delta or {}).get("mcpServersRemove", []):
            mcp_servers.pop(k, None)
        for k, v in ((delta or {}).get("mcpServers") or {}).items():
            mcp_servers[k] = copy.deepcopy(v)

        jobs_map: dict[str, str] = {j["name"]: j["run"] for j in base_b["jobs"]}
        for jname in (delta or {}).get("jobsRemove", []):
            jobs_map.pop(jname, None)
        for item in (delta or {}).get("jobsAdd", []):
            jobs_map[item["name"]] = item["run"]
        for jname, run_mode in ((delta or {}).get("jobsRun") or {}).items():
            if jname in jobs_map:
                jobs_map[jname] = run_mode
        jobs = [RoleJobLinkModel(name=n, run=r) for n, r in jobs_map.items()]
        disabled_jobs = list((delta or {}).get("jobsDisabled", []))

        has_guide = _has_project_role_skill_file(project_id, rid)
        diffs: list[str] = []
        if delta:
            if delta.get("label"):
                diffs.append("label")
            if "summary" in delta:
                diffs.append("summary")
            if delta.get("icon"):
                diffs.append("icon")
            if delta.get("color"):
                diffs.append("color")
            if delta.get("skillsAdd") or delta.get("skillsRemove") or delta.get("disabledSkillsAdd") or delta.get("disabledSkillsRemove"):
                diffs.append("skills")
            if delta.get("hubGrants") or delta.get("hubGrantsRemove"):
                diffs.append("tools")
            if delta.get("mcpServers") or delta.get("mcpServersRemove"):
                diffs.append("mcpServers")
            if delta.get("jobsAdd") or delta.get("jobsRemove") or delta.get("jobsRun") or delta.get("jobsDisabled"):
                diffs.append("jobs")
        if has_guide:
            diffs.append("guide")

        resolved_roles.append(
            ResolvedTeamRoleModel(
                id=rid,
                source=source,
                label=label,
                summary=summary,
                icon=icon,
                color=color,
                pluginUnavailable=plugin_unavailable,
                hasProjectGuide=has_guide,
                differences=diffs,
                disabledJobs=disabled_jobs,
                bundle=RoleBundleModel(
                    skills=skills,
                    disabledSkills=disabled_skills,
                    mcpServers=mcp_servers,
                    hubGrants=hub_grants,
                    jobs=jobs,
                ),
            )
        )

    return TeamRolesDocument(
        version=TEAM_ROLES_SCHEMA_VERSION,
        projectId=project_id,
        path=str(path),
        exists=exists,
        migrated=migrated,
        revision=int(payload.get("revision") or 0),
        updatedAt=payload.get("updatedAt"),
        uses=uses,
        takenOut=[TakenOutRoleModel.model_validate(item) for item in (payload.get("takenOut") or [])],
        base=BaseSkillsDeltaModel.model_validate(base_delta),
        effectiveBaseSkills=effective_base_skills,
        memberRoles=dict(payload.get("memberRoles") or {}),
        roleDeltas={k: TeamRoleDeltaModel.model_validate(v) for k, v in raw_deltas.items()},
        localRoles={k: LocalRoleDefinitionModel.model_validate(v) for k, v in local_roles.items()},
        resolvedRoles=resolved_roles,
        jobs=[RoleJobModel.model_validate(j) for j in (payload.get("jobs") or [])],
        changes=[RoleChangeModel.model_validate(c) for c in (payload.get("changes") or [])],
    )


def _read_global_defaults_dict() -> dict[str, dict[str, Any]]:
    doc = read_global_role_defaults()
    return {k: v.model_dump(by_alias=True) for k, v in doc.roles.items()}


def _default_empty_payload() -> dict[str, Any]:
    return {
        "version": TEAM_ROLES_SCHEMA_VERSION,
        "revision": 0,
        "updatedAt": None,
        "uses": list(LENS_BUILTIN_ORDER),
        "takenOut": [],
        "base": {"skillsAdd": [], "skillsRemove": []},
        "memberRoles": {},
        "roles": {},
        "localRoles": {},
        "jobs": [],
        "changes": [],
    }


def _normalize_team_payload(raw: dict[str, Any]) -> dict[str, Any]:
    _check_supported_version(raw)
    uses: list[str] = []
    seen_uses: set[str] = set()
    for item in raw.get("uses") or []:
        rid = _valid_role_id(item)
        if rid not in seen_uses:
            seen_uses.add(rid)
            uses.append(rid)
        if len(uses) >= MAX_ROLE_DEFINITIONS:
            break

    taken_out: list[dict[str, Any]] = []
    seen_taken: set[str] = set()
    for item in raw.get("takenOut", raw.get("taken_out")) or []:
        if not isinstance(item, dict):
            continue
        rid = _valid_role_id(item.get("id"))
        if rid in seen_uses or rid in seen_taken:
            continue
        seen_taken.add(rid)
        source = _normalize_source(item.get("source"), rid)
        entry: dict[str, Any] = {"id": rid, "source": source, "at": int(item.get("at") or 0)}
        raw_known = item.get("knownAs", item.get("known_as"))
        if source != "lens" or raw_known is not None:
            entry["knownAs"] = _normalize_known_as(raw_known, _humanize_role_id(rid.split(":")[-1]))
        raw_prev = item.get("previousDelta", item.get("previous_delta"))
        if isinstance(raw_prev, dict):
            entry["previousDelta"] = _normalize_delta(rid, raw_prev)
        taken_out.append(entry)

    local_roles: dict[str, dict[str, Any]] = {}
    for raw_id, item in (raw.get("localRoles", raw.get("local_roles")) or {}).items():
        if not isinstance(item, dict):
            continue
        rid = _valid_role_id(raw_id)
        label = str(item.get("label") or "").strip()[:64] or _humanize_role_id(rid.split(":")[-1])
        icon = item.get("icon") if isinstance(item.get("icon"), str) and item.get("icon") in VALID_ROLE_ICONS else "tag"
        color = item.get("color") if isinstance(item.get("color"), str) and item.get("color") in VALID_ROLE_COLORS else "neutral"
        local_roles[rid] = {
            "id": rid,
            "source": "user",
            "label": label,
            "summary": str(item.get("summary") or "").strip()[:240],
            "icon": icon,
            "color": color,
            "knownAs": _normalize_known_as(item.get("knownAs", item.get("known_as")), label, icon, color),
        }

    roles: dict[str, dict[str, Any]] = {}
    for raw_id, raw_delta in (raw.get("roles") or {}).items():
        rid = _valid_role_id(raw_id)
        norm = _normalize_delta(rid, raw_delta)
        # Keep non-Lens entries carrying knownAs even if no overrides yet, or any non-empty delta.
        if not _delta_is_empty(norm) or (norm["source"] != "lens" and "knownAs" in norm):
            roles[rid] = norm

    return {
        "version": TEAM_ROLES_SCHEMA_VERSION,
        "revision": int(raw.get("revision") or 0),
        "updatedAt": raw.get("updatedAt"),
        "uses": uses,
        "takenOut": taken_out,
        "base": _normalize_base_delta(raw.get("base")),
        "memberRoles": _normalize_team_member_roles(raw.get("memberRoles", raw.get("member_roles"))),
        "roles": roles,
        "localRoles": local_roles,
        "jobs": _normalize_jobs_list(raw.get("jobs")),
        "changes": _normalize_changes_list(raw.get("changes")),
    }


def read_team_roles(
    project_id: str,
    *,
    plugin_roles: dict[str, dict[str, Any]] | None = None,
) -> TeamRolesDocument:
    """Read ``team-roles.json`` for a project, migrating once from legacy ``roles.json`` if absent."""
    with _LOCK:
        clean_pid, team_path, legacy_path = _team_roles_paths(project_id)
        global_defaults = _read_global_defaults_dict()
        parsed = _read_json_safe(team_path)
        if parsed is not None:
            payload = _normalize_team_payload(parsed)
            return _resolve_team_payload(
                clean_pid,
                team_path,
                payload,
                exists=True,
                migrated=False,
                global_defaults=global_defaults,
                plugin_roles=plugin_roles,
            )

        legacy_parsed = _read_json_safe(legacy_path)
        if legacy_parsed is not None:
            payload = _migrate_from_legacy_roles(clean_pid, legacy_parsed, global_defaults)
            _write_json_atomic(team_path, payload)
            return _resolve_team_payload(
                clean_pid,
                team_path,
                payload,
                exists=True,
                migrated=True,
                global_defaults=global_defaults,
                plugin_roles=plugin_roles,
            )

        return _resolve_team_payload(
            clean_pid,
            team_path,
            _default_empty_payload(),
            exists=False,
            migrated=False,
            global_defaults=global_defaults,
            plugin_roles=plugin_roles,
        )


def _load_or_init_for_write(
    project_id: str,
    team_path: Path,
    legacy_path: Path,
    global_defaults: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    parsed = _read_json_safe(team_path)
    if parsed is not None:
        return _normalize_team_payload(parsed)
    legacy_parsed = _read_json_safe(legacy_path)
    if legacy_parsed is not None:
        return _migrate_from_legacy_roles(project_id, legacy_parsed, global_defaults)
    return _default_empty_payload()


def _new_change_author(previous: dict[str, Any], updated: dict[str, Any]) -> str:
    prev_changes = previous.get("changes") if isinstance(previous.get("changes"), list) else []
    next_changes = updated.get("changes") if isinstance(updated.get("changes"), list) else []
    if len(next_changes) > len(prev_changes):
        last = next_changes[-1]
        if isinstance(last, dict):
            by = str(last.get("by") or "").strip()
            if by:
                return by
    return "Local user"


def _write_team_roles_and_schedule_commit(
    team_path: Path,
    payload: dict[str, Any],
    *,
    summary: str,
    author: str | None = None,
) -> None:
    from lens.domains.projects.project_git import reserve_project_git_paths, schedule_project_git_commit

    with reserve_project_git_paths(team_path.parent, (TEAM_ROLES_FILENAME,)):
        _write_json_atomic(team_path, payload)
        try:
            encoded = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8")
            schedule_project_git_commit(
                team_path.parent,
                {TEAM_ROLES_FILENAME: encoded},
                author=author if author is not None else "Local user",
                summary=summary,
            )
        except Exception:  # noqa: BLE001 - git commit failure must never block saving team roles
            pass


def save_team_roles(
    args: TeamRolesSaveArgs,
    *,
    plugin_roles: dict[str, dict[str, Any]] | None = None,
) -> TeamRolesDocument:
    """Atomically save project-level Team role differences with revision fencing."""
    with _LOCK:
        clean_pid, team_path, legacy_path = _team_roles_paths(args.project_id)
        global_defaults = _read_global_defaults_dict()
        current = _load_or_init_for_write(clean_pid, team_path, legacy_path, global_defaults)
        current_rev = int(current.get("revision") or 0)
        if args.expected_revision is not None and args.expected_revision != current_rev:
            raise ProjectRolesConflict(
                f"Team roles changed on disk (expected revision {args.expected_revision}, found {current_rev})."
            )

        merged = dict(current)
        if args.uses is not None:
            merged["uses"] = args.uses
        if args.taken_out is not None:
            merged["takenOut"] = args.taken_out
        if args.base is not None:
            merged["base"] = args.base
        if args.member_roles is not None:
            merged["memberRoles"] = args.member_roles
        if args.roles is not None:
            merged["roles"] = args.roles
        if args.local_roles is not None:
            merged["localRoles"] = args.local_roles
        if args.jobs is not None:
            merged["jobs"] = args.jobs
        if args.changes is not None:
            merged["changes"] = args.changes

        next_payload = _normalize_team_payload(merged)
        next_payload["revision"] = current_rev + 1
        next_payload["updatedAt"] = int(time.time() * 1000)
        _write_team_roles_and_schedule_commit(
            team_path,
            next_payload,
            summary="Save team-roles.json",
            author=_new_change_author(current, next_payload),
        )
        return _resolve_team_payload(
            clean_pid,
            team_path,
            next_payload,
            exists=True,
            migrated=False,
            global_defaults=global_defaults,
            plugin_roles=plugin_roles,
        )


def reset_team_role_to_library(
    args: TeamRoleResetArgs,
    *,
    plugin_roles: dict[str, dict[str, Any]] | None = None,
) -> TeamRolesDocument:
    """Remove project-level differences for one role ('As in the library'), touching nothing else."""
    with _LOCK:
        clean_pid, team_path, legacy_path = _team_roles_paths(args.project_id)
        role_id = _valid_role_id(args.role_id)
        global_defaults = _read_global_defaults_dict()
        current = _load_or_init_for_write(clean_pid, team_path, legacy_path, global_defaults)
        current_rev = int(current.get("revision") or 0)
        if args.expected_revision is not None and args.expected_revision != current_rev:
            raise ProjectRolesConflict(
                f"Team roles changed on disk (expected revision {args.expected_revision}, found {current_rev})."
            )

        roles = dict(current.get("roles") or {})
        existing = roles.get(role_id)
        if existing is not None:
            if existing.get("source") != "lens" and existing.get("knownAs"):
                roles[role_id] = {"source": existing["source"], "knownAs": existing["knownAs"]}
            else:
                roles.pop(role_id, None)

        next_payload = _normalize_team_payload({**current, "roles": roles})
        next_payload["revision"] = current_rev + 1
        next_payload["updatedAt"] = int(time.time() * 1000)
        _write_team_roles_and_schedule_commit(
            team_path,
            next_payload,
            summary=f"Reset role {role_id} in team-roles.json",
        )
        return _resolve_team_payload(
            clean_pid,
            team_path,
            next_payload,
            exists=True,
            migrated=False,
            global_defaults=global_defaults,
            plugin_roles=plugin_roles,
        )


def take_out_team_role(
    args: TeamRoleToggleArgs,
    *,
    plugin_roles: dict[str, dict[str, Any]] | None = None,
) -> TeamRolesDocument:
    """Take a role out of this project without deleting it from the library."""
    with _LOCK:
        clean_pid, team_path, legacy_path = _team_roles_paths(args.project_id)
        role_id = _valid_role_id(args.role_id)
        global_defaults = _read_global_defaults_dict()
        current = _load_or_init_for_write(clean_pid, team_path, legacy_path, global_defaults)
        current_rev = int(current.get("revision") or 0)
        if args.expected_revision is not None and args.expected_revision != current_rev:
            raise ProjectRolesConflict(
                f"Team roles changed on disk (expected revision {args.expected_revision}, found {current_rev})."
            )

        uses = [r for r in current["uses"] if r != role_id]
        roles = dict(current.get("roles") or {})
        prev_delta = roles.pop(role_id, None)
        taken_out = [t for t in current.get("takenOut", []) if t["id"] != role_id]
        source = _normalize_source((prev_delta or {}).get("source"), role_id)
        entry: dict[str, Any] = {"id": role_id, "source": source, "at": int(time.time() * 1000)}
        if prev_delta:
            entry["previousDelta"] = prev_delta
            if prev_delta.get("knownAs"):
                entry["knownAs"] = prev_delta["knownAs"]
        elif source != "lens":
            lr = (current.get("localRoles") or {}).get(role_id)
            if lr and lr.get("knownAs"):
                entry["knownAs"] = lr["knownAs"]
        taken_out.insert(0, entry)

        member_roles = {
            aid: (None if assigned == role_id else assigned)
            for aid, assigned in (current.get("memberRoles") or {}).items()
        }

        next_payload = _normalize_team_payload(
            {**current, "uses": uses, "takenOut": taken_out, "roles": roles, "memberRoles": member_roles}
        )
        next_payload["revision"] = current_rev + 1
        next_payload["updatedAt"] = int(time.time() * 1000)
        _write_team_roles_and_schedule_commit(
            team_path,
            next_payload,
            summary=f"Take out role {role_id} in team-roles.json",
        )
        return _resolve_team_payload(
            clean_pid,
            team_path,
            next_payload,
            exists=True,
            migrated=False,
            global_defaults=global_defaults,
            plugin_roles=plugin_roles,
        )


def put_back_team_role(
    args: TeamRoleToggleArgs,
    *,
    plugin_roles: dict[str, dict[str, Any]] | None = None,
) -> TeamRolesDocument:
    """Put a previously taken-out role back into this project."""
    with _LOCK:
        clean_pid, team_path, legacy_path = _team_roles_paths(args.project_id)
        role_id = _valid_role_id(args.role_id)
        global_defaults = _read_global_defaults_dict()
        current = _load_or_init_for_write(clean_pid, team_path, legacy_path, global_defaults)
        current_rev = int(current.get("revision") or 0)
        if args.expected_revision is not None and args.expected_revision != current_rev:
            raise ProjectRolesConflict(
                f"Team roles changed on disk (expected revision {args.expected_revision}, found {current_rev})."
            )

        uses = list(current["uses"])
        if role_id not in uses:
            uses.append(role_id)
        roles = dict(current.get("roles") or {})
        taken_out: list[dict[str, Any]] = []
        for entry in current.get("takenOut", []):
            if entry["id"] == role_id:
                prev_delta = entry.get("previousDelta")
                if isinstance(prev_delta, dict):
                    roles[role_id] = prev_delta
                elif entry.get("knownAs") and entry.get("source") != "lens":
                    roles[role_id] = {"source": entry["source"], "knownAs": entry["knownAs"]}
            else:
                taken_out.append(entry)

        next_payload = _normalize_team_payload({**current, "uses": uses, "takenOut": taken_out, "roles": roles})
        next_payload["revision"] = current_rev + 1
        next_payload["updatedAt"] = int(time.time() * 1000)
        _write_team_roles_and_schedule_commit(
            team_path,
            next_payload,
            summary=f"Put back role {role_id} in team-roles.json",
        )
        return _resolve_team_payload(
            clean_pid,
            team_path,
            next_payload,
            exists=True,
            migrated=False,
            global_defaults=global_defaults,
            plugin_roles=plugin_roles,
        )
