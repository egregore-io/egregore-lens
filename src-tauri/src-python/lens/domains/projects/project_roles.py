"""Durable project role setup and global role defaults on disk (T-1611, D-116, D-117a).

Moves per-project role setup (base skills, per-role skills, MCP servers, Hub tool grants,
role jobs, and role change history) out of browser ``localStorage`` (``lens.project-roles.v1``)
into durable backend storage alongside ``role_skills.py`` and ``role_policies.py``:

- Global role defaults (D-117a): ``LENS_DATA_HOME/role-defaults.json``
- Per-project role tailoring:    ``LENS_DATA_HOME/projects/<project_id>/roles.json``

Role bundles are loose convenience defaults (D-116), never shackles or Gateway auth roles:
agents and per-member project scopes can freely add, override, tombstone, or re-enable any item.
"""

from __future__ import annotations

import copy
import json
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

PROJECT_ROLES_SCHEMA_VERSION = 1
GLOBAL_ROLE_DEFAULTS_FILENAME = "role-defaults.json"
PROJECT_ROLES_FILENAME = "roles.json"
DEFAULT_BASE_SKILLS = ("nexus-bus", "lens-commands")

MAX_ROLES_FILE_BYTES = 256 * 1024
MAX_ROLE_MCP_SERVERS = 32
MAX_ROLE_HUB_GRANTS = 64
MAX_ROLE_SKILLS = 64
MAX_ROLE_CHANGES = 50

_ROLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$")
_JOB_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_MCP_SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_HUB_GRANT_TARGET_RE = re.compile(
    r"^(\*|[A-Za-z0-9_-]{1,64}(/[A-Za-z0-9_-]{1,64})?)$"
)

_LOCK = threading.RLock()


class ProjectRolesConflict(RuntimeError):
    """Optimistic concurrency mismatch: roles file moved past expected_revision."""


class _CamelModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True)


class RoleJobLinkModel(_CamelModel):
    name: str
    run: Literal["each", "one"] = "each"


class RoleJobModel(_CamelModel):
    name: str
    kind: Literal["routine", "notice"] = "routine"
    when: str = ""
    summary: str = ""


class RoleChangeModel(_CamelModel):
    id: str
    agent_id: str = Field(alias="agentId")
    agent_name: str = Field(alias="agentName")
    from_role_id: str | None = Field(default=None, alias="fromRoleId")
    from_label: str = Field(default="No role", alias="fromLabel")
    to_role_id: str | None = Field(default=None, alias="toRoleId")
    to_label: str = Field(default="No role", alias="toLabel")
    at: int
    by: str = ""
    note: str = ""
    note_status: Literal["accepted", "unknown"] = Field(default="accepted", alias="noteStatus")


class RoleBundleModel(_CamelModel):
    skills: list[str] = Field(default_factory=list)
    disabled_skills: list[str] = Field(default_factory=list, alias="disabledSkills")
    mcp_servers: dict[str, dict[str, Any]] = Field(default_factory=dict, alias="mcpServers")
    hub_grants: dict[str, Literal["allow", "deny"]] = Field(default_factory=dict, alias="hubGrants")
    jobs: list[RoleJobLinkModel] = Field(default_factory=list)


class GlobalRoleDefaultsReadArgs(_CamelModel):
    pass


class GlobalRoleDefaultsSaveArgs(_CamelModel):
    roles: dict[str, dict[str, Any]] = Field(default_factory=dict)
    expected_revision: int | None = Field(default=None, alias="expectedRevision")


class GlobalRoleDefaultsDocument(_CamelModel):
    version: int = PROJECT_ROLES_SCHEMA_VERSION
    path: str
    exists: bool
    revision: int = 0
    updated_at: int | None = Field(default=None, alias="updatedAt")
    roles: dict[str, RoleBundleModel] = Field(default_factory=dict)


class ProjectRolesReadArgs(_CamelModel):
    project_id: str = Field(alias="projectId")


class ProjectRolesSaveArgs(_CamelModel):
    project_id: str = Field(alias="projectId")
    base_skills: list[str] | None = Field(default=None, alias="baseSkills")
    roles: dict[str, dict[str, Any]] = Field(default_factory=dict)
    jobs: list[dict[str, Any]] = Field(default_factory=list)
    changes: list[dict[str, Any]] = Field(default_factory=list)
    expected_revision: int | None = Field(default=None, alias="expectedRevision")


class ProjectRolesImportLegacyArgs(_CamelModel):
    project_id: str = Field(alias="projectId")
    base_skills: list[str] | None = Field(default=None, alias="baseSkills")
    roles: dict[str, dict[str, Any]] = Field(default_factory=dict)
    jobs: list[dict[str, Any]] = Field(default_factory=list)
    changes: list[dict[str, Any]] = Field(default_factory=list)


class ProjectRolesDocument(_CamelModel):
    version: int = PROJECT_ROLES_SCHEMA_VERSION
    project_id: str = Field(alias="projectId")
    path: str
    exists: bool
    imported: bool = False
    revision: int = 0
    updated_at: int | None = Field(default=None, alias="updatedAt")
    base_skills: list[str] = Field(default_factory=lambda: list(DEFAULT_BASE_SKILLS), alias="baseSkills")
    roles: dict[str, RoleBundleModel] = Field(default_factory=dict)
    jobs: list[RoleJobModel] = Field(default_factory=list)
    changes: list[RoleChangeModel] = Field(default_factory=list)
    global_defaults: dict[str, RoleBundleModel] = Field(default_factory=dict, alias="globalDefaults")


def _normalized_server_key(name: str) -> str:
    return name.strip().lower().replace("-", "_")


def _validate_mcp_server_name(name: str) -> str:
    if not isinstance(name, str) or not _MCP_SERVER_NAME_RE.fullmatch(name):
        raise ValueError(f"invalid role mcpServers name {name!r}")
    if name.lower() == "nexus-bus" or _normalized_server_key(name) == "nexus_bus":
        raise ValueError('role mcpServers cannot override reserved server "nexus-bus"')
    return name


def _validate_mcp_server_spec(name: str, spec: Any) -> dict[str, Any]:
    if not isinstance(spec, dict):
        raise ValueError(f"role mcpServers.{name}.spec must be an object")
    kind = spec.get("type")
    if kind == "stdio":
        command = spec.get("command")
        if not isinstance(command, str) or not command.strip() or "\x00" in command:
            raise ValueError(f"role mcpServers.{name}.command must be a non-empty executable")
        args = spec.get("args", [])
        if not isinstance(args, list) or len(args) > 64 or not all(isinstance(a, str) for a in args):
            raise ValueError(f"role mcpServers.{name}.args must be a string list (<= 64)")
        env = spec.get("env", {})
        if not isinstance(env, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in env.items()
        ):
            raise ValueError(f"role mcpServers.{name}.env must be a string map")
        out: dict[str, Any] = {"type": "stdio", "command": command}
        if args:
            out["args"] = list(args)
        if env:
            out["env"] = dict(env)
        return out
    if kind == "http":
        url = spec.get("url")
        if (
            not isinstance(url, str)
            or "\x00" in url
            or not (url.strip().startswith("http://") or url.strip().startswith("https://"))
        ):
            raise ValueError(f"role mcpServers.{name}.url must be an http:// or https:// URL")
        headers = spec.get("headers", {})
        if not isinstance(headers, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in headers.items()
        ):
            raise ValueError(f"role mcpServers.{name}.headers must be a string map")
        out = {"type": "http", "url": url}
        if headers:
            out["headers"] = dict(headers)
        return out
    raise ValueError(f"role mcpServers.{name}.type must be 'stdio' or 'http'")


def _normalize_skill_list(raw: Any, *, field_name: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError(f"{field_name} must be a list")
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        clean = item.strip()
        if not clean:
            continue
        if not _SKILL_NAME_RE.fullmatch(clean):
            raise ValueError(f"invalid skill name {clean!r} in {field_name}")
        if clean not in out:
            out.append(clean)
    if len(out) > MAX_ROLE_SKILLS:
        raise ValueError(f"{field_name} exceeds limit of {MAX_ROLE_SKILLS}")
    return out


def _normalize_role_bundle(
    role_id: str,
    raw: Any,
    *,
    allow_spec_less_enable: bool,
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError(f"role bundle for {role_id!r} must be an object")

    skills = _normalize_skill_list(raw.get("skills"), field_name=f"roles.{role_id}.skills")
    disabled_skills = _normalize_skill_list(
        raw.get("disabledSkills", raw.get("disabled_skills")),
        field_name=f"roles.{role_id}.disabledSkills",
    )

    raw_mcp = raw.get("mcpServers", raw.get("mcp_servers")) or {}
    if not isinstance(raw_mcp, dict):
        raise ValueError(f"roles.{role_id}.mcpServers must be an object")
    mcp_servers: dict[str, dict[str, Any]] = {}
    for name, entry in raw_mcp.items():
        _validate_mcp_server_name(name)
        if not isinstance(entry, dict):
            raise ValueError(f"roles.{role_id}.mcpServers.{name} must be an object")
        norm_entry: dict[str, Any] = {}
        enabled = entry.get("enabled", True)
        if not isinstance(enabled, bool):
            raise ValueError(f"roles.{role_id}.mcpServers.{name}.enabled must be a boolean")
        norm_entry["enabled"] = enabled
        if "spec" in entry and entry["spec"] is not None:
            norm_entry["spec"] = _validate_mcp_server_spec(name, entry["spec"])
        elif enabled and not allow_spec_less_enable:
            raise ValueError(
                f"role mcpServers.{name}.spec is required when enabling a global role server"
            )
        mcp_servers[name] = norm_entry
    if len(mcp_servers) > MAX_ROLE_MCP_SERVERS:
        raise ValueError(f"roles.{role_id}.mcpServers exceeds limit of {MAX_ROLE_MCP_SERVERS}")

    raw_grants = raw.get("hubGrants", raw.get("hub_grants")) or {}
    if not isinstance(raw_grants, dict):
        raise ValueError(f"roles.{role_id}.hubGrants must be an object")
    hub_grants: dict[str, str] = {}
    for raw_target, effect in raw_grants.items():
        if not isinstance(raw_target, str) or not _HUB_GRANT_TARGET_RE.fullmatch(raw_target.strip()):
            raise ValueError(f"invalid role hubGrants target {raw_target!r}")
        if effect not in ("allow", "deny"):
            raise ValueError(f"roles.{role_id}.hubGrants.{raw_target} must be 'allow' or 'deny'")
        hub_grants[raw_target.strip()] = effect
    if len(hub_grants) > MAX_ROLE_HUB_GRANTS:
        raise ValueError(f"roles.{role_id}.hubGrants exceeds limit of {MAX_ROLE_HUB_GRANTS}")

    raw_jobs = raw.get("jobs") or []
    if not isinstance(raw_jobs, list):
        raise ValueError(f"roles.{role_id}.jobs must be a list")
    jobs: list[dict[str, str]] = []
    seen_jobs: set[str] = set()
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        jname = str(item.get("name") or "").strip()
        if not jname or not _JOB_NAME_RE.fullmatch(jname) or jname in seen_jobs:
            continue
        seen_jobs.add(jname)
        run = "one" if item.get("run") == "one" else "each"
        jobs.append({"name": jname, "run": run})

    return {
        "skills": skills,
        "disabledSkills": disabled_skills,
        "mcpServers": mcp_servers,
        "hubGrants": hub_grants,
        "jobs": jobs,
    }


def _normalize_roles_map(raw_roles: Any, *, allow_spec_less_enable: bool) -> dict[str, dict[str, Any]]:
    if raw_roles is None:
        return {}
    if not isinstance(raw_roles, dict):
        raise ValueError("roles must be an object keyed by role id")
    out: dict[str, dict[str, Any]] = {}
    for raw_id, bundle in raw_roles.items():
        if not isinstance(raw_id, str):
            raise ValueError(f"invalid role id {raw_id!r}")
        clean_id = raw_id.strip().lower()
        if not _ROLE_ID_RE.fullmatch(clean_id):
            raise ValueError(f"invalid role id {raw_id!r}")
        out[clean_id] = _normalize_role_bundle(
            clean_id, bundle, allow_spec_less_enable=allow_spec_less_enable
        )
    return out


def _normalize_jobs_list(raw_jobs: Any) -> list[dict[str, str]]:
    if raw_jobs is None:
        return []
    if not isinstance(raw_jobs, list):
        raise ValueError("jobs must be a list")
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not _JOB_NAME_RE.fullmatch(name) or name in seen:
            continue
        seen.add(name)
        kind = "notice" if item.get("kind") == "notice" else "routine"
        out.append(
            {
                "name": name,
                "kind": kind,
                "when": str(item.get("when") or "").strip(),
                "summary": str(item.get("summary") or "").strip(),
            }
        )
    return out


def _normalize_changes_list(raw_changes: Any) -> list[dict[str, Any]]:
    if raw_changes is None:
        return []
    if not isinstance(raw_changes, list):
        raise ValueError("changes must be a list")
    out: list[dict[str, Any]] = []
    for item in raw_changes:
        if not isinstance(item, dict):
            continue
        cid = str(item.get("id") or "").strip()
        aid = str(item.get("agentId", item.get("agent_id")) or "").strip()
        at = item.get("at")
        if not cid or not aid or not isinstance(at, (int, float)):
            continue
        from_id = item.get("fromRoleId", item.get("from_role_id"))
        to_id = item.get("toRoleId", item.get("to_role_id"))
        out.append(
            {
                "id": cid,
                "agentId": aid,
                "agentName": str(item.get("agentName", item.get("agent_name")) or aid),
                "fromRoleId": str(from_id).strip() if isinstance(from_id, str) and from_id.strip() else None,
                "fromLabel": str(item.get("fromLabel", item.get("from_label")) or "No role"),
                "toRoleId": str(to_id).strip() if isinstance(to_id, str) and to_id.strip() else None,
                "toLabel": str(item.get("toLabel", item.get("to_label")) or "No role"),
                "at": int(at),
                "by": str(item.get("by") or ""),
                "note": str(item.get("note") or ""),
                "noteStatus": (
                    "unknown"
                    if item.get("noteStatus", item.get("note_status")) == "unknown"
                    else "accepted"
                ),
            }
        )
        if len(out) >= MAX_ROLE_CHANGES:
            break
    return out


def _global_defaults_path() -> Path:
    from lens.domains.projects import _helpers

    home = Path(_helpers.LENS_DATA_HOME)
    path = home / GLOBAL_ROLE_DEFAULTS_FILENAME
    for candidate in (home, path):
        if candidate.is_symlink():
            raise RuntimeError("The global role-defaults file path could not be verified.")
    return path


def _project_roles_path(project_id: str) -> tuple[str, Path]:
    from lens.domains.projects._helpers import (
        _project_internal_workspace_dir,
        _read_project,
        _validate_project_id,
    )

    clean_pid = _validate_project_id(project_id)
    if _read_project(clean_pid) is None:
        raise RuntimeError(f"project not found: {clean_pid}")
    home = _project_internal_workspace_dir(clean_pid)
    path = home / PROJECT_ROLES_FILENAME
    for candidate in (home, path):
        if candidate.is_symlink():
            raise RuntimeError("The project's roles file path could not be verified.")
    return clean_pid, path


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_ROLES_FILE_BYTES:
        raise ValueError(f"roles document exceeds {MAX_ROLES_FILE_BYTES} byte limit")
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise RuntimeError(f"refusing symlink roles file {path}")
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    tmp_path = Path(tmp_name)
    try:
        if os.name == "posix":
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
        if os.name == "posix":
            os.chmod(path, 0o600)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_json_safe(path: Path) -> dict[str, Any] | None:
    if path.is_symlink():
        raise RuntimeError(f"refusing symlink roles file {path}")
    if not path.is_file():
        return None
    raw = path.read_bytes()
    if len(raw) > MAX_ROLES_FILE_BYTES:
        raise ValueError(f"roles file {path.name} exceeds {MAX_ROLES_FILE_BYTES} byte limit")
    parsed = json.loads(raw.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError(f"corrupt roles file {path.name}: root must be an object")
    return parsed


def read_global_role_defaults() -> GlobalRoleDefaultsDocument:
    with _LOCK:
        path = _global_defaults_path()
        parsed = _read_json_safe(path)
        if parsed is None:
            return GlobalRoleDefaultsDocument(
                path=str(path),
                exists=False,
                revision=0,
                updatedAt=None,
                roles={},
            )
        roles = _normalize_roles_map(parsed.get("roles"), allow_spec_less_enable=False)
        return GlobalRoleDefaultsDocument(
            path=str(path),
            exists=True,
            revision=int(parsed.get("revision") or 0),
            updatedAt=int(parsed["updatedAt"]) if isinstance(parsed.get("updatedAt"), (int, float)) else None,
            roles={rid: RoleBundleModel.model_validate(b) for rid, b in roles.items()},
        )


def save_global_role_defaults(
    roles: dict[str, dict[str, Any]],
    *,
    expected_revision: int | None = None,
    now_ms: int | None = None,
) -> GlobalRoleDefaultsDocument:
    normalized_roles = _normalize_roles_map(roles, allow_spec_less_enable=False)
    with _LOCK:
        path = _global_defaults_path()
        existing = _read_json_safe(path)
        current_rev = int(existing.get("revision") or 0) if existing else 0
        if expected_revision is not None and current_rev != expected_revision:
            raise ProjectRolesConflict(
                f"global role defaults changed on disk (expected revision {expected_revision}, found {current_rev})"
            )
        next_rev = current_rev + 1
        ts_ms = int(now_ms if now_ms is not None else time.time() * 1000)
        stored = {
            "version": PROJECT_ROLES_SCHEMA_VERSION,
            "revision": next_rev,
            "updatedAt": ts_ms,
            "roles": normalized_roles,
        }
        _write_json_atomic(path, stored)
        return GlobalRoleDefaultsDocument(
            path=str(path),
            exists=True,
            revision=next_rev,
            updatedAt=ts_ms,
            roles={rid: RoleBundleModel.model_validate(b) for rid, b in normalized_roles.items()},
        )


def read_project_roles(project_id: str) -> ProjectRolesDocument:
    with _LOCK:
        clean_pid, path = _project_roles_path(project_id)
        parsed = _read_json_safe(path)
        global_doc = read_global_role_defaults()
        if parsed is None:
            return ProjectRolesDocument(
                projectId=clean_pid,
                path=str(path),
                exists=False,
                imported=False,
                revision=0,
                updatedAt=None,
                baseSkills=list(DEFAULT_BASE_SKILLS),
                roles={},
                jobs=[],
                changes=[],
                globalDefaults=copy.deepcopy(global_doc.roles),
            )
        base_skills = (
            _normalize_skill_list(parsed.get("baseSkills"), field_name="baseSkills")
            if isinstance(parsed.get("baseSkills"), list)
            else list(DEFAULT_BASE_SKILLS)
        )
        roles = _normalize_roles_map(parsed.get("roles"), allow_spec_less_enable=True)
        jobs = _normalize_jobs_list(parsed.get("jobs"))
        changes = _normalize_changes_list(parsed.get("changes"))
        return ProjectRolesDocument(
            projectId=clean_pid,
            path=str(path),
            exists=True,
            imported=bool(parsed.get("imported", False)),
            revision=int(parsed.get("revision") or 0),
            updatedAt=int(parsed["updatedAt"]) if isinstance(parsed.get("updatedAt"), (int, float)) else None,
            baseSkills=base_skills,
            roles={rid: RoleBundleModel.model_validate(b) for rid, b in roles.items()},
            jobs=[RoleJobModel.model_validate(j) for j in jobs],
            changes=[RoleChangeModel.model_validate(c) for c in changes],
            globalDefaults=copy.deepcopy(global_doc.roles),
        )


def save_project_roles(
    project_id: str,
    *,
    base_skills: list[str] | None,
    roles: dict[str, dict[str, Any]],
    jobs: list[dict[str, Any]],
    changes: list[dict[str, Any]],
    expected_revision: int | None = None,
    imported: bool = False,
    now_ms: int | None = None,
) -> ProjectRolesDocument:
    norm_base = (
        _normalize_skill_list(base_skills, field_name="baseSkills")
        if base_skills is not None
        else list(DEFAULT_BASE_SKILLS)
    )
    norm_roles = _normalize_roles_map(roles, allow_spec_less_enable=True)
    norm_jobs = _normalize_jobs_list(jobs)
    norm_changes = _normalize_changes_list(changes)

    with _LOCK:
        clean_pid, path = _project_roles_path(project_id)
        existing = _read_json_safe(path)
        current_rev = int(existing.get("revision") or 0) if existing else 0
        if expected_revision is not None and current_rev != expected_revision:
            raise ProjectRolesConflict(
                f"project roles for {clean_pid} changed on disk (expected revision {expected_revision}, found {current_rev})"
            )
        next_rev = current_rev + 1
        ts_ms = int(now_ms if now_ms is not None else time.time() * 1000)
        stored = {
            "version": PROJECT_ROLES_SCHEMA_VERSION,
            "revision": next_rev,
            "updatedAt": ts_ms,
            "imported": bool(imported or (existing.get("imported") if existing else False)),
            "baseSkills": norm_base,
            "roles": norm_roles,
            "jobs": norm_jobs,
            "changes": norm_changes,
        }
        _write_json_atomic(path, stored)
        global_doc = read_global_role_defaults()
        return ProjectRolesDocument(
            projectId=clean_pid,
            path=str(path),
            exists=True,
            imported=stored["imported"],
            revision=next_rev,
            updatedAt=ts_ms,
            baseSkills=norm_base,
            roles={rid: RoleBundleModel.model_validate(b) for rid, b in norm_roles.items()},
            jobs=[RoleJobModel.model_validate(j) for j in norm_jobs],
            changes=[RoleChangeModel.model_validate(c) for c in norm_changes],
            globalDefaults=copy.deepcopy(global_doc.roles),
        )


def import_legacy_project_roles(
    project_id: str,
    *,
    base_skills: list[str] | None,
    roles: dict[str, dict[str, Any]],
    jobs: list[dict[str, Any]],
    changes: list[dict[str, Any]],
    now_ms: int | None = None,
) -> ProjectRolesDocument:
    """Idempotent one-time import from browser localStorage (`lens.project-roles.v1`).

    If durable ``roles.json`` already exists on disk, returns the durable document untouched
    so browser storage never clobbers disk truth.
    """
    with _LOCK:
        _, path = _project_roles_path(project_id)
        if path.is_file():
            return read_project_roles(project_id)
        return save_project_roles(
            project_id,
            base_skills=base_skills,
            roles=roles,
            jobs=jobs,
            changes=changes,
            expected_revision=0,
            imported=True,
            now_ms=now_ms,
        )


async def global_role_defaults_read_impl(
    body: GlobalRoleDefaultsReadArgs, app_handle: object
) -> GlobalRoleDefaultsDocument:
    return read_global_role_defaults()


async def global_role_defaults_save_impl(
    body: GlobalRoleDefaultsSaveArgs, app_handle: object
) -> GlobalRoleDefaultsDocument:
    return save_global_role_defaults(
        body.roles,
        expected_revision=body.expected_revision,
    )


async def project_roles_read_impl(
    body: ProjectRolesReadArgs, app_handle: object
) -> ProjectRolesDocument:
    return read_project_roles(body.project_id)


async def project_roles_save_impl(
    body: ProjectRolesSaveArgs, app_handle: object
) -> ProjectRolesDocument:
    return save_project_roles(
        body.project_id,
        base_skills=body.base_skills,
        roles=body.roles,
        jobs=body.jobs,
        changes=body.changes,
        expected_revision=body.expected_revision,
    )


async def project_roles_import_legacy_impl(
    body: ProjectRolesImportLegacyArgs, app_handle: object
) -> ProjectRolesDocument:
    return import_legacy_project_roles(
        body.project_id,
        base_skills=body.base_skills,
        roles=body.roles,
        jobs=body.jobs,
        changes=body.changes,
    )
