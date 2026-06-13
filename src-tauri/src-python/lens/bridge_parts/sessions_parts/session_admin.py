from lens.schemas import SessionMeta
from lens import appspace
from lens.log_bridge import install_frontend_log_handler
from lens.bridge_events import emit_change


async def reserve_branch_session(
    body: ReserveBranchSessionArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Persist a branch session identity before rewind materialization.

    Lens creates branch UI optimistically, but every visible session id must
    exist on disk immediately so reloads, rail clicks, and background
    hydration never point at a ghost id. The later rewind_session call writes
    the real history into this same session id.
    """
    install_frontend_log_handler(app_handle)
    branch_session_id = body.branch_session_id.strip()
    if not branch_session_id:
        raise RuntimeError("branch_session_id cannot be empty")

    parent_meta: dict[str, Any] = {}
    parent_ui: dict[str, Any] | None = None
    parent_project_id: str | None = None
    if body.parent_session_id:
        parent_dir = appspace.SESSIONS_ROOT / body.parent_session_id
        parent_meta = _read_session_meta(parent_dir) or {}
        if not parent_meta:
            raise RuntimeError(f"parent session not found: {body.parent_session_id}")
        parent_ui = _read_session_ui(body.parent_session_id)
        parent_project_id = parent_ui.get("project_id") if parent_ui else None

    session_dir = appspace.SESSIONS_ROOT / branch_session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    existing_meta = _read_session_meta(session_dir) or {}
    now = int(time.time() * 1000)
    parent_title = (
        _session_display_title(body.parent_session_id, parent_meta, parent_ui)
        if body.parent_session_id and parent_meta
        else "session"
    )
    title = (body.title or "").strip() or f"Branch of {parent_title}"
    parent_profile_id = (
        parent_meta.get("profile_id")
        if isinstance(parent_meta.get("profile_id"), str)
        else None
    )
    default_profile_id, default_profile = _new_chat_profile_bundle()
    profile_id = parent_profile_id or default_profile_id
    profile_data = (
        _session_profile_bundle(body.parent_session_id)[1]
        if body.parent_session_id and _session_profile_bundle(body.parent_session_id) is not None
        else default_profile
    )
    provider = body.provider or parent_meta.get("provider") or profile_data.get("provider", "")
    scaffolds = list(body.scaffolds or parent_meta.get("scaffolds") or profile_data.get("scaffolds") or [])
    stub_meta = {
        **existing_meta,
        "title": title,
        "provider": provider,
        "scaffolds": scaffolds,
        "instructions": existing_meta.get("instructions", ""),
        "history_path": existing_meta.get("history_path", "history.jsonl"),
        "created_at": existing_meta.get("created_at", now),
        "updated_at": now,
        "parent_id": body.parent_session_id,
        "branch_id": existing_meta.get("branch_id") or branch_session_id,
        "parent_branch_id": existing_meta.get("parent_branch_id") or body.parent_session_id,
        "branch_kind": body.branch_kind or existing_meta.get("branch_kind") or "worker",
        "auxiliary_kind": body.auxiliary_kind or existing_meta.get("auxiliary_kind"),
        "target_branch_id": body.target_branch_id or existing_meta.get("target_branch_id"),
        "fork_ref": body.fork_ref or existing_meta.get("fork_ref"),
        "provider_request_count": existing_meta.get("provider_request_count", 0),
        "provider_request_counts_by_turn": existing_meta.get("provider_request_counts_by_turn", {}),
        "outbound_ai_request_count": existing_meta.get("outbound_ai_request_count", 0),
        "outbound_ai_request_counts_by_turn": existing_meta.get("outbound_ai_request_counts_by_turn", {}),
        "outbound_ai_request_log": existing_meta.get("outbound_ai_request_log", []),
    }
    if profile_id:
        stub_meta["profile_id"] = profile_id
        stub_meta["profile_snapshot"] = _normalise_profile_bundle(profile_id, profile_data)
    try:
        (session_dir / "meta.json").write_text(json.dumps(stub_meta, indent=2))
        (session_dir / str(stub_meta["history_path"])).touch(exist_ok=True)
        _write_session_ui_title(branch_session_id, title, "placeholder")
        if parent_project_id:
            _set_session_project(branch_session_id, str(parent_project_id), title)
    except Exception:
        logger.exception("[branch] failed to reserve branch session %s", branch_session_id)
        raise

    runtime = _runtime_for(branch_session_id)
    runtime.agent = runtime.agent
    runtime.active_task = None
    runtime.active_task_id = None
    runtime.profile_id = profile_id
    runtime.hydration_state = "branching"
    _bind_current_runtime(branch_session_id)
    emit_change(app_handle, "sessions_changed", {
        "id": branch_session_id,
        "parent_id": body.parent_session_id,
        "reserved": True,
    })
    logger.info(
        "[branch] reserved session branch=%s parent=%s title=%s",
        branch_session_id,
        body.parent_session_id,
        title,
    )
    return _meta_to_model(branch_session_id, stub_meta)


async def rename_session(body: RenameSessionArgs, app_handle: AppHandle) -> SessionMeta:
    """Update Lens's UI title for a session. The agent restore sidecar
    stays in meta.json; app-owned display state lives in SQLite."""
    session_dir = appspace.SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = body.title.strip()
    if not title:
        raise RuntimeError("title cannot be empty")
    _write_session_ui_title(body.session_id, title, "manual")
    emit_change(app_handle, "sessions_changed", {"id": body.session_id})
    return _meta_to_model(body.session_id, meta)


async def generate_session_title(
    body: GenerateSessionTitleArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Generate and store a Lens UI title for a session.

    Requires at least two user interactions so a brand-new chat remains
    "New session" until there is enough semantic signal.
    """
    install_frontend_log_handler(app_handle)
    session_dir = appspace.SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    runtime = _runtime_for_optional(body.session_id)
    agent = runtime.agent if runtime is not None else None
    await _generate_session_title_meta(body.session_id, meta, agent)
    emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "title_generated": True,
    })
    return _meta_to_model(body.session_id, meta)


async def archive_session(
    body: ArchiveSessionArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Archive or restore a session without deleting its files."""
    install_frontend_log_handler(app_handle)
    session_dir = appspace.SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = _session_display_title(body.session_id, meta, _read_session_ui(body.session_id))
    _set_session_archived(body.session_id, body.archived, fallback_title=title)
    auxiliary_ids: list[str] = []
    if meta.get("branch_kind") != "auxiliary":
        auxiliary_ids = _set_auxiliary_children_archived(body.session_id, body.archived)
    emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "archived": body.archived,
        "auxiliary_ids": auxiliary_ids,
    })
    emit_change(app_handle, "projects_changed", {
        "session_id": body.session_id,
        "archived": body.archived,
        "auxiliary_ids": auxiliary_ids,
    })
    return _meta_to_model(body.session_id, meta)
