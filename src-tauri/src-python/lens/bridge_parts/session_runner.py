"""Session Runner bridge shard.

Loaded by lens.bridge with an explicit shared namespace during the transition
from the original monolith to domain service modules.
"""

from __future__ import annotations

import asyncio
import inspect
import time
from pathlib import Path
from typing import Any

from lens.event_store import is_persistable_event_kind
from lens.schemas import MediaAttachment
from pactree.components import Component as PactComponent

CHAT_TOOL_EVENT_KINDS = ["tool_start", "tool_end", "tool_event", "tool_error"]


async def _wait_for_stopping_runtime_idle(
    runtime: Any,
    *,
    session_id: str | None,
    timeout_seconds: float = 10.0,
) -> None:
    """Wait for a stopped runner's underlying agent turn to finish unwinding."""

    deadline = time.monotonic() + timeout_seconds
    while runtime is not None and runtime.is_running:
        if time.monotonic() >= deadline:
            raise RuntimeError(
                "session is still stopping; wait for cleanup to finish before sending again"
            )
        await asyncio.sleep(0.05)
    logger.info("[session] stopped runtime is idle; continuing send session=%s", session_id)


def _cancel_agent_context(agent: Any, *, reason: str, source: str) -> Any:
    """Call Context.cancel using the signature supported by this PACT runtime."""

    inner_ctx = getattr(agent._agent.context, "_context", agent._agent.context)
    cancel = getattr(inner_ctx, "cancel", None)
    if not callable(cancel):
        return None

    try:
        params = inspect.signature(cancel).parameters
    except (TypeError, ValueError):
        params = {}

    kwargs: dict[str, str] = {}
    if "reason" in params:
        kwargs["reason"] = reason
    if "source" in params:
        kwargs["source"] = source
    return cancel(**kwargs)


def _append_deduped_stream_text(existing: str, delta: str) -> str:
    if not existing:
        return delta
    if not delta:
        return existing
    if existing.endswith(delta):
        return existing
    if delta.startswith(existing):
        return delta
    max_overlap = min(len(existing), len(delta))
    for size in range(max_overlap, 0, -1):
        if existing.endswith(delta[:size]):
            return existing + delta[size:]
    return existing + delta


def _compose_send_content_with_attachments(
    content: str,
    attachments: list[MediaAttachment] | None,
    *,
    session_id: str | None,
) -> str | list[str | PactComponent]:
    if not attachments:
        return content
    if not session_id:
        raise RuntimeError("media attachments require a session_id")

    from egregore import AudioContent, ImageContent

    parts: list[str | PactComponent] = []
    text = str(content or "").strip()
    if text:
        parts.append(text)
    for attachment in attachments:
        path = attachment.path
        if not path:
            raise ValueError("media attachment requires path")
        kind = str(attachment.media_kind or "").strip().lower()
        mime_type = attachment.mime_type
        label = attachment.label
        kwargs: dict[str, str] = {
            key: value
            for key, value in {
                "session_id": session_id,
                "mime_type": mime_type,
                "label": label,
            }.items()
            if value is not None
        }
        if kind == "audio" or (
            isinstance(mime_type, str) and mime_type.startswith("audio/")
        ):
            parts.append(AudioContent.from_file(path, **kwargs))
        else:
            parts.append(ImageContent.from_file(path, **kwargs))
    return parts


def _remember_reasoning_segment(
    segments: dict[str, dict[str, Any]],
    *,
    session_id: str | None,
    turn_id: str,
    delta: str,
    visibility: str | None,
    display_ref: str | None,
    pending_ref: str | None,
    timestamp_ms: int,
) -> None:
    key = (
        display_ref
        or pending_ref
        or (
            f"assistant-delta:{session_id}:{turn_id}:reasoning"
            if session_id
            else f"provider-reasoning:{turn_id}"
        )
    )
    entry = segments.setdefault(
        key,
        {
            "display_ref": key,
            "pending_ref": pending_ref or key,
            "content": "",
            "timestamp": timestamp_ms,
            "visibility": visibility or "displayable",
        },
    )
    if str(visibility or "").lower() == "opaque":
        entry["visibility"] = "opaque"
        entry["content"] = "opaque"
        return
    entry["content"] = _append_deduped_stream_text(
        str(entry.get("content") or ""),
        delta,
    )


def _reasoning_segment_messages(
    segments: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    for entry in segments.values():
        content = str(entry.get("content") or "")
        if not content.strip():
            continue
        display_ref = str(entry.get("display_ref") or "")
        visibility = str(entry.get("visibility") or "displayable")
        render_kind = (
            "provider_reasoning_opaque"
            if visibility.lower() == "opaque"
            else "provider_reasoning"
        )
        messages.append({
            "id": f"response-segment:{display_ref or uuid.uuid4().hex}",
            "role": "assistant",
            "content": content,
            "timestamp": int(entry.get("timestamp") or time.time() * 1000),
            "renderKind": render_kind,
            "xmlKind": "none",
            "metadata": {
                "channel": "reasoning",
                "visibility": visibility,
                "display_ref": display_ref or None,
                "pending_ref": entry.get("pending_ref") or display_ref or None,
                "source": "turn_complete_reasoning",
                "chunk_msg_id": display_ref or None,
            },
        })
    return messages


def _profile_mount_payload(profile_data: dict[str, Any]) -> dict[str, Any]:
    """Fields that require a mounted LensAgent/scaffold rebuild when changed."""

    return {
        "provider": profile_data.get("provider") or "",
        "scaffolds": list(profile_data.get("scaffolds") or []),
        "scaffold_profile_id": profile_data.get("scaffold_profile_id") or None,
        "scaffold_configs": profile_data.get("scaffold_configs") or {},
        "auxiliaries": _profile_auxiliaries(profile_data),
    }


def _profile_mount_fingerprint(profile_data: dict[str, Any]) -> str:
    encoded = json.dumps(
        _profile_mount_payload(profile_data),
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha1(encoded.encode("utf-8")).hexdigest()


def _mark_agent_profile_mount(
    agent: Any,
    profile_id: str,
    profile_data: dict[str, Any],
) -> None:
    try:
        setattr(agent, "_lens_profile_id", profile_id)
        setattr(agent, "_lens_profile_mount_fingerprint", _profile_mount_fingerprint(profile_data))
        set_lens_profile_state = getattr(agent, "set_lens_profile_state", None)
        if callable(set_lens_profile_state):
            set_lens_profile_state(profile_id, profile_data)
    except Exception:
        logger.exception("Failed to mark LensAgent profile mount")


def _agent_matches_profile_mount(
    agent: Any,
    profile_id: str,
    profile_data: dict[str, Any],
) -> bool:
    provider = profile_data.get("provider") or ""
    scaffolds = list(profile_data.get("scaffolds") or [])
    if getattr(agent, "provider", None) != provider:
        return False
    if set(getattr(agent, "scaffold_types", []) or []) != set(scaffolds):
        return False

    expected = _profile_mount_fingerprint(profile_data)
    mounted = getattr(agent, "_lens_profile_mount_fingerprint", None)
    if mounted:
        return mounted == expected

    # Older live agents were only identified by provider + scaffold ids.
    # If the desired profile has scaffold config, refusing reuse is the only
    # safe option: shell(default) and shell(managed) share the same id.
    if profile_data.get("scaffold_configs") or _profile_auxiliaries(profile_data):
        logger.warning(
            "[profile] mounted agent has no profile fingerprint; rebuilding profile=%s",
            profile_id,
        )
        return False
    return True


def _agent_is_bound_to_session_pact(agent: Any, session_id: str | None) -> bool:
    if not session_id:
        return True
    pact_path = SESSIONS_ROOT / session_id / "pact" / "session.pact"
    try:
        ctx = getattr(agent._agent.context, "_context", agent._agent.context)
        bound = getattr(ctx, "_pact_file_path", None)
    except Exception:
        return False
    if not bound:
        return False
    try:
        bound_path = Path(str(bound)).expanduser().resolve()
        expected_path = pact_path.resolve()
    except Exception:
        bound_path = Path(str(bound))
        expected_path = pact_path
    if bound_path != expected_path:
        return False
    return pact_path.exists()


async def init_agent(body: InitArgs, app_handle: AppHandle) -> InitResult:
    """Create an agent for the given provider + scaffolds.

    Idempotent when both `provider` and the set of `scaffolds` match the
    running agent. Any change tears down the old agent and builds a new one,
    which resets conversation history — the frontend clears its message list.
    """
    install_frontend_log_handler(app_handle)
    _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    global _draft_agent
    target_session_id = (
        body.session_id
        if body.navigation_epoch is not None or body.navigation_client_id is not None
        else body.session_id or _current_session_id
    )
    profile_id, profile_data = _profile_bundle_for_execution(target_session_id)
    requested_scaffolds = list(profile_data.get("scaffolds") or body.scaffolds or [])
    provider = profile_data.get("provider") or body.provider or ""
    if _session_profile_bundle(target_session_id) is not None:
        requested_scaffolds = list(profile_data.get("scaffolds") or requested_scaffolds)
        provider = profile_data.get("provider") or provider
    runtime = _runtime_for_optional(target_session_id)
    current_agent = runtime.agent if runtime is not None else _draft_agent

    if (
        current_agent is not None
        and _agent_matches_profile_mount(current_agent, profile_id, profile_data)
    ):
        agent_settings = profile_data.get("agent_settings") or {}
        try:
            updates = dict(agent_settings or {})
            updates["instructions"] = _compose_session_instructions(
                profile_data,
                target_session_id,
            )
            current_agent.update_settings(updates)
            _mark_agent_profile_mount(current_agent, profile_id, profile_data)
        except Exception:
            logger.exception("Failed to apply profile settings during init_agent reuse")
        if target_session_id is not None:
            if runtime is not None:
                runtime.profile_id = profile_id
            _apply_project_workspace(current_agent, target_session_id, seed_cwd=False)
            _bind_current_runtime(target_session_id)
        return InitResult(
            agent_id=current_agent.agent_id,
            provider=current_agent.provider,
            scaffolds=current_agent.scaffold_types,
            snapshot=current_agent.snapshot(include_file_tree=False),
            session_id=target_session_id,
            active_task_id=runtime.active_task_id if runtime is not None else None,
            running=_runtime_running(runtime),
            profile_id=profile_id,
            profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
        )

    if current_agent is not None:
        logger.info(
            "Rebuilding agent: provider %s → %s, scaffolds %s → %s, profile=%s",
            current_agent.provider, provider, current_agent.scaffold_types, requested_scaffolds, profile_id,
        )
        await current_agent.shutdown()
        if runtime is not None:
            runtime.agent = None
        elif _draft_agent is current_agent:
            _draft_agent = None

    # Boot from the selected session's profile snapshot. `_active_profile_id`
    # is only the new-chat default and must not leak into existing sessions.
    cfgs = profile_data.get("scaffold_configs") or {}
    scaffold_instances = _instantiate_scaffolds(
        requested_scaffolds, configs=cfgs, session_id=target_session_id,
    )
    instructions = _compose_session_instructions(profile_data, target_session_id)
    logger.info(
        "Booting LensAgent (provider=%s, scaffolds=%s, profile=%s, session=%s)",
        provider, requested_scaffolds, profile_id, target_session_id,
    )
    manifest = ensure_manifest(
        SESSIONS_ROOT,
        target_session_id,
        profile_id=profile_id,
        scaffold_storage_root=str(SESSIONS_ROOT / target_session_id / "scaffolds")
        if target_session_id
        else None,
    ) if target_session_id is not None else None
    # Lens owns the session folder. Egregore gets both its durable session id
    # and the Lens session root so two host apps never share storage by default.
    wrapper = LensAgent(
        provider=provider,
        scaffolds=scaffold_instances,
        instructions=instructions,
        agent_id=manifest.history_id if manifest is not None else None,
        session_id=target_session_id,
        session_storage_root=SESSIONS_ROOT,
        auxiliaries=_profile_auxiliaries(profile_data),
    )
    _mark_agent_profile_mount(wrapper, profile_id, profile_data)
    _apply_project_workspace(wrapper, target_session_id, seed_cwd=True)
    _seed_default_cwd(wrapper)
    # Apply this session profile's agent_settings (max_tool_hops etc.).
    agent_settings = profile_data.get("agent_settings") or {}
    if agent_settings:
        try:
            wrapper.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to apply agent_settings during init_agent")
    if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        try:
            await wrapper.shutdown()
        except Exception:
            logger.exception("shutdown of stale initialized agent failed")
        raise RuntimeError(f"stale init_agent navigation ignored: {target_session_id}")
    if runtime is not None:
        runtime.agent = wrapper
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
        _cache_touch(runtime.session_id, wrapper)
        _write_session_profile_snapshot(runtime.session_id, profile_id, profile_data)
        _bind_current_runtime(runtime.session_id)
    else:
        _draft_agent = wrapper
    return InitResult(
        agent_id=wrapper.agent_id,
        provider=wrapper.provider,
        scaffolds=wrapper.scaffold_types,
        snapshot=wrapper.snapshot(include_file_tree=False),
        session_id=target_session_id,
        active_task_id=runtime.active_task_id if runtime is not None else None,
        running=_runtime_running(runtime),
        profile_id=profile_id,
        profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
    )


def _seed_default_cwd(wrapper: LensAgent) -> None:
    """Plant DEFAULT_STARTING_CWD into the IPS *and* mirror it into
    each Shell scaffold's local state on a fresh agent. Without the
    mirror, Shell's __init__ already snapshotted os.getcwd() (the
    Lens process launch dir, e.g. src-tauri/) into
    state.current_directory before the agent reference was wired —
    seeding only the IPS leaves Shell + the StatusBar showing the
    wrong dir.

    Idempotent — won't overwrite a cwd that's already been set
    (e.g. by a freshly-restored session that's already pushed its
    own value through set_workspace_cwd)."""
    try:
        store = wrapper._agent.state.store
        if not store.get("cwd"):
            wrapper.set_workspace_cwd(DEFAULT_STARTING_CWD)
            logger.debug("[session] seeded default cwd: %s", DEFAULT_STARTING_CWD)
    except Exception:
        logger.exception("[session] failed to seed default cwd")


def _latest_replayable_user_turn(session_id: str) -> tuple[str, str] | None:
    """Return the newest user turn that has not produced an assistant message.

    This is intentionally derived from the durable UI event stream instead of
    chat rows. The Play button should continue the actual session lane, not
    whatever the current projection happens to display.
    """

    events = SESSION_EVENT_STORE.window(session_id, before=20000, after=0)
    if not events:
        return None

    turn_order: list[str] = []
    turns: dict[str, dict[str, Any]] = {}
    for event in events:
        turn_id = event.turn_id or event.event_id
        if turn_id not in turns:
            turns[turn_id] = {
                "user_content": None,
                "has_assistant": False,
            }
            turn_order.append(turn_id)
        record = turns[turn_id]
        if event.kind == "user_message":
            message = event.payload.get("message") if isinstance(event.payload, dict) else None
            if isinstance(message, dict):
                content = message.get("content")
                if isinstance(content, str) and content.strip():
                    record["user_content"] = content
        elif event.kind == "assistant_message":
            record["has_assistant"] = True

    for turn_id in reversed(turn_order):
        record = turns[turn_id]
        content = record.get("user_content")
        if isinstance(content, str) and content.strip() and not record.get("has_assistant"):
            return turn_id, content
    return None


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
    global _current_session_id, _draft_agent, _active_send_task, _active_send_task_id

    _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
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
        else body.session_id or _current_session_id
    )
    runtime = _runtime_for_optional(turn_session_id)
    if runtime is not None:
        agent = runtime.agent
    elif turn_session_id is None:
        # Draft lane: no durable session exists yet, so the pre-mint agent
        # created by init_agent is the only valid execution handle.
        agent = _draft_agent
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
            await load_session(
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
            await load_session(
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
            if _draft_agent is agent:
                _draft_agent = None
            agent = None
        if agent is None:
            raise RuntimeError("agent profile changed — call init_agent before sending")

    # Durable sessions now serialize sends inside Egregore's SessionRunner.
    # Draft sends still reject overlap because a draft has no stable session
    # lane to enqueue into until the first turn mints one.
    active_task = runtime.active_task if runtime is not None else _active_send_task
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
        global _current_session_id, _active_send_task, _active_send_task_id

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
        runtime_released = False

        logger.info(
            "[lens-rt] task_started task=%s since_dispatch_ms=%d",
            task_id[:8],
            int((task_started_at - dispatch_started_at) * 1000),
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
            global _active_send_task, _active_send_task_id

            if runtime_released:
                return
            runtime_released = True
            if _active_send_task_id == task_id:
                _active_send_task = None
                _active_send_task_id = None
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

        def on_token(raw_delta: Any) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late token for stopped task=%s", task_id[:8])
                return
            channel: str | None = None
            visibility: str | None = None
            display_ref: str | None = None
            pending_ref: str | None = None
            delta_value: Any = raw_delta
            if isinstance(raw_delta, dict):
                delta_value = raw_delta.get("delta") or raw_delta.get("content") or raw_delta.get("text") or ""
                raw_channel = raw_delta.get("channel") or raw_delta.get("kind") or raw_delta.get("type")
                if raw_channel is not None:
                    channel = str(raw_channel)
                raw_visibility = raw_delta.get("visibility")
                if raw_visibility is not None:
                    visibility = str(raw_visibility)
                raw_display_ref = raw_delta.get("display_ref")
                raw_chunk_msg_id = raw_delta.get("chunk_msg_id")
                if raw_display_ref or raw_chunk_msg_id:
                    display_ref = str(raw_display_ref or raw_chunk_msg_id)
                raw_pending_ref = raw_delta.get("pending_ref")
                if raw_pending_ref or raw_chunk_msg_id:
                    pending_ref = str(raw_pending_ref or raw_chunk_msg_id)
            delta = delta_value if isinstance(delta_value, str) else str(delta_value or "")
            if not delta:
                return
            if channel in {
                "reasoning",
                "reasoning_content",
                "thinking",
                "thought",
            }:
                channel = "reasoning"
            if channel == "reasoning":
                _remember_reasoning_segment(
                    _reasoning_segments,
                    session_id=turn_session_id,
                    turn_id=turn_id,
                    delta=delta,
                    visibility=visibility,
                    display_ref=display_ref,
                    pending_ref=pending_ref,
                    timestamp_ms=int(time.time() * 1000),
                )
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
            if turn_session_id is not None:
                _record_and_emit_ui_event(
                    app_handle,
                    token_event(
                        turn_session_id,
                        delta,
                        turn_id=turn_id,
                        channel=channel,
                        visibility=visibility,
                        display_ref=display_ref,
                        pending_ref=pending_ref,
                    ),
                )
            if turn_session_id is None:
                payload = {"delta": delta}
                if channel:
                    payload["channel"] = channel
                if visibility:
                    payload["visibility"] = visibility
                if display_ref:
                    payload["display_ref"] = display_ref
                if pending_ref:
                    payload["pending_ref"] = pending_ref
                try:
                    _emit_frontend_event(
                        app_handle,
                        "token",
                        json.dumps(
                            _make_runtime_event(turn_runtime, "token", payload, task_id=task_id)
                        ),
                    )
                except Exception:
                    logger.exception("emit('token') failed")

        def on_tool_event(payload: dict) -> None:
            if task_was_stopped():
                logger.info(
                    "[lens-rt] dropping late tool_event for stopped task=%s tool=%s",
                    task_id[:8],
                    payload.get("tool_name") or payload.get("name") or "",
                )
                return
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
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime, "tool_event", payload, task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('tool_event') failed")

        def on_snapshot(snap: dict) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late snapshot for stopped task=%s", task_id[:8])
                return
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
                    json.dumps(
                        _make_runtime_event(
                            turn_runtime, "snapshot", snap, task_id=task_id,
                        )
                    ),
                )
            except Exception:
                logger.exception("emit('snapshot') failed")

        def on_overseer_event(payload: dict) -> None:
            if task_was_stopped():
                logger.debug("[lens-rt] dropping late overseer_event for stopped task=%s", task_id[:8])
                return
            session_for_branch = turn_session_id or payload.get("session_id") or _current_session_id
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
            session_id = turn_session_id or payload.get("session_id") or _current_session_id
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
                on_token=on_token,
                on_tool_event=on_tool_event,
                on_snapshot=on_snapshot,
                on_overseer_event=on_overseer_event,
                on_overseer_step_choice=on_overseer_step_choice,
                queue_priority=body.queue_priority or "normal",
                queue_source=body.queue_source or "user",
                queue_kind=body.queue_kind or "message",
                replay_of_turn_id=body.replay_of_turn_id,
            )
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
                _bind_current_runtime(save_session_id)
                logger.info("[session] auto-minted session id %s", save_session_id)

            # Persist before terminal UI events. The live frontend is a view of
            # Pact, not a second transcript; if this fails, emit an error turn
            # instead of a success that disappears on hydration.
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
            except Exception:
                logger.exception("auto-save after send failed")
                raise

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

            if turn_session_id is not None:
                reasoning_messages = _reasoning_segment_messages(_reasoning_segments)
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
                            msg.model_dump(),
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
                                "message": msg.model_dump(),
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
                    _bind_current_runtime(failed_save_session_id)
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
        _active_send_task = task
        _active_send_task_id = task_id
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
        await load_session(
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
    session_id = body.session_id or _current_session_id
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
    global _draft_agent, _active_send_task, _active_send_task_id
    session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(session_id)
    lens_task = getattr(runtime, "lens_task", None) if runtime is not None else (
        _active_send_task if session_id is None else None
    )
    lens_tid = getattr(runtime, "lens_task_id", None) if runtime is not None else (
        _active_send_task_id if session_id is None else None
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
        _draft_agent if session_id is None else None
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
        _draft_agent = None
    if _active_send_task_id == tid:
        _active_send_task = None
        _active_send_task_id = None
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
    session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else (
        _draft_agent if session_id is None else None
    )
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent first")

    task = runtime.active_task if runtime is not None else (
        _active_send_task if session_id is None else None
    )
    in_flight = task is not None and not task.done()
    text = (body.text or "").strip()
    priority = body.priority if body.priority in ("now", "later") else "later"

    if not text:
        return InjectMessageResult(queued=False, in_flight=in_flight, priority=priority)

    # "now" is visible in chat immediately. "later" is accepted into the
    # runner queue without drawing an immediate user bubble; the queued-mode UI
    # owns that affordance.
    await send_message(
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
    global _current_session_id
    parent_session_id = body.session_id or _current_session_id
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
        or _active_profile_id
    )
    parent_profile_bundle = _profile_bundle_for_execution(parent_session_id)[1]

    fork_runtime = _runtime_for(fork_session_id)
    fork_runtime.agent = agent
    fork_runtime.profile_id = parent_profile_id
    fork_runtime.hydration_state = "ready"
    fork_runtime.active_task = None
    fork_runtime.active_task_id = None
    _bind_current_runtime(fork_session_id)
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
    events = SESSION_EVENT_STORE.list_kinds_after(
        body.session_id,
        [
            "user_message",
            "assistant_message",
            "tool_start",
            "tool_end",
            "tool_error",
        ],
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


async def get_cached_scaffolds(
    body: CachedScaffoldsArgs, app_handle: AppHandle
) -> CachedScaffoldsResult:
    return CachedScaffoldsResult(scaffolds=_read_cached_scaffolds_sql(body.session_id))


async def set_cached_scaffolds(
    body: SetCachedScaffoldsArgs, app_handle: AppHandle
) -> bool:
    return _write_cached_scaffolds_sql(body.session_id, body.scaffolds)


async def delete_cached_scaffolds(
    body: CachedScaffoldsArgs, app_handle: AppHandle
) -> bool:
    return _delete_cached_scaffolds_sql(body.session_id)


async def get_messages(body: SessionScopedArgs, app_handle: AppHandle) -> list[dict[str, Any]]:
    """Return the chat stream rebuilt from the agent's ProviderThread.

    Used by the frontend after load_session to repopulate ChatPane —
    Lens's local `items` React state isn't persisted, so on restore we
    rebuild it from the canonical message thread that was just restored
    into the agent.
    """
    session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(session_id)
    agent = runtime.agent if runtime is not None else (
        _draft_agent if session_id is None else None
    )
    if agent is None:
        return []
    return agent.chat_messages()


async def invoke_scaffold(
    body: InvokeScaffoldArgs, app_handle: AppHandle
) -> InvokeScaffoldResult:
    """User → scaffold direction. Calls a scaffold's @operation method
    directly, then returns the fresh snapshot. The LLM picks up the change
    on its next turn because the scaffold renders into the prompt."""
    session_id = body.session_id or _current_session_id
    if not session_id:
        raise RuntimeError("invoke_scaffold requires a session_id")
    runtime = _runtime_for(session_id)
    if runtime.agent is None:
        if (SESSIONS_ROOT / session_id / "meta.json").exists():
            await load_session(LoadSessionArgs(session_id=session_id), app_handle)
            runtime = _runtime_for(session_id)
        else:
            raise RuntimeError(f"session not found: {session_id}")
    agent = runtime.agent
    if agent is None:
        raise RuntimeError("agent not initialized for session")
    profile_id, profile_data = _profile_bundle_for_execution(session_id)
    runtime.profile_id = profile_id
    out = await agent.invoke_scaffold(body.scaffold_type, body.operation, body.params)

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
        ok=out["ok"], result=out.get("result"), snapshot=agent.snapshot()
    )
