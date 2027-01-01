"""Projects-owned role & policy configuration.

Projects is a distinct domain/plugin responsible for project membership, roles, and policies.
Action Board owns the hooks and follows an item's ``project_id`` link to read these policies.
For an unlinked item (``project_id is None``), Action Board hooks NEVER call this module to
guess a project or PM — they apply only the board's own defaults.

D5 settled by Operator:
- Coalescing window: 5 seconds (except immediate assignments, which never wait for batching)
- Verified idle threshold: 15 minutes (900 seconds), configurable per role.
"""
from __future__ import annotations

import json
import time
from typing import Any

from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db

DEFAULT_COALESCE_WINDOW_SEC = 5
DEFAULT_IDLE_THRESHOLD_SEC = 600  # 10 minutes (D5 settled by Operator, corrected)
DEFAULT_INBOX_DIGEST_SEC = 900  # 15 minutes for non-urgent inbox digest (D5 settled by Operator)

# Default idle-alert participation by role (revision 2 spec):
# - Builders participate in idle alerts by default.
# - Designers, researchers, integrators, assistants do NOT trigger idle alerts by default.
_NO_IDLE_ALERT_ROLES = frozenset({"designer", "researcher", "integrator", "assistant", "pm"})


def role_participates_in_idle_alerts(role: str, role_overrides: dict[str, Any] | None = None) -> bool:
    norm = role.strip().lower()
    if role_overrides and isinstance(role_overrides.get(norm), dict):
        override = role_overrides[norm].get("idleAlerts")
        if isinstance(override, bool):
            return override
    if norm in _NO_IDLE_ALERT_ROLES:
        return False
    return norm == "builder" or norm.startswith("builder-")


def effective_idle_threshold_sec(
    roles: list[str],
    policy: dict[str, Any] | None,
) -> int:
    """Resolve the verified-idle threshold (seconds) for an agent's roles (default 900s = 15m)."""
    base = DEFAULT_IDLE_THRESHOLD_SEC
    if isinstance(policy, dict):
        raw = policy.get("idleThresholdSec")
        if isinstance(raw, (int, float)) and raw >= 1:
            base = int(raw)
        overrides = policy.get("roleOverrides")
        if isinstance(overrides, dict):
            role_secs: list[int] = []
            for role in roles:
                entry = overrides.get(role.strip().lower())
                if isinstance(entry, dict) and isinstance(entry.get("idleThresholdSec"), (int, float)):
                    if entry["idleThresholdSec"] >= 1:
                        role_secs.append(int(entry["idleThresholdSec"]))
            if role_secs:
                return min(role_secs)
    return base


def effective_coalesce_window_sec(
    roles: list[str],
    policy: dict[str, Any] | None,
) -> int:
    """Resolve the coalescing window (seconds) for an agent's roles (default 5s)."""
    base = DEFAULT_COALESCE_WINDOW_SEC
    if isinstance(policy, dict):
        raw = policy.get("coalesceWindowSec")
        if isinstance(raw, (int, float)) and raw >= 0:
            base = int(raw)
        overrides = policy.get("roleOverrides")
        if isinstance(overrides, dict):
            for role in roles:
                entry = overrides.get(role.strip().lower())
                if isinstance(entry, dict) and isinstance(entry.get("coalesceWindowSec"), (int, float)):
                    if entry["coalesceWindowSec"] >= 0:
                        return int(entry["coalesceWindowSec"])
    return base


def _normalize_policy(raw: dict[str, Any]) -> dict[str, Any]:
    pm = str(raw.get("pm") or "").strip() or None
    reviewer = str(raw.get("reviewer") or "").strip() or None
    merger = str(raw.get("merger") or "").strip() or None
    members_in = raw.get("members") if isinstance(raw.get("members"), dict) else {}
    members: dict[str, dict[str, Any]] = {}
    for agent_id, cfg in members_in.items():
        aid = str(agent_id).strip()
        if not aid:
            continue
        if isinstance(cfg, dict):
            raw_roles = cfg.get("roles") if isinstance(cfg.get("roles"), list) else []
            roles = [str(r).strip().lower() for r in raw_roles if str(r).strip()]
            entry: dict[str, Any] = {"roles": roles}
            if isinstance(cfg.get("idleAlerts"), bool):
                entry["idleAlerts"] = cfg["idleAlerts"]
            if isinstance(cfg.get("idleThresholdSec"), (int, float)) and cfg["idleThresholdSec"] >= 1:
                entry["idleThresholdSec"] = int(cfg["idleThresholdSec"])
            members[aid] = entry
        elif isinstance(cfg, list):
            members[aid] = {"roles": [str(r).strip().lower() for r in cfg if str(r).strip()]}

    coalesce = raw.get("coalesceWindowSec", DEFAULT_COALESCE_WINDOW_SEC)
    coalesce_sec = int(coalesce) if isinstance(coalesce, (int, float)) and coalesce >= 0 else DEFAULT_COALESCE_WINDOW_SEC
    idle = raw.get("idleThresholdSec", DEFAULT_IDLE_THRESHOLD_SEC)
    idle_sec = int(idle) if isinstance(idle, (int, float)) and idle >= 1 else DEFAULT_IDLE_THRESHOLD_SEC

    overrides_in = raw.get("roleOverrides") if isinstance(raw.get("roleOverrides"), dict) else {}
    role_overrides: dict[str, dict[str, Any]] = {}
    for role_name, rcfg in overrides_in.items():
        rn = str(role_name).strip().lower()
        if rn and isinstance(rcfg, dict):
            clean: dict[str, Any] = {}
            if isinstance(rcfg.get("idleAlerts"), bool):
                clean["idleAlerts"] = rcfg["idleAlerts"]
            if isinstance(rcfg.get("idleThresholdSec"), (int, float)) and rcfg["idleThresholdSec"] >= 1:
                clean["idleThresholdSec"] = int(rcfg["idleThresholdSec"])
            if isinstance(rcfg.get("coalesceWindowSec"), (int, float)) and rcfg["coalesceWindowSec"] >= 0:
                clean["coalesceWindowSec"] = int(rcfg["coalesceWindowSec"])
            role_overrides[rn] = clean

    return {
        "pm": pm,
        "reviewer": reviewer,
        "merger": merger,
        "members": members,
        "coalesceWindowSec": coalesce_sec,
        "idleThresholdSec": idle_sec,
        "roleOverrides": role_overrides,
        "requireApprovedMockupForUi": bool(raw.get("requireApprovedMockupForUi", False)),
    }


def resolve_reviewer_id(
    policy: dict[str, Any] | None,
    *,
    builder_id: str | None = None,
) -> str | None:
    """Single source of truth for a project's default reviewer.

    Returns the project's configured default reviewer when present, never the
    ticket's builder/owner, and never falls back to PM.
    """
    if not isinstance(policy, dict):
        return None
    reviewer = str(policy.get("reviewer") or "").strip()
    if not reviewer:
        return None
    clean_builder = str(builder_id or "").strip()
    if clean_builder and reviewer.lower() == clean_builder.lower():
        return None
    return reviewer


def resolve_project_default_reviewer_conn(
    conn: Any,
    project_id: str | None,
    *,
    builder_id: str | None = None,
) -> str | None:
    """Read the project's policy on ``conn`` and resolve its default reviewer."""
    policy = read_policy_conn(conn, project_id)
    return resolve_reviewer_id(policy, builder_id=builder_id)


def resolve_merger_id(policy: dict[str, Any] | None) -> str | None:
    """Single source of truth for who merges passed changes for a project.

    Reads the project's configured merger when present, and falls back to its PM
    until the project names who merges.
    """
    if not isinstance(policy, dict):
        return None
    merger = str(policy.get("merger") or "").strip()
    if merger:
        return merger
    pm = str(policy.get("pm") or "").strip()
    return pm or None


def read_policy_conn(conn: Any, project_id: str | None) -> dict[str, Any] | None:
    """Read a project's policy by explicit project_id. Returns None when project_id is None
    (unlinked items never guess a project)."""
    if not project_id or not str(project_id).strip():
        return None
    pid = str(project_id).strip()
    row = conn.execute(
        "SELECT policy_json, revision, updated_at FROM project_role_policies WHERE project_id = ?",
        (pid,),
    ).fetchone()
    policy = _normalize_policy(json.loads(row[0]) if row and row[0] else {})

    # Fall back to C41 project_manager designation if policy.pm is not explicitly set.
    if not policy["pm"]:
        try:
            pm_row = conn.execute(
                "SELECT link_target_id FROM project_manager WHERE project_id = ? AND link_target_id IS NOT NULL",
                (pid,),
            ).fetchone()
            if pm_row and pm_row[0]:
                policy["pm"] = str(pm_row[0]).strip()
        except Exception:
            pass

    # Merge any project_runtime_links role metadata for linked agents not yet listed in policy.members.
    try:
        link_rows = conn.execute(
            "SELECT target_id, role, metadata_json FROM project_runtime_links WHERE project_id = ? AND kind = 'nexus-agent'",
            (pid,),
        ).fetchall()
        for target_id, link_role, meta_json in link_rows:
            aid = str(target_id or "").strip()
            if not aid or aid in policy["members"]:
                continue
            roles: list[str] = []
            if link_role and str(link_role).strip():
                roles.append(str(link_role).strip().lower())
            if meta_json:
                try:
                    meta = json.loads(meta_json)
                    if isinstance(meta, dict) and isinstance(meta.get("role"), str) and meta["role"].strip():
                        r = meta["role"].strip().lower()
                        if r not in roles:
                            roles.append(r)
                except ValueError:
                    pass
            policy["members"][aid] = {"roles": roles}
    except Exception:
        pass

    policy["projectId"] = pid
    policy["revision"] = int(row[1]) if row else 0
    return policy


def get_policy(project_id: str) -> dict[str, Any]:
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        return read_policy_conn(conn, project_id) or _normalize_policy({})
    finally:
        conn.close()


def set_policy(project_id: str, policy: dict[str, Any]) -> dict[str, Any]:
    pid = str(project_id).strip()
    if not pid:
        raise ValueError("project_id is required")
    normalized = _normalize_policy(policy)
    now = time.time()
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        existing = conn.execute(
            "SELECT revision FROM project_role_policies WHERE project_id = ?", (pid,)
        ).fetchone()
        next_rev = (int(existing[0]) + 1) if existing else 1
        conn.execute(
            """
            INSERT INTO project_role_policies (project_id, policy_json, revision, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET
                policy_json = excluded.policy_json,
                revision = excluded.revision,
                updated_at = excluded.updated_at
            """,
            (pid, json.dumps(normalized, ensure_ascii=False), next_rev, now),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    normalized["projectId"] = pid
    normalized["revision"] = next_rev
    return normalized


def patch_policy(project_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    """Atomically merge only provided fields into a project's policy inside BEGIN IMMEDIATE."""
    pid = str(project_id).strip()
    if not pid:
        raise ValueError("project_id is required")
    if not isinstance(patch, dict):
        raise ValueError("patch must be an object")
    now = time.time()
    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        existing = conn.execute(
            "SELECT policy_json, revision FROM project_role_policies WHERE project_id = ?",
            (pid,),
        ).fetchone()
        current = _normalize_policy(json.loads(existing[0]) if existing and existing[0] else {})
        for key in ("pm", "reviewer", "merger", "members", "coalesceWindowSec", "idleThresholdSec", "roleOverrides"):
            if key in patch:
                current[key] = patch[key]
        normalized = _normalize_policy(current)
        next_rev = (int(existing[1]) + 1) if existing else 1
        conn.execute(
            """
            INSERT INTO project_role_policies (project_id, policy_json, revision, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET
                policy_json = excluded.policy_json,
                revision = excluded.revision,
                updated_at = excluded.updated_at
            """,
            (pid, json.dumps(normalized, ensure_ascii=False), next_rev, now),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    normalized["projectId"] = pid
    normalized["revision"] = next_rev
    return normalized


def batch_default_reviewers_conn(conn: Any, project_ids: set[str]) -> dict[str, str]:
    """Read the same reviewer policy for all projects in a board page."""
    if not project_ids:
        return {}
    slots = ",".join("?" for _ in project_ids)
    rows = conn.execute(
        f"SELECT project_id, policy_json FROM project_role_policies WHERE project_id IN ({slots})",
        tuple(project_ids),
    )
    result = {}
    for pid, raw in rows:
        try:
            policy = json.loads(raw)
        except (ValueError, TypeError):
            continue
        reviewer = resolve_reviewer_id(policy) if isinstance(policy, dict) else None
        if reviewer:
            result[pid] = reviewer
    return result
