"""Concierge / status commands for the projects domain.

``project_status_digest`` reads project sessions, action items, and plan docs
from disk/SQLite and overlays the *live* running flag from
``runtime_registry.active_task`` (consume — the runtime owns task liveness).

``ensure_project_concierge_session`` idempotently mints the project's single
durable concierge session: its OWN per-project session, separate from the
project's chat sessions (the digest above filters ``terminal_chat_kind ==
"concierge"`` out). It consumes ``session_admin.new_session`` for the minting
seam and ``ProfileStore`` for the durable per-project profile bundle.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import json
import logging
import threading
import time
from typing import TYPE_CHECKING, Any

from lens.domains.projects._helpers import (
    _ensure_project_internal_workspace,
    _project_internal_workspace_dir,
    _read_project,
    _validate_project_id,
)
from lens.domains.projects._read_cache import (
    directory_files_stamp,
    sqlite_file_stamp,
)
from lens.domains.projects.action_column_rules import read_scope_columns
from lens.domains.projects.docs import _project_doc_summaries
from lens.domains.sessions import session_admin
from lens.domains.sessions.session_admin import (
    _meta_to_model,
    _read_session_ui_map,
    _set_session_project,
)
from lens.schemas import (
    InitArgs,
    Project,
    ProjectConciergeSessionArgs,
    ProjectStatusDigestArgs,
    ProjectStatusDigestResult,
    SessionMeta,
)
from lens.session_meta import SessionMetaStore
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

# Marks a profile + session as the project's durable concierge. The digest
# filters these out; ``_find_project_concierge_session`` finds them.
_CONCIERGE_PROFILE_PREFIX = "project-concierge:"
_MAX_DIGEST_CACHE = 64


@dataclass(frozen=True)
class _DigestStaticSnapshot:
    project_name: str
    base_sessions: tuple[SessionMeta, ...]
    open_actions: int
    in_progress_actions: int
    waiting_on_user: int
    draft_plans: int
    open_plan_comments: int
    top_actions: tuple[dict[str, Any], ...]
    top_docs: tuple[dict[str, Any], ...]


_DIGEST_CACHE_LOCK = threading.Lock()
_DIGEST_CACHE: OrderedDict[tuple[str, str], tuple[tuple[Any, ...], _DigestStaticSnapshot]] = OrderedDict()


def _clear_project_digest_cache() -> None:
    with _DIGEST_CACHE_LOCK:
        _DIGEST_CACHE.clear()


def _digest_stamp(project_id: str) -> tuple[str, tuple[Any, ...]] | None:
    import lens.appspace as appspace
    from lens.stores import scaffold_cache

    db_info = sqlite_file_stamp(scaffold_cache.UI_CACHE_DB_PATH)
    if db_info is None:
        return None
    db_file, db_stamp = db_info
    sessions_stamp = directory_files_stamp(appspace.SESSIONS_ROOT, subdir_file="meta.json")
    plans_dir = _project_internal_workspace_dir(project_id) / "plans"
    plans_stamp = directory_files_stamp(plans_dir, predicate_suffix=".md")
    comments_stamp = directory_files_stamp(plans_dir / ".comments")
    return db_file, (db_stamp, sessions_stamp, plans_stamp, comments_stamp)


def _read_project_sessions_base(project_id: str) -> list[SessionMeta]:
    """Read a project's sessions from disk + SQLite BEFORE live-turn overlay."""
    import lens.appspace as appspace

    project_id = _validate_project_id(project_id)
    sessions: list[SessionMeta] = []
    session_ui_by_id = _read_session_ui_map()
    if not appspace.SESSIONS_ROOT.exists():
        return sessions
    meta_store = SessionMetaStore(appspace.SESSIONS_ROOT)
    for child in appspace.SESSIONS_ROOT.iterdir():
        if not child.is_dir():
            continue
        ui = session_ui_by_id.get(child.name)
        if not ui or ui.get("project_id") != project_id:
            continue
        meta = meta_store.read_optional_dir(child, log_context="projects")
        if meta is None or not meta.get("provider"):
            continue
        sessions.append(_meta_to_model(child.name, meta, session_ui_by_id))
    sessions.sort(key=lambda item: item.updated_at, reverse=True)
    return sessions


def _read_project_sessions(project_id: str) -> list[SessionMeta]:
    """Return a project's sessions, with the live running flag consumed from the runtime.

    Session metadata comes from disk (``meta.json``) + the UI-cache project map;
    ``is_running`` / ``active_task_id`` are NOT re-derived — they reflect
    ``runtime_registry.active_task`` (the runtime owns turn liveness).
    """
    return [session_admin.with_live_turn(model) for model in _read_project_sessions_base(project_id)]


def _project_status_action_rows(project_id: str) -> list[dict[str, Any]]:
    """Return EVERY action-item payload of a project, newest first (SQLite), read
    with its columns in one snapshot. Counts are taken over all of them; only
    the examples shown are bounded (by the caller).

    Each payload carries ``_kind``, the kind of the column its status reads
    as in the project's columns (C37), so counts never depend on names, and
    ``_subtask`` (its story is an existing ticket).
    """
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute("BEGIN")
            scope = read_scope_columns(conn, project_id)
            rows = conn.execute(
                """
                SELECT a.item_json,
                       EXISTS (SELECT 1 FROM action_items p WHERE p.id = a.parent_id) AS is_subtask
                FROM action_items a
                WHERE a.project_id = ?
                ORDER BY a.updated_at DESC, a.created_at DESC

                """,
                (project_id,),
            ).fetchall()
            conn.rollback()
    except Exception:
        return []

    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            item = json.loads(str(row[0] or "{}"))
        except Exception:
            continue
        if isinstance(item, dict):
            item["status"] = scope.serve(item.get("status"))
            item["_kind"] = scope.kind_of(item["status"])
            item["_subtask"] = bool(row[1])
            out.append(item)
    return out


# ---------------------------------------------------------------------------
# Digest payload
# ---------------------------------------------------------------------------

def _compute_digest_static_snapshot(project_id: str) -> _DigestStaticSnapshot:
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")

    base_sessions = tuple(
        session
        for session in _read_project_sessions_base(project_id)
        if session.terminal_chat_kind != "concierge"
        and session.terminal_chat_role != "concierge"
        and not str(session.profile_id or "").startswith("project-concierge:")
    )
    actions = _project_status_action_rows(project_id)
    # Totals count stories and standalone tickets (C37); a subtask waiting on
    # the user stays visible through the explicit human-wait signal.
    open_any = [item for item in actions if item.get("_kind") not in {"done", "dropped"}]
    open_actions = [item for item in open_any if not item.get("_subtask")]
    in_progress_actions = [item for item in open_actions if item.get("_kind") == "active"]
    waiting_on_user = [
        item for item in open_any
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
    top_actions = tuple(
        {
            "id": item.get("id"),
            "title": item.get("title"),
            "status": item.get("status"),
            # The KIND of the column it is in (C37): a custom column's id says nothing.
            "kind": item.get("_kind"),
            "priority": item.get("priority"),
            "waiting_on": (item.get("metadata") or {}).get("waiting_on"),
        }
        for item in open_actions[:8]
    )
    top_docs = tuple(
        {
            "kind": "plans",
            "slug": plan.slug,
            "title": plan.title,
            "status": plan.status,
            "open_comments": int(plan.metadata.get("open_comments") or 0)
            if isinstance(plan.metadata, dict)
            else 0,
            # Progress from the plan's task boxes, beside its written status.
            "checklist_done": plan.checklist_done,
            "checklist_total": plan.checklist_total,
        }
        for plan in plans[:8]
    )
    return _DigestStaticSnapshot(
        project_name=project.name,
        base_sessions=base_sessions,
        open_actions=len(open_actions),
        in_progress_actions=len(in_progress_actions),
        waiting_on_user=len(waiting_on_user),
        draft_plans=len(draft_plans),
        open_plan_comments=open_comments,
        top_actions=top_actions,
        top_docs=top_docs,
    )


def _project_status_digest_payload(project_id: str) -> ProjectStatusDigestResult:
    project_id = _validate_project_id(project_id)
    stamp_info = _digest_stamp(project_id)
    snapshot: _DigestStaticSnapshot | None = None
    cache_key: tuple[str, str] | None = None
    if stamp_info is not None:
        db_file, stamp = stamp_info
        cache_key = (db_file, project_id)
        with _DIGEST_CACHE_LOCK:
            cached = _DIGEST_CACHE.get(cache_key)
            if cached is not None and cached[0] == stamp:
                _DIGEST_CACHE.move_to_end(cache_key)
                snapshot = cached[1]
    if snapshot is None:
        # Ensure the internal workspace directory exists before taking the
        # race-check stamp so first-time directory/resource initialization on a
        # brand-new project does not look like a concurrent external mutation.
        project = _read_project(project_id)
        if project is None:
            raise RuntimeError(f"project not found: {project_id}")
        _ensure_project_internal_workspace(project.id, project.name)
        pre_compute_stamp = _digest_stamp(project_id)
        snapshot = _compute_digest_static_snapshot(project_id)
        post_stamp_info = _digest_stamp(project_id)
        if pre_compute_stamp is not None and post_stamp_info == pre_compute_stamp:
            post_db_file, post_stamp = post_stamp_info
            post_key = (post_db_file, project_id)
            with _DIGEST_CACHE_LOCK:
                if post_key in _DIGEST_CACHE:
                    _DIGEST_CACHE.move_to_end(post_key)
                _DIGEST_CACHE[post_key] = (post_stamp, snapshot)
                while len(_DIGEST_CACHE) > _MAX_DIGEST_CACHE:
                    _DIGEST_CACHE.popitem(last=False)

    # Always overlay live turn state fresh so running/idle counts are never stale.
    sessions = [session_admin.with_live_turn(model) for model in snapshot.base_sessions]
    running_sessions = [session for session in sessions if session.is_running]
    idle_sessions = [session for session in sessions if not session.is_running]
    summary_parts = [
        f"{len(running_sessions)} running",
        f"{snapshot.open_actions} open actions",
        f"{snapshot.draft_plans} draft plans",
    ]
    if snapshot.waiting_on_user:
        summary_parts.append(f"{snapshot.waiting_on_user} waiting on you")
    if snapshot.open_plan_comments:
        summary_parts.append(f"{snapshot.open_plan_comments} open comments")

    return ProjectStatusDigestResult(
        project_id=project_id,
        project_name=snapshot.project_name,
        summary=" · ".join(summary_parts),
        running_sessions=len(running_sessions),
        idle_sessions=len(idle_sessions),
        open_actions=snapshot.open_actions,
        in_progress_actions=snapshot.in_progress_actions,
        waiting_on_user=snapshot.waiting_on_user,
        draft_plans=snapshot.draft_plans,
        open_plan_comments=snapshot.open_plan_comments,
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
        actions=[dict(row) for row in snapshot.top_actions],
        docs=[dict(row) for row in snapshot.top_docs],
    )


async def project_status_digest_impl(
    body: ProjectStatusDigestArgs,
    app_handle: "AppHandle",
) -> ProjectStatusDigestResult:
    """wire: projects.project_status_digest"""
    from lens.stores.blocking import run_blocking

    return await run_blocking(_project_status_digest_payload, body.project_id)


# ---------------------------------------------------------------------------
# Durable per-project concierge session (idempotent ensure)
# ---------------------------------------------------------------------------

def _concierge_profile_id(project_id: str) -> str:
    return f"{_CONCIERGE_PROFILE_PREFIX}{_validate_project_id(project_id)}"


def _project_concierge_profile_bundle(project: Project) -> tuple[str, dict[str, Any]]:
    """Build the durable concierge profile bundle for a project.

    Derives from the project's own ``default_profile_id`` (consumed via
    ``ProfileStore``) so the concierge inherits the project's provider/scaffolds;
    falls back to a minimal bundle when the project has no default profile (or it
    is unreadable headless). The file_manager scaffold is rooted at the project's
    Lens-owned nerve center so the concierge can read status docs but not write.
    """
    from lens.domains.profiles.normalize import normalise_profile_bundle
    from lens.domains.profiles.store import ProfileStore

    store = ProfileStore()
    base: dict[str, Any] = {}
    if project.default_profile_id:
        raw = store.read_profile(project.default_profile_id)
        if isinstance(raw, dict):
            base = normalise_profile_bundle(
                project.default_profile_id, raw, store.read_scaffold_profile
            )

    profile_id = _concierge_profile_id(project.id)
    internal_dir = _project_internal_workspace_dir(project.id)
    scaffolds = list(base.get("scaffolds") or [])
    if "file_manager" not in scaffolds:
        scaffolds.append("file_manager")
    configs = dict(base.get("scaffold_configs") or {})
    file_manager_config = dict(configs.get("file_manager") or {})
    file_manager_config["working_dir"] = str(internal_dir)
    configs["file_manager"] = file_manager_config

    base_instructions = str(base.get("instructions") or project.instructions or "").strip()
    concierge_instructions = f"""
You are the project concierge for {project.name}.

Answer project status questions tersely. Use project_status_digest(project_id="{project.id}") for "where are we", "what needs me", "what is blocked", and similar status questions.
Use the file_manager scaffold only to read the project nerve center rooted at {internal_dir}. Do not write, edit, move, or delete files from this concierge session.
When referencing project plans, docs, or reports, use [[wikilinks]] with their slug or title so Lens can open the Project Wiki.
Prefer concise bullets and name the next user decision when one exists.
""".strip()

    bundle: dict[str, Any] = {
        **base,
        "id": profile_id,
        "source_profile_id": project.default_profile_id,
        "name": f"{project.name} concierge",
        "provider": base.get("provider", ""),
        "scaffolds": scaffolds,
        "scaffold_configs": configs,
        "instructions": (
            f"{base_instructions}\n\n{concierge_instructions}"
            if base_instructions
            else concierge_instructions
        ),
        "agent_settings": dict(base.get("agent_settings") or {}),
    }
    bundle["metadata"] = {
        **(base.get("metadata") if isinstance(base.get("metadata"), dict) else {}),
        "project_id": project.id,
        "concierge": True,
    }
    return profile_id, bundle


def _meta_is_concierge(meta: dict[str, Any]) -> bool:
    if str(meta.get("profile_id") or "").startswith(_CONCIERGE_PROFILE_PREFIX):
        return True
    terminal = meta.get("terminal_chat_state")
    if isinstance(terminal, dict) and terminal.get("kind") == "concierge":
        return True
    return False


def _find_project_concierge_session(project_id: str) -> SessionMeta | None:
    """Return the project's existing durable concierge session, if any.

    Scans the project's session dirs directly (via the UI project-link map) for
    the concierge-tagged one. Deliberately does NOT go through
    ``_read_project_sessions`` — that reader drops sessions with an empty
    ``provider`` (the concierge inherits the project profile's provider, which may
    be blank), and idempotency must hold regardless. The digest still *excludes*
    these via its own filter, so the concierge stays out of the status view.
    """
    import lens.appspace as appspace

    project_id = _validate_project_id(project_id)
    if not appspace.SESSIONS_ROOT.exists():
        return None
    session_ui_by_id = _read_session_ui_map()
    meta_store = SessionMetaStore(appspace.SESSIONS_ROOT)
    for child in appspace.SESSIONS_ROOT.iterdir():
        if not child.is_dir():
            continue
        ui = session_ui_by_id.get(child.name)
        if not ui or ui.get("project_id") != project_id:
            continue
        meta = meta_store.read_optional_dir(child, log_context="projects")
        if meta is None or not _meta_is_concierge(meta):
            continue
        return _meta_to_model(child.name, meta, session_ui_by_id)
    return None


def _stamp_concierge_meta(session_id: str, profile_id: str) -> None:
    """Tag a freshly minted session's meta as the durable concierge.

    ``new_session`` writes a generic stub; we overlay the concierge terminal-chat
    state (so ``_meta_to_model`` / the digest classify it as concierge) and bind
    the durable profile id onto the meta.
    """
    import lens.appspace as appspace

    def update_meta(meta: dict[str, Any]) -> None:
        meta["profile_id"] = profile_id
        meta["terminal_chat_state"] = {
            "awaiting_assistant": False,
            "kind": "concierge",
            "role": "concierge",
            "source": "lens.projects",
        }

    SessionMetaStore(appspace.SESSIONS_ROOT).update(
        session_id,
        mutate=update_meta,
        touch_updated_at=True,
        create=True,
        malformed_as_empty=True,
        log_context="projects.concierge",
    )


def _ensure_project_concierge_session(project_id: str) -> SessionMeta:
    """Idempotently ensure the project's single durable concierge session.

    Returns the existing concierge session when one is already on disk; otherwise
    mints a new durable session bound to the project's concierge profile bundle
    (via ``session_admin.new_session``), tags it as concierge in its meta, and
    persists the bundle through ``ProfileStore``. No live agent is required — the
    concierge is durable state; the first send lazy-mounts the runtime.
    """
    import lens.appspace as appspace
    from lens.appspace import CACHE_ROOT
    from lens.domains.profiles.store import ProfileStore
    from lens.stores.event_store import SessionEventStore
    from lens.stores.ui_cache import SessionUiCache

    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)

    existing = _find_project_concierge_session(project.id)
    if existing is not None:
        return existing

    profile_id, bundle = _project_concierge_profile_bundle(project)
    try:
        ProfileStore().write_profile(profile_id, bundle, sync_to_egregore=False)
    except Exception:
        logger.exception("[projects] failed to persist concierge profile %s", profile_id)

    title = f"{project.name} concierge"
    new_id, _result = session_admin.new_session(
        InitArgs(
            provider=str(bundle.get("provider") or ""),
            scaffolds=list(bundle.get("scaffolds") or []),
            profile_id=profile_id,
            project_id=project.id,
        ),
        SessionUiCache(CACHE_ROOT / "session-ui.sqlite3"),
        SessionEventStore(CACHE_ROOT / "session-events.sqlite3"),
        None,
    )
    _stamp_concierge_meta(new_id, profile_id)
    _set_session_project(new_id, project.id, title)

    session_dir = appspace.SESSIONS_ROOT / new_id
    meta = SessionMetaStore(appspace.SESSIONS_ROOT).read_optional_dir(
        session_dir,
        log_context="projects",
    )
    return _meta_to_model(new_id, meta or {}, _read_session_ui_map())


async def ensure_project_concierge_session_impl(
    body: ProjectConciergeSessionArgs,
    app_handle: "AppHandle",
) -> SessionMeta:
    """wire: projects.ensure_project_concierge_session"""
    return _ensure_project_concierge_session(body.project_id)
