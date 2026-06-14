"""Concierge / status commands for the projects domain.

``project_status_digest`` is built here: it reads project sessions, action
items, and plan docs from disk/SQLite and overlays the *live* running flag from
``runtime_registry.active_task`` (consume — the runtime owns task liveness).

DEFERRED (still pending the runtime/session-mint seam):
  ensure_project_concierge_session: needs _new_chat_profile_bundle,
  SESSION_UI_CACHE.upsert_state, ensure_manifest, session minting.
"""

from __future__ import annotations

import json
import logging
import time
from typing import TYPE_CHECKING, Any

from lens.domains.projects._helpers import _read_project, _validate_project_id
from lens.domains.projects.docs import _project_doc_summaries
from lens.domains.sessions.session_admin import (
    _meta_to_model,
    _read_session_meta,
    _read_session_ui_map,
)
from lens.log_bridge import install_frontend_log_handler
from lens.schemas import ProjectStatusDigestArgs, ProjectStatusDigestResult, SessionMeta
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Reads (disk + SQLite), with the live running flag overlaid from the runtime
# ---------------------------------------------------------------------------

def _read_project_sessions(project_id: str) -> list[SessionMeta]:
    """Return a project's sessions, with the live running flag consumed from the runtime.

    Session metadata comes from disk (``meta.json``) + the UI-cache project map;
    ``is_running`` / ``active_task_id`` are NOT re-derived — they reflect
    ``runtime_registry.active_task`` (the runtime owns turn liveness).
    """
    import lens.appspace as appspace
    from lens.runtime.egregore_adapter import runtime_registry

    project_id = _validate_project_id(project_id)
    sessions: list[SessionMeta] = []
    session_ui_by_id = _read_session_ui_map()
    if not appspace.SESSIONS_ROOT.exists():
        return sessions
    for child in appspace.SESSIONS_ROOT.iterdir():
        if not child.is_dir():
            continue
        ui = session_ui_by_id.get(child.name)
        if not ui or ui.get("project_id") != project_id:
            continue
        meta = _read_session_meta(child)
        if meta is None or not meta.get("provider"):
            continue
        model = _meta_to_model(child.name, meta, session_ui_by_id)
        task = runtime_registry.active_task(child.name)
        if task is not None:
            model = model.model_copy(
                update={"is_running": True, "active_task_id": task.get_name()}
            )
        sessions.append(model)
    sessions.sort(key=lambda item: item.updated_at, reverse=True)
    return sessions


def _project_status_action_rows(project_id: str) -> list[dict[str, Any]]:
    """Return a project's most-recent action-item payloads (SQLite)."""
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT item_json
                FROM action_items
                WHERE project_id = ?
                ORDER BY updated_at DESC, created_at DESC
                LIMIT 12
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        return []

    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            item = json.loads(str(row[0] or "{}"))
        except Exception:
            continue
        if isinstance(item, dict):
            out.append(item)
    return out


# ---------------------------------------------------------------------------
# Digest payload
# ---------------------------------------------------------------------------

def _project_status_digest_payload(project_id: str) -> ProjectStatusDigestResult:
    project_id = _validate_project_id(project_id)
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")

    sessions = [
        session
        for session in _read_project_sessions(project_id)
        if session.terminal_chat_kind != "concierge"
        and session.terminal_chat_role != "concierge"
        and not str(session.profile_id or "").startswith("project-concierge:")
    ]
    actions = _project_status_action_rows(project_id)
    open_actions = [
        item for item in actions
        if str(item.get("status") or "") not in {"done", "cancelled"}
    ]
    in_progress_actions = [
        item for item in open_actions
        if str(item.get("status") or "") == "in_progress"
    ]
    waiting_on_user = [
        item for item in open_actions
        if str((item.get("metadata") or {}).get("waiting_on") or "") == "user"
    ]

    try:
        plans = _project_doc_summaries(project_id, "plans")
    except Exception:
        plans = []
    draft_plans = [plan for plan in plans if plan.status == "draft"]
    open_comments = sum(
        int(plan.metadata.get("open_comments") or 0)
        for plan in plans
        if isinstance(plan.metadata, dict)
    )
    running_sessions = [session for session in sessions if session.is_running]
    idle_sessions = [session for session in sessions if not session.is_running]
    summary_parts = [
        f"{len(running_sessions)} running",
        f"{len(open_actions)} open actions",
        f"{len(draft_plans)} draft plans",
    ]
    if waiting_on_user:
        summary_parts.append(f"{len(waiting_on_user)} waiting on you")
    if open_comments:
        summary_parts.append(f"{open_comments} open comments")

    return ProjectStatusDigestResult(
        project_id=project_id,
        project_name=project.name,
        summary=" · ".join(summary_parts),
        running_sessions=len(running_sessions),
        idle_sessions=len(idle_sessions),
        open_actions=len(open_actions),
        in_progress_actions=len(in_progress_actions),
        waiting_on_user=len(waiting_on_user),
        draft_plans=len(draft_plans),
        open_plan_comments=open_comments,
        updated_at=int(time.time() * 1000),
        sessions=[
            {
                "id": session.id,
                "title": session.title,
                "status": "running" if session.is_running else "idle",
                "profile": session.profile_name or session.profile_id or "",
                "updated_at": session.updated_at,
            }
            for session in sessions[:8]
        ],
        actions=[
            {
                "id": item.get("id"),
                "title": item.get("title"),
                "status": item.get("status"),
                "priority": item.get("priority"),
                "waiting_on": (item.get("metadata") or {}).get("waiting_on"),
            }
            for item in open_actions[:8]
        ],
        docs=[
            {
                "kind": "plans",
                "slug": plan.slug,
                "title": plan.title,
                "status": plan.status,
                "open_comments": int(plan.metadata.get("open_comments") or 0)
                if isinstance(plan.metadata, dict)
                else 0,
            }
            for plan in plans[:8]
        ],
    )


async def project_status_digest_impl(
    body: ProjectStatusDigestArgs,
    app_handle: "AppHandle",
) -> ProjectStatusDigestResult:
    """wire: projects.project_status_digest"""
    install_frontend_log_handler(app_handle)
    return _project_status_digest_payload(body.project_id)
