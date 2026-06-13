from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import time
import uuid
from typing import Any, TYPE_CHECKING

import lens.protocol as lens_protocol
from lens.appspace import SESSIONS_ROOT
from lens.bridge_defaults import DEFAULT_STARTING_CWD
from lens.bridge_runtime_cache import _cache_touch
from lens.bridge_state import (
    accept_frontend_navigation as _accept_frontend_navigation,
    current_session_id,
    is_stale_frontend_navigation as _is_stale_frontend_navigation,
)
from lens.bridge_stores import SESSION_EVENT_STORE
from lens.direct_agent import LensAgent
from lens.log_bridge import install_frontend_log_handler
from lens.runtime_registry import _runtime_for_optional, _runtime_running
from lens.schemas import InitArgs, InitResult, MediaAttachment
from lens.session_manifest import ensure_manifest
from pactree.components import Component as PactComponent

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _bridge_bind_current_runtime(session_id: str | None) -> None:
    from lens import bridge

    bridge._bind_current_runtime(session_id)


def _profile_helpers() -> Any:
    from lens.bridge_parts import profiles

    return profiles


def _session_helpers() -> Any:
    from lens.bridge_parts import sessions

    return sessions


def _session_runner_helpers() -> Any:
    from lens.bridge_parts import session_runner

    return session_runner


def _profile_auxiliaries(profile: dict[str, Any]) -> dict[str, Any]:
    return _profile_helpers()._profile_auxiliaries(profile)


def _normalise_profile_bundle(profile_id: str, bundle: dict[str, Any]) -> dict[str, Any]:
    return _profile_helpers()._normalise_profile_bundle(profile_id, bundle)


def _profile_bundle_for_execution(session_id: str | None = None) -> tuple[str, dict[str, Any]]:
    return _profile_helpers()._profile_bundle_for_execution(session_id)


def _session_profile_bundle(session_id: str | None) -> tuple[str, dict[str, Any]] | None:
    return _profile_helpers()._session_profile_bundle(session_id)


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


def _apply_project_workspace(wrapper: Any, session_id: str | None, *, seed_cwd: bool) -> None:
    return _session_helpers()._apply_project_workspace(
        wrapper,
        session_id,
        seed_cwd=seed_cwd,
    )


def _compose_session_instructions(profile: dict[str, Any], session_id: str | None) -> str:
    return _session_helpers()._compose_session_instructions(profile, session_id)


def _instantiate_scaffolds(
    scaffold_ids: list[str],
    *,
    configs: dict[str, Any] | None = None,
    session_id: str | None = None,
) -> list[Any]:
    from lens.bridge_parts.scaffolds import _instantiate_scaffolds as instantiate

    return instantiate(scaffold_ids, configs=configs, session_id=session_id)


def _ensure_task_control_bus_bridge(app_handle: AppHandle, appspace_name: str) -> None:
    return _session_runner_helpers()._ensure_task_control_bus_bridge(
        app_handle,
        appspace_name,
    )


def _scaffold_appspace_for_runtime(runtime: Any | None) -> str:
    return _session_runner_helpers()._scaffold_appspace_for_runtime(runtime)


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

    from lens.egregore_surface import raw_context

    inner_ctx = raw_context(agent._agent)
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
    # First-delta to last-delta span == how long the model reasoned.
    entry["last_delta_ms"] = timestamp_ms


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
        started_ms = int(entry.get("timestamp") or time.time() * 1000)
        last_delta_ms = entry.get("last_delta_ms")
        duration_ms = (
            max(0, int(last_delta_ms) - started_ms)
            if isinstance(last_delta_ms, (int, float))
            else None
        )
        messages.append({
            "id": f"response-segment:{display_ref or uuid.uuid4().hex}",
            "role": "assistant",
            "content": content,
            "timestamp": started_ms,
            "renderKind": render_kind,
            "xmlKind": "none",
            "metadata": {
                "channel": lens_protocol.CHANNEL_REASONING,
                "visibility": visibility,
                "display_ref": display_ref or None,
                "pending_ref": entry.get("pending_ref") or display_ref or None,
                "source": "turn_complete_reasoning",
                "chunk_msg_id": display_ref or None,
                "reasoning_duration_ms": duration_ms,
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
    from lens.egregore_surface import bound_pact_path

    pact_path = SESSIONS_ROOT / session_id / "pact" / "session.pact"
    try:
        bound = bound_pact_path(agent._agent)
    except Exception:
        return False
    if not bound:
        return False
    try:
        bound_path = bound.resolve()
        expected_path = pact_path.resolve()
    except Exception:
        bound_path = bound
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
        else body.session_id or current_session_id()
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
            _bridge_bind_current_runtime(target_session_id)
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
        _bridge_bind_current_runtime(runtime.session_id)
    else:
        _draft_agent = wrapper
    _ensure_task_control_bus_bridge(
        app_handle, _scaffold_appspace_for_runtime(runtime)
    )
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
