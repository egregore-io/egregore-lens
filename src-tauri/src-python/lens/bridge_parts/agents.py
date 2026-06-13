"""Saved agents bridge shard."""

from __future__ import annotations

import json
import logging
import re
import time
import uuid
from pathlib import Path
from typing import Any, TYPE_CHECKING

from lens.appspace import AGENTS_ROOT, SESSIONS_ROOT
from lens.bridge_events import emit_change as _emit_change
from lens.session_manager import session_manager
from lens.bridge_stores import SESSION_UI_CACHE
from lens.log_bridge import install_frontend_log_handler
from lens.profile_settings import profile_agent_settings
from lens.runtime_registry import _runtime_for
from lens.schemas import (
    AgentDefinition,
    AgentListResult,
    AgentMeta,
    AgentResolvedRuntime,
    AgentTestRunResult,
    DeleteAgentArgs,
    GetAgentArgs,
    ResolveAgentArgs,
    SaveAgentArgs,
    SendArgs,
    StartAgentTestRunArgs,
)
from lens.session_manifest import ensure_manifest

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _profile_helpers() -> Any:
    from . import profiles

    return profiles


def _session_helpers() -> Any:
    from . import sessions

    return sessions


def _session_runner_helpers() -> Any:
    from . import session_runner

    return session_runner


def _agent_slug(value: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", value.strip().lower()).strip("-")
    return slug or uuid.uuid4().hex


def _agent_path(agent_id: str) -> Path:
    return AGENTS_ROOT / f"{_agent_slug(agent_id)}.json"


def _read_agent(agent_id: str) -> dict[str, Any] | None:
    path = _agent_path(agent_id)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text())
    except Exception:
        logger.exception("Failed to read agent %s", path)
        return None
    data["id"] = path.stem
    data.setdefault("short_code", "")
    data.setdefault("description", "")
    data.setdefault("status", "enabled")
    data.setdefault("instructions", "")
    data.setdefault("directives", [])
    data.setdefault("tool_overrides", {})
    data.setdefault("auxiliary_overrides", {})
    data.setdefault("io", {})
    data.setdefault("created_at", 0)
    data.setdefault("updated_at", 0)
    return data


def _write_agent(agent_id: str, data: dict[str, Any]) -> None:
    AGENTS_ROOT.mkdir(parents=True, exist_ok=True)
    payload = dict(data)
    payload["id"] = agent_id
    _agent_path(agent_id).write_text(json.dumps(payload, indent=2))


def _agent_to_meta(data: dict[str, Any]) -> AgentMeta:
    return AgentMeta(
        id=str(data.get("id") or ""),
        name=str(data.get("name") or "(unnamed)"),
        short_code=str(data.get("short_code") or ""),
        description=str(data.get("description") or ""),
        profile_id=str(data.get("profile_id") or ""),
        status=str(data.get("status") or "enabled"),
        created_at=int(data.get("created_at") or 0),
        updated_at=int(data.get("updated_at") or 0),
    )


def _running_session_to_agent_meta(session_id: str, meta: dict[str, Any]) -> AgentMeta | None:
    """Project one live session runtime into the Agents page.

    Saved agents are definitions. Running agents are process/session-backed
    executions, so they are identified by their session and route back to that
    session instead of opening the agent builder.
    """

    session = _session_helpers()._meta_to_model(session_id, meta)
    if not session.is_running:
        return None
    agent_id = session.agent_id or f"session:{session.id}"
    name = session.agent_name or session.title or "Running agent"
    profile_id = session.profile_id or ""
    return AgentMeta(
        id=f"runtime:{session.id}",
        name=name,
        short_code="RUN",
        description=f"Running in session {session.id[:8]}",
        profile_id=profile_id,
        status="running",
        created_at=session.created_at,
        updated_at=session.updated_at,
        source="runtime",
        session_id=session.id,
        session_title=session.title,
        provider=session.provider,
        is_running=True,
        active_task_id=session.active_task_id,
        hydration_state=session.hydration_state,
        runtime_source=session.runtime_source,
    )


def _resolve_agent_profile_reference(profile_id: str) -> tuple[str, dict[str, Any]]:
    profile_id = str(profile_id or "").strip()
    profiles = _profile_helpers()
    profile = profiles._read_profile(profile_id)
    if profile is not None:
        return profile_id, profiles._normalise_profile_bundle(profile_id, profile)

    if profile_id.startswith("current:"):
        source_profile_id, data = profiles._profile_bundle_for_execution(session_manager().current_session_id)
        active_id, _, _ = profiles._current_profile_identity(data, source_profile_id)
        if active_id == profile_id:
            return source_profile_id, profiles._normalise_profile_bundle(source_profile_id, data)
        # The current profile id is content-addressed. If the UI holds a stale
        # current:* id, keep the flow usable by resolving through the current
        # profile source rather than treating it as a saved preset id.
        return source_profile_id, profiles._normalise_profile_bundle(source_profile_id, data)

    raise RuntimeError(f"profile not found: {profile_id}")


def _normalise_agent_definition(agent_id: str, data: dict[str, Any]) -> dict[str, Any]:
    now = int(time.time() * 1000)
    existing = _read_agent(agent_id) or {}

    def pick(field: str, default: Any = None) -> Any:
        if field in data:
            return data.get(field)
        if field in existing:
            return existing.get(field)
        return default

    name = str(pick("name", "New agent") or "New agent").strip()
    profile_id = str(pick("profile_id", "") or "").strip()
    if not profile_id:
        raise RuntimeError("agent profile_id is required")
    resolved_profile_id, _ = _resolve_agent_profile_reference(profile_id)

    raw_directives = pick("directives", [])
    directives = raw_directives if isinstance(raw_directives, list) else []
    return AgentDefinition(
        id=agent_id,
        name=name,
        short_code=str(pick("short_code", "") or "").strip(),
        description=str(pick("description", "") or "").strip(),
        profile_id=resolved_profile_id,
        status=str(pick("status", "enabled") or "enabled").strip(),
        instructions=str(pick("instructions", "") or ""),
        directives=directives,
        tool_overrides=dict(pick("tool_overrides", {}) or {}),
        auxiliary_overrides=dict(
            pick("auxiliary_overrides", {}) or {}
        ),
        io=dict(pick("io", {}) or {}),
        created_at=int(existing.get("created_at") or now),
        updated_at=now,
    ).model_dump()


def _compose_agent_runtime(agent: dict[str, Any]) -> AgentResolvedRuntime:
    profile_id = str(agent.get("profile_id") or "").strip()
    resolved_profile_id, profile_data = _resolve_agent_profile_reference(profile_id)
    settings = profile_agent_settings(profile_data)
    directives = [
        item
        for item in agent.get("directives") or []
        if isinstance(item, dict) and item.get("enabled", True)
    ]
    instruction_parts = [str(profile_data.get("instructions") or "").strip()]
    agent_instructions = str(agent.get("instructions") or "").strip()
    if agent_instructions:
        instruction_parts.append(agent_instructions)
    directive_lines = [
        str(item.get("text") or "").strip()
        for item in directives
        if str(item.get("text") or "").strip()
    ]
    if directive_lines:
        instruction_parts.append("Agent directives:\n" + "\n".join(f"- {line}" for line in directive_lines))
    composed_instructions = "\n\n".join(part for part in instruction_parts if part)
    composed_profile = dict(profile_data)
    composed_profile["instructions"] = composed_instructions
    composed_profile["source_profile_id"] = resolved_profile_id
    composed_profile["agent_definition_id"] = agent.get("id")
    composed_profile["agent_definition_name"] = agent.get("name")

    return AgentResolvedRuntime(
        agent=agent,
        profile=profile_data,
        tools=[
            {
                "id": scaffold_id,
                "label": scaffold_id.replace("_", " ").title(),
                "source": "profile",
            }
            for scaffold_id in profile_data.get("scaffolds") or []
        ],
        auxiliaries=[
            {
                "kind": kind,
                "profile_id": auxiliary_profile_id,
                "source": "profile",
            }
            for kind, auxiliary_profile_id in dict(settings.get("auxiliaries") or {}).items()
        ],
        directives=directives,
        composed_instructions=composed_instructions,
        composed_profile=composed_profile,
    )


async def list_agents(app_handle: AppHandle) -> AgentListResult:
    install_frontend_log_handler(app_handle)
    agents: list[AgentMeta] = []
    AGENTS_ROOT.mkdir(parents=True, exist_ok=True)
    for child in AGENTS_ROOT.iterdir():
        if not (child.is_file() and child.suffix == ".json"):
            continue
        data = _read_agent(child.stem)
        if data is None:
            continue
        agents.append(_agent_to_meta(data))
    if SESSIONS_ROOT.exists():
        for child in SESSIONS_ROOT.iterdir():
            if not child.is_dir():
                continue
            meta = _session_helpers()._read_session_meta(child)
            if meta is None or not meta.get("provider"):
                continue
            runtime_agent = _running_session_to_agent_meta(child.name, meta)
            if runtime_agent is not None:
                agents.append(runtime_agent)
    agents.sort(
        key=lambda agent: (agent.source != "runtime", -agent.updated_at),
    )
    return AgentListResult(agents=agents)


async def get_agent(body: GetAgentArgs, app_handle: AppHandle) -> AgentDefinition:
    install_frontend_log_handler(app_handle)
    data = _read_agent(body.agent_id)
    if data is None:
        raise RuntimeError(f"agent not found: {body.agent_id}")
    return AgentDefinition.model_validate(data)


async def save_agent(body: SaveAgentArgs, app_handle: AppHandle) -> AgentMeta:
    install_frontend_log_handler(app_handle)
    agent_id = _agent_slug(body.id or body.name)
    data = _normalise_agent_definition(agent_id, body.model_dump())
    _write_agent(agent_id, data)
    _emit_change(app_handle, "agents_changed", {"id": agent_id})
    return _agent_to_meta(data)


async def delete_agent(body: DeleteAgentArgs, app_handle: AppHandle) -> bool:
    install_frontend_log_handler(app_handle)
    path = _agent_path(body.agent_id)
    if not path.exists():
        return False
    path.unlink(missing_ok=True)
    _emit_change(app_handle, "agents_changed", {"id": body.agent_id, "deleted": True})
    return True


async def resolve_agent(
    body: ResolveAgentArgs,
    app_handle: AppHandle,
) -> AgentResolvedRuntime:
    install_frontend_log_handler(app_handle)
    if body.draft is not None:
        draft_id = str(body.draft.get("id") or body.agent_id or "draft")
        agent = _normalise_agent_definition(draft_id, body.draft)
    elif body.agent_id:
        agent = _read_agent(body.agent_id)
        if agent is None:
            raise RuntimeError(f"agent not found: {body.agent_id}")
    else:
        raise RuntimeError("resolve_agent requires agent_id or draft")
    return _compose_agent_runtime(agent)


def _mint_agent_run_session(
    *,
    profile_id: str,
    profile_data: dict[str, Any],
    title: str,
    branch_kind: str,
    extra_meta: dict[str, Any],
    app_handle: AppHandle,
) -> str:
    session_id = uuid.uuid4().hex
    session_dir = SESSIONS_ROOT / session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    stub_meta = {
        "title": title,
        "provider": profile_data.get("provider", ""),
        "scaffolds": list(profile_data.get("scaffolds") or []),
        "instructions": "",
        "history_path": "history.jsonl",
        "created_at": now,
        "updated_at": now,
        "branch_kind": branch_kind,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
        **extra_meta,
    }
    (session_dir / "meta.json").write_text(json.dumps(stub_meta, indent=2))
    sessions = _session_helpers()
    sessions._write_session_profile_snapshot(session_id, profile_id, profile_data)
    ensure_manifest(
        SESSIONS_ROOT,
        session_id,
        profile_id=profile_id,
        scaffold_storage_root=str(session_dir / "scaffolds"),
    )
    SESSION_UI_CACHE.upsert_state(
        session_id,
        active_surface="chat",
        layout={},
        counters={"current_cycle": 0},
        selection={
            "profile_id": profile_id,
            "provider": profile_data.get("provider", ""),
            "agent_id": extra_meta.get("agent_id"),
        },
        payload={"title": title},
    )
    sessions._write_session_ui_title(session_id, title, "placeholder")
    runtime = _runtime_for(session_id)
    runtime.agent = None
    runtime.active_task = None
    runtime.active_task_id = None
    runtime.profile_id = profile_id
    runtime.hydration_state = "cold"
    _emit_change(app_handle, "sessions_changed", {"id": session_id, "minted": True})
    return session_id


async def start_agent_test_run(
    body: StartAgentTestRunArgs,
    app_handle: AppHandle,
) -> AgentTestRunResult:
    install_frontend_log_handler(app_handle)
    agent = _read_agent(body.agent_id)
    if agent is None:
        raise RuntimeError(f"agent not found: {body.agent_id}")
    resolved = _compose_agent_runtime(agent)
    profile_id = str(
        resolved.composed_profile.get("source_profile_id")
        or resolved.profile.get("id")
        or agent.get("profile_id")
        or ""
    )
    session_id = _mint_agent_run_session(
        profile_id=profile_id,
        profile_data=resolved.composed_profile,
        title=f"{agent.get('name') or agent['id']} test",
        branch_kind="agent_test",
        extra_meta={
            "agent_id": agent["id"],
            "agent_name": agent.get("name"),
            "source_profile_id": agent.get("profile_id"),
        },
        app_handle=app_handle,
    )
    started = await _session_runner_helpers().send_message(
        SendArgs(
            content=body.input,
            mode=None,
            session_id=session_id,
            render_user_message=True,
            queue_source="agent_test",
            queue_kind="agent_test",
        ),
        app_handle,
    )
    return AgentTestRunResult(task_id=started.task_id, session_id=session_id)
