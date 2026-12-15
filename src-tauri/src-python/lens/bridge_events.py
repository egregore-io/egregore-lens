"""Frontend event helpers shared by Lens bridge modules."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def _string_key(value: Any, fallback: str) -> str:
    if isinstance(value, str) and value.strip():
        return value.strip()[:256]
    return fallback


def _publish_known_lane(kind: str, payload: dict[str, Any]) -> bool:
    """Route core change kinds onto their declared Lens event-bus lanes (T-1481).

    Returns True when the event was handled by a core bus lane so the caller
    does not duplicate it onto the legacy global ``agui`` channel.
    """
    from lens.bus.core_events import publish_core

    if kind == "sessions_changed":
        sid = _string_key(
            payload.get("session_id") or payload.get("sessionId") or payload.get("id"),
            "all",
        )
        publish_core(
            "lens.core/sessions",
            "session.changed",
            {**payload, "session_id": sid},
            by="lens.sessions",
        )
        return True

    if kind == "session_file_restored":
        sid = _string_key(
            payload.get("session_id") or payload.get("sessionId") or payload.get("id"),
            "all",
        )
        publish_core(
            "lens.core/sessions",
            "session.file_restored",
            {**payload, "session_id": sid},
            by="lens.sessions",
        )
        return True

    if kind == "projects_changed":
        key = _string_key(
            payload.get("id")
            or payload.get("project_id")
            or payload.get("projectId")
            or payload.get("path")
            or payload.get("slug"),
            "all",
        )
        if any(k in payload for k in ("plan_comment", "planComment", "commentId", "comment_id")):
            event_type = "plan_comment.changed"
        elif any(k in payload for k in ("doc", "doc_kind", "docPath", "slug", "page_review", "page_read", "path")):
            event_type = "doc.changed"
        else:
            event_type = "project.changed"
        publish_core(
            "lens.core/projects",
            event_type,
            {**payload, "key": key},
            by="lens.projects",
        )
        return True

    if kind == "comment_threads_changed":
        tid = _string_key(
            payload.get("threadId")
            or payload.get("thread_id")
            or payload.get("subjectKey")
            or payload.get("path"),
            "all",
        )
        action = str(payload.get("action") or "")
        event_type = "review.changed" if (payload.get("review") or action.startswith("review")) else "thread.changed"
        publish_core(
            "lens.core/comments",
            event_type,
            {**payload, "threadId": tid},
            by="lens.comments",
        )
        return True

    return False


def emit_change(app_handle: Any, kind: str, payload: dict | None = None) -> None:
    """Emit a change notification onto its declared Lens bus lane (or AG-UI fallback)."""
    body = dict(payload) if isinstance(payload, dict) else {}
    try:
        if _publish_known_lane(kind, body):
            return
    except Exception:
        logger.debug("[pubsub] lane publish for %s failed", kind, exc_info=True)
    try:
        from ag_ui.core import CustomEvent

        from lens.runtime.events.emitter import EventEmitter

        EventEmitter(app_handle).emit(CustomEvent(name=kind, value=body))
    except Exception:
        logger.debug("[pubsub] emit %s failed", kind, exc_info=True)
