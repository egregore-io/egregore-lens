"""Saved-agent persistence domain.

Filesystem CRUD for agent definitions (JSON files under AGENTS_ROOT).

resolve_agent IS built (saved-profile composition, consumed from disk). Only
the ``current:*`` virtual-profile-ref path is refused — it rides the Phase 6
execution seam (the same seam ProfileManager.get/apply refuse), not
session_manager.

NUKED (Owner 2026-06-15): start_agent_test_run is gone. The Action Board now
runs its assistant on a dedicated profile (current provider + capture
instructions + max_tool_hops 0) via new_session(profile_id=...) + send_message;
the agent editor's Test button is removed too.

DEFERRED (runtime coupling — not built here):
  - list_agents (running-sessions projection): the block that reads
    SESSIONS_ROOT and calls _running_session_to_agent_meta pulls
    session_manager / runtime_registry state for hydration_state etc.
    File: _src-tauri/src-python/lens/bridge_parts/agents.py, line 267.
    The saved-agent portion of list_agents IS built; the runtime overlay
    is skipped with a comment.
"""

from __future__ import annotations

import json
import logging
import re
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.appspace import AGENTS_ROOT
from lens.bridge_events import emit_change
from lens.domains.profiles.normalize import normalise_profile_bundle
from lens.domains.profiles.settings import profile_agent_settings
from lens.domains.profiles.store import ProfileStore
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    AgentDefinition,
    AgentListResult,
    AgentMeta,
    AgentResolvedRuntime,
    DeleteAgentArgs,
    GetAgentArgs,
    ResolveAgentArgs,
    SaveAgentArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Filesystem helpers (stateless; no runtime coupling)
# ---------------------------------------------------------------------------

def _agent_slug(value: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", value.strip().lower()).strip("-")
    return slug or uuid.uuid4().hex


def _agent_path(agents_root: Path, agent_id: str) -> Path:
    return agents_root / f"{_agent_slug(agent_id)}.json"


def _read_agent(agents_root: Path, agent_id: str) -> dict[str, Any] | None:
    path = _agent_path(agents_root, agent_id)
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


def _write_agent(agents_root: Path, agent_id: str, data: dict[str, Any]) -> None:
    agents_root.mkdir(parents=True, exist_ok=True)
    payload = dict(data)
    payload["id"] = agent_id
    _agent_path(agents_root, agent_id).write_text(json.dumps(payload, indent=2))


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


def _normalise_agent_definition(
    agents_root: Path,
    agent_id: str,
    data: dict[str, Any],
) -> dict[str, Any]:
    now = int(time.time() * 1000)
    existing = _read_agent(agents_root, agent_id) or {}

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

    raw_directives = pick("directives", [])
    directives = raw_directives if isinstance(raw_directives, list) else []
    return AgentDefinition(
        id=agent_id,
        name=name,
        short_code=str(pick("short_code", "") or "").strip(),
        description=str(pick("description", "") or "").strip(),
        profile_id=profile_id,
        status=str(pick("status", "enabled") or "enabled").strip(),
        instructions=str(pick("instructions", "") or ""),
        directives=directives,
        tool_overrides=dict(pick("tool_overrides", {}) or {}),
        auxiliary_overrides=dict(pick("auxiliary_overrides", {}) or {}),
        io=dict(pick("io", {}) or {}),
        created_at=int(existing.get("created_at") or now),
        updated_at=now,
    ).model_dump()


def _compose_agent_runtime(
    agent: dict[str, Any],
    store: ProfileStore,
) -> AgentResolvedRuntime:
    """Resolve an agent definition's profile + compose its instructions (pure).

    Reads the referenced saved profile from disk (``store.read_profile`` +
    ``normalise_profile_bundle``) and folds profile instructions, the agent's own
    instructions, and its enabled directives into one composed instruction block.
    Tools come from the resolved profile's scaffold set; auxiliaries from the
    profile's agent_settings. No live agent, no session_manager — agent
    *definitions* compose statically; the live agent is built from this later.
    """
    profile_id = str(agent.get("profile_id") or "").strip()
    if profile_id.startswith("current:"):
        raise NotImplementedError(
            "current: profile refs resolve through the Phase 6 execution seam"
        )
    raw_profile = store.read_profile(profile_id)
    if raw_profile is None:
        raise RuntimeError(f"profile not found: {profile_id}")
    profile_data = normalise_profile_bundle(profile_id, raw_profile, store.read_scaffold_profile)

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
        instruction_parts.append(
            "Agent directives:\n" + "\n".join(f"- {line}" for line in directive_lines)
        )
    composed_instructions = "\n\n".join(part for part in instruction_parts if part)
    composed_profile = dict(profile_data)
    composed_profile["instructions"] = composed_instructions
    composed_profile["source_profile_id"] = profile_id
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


# ---------------------------------------------------------------------------
# Service
# ---------------------------------------------------------------------------

class AgentsService(CommandService):
    """Saved-agent CRUD.  wire namespace: ``agents``."""

    name = "agents"

    def __init__(
        self,
        agents_root: Path | None = None,
        profile_store: ProfileStore | None = None,
    ) -> None:
        self._agents_root = agents_root or AGENTS_ROOT
        self._profile_store = profile_store or ProfileStore()

    # -- commands --

    @register_command
    async def list_agents(self, app_handle: "AppHandle") -> AgentListResult:
        """List saved agent definitions.  wire: agents.list_agents

        NOTE: The running-session overlay (agents with source='runtime') is
        DEFERRED — it requires session_manager / runtime_registry.
        """
        install_frontend_log_handler(app_handle)
        agents: list[AgentMeta] = []
        self._agents_root.mkdir(parents=True, exist_ok=True)
        for child in self._agents_root.iterdir():
            if not (child.is_file() and child.suffix == ".json"):
                continue
            data = _read_agent(self._agents_root, child.stem)
            if data is None:
                continue
            agents.append(_agent_to_meta(data))
        agents.sort(key=lambda a: -a.updated_at)
        return AgentListResult(agents=agents)

    @register_command
    async def get_agent(self, body: GetAgentArgs, app_handle: "AppHandle") -> AgentDefinition:
        """Return a saved agent definition.  wire: agents.get_agent"""
        install_frontend_log_handler(app_handle)
        data = _read_agent(self._agents_root, body.agent_id)
        if data is None:
            raise RuntimeError(f"agent not found: {body.agent_id}")
        return AgentDefinition.model_validate(data)

    @register_command
    async def resolve_agent(
        self, body: ResolveAgentArgs, app_handle: "AppHandle"
    ) -> AgentResolvedRuntime:
        """Compose an agent definition's full runtime (profile + instructions + tools).

        Resolves either a saved agent (``agent_id``) or a normalised ``draft`` to
        its referenced saved profile (read from disk), and composes the instruction
        block from profile + agent + enabled directives. Static composition: agent
        *definitions* resolve from disk; the live agent is built from this bundle
        later (the ``current:`` profile-ref path rides the Phase 6 execution seam
        and is refused here until it exists).  wire: agents.resolve_agent
        """
        install_frontend_log_handler(app_handle)
        if body.draft is not None:
            draft_id = str(body.draft.get("id") or body.agent_id or "draft")
            agent = _normalise_agent_definition(self._agents_root, draft_id, body.draft)
        elif body.agent_id:
            agent = _read_agent(self._agents_root, body.agent_id)
            if agent is None:
                raise RuntimeError(f"agent not found: {body.agent_id}")
        else:
            raise RuntimeError("resolve_agent requires agent_id or draft")
        return _compose_agent_runtime(agent, self._profile_store)

    @register_command
    async def save_agent(self, body: SaveAgentArgs, app_handle: "AppHandle") -> AgentMeta:
        """Persist an agent definition (create or update).  wire: agents.save_agent"""
        install_frontend_log_handler(app_handle)
        agent_id = _agent_slug(body.id or body.name)
        data = _normalise_agent_definition(self._agents_root, agent_id, body.model_dump())
        _write_agent(self._agents_root, agent_id, data)
        emit_change(app_handle, "agents_changed", {"id": agent_id})
        return _agent_to_meta(data)

    @register_command
    async def delete_agent(self, body: DeleteAgentArgs, app_handle: "AppHandle") -> bool:
        """Delete a saved agent definition.  wire: agents.delete_agent"""
        install_frontend_log_handler(app_handle)
        path = _agent_path(self._agents_root, body.agent_id)
        if not path.exists():
            return False
        path.unlink(missing_ok=True)
        emit_change(app_handle, "agents_changed", {"id": body.agent_id, "deleted": True})
        return True
