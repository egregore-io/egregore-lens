"""Context Explorer command registration."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

try:
    from pytauri import AppHandle
except (ImportError, RuntimeError):
    class AppHandle:  # type: ignore[no-redef]
        pass

from ..json_safety import to_jsonable
from ..schemas import (
    ContextExplorerSnapshotArgs,
    ResolveRewindTargetArgs,
    ResolveRewindTargetResult,
    RewindSnapshotMeta,
    RewindSnapshotsArgs,
    RewindSnapshotsResult,
    SessionScopedArgs,
)


def _agent_for_session(
    session_id: str | None,
    *,
    current_session_id: str | None,
    runtime_for_optional: Callable[[str | None], Any],
    get_agent: Callable[[], Any],
) -> tuple[Any | None, Any | None]:
    runtime = runtime_for_optional(session_id)
    agent = (
        runtime.agent
        if runtime is not None
        else (get_agent() if not session_id else None)
    )
    return agent, runtime


def register(
    commands: Any,
    *,
    logger: Any,
    sessions_root: Path,
    get_current_session_id: Callable[[], str | None],
    runtime_for_optional: Callable[[str | None], Any],
    get_agent: Callable[[], Any],
    auxiliary_branch_snapshot_from_session: Callable[[str], dict[str, Any]],
    context_explorer_snapshot_from_artifacts: Callable[..., dict[str, Any]],
    list_rewind_snapshots_from_artifacts: Callable[..., list[dict[str, Any]]],
    resolve_rewind_target_for_message_from_artifacts: Callable[..., dict[str, Any]],
    attach_raw_requests_to_context_debug: Callable[..., None] | None,
) -> None:
    @commands.command()
    async def get_context(body: SessionScopedArgs, app_handle: AppHandle) -> dict[str, Any]:
        session_id = body.session_id or get_current_session_id()
        runtime = runtime_for_optional(session_id)
        agent = runtime.agent if runtime is not None else (
            get_agent() if not session_id else None
        )
        if agent is None:
            return {"episode": 0, "scaffolds": [], "history": [], "active": None}
        return to_jsonable(agent.snapshot(include_file_tree=False))

    @commands.command()
    async def get_auxiliary_branch_transcript(
        body: SessionScopedArgs,
        app_handle: AppHandle,
    ) -> dict[str, Any]:
        """Return the Egregore-owned peer branch transcript for a Lens aux row."""
        session_id = body.session_id or get_current_session_id()
        if not session_id:
            return {
                "episode": 0,
                "scaffolds": [],
                "history": [],
                "active": None,
                "messages": [],
            }
        return to_jsonable(auxiliary_branch_snapshot_from_session(str(session_id)))

    @commands.command()
    async def get_context_explorer_snapshot(
        body: ContextExplorerSnapshotArgs,
        app_handle: AppHandle,
    ) -> dict[str, Any]:
        """Return a live or historical snapshot shaped for Context Explorer."""
        target_session_id = body.session_id or get_current_session_id()
        selector = body.selector
        selector_key = str(selector or "current")
        is_live_selector = selector_key in {"current", "live", "now"}
        agent, _runtime = _agent_for_session(
            target_session_id,
            current_session_id=get_current_session_id(),
            runtime_for_optional=runtime_for_optional,
            get_agent=get_agent,
        )
        if agent is None:
            logger.info(
                "[context-explorer] artifact-only snapshot session=%s selector=%r",
                target_session_id,
                selector,
            )
            return to_jsonable(context_explorer_snapshot_from_artifacts(
                target_session_id,
                selector,
                sessions_root=sessions_root,
            ))
        if target_session_id and not is_live_selector:
            logger.info(
                "[context-explorer] artifact-only historical snapshot session=%s selector=%r",
                target_session_id,
                selector,
            )
            return to_jsonable(context_explorer_snapshot_from_artifacts(
                target_session_id,
                selector,
                sessions_root=sessions_root,
            ))
        logger.debug(
            "[context-explorer] live runtime snapshot session=%s selector=%r",
            target_session_id,
            selector,
        )
        snapshot = agent.context_explorer_snapshot(selector)
        if target_session_id and attach_raw_requests_to_context_debug is not None:
            attach_raw_requests_to_context_debug(
                snapshot,
                session_id=target_session_id,
                selector=selector,
            )
        elif target_session_id:
            logger.warning(
                "[context-explorer] raw request attachment unavailable for session=%s",
                target_session_id,
            )
        return to_jsonable(snapshot)

    @commands.command()
    async def list_rewind_snapshots(
        body: RewindSnapshotsArgs,
        app_handle: AppHandle,
    ) -> RewindSnapshotsResult:
        """List history snapshots addressable by rewind_session."""
        target_session_id = body.session_id or get_current_session_id()
        agent, runtime = _agent_for_session(
            target_session_id,
            current_session_id=get_current_session_id(),
            runtime_for_optional=runtime_for_optional,
            get_agent=get_agent,
        )
        if agent is None or (target_session_id and not (runtime is not None and runtime.is_running)):
            return RewindSnapshotsResult(
                snapshots=[
                    RewindSnapshotMeta.model_validate(item)
                    for item in list_rewind_snapshots_from_artifacts(
                        target_session_id,
                        sessions_root=sessions_root,
                    )
                ],
            )
        return RewindSnapshotsResult(
            snapshots=[
                RewindSnapshotMeta.model_validate(item)
                for item in agent.rewind_snapshots()
            ],
        )

    @commands.command()
    async def resolve_rewind_target_for_message(
        body: ResolveRewindTargetArgs,
        app_handle: AppHandle,
    ) -> ResolveRewindTargetResult:
        """Resolve a PACT message_turn id to an addressable rewind target."""
        target_session_id = body.session_id or get_current_session_id()
        agent, runtime = _agent_for_session(
            target_session_id,
            current_session_id=get_current_session_id(),
            runtime_for_optional=runtime_for_optional,
            get_agent=get_agent,
        )
        if agent is None or (target_session_id and not (runtime is not None and runtime.is_running)):
            result = resolve_rewind_target_for_message_from_artifacts(
                target_session_id,
                body.message_id,
                mode=body.mode,
                sessions_root=sessions_root,
            )
        else:
            result = agent.resolve_rewind_target_for_message(body.message_id, mode=body.mode)
        result.setdefault("mode", "at" if body.mode == "at" else "before")
        result.setdefault("message_id", body.message_id)
        result.setdefault("message_turn_ids", [])
        result.setdefault("snapshot_count", 0)
        result.setdefault("message_is_latest_in_first_snapshot", False)
        return ResolveRewindTargetResult.model_validate(result)
