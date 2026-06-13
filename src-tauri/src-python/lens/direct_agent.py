"""Direct Egregore runtime used by Lens command handlers.

This keeps the old command-facing shape small while removing the need for
the historical LensAgent wrapper as the execution object. The state that Lens
adds around Egregore is deliberately plain data; Egregore owns the agent,
session runner, history, and event stream.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

from .appspace import configure_egregore_appspace, egregore_session_roots

configure_egregore_appspace()

from egregore import Agent
from pactree.components import Component as PactComponent

from .agent_wrapper_parts.helpers import (
    _STREAM_TEXT_EVENT_NAMES,
    _absorb_agent_event,
    _derive_session_title,
    _event_error_message,
    _event_interrupted,
    _resolve_auxiliary_profiles,
    _event_updates_visible_state,
    _normalize_pact_tree,
    _normalise_lens_send_mode,
    _safe_jsonable,
)
from .context_artifact_reader import _messages_from_pact as _artifact_messages_from_pact
from .context_artifact_reader import _message_turns_from_pact
from .context_artifact_reader import _overseer_from_component_projection
from .context_artifact_reader import tool_calls_from_pact
from .context_serializer import serialize_context
from .egregore_surface import bound_pact_path, raw_context
# Direct submodule import: `from . import protocol` would hit the lazy
# `lens.__getattr__`, which imports bridge -> direct_agent (circular).
import lens.protocol as protocol
from .profile_settings import PAGER_AUXILIARY_KIND
from .scaffold_runtime import is_internal_scaffold, public_scaffold_ids

logger = logging.getLogger(__name__)


async def plan_comment_reply(
    project_id: str,
    slug: str,
    comment_id: str,
    body: str,
    kind: str = "plans",
    round: int | None = None,
) -> str:
    """Reply to a Project Wiki plan comment stored in the Lens project nerve center."""

    import importlib

    sessions = importlib.import_module("lens.bridge_parts.sessions")
    schemas = importlib.import_module("lens.schemas")
    result = await sessions.plan_comments_reply(
        schemas.ProjectPlanCommentReplyArgs(
            project_id=project_id,
            kind=kind,
            slug=slug,
            comment_id=comment_id,
            body=body,
            author=schemas.ProjectPlanCommentAuthor(type="agent", id="agent"),
            round=round,
        ),
        None,
    )
    return json.dumps({
        "project_id": result.project_id,
        "kind": result.kind,
        "slug": result.slug,
        "comment_id": comment_id,
        "open_count": result.open_count,
        "round": result.round,
    })


async def project_status_digest(project_id: str) -> str:
    """Return a project status digest from Lens project, session, ticket, and wiki state."""

    import importlib

    sessions = importlib.import_module("lens.bridge_parts.sessions")
    schemas = importlib.import_module("lens.schemas")
    result = await sessions.project_status_digest(
        schemas.ProjectStatusDigestArgs(project_id=project_id),
        None,
    )
    return json.dumps(result.model_dump(mode="json"))

DEFAULT_INSTRUCTIONS = "You are a helpful assistant running inside a desktop app."
LENS_DEFAULT_MAX_TOOL_HOPS: int | None = None
LENS_SEND_MAX_ATTEMPTS = 3
LENS_SEND_RETRY_BASE_DELAY_SECONDS = 0.75
LENS_STREAM_IDLE_TIMEOUT_SECONDS = 45.0
LENS_STREAM_TURN_TIMEOUT_SECONDS = 180.0
SCAFFOLD_RUNTIME_INSTRUCTIONS_MARKER = "## How scaffolds work in this runtime"


def _stream_event_debug_summary(ev: Any) -> tuple[str, int, str | None]:
    name = type(ev).__name__
    text = getattr(ev, "text", None)
    if not isinstance(text, str):
        text = getattr(ev, "delta", None)
    text_len = len(text) if isinstance(text, str) else 0
    metadata = getattr(ev, "metadata", None)
    channel = metadata.get("channel") if isinstance(metadata, dict) else None
    if channel is None and hasattr(ev, "channel"):
        channel = getattr(ev, "channel")
    return name, text_len, str(channel) if channel is not None else None


def _read_json_file(path: Path) -> dict[str, Any]:
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _stream_idle_timeout_seconds() -> float:
    raw = os.getenv("LENS_STREAM_IDLE_TIMEOUT_SECONDS")
    if raw is None:
        return LENS_STREAM_IDLE_TIMEOUT_SECONDS
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        logger.warning(
            "[direct-agent] invalid LENS_STREAM_IDLE_TIMEOUT_SECONDS=%r; using %.1fs",
            raw,
            LENS_STREAM_IDLE_TIMEOUT_SECONDS,
        )
        return LENS_STREAM_IDLE_TIMEOUT_SECONDS


def _stream_turn_timeout_seconds() -> float:
    raw = os.getenv("LENS_STREAM_TURN_TIMEOUT_SECONDS")
    if raw is None:
        return LENS_STREAM_TURN_TIMEOUT_SECONDS
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        logger.warning(
            "[direct-agent] invalid LENS_STREAM_TURN_TIMEOUT_SECONDS=%r; using %.1fs",
            raw,
            LENS_STREAM_TURN_TIMEOUT_SECONDS,
        )
        return LENS_STREAM_TURN_TIMEOUT_SECONDS


async def _close_stream_iterator(stream_iterator: Any) -> None:
    close = getattr(stream_iterator, "aclose", None)
    if not callable(close):
        return
    try:
        result = close()
        if inspect.isawaitable(result):
            await result
    except Exception:
        logger.debug("[direct-agent] stream iterator close failed", exc_info=True)


def _stream_wait_timeout(
    *,
    idle_timeout: float,
    turn_timeout: float,
    stream_started_at: float,
) -> float | None:
    wait_timeout = idle_timeout if idle_timeout > 0 else None
    if turn_timeout > 0:
        remaining = turn_timeout - (time.monotonic() - stream_started_at)
        if remaining <= 0:
            return 0.0
        wait_timeout = min(wait_timeout, remaining) if wait_timeout is not None else remaining
    return wait_timeout


def _compose_scaffold_runtime_instructions(base: str, scaffolds: list[Any]) -> str:
    """Add Lens scaffold guidance to the prompt sent to Egregore.

    Profile/session instructions stay raw in Lens metadata. This composed form
    is only for the live Egregore Agent config so the provider sees the mounted
    scaffold semantics and operation names.
    """

    if not scaffolds or SCAFFOLD_RUNTIME_INSTRUCTIONS_MARKER in base:
        return base

    from egregore.core.context_scaffolds import get_scaffold_operations

    sections = [base.rstrip(), "", SCAFFOLD_RUNTIME_INSTRUCTIONS_MARKER]
    sections.append(
        "Scaffolds are stateful workspace components rendered as XML blocks in "
        "the system message above (for example `<shell ...>`, "
        "`<file_manager ...>`, `<internal_notes ...>`)."
    )
    sections.append("")
    sections.append(
        "1. The XML is live. It is re-rendered with current state at the start "
        "of every turn. After a tool call mutates a scaffold, the following "
        "turn shows the updated state automatically."
    )
    sections.append(
        "2. You and the user share these scaffolds. Mutations by either side "
        "are visible in the shared workspace."
    )
    sections.append(
        "3. Viewport-control operations such as scroll/show-recent/clear-history "
        "only change which historical slice is rendered next turn. They do not "
        "refresh state; state is already current."
    )
    sections.append("")
    sections.append("## Available scaffolds")
    sections.append("")

    for scaffold in scaffolds:
        type_name = getattr(scaffold, "type", type(scaffold).__name__)
        cls_doc = (scaffold.__class__.__doc__ or "").strip()
        short_doc = cls_doc.split("\n\n", 1)[0].replace("\n    ", " ").strip()
        sections.append(f"### `{type_name}`")
        if short_doc:
            sections.append(short_doc)

        try:
            operations = get_scaffold_operations(scaffold)
        except Exception:
            operations = {}

        if operations:
            sections.append("")
            sections.append("Operations:")
            for op_name, meta in operations.items():
                desc = (getattr(meta, "description", "") or "").strip().split("\n", 1)[0]
                params_obj = getattr(meta, "parameters", None)
                params = ", ".join(params_obj.keys()) if params_obj else ""
                tool_name = f"{type_name}_{op_name}"
                sig = f"`{tool_name}({params})`"
                sections.append(f"- {sig} - {desc}" if desc else f"- {sig}")
        sections.append("")

    return "\n".join(sections).rstrip() + "\n"


def _resolve_transaction_history_path(
    session_dir: Path,
    meta: dict[str, Any],
) -> Path | None:
    candidates: list[Path] = []
    for raw_current in (
        meta.get("current_pact_path"),
        meta.get("pact_file_path"),
        (meta.get("pact_cycle") or {}).get("path")
        if isinstance(meta.get("pact_cycle"), dict)
        else None,
    ):
        if raw_current:
            path = Path(str(raw_current)).expanduser()
            candidates.append(path if path.is_absolute() else session_dir / path)
    candidates.append(session_dir / "pact" / "session.pact")

    history_path = meta.get("history_path")
    if history_path:
        raw = Path(str(history_path)).expanduser()
        candidates.append(raw if raw.is_absolute() else session_dir / raw)

    manifest = _read_json_file(session_dir / "session_manifest.json")
    ids = [
        meta.get("history_id"),
        meta.get("session_id"),
        manifest.get("history_id"),
        manifest.get("session_id"),
        session_dir.name,
        meta.get("agent_id"),
        manifest.get("agent_id"),
    ]
    for value in ids:
        if not value:
            continue
        key = str(value)
        for egregore_sessions_root in egregore_session_roots():
            candidates.append(egregore_sessions_root / key / "head.json")
            candidates.append(egregore_sessions_root / key / "traces.jsonl")
    candidates.append(session_dir / "head.json")
    candidates.append(session_dir / "traces.jsonl")

    seen: set[str] = set()
    for candidate in candidates:
        marker = str(candidate)
        if marker in seen:
            continue
        seen.add(marker)
        if candidate.exists():
            return candidate
    return None


def _pact_cycle_meta(session_dir: Path) -> dict[str, Any]:
    pact_path = session_dir / "pact" / "session.pact"
    if not pact_path.exists():
        return {}
    try:
        from pactree import file as pact_file

        info = pact_file.open_head_fast(pact_path)
    except Exception:
        logger.debug("save_session: failed to read Pact cycle info", exc_info=True)
        return {}
    if not isinstance(info, dict):
        return {}
    manifest = info.get("manifest")
    head = info.get("head")
    manifest = manifest if isinstance(manifest, dict) else {}
    head = head if isinstance(head, dict) else {}

    def _int_value(*values: Any) -> int:
        for value in values:
            try:
                if value is not None:
                    return max(0, int(value))
            except (TypeError, ValueError):
                continue
        return 0

    head_count = _int_value(manifest.get("head_count"))
    commit_count = _int_value(manifest.get("commit_count"))
    frozen_cycle_count = _int_value(manifest.get("frozen_cycle_count"))
    cycle_range_count = _int_value(manifest.get("cycle_count"))
    current_cycle = _int_value(head.get("head_cycle"), head_count, commit_count)
    return {
        "current_cycle": current_cycle,
        "current_cycle_number": current_cycle,
        "current_cycle_source": "pact_head",
        "pact_cycle": {
            "current": current_cycle,
            "head_count": head_count,
            "commit_count": commit_count,
            "frozen_cycle_count": frozen_cycle_count,
            "cycle_range_count": cycle_range_count,
            "path": str(pact_path),
        },
    }


def _restore_scaffold_state_sidecar(agent: Agent, session_dir: Path) -> None:
    """Restore Lens-visible scaffold state without binding the Pact head.

    In Electron dev the compiled Lens projection module is not always present,
    and binding old Pact heads through pactree's Python/native fallback can hard
    crash the bridge. The sidecar is plain JSON, so it is the safe hydration path
    for file manager, shell, notes, and task list state.
    """

    history = getattr(agent, "history", None)
    restore = getattr(history, "_restore_live_scaffold_states_from_sidecar", None)
    if not callable(restore):
        return
    try:
        restore(session_dir / "scaffolds" / "state.json")
    except Exception:
        logger.exception("[session] scaffold sidecar restore failed")
    refresh = getattr(history, "_refresh_live_scaffold_projections", None)
    if callable(refresh):
        try:
            refresh()
        except Exception:
            logger.debug("[session] scaffold projection refresh failed", exc_info=True)


def _is_retryable_send_error(error: BaseException) -> bool:
    message = str(error).lower()
    if not message:
        return False
    if any(
        needle in message
        for needle in (
            "agent not initialized",
            "call init_agent first",
            "a turn is already in flight",
            "expected idle",
            "unknown send mode",
            "not supported",
            "invalid configuration",
            "authentication",
            "unauthorized",
            "forbidden",
            "missing a required argument",
            "parameter validation failed",
        )
    ):
        return False
    return any(
        needle in message
        for needle in (
            "timeout",
            "timed out",
            "temporarily unavailable",
            "try again",
            "connection",
            "network",
            "rate limit",
            "429",
            "503",
            "502",
            "504",
            "service unavailable",
            "server error",
            "streaming error",
            "provider error",
            "provider unavailable",
        )
    )


_lens_provenance_registered = False


def _ensure_lens_provenance() -> None:
    """Register the ring-wide provenance hook once per process.

    Anything Lens does outside a tool-dispatch window (respond_control,
    scaffold edits) resolves to ``user:<os user>``; the tool-dispatch window
    still wins for model actions (``agent:<id>``, unspoofable).
    """

    global _lens_provenance_registered
    if _lens_provenance_registered:
        return
    try:
        import getpass

        from egregore.hooks import provenance

        actor = f"user:{getpass.getuser() or 'lens'}"

        @provenance
        def lens_user(ctx):
            return actor

        _lens_provenance_registered = True
    except Exception:
        logger.debug("lens provenance hook registration failed", exc_info=True)


class DirectEgregoreAgent:
    """Small compatibility skin over a direct ``egregore.Agent``."""

    SETTINGS_FIELDS: tuple[str, ...] = (
        "instructions",
        "max_tool_executions",
        "max_tool_hops",
        "tool_retention",
        "token_budget",
        "reasoning",
        "reasoning_effort",
        "api_call_delay",
        "auxiliaries",
        "overseer_concurrency",
        "tool_wait_escalation",
    )

    def __init__(
        self,
        provider: str,
        scaffolds: list[Any] | None = None,
        instructions: str = DEFAULT_INSTRUCTIONS,
        agent_id: str | None = None,
        session_id: str | None = None,
        session_storage_root: str | Path | None = None,
        auxiliaries: dict[str, Any] | None = None,
    ) -> None:
        if not provider:
            raise ValueError("provider is required")
        _ensure_lens_provenance()
        self.runtime: dict[str, Any] = {
            "provider": provider,
            "scaffolds": list(scaffolds or []),
            "instructions": instructions,
            "auxiliaries": dict(auxiliaries or {}),
            "restored_session_id": session_id,
            "provider_request_count": 0,
            "provider_request_counts_by_turn": {},
            "outbound_ai_request_count": 0,
            "outbound_ai_request_counts_by_turn": {},
            "outbound_ai_request_log": [],
        }
        self._agent = self._build_agent(
            provider=provider,
            scaffolds=self.runtime["scaffolds"],
            instructions=instructions,
            agent_id=agent_id,
            session_id=session_id,
            session_storage_root=session_storage_root,
            auxiliaries=self.runtime["auxiliaries"],
        )

    @property
    def agent_id(self) -> str:
        return str(self._agent.agent_id)

    @property
    def provider(self) -> str:
        return str(self.runtime["provider"])

    @property
    def scaffold_types(self) -> list[str]:
        return public_scaffold_ids(
            getattr(s, "type", type(s).__name__)
            for s in self.runtime["scaffolds"]
        )

    @property
    def provider_request_count(self) -> int:
        return int(self.runtime["provider_request_count"] or 0)

    @property
    def outbound_ai_request_count(self) -> int:
        return int(self.runtime["outbound_ai_request_count"] or 0)

    def _build_agent(
        self,
        *,
        provider: str,
        scaffolds: list[Any],
        instructions: str,
        agent_id: str | None,
        session_id: str | None,
        session_storage_root: str | Path | None,
        auxiliaries: dict[str, Any],
    ) -> Agent:
        composed_instructions = _compose_scaffold_runtime_instructions(
            instructions,
            scaffolds,
        )
        declared_auxiliaries: list[Any] = []
        profile_auxiliaries, auxiliary_settings = _resolve_auxiliary_profiles(auxiliaries)
        declared_auxiliaries.extend(profile_auxiliaries)

        if isinstance(auxiliaries, dict) and auxiliaries.get(PAGER_AUXILIARY_KIND):
            try:
                from egregore.core.auxiliaries.pager import ContextPager

                declared_auxiliaries.append(ContextPager())
            except Exception:
                logger.exception("[direct-agent] failed to construct context pager auxiliary")

        if auxiliary_settings:
            self.runtime.update(auxiliary_settings)

        agent_kwargs: dict[str, Any] = {
            "provider": provider,
            "scaffolds": scaffolds,
            "instructions": composed_instructions,
            "tools": [plan_comment_reply, project_status_digest],
        }
        if agent_id is not None:
            agent_kwargs["agent_id"] = agent_id
        if session_id is not None:
            agent_kwargs["session_id"] = session_id
        if session_storage_root is not None:
            agent_kwargs["session_storage_root"] = str(session_storage_root)
        if declared_auxiliaries:
            agent_kwargs["auxiliaries"] = declared_auxiliaries

        return Agent(**agent_kwargs)

    def set_lens_profile_state(
        self,
        profile_id: str,
        profile_data: dict[str, Any],
    ) -> None:
        """Mirror Lens profile identity into Egregore's shared state store.

        The old wrapper carried profile mount metadata on the wrapper object.
        DirectAgent keeps that for cache matching too, but the frontend also
        reads Egregore's state projection in Context Explorer. Keep those
        values in the agent state so UI/runtime tools have one live source.
        """

        try:
            store = self._agent.state.store
        except Exception:
            logger.exception("[profile] failed to access Egregore state store")
            return
        store["lens_profile_id"] = profile_id
        store["lens_profile_name"] = profile_data.get("name") or profile_id
        store["lens_provider"] = profile_data.get("provider") or self.provider
        store["lens_scaffold_profile_id"] = profile_data.get("scaffold_profile_id")
        store["lens_scaffolds"] = list(profile_data.get("scaffolds") or [])
        auxiliaries = profile_data.get("auxiliaries")
        if isinstance(auxiliaries, dict):
            store["lens_auxiliaries"] = dict(auxiliaries)

    async def send(
        self,
        content: str | list[str | PactComponent],
        mode: str = "call",
        session_id: str | None = None,
        turn_id: str | None = None,
        on_chunk: Callable[[dict[str, Any]], None] | None = None,
        on_tool_event: Callable[[dict[str, Any]], None] | None = None,
        on_snapshot: Callable[[dict[str, Any]], None] | None = None,
        on_overseer_event: Callable[[dict[str, Any]], None] | None = None,
        on_overseer_step_choice: Callable[[dict[str, Any]], Awaitable[str | None]] | None = None,
        queue_priority: str = "normal",
        queue_source: str = "user",
        queue_kind: str = "message",
        replay_of_turn_id: str | None = None,
    ) -> str:
        del on_overseer_event
        del on_overseer_step_choice
        event_mode = _normalise_lens_send_mode(mode)
        parts: list[str] = []
        last_error: BaseException | None = None

        # Consolidated consumption: facts come from the bus, deltas from the
        # events stream. session.turn.completed is the runner's authoritative
        # record of the turn (finish_reason, usage); tool facts and live
        # chunks arrive inline on session.send in both modes, so the bus tap
        # only backstops the turn record.
        from egregore.core.bus import subscribe as bus_subscribe

        turn_completed_fact: dict[str, Any] = {}

        def _on_bus_fact(fact: Any) -> None:
            if getattr(fact, "kind", None) != protocol.SESSION_TURN_COMPLETED_FACT:
                return
            fact_session = protocol.fact_session_id(fact)
            if session_id and fact_session and fact_session != str(session_id):
                return
            # The envelope payload IS the typed fact dataclass ("the class is
            # the fact"); older emitters used plain dicts.
            payload = getattr(fact, "payload", None)
            if payload is None:
                payload = fact
            turn_completed_fact.clear()
            if isinstance(payload, dict):
                turn_completed_fact.update(payload)
            else:
                for key in ("content", "session_id", "turn_id", "metadata"):
                    value = getattr(payload, key, None)
                    if value is not None:
                        turn_completed_fact[key] = value

        unsubscribe_bus = bus_subscribe(_on_bus_fact)

        def _final_reply() -> str:
            reply = "".join(parts)
            if reply.strip():
                return reply
            fact_content = turn_completed_fact.get("content")
            if isinstance(fact_content, str) and fact_content.strip():
                logger.info(
                    "[direct-agent] reply recovered from session.turn.completed bus fact"
                )
                return fact_content
            return reply

        try:
            return await self._send_attempts(
                content,
                mode=mode,
                event_mode=event_mode,
                session_id=session_id,
                turn_id=turn_id,
                on_chunk=on_chunk,
                on_tool_event=on_tool_event,
                on_snapshot=on_snapshot,
                queue_priority=queue_priority,
                queue_source=queue_source,
                queue_kind=queue_kind,
                replay_of_turn_id=replay_of_turn_id,
                parts=parts,
                final_reply=_final_reply,
            )
        finally:
            try:
                if callable(unsubscribe_bus):
                    unsubscribe_bus()
            except Exception:
                logger.debug("[direct-agent] bus unsubscribe failed", exc_info=True)

    def _count_provider_request(self, turn_id: str | None) -> None:
        for_turn = self.runtime["provider_request_counts_by_turn"]
        if turn_id:
            for_turn[turn_id] = int(for_turn.get(turn_id, 0)) + 1
        self.runtime["provider_request_count"] = self.provider_request_count + 1

    async def _send_attempts(
        self,
        content: str | list[str | PactComponent],
        *,
        mode: str,
        event_mode: str,
        session_id: str | None,
        turn_id: str | None,
        on_chunk: Callable[[dict[str, Any]], None] | None,
        on_tool_event: Callable[[dict[str, Any]], None] | None,
        on_snapshot: Callable[[dict[str, Any]], None] | None,
        queue_priority: str,
        queue_source: str,
        queue_kind: str,
        replay_of_turn_id: str | None,
        parts: list[str],
        final_reply: Callable[[], str],
    ) -> str:
        last_error: BaseException | None = None
        for attempt in range(1, LENS_SEND_MAX_ATTEMPTS + 1):
            attempt_parts: list[str] = []
            attempt_had_visible_output = False
            stream_event_counts: dict[str, int] = {}
            stream_text_chars = 0
            agent_error: str | None = None
            try:
                # ONE consumption surface for both modes: session.send yields
                # typed facts plus (in astream) live delta.StreamChunk views
                # inline. The absorber routes chunks to on_chunk and facts to
                # on_tool_event.
                async with self._agent.session(session_id=session_id) as session:
                    logger.info(
                        "[direct-agent] send_start mode=%s event_mode=%s session=%s attempt=%d",
                        mode,
                        event_mode,
                        session_id,
                        attempt,
                    )
                    stream = session.send(
                        content,
                        mode=event_mode,
                        verbose=True,
                        _queue_priority=queue_priority,
                        _queue_source=queue_source,
                        _queue_kind=queue_kind,
                        _replay_of_turn_id=replay_of_turn_id,
                    )
                    if not hasattr(stream, "__aiter__"):
                        raise TypeError("agent.session(...).send(...) returned non-async-iterable")
                    self._count_provider_request(turn_id)
                    stream_iterator = stream.__aiter__()
                    idle_timeout = _stream_idle_timeout_seconds()
                    turn_timeout = _stream_turn_timeout_seconds()
                    stream_started_at = time.monotonic()
                    while True:
                        try:
                            wait_timeout = _stream_wait_timeout(
                                idle_timeout=idle_timeout,
                                turn_timeout=turn_timeout,
                                stream_started_at=stream_started_at,
                            )
                            if wait_timeout == 0.0:
                                raise asyncio.TimeoutError()
                            if wait_timeout is not None:
                                ev = await asyncio.wait_for(
                                    stream_iterator.__anext__(),
                                    timeout=wait_timeout,
                                )
                            else:
                                ev = await stream_iterator.__anext__()
                        except StopAsyncIteration:
                            break
                        except asyncio.TimeoutError as exc:
                            await _close_stream_iterator(stream_iterator)
                            elapsed = time.monotonic() - stream_started_at
                            if turn_timeout > 0 and elapsed >= turn_timeout:
                                message = (
                                    f"provider stream exceeded turn timeout "
                                    f"{turn_timeout:.1f}s (mode={event_mode}, session={session_id})"
                                )
                            else:
                                message = (
                                    f"provider stream idle for {idle_timeout:.1f}s "
                                    f"(mode={event_mode}, session={session_id})"
                                )
                            if attempt_had_visible_output or attempt_parts:
                                logger.warning(
                                    "[direct-agent] %s; completing turn with partial visible output",
                                    message,
                                )
                                break
                            raise TimeoutError(message) from exc
                        event_name, text_len, channel = _stream_event_debug_summary(ev)
                        stream_event_counts[event_name] = stream_event_counts.get(event_name, 0) + 1
                        stream_text_chars += text_len
                        if event_name in _STREAM_TEXT_EVENT_NAMES:
                            count = stream_event_counts[event_name]
                            if count <= 3 or count in {10, 25, 50, 100}:
                                logger.info(
                                    "[direct-agent] stream_event mode=%s type=%s count=%d chars=%d channel=%s",
                                    event_mode,
                                    event_name,
                                    count,
                                    text_len,
                                    channel,
                                )
                        before_chars = sum(len(part) for part in attempt_parts)
                        updates_visible_state = _event_updates_visible_state(ev)
                        _absorb_agent_event(
                            ev,
                            attempt_parts,
                            on_chunk=on_chunk,
                            on_tool_event=on_tool_event,
                            agent=self._agent,
                        )
                        after_chars = sum(len(part) for part in attempt_parts)
                        if updates_visible_state or after_chars > before_chars:
                            attempt_had_visible_output = True
                        if (
                            on_snapshot is not None
                            and updates_visible_state
                            and event_name not in _STREAM_TEXT_EVENT_NAMES
                        ):
                            on_snapshot(self.snapshot())
                        err = _event_error_message(ev)
                        if err:
                            agent_error = err
                            break
                        if _event_interrupted(ev):
                            raise asyncio.CancelledError()
                if stream_event_counts:
                    logger.info(
                        "[direct-agent] send_events mode=%s counts=%s stream_text_chars=%d reply_chars=%d",
                        event_mode,
                        stream_event_counts,
                        stream_text_chars,
                        sum(len(part) for part in attempt_parts),
                    )
                parts.extend(attempt_parts)
                if agent_error:
                    raise RuntimeError(agent_error)
                if on_snapshot is not None and attempt_had_visible_output:
                    # One snapshot after the stream finishes replaces the
                    # per-chunk snapshots: the final context state still
                    # reaches the UI, without re-serializing it per token.
                    on_snapshot(self.snapshot())
                return final_reply()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                last_error = exc
                if (
                    # An agent-emitted Error event means the runtime accepted
                    # the turn; resending would duplicate the user message.
                    agent_error is not None
                    or attempt_had_visible_output
                    or not _is_retryable_send_error(exc)
                ):
                    raise
                if attempt >= LENS_SEND_MAX_ATTEMPTS:
                    break
                await asyncio.sleep(LENS_SEND_RETRY_BASE_DELAY_SECONDS * attempt)
        if last_error is not None:
            raise last_error
        return final_reply()

    async def shutdown(self) -> None:
        await self._agent.shutdown()

    def snapshot(
        self,
        *,
        include_context_debug: bool = False,
        fast_usage: bool = False,
        include_file_tree: bool = True,
    ) -> dict[str, Any]:
        ctx = raw_context(self._agent)
        try:
            snap = serialize_context(ctx, include_file_tree=include_file_tree)
        except Exception:
            logger.exception("[snapshot] context serialization failed")
            snap = {}
        self._expose_runtime_scaffold_state(snap, include_file_tree=include_file_tree)
        snap["usage"] = self._usage_summary(include_loaded=not fast_usage)
        snap["provider"] = self.provider
        if include_context_debug:
            try:
                snap["context_debug"] = self._context_debug_snapshot(ctx)
            except Exception:
                logger.exception("[snapshot] context explorer debug snapshot failed")
        pact_tree = self._safe_context_pact(ctx)
        try:
            snap["tool_calls"] = tool_calls_from_pact(pact_tree) if pact_tree else []
        except Exception:
            logger.exception("[snapshot] PACT tool projection failed")
            snap["tool_calls"] = []
        try:
            snap["messages"] = self.chat_messages()
        except Exception:
            logger.exception("[snapshot] chat projection failed")
            snap["messages"] = []
        return snap

    def rewind_snapshots(self) -> list[dict[str, Any]]:
        """Return user-addressable history snapshots for the rewind UI."""

        # egregore-v2 removed ContextHistory (pact owns history). Snapshot
        # listing needs a native pact trace query; until that lands the
        # rewind UI sees an empty list instead of a crash.
        history = getattr(self._agent, "history", None)
        if history is None:
            return []
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[rewind] pending snapshot flush skipped", exc_info=True)

        out: list[dict[str, Any]] = []
        for index, snapshot in enumerate(getattr(history, "snapshots", []) or []):
            timestamp = getattr(snapshot, "timestamp", None)
            out.append({
                "index": index,
                "id": getattr(snapshot, "id", ""),
                "message_cycle": getattr(snapshot, "message_cycle", 0),
                "trigger": getattr(snapshot, "trigger", ""),
                "turn_id": getattr(snapshot, "turn_id", ""),
                "timestamp": timestamp.isoformat()
                if hasattr(timestamp, "isoformat")
                else None,
                "provider_name": getattr(snapshot, "provider_name", None),
            })
        return out

    def message_turn_first_seen_index(self) -> dict[str, dict[str, Any]]:
        """Index where each PACT message_turn first appears in history."""

        history = getattr(self._agent, "history", None)
        if history is None:
            return {}
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[first-seen] pending snapshot flush skipped", exc_info=True)

        index: dict[str, dict[str, Any]] = {}
        for snapshot_index, snapshot in enumerate(getattr(history, "snapshots", []) or []):
            cycle = getattr(snapshot, "message_cycle", snapshot_index)
            snapshot_id = getattr(snapshot, "id", None)
            timestamp = getattr(snapshot, "timestamp", None)
            timestamp_iso = timestamp.isoformat() if hasattr(timestamp, "isoformat") else None
            for position, turn in enumerate(self._message_turns_from_snapshot(snapshot)):
                turn_id = str(turn.get("id") or "")
                if not turn_id or turn_id in index:
                    continue
                index[turn_id] = {
                    "message_turn_id": turn_id,
                    "role": turn.get("role") if turn.get("role") in {"user", "assistant"} else None,
                    "depth": turn.get("depth"),
                    "cycle": cycle,
                    "first_seen_cycle": cycle,
                    "first_seen_snapshot": snapshot_id,
                    "first_seen_snapshot_index": snapshot_index,
                    "first_seen_position": position,
                    "timestamp": timestamp_iso,
                    "parent_id": turn.get("parent_id"),
                }
        return index

    def context_explorer_snapshot(self, selector: int | str = "current") -> dict[str, Any]:
        """Return a Context Explorer snapshot for live or historical PACT state."""

        normalized = str(selector or "current")
        if normalized in {"current", "live", "now"}:
            snap = self.snapshot(include_context_debug=False)
            ctx = raw_context(self._agent)
            snap["context_debug"] = self._context_debug_snapshot(ctx)
            snap["message_turn_first_seen"] = self.message_turn_first_seen_index()
            return snap

        history = getattr(self._agent, "history", None)
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[context-explorer] pending snapshot flush skipped", exc_info=True)

        snapshots = list(getattr(history, "snapshots", []) or [])
        if not snapshots:
            # No ContextHistory on egregore-v2 — historical selectors fall
            # back to the live view until pact trace queries replace them.
            return self.context_explorer_snapshot("current")

        if normalized == "latest":
            snapshot_index = len(snapshots) - 1
            historical = snapshots[snapshot_index]
        else:
            snapshot_index, historical = self._resolve_history_snapshot(normalized, snapshots)

        pact_tree = _safe_jsonable(getattr(historical, "pact_tree", None), max_depth=18)
        return {
            "episode": getattr(historical, "message_cycle", snapshot_index),
            "scaffolds": [],
            "history": [],
            "active": None,
            "provider": getattr(historical, "provider_name", None) or self.provider,
            "messages": self._messages_from_pact_snapshot(historical),
            "message_turn_first_seen": self.message_turn_first_seen_index(),
            "usage": self._usage_summary(),
            "context_debug": {
                "pact": pact_tree,
                "normalized_pact": _normalize_pact_tree(pact_tree),
                "provider_request": None,
                "provider_request_log": [],
                "argument_values": {},
                "argument_sources": {},
                "snapshot": {
                    "index": snapshot_index,
                    "id": getattr(historical, "id", None),
                    "message_cycle": getattr(historical, "message_cycle", None),
                    "trigger": getattr(historical, "trigger", None),
                    "turn_id": getattr(historical, "turn_id", None),
                    "timestamp": getattr(
                        getattr(historical, "timestamp", None),
                        "isoformat",
                        lambda: None,
                    )(),
                    "provider_name": getattr(historical, "provider_name", None),
                },
            },
        }

    def _resolve_history_snapshot(
        self,
        selector: str,
        snapshots: list[Any],
    ) -> tuple[int, Any]:
        try:
            index = int(selector)
        except Exception:
            index = -1
        if 0 <= index < len(snapshots):
            return index, snapshots[index]
        for index, snapshot in enumerate(snapshots):
            if getattr(snapshot, "id", None) == selector:
                return index, snapshot
        raise KeyError(f"context snapshot not found: {selector}")

    @staticmethod
    def _message_turns_from_snapshot(snapshot: Any) -> list[dict[str, Any]]:
        pact_tree = getattr(snapshot, "pact_tree", None)
        return _message_turns_from_pact(pact_tree)

    @staticmethod
    def _messages_from_pact_snapshot(snapshot: Any) -> list[dict[str, Any]]:
        pact_tree = getattr(snapshot, "pact_tree", None)
        if not isinstance(pact_tree, dict):
            return []
        return _artifact_messages_from_pact(pact_tree)

    def _expose_runtime_scaffold_state(
        self,
        snapshot: dict[str, Any],
        *,
        include_file_tree: bool = True,
    ) -> None:
        """Expose mounted scaffold state even when it has not reached Pact yet."""

        from .context_serializer import _is_scaffold, _serialize_scaffold

        seen_ids = {
            str(item.get("id"))
            for item in snapshot.get("scaffolds", [])
            if isinstance(item, dict)
        }
        seen_types = {
            str(item.get("type"))
            for item in snapshot.get("scaffolds", [])
            if isinstance(item, dict)
        }
        for scaffold in self.runtime["scaffolds"]:
            if not _is_scaffold(scaffold):
                continue
            scaffold_id = str(getattr(scaffold, "id", "") or "")
            scaffold_type = str(getattr(scaffold, "type", type(scaffold).__name__) or "")
            if is_internal_scaffold(scaffold_type):
                continue
            if scaffold_id and scaffold_id in seen_ids:
                continue
            if not scaffold_id and scaffold_type and scaffold_type in seen_types:
                continue
            try:
                row = _serialize_scaffold(scaffold, include_file_tree=include_file_tree)
            except Exception:
                logger.exception(
                    "Failed to serialize runtime scaffold %s",
                    scaffold_id or scaffold_type,
                )
                continue
            snapshot.setdefault("scaffolds", []).append(row)
            if scaffold_id:
                seen_ids.add(scaffold_id)
            if scaffold_type:
                seen_types.add(scaffold_type)

    def _context_component_projection(self, ctx: Any) -> dict[str, Any]:
        components: list[dict[str, Any]] = []
        transactions: list[dict[str, Any]] = []
        try:
            get_components = getattr(ctx, "pact_component_projections", None)
            raw_components = get_components() if callable(get_components) else None
            if isinstance(raw_components, list):
                components = _safe_jsonable(raw_components, max_depth=10)
        except Exception:
            logger.exception("[context-explorer] failed to read PACT component projections")

        try:
            get_projection = getattr(ctx, "pact_canonical_projection", None)
            projection = get_projection() if callable(get_projection) else None
            raw_transactions = (
                projection.get("component_transactions")
                if isinstance(projection, dict)
                else None
            )
            if isinstance(raw_transactions, list):
                transactions = [
                    dict(item)
                    for item in raw_transactions[-200:]
                    if isinstance(item, dict)
                ]
        except Exception:
            logger.exception("[context-explorer] failed to read PACT component transactions")

        return {
            "schema": "egregore.pact.live_component_projection.v1",
            "source": "live_pact",
            "components": components,
            "component_transactions": _safe_jsonable(transactions, max_depth=10),
        }

    def _last_wire_request(self) -> Any:
        provider = getattr(self._agent, "_provider", None)
        getter = getattr(provider, "last_wire_request", None)
        if not callable(getter):
            return None
        try:
            return getter()
        except Exception:
            logger.exception("[context-explorer] failed to read last wire request")
            return None

    def _context_debug_snapshot(self, ctx: Any) -> dict[str, Any] | None:
        pact_tree = self._safe_context_pact(ctx)
        argument_values: dict[str, Any] = {}
        argument_sources: dict[str, Any] = {}
        try:
            state = getattr(self._agent, "state", None)
            get_argument_values = getattr(state, "get_argument_values", None)
            if callable(get_argument_values):
                argument_values = dict(get_argument_values())
            else:
                store = getattr(state, "store", {}) or {}
                argument_values = {"agent": dict(store)} if isinstance(store, dict) else {}
            argument_sources = dict(getattr(state, "_argument_sources", {}) or {})
        except Exception:
            logger.exception("[context-debug] resolved argument values unavailable")

        bus_messages: list[dict[str, Any]] = []
        try:
            bus = getattr(self._agent, "_bus_engine", None)
            snapshot = getattr(bus, "snapshot", None)
            if callable(snapshot):
                from egregore.core.events import project_bus_messages

                bus_messages = project_bus_messages(snapshot()[-400:], include_payload=False)
        except Exception:
            logger.exception("[context-debug] bus projection unavailable")

        component_projection = self._context_component_projection(ctx)
        return {
            "pact": pact_tree,
            "normalized_pact": _normalize_pact_tree(pact_tree),
            "component_projection": component_projection,
            "component_transactions": (
                component_projection.get("component_transactions")
                if isinstance(component_projection, dict)
                else []
            ),
            "overseer": _overseer_from_component_projection(component_projection),
            "provider_request": self._last_wire_request(),
            "provider_request_log": list(self.runtime["outbound_ai_request_log"]),
            "bus_messages": bus_messages,
            "argument_values": _safe_jsonable(argument_values, max_depth=8),
            "argument_sources": _safe_jsonable(argument_sources, max_depth=4),
        }

    def _usage_summary(self, *, include_loaded: bool = True) -> dict[str, Any]:
        out = {
            "input": 0,
            "output": 0,
            "total": 0,
            "last_input": 0,
            "last_output": 0,
            "loaded": 0,
            "provider_requests": self.provider_request_count,
            "outbound_ai_requests": self.outbound_ai_request_count,
        }

        def apply_pending_usage() -> None:
            store = getattr(getattr(self._agent, "state", None), "store", {}) or {}
            input_by_cycle = store.get("pending_input_tokens") or {}
            output_by_cycle = store.get("pending_output_tokens") or {}
            if isinstance(input_by_cycle, dict):
                out["input"] = sum(int(value or 0) for value in input_by_cycle.values())
            if isinstance(output_by_cycle, dict):
                out["output"] = sum(int(value or 0) for value in output_by_cycle.values())
            out["total"] = out["input"] + out["output"]
            out["loaded"] = out["total"]

        try:
            if not include_loaded:
                apply_pending_usage()
                return out
            current = self._agent.thread.current
            messages = getattr(current, "messages", []) or []
            last_response_usage = None
            for message in messages:
                usage = getattr(message, "usage", None)
                if usage is None:
                    continue
                out["input"] += int(getattr(usage, "input_tokens", 0) or 0)
                out["output"] += int(getattr(usage, "output_tokens", 0) or 0)
                if type(message).__name__ == "ProviderResponse":
                    last_response_usage = usage
            out["total"] = out["input"] + out["output"]
            if last_response_usage is not None:
                out["last_input"] = int(
                    getattr(last_response_usage, "input_tokens", 0) or 0
                )
                out["last_output"] = int(
                    getattr(last_response_usage, "output_tokens", 0) or 0
                )
            out["loaded"] = self._estimate_loaded_chars(messages) // 4
        except Exception as exc:
            if self._is_mid_turn_provider_projection_error(exc):
                apply_pending_usage()
                logger.debug("usage summary skipped while provider thread has unpaired tools")
            else:
                logger.debug("usage summary unavailable", exc_info=True)
        return out

    @staticmethod
    def _is_mid_turn_provider_projection_error(exc: Exception) -> bool:
        current: BaseException | None = exc
        while current is not None:
            message = str(current)
            if (
                "Readonly ProviderThread render failed" in message
                or "provider projection refuses to emit" in message
                or "tool call(s) unpaired" in message
            ):
                return True
            current = current.__cause__ or current.__context__
        return False

    @staticmethod
    def _estimate_loaded_chars(messages: list[Any]) -> int:
        total = 0
        for message in messages:
            for part in getattr(message, "content", []) or []:
                text = getattr(part, "content", None)
                if isinstance(text, str):
                    total += len(text)
                tool_name = getattr(part, "tool_name", None)
                if isinstance(tool_name, str):
                    total += len(tool_name)
                params = getattr(part, "parameters", None)
                if isinstance(params, dict):
                    try:
                        total += len(json.dumps(params))
                    except Exception:
                        pass
        return total

    def _safe_context_pact(self, ctx: Any) -> Any:
        try:
            to_pact = getattr(ctx, "to_pact", None)
            if callable(to_pact):
                return _safe_jsonable(to_pact(), max_depth=18)
        except Exception:
            logger.exception("[context] failed to render current PACT")
        return None

    def chat_messages(self) -> list[dict[str, Any]]:
        ctx = raw_context(self._agent)
        pact_tree = self._safe_context_pact(ctx)
        if isinstance(pact_tree, dict):
            messages = _artifact_messages_from_pact(pact_tree)
            if isinstance(messages, list):
                return messages
        return []

    def get_settings(self) -> dict[str, Any]:
        # `agent.config` is the egregore-v2 facade over the session config
        # record (there is no Agent-owned `_agent_config` object anymore).
        cfg = self._agent.config
        return {
            "provider": cfg.provider,
            "scaffolds": self.scaffold_types,
            "instructions": self.runtime["instructions"],
            "max_tool_executions": cfg.max_tool_executions,
            "max_tool_hops": cfg.max_tool_hops,
            "tool_retention": cfg.tool_retention,
            "token_budget": getattr(cfg, "token_budget", None),
            "reasoning": cfg.reasoning,
            "reasoning_effort": getattr(cfg, "reasoning_effort", "auto"),
            "api_call_delay": cfg.api_call_delay,
            "auxiliaries": dict(self.runtime["auxiliaries"]),
            "overseer_concurrency": getattr(cfg, "overseer_concurrency", "concurrent"),
            # Ships False; gates the tool_task_wait control escalation.
            "tool_wait_escalation": bool(getattr(cfg, "tool_wait_escalation", False)),
        }

    def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        for key, value in updates.items():
            if key not in self.SETTINGS_FIELDS:
                continue
            if key == "instructions":
                self.runtime["instructions"] = value or DEFAULT_INSTRUCTIONS
                self._agent.config.set(
                    "instructions",
                    _compose_scaffold_runtime_instructions(
                        self.runtime["instructions"],
                        self.runtime["scaffolds"],
                    ),
                )
            elif key == "max_tool_hops" and value in (None, "", "default"):
                self._agent.config.set(key, LENS_DEFAULT_MAX_TOOL_HOPS)
            elif key == "auxiliaries":
                self.runtime["auxiliaries"] = dict(value or {}) if isinstance(value, dict) else {}
            else:
                self._agent.config.set(key, value)
        return self.get_settings()

    def get_scaffold(self, scaffold_type: str) -> Any | None:
        for scaffold in self.runtime["scaffolds"]:
            if getattr(scaffold, "type", None) == scaffold_type:
                return scaffold
        return None

    async def invoke_scaffold(
        self,
        scaffold_type: str,
        operation: str,
        params: dict[str, Any],
    ) -> dict[str, Any]:
        """Call a mounted scaffold operation from the UI.

        This is the user -> scaffold direction: Lens mutates the same live
        scaffold objects the agent renders into its next provider request.
        """
        scaffold = self.get_scaffold(scaffold_type)
        if scaffold is None:
            raise ValueError(f"Scaffold {scaffold_type!r} is not mounted")

        if scaffold_type == "internal_notes" and operation == "update_note":
            note_id = str(params.get("id") or "").strip()
            content = str(params.get("content") or "").strip()
            if not note_id:
                raise ValueError("internal_notes.update_note requires id")
            if not content:
                raise ValueError("internal_notes.update_note requires content")

            notes = list(getattr(scaffold.state, "notes", []) or [])
            if not notes and note_id.startswith("internal-notes-"):
                scaffold.state.content = content
                try:
                    scaffold.state.token_count = scaffold._count_tokens(content)
                except Exception:
                    scaffold.state.token_count = max(1, len(content) // 4)
                return {
                    "ok": True,
                    "result": {
                        "success": True,
                        "message": f"Updated note {note_id}",
                    },
                }
            for note in notes:
                if getattr(note, "id", None) == note_id:
                    note.content = content
                    note.operation_type = "edit"
                    scaffold.state.notes = notes
                    return {
                        "ok": True,
                        "result": {
                            "success": True,
                            "message": f"Updated note {note_id}",
                        },
                    }
            return {
                "ok": True,
                "result": {
                    "success": False,
                    "message": f"No note with id {note_id!r}",
                },
            }

        if scaffold_type == "internal_notes" and operation == "remove":
            note_id = str(params.get("id") or "").strip()
            if not note_id:
                raise ValueError("internal_notes.remove requires id")
            content = str(getattr(scaffold.state, "content", "") or "")
            if note_id.startswith("internal-notes-") and content:
                scaffold.state.content = ""
                scaffold.state.token_count = 0
                return {
                    "ok": True,
                    "result": {
                        "success": True,
                        "message": f"Removed note {note_id}",
                    },
                }
            return {
                "ok": True,
                "result": {
                    "success": False,
                    "message": f"No note with id {note_id!r}",
                },
            }

        method = getattr(scaffold, operation, None)
        if method is None or not callable(method):
            raise ValueError(f"{scaffold_type!r} has no operation {operation!r}")

        import inspect as _inspect

        result = method(**params)
        if _inspect.iscoroutine(result):
            result = await result
        if hasattr(result, "model_dump"):
            return {"ok": True, "result": result.model_dump(mode="json")}
        return {"ok": True, "result": str(result) if result is not None else None}

    def set_workspace_cwd(self, cwd: str) -> None:
        try:
            abs_cwd = str(Path(cwd).expanduser().resolve())
        except Exception:
            abs_cwd = str(cwd)
        self._agent.state.store["cwd"] = abs_cwd
        for scaffold in self.runtime["scaffolds"]:
            if getattr(scaffold, "type", None) != "shell":
                continue
            state = getattr(scaffold, "state", None)
            if state is not None:
                for attr in ("current_directory", "cwd"):
                    if hasattr(state, attr):
                        setattr(state, attr, abs_cwd)

    def provider_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return int(self.runtime["provider_request_counts_by_turn"].get(turn_id, 0))

    def outbound_ai_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return int(self.runtime["outbound_ai_request_counts_by_turn"].get(turn_id, 0))

    def provider_request_counters(self) -> dict[str, Any]:
        return {
            "provider_request_count": self.provider_request_count,
            "provider_request_counts_by_turn": dict(
                self.runtime["provider_request_counts_by_turn"]
            ),
            "outbound_ai_request_count": self.outbound_ai_request_count,
            "outbound_ai_request_counts_by_turn": dict(
                self.runtime["outbound_ai_request_counts_by_turn"]
            ),
            "outbound_ai_request_log": list(self.runtime["outbound_ai_request_log"]),
        }

    def restore_provider_request_counters(self, meta: dict[str, Any]) -> None:
        self.runtime["provider_request_count"] = int(meta.get("provider_request_count") or 0)
        self.runtime["provider_request_counts_by_turn"] = dict(
            meta.get("provider_request_counts_by_turn") or {}
        )
        self.runtime["outbound_ai_request_count"] = int(
            meta.get("outbound_ai_request_count") or 0
        )
        self.runtime["outbound_ai_request_counts_by_turn"] = dict(
            meta.get("outbound_ai_request_counts_by_turn") or {}
        )
        self.runtime["outbound_ai_request_log"] = list(
            meta.get("outbound_ai_request_log") or []
        )

    def save_session(self, session_dir: Path, title: str | None = None) -> dict[str, Any]:
        session_dir.mkdir(parents=True, exist_ok=True)
        session_id = session_dir.name
        self._agent.session_id = session_id
        self._agent.session_storage_root = session_dir.parent
        bind_pact_storage = getattr(
            raw_context(self._agent),
            "configure_session_storage",
            None,
        )
        if callable(bind_pact_storage):
            bind_pact_storage(session_storage_root=session_dir.parent, session_id=session_id)
        # egregore-v2: pact is write-through — the bound session.pact IS the
        # durable history (ContextHistory and context.seal are gone). Saving a
        # session means recording Lens-side metadata next to it.
        history_path = (
            bound_pact_path(self._agent) or session_dir / "pact" / "session.pact"
        )
        try:
            state_store = {str(k): v for k, v in dict(self._agent.state.store).items()}
        except Exception:
            state_store = {}
        meta = {
            "version": 1,
            "agent_id": self._agent.agent_id,
            # ContextHistory ids are gone; the session id was always the
            # history id (`session_id or agent_id` in the removed property).
            "history_id": session_id,
            "parent_id": None,
            "provider": self.provider,
            "scaffolds": self.scaffold_types,
            "instructions": self.runtime["instructions"],
            "history_path": str(history_path),
            "state_store": state_store,
            "updated_at": int(time.time() * 1000),
            **self.provider_request_counters(),
        }
        try:
            messages = self.chat_messages()
            head = messages[-1] if messages else {}
            meta["chat_head"] = {
                "message_count": len(messages),
                "head_message_id": head.get("id"),
                "head_message_role": head.get("role"),
            }
            meta.update(_pact_cycle_meta(session_dir))
        except Exception:
            logger.exception("save_session: failed to capture chat head")
        meta_path = session_dir / "meta.json"
        prior_title: str | None = None
        if meta_path.exists():
            prior = _read_json_file(meta_path)
            meta["created_at"] = prior.get("created_at", meta["updated_at"])
            if "call_mode" in prior:
                meta["call_mode"] = prior["call_mode"]
            # Branch lineage used to come from ContextHistory; preserve what
            # the branch flow stamped into prior metadata.
            if prior.get("parent_id") is not None:
                meta["parent_id"] = prior["parent_id"]
            prior_title = prior.get("title")
        else:
            meta["created_at"] = meta["updated_at"]
        if title is not None:
            meta["title"] = title
        elif prior_title:
            meta["title"] = prior_title
        else:
            meta["title"] = _derive_session_title(self._agent)
        meta_path.write_text(json.dumps(_safe_jsonable(meta, max_depth=10), indent=2))
        return meta

    @classmethod
    def restore_session(
        cls,
        session_dir: Path,
        scaffold_factory: Callable[[list[str]], list[Any]],
        instructions_override: str | None = None,
        agent_id_override: str | None = None,
    ) -> tuple["DirectEgregoreAgent", dict[str, Any]]:
        meta_path = session_dir / "meta.json"
        if not meta_path.exists():
            raise FileNotFoundError(f"no session meta at {meta_path}")
        meta = json.loads(meta_path.read_text())
        wrapper = cls(
            provider=meta["provider"],
            scaffolds=scaffold_factory(meta.get("scaffolds", [])),
            instructions=instructions_override
            if instructions_override is not None
            else meta.get("instructions", DEFAULT_INSTRUCTIONS),
            agent_id=agent_id_override or meta.get("agent_id") or session_dir.name,
            session_id=session_dir.name,
            session_storage_root=session_dir.parent,
        )
        wrapper.restore_provider_request_counters(meta)
        state_store = meta.get("state_store") or {}
        if isinstance(state_store, dict) and state_store:
            try:
                wrapper._agent.state.store.update(state_store)
                cwd = state_store.get("cwd")
                if cwd:
                    wrapper.set_workspace_cwd(str(cwd))
            except Exception:
                logger.exception("[session] IPS state restore failed")
        history_path = _resolve_transaction_history_path(session_dir, meta)
        if history_path:
            logger.info(
                "[hydrate] skipping direct Pact bind for %s; UI uses artifact/event projection",
                session_dir.name,
            )
        _restore_scaffold_state_sidecar(wrapper._agent, session_dir)
        return wrapper, meta

    def rewind_to(
        self,
        *_args: Any,
        **_kwargs: Any,
    ) -> dict[str, Any]:
        raise NotImplementedError("rewind is not implemented on the direct Egregore runtime")


LensAgent = DirectEgregoreAgent
