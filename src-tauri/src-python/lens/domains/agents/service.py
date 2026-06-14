"""Saved-agent persistence domain.

Filesystem CRUD for agent definitions (JSON files under AGENTS_ROOT).

DEFERRED (runtime coupling — not built here):
  - resolve_agent: calls _resolve_agent_profile_reference which hits
    session_manager().current_session_id for "current:*" profile ids.
    File: _src-tauri/src-python/lens/bridge_parts/agents.py, line 153.
  - start_agent_test_run: mints sessions, touches runtime_registry
    (_runtime_for), SESSION_UI_CACHE, session_runner.send_message.
    File: _src-tauri/src-python/lens/bridge_parts/agents.py, line 387.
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
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    AgentDefinition,
    AgentListResult,
    AgentMeta,
    DeleteAgentArgs,
    GetAgentArgs,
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


# ---------------------------------------------------------------------------
# Service
# ---------------------------------------------------------------------------

class AgentsService(CommandService):
    """Saved-agent CRUD.  wire namespace: ``agents``."""

    name = "agents"

    def __init__(self, agents_root: Path | None = None) -> None:
        self._agents_root = agents_root or AGENTS_ROOT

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
