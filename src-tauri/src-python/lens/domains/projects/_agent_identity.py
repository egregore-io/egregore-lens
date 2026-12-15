"""Resolve agent owner names to durable agent identities (``agt_`` / ``a_s_``).

Used at decision/ticket create & update time and at decision-outcome freeze time
so owners are stored and routed by stable identity across both project-linked
and live Gateway (including headed) agents, never silently dropped.
"""
from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger(__name__)

_LIVE_PRESENCES = frozenset({"online", "busy"})


@dataclass(frozen=True)
class LiveNexusAgent:
    agent_id: str
    name: str
    presence: str


@dataclass(frozen=True)
class LiveAgentSnapshot:
    gateway_url: str | None = None
    agents: tuple[LiveNexusAgent, ...] = ()


EMPTY_LIVE_SNAPSHOT = LiveAgentSnapshot()


def is_durable_agent_id(value: str | None) -> bool:
    """True when ``value`` is an explicit durable Nexus agent identity."""
    if not isinstance(value, str) or not value:
        return False
    if any(ch.isspace() for ch in value):
        return False
    return (value.startswith("agt_") and len(value) > 4) or (value.startswith("a_s_") and len(value) > 4)


def _is_human_member(member: dict[str, Any]) -> bool:
    kind = str(member.get("kind") or "").strip().lower()
    agent = str(member.get("agent") or "").strip().lower()
    return kind == "human" or kind.endswith(".human") or agent == "human"


def _is_remote_member(member: dict[str, Any]) -> bool:
    if member.get("remote") is True:
        return True
    node = member.get("node")
    return isinstance(node, str) and bool(node.strip())


def _is_internal_egregore(member: dict[str, Any]) -> bool:
    return str(member.get("agent") or "").strip().lower() == "egregore"


async def fetch_live_nexus_agents(app_handle: Any) -> LiveAgentSnapshot:
    """Read local live/known Nexus agents (headed and headless) from ``lens.nexus``.

    Returns an empty snapshot when Nexus is unavailable or disconnected (for
    example in isolated unit tests without the Nexus plugin).
    """
    if app_handle is None:
        return EMPTY_LIVE_SNAPSHOT
    try:
        from lens.runtime.command import dispatch
    except Exception:  # noqa: BLE001
        return EMPTY_LIVE_SNAPSHOT

    gateway_url: str | None = None
    try:
        status_res = await dispatch("nexus.status", {}, app_handle)
        status_data = (
            status_res.model_dump(by_alias=True)
            if hasattr(status_res, "model_dump")
            else (status_res if isinstance(status_res, dict) else {})
        )
        if isinstance(status_data, dict) and status_data.get("connected") is not False:
            raw_url = status_data.get("gatewayUrl") or status_data.get("gateway_url")
            if isinstance(raw_url, str) and raw_url.strip():
                gateway_url = raw_url.strip().rstrip("/")
    except Exception as exc:  # noqa: BLE001
        logger.debug("fetch_live_nexus_agents status read failed: %s", exc)

    try:
        members_res = await dispatch("nexus.members", {}, app_handle)
        members_data = (
            members_res.model_dump(by_alias=True)
            if hasattr(members_res, "model_dump")
            else (members_res if isinstance(members_res, dict) else {})
        )
    except Exception as exc:  # noqa: BLE001
        logger.debug("fetch_live_nexus_agents members read failed: %s", exc)
        return LiveAgentSnapshot(gateway_url=gateway_url, agents=())

    raw_members = members_data.get("members") if isinstance(members_data, dict) else []
    if not isinstance(raw_members, list):
        return LiveAgentSnapshot(gateway_url=gateway_url, agents=())

    agents: list[LiveNexusAgent] = []
    for row in raw_members:
        if not isinstance(row, dict):
            continue
        if _is_remote_member(row) or _is_human_member(row) or _is_internal_egregore(row):
            continue
        agent_id = str(row.get("agentId") or row.get("agent_id") or "").strip()
        if not agent_id or any(ch.isspace() for ch in agent_id):
            continue
        name = str(row.get("name") or "").strip()
        presence = str(row.get("presence") or "").strip().lower()
        agents.append(LiveNexusAgent(agent_id=agent_id, name=name, presence=presence))
    return LiveAgentSnapshot(gateway_url=gateway_url, agents=tuple(agents))


def _unique_agent(candidates: list[LiveNexusAgent]) -> LiveNexusAgent | None:
    if not candidates:
        return None
    by_id: dict[str, LiveNexusAgent] = {}
    for agent in candidates:
        prior = by_id.get(agent.agent_id)
        if prior is None or (agent.presence in _LIVE_PRESENCES and prior.presence not in _LIVE_PRESENCES):
            by_id[agent.agent_id] = agent
    unique = list(by_id.values())
    if len(unique) == 1:
        return unique[0]
    # If multiple distinct agent IDs share a name, prefer a single live agent
    # over offline historical entries; fail closed if more than one is live.
    live = [agent for agent in unique if agent.presence in _LIVE_PRESENCES]
    if len(live) == 1:
        return live[0]
    return None


def match_live_agent(raw_id: str, snapshot: LiveAgentSnapshot) -> LiveNexusAgent | None:
    """Match an agent ID or legacy display name against ``snapshot`` (fail-closed on ambiguity)."""
    if not isinstance(raw_id, str) or not raw_id or raw_id != raw_id.strip():
        return None
    clean = raw_id.lstrip("@")
    if not clean:
        return None
    exact_id = [agent for agent in snapshot.agents if agent.agent_id == clean]
    if exact_id:
        return _unique_agent(exact_id)
    if is_durable_agent_id(clean):
        return None
    exact_name = [agent for agent in snapshot.agents if agent.name == clean]
    if exact_name:
        return _unique_agent(exact_name)
    folded = clean.casefold()
    folded_name = [agent for agent in snapshot.agents if agent.name.casefold() == folded]
    return _unique_agent(folded_name)


def _table_exists(conn: Any, name: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone() is not None


def _label_of_metadata(metadata_json: Any) -> str:
    if not isinstance(metadata_json, str) or not metadata_json:
        return ""
    try:
        parsed = json.loads(metadata_json)
    except Exception:  # noqa: BLE001
        return ""
    if not isinstance(parsed, dict):
        return ""
    for key in ("label", "name"):
        value = parsed.get(key)
        if isinstance(value, str):
            clean = value.strip()
            if clean and not is_durable_agent_id(clean):
                return clean
    return ""


def match_project_runtime_link(
    conn: Any,
    raw_id: str,
    *,
    project_id: str | None = None,
    allow_name_match: bool = True,
    durable_only_for_name: bool = False,
) -> tuple[str, str, str, str, str] | None:
    """Resolve one ``project_runtime_links`` ``nexus-agent`` row for ``raw_id``.

    Returns ``(link_id, project_id, kind, source, target_id)`` when uniquely
    matched, or ``None`` when absent or ambiguous.
    """
    if not isinstance(raw_id, str) or not raw_id or raw_id != raw_id.strip():
        return None
    if not _table_exists(conn, "project_runtime_links"):
        return None
    clean = raw_id.lstrip("@")
    if not clean:
        return None

    if project_id is not None:
        rows = conn.execute(
            """
            SELECT id, project_id, kind, source, target_id, metadata_json
            FROM project_runtime_links
            WHERE project_id = ? AND kind = 'nexus-agent' AND COALESCE(source, '') != ''
            """,
            (project_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT id, project_id, kind, source, target_id, metadata_json
            FROM project_runtime_links
            WHERE kind = 'nexus-agent' AND COALESCE(source, '') != ''
            """,
        ).fetchall()

    exact_id = [row for row in rows if str(row[4]) == clean]
    if len(exact_id) == 1:
        r = exact_id[0]
        return (str(r[0]), str(r[1]), str(r[2]), str(r[3]), str(r[4]))
    if len(exact_id) > 1:
        distinct_targets = {str(r[4]) for r in exact_id}
        if len(distinct_targets) == 1 and project_id is None:
            r = exact_id[0]
            return (str(r[0]), str(r[1]), str(r[2]), str(r[3]), str(r[4]))
        return None

    if not allow_name_match or is_durable_agent_id(clean):
        return None

    def pick_unique_by_target(matches: list[Any]) -> tuple[str, str, str, str, str] | None:
        if durable_only_for_name:
            matches = [row for row in matches if is_durable_agent_id(str(row[4]))]
        if not matches:
            return None
        distinct_targets = {str(row[4]) for row in matches}
        if len(distinct_targets) != 1:
            return None
        if project_id is not None and len(matches) != 1:
            return None
        r = matches[0]
        return (str(r[0]), str(r[1]), str(r[2]), str(r[3]), str(r[4]))

    exact_label = [row for row in rows if _label_of_metadata(row[5]) == clean]
    if exact_label:
        return pick_unique_by_target(exact_label)
    folded = clean.casefold()
    folded_label = [row for row in rows if _label_of_metadata(row[5]).casefold() == folded]
    return pick_unique_by_target(folded_label)


def resolve_stored_agent_id(
    conn: Any,
    raw_id: str,
    *,
    project_id: str | None = None,
    snapshot: LiveAgentSnapshot | None = None,
) -> str:
    """Normalize a stored agent owner/assignee/asker name to a durable agent ID.

    Prefers a unique live Nexus agent (headed or headless, linked or unlinked),
    then falls back to a unique durable ``project_runtime_links`` target in the
    same project and finally across projects. Returns ``raw_id`` unchanged if
    already durable or when no unique identity is known.
    """
    if not isinstance(raw_id, str) or not raw_id or raw_id != raw_id.strip():
        return raw_id
    if is_durable_agent_id(raw_id):
        return raw_id
    if snapshot is not None:
        live = match_live_agent(raw_id, snapshot)
        if live is not None:
            return live.agent_id
    if project_id:
        in_project = match_project_runtime_link(
            conn, raw_id, project_id=project_id, allow_name_match=True, durable_only_for_name=True
        )
        if in_project is not None:
            return in_project[4]
    any_project = match_project_runtime_link(
        conn, raw_id, project_id=None, allow_name_match=True, durable_only_for_name=True
    )
    if any_project is not None:
        return any_project[4]
    return raw_id


def resolve_agent_display_name(
    conn: Any,
    raw_actor: str,
    *,
    project_id: str | None = None,
    snapshot: LiveAgentSnapshot | None = None,
) -> str:
    """Resolve a durable Nexus agent ID (``a_s_*`` / ``agt_*``) to its display name.

    Non-durable values (display names like ``kernel``, ``user``, ``system``) are
    returned unchanged with zero DB lookups. Durable IDs check live Nexus members
    first (when ``snapshot`` is provided), then ``project_runtime_links`` in the
    target project, then across all projects. Returns ``raw_actor`` unchanged if
    no human label is known.
    """
    if not isinstance(raw_actor, str) or not raw_actor:
        return raw_actor
    clean = raw_actor.strip()
    if not is_durable_agent_id(clean):
        return raw_actor
    if snapshot is not None:
        live = match_live_agent(clean, snapshot)
        if live is not None and live.name and not is_durable_agent_id(live.name):
            return live.name
    if conn is None or not _table_exists(conn, "project_runtime_links"):
        return raw_actor
    if project_id:
        rows = conn.execute(
            """
            SELECT metadata_json FROM project_runtime_links
            WHERE project_id = ? AND target_id = ?
            ORDER BY updated_at DESC
            """,
            (project_id, clean),
        ).fetchall()
        for (meta_json,) in rows:
            label = _label_of_metadata(meta_json)
            if label:
                return label
    rows = conn.execute(
        """
        SELECT metadata_json FROM project_runtime_links
        WHERE target_id = ?
        ORDER BY updated_at DESC
        """,
        (clean,),
    ).fetchall()
    for (meta_json,) in rows:
        label = _label_of_metadata(meta_json)
        if label:
            return label
    return raw_actor


def resolve_agent_display_names_batch(
    conn: Any,
    raw_actors: Any,
    *,
    project_id: str | None = None,
) -> dict[str, str]:
    """Batch-resolve any durable agent IDs in ``raw_actors`` in at most one SQL query.

    Returns ``{raw_id: display_name}`` for IDs that resolved to a human label.
    Executes zero SQL queries when ``raw_actors`` contains no durable agent IDs.
    """
    durable_ids = sorted({str(a).strip() for a in raw_actors if isinstance(a, str) and is_durable_agent_id(a.strip())})
    if not durable_ids or conn is None or not _table_exists(conn, "project_runtime_links"):
        return {}
    placeholders = ",".join("?" for _ in durable_ids)
    rows = conn.execute(
        f"""
        SELECT target_id, project_id, metadata_json
        FROM project_runtime_links
        WHERE target_id IN ({placeholders})
        ORDER BY updated_at DESC
        """,
        durable_ids,
    ).fetchall()
    preferred: dict[str, str] = {}
    fallback: dict[str, str] = {}
    for target_id, row_project_id, meta_json in rows:
        tid = str(target_id)
        label = _label_of_metadata(meta_json)
        if not label:
            continue
        if project_id and str(row_project_id or "") == project_id and tid not in preferred:
            preferred[tid] = label
        if tid not in fallback:
            fallback[tid] = label
    return {tid: preferred.get(tid, fallback[tid]) for tid in fallback}
