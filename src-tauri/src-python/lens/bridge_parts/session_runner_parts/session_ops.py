from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import time
from typing import Any, TYPE_CHECKING

from lens.appspace import SESSIONS_ROOT
from lens.bridge_events import (
    emit_change as _emit_change,
    emit_frontend_event as _emit_frontend_event,
)
from lens.bridge_runtime_cache import (
    _cache_touch,
    _hydration_cache,
    _make_runtime_event,
    _stopped_task_ids,
)
from lens.session_manager import session_manager
from lens.bridge_stores import SESSION_EVENT_STORE, SESSION_UI_CACHE
from lens.event_store import is_persistable_event_kind
from lens.runtime_registry import _runtime_for, _runtime_for_optional
from lens.schemas import (
    AppendSessionEventArgs,
    GetSessionUiHydrationArgs,
    InjectMessageArgs,
    InjectMessageResult,
    InvokeScaffoldArgs,
    InvokeScaffoldResult,
    ListSessionEventsArgs,
    ListSessionToolTimelineEventsArgs,
    LoadSessionArgs,
    ReplaceUiRowsArgs,
    RespondControlArgs,
    RewindSessionArgs,
    RewindSessionResult,
    ScaffoldStateArgs,
    ScaffoldStateMetadata,
    ScaffoldStateRecord,
    ScaffoldStateResult,
    ScaffoldStatesResult,
    SendArgs,
    SessionEventsResult,
    SessionScopedArgs,
    SessionToolInfo,
    SessionToolsResult,
    SessionUiHydrationResult,
    StopSendArgs,
    StopSendResult,
    UpsertSessionUiStateArgs,
    UpsertSurfaceStateArgs,
    UpsertUiRowArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _bridge_host() -> Any:
    from lens import bridge

    return bridge


def _session_helpers() -> Any:
    from lens.bridge_parts import sessions

    return sessions


def _profile_helpers() -> Any:
    from lens.bridge_parts import profiles

    return profiles


def _session_runner_helpers() -> Any:
    from lens.bridge_parts import session_runner

    return session_runner


def _draft_agent_value() -> Any | None:
    return getattr(_bridge_host(), "_draft_agent", None)


def _set_draft_agent(value: Any | None) -> None:
    setattr(_bridge_host(), "_draft_agent", value)


def _active_send_task_value() -> Any | None:
    return getattr(_bridge_host(), "_active_send_task", None)


def _set_active_send_task(value: Any | None) -> None:
    setattr(_bridge_host(), "_active_send_task", value)


def _active_send_task_id_value() -> str | None:
    value = getattr(_bridge_host(), "_active_send_task_id", None)
    return value if isinstance(value, str) else None


def _set_active_send_task_id(value: str | None) -> None:
    setattr(_bridge_host(), "_active_send_task_id", value)


def _bridge_bind_current_runtime(session_id: str | None) -> None:
    _bridge_host()._bind_current_runtime(session_id)


def _active_profile_id_value() -> str | None:
    value = getattr(_profile_helpers(), "_active_profile_id", None)
    return value if isinstance(value, str) else None


async def _load_session(body: LoadSessionArgs, app_handle: AppHandle) -> Any:
    return await _session_helpers().load_session(body, app_handle)


async def _send_message(body: SendArgs, app_handle: AppHandle) -> Any:
    return await _session_runner_helpers().send_message(body, app_handle)


def _cancel_agent_context(agent: Any, *, reason: str, source: str) -> Any:
    return _session_runner_helpers()._cancel_agent_context(
        agent,
        reason=reason,
        source=source,
    )


def _profile_bundle_for_execution(session_id: str | None = None) -> tuple[str, dict[str, Any]]:
    return _profile_helpers()._profile_bundle_for_execution(session_id)


def _session_profile_id(session_id: str | None) -> str | None:
    return _profile_helpers()._session_profile_id(session_id)


def _write_session_profile_snapshot(
    session_id: str,
    profile_id: str,
    profile_data: dict[str, Any],
) -> None:
    return _profile_helpers()._write_session_profile_snapshot(
        session_id,
        profile_id,
        profile_data,
    )


def _maybe_auto_generate_session_title_and_emit(
    session_id: str,
    agent: Any,
    app_handle: AppHandle,
) -> Any:
    return _session_helpers()._maybe_auto_generate_session_title_and_emit(
        session_id,
        agent,
        app_handle,
    )


def _maybe_index_project_doc_file_write(**kwargs: Any) -> Any:
    return _session_helpers()._maybe_index_project_doc_file_write(**kwargs)


def _read_session_meta(session_dir: Any) -> dict[str, Any] | None:
    return _session_helpers()._read_session_meta(session_dir)


def _read_session_ui(session_id: str) -> dict[str, Any] | None:
    return _session_helpers()._read_session_ui(session_id)


def _session_display_title(
    session_id: str,
    meta: dict[str, Any],
    ui_state: dict[str, Any] | None,
) -> str:
    return _session_helpers()._session_display_title(session_id, meta, ui_state)


def _set_session_project(session_id: str, project_id: str, title: str | None = None) -> Any:
    return _session_helpers()._set_session_project(session_id, project_id, title)


def _write_session_ui_title(session_id: str, title: str, source: str) -> None:
    return _session_helpers()._write_session_ui_title(session_id, title, source)


async def stop_send(body: StopSendArgs, app_handle: AppHandle) -> StopSendResult:
    """Cancel the in-flight send_message task.

    "Stop" means *abandon the turn entirely* — the user no longer
    wants the agent to keep working. Mid-turn steering ("Send Now",
    "Send when done") goes through `inject_message` instead.

    Two-tier abandonment, in order:

    1. **Substrate path** — call `Context.cancel(reason='user_stop')`.
       Fires CONTEXT_BEFORE/AFTER_CHANGE hooks so scaffolds can react
       (capture state, even veto) and the hop loop sees `is_cancelled`
       between hops, exiting cleanly without starting another hop.

    2. **Mechanical fallback** — `task.cancel()`. Raises
       `asyncio.CancelledError` mid-anywhere; less graceful but
       guarantees the task stops if the substrate cancel didn't catch
       a code path in time.

    Surfaces to the frontend as `turn_complete{status: stopped}`.
    """
    session_id = body.session_id or session_manager().current_session_id
    runtime = _runtime_for_optional(session_id)
    lens_task = getattr(runtime, "lens_task", None) if runtime is not None else (
        _active_send_task_value() if session_id is None else None
    )
    lens_tid = getattr(runtime, "lens_task_id", None) if runtime is not None else (
        _active_send_task_id_value() if session_id is None else None
    )
    runner_task = runtime.active_task if runtime is not None else None
    runner_tid = runtime.active_task_id if runtime is not None else None
    tid = lens_tid or runner_tid
    if (
        (lens_task is None or lens_task.done())
        and (runner_task is None or runner_task.done())
    ):
        return StopSendResult(stopped=False, task_id=tid)

    if tid:
        _stopped_task_ids.add(tid)
        if runtime is not None:
            runtime.stopped_task_ids.add(tid)
    if runner_tid and runner_tid != tid:
        _stopped_task_ids.add(runner_tid)
        if runtime is not None:
            runtime.stopped_task_ids.add(runner_tid)
    if body.discard_started_turn and session_id and tid:
        try:
            deleted = SESSION_EVENT_STORE.delete_turn(str(session_id), str(tid))
            logger.info(
                "[lens-io] stop_send: discarded abandoned turn events session=%s task=%s deleted=%d",
                session_id,
                tid[:8],
                deleted,
            )
        except Exception:
            logger.exception(
                "[lens-io] stop_send: failed to discard abandoned turn events session=%s task=%s",
                session_id,
                tid[:8],
            )

    runner = runtime.runner if runtime is not None else None
    agent = runtime.agent if runtime is not None else (
        _draft_agent_value() if session_id is None else None
    )
    if agent is not None:
        try:
            cancelled = _cancel_agent_context(
                agent,
                reason="user_stop",
                source="lens.stop_send",
            )
            logger.info(
                "[lens-io] stop_send: Context.cancel returned %s (task=%s)",
                cancelled, (tid or "?")[:8],
            )
        except Exception:
            logger.exception("[lens-io] stop_send: Context.cancel raised — falling back to task.cancel only")

    if lens_task is not None and not lens_task.done():
        lens_task.cancel()
    if runner_task is not None and runner_task is not lens_task and not runner_task.done():
        runner_task.cancel()
    if runner is not None and hasattr(runner, "cancel"):
        async def _finish_runner_cancel() -> None:
            try:
                await runner.cancel()
                logger.info(
                    "[lens-io] stop_send: SessionRunner.cancel completed (task=%s)",
                    (tid or "?")[:8],
                )
            except Exception:
                logger.exception("[lens-io] stop_send: SessionRunner.cancel raised after task.cancel")

        asyncio.create_task(
            _finish_runner_cancel(),
            name=f"lens-stop-runner-cancel:{(tid or '?')[:8]}",
        )
    if runtime is not None:
        runtime.active_task = None
        runtime.active_task_id = None
        runtime.active_turn_id = None
        clear_lens_task_state = getattr(runtime, "clear_lens_task_state", None)
        if callable(clear_lens_task_state):
            clear_lens_task_state(tid)
        # A cancelled Context stays cancelled. Do not let the next turn reuse
        # the same in-memory agent while a late provider response may still
        # unwind inside the abandoned task. The next send hydrates a fresh
        # runtime from the last durable session state.
        runtime.agent = None
        runtime.hydration_state = "cold"
    if session_id is not None:
        _hydration_cache.pop(session_id, None)
    else:
        _set_draft_agent(None)
    if _active_send_task_id_value() == tid:
        _set_active_send_task(None)
        _set_active_send_task_id(None)
    if session_id is not None:
        _emit_change(app_handle, "sessions_changed", {
            "id": session_id,
            "running": False,
            "task_id": tid,
            "reason": "stopped",
        })
    try:
        _emit_frontend_event(
            app_handle,
            "turn_complete",
            json.dumps(
                _make_runtime_event(
                    runtime,
                    "turn_complete",
                    {"task_id": tid, "status": "stopped"},
                    task_id=tid,
                )
            ),
        )
    except Exception:
        logger.exception("emit('turn_complete' stopped immediate) failed")
    logger.info("[lens-io] stop_send: task.cancel() task=%s", (tid or "?")[:8])
    return StopSendResult(stopped=True, task_id=tid)


async def inject_message(
    body: InjectMessageArgs, app_handle: AppHandle
) -> InjectMessageResult:
    """Queue a user message through the same session lane as send_message."""
    session_id = body.session_id or session_manager().current_session_id
    runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else (
        _draft_agent_value() if session_id is None else None
    )
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")

    task = runtime.active_task if runtime is not None else (
        _active_send_task_value() if session_id is None else None
    )
    in_flight = task is not None and not task.done()
    text = (body.text or "").strip()
    priority = body.priority if body.priority in ("now", "later") else "later"

    if not text:
        return InjectMessageResult(queued=False, in_flight=in_flight, priority=priority)

    # "now" is visible in chat immediately. "later" is accepted into the
    # runner queue without drawing an immediate user bubble; the queued-mode UI
    # owns that affordance.
    await _send_message(
        SendArgs(
            content=text,
            mode=None,
            session_id=session_id,
            render_user_message=(priority == "now"),
            queue_priority=("interrupt" if priority == "now" else "after_current"),
            queue_source="user",
            queue_kind=("interrupt" if priority == "now" else "queued"),
        ),
        app_handle,
    )

    logger.info(
        "[lens-io] inject_message queued: priority=%s in_flight=%s len=%d",
        priority, in_flight, len(text),
    )
    return InjectMessageResult(queued=True, in_flight=in_flight, priority=priority)


async def rewind_session(
    body: RewindSessionArgs, app_handle: AppHandle
) -> RewindSessionResult:
    """Fork the current session to a historical snapshot.

    context_only=True keeps external substrates frozen. context_only=False
    asks supported scaffolds (currently file_manager) to materialize their
    state unless explicitly frozen via freeze_components.
    """
    parent_session_id = body.session_id or session_manager().current_session_id
    logger.info(
        "[branch] rewind_session request parent=%s target=%r requested_fork=%s context_only=%r freeze=%r materialize=%r",
        parent_session_id,
        body.target,
        body.fork_session_id,
        body.context_only,
        body.freeze_components,
        body.materialize_components,
    )
    runtime = _runtime_for_optional(parent_session_id)
    agent = runtime.agent if runtime is not None else None
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent or load_session first")
    if runtime is not None and runtime.is_running:
        raise RuntimeError("cannot rewind a session while a turn is running")

    record = agent.rewind_to(
        body.target,
        context_only=body.context_only,
        freeze_components=body.freeze_components,
        materialize_components=body.materialize_components,
        reason=body.reason,
        actor="user",
        fork_session_id=body.fork_session_id,
    )
    fork_session_id = record.get("fork_session_id")
    if not isinstance(fork_session_id, str) or not fork_session_id:
        raise RuntimeError("rewind did not produce a fork session id")
    logger.info(
        "[branch] rewind_session record parent=%s fork=%s target_snapshot=%s from_snapshot=%s",
        parent_session_id,
        fork_session_id,
        record.get("target_snapshot_id"),
        record.get("from_snapshot_id"),
    )

    if runtime is not None and parent_session_id != fork_session_id:
        runtime.agent = None
        runtime.hydration_state = "ready"
        logger.info("[branch] detached parent runtime parent=%s fork=%s", parent_session_id, fork_session_id)

    parent_profile_id = (
        runtime.profile_id if runtime is not None and runtime.profile_id
        else _session_profile_id(parent_session_id)
        or _active_profile_id_value()
    )
    parent_profile_bundle = _profile_bundle_for_execution(parent_session_id)[1]

    fork_runtime = _runtime_for(fork_session_id)
    fork_runtime.agent = agent
    fork_runtime.profile_id = parent_profile_id
    fork_runtime.hydration_state = "ready"
    fork_runtime.active_task = None
    fork_runtime.active_task_id = None
    _bridge_bind_current_runtime(fork_session_id)
    _cache_touch(fork_session_id, agent)

    title = None
    parent_project_id = None
    if parent_session_id:
        parent_meta = _read_session_meta(SESSIONS_ROOT / parent_session_id) or {}
        parent_ui = _read_session_ui(parent_session_id)
        parent_title = _session_display_title(parent_session_id, parent_meta, parent_ui)
        title = f"Branch of {parent_title}"
        parent_project_id = parent_ui.get("project_id") if parent_ui else None

    agent.save_session(SESSIONS_ROOT / fork_session_id, title=title)
    fork_meta_path = SESSIONS_ROOT / fork_session_id / "meta.json"
    try:
        fork_meta = _read_session_meta(SESSIONS_ROOT / fork_session_id) or {}
        existing_fork_ref = (
            dict(fork_meta.get("fork_ref"))
            if isinstance(fork_meta.get("fork_ref"), dict)
            else {}
        )
        branch_kind = str(fork_meta.get("branch_kind") or "worker")
        reason = str(body.reason or "")
        ref_kind = str(existing_fork_ref.get("kind") or "")
        if not ref_kind:
            lowered_reason = reason.lower()
            if "edit rerun" in lowered_reason:
                ref_kind = "edit_rerun"
            elif "undo" in lowered_reason:
                ref_kind = "undo"
            else:
                ref_kind = "manual_fork"
        fork_meta["parent_id"] = parent_session_id
        fork_meta["branch_kind"] = branch_kind
        fork_meta["fork_ref"] = {
            **existing_fork_ref,
            "kind": ref_kind,
            "reason": body.reason or existing_fork_ref.get("reason"),
            "target": body.target,
            "target_trace_id": record.get("target_trace_id"),
            "from_trace_id": record.get("from_trace_id"),
        }
        fork_meta["updated_at"] = int(time.time() * 1000)
        fork_meta_path.write_text(json.dumps(fork_meta, indent=2))
        logger.info(
            "[branch] stamped fork meta fork=%s parent_id=%s path=%s",
            fork_session_id,
            parent_session_id,
            fork_meta_path,
        )
    except Exception:
        logger.exception("[rewind] failed to stamp parent_id for fork %s", fork_session_id)
    _write_session_profile_snapshot(fork_session_id, parent_profile_id, parent_profile_bundle)
    if title:
        _write_session_ui_title(fork_session_id, title, "manual")
    if parent_project_id:
        _set_session_project(fork_session_id, str(parent_project_id), title)
    _emit_change(app_handle, "sessions_changed", {
        "id": fork_session_id,
        "forked": True,
        "parent_session_id": parent_session_id,
    })
    logger.info("[branch] emitted sessions_changed fork=%s parent=%s", fork_session_id, parent_session_id)
    if parent_session_id and parent_session_id != fork_session_id:
        _emit_change(app_handle, "sessions_changed", {
            "id": parent_session_id,
            "fork_parent": True,
        })
        logger.info("[branch] emitted parent sessions_changed parent=%s", parent_session_id)

    snapshot = agent.snapshot(include_file_tree=False)
    logger.info(
        "[branch] rewind_session complete fork=%s messages=%s scaffolds=%s",
        fork_session_id,
        len(snapshot.get("messages") or []),
        len(snapshot.get("scaffolds") or []),
    )
    return RewindSessionResult(
        record=record,
        snapshot=snapshot,
        session_id=fork_session_id,
        parent_session_id=parent_session_id,
        fork_session_id=fork_session_id,
    )


def _append_ui_event(event: dict[str, Any]) -> dict[str, Any] | None:
    """Persist a normalized UI event.

    Event storage should never make an otherwise-valid turn fail.
    """
    try:
        stored = SESSION_EVENT_STORE.append(
            session_id=str(event["session_id"]),
            kind=str(event["kind"]),
            payload=event.get("payload") if isinstance(event.get("payload"), dict) else {},
            event_id=event.get("event_id"),
            turn_id=event.get("turn_id"),
            cycle_id=event.get("cycle_id"),
            timestamp_ms=event.get("timestamp_ms"),
        )
        return stored.to_dict()
    except Exception:
        logger.exception("[event-store] append failed: %s", event.get("kind"))
        return None


def _compact_auxiliary_event_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Keep auxiliary events durable without persisting reconstructed prompts.

    These rows are a live status affordance. PACT/bus projections remain the
    canonical source for auxiliary transcript, tool rows, and context replay.
    """

    keep_keys = {
        "trigger_id",
        "phase",
        "stage",
        "kind",
        "reason",
        "auxiliary_kind",
        "auxiliary_id",
        "aux_kind",
        "peer_kind",
        "branch_id",
        "target_branch_id",
        "auxiliary_session_id",
        "auxiliary_branch_id",
        "internal_agent_id",
        "branch_kind",
        "run_id",
        "event_ids",
        "hop",
        "tool_count",
        "tool_name",
        "tool_call_id",
        "status",
        "provider",
        "model",
        "mode",
        "prompt_chars",
        "response_type",
        "notes",
        "goals",
        "memories",
        "interventions",
        "scaffold_mutations",
        "auxiliary_calls",
        "duration_ms",
        "timestamp_ms",
        "error",
    }
    compact: dict[str, Any] = {}
    compact["projection_authority"] = "transient_live_status"
    for key in keep_keys:
        if key in payload:
            compact[key] = _small_event_value(payload.get(key))
    result = payload.get("result")
    if isinstance(result, dict):
        compact["result"] = {
            key: _small_event_value(result.get(key))
            for key in (
                "applied_interventions",
                "cleared_tool_calls",
                "cleared_notifications",
                "blocked",
                "auxiliary_session_id",
                "auxiliary_branch_id",
                "target_branch_id",
                "summary",
                "duration_ms",
            )
            if key in result
        }
    return compact


def _small_event_value(value: Any) -> Any:
    if isinstance(value, str):
        return value if len(value) <= 4000 else value[:4000] + f"… ({len(value)} chars)"
    if isinstance(value, list):
        return [_small_event_value(item) for item in value[:200]]
    if isinstance(value, dict):
        return {
            str(key): _small_event_value(item)
            for key, item in list(value.items())[:80]
        }
    return value


def _record_and_emit_ui_event(app_handle: AppHandle, event: dict[str, Any]) -> None:
    if is_persistable_event_kind(str(event.get("kind") or "")):
        frontend_event = _append_ui_event(event)
        if frontend_event is None:
            return
    else:
        frontend_event = dict(event)
    try:
        _emit_frontend_event(app_handle, "session_event", frontend_event)
    except Exception:
        logger.exception("emit('session_event') failed")


async def append_session_event(
    body: AppendSessionEventArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    stored = SESSION_EVENT_STORE.append(
        session_id=body.session_id,
        kind=body.kind,
        payload=body.payload,
        event_id=body.event_id,
        turn_id=body.turn_id,
        cycle_id=body.cycle_id,
        timestamp_ms=body.timestamp_ms,
    )
    return stored.to_dict()


async def list_session_events(
    body: ListSessionEventsArgs,
    app_handle: AppHandle,
) -> SessionEventsResult:
    events = SESSION_EVENT_STORE.list_after(
        body.session_id,
        after_seq=body.after_seq,
        limit=body.limit,
    )
    return SessionEventsResult(events=[event.to_dict() for event in events])


async def list_session_tool_timeline_events(
    body: ListSessionToolTimelineEventsArgs,
    app_handle: AppHandle,
) -> SessionEventsResult:
    from lens.protocol import CHAT_TIMELINE_EVENT_KINDS

    events = SESSION_EVENT_STORE.list_kinds_after(
        body.session_id,
        list(CHAT_TIMELINE_EVENT_KINDS),
        after_seq=body.after_seq,
        limit=body.limit,
    )
    return SessionEventsResult(events=[event.to_dict() for event in events])


async def upsert_session_ui_state(
    body: UpsertSessionUiStateArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return SESSION_UI_CACHE.upsert_state(
        body.session_id,
        active_surface=body.active_surface,
        maximized_surface=body.maximized_surface,
        layout=body.layout,
        counters=body.counters,
        selection=body.selection,
        payload=body.payload,
    )


async def upsert_session_surface_state(
    body: UpsertSurfaceStateArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return SESSION_UI_CACHE.upsert_surface_state(
        body.session_id,
        body.surface,
        state=body.state,
        viewport=body.viewport,
    )


async def upsert_session_ui_row(
    body: UpsertUiRowArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return {
        "row_id": body.row_id,
        "session_id": body.session_id,
        "surface": body.surface,
        "seq": body.seq,
        "kind": body.kind,
        "payload": body.payload,
        "event_start_id": body.event_start_id,
        "event_end_id": body.event_end_id,
        "created_at_ms": 0,
        "updated_at_ms": 0,
        "ignored": True,
        "reason": "Pact stream is the row source of truth",
    }


async def replace_session_ui_rows(
    body: ReplaceUiRowsArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    return {"rows": []}


async def get_session_ui_hydration(
    body: GetSessionUiHydrationArgs,
    app_handle: AppHandle,
) -> SessionUiHydrationResult:
    surfaces: dict[str, dict[str, Any]] = {}
    rows: dict[str, list[dict[str, Any]]] = {}
    for window in body.windows:
        surface_state = SESSION_UI_CACHE.get_surface_state(
            body.session_id,
            window.surface,
        )
        viewport = (
            surface_state.get("viewport", {})
            if isinstance(surface_state, dict)
            else {}
        )
        anchor_row_id = (
            window.anchor_row_id
            or viewport.get("anchorRowId")
            or viewport.get("anchor_row_id")
        )
        anchor_seq = (
            window.anchor_seq
            if window.anchor_seq is not None
            else viewport.get("anchorSeq")
            or viewport.get("anchor_seq")
        )
        stick_to_end = bool(
            window.stick_to_end
            or viewport.get("stickToEnd")
            or viewport.get("stick_to_end")
        )
        if surface_state is not None:
            surfaces[window.surface] = surface_state
        if window.surface == "chat":
            logger.info(
                "[session-ui] streaming canonical chat rows from PACT for %s",
                body.session_id,
            )
            from lens.context_artifact_reader import pact_stream_from_artifacts

            stream = pact_stream_from_artifacts(
                body.session_id,
                sessions_root=SESSIONS_ROOT,
                mode="activity_surface",
                anchor_row_id=anchor_row_id if isinstance(anchor_row_id, str) else None,
                anchor_seq=int(anchor_seq) if anchor_seq is not None else None,
                direction="before" if stick_to_end else "around",
                limit=max(int(window.before or 80), int(window.after or 80), 80),
            )
            stream_rows = stream.get("rows") if isinstance(stream, dict) else []
            rows[window.surface] = [
                row for row in stream_rows if isinstance(row, dict)
            ] if isinstance(stream_rows, list) else []
            continue
        surface_rows = [
            row.to_dict()
            for row in SESSION_UI_CACHE.row_window(
                body.session_id,
                window.surface,
                anchor_row_id=anchor_row_id if isinstance(anchor_row_id, str) else None,
                anchor_seq=int(anchor_seq) if anchor_seq is not None else None,
                stick_to_end=stick_to_end,
                before=window.before,
                after=window.after,
            )
        ]
        rows[window.surface] = surface_rows
    state = SESSION_UI_CACHE.get_state(body.session_id)
    return SessionUiHydrationResult(
        state=state,
        surfaces=surfaces,
        rows=rows,
    )


async def get_messages(body: SessionScopedArgs, app_handle: AppHandle) -> list[dict[str, Any]]:
    """Return the chat stream rebuilt from the agent's ProviderThread.

    Used by the frontend after load_session to repopulate ChatPane —
    Lens's local `items` React state isn't persisted, so on restore we
    rebuild it from the canonical message thread that was just restored
    into the agent.
    """
    session_id = body.session_id or session_manager().current_session_id
    runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else (
        _draft_agent_value() if session_id is None else None
    )
    if agent is None:
        return []
    return agent.chat_messages()


def _scaffold_appspace_for_runtime(runtime: Any | None) -> str:
    agent = runtime.agent if runtime is not None else None
    inner = getattr(agent, "_agent", agent)
    session = getattr(inner, "_session", None)
    appspace_name = getattr(session, "appspace_name", None)
    if isinstance(appspace_name, str) and appspace_name:
        return appspace_name
    try:
        from egregore import appspace as _appspace

        return str(_appspace.current.name)
    except Exception:
        return "egregore"


import dataclasses

_task_control_bus_unsubscribers: dict[str, Any] = {}
_aux_lane_bus_unsubscribers: dict[str, Any] = {}


def _fact_payload_dict(event: Any) -> dict[str, Any]:
    payload = getattr(event, "payload", None)
    if payload is None:
        payload = event
    if dataclasses.is_dataclass(payload) and not isinstance(payload, type):
        try:
            payload = dataclasses.asdict(payload)
        except Exception:
            return {}
    return dict(payload) if isinstance(payload, dict) else {}


def _ensure_aux_lane_bus_bridge(app_handle: AppHandle, appspace_name: str) -> None:
    """Forward auxiliary lane turn facts into the normal session_event pipe."""

    if appspace_name in _aux_lane_bus_unsubscribers:
        return
    try:
        from egregore.core.appspace.bus import resolve_bus

        bus = resolve_bus(appspace_name)
    except Exception:
        logger.debug("aux lane bus bridge setup failed", exc_info=True)
        return

    import lens.protocol as protocol
    from lens.ui_events import assistant_message_event, make_ui_event

    turn_fact_phases = {
        protocol.SESSION_TURN_QUEUED_FACT: "queued",
        protocol.SESSION_TURN_STARTED_FACT: "started",
        protocol.SESSION_TURN_COMPLETED_FACT: "completed",
        protocol.SESSION_TURN_ERRORED_FACT: "errored",
        protocol.SESSION_TURN_CANCELLED_FACT: "cancelled",
    }

    def _handle_fact(event: Any) -> None:
        kind = getattr(event, "kind", None)
        phase = turn_fact_phases.get(kind)
        if phase is None:
            return
        payload = _fact_payload_dict(event)
        raw_metadata = payload.get("metadata")
        metadata = raw_metadata if isinstance(raw_metadata, dict) else {}
        lane_id = payload.get("lane_id") or metadata.get("lane_id")
        if lane_id is None:
            return
        agent_id = payload.get("agent_id") or metadata.get("agent_id")
        if agent_id is None:
            return
        session_id = (
            payload.get("session_id")
            or protocol.fact_session_id(event)
            or metadata.get("session_id")
        )
        if not session_id:
            return
        turn_id = payload.get("turn_id") or getattr(event, "turn_id", None) or metadata.get("turn_id")
        lane_payload = {
            **payload,
            "kind": kind,
            "phase": phase,
            "lane_id": str(lane_id),
            "agent_id": str(agent_id),
            "session_id": str(session_id),
        }
        try:
            _record_and_emit_ui_event(
                app_handle,
                make_ui_event(
                    session_id=str(session_id),
                    kind=protocol.AUX_LANE_TURN,
                    turn_id=str(turn_id) if turn_id else None,
                    payload=lane_payload,
                ),
            )
            content = payload.get("content")
            if phase == "completed" and isinstance(content, str) and content.strip():
                _record_and_emit_ui_event(
                    app_handle,
                    assistant_message_event(
                        str(session_id),
                        {
                            "id": f"aux:{lane_id}:{turn_id or payload.get('queue_item_id') or kind}",
                            "role": "assistant",
                            "content": content,
                            "timestamp": int(time.time() * 1000),
                            "metadata": lane_payload,
                            "chatKind": "auxiliary_chat",
                            "auxiliarySurface": str(lane_id),
                        },
                        turn_id=str(turn_id) if turn_id else None,
                    ),
                )
        except Exception:
            logger.debug("aux lane event forward failed", exc_info=True)

    try:
        _aux_lane_bus_unsubscribers[appspace_name] = bus.subscribe(_handle_fact)
    except Exception:
        logger.debug("aux lane bus subscription failed", exc_info=True)


def _ensure_task_control_bus_bridge(app_handle: AppHandle, appspace_name: str) -> None:
    """Forward task-control bus facts to the frontend channels.

    See internal/plans (egregore-v2): 2026-06-10-lens-task-control-integration.
    control.* facts carry no session id yet (upstream gap) — forwarded with
    whatever identity the payload offers; tool.task.* facts carry session_id.
    Handlers run on egregore's loop AND reader threads: forward only, never
    touch UI/runtime state here.
    """

    if appspace_name in _task_control_bus_unsubscribers:
        return
    try:
        from egregore.core.appspace.bus import resolve_bus

        bus = resolve_bus(appspace_name)
    except Exception:
        logger.debug("task-control bus bridge setup failed", exc_info=True)
        return

    import lens.protocol as protocol

    channels = {
        protocol.CONTROL_REQUEST_FACT: protocol.CONTROL_REQUEST_CHANNEL,
        protocol.CONTROL_RESOLVED_FACT: protocol.CONTROL_RESOLVED_CHANNEL,
        protocol.TOOL_TASK_OUTPUT_FACT: protocol.TASK_OUTPUT_CHANNEL,
        **{
            kind: protocol.TASK_LIFECYCLE_CHANNEL
            for kind in protocol.TOOL_TASK_LIFECYCLE_FACTS
        },
    }

    def _handle_fact(event: Any) -> None:
        kind = getattr(event, "kind", None)
        channel = channels.get(kind)
        if channel is None:
            return
        payload = getattr(event, "payload", None)
        # Typed-fact payloads are dataclasses ("the class is the fact");
        # control facts still emit plain dicts. Forward both as flat dicts.
        if dataclasses.is_dataclass(payload) and not isinstance(payload, type):
            try:
                payload = dataclasses.asdict(payload)
            except Exception:
                return
        if not isinstance(payload, dict):
            return
        out = dict(payload)
        out["kind"] = kind
        metadata = payload.get("metadata")
        session_id = (
            payload.get("session_id")
            or protocol.fact_session_id(event)
            or (metadata.get("session_id") if isinstance(metadata, dict) else None)
        )
        if session_id:
            out["session_id"] = str(session_id)
        try:
            _emit_frontend_event(app_handle, channel, out)
        except Exception:
            logger.debug("task-control event forward failed", exc_info=True)

    try:
        _task_control_bus_unsubscribers[appspace_name] = bus.subscribe(_handle_fact)
    except Exception:
        logger.debug("task-control bus subscription failed", exc_info=True)


async def respond_control(
    body: RespondControlArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    """Answer a system_control request on behalf of the user.

    Provenance is detected (the ring-wide hook registered at agent build),
    never passed. If the model already resolved the request, egregore returns
    success=False with "No active request..." — surface it as-is.
    """

    from lens.runtime_registry import _runtime_for_optional as _resolve_runtime

    runtime = _resolve_runtime(body.session_id or session_manager().current_session_id)
    agent = runtime.agent if runtime is not None else _draft_agent_value()
    if agent is None:
        return {"ok": False, "success": False, "error": "no active agent for session"}
    from egregore.core.control import respond_control as _egregore_respond_control

    try:
        result = _egregore_respond_control(
            agent._agent,
            body.request_id,
            body.action,
            args=body.args,
            reason=body.reason,
        )
    except Exception as exc:
        logger.exception("respond_control failed request=%s", body.request_id)
        return {"ok": False, "success": False, "error": str(exc)}
    success = bool(getattr(result, "success", False))
    return {
        "ok": success,
        "success": success,
        "message": getattr(result, "message", None),
        "metadata": _small_event_value(dict(getattr(result, "metadata", None) or {})),
    }


_scaffold_state_bus_unsubscribers: dict[str, Any] = {}


def _ensure_scaffold_state_bus_bridge(app_handle: AppHandle, appspace_name: str) -> None:
    if appspace_name in _scaffold_state_bus_unsubscribers:
        return
    try:
        from egregore.core.appspace.bus import resolve_bus

        bus = resolve_bus(appspace_name)
    except Exception:
        logger.debug("scaffold state bus bridge setup failed", exc_info=True)
        return

    def _handle_ephemeral_event(event: Any) -> None:
        if getattr(event, "kind", None) != "scaffold_state.changed":
            return
        payload = getattr(event, "payload", None)
        if not isinstance(payload, dict):
            return
        session_id = payload.get("session_id")
        scaffold_key = payload.get("scaffold_key")
        if not session_id or not scaffold_key:
            return
        try:
            _emit_frontend_event(
                app_handle,
                "lens:scaffold_state.changed",
                {
                    "session_id": session_id,
                    "appspace": payload.get("appspace") or appspace_name,
                    "scaffold_key": scaffold_key,
                    "agent_id": payload.get("agent_id"),
                    "changed_fields": payload.get("changed_fields") or [],
                    "revision": payload.get("revision"),
                },
            )
        except Exception:
            logger.debug("scaffold state event forward failed", exc_info=True)

    try:
        _scaffold_state_bus_unsubscribers[appspace_name] = bus.subscribe(
            _handle_ephemeral_event
        )
    except Exception:
        logger.debug("scaffold state bus subscription failed", exc_info=True)


def _flush_live_scaffold_state(
    runtime: Any | None,
    scaffold_key: str | None = None,
) -> bool:
    agent = runtime.agent if runtime is not None else None
    inner = getattr(agent, "_agent", agent)
    session = getattr(inner, "_session", None)
    registry = getattr(session, "scaffolds", None) if session is not None else None
    if registry is None:
        return False
    try:
        keys = [str(scaffold_key)] if scaffold_key else list(registry.keys())
        for key in keys:
            registry.mark_pending(key)
        registry.save()
        return True
    except Exception:
        logger.debug("live scaffold state flush failed", exc_info=True)
        return False


def _live_scaffold_for_runtime(
    runtime: Any | None,
    scaffold_key: str,
) -> Any | None:
    agent = runtime.agent if runtime is not None else None
    inner = getattr(agent, "_agent", agent)
    session = getattr(inner, "_session", None)
    registry = getattr(session, "scaffolds", None) if session is not None else None
    if registry is None:
        return None
    try:
        return registry.get(scaffold_key)
    except Exception:
        return None


def _enrich_scaffold_state_for_lens(
    scaffold_key: str,
    state: dict[str, Any],
    runtime: Any | None,
) -> dict[str, Any]:
    if scaffold_key != "file_manager":
        return state
    scaffold = _live_scaffold_for_runtime(runtime, scaffold_key)
    if scaffold is None:
        return state
    try:
        from lens.context_serializer import _file_manager_tree

        tree = _file_manager_tree(scaffold, state)
    except Exception:
        logger.debug("file_manager tree projection failed", exc_info=True)
        return state
    if tree is None:
        return state
    return {**state, "tree": tree}


def _known_scaffold_keys_for_session(
    session_id: str,
    runtime: Any | None,
    appspace_name: str,
) -> list[str]:
    keys: list[str] = []
    agent = runtime.agent if runtime is not None else None
    inner = getattr(agent, "_agent", agent)
    session = getattr(inner, "_session", None)
    registry = getattr(session, "scaffolds", None) if session is not None else None
    if registry is not None:
        try:
            keys.extend(str(key) for key in registry.keys())
        except Exception:
            logger.debug("scaffold registry key read failed", exc_info=True)
    scaffold_types = getattr(agent, "scaffold_types", None)
    if isinstance(scaffold_types, list):
        keys.extend(str(key) for key in scaffold_types)
    try:
        meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
        keys.extend(str(key) for key in (meta.get("scaffolds") or []))
    except Exception:
        logger.debug("session scaffold metadata read failed", exc_info=True)
    try:
        from egregore.core.appspace.state import resolve_state_manager

        manager = resolve_state_manager(appspace_name)
        store = getattr(manager, "_store", None)
        list_scaffolds = getattr(store, "list_scaffolds", None)
        if callable(list_scaffolds):
            keys.extend(
                str(key)
                for key in list_scaffolds(
                    appspace_name=appspace_name,
                    session_id=session_id,
                )
            )
    except Exception:
        logger.debug("stored scaffold key read failed", exc_info=True)
    return list(dict.fromkeys(key for key in keys if key))


def _scaffold_state_result(
    *,
    session_id: str,
    scaffold_key: str,
    appspace_name: str,
    runtime_attached: bool,
    runtime: Any | None = None,
) -> ScaffoldStateResult:
    from egregore.core.appspace.state import resolve_state_manager

    manager = resolve_state_manager(appspace_name)
    state = manager.scaffold_snapshot(session_id, scaffold_key) or {}
    state = _enrich_scaffold_state_for_lens(scaffold_key, state, runtime)
    return ScaffoldStateResult(
        session_id=session_id,
        appspace=appspace_name,
        scaffold_key=scaffold_key,
        state=state,
        metadata=ScaffoldStateMetadata(
            source="appspace_state_manager",
            runtime_attached=runtime_attached,
            revision=None,
        ),
    )


async def get_scaffold_state(
    body: ScaffoldStateArgs,
    app_handle: AppHandle,
) -> ScaffoldStateResult:
    session_id = body.session_id
    scaffold_key = body.scaffold_key
    runtime = _runtime_for_optional(session_id)
    if runtime is not None and runtime.agent is None and (SESSIONS_ROOT / session_id / "meta.json").exists():
        await _load_session(LoadSessionArgs(session_id=session_id), app_handle)
        runtime = _runtime_for_optional(session_id)
    appspace_name = _scaffold_appspace_for_runtime(runtime)
    _ensure_scaffold_state_bus_bridge(app_handle, appspace_name)
    runtime_attached = _flush_live_scaffold_state(runtime, scaffold_key)
    return _scaffold_state_result(
        session_id=session_id,
        scaffold_key=scaffold_key,
        appspace_name=appspace_name,
        runtime_attached=runtime_attached,
        runtime=runtime,
    )


async def list_scaffold_states(
    body: SessionScopedArgs,
    app_handle: AppHandle,
) -> ScaffoldStatesResult:
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        raise RuntimeError("list_scaffold_states requires a session_id")
    runtime = _runtime_for_optional(session_id)
    if runtime is not None and runtime.agent is None and (SESSIONS_ROOT / session_id / "meta.json").exists():
        await _load_session(LoadSessionArgs(session_id=session_id), app_handle)
        runtime = _runtime_for_optional(session_id)
    appspace_name = _scaffold_appspace_for_runtime(runtime)
    _ensure_scaffold_state_bus_bridge(app_handle, appspace_name)
    runtime_attached = _flush_live_scaffold_state(runtime)
    records: list[ScaffoldStateRecord] = []
    for key in _known_scaffold_keys_for_session(session_id, runtime, appspace_name):
        result = _scaffold_state_result(
            session_id=session_id,
            scaffold_key=key,
            appspace_name=appspace_name,
            runtime_attached=runtime_attached,
            runtime=runtime,
        )
        records.append(
            ScaffoldStateRecord(
                scaffold_key=key,
                scaffold_type=key,
                state=result.state,
                metadata=result.metadata,
            )
        )
    return ScaffoldStatesResult(
        session_id=session_id,
        appspace=appspace_name,
        scaffolds=records,
    )


async def list_session_tools(
    body: SessionScopedArgs,
    app_handle: AppHandle,
) -> SessionToolsResult:
    """Every tool the model can call right now, straight from the live
    agent's tool registry. Each tool is attributed to the scaffold that
    generated it; whatever no scaffold claims is the agent's core surface."""
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        raise RuntimeError("list_session_tools requires a session_id")
    runtime = _runtime_for_optional(session_id)
    if runtime is not None and runtime.agent is None and (SESSIONS_ROOT / session_id / "meta.json").exists():
        await _load_session(LoadSessionArgs(session_id=session_id), app_handle)
        runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else None
    inner = getattr(agent, "_agent", agent)
    tool_registry = getattr(inner, "tool_registry", None)
    declarations = (
        list(getattr(tool_registry, "tools", {}).values())
        if tool_registry is not None
        else []
    )
    sources: dict[str, str] = {}
    session = getattr(inner, "_session", None)
    scaffold_registry = getattr(session, "scaffolds", None) if session is not None else None
    if scaffold_registry is not None:
        try:
            scaffold_keys = [str(key) for key in scaffold_registry.keys()]
        except Exception:
            scaffold_keys = []
        for key in scaffold_keys:
            scaffold = _live_scaffold_for_runtime(runtime, key)
            get_tools = getattr(scaffold, "get_tools", None)
            if not callable(get_tools):
                continue
            try:
                for tool in get_tools():
                    sources.setdefault(str(tool.name), key)
            except Exception:
                logger.debug("tool enumeration failed for scaffold %s", key, exc_info=True)
    tools = [
        SessionToolInfo(
            name=str(declaration.name),
            description=str(getattr(declaration, "description", "") or ""),
            source=sources.get(str(declaration.name), "core"),
        )
        for declaration in declarations
    ]
    tools.sort(key=lambda tool: (tool.source != "core", tool.source, tool.name))
    return SessionToolsResult(session_id=session_id, tools=tools)


async def invoke_scaffold(
    body: InvokeScaffoldArgs, app_handle: AppHandle
) -> InvokeScaffoldResult:
    """User → scaffold direction. Calls a scaffold's @operation method
    directly, then returns the fresh snapshot. The LLM picks up the change
    on its next turn because the scaffold renders into the prompt."""
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        raise RuntimeError("invoke_scaffold requires a session_id")
    scaffold_key = body.scaffold_key or body.scaffold_type
    if not scaffold_key:
        raise RuntimeError("invoke_scaffold requires a scaffold_key")
    runtime = _runtime_for(session_id)
    if runtime.agent is None:
        if (SESSIONS_ROOT / session_id / "meta.json").exists():
            await _load_session(LoadSessionArgs(session_id=session_id), app_handle)
            runtime = _runtime_for(session_id)
        else:
            raise RuntimeError(f"session not found: {session_id}")
    agent = runtime.agent
    if agent is None:
        raise RuntimeError("agent not initialized for session")
    profile_id, profile_data = _profile_bundle_for_execution(session_id)
    runtime.profile_id = profile_id
    _ensure_scaffold_state_bus_bridge(
        app_handle,
        _scaffold_appspace_for_runtime(runtime),
    )
    out = await agent.invoke_scaffold(scaffold_key, body.operation, body.params)
    _flush_live_scaffold_state(runtime, scaffold_key)
    try:
        result = out.get("result") if isinstance(out, dict) else None
        successful = bool(out.get("ok")) if isinstance(out, dict) else False
        if isinstance(result, dict) and "success" in result:
            successful = successful and bool(result.get("success"))
        if successful and scaffold_key == "file_manager" and body.operation in {"write", "edit"}:
            scaffold = _live_scaffold_for_runtime(runtime, scaffold_key)
            cwd = str(getattr(scaffold, "effective_directory", "") or "") if scaffold is not None else None
            _maybe_index_project_doc_file_write(
                session_id=session_id,
                raw_path=str((body.params or {}).get("path") or ""),
                operation=str(body.operation),
                cwd=cwd,
                author=body.agent_id or getattr(agent, "agent_id", None),
                profile_id=profile_id,
            )
    except Exception:
        logger.exception("[projects] failed to index project document after file_manager mutation")

    # Auto-save mirroring send_message — UI-driven scaffold mutations
    # (adding notes, opening files, ticking tasks) need to persist too.
    # Without this, anything the user does in a side panel between
    # chat turns is lost on close. Unlike sends, direct scaffold actions
    # must target an existing durable session; they do not create chats.
    try:
        save_session_id = session_id
        agent.save_session(SESSIONS_ROOT / save_session_id)
        runtime.agent = agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
        _cache_touch(save_session_id, agent)
        _write_session_profile_snapshot(save_session_id, profile_id, profile_data)
        _emit_change(app_handle, "sessions_changed", {
            "id": save_session_id,
        })
        asyncio.create_task(
            _maybe_auto_generate_session_title_and_emit(
                save_session_id,
                agent,
                app_handle,
            )
        )
    except Exception:
        logger.exception("auto-save after invoke_scaffold failed")

    return InvokeScaffoldResult(
        ok=out["ok"],
        session_id=session_id,
        scaffold_key=scaffold_key,
        operation=body.operation,
        agent_id=body.agent_id or getattr(agent, "agent_id", None),
        result=out.get("result"),
        state_invalidated=True,
        snapshot=agent.snapshot(),
    )
