from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any, TYPE_CHECKING

import lens.protocol as lens_protocol
from lens.appspace import SESSIONS_ROOT
from lens.bridge_events import (
    emit_change as _emit_change,
    emit_frontend_event as _emit_frontend_event,
)
from lens.bridge_runtime_cache import (
    _cache_evict,
    _cache_touch,
    _hydration_cache,
    _make_runtime_event,
    _stopped_task_ids,
)
from lens.session_manager import session_manager
from lens.bridge_step_simulator import (
    STEP_SIMULATOR_CHOICE_TIMEOUT_SECONDS,
    _resolve_step_simulator_pending_choice,
    _resolve_step_simulator_pending_for_session,
    _step_simulator_enabled_by_session,
    _step_simulator_pending_choices,
)
from lens.runtime_registry import (
    _runtime_for,
    _runtime_for_optional,
    release_runtime_task_state,
)
from lens.schemas import (
    ContinueSessionArgs,
    LoadSessionArgs,
    Message,
    ResolveStepSimulatorChoiceArgs,
    SendArgs,
    SendStartResult,
    SetStepSimulatorModeArgs,
)
from lens.session_manifest import ensure_manifest
from lens.ui_events import (
    assistant_chunks_event,
    assistant_message_event,
    make_ui_event,
    tool_event,
    user_message_event,
)

from .agent_mount import (
    _agent_is_bound_to_session_pact,
    _agent_matches_profile_mount,
    _compose_send_content_with_attachments,
    _ensure_task_control_bus_bridge,
    _reasoning_segment_messages,
    _remember_reasoning_segment,
    _scaffold_appspace_for_runtime,
    _wait_for_stopping_runtime_idle,
)
from .session_ops import (
    _compact_auxiliary_event_payload,
    _ensure_aux_lane_bus_bridge,
    _record_and_emit_ui_event,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _bridge_host() -> Any:
    from lens import bridge

    return bridge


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


def _session_helpers() -> Any:
    from lens.bridge_parts import sessions

    return sessions


def _profile_helpers() -> Any:
    from lens.bridge_parts import profiles

    return profiles


async def _load_session(body: LoadSessionArgs, app_handle: AppHandle) -> Any:
    return await _session_helpers().load_session(body, app_handle)


def _ensure_auxiliary_branch_session(*args: Any, **kwargs: Any) -> Any:
    return _session_helpers()._ensure_auxiliary_branch_session(*args, **kwargs)


def _normalise_auxiliary_kind(value: Any) -> str:
    return _session_helpers()._normalise_auxiliary_kind(value)


def _normalise_call_mode(value: Any) -> str | None:
    return _profile_helpers()._normalise_call_mode(value)


def _profile_bundle_for_execution(session_id: str | None = None) -> tuple[str, dict[str, Any]]:
    return _profile_helpers()._profile_bundle_for_execution(session_id)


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

# Streamed deltas are coalesced per channel before they become UI events:
# one event per ~40ms instead of one per provider token. Each emit costs a
# uuid + JSON encode + stdio line + IPC hop, so per-token emission dominated
# stream overhead. The first delta of a turn flushes immediately so
# time-to-first-word is unaffected.
TOKEN_COALESCE_SECONDS = 0.04


async def send_message(body: SendArgs, app_handle: AppHandle) -> SendStartResult:
    """User → assistant turn. Spawns the actual work as an asyncio.Task
    and returns immediately with a task_id so the IPC dispatcher isn't
    held captive for the LLM roundtrip. The final assistant message
    arrives later via a `turn_complete` event (status="ok" + message +
    snapshot). Cancellation produces status="stopped"; exceptions
    produce status="error" + error string.

    Streams tokens via 'token' events and tool lifecycle via
    'tool_event' events while the task runs.

    `[lens-io]` log lines surround the egregore call so the full trip
    is visible in one place — user input arriving, then egregore's
    `[WIRE]` / `[RAW]` dumps, then the assistant reply going back to
    the UI. Pair with EGREGORE_WIRE_FULL=1 for verbose wire bodies.
    """
    session_manager().accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    # Frontend sends a navigation epoch with chat sends. In that path, an
    # explicit null session_id means "draft/new chat", not "whatever backend
    # runtime happened to be current after an old hydration finished".
    # Non-frontend callers do not send an epoch, so they keep the explicit
    # selected-session fallback after init_agent.
    explicit_frontend_navigation = (
        body.navigation_epoch is not None or body.navigation_client_id is not None
    )
    turn_session_id = (
        body.session_id
        if explicit_frontend_navigation
        else body.session_id or session_manager().current_session_id
    )
    runtime = _runtime_for_optional(turn_session_id)
    if runtime is not None:
        agent = runtime.agent
    elif turn_session_id is None:
        # Draft lane: no durable session exists yet, so the pre-mint agent
        # created by init_agent is the only valid execution handle.
        agent = _draft_agent_value()
    else:
        agent = None

    if agent is not None and not _agent_is_bound_to_session_pact(agent, turn_session_id):
        logger.warning(
            "[session] send_message found runtime agent not bound to canonical Pact for %s; forcing hydrate",
            turn_session_id,
        )
        if runtime is not None:
            runtime.agent = None
        if turn_session_id:
            _hydration_cache.pop(turn_session_id, None)
        agent = None

    if agent is None:
        # A selected saved session is allowed to be cold in this process.
        # Sending into it should hydrate its durable lane, not force the
        # frontend down the fresh init_agent path that resets history.
        if runtime is not None and runtime.is_running:
            logger.info(
                "[session] send_message waiting for stopped runtime cleanup session=%s",
                turn_session_id,
            )
            await _wait_for_stopping_runtime_idle(runtime, session_id=turn_session_id)
        if turn_session_id and (SESSIONS_ROOT / turn_session_id / "meta.json").exists():
            logger.info("[session] send_message auto-hydrating cold session %s", turn_session_id)
            await _load_session(
                LoadSessionArgs(
                    session_id=turn_session_id,
                    navigation_epoch=body.navigation_epoch,
                    navigation_client_id=body.navigation_client_id,
                ),
                app_handle,
            )
            runtime = _runtime_for_optional(turn_session_id)
            agent = runtime.agent if runtime is not None else None
        if agent is None:
            raise RuntimeError("agent not initialized — call init_agent first")

    turn_profile_id, turn_profile_data = _profile_bundle_for_execution(turn_session_id)
    if runtime is not None:
        runtime.profile_id = turn_profile_id

    if agent is not None and not _agent_matches_profile_mount(
        agent,
        turn_profile_id,
        turn_profile_data,
    ):
        logger.warning(
            "[session] send_message found stale profile mount for session=%s profile=%s; rebuilding before send",
            turn_session_id,
            turn_profile_id,
        )
        if turn_session_id and (SESSIONS_ROOT / turn_session_id / "meta.json").exists():
            _cache_evict(turn_session_id)
            await _load_session(
                LoadSessionArgs(
                    session_id=turn_session_id,
                    navigation_epoch=body.navigation_epoch,
                    navigation_client_id=body.navigation_client_id,
                ),
                app_handle,
            )
            runtime = _runtime_for_optional(turn_session_id)
            agent = runtime.agent if runtime is not None else None
        else:
            try:
                await agent.shutdown()
            except Exception:
                logger.exception("shutdown of stale draft agent before send failed")
            if _draft_agent_value() is agent:
                _set_draft_agent(None)
            agent = None
        if agent is None:
            raise RuntimeError("agent profile changed — call init_agent before sending")

    # Durable sessions now serialize sends inside Egregore's SessionRunner.
    # Draft sends still reject overlap because a draft has no stable session
    # lane to enqueue into until the first turn mints one.
    active_task = runtime.active_task if runtime is not None else _active_send_task_value()
    if turn_session_id is None and active_task is not None and not active_task.done():
        raise RuntimeError("a turn is already in flight — wait for it to finish or stop it")

    task_id = uuid.uuid4().hex
    turn_id = task_id

    # Capture the values we need inside the task closure now, while
    # we're still on the dispatcher — _draft_agent / mode / etc. could
    # otherwise drift between dispatch and task start.
    content = _compose_send_content_with_attachments(
        body.content,
        body.attachments,
        session_id=turn_session_id,
    )
    session_mode = _read_session_call_mode(turn_session_id)
    requested_mode = _normalise_call_mode(body.mode)
    if body.mode is not None and requested_mode is None:
        raise ValueError(f"unknown send mode: {body.mode!r}")
    mode = requested_mode or session_mode or "call"
    if session_mode and requested_mode and requested_mode != session_mode:
        logger.info(
            "[session] per-call mode=%s overrides saved session default=%s",
            requested_mode, session_mode,
        )

    dispatch_started_at = time.perf_counter()
    _content_preview = body.content if len(body.content) <= 200 else body.content[:200] + f"… ({len(body.content)} chars)"
    logger.info(
        "[lens-io] send_message IN: mode=%s session=%s task=%s content=%r",
        mode, turn_session_id, task_id[:8], _content_preview,
    )
    logger.info(
        "[lens-rt] dispatch_in task=%s session=%s mode=%s chars=%d",
        task_id[:8], turn_session_id, mode, len(body.content),
    )
    turn_runtime = runtime
    if turn_session_id is not None and body.render_user_message:
        _record_and_emit_ui_event(
            app_handle,
            user_message_event(
                turn_session_id,
                {
                    "id": uuid.uuid4().hex,
                    "role": "user",
                    "content": body.content,
                    "timestamp": int(time.time() * 1000),
                },
                turn_id=turn_id,
            ),
        )
    elif turn_session_id is not None and body.replay_of_turn_id:
        _record_and_emit_ui_event(
            app_handle,
            make_ui_event(
                session_id=turn_session_id,
                kind="turn_replay",
                turn_id=turn_id,
                payload={
                    "replay_of_turn_id": body.replay_of_turn_id,
                    "content_chars": len(body.content),
                },
            ),
        )

    async def _run_turn() -> None:
        nonlocal turn_runtime, turn_session_id
        task_started_at = time.perf_counter()
        agent_send_started_at = task_started_at
        _tok_count = [0]
        _tok_bytes = [0]
        _tool_event_count = [0]
        _snapshot_count = [0]
        _first_token_logged = [False]
        _first_tool_logged = [False]
        _first_snapshot_logged = [False]
        _reasoning_segments: dict[str, dict[str, Any]] = {}
        _content_stream_refs: list[str] = []
        runtime_released = False

        logger.info(
            "[lens-rt] task_started task=%s since_dispatch_ms=%d",
            task_id[:8],
            int((task_started_at - dispatch_started_at) * 1000),
        )
        # Control requests / live task output can arrive at any point in the
        # turn (and deferred completions after it) — the forwarder must be
        # live before the first tool runs.
        _ensure_task_control_bus_bridge(
            app_handle, _scaffold_appspace_for_runtime(turn_runtime)
        )
        _ensure_aux_lane_bus_bridge(
            app_handle, _scaffold_appspace_for_runtime(turn_runtime)
        )

        def task_was_stopped() -> bool:
            if task_id in _stopped_task_ids:
                return True
            if turn_runtime is not None and task_id in turn_runtime.stopped_task_ids:
                return True
            return False

        def release_turn_state(reason: str) -> None:
            """Release UI-visible processing before slow persistence work."""

            nonlocal runtime_released
            if runtime_released:
                return
            runtime_released = True
            if _active_send_task_id_value() == task_id:
                _set_active_send_task(None)
                _set_active_send_task_id(None)
            still_running, current_active_task_id = release_runtime_task_state(
                turn_runtime,
                task_id,
            )
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    make_ui_event(
                        session_id=turn_session_id,
                        kind="runtime_state",
                        turn_id=turn_id,
                        payload={
                            "running": still_running,
                            "task_id": task_id,
                            "active_task_id": current_active_task_id,
                            "reason": reason,
                        },
                    ),
                )
                _emit_change(app_handle, "sessions_changed", {
                    "id": turn_session_id,
                    "running": still_running,
                    "task_id": current_active_task_id or task_id,
                    "reason": reason,
                })
            logger.info(
                "[lens-rt] runtime_released task=%s reason=%s since_dispatch_ms=%d since_agent_send_ms=%d",
                task_id[:8],
                reason,
                int((time.perf_counter() - dispatch_started_at) * 1000),
                int((time.perf_counter() - agent_send_started_at) * 1000),
            )

        # Coalescing buffer (streamchunk-cutover): chunks accumulate as a
        # LIST in their wire shape — never re-keyed, never merged. The 40ms
        # timer or a tool fact flushes the batch as ONE assistant_delta
        # event carrying {"chunks": [...]}.
        _pending_chunks: dict[str, Any] = {"chunks": [], "handle": None}

        def _flush_pending_chunks() -> None:
            handle = _pending_chunks["handle"]
            if handle is not None:
                handle.cancel()
                _pending_chunks["handle"] = None
            chunks = _pending_chunks["chunks"]
            if not chunks:
                return
            _pending_chunks["chunks"] = []
            if task_was_stopped():
                logger.debug(
                    "[lens-rt] dropping late chunks for stopped task=%s", task_id[:8]
                )
                return
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    assistant_chunks_event(turn_session_id, chunks, turn_id=turn_id),
                )

        def _discard_pending_chunks() -> None:
            # Error/cancel paths drop buffered chunks instead of flushing:
            # the turn is already being torn down, and a delta landing after
            # runtime_released would recreate a live row the UI cleared.
            handle = _pending_chunks["handle"]
            if handle is not None:
                handle.cancel()
                _pending_chunks["handle"] = None
            _pending_chunks["chunks"] = []

        def on_chunk(chunk: dict[str, Any]) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late chunk for stopped task=%s", task_id[:8])
                return
            channel = str(chunk.get("channel") or "")
            delta = chunk.get("delta")
            delta = delta if isinstance(delta, str) else ""
            component_id = chunk.get("component_id")
            if (
                channel == "text"
                and component_id
                and str(component_id) not in _content_stream_refs
            ):
                # component_id IS the committed tree node id. Stamped onto
                # the committed assistant message so the UI replaces live
                # rows by exact identity.
                _content_stream_refs.append(str(component_id))
            if channel == "reasoning" and delta:
                _remember_reasoning_segment(
                    _reasoning_segments,
                    session_id=turn_session_id,
                    turn_id=turn_id,
                    delta=delta,
                    visibility=None,
                    display_ref=str(component_id) if component_id else None,
                    pending_ref=None,
                    timestamp_ms=int(time.time() * 1000),
                )
            if delta:
                _tok_count[0] += 1
                _tok_bytes[0] += len(delta)
                if not _first_token_logged[0]:
                    _first_token_logged[0] = True
                    logger.info(
                        "[lens-rt] first_token task=%s since_dispatch_ms=%d since_agent_send_ms=%d bytes=%d",
                        task_id[:8],
                        int((time.perf_counter() - dispatch_started_at) * 1000),
                        int((time.perf_counter() - agent_send_started_at) * 1000),
                        len(delta),
                    )
            _pending_chunks["chunks"].append(chunk)
            if _tok_count[0] == 1 and delta:
                # First delta of the turn paints immediately; only the
                # steady-state stream is coalesced.
                _flush_pending_chunks()
            elif _pending_chunks["handle"] is None:
                _pending_chunks["handle"] = asyncio.get_running_loop().call_later(
                    TOKEN_COALESCE_SECONDS, _flush_pending_chunks
                )

        def on_tool_event(payload: dict) -> None:
            if task_was_stopped():
                logger.info(
                    "[lens-rt] dropping late tool_event for stopped task=%s tool=%s",
                    task_id[:8],
                    payload.get("tool_name") or payload.get("name") or "",
                )
                return
            # Buffered text precedes the tool chip in the transcript.
            _flush_pending_chunks()
            _tool_event_count[0] += 1
            kind = payload.get("type") or payload.get("event") or "?"
            tool = payload.get("tool_name") or payload.get("name") or ""
            tcid = payload.get("tool_call_id") or ""
            if not _first_tool_logged[0]:
                _first_tool_logged[0] = True
                logger.info(
                    "[lens-rt] first_tool_event task=%s since_dispatch_ms=%d since_agent_send_ms=%d tool=%s kind=%s",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - agent_send_started_at) * 1000),
                    tool,
                    kind,
                )
            logger.info(
                "[lens-io] tool_event: kind=%s tool=%s tcid=%s",
                kind, tool, (tcid[-6:] if tcid else ""),
            )
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    tool_event(turn_session_id, payload, turn_id=turn_id),
                )
            try:
                _emit_frontend_event(
                    app_handle,
                    "tool_event",
                    _make_runtime_event(
                        turn_runtime, "tool_event", payload, task_id=task_id,
                    ),
                )
            except Exception:
                logger.exception("emit('tool_event') failed")

        def on_snapshot(snap: dict) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late snapshot for stopped task=%s", task_id[:8])
                return
            _flush_pending_chunks()
            _snapshot_count[0] += 1
            if not _first_snapshot_logged[0]:
                _first_snapshot_logged[0] = True
                logger.info(
                    "[lens-rt] first_snapshot task=%s since_dispatch_ms=%d since_agent_send_ms=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - agent_send_started_at) * 1000),
                )
            # Snapshots are a live UI projection, not an append-only event fact.
            # Persisting the whole snapshot on every visible tool/scaffold state
            # change made session-events.sqlite3 grow by gigabytes. Durable
            # history belongs in compact PACT/session artifacts; the event log
            # should keep small facts such as messages and tool transitions.
            try:
                _emit_frontend_event(
                    app_handle,
                    "snapshot",
                    _make_runtime_event(
                        turn_runtime, "snapshot", snap, task_id=task_id,
                    ),
                )
            except Exception:
                logger.exception("emit('snapshot') failed")

        def on_overseer_event(payload: dict) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late overseer_event for stopped task=%s", task_id[:8])
                return
            session_for_branch = turn_session_id or payload.get("session_id") or session_manager().current_session_id
            if session_for_branch:
                trigger_id = str(payload.get("trigger_id") or task_id)
                wake_kind = str(payload.get("kind") or "wake")
                auxiliary_kind = _normalise_auxiliary_kind(
                    payload.get("auxiliary_kind")
                    or payload.get("aux_kind")
                    or payload.get("peer_kind")
                    or "overseer"
                )
                target_branch_id = (
                    str(payload.get("branch_id"))
                    if payload.get("branch_id")
                    else str(session_for_branch)
                )
                try:
                    auxiliary_session_id = _ensure_auxiliary_branch_session(
                        app_handle,
                        parent_session_id=str(session_for_branch),
                        auxiliary_kind=auxiliary_kind,
                        trigger_id=trigger_id,
                        reason=str(payload.get("reason") or ""),
                        target_branch_id=target_branch_id,
                        fork_ref={
                            "trigger_id": trigger_id,
                            "task_id": task_id,
                            "wake_kind": wake_kind,
                            "reason": payload.get("reason"),
                            "hop": payload.get("hop"),
                            "tool_count": payload.get("tool_count"),
                            "peer_branch_id": payload.get("peer_branch_id"),
                            "peer_session_id": payload.get("peer_session_id"),
                        },
                    )
                    payload.setdefault("auxiliary_session_id", auxiliary_session_id)
                    payload.setdefault("auxiliary_branch_id", auxiliary_session_id)
                    payload.setdefault("target_branch_id", target_branch_id)
                    payload.setdefault("branch_kind", "auxiliary")
                except Exception:
                    logger.exception(
                        "[aux-branch] failed to attach overseer event to branch"
                    )
            phase = payload.get("phase") or "?"
            kind = payload.get("kind") or "?"
            logger.info(
                "[lens-io] overseer_event: phase=%s kind=%s reason=%s aux_session=%s",
                phase,
                kind,
                payload.get("reason") or "",
                payload.get("auxiliary_session_id") or "",
            )
            if session_for_branch:
                _record_and_emit_ui_event(
                    app_handle,
                    make_ui_event(
                        session_id=str(session_for_branch),
                        kind="auxiliary_wake",
                        turn_id=turn_id,
                        payload=_compact_auxiliary_event_payload(payload),
                    ),
                )
            try:
                _emit_frontend_event(
                    app_handle,
                    "overseer_event",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime,
                            "overseer_event",
                            payload,
                            task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('overseer_event') failed")

        async def on_overseer_step_choice(payload: dict) -> str | None:
            session_id = turn_session_id or payload.get("session_id") or session_manager().current_session_id
            if not session_id or not _step_simulator_enabled_by_session.get(session_id, False):
                return "sandbox"
            trigger_id = str(payload.get("trigger_id") or "")
            if not trigger_id:
                return "sandbox"
            loop = asyncio.get_running_loop()
            future: asyncio.Future[str] = loop.create_future()
            _step_simulator_pending_choices[trigger_id] = (session_id, loop, future)
            logger.info(
                "[step-sim] awaiting choice session=%s trigger=%s kind=%s",
                session_id,
                trigger_id,
                payload.get("kind") or "",
            )
            try:
                return await asyncio.wait_for(
                    future,
                    timeout=STEP_SIMULATOR_CHOICE_TIMEOUT_SECONDS,
                )
            finally:
                _step_simulator_pending_choices.pop(trigger_id, None)

        try:
            agent_send_started_at = time.perf_counter()
            logger.info(
                "[lens-rt] agent_send_start task=%s since_dispatch_ms=%d",
                task_id[:8],
                int((agent_send_started_at - dispatch_started_at) * 1000),
            )
            reply = await agent.send(
                content,
                mode=mode,
                session_id=turn_session_id,
                turn_id=turn_id,
                on_chunk=on_chunk,
                on_tool_event=on_tool_event,
                on_snapshot=on_snapshot,
                on_overseer_event=on_overseer_event,
                on_overseer_step_choice=on_overseer_step_choice,
                queue_priority=body.queue_priority or "normal",
                queue_source=body.queue_source or "user",
                queue_kind=body.queue_kind or "message",
                replay_of_turn_id=body.replay_of_turn_id,
            )
            _flush_pending_chunks()
            if task_was_stopped():
                logger.info(
                    "[lens-rt] dropping completed provider result for stopped task=%s",
                    task_id[:8],
                )
                raise asyncio.CancelledError()
            agent_send_done_at = time.perf_counter()
            provider_requests_this_turn = (
                agent.provider_request_count_for_turn(turn_id)
                if hasattr(agent, "provider_request_count_for_turn")
                else 0
            )
            provider_requests_total = (
                getattr(agent, "provider_request_count", None)
                if hasattr(agent, "provider_request_count")
                else None
            )
            outbound_ai_requests_this_turn = (
                agent.outbound_ai_request_count_for_turn(turn_id)
                if hasattr(agent, "outbound_ai_request_count_for_turn")
                else 0
            )
            outbound_ai_requests_total = (
                getattr(agent, "outbound_ai_request_count", None)
                if hasattr(agent, "outbound_ai_request_count")
                else None
            )

            _reply_str = str(reply) if reply is not None else ""
            _reply_preview = _reply_str if len(_reply_str) <= 200 else _reply_str[:200] + f"… ({len(_reply_str)} chars)"
            logger.info(
                "[lens-rt] agent_send_done task=%s since_dispatch_ms=%d duration_ms=%d tokens=%d token_bytes=%d tool_events=%d snapshots=%d provider_requests_turn=%d provider_requests_total=%s outbound_ai_requests_turn=%d outbound_ai_requests_total=%s reply_chars=%d",
                task_id[:8],
                int((agent_send_done_at - dispatch_started_at) * 1000),
                int((agent_send_done_at - agent_send_started_at) * 1000),
                _tok_count[0],
                _tok_bytes[0],
                _tool_event_count[0],
                _snapshot_count[0],
                provider_requests_this_turn,
                provider_requests_total,
                outbound_ai_requests_this_turn,
                outbound_ai_requests_total,
                len(_reply_str),
            )
            logger.info(
                "[lens-io] send_message OUT: task=%s tokens=%d (%d bytes) tool_events=%d snapshots=%d reply=%r",
                task_id[:8], _tok_count[0], _tok_bytes[0],
                _tool_event_count[0], _snapshot_count[0], _reply_preview,
            )

            msg = Message(
                id=uuid.uuid4().hex,
                role="assistant",
                content=reply,
                timestamp=int(time.time() * 1000),
            )

            # Mint a session id before any frontend-visible terminal event so
            # every emitted assistant message is already addressable in Pact.
            save_session_id = turn_session_id
            was_minted = save_session_id is None
            if save_session_id is None:
                save_session_id = (
                    getattr(getattr(agent, "_agent", None), "session_id", None)
                    or uuid.uuid4().hex
                )
                turn_session_id = save_session_id
                turn_runtime = _runtime_for(save_session_id)
                turn_runtime.agent = agent
                turn_runtime.profile_id = turn_profile_id
                _bridge_bind_current_runtime(save_session_id)
                logger.info("[session] auto-minted session id %s", save_session_id)

            # Record Lens-side session metadata before terminal UI events.
            # The conversation itself is already durable — egregore-v2 writes
            # session.pact through during the turn — so a failure here is
            # metadata-only and must NOT turn a successful reply into an
            # error the UI wipes.
            try:
                autosave_started_at = time.perf_counter()
                ensure_manifest(
                    SESSIONS_ROOT,
                    save_session_id,
                    profile_id=turn_profile_id,
                    scaffold_storage_root=str(SESSIONS_ROOT / save_session_id / "scaffolds"),
                )
                await asyncio.to_thread(agent.save_session, SESSIONS_ROOT / save_session_id)
                if turn_runtime is not None:
                    turn_runtime.agent = agent
                    turn_runtime.profile_id = turn_profile_id
                    turn_runtime.hydration_state = "ready"
                    _cache_touch(save_session_id, agent)
                _write_session_profile_snapshot(save_session_id, turn_profile_id, turn_profile_data)
                _record_and_emit_ui_event(
                    app_handle,
                    make_ui_event(
                        session_id=save_session_id,
                        kind="pact_projection_updated",
                        turn_id=turn_id,
                        payload={
                            "reason": "autosave_done",
                            "task_id": task_id,
                            "projection_schema": "lens.ui_projection.v1",
                        },
                    ),
                )
                _emit_change(app_handle, "sessions_changed", {
                    "id": save_session_id, "minted": was_minted,
                })
                asyncio.create_task(
                    _maybe_auto_generate_session_title_and_emit(
                        save_session_id,
                        agent,
                        app_handle,
                    )
                )
                logger.info(
                    "[lens-rt] autosave_done task=%s since_dispatch_ms=%d duration_ms=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - autosave_started_at) * 1000),
                )
            except Exception as save_error:
                logger.exception("auto-save after send failed (non-fatal)")
                if turn_runtime is not None:
                    turn_runtime.agent = agent
                    turn_runtime.profile_id = turn_profile_id
                try:
                    _record_and_emit_ui_event(
                        app_handle,
                        make_ui_event(
                            session_id=save_session_id,
                            kind="pact_projection_updated",
                            turn_id=turn_id,
                            payload={
                                "reason": "autosave_failed_nonfatal",
                                "task_id": task_id,
                                "projection_schema": "lens.ui_projection.v1",
                                "error": str(save_error),
                            },
                        ),
                    )
                except Exception:
                    logger.exception("failed to emit autosave failure event")

            if not str(getattr(msg, "content", "") or "").strip():
                try:
                    from lens.context_artifact_reader import latest_assistant_message_from_artifacts

                    recovered_message = latest_assistant_message_from_artifacts(
                        save_session_id,
                        sessions_root=SESSIONS_ROOT,
                    )
                    recovered_reply = (
                        recovered_message.get("content")
                        if isinstance(recovered_message, dict)
                        else None
                    )
                    if recovered_reply:
                        msg = Message(
                            id=(
                                str(recovered_message.get("id"))
                                if isinstance(recovered_message, dict) and recovered_message.get("id")
                                else msg.id
                            ),
                            role=msg.role,
                            content=str(recovered_reply),
                            timestamp=msg.timestamp,
                        )
                        logger.warning(
                            "[lens-rt] recovered empty turn_complete reply from committed Pact task=%s chars=%d",
                            task_id[:8],
                            len(recovered_reply),
                        )
                except Exception:
                    logger.exception(
                        "[lens-rt] failed to recover empty turn_complete reply from Pact task=%s",
                        task_id[:8],
                    )

            # The committed message carries the streamed component ids so the
            # UI replaces the live rows by exact identity (component_id IS
            # the committed tree node id) instead of overlap heuristics.
            message_payload = msg.model_dump()
            if _content_stream_refs:
                message_payload["metadata"] = {
                    **(message_payload.get("metadata") or {}),
                    "stream_refs": list(_content_stream_refs),
                    "display_ref": _content_stream_refs[0],
                    "chunk_msg_id": _content_stream_refs[0],
                }

            if turn_session_id is not None:
                reasoning_messages = _reasoning_segment_messages(_reasoning_segments)
                # The transcript sorts by timestamp and the reply's stamp is
                # turn-scoped (minted before reasoning streamed). A reasoning
                # row stamped at its first delta would sort AFTER the reply —
                # clamp each one to land just below it, preserving their order.
                reply_ts = message_payload.get("timestamp")
                if isinstance(reply_ts, (int, float)) and reasoning_messages:
                    count = len(reasoning_messages)
                    for offset, reasoning_msg in enumerate(reasoning_messages):
                        natural = reasoning_msg.get("timestamp")
                        clamped = int(reply_ts) - (count - offset)
                        if not isinstance(natural, (int, float)) or natural > clamped:
                            reasoning_msg["timestamp"] = clamped
                for reasoning_msg in reasoning_messages:
                    _record_and_emit_ui_event(
                        app_handle,
                        assistant_message_event(
                            turn_session_id,
                            reasoning_msg,
                            turn_id=turn_id,
                        ),
                    )
                if str(getattr(msg, "content", "") or "").strip() or not reasoning_messages:
                    _record_and_emit_ui_event(
                        app_handle,
                        assistant_message_event(
                            turn_session_id,
                            message_payload,
                            turn_id=turn_id,
                        ),
                    )

            try:
                turn_complete_emit_started_at = time.perf_counter()
                _emit_frontend_event(
                    app_handle,
                    "turn_complete",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime,
                            "turn_complete",
                            {
                                "task_id": task_id,
                                "status": "ok",
                                "message": message_payload,
                                "provider_request_count": provider_requests_this_turn,
                                "provider_request_count_total": provider_requests_total,
                                "outbound_ai_request_count": outbound_ai_requests_this_turn,
                                "outbound_ai_request_count_total": outbound_ai_requests_total,
                            },
                            task_id=task_id,
                        )
                    ),
                )
                logger.info(
                    "[lens-rt] turn_complete_emit task=%s since_dispatch_ms=%d emit_ms=%d",
                    task_id[:8],
                    int((time.perf_counter() - dispatch_started_at) * 1000),
                    int((time.perf_counter() - turn_complete_emit_started_at) * 1000),
                )
            except Exception:
                logger.exception("emit('turn_complete') failed")
            release_turn_state("turn_complete")

        except asyncio.CancelledError:
            _discard_pending_chunks()
            logger.info("[lens-io] send_message CANCELLED: task=%s", task_id[:8])
            if not task_was_stopped():
                try:
                    _emit_frontend_event(
                        app_handle,
                        "turn_complete",
                        json.dumps(
                            _make_runtime_event(
                                turn_runtime,
                                "turn_complete",
                                {"task_id": task_id, "status": "stopped"},
                                task_id=task_id,
                            )
                        ),
                    )
                except Exception:
                    logger.exception("emit('turn_complete' stopped) failed")
            release_turn_state("stopped")
            _stopped_task_ids.discard(task_id)
            if turn_runtime is not None:
                turn_runtime.stopped_task_ids.discard(task_id)
            # Re-raise so the task is marked cancelled in asyncio bookkeeping.
            raise
        except Exception as e:
            _discard_pending_chunks()
            logger.exception("[lens-io] send_message FAILED: task=%s", task_id[:8])
            failed_save_session_id = turn_session_id
            try:
                if failed_save_session_id is None:
                    failed_save_session_id = (
                        getattr(getattr(agent, "_agent", None), "session_id", None)
                        or uuid.uuid4().hex
                    )
                    turn_session_id = failed_save_session_id
                    turn_runtime = _runtime_for(failed_save_session_id)
                    turn_runtime.agent = agent
                    turn_runtime.profile_id = turn_profile_id
                    _bridge_bind_current_runtime(failed_save_session_id)
                    logger.info(
                        "[session] auto-minted failed session id %s",
                        failed_save_session_id,
                    )
                ensure_manifest(
                    SESSIONS_ROOT,
                    failed_save_session_id,
                    profile_id=turn_profile_id,
                    scaffold_storage_root=str(
                        SESSIONS_ROOT / failed_save_session_id / "scaffolds"
                    ),
                )
                await asyncio.to_thread(
                    agent.save_session,
                    SESSIONS_ROOT / failed_save_session_id,
                )
                if turn_runtime is not None:
                    turn_runtime.agent = agent
                    turn_runtime.profile_id = turn_profile_id
                    turn_runtime.hydration_state = "ready"
                    _cache_touch(failed_save_session_id, agent)
                _write_session_profile_snapshot(
                    failed_save_session_id,
                    turn_profile_id,
                    turn_profile_data,
                )
                _record_and_emit_ui_event(
                    app_handle,
                    make_ui_event(
                        session_id=failed_save_session_id,
                        kind="pact_projection_updated",
                        turn_id=turn_id,
                        payload={
                            "reason": "autosave_failed_turn",
                            "task_id": task_id,
                            "projection_schema": "lens.ui_projection.v1",
                            "error": str(e),
                        },
                    ),
                )
                _emit_change(
                    app_handle,
                    "sessions_changed",
                    {"id": failed_save_session_id, "failed_autosave": True},
                )
                logger.info(
                    "[lens-rt] autosave_failed_turn_done task=%s session=%s",
                    task_id[:8],
                    failed_save_session_id,
                )
            except Exception:
                logger.exception(
                    "[lens-rt] autosave after failed send failed task=%s",
                    task_id[:8],
                )
            try:
                provider_requests_this_turn = (
                    agent.provider_request_count_for_turn(turn_id)
                    if hasattr(agent, "provider_request_count_for_turn")
                    else 0
                )
                provider_requests_total = (
                    getattr(agent, "provider_request_count", None)
                    if hasattr(agent, "provider_request_count")
                    else None
                )
                outbound_ai_requests_this_turn = (
                    agent.outbound_ai_request_count_for_turn(turn_id)
                    if hasattr(agent, "outbound_ai_request_count_for_turn")
                    else 0
                )
                outbound_ai_requests_total = (
                    getattr(agent, "outbound_ai_request_count", None)
                    if hasattr(agent, "outbound_ai_request_count")
                    else None
                )
                outbound_log = list(getattr(agent, "_outbound_ai_request_log", []) or [])
                logger.error(
                    "[lens-rt] turn_failed diagnostics task=%s error_type=%s error=%r "
                    "provider_requests_turn=%d provider_requests_total=%s "
                    "outbound_ai_requests_turn=%d outbound_ai_requests_total=%s "
                    "last_outbound_ai_requests=%s",
                    task_id[:8],
                    type(e).__name__,
                    str(e),
                    provider_requests_this_turn,
                    provider_requests_total,
                    outbound_ai_requests_this_turn,
                    outbound_ai_requests_total,
                    outbound_log[-3:],
                )
            except Exception:
                logger.exception("[lens-rt] failed to log turn failure diagnostics")
            try:
                _emit_frontend_event(
                    app_handle,
                    "turn_complete",
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime,
                            "turn_complete",
                            {
                                "task_id": task_id,
                                "status": "error",
                                "error": str(e),
                            },
                            task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('turn_complete' error) failed")
            release_turn_state("error")
        finally:
            # Clear the in-flight handle so the next send_message can run.
            release_turn_state("finally")

    task = asyncio.create_task(_run_turn(), name=f"send_message:{task_id[:8]}")
    if runtime is not None:
        runtime.active_task = task
        runtime.active_task_id = task_id
        runtime.active_turn_id = turn_id
    if turn_session_id is None:
        _set_active_send_task(task)
        _set_active_send_task_id(task_id)
    if turn_session_id is not None:
        _record_and_emit_ui_event(
            app_handle,
            make_ui_event(
                session_id=turn_session_id,
                kind="runtime_state",
                turn_id=turn_id,
                payload={
                    "running": True,
                    "task_id": task_id,
                    "active_task_id": task_id,
                    "reason": "send_started",
                },
            ),
        )
        _emit_change(app_handle, "sessions_changed", {
            "id": turn_session_id,
            "running": True,
            "task_id": task_id,
        })
    return SendStartResult(task_id=task_id)


async def continue_session(
    body: ContinueSessionArgs,
    app_handle: AppHandle,
) -> SendStartResult:
    """Replay the latest user turn that never reached an assistant message.

    The frontend Play button uses this to continue a stalled/failed session.
    It deliberately reuses send_message so tokens, tool events, snapshots,
    overseer events, counters, and autosave all stay on the normal path.
    """

    session_id = body.session_id
    if not session_id:
        raise RuntimeError("continue_session requires a session_id")
    if not (SESSIONS_ROOT / session_id / "meta.json").exists():
        raise RuntimeError(f"session not found: {session_id}")

    runtime = _runtime_for_optional(session_id)
    if runtime is not None and runtime.agent is None:
        await _load_session(
            LoadSessionArgs(
                session_id=session_id,
                navigation_epoch=body.navigation_epoch,
                navigation_client_id=body.navigation_client_id,
            ),
            app_handle,
        )
        runtime = _runtime_for_optional(session_id)
    active_task = runtime.active_task if runtime is not None else None
    if active_task is not None and not active_task.done():
        raise RuntimeError("session is already running")

    replayable = None
    runner = runtime.runner if runtime is not None else None
    if runner is not None and hasattr(runner, "_latest_replayable_authored_message"):
        content = runner._latest_replayable_authored_message()
        if isinstance(content, str) and content.strip():
            replayable = (getattr(runner, "active_turn_id", None) or uuid.uuid4().hex, content)
    if replayable is None:
        raise RuntimeError("no interrupted user turn to continue")
    replay_turn_id, content = replayable
    logger.info(
        "[lens-rt] continue_session session=%s replay_of=%s chars=%d",
        session_id,
        replay_turn_id[:8],
        len(content),
    )
    return await send_message(
        SendArgs(
            content=content,
            mode=None,
            session_id=session_id,
            navigation_epoch=body.navigation_epoch,
            navigation_client_id=body.navigation_client_id,
            render_user_message=False,
            replay_of_turn_id=replay_turn_id,
            queue_kind="continue",
        ),
        app_handle,
    )


async def set_step_simulator_mode(
    body: SetStepSimulatorModeArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        return {"session_id": None, "enabled": False}
    _step_simulator_enabled_by_session[session_id] = bool(body.enabled)
    resolved = 0
    if not body.enabled:
        resolved = _resolve_step_simulator_pending_for_session(session_id, "sandbox")
        if resolved:
            logger.info(
                "[step-sim] resolved %d pending choices on disable session=%s",
                resolved,
                session_id,
            )
    _emit_change(
        app_handle,
        "step_simulator_mode_changed",
        {
            "session_id": session_id,
            "enabled": bool(body.enabled),
            "resolved_pending": resolved,
        },
    )
    return {
        "session_id": session_id,
        "enabled": bool(body.enabled),
        "resolved_pending": resolved,
    }


async def resolve_step_simulator_choice(
    body: ResolveStepSimulatorChoiceArgs,
    app_handle: AppHandle,
) -> bool:
    choice = body.choice.strip().lower()
    if choice not in {"simulation", "sandbox"}:
        raise RuntimeError(f"unknown step simulator choice: {body.choice}")
    return _resolve_step_simulator_pending_choice(body.trigger_id, choice)
