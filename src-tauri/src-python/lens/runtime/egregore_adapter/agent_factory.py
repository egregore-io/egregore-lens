"""Agent construction + the hydration cache — builds a ``LensAgent``.

Owns the egregore-coupled construction (egregore imports live here, lazily). It builds
the egregore agent + the ``runtime`` shared-state dict, then constructs ``LensAgent``
over both — keeping construction (factory) separate from the object (``agent.py``).
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import TYPE_CHECKING, Any

logger = logging.getLogger(__name__)

DEFAULT_INSTRUCTIONS = "You are a helpful assistant running inside a desktop app."
LENS_DEFAULT_MAX_TOOL_HOPS: int | None = None
SCAFFOLD_RUNTIME_INSTRUCTIONS_MARKER = "## How scaffolds work in this runtime"


# ---------------------------------------------------------------------------
# Lens provenance hook (register once per process)
# ---------------------------------------------------------------------------

_lens_provenance_registered = False


def _ensure_lens_provenance() -> None:
    global _lens_provenance_registered
    if _lens_provenance_registered:
        return
    try:
        import getpass
        from egregore.hooks import provenance

        actor = f"user:{getpass.getuser() or 'lens'}"

        @provenance
        def _lens_user(ctx: Any) -> str:
            return actor

        _lens_provenance_registered = True
    except Exception:
        logger.debug("[agent-factory] provenance hook registration failed", exc_info=True)


# ---------------------------------------------------------------------------
# Scaffold runtime instructions (ported from direct_agent.py)
# ---------------------------------------------------------------------------

def _compose_scaffold_runtime_instructions(base: str, scaffolds: list[Any]) -> str:
    if not scaffolds or SCAFFOLD_RUNTIME_INSTRUCTIONS_MARKER in base:
        return base

    try:
        from egregore.core.context_scaffolds import get_scaffold_operations
    except Exception:
        return base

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


# ---------------------------------------------------------------------------
# Auxiliary profile resolution (ported from agent_wrapper_parts/helpers.py)
# ---------------------------------------------------------------------------

def _auxiliaries_enabled() -> bool:
    return os.environ.get("LENS_ENABLE_AUXILIARIES", "").lower() in {"1", "true", "yes", "on"}


def _normalise_lens_send_mode(mode: str | None) -> str:
    """Map Lens UI labels to egregore event driver modes."""
    match (mode or "call").strip().lower():
        case "call" | "acall":
            return "acall"
        case "stream" | "astream" | "events":
            return "astream"
        case other:
            raise ValueError(f"unknown send mode: {other!r}")


def _resolve_auxiliary_profiles(
    auxiliaries: dict[str, Any] | None,
) -> list[Any]:
    """Resolve egregore auxiliary profile refs into mounted runtimes.

    Overseers are do-not-port (they don't exist in egregore yet); the only real
    auxiliary is the pager, constructed directly by the caller. No profile
    auxiliary contributes runtime settings today (phase-6c §3.1).
    """
    refs = auxiliaries if isinstance(auxiliaries, dict) else {}
    if not refs or not _auxiliaries_enabled():
        return []

    from egregore import profiles  # lazy

    return profiles.resolve_auxiliaries(refs)


# ---------------------------------------------------------------------------
# Lens built-in tools
# ---------------------------------------------------------------------------

import json as _json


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

    sessions = importlib.import_module("lens.domains.sessions")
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
    return _json.dumps({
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

    sessions = importlib.import_module("lens.domains.sessions")
    schemas = importlib.import_module("lens.schemas")
    result = await sessions.project_status_digest(
        schemas.ProjectStatusDigestArgs(project_id=project_id),
        None,
    )
    return _json.dumps(result.model_dump(mode="json"))


# ---------------------------------------------------------------------------
# public_scaffold_ids (inline — no new module dependency)
# ---------------------------------------------------------------------------

_INTERNAL_SCAFFOLD_IDS = frozenset({"egregore_control", "system_control"})


def _public_scaffold_ids(scaffold_ids: Any) -> list[str]:
    return [
        sid
        for sid in scaffold_ids
        if str(sid) not in _INTERNAL_SCAFFOLD_IDS
    ]


# ---------------------------------------------------------------------------
# build_agent
# ---------------------------------------------------------------------------

def build_agent(
    provider: str,
    scaffolds: list[Any] | None = None,
    instructions: str | None = None,
    *,
    agent_id: str | None = None,
    session_id: str | None = None,
    session_storage_root: str | Path | None = None,
    auxiliaries: dict[str, Any] | None = None,
) -> "LensAgent":
    """Build the egregore agent + runtime dict and return a ``LensAgent``.

    Ported from ``direct_agent.py:473-576`` (``__init__`` + ``_build_agent``).
    Egregore is imported lazily inside this function.
    """
    if not provider:
        raise ValueError("provider is required")

    _ensure_lens_provenance()

    effective_instructions = instructions if instructions is not None else DEFAULT_INSTRUCTIONS
    scaffolds_list: list[Any] = list(scaffolds or [])
    auxiliaries_dict: dict[str, Any] = dict(auxiliaries or {})

    runtime: dict[str, Any] = {
        "provider": provider,
        "scaffolds": scaffolds_list,
        "instructions": effective_instructions,
        "auxiliaries": auxiliaries_dict,
        "restored_session_id": session_id,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
        "total_input_tokens": 0,
        "total_output_tokens": 0,
        "total_tokens": 0,
        "last_input_tokens": 0,
        "last_output_tokens": 0,
        "last_total_tokens": 0,
        "token_usage_by_turn": {},
        "token_usage_log": [],
    }

    # --- build the egregore Agent ---
    from lens.appspace import configure_egregore_appspace

    configure_egregore_appspace()
    from egregore import Agent  # lazy

    composed_instructions = _compose_scaffold_runtime_instructions(
        effective_instructions, scaffolds_list
    )

    declared_auxiliaries: list[Any] = []
    declared_auxiliaries.extend(_resolve_auxiliary_profiles(auxiliaries_dict))

    from lens.auxiliary_kinds import PAGER_AUXILIARY_KIND

    if auxiliaries_dict.get(PAGER_AUXILIARY_KIND):
        try:
            # Declarative spec, built AT MOUNT into the worker's session
            # (bare-is-blessed). A live ContextPager() here is the wrong
            # species: it constructs its own standalone session immediately
            # and mount_auxiliary rejects it (no resolvable runtime).
            from egregore.core.auxiliaries.context_pager.pager import context_pager  # lazy

            declared_auxiliaries.append(context_pager())
        except Exception:
            logger.exception("[agent-factory] failed to declare context_pager auxiliary")

    agent_kwargs: dict[str, Any] = {
        "provider": provider,
        "scaffolds": scaffolds_list,
        "instructions": composed_instructions,
        "tools": [project_status_digest],
        "file_versioning": True,
    }
    if agent_id is not None:
        agent_kwargs["agent_id"] = agent_id
    if session_id is not None:
        agent_kwargs["session_id"] = session_id
    if session_storage_root is not None:
        agent_kwargs["session_storage_root"] = str(session_storage_root)
    if declared_auxiliaries:
        agent_kwargs["auxiliaries"] = declared_auxiliaries

    egregore_agent = Agent(**agent_kwargs)

    from lens.runtime.egregore_adapter.agent import LensAgent

    lens_agent = LensAgent(egregore_agent, runtime)

    logger.info(
        "[agent-factory] built agent_id=%s provider=%s scaffolds=%s",
        lens_agent.agent_id,
        provider,
        _public_scaffold_ids(
            getattr(s, "type", type(s).__name__) for s in scaffolds_list
        ),
    )
    return lens_agent


# ---------------------------------------------------------------------------
# Session store — CONSUME egregore's RuntimeSessions (do not re-implement)
# egregore owns pact persistence (write-through) + state stores; lens just
# flushes / resumes via resolve_sessions. See cleanup-tracker REFRAME.
# ---------------------------------------------------------------------------

def flush_session(session_id: str, *, appspace_name: str | None = None) -> None:
    """Flush egregore's RuntimeSession (scaffold + per-agent state snapshots).

    The conversation pact is already write-through during ``send``; this flushes the
    runtime-state snapshots. No-op if the session isn't live.
    """
    import lens.appspace as appspace
    from egregore.core.appspace.sessions import resolve_sessions

    name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
    session = resolve_sessions(name).get(str(session_id))
    if session is not None:
        session.save()


def resume_session(
    session_id: str,
    lens_agent: "LensAgent",
    *,
    storage_root: Any = None,
    appspace_name: str | None = None,
) -> None:
    """Resume + bind egregore's RuntimeSession (reopens the pact ``from_file``).

    egregore owns the pact resume + state restore; lens hands it the freshly-built agent.
    """
    import lens.appspace as appspace
    from egregore.core.appspace.sessions import resolve_sessions

    name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
    resolve_sessions(name).get_or_create(
        session_id=str(session_id),
        agent=lens_agent._agent,
        storage_root=storage_root,
        file_versioning=True,
    )


async def enqueue_runtime_message(
    session_id: str,
    text: str,
    priority: str,
    *,
    appspace_name: str | None = None,
) -> bool:
    """Route Lens queue/steer commands through egregore's runner queue spine."""
    import lens.appspace as appspace
    from lens.runtime.egregore_adapter import runtime_registry
    from egregore.core.appspace.sessions import resolve_sessions

    name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
    sessions = resolve_sessions(name)
    session = sessions.get(str(session_id))
    if session is None:
        lens_agent = runtime_registry.agent_for(str(session_id))
        if lens_agent is not None:
            try:
                session = sessions.get_or_create(
                    session_id=str(session_id),
                    agent=lens_agent._agent,
                    storage_root=getattr(appspace, "SESSIONS_ROOT", None),
                    file_versioning=True,
                )
                logger.info(
                    "[agent-factory.runtime-message] session_id=%s priority=%s route=materialized_runtime_session message_chars=%d",
                    session_id,
                    priority,
                    len(text or ""),
                )
            except Exception:
                logger.exception(
                    "[agent-factory.runtime-message] failed to materialize runtime session session_id=%s",
                    session_id,
                )
    if session is None:
        logger.warning(
            "[agent-factory.runtime-message] session_id=%s priority=%s route=missing_live_session message_chars=%d",
            session_id,
            priority,
            len(text or ""),
        )
        return False
    route = "impose" if priority == "now" else "dispatch"
    logger.info(
        "[agent-factory.runtime-message] session_id=%s priority=%s route=%s message_chars=%d",
        session_id,
        priority,
        route,
        len(text or ""),
    )
    if priority == "now":
        await session.impose(text)
    else:
        await session.dispatch(text)
    return True


def notify_runtime_session(
    session_id: str,
    message: str,
    *,
    source: str,
    level: str = "info",
    appspace_name: str | None = None,
    app_handle: Any = None,
) -> bool:
    """Route Lens notifications through egregore's native notification turn."""
    import lens.appspace as appspace
    from lens.runtime.egregore_adapter import runtime_registry
    from egregore.core.appspace.sessions import resolve_sessions

    name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
    sessions = resolve_sessions(name)
    session = sessions.get(str(session_id))
    if session is None:
        lens_agent = runtime_registry.agent_for(str(session_id))
        if lens_agent is not None:
            try:
                session = sessions.get_or_create(
                    session_id=str(session_id),
                    agent=lens_agent._agent,
                    storage_root=getattr(appspace, "SESSIONS_ROOT", None),
                    file_versioning=True,
                )
                logger.info(
                    "[agent-factory.runtime-notify] session_id=%s route=materialized_runtime_session source=%s level=%s message_chars=%d",
                    session_id,
                    source,
                    level,
                    len(message or ""),
                )
            except Exception:
                logger.exception(
                    "[agent-factory.runtime-notify] failed to materialize runtime session session_id=%s",
                    session_id,
                )
    if session is None:
        logger.info(
            "[agent-factory.runtime-notify] session_id=%s route=pending_no_live_session source=%s level=%s message_chars=%d",
            session_id,
            source,
            level,
            len(message or ""),
        )
        return False
    lens_agent = runtime_registry.agent_for(str(session_id))
    if app_handle is not None and lens_agent is not None:
        from lens.runtime.egregore_adapter.stream_bridge import attach_agent_stream_bridge

        attach_agent_stream_bridge(lens_agent, str(session_id), app_handle)
    logger.info(
        "[agent-factory.runtime-notify] session_id=%s route=notify source=%s level=%s message_chars=%d",
        session_id,
        source,
        level,
        len(message or ""),
    )
    session.notify(message, source=source, level=level)
    return True


def rewind_session(
    session_id: str,
    target: Any,
    *,
    mode: str = "context_only",
    fork_session_id: str | None = None,
    storage_root: Any = None,
    appspace_name: str | None = None,
) -> dict[str, Any]:
    """Drive egregore's ``RuntimeSession.rewind`` — the hard fork-at-revision.

    Consumes the live ``RuntimeSession`` (``egregore.core.appspace.sessions``):
    its ``rewind(target, mode=…)`` does pact's native fork-at, returns the rewound
    line as a standalone ``ContextTree`` (the current line is untouched), and inserts
    a rewind-mark. ``target`` is a message handle («u7»/u7/a3) or an int revision —
    egregore's ``_resolve_moment`` resolves it, so lens does not pre-resolve.

    Binds the rewound line to the fork session's own ``.pact`` (egregore's
    ``SessionFileManager`` path layout) so the fork persists as its own session.
    Returns a JSON-safe record of the fork; raises if no live runtime is up for
    ``session_id`` (the rewind surface is unreachable headless — it needs a running
    session to fork-at-revision).
    """
    import lens.appspace as appspace
    from egregore.core.appspace.session.paths import SessionFileManager
    from egregore.core.appspace.sessions import resolve_sessions

    name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
    session = resolve_sessions(name).get(str(session_id))
    if session is None:
        raise RuntimeError(
            "rewind_session needs a live egregore RuntimeSession for "
            f"{session_id} (none is open); start/load the session first"
        )

    fork_pact_path: Path | None = None
    if fork_session_id:
        root = storage_root if storage_root is not None else getattr(
            appspace, "EGREGORE_SESSIONS_ROOT", None
        )
        paths = SessionFileManager.for_session(str(fork_session_id), storage_root=root)
        paths.pact_dir.mkdir(parents=True, exist_ok=True)
        fork_pact_path = paths.pact_file

    rewound = session.rewind(target, mode=mode, path=fork_pact_path)

    report = getattr(rewound, "fork_report", None)
    metadata = getattr(rewound, "metadata", None)
    record: dict[str, Any] = {
        "fork_session_id": str(fork_session_id) if fork_session_id else None,
        "fork_root_id": str(getattr(metadata, "id", "")) or None,
        "mode": mode,
        "target": target,
        "fork_pact_path": str(fork_pact_path) if fork_pact_path else None,
        "fork_report": dict(report) if isinstance(report, dict) else {},
    }
    return record


if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent
