"""Context-explorer domain — live/historical context snapshots + rewind.

Each command prefers the **live agent** (when a session runtime is running) and falls
back to the **artifact** reader otherwise. Until Phase 6 wires the runtime registry +
draft agent, there is no live agent → these run purely off artifacts (the pact on disk).

Reshaped from ``commands/context_explorer.py``: injected deps become real imports
(`_runtime_for_optional`, the `*_from_artifacts` readers); `get_current_session_id`
→ `self.store["current_session_id"]`. The `aux` transcript command (needs the sessions
shard's `auxiliary_branch_snapshot_from_session`) lands in Phase 6.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from lens.appspace import SESSIONS_ROOT
from lens.context_artifact_reader import (
    context_explorer_snapshot_from_artifacts,
    list_rewind_snapshots_from_artifacts,
    resolve_rewind_target_for_message_from_artifacts,
)
from lens.json_safety import to_jsonable
from lens.runtime.command import CommandService, register_command
from lens.runtime_registry import _runtime_for_optional
from lens.schemas import (
    ContextExplorerSnapshotArgs,
    ResolveRewindTargetArgs,
    ResolveRewindTargetResult,
    RewindSnapshotMeta,
    RewindSnapshotsArgs,
    RewindSnapshotsResult,
    SessionScopedArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class ContextExplorerService(CommandService):
    name = "context"

    def _session_id(self, body_session_id: str | None) -> str | None:
        return body_session_id or self.store.get("current_session_id")

    def _runtime_and_agent(self, session_id: str | None) -> tuple[Any | None, Any | None]:
        # Phase 6 populates the runtime registry + a draft agent; until then -> (None, None)
        # and every command takes the artifact path.
        runtime = _runtime_for_optional(session_id)
        agent = runtime.agent if runtime is not None else None
        return runtime, agent

    @register_command
    async def snapshot(self, body: ContextExplorerSnapshotArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """Live or historical snapshot shaped for Context Explorer.  wire: context.snapshot"""
        sid = self._session_id(body.session_id)
        _runtime, agent = self._runtime_and_agent(sid)
        selector = body.selector
        is_live = str(selector or "current") in {"current", "live", "now"}
        if agent is None or (sid and not is_live):
            return to_jsonable(context_explorer_snapshot_from_artifacts(sid, selector, sessions_root=SESSIONS_ROOT))
        return to_jsonable(agent.context_explorer_snapshot(selector))

    @register_command
    async def rewinds(self, body: RewindSnapshotsArgs, app_handle: "AppHandle") -> RewindSnapshotsResult:
        """History snapshots addressable by rewind.  wire: context.rewinds"""
        sid = self._session_id(body.session_id)
        runtime, agent = self._runtime_and_agent(sid)
        if agent is None or (sid and not (runtime is not None and runtime.is_running)):
            items = list_rewind_snapshots_from_artifacts(sid, sessions_root=SESSIONS_ROOT)
        else:
            items = agent.rewind_snapshots()
        return RewindSnapshotsResult(snapshots=[RewindSnapshotMeta.model_validate(i) for i in items])

    @register_command
    async def resolve_rewind(self, body: ResolveRewindTargetArgs, app_handle: "AppHandle") -> ResolveRewindTargetResult:
        """Resolve a PACT message-turn id to a rewind target.  wire: context.resolve_rewind"""
        sid = self._session_id(body.session_id)
        runtime, agent = self._runtime_and_agent(sid)
        if agent is None or (sid and not (runtime is not None and runtime.is_running)):
            result = resolve_rewind_target_for_message_from_artifacts(
                sid, body.message_id, mode=body.mode, sessions_root=SESSIONS_ROOT
            )
        else:
            result = agent.resolve_rewind_target_for_message(body.message_id, mode=body.mode)
        result.setdefault("mode", "at" if body.mode == "at" else "before")
        result.setdefault("message_id", body.message_id)
        result.setdefault("message_turn_ids", [])
        result.setdefault("snapshot_count", 0)
        result.setdefault("message_is_latest_in_first_snapshot", False)
        return ResolveRewindTargetResult.model_validate(result)

    @register_command
    async def live(self, body: SessionScopedArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """Live agent context snapshot (empty until a runtime is running).  wire: context.live"""
        _runtime, agent = self._runtime_and_agent(self._session_id(body.session_id))
        if agent is None:
            return {"episode": 0, "scaffolds": [], "history": [], "active": None}
        return to_jsonable(agent.snapshot(include_file_tree=False))
