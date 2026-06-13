from lens.schemas import Project, ProjectDetail, ProjectResource, SessionMeta
from lens.scaffold_cache import _connect_ui_cache_db
from lens.session_manifest import ensure_manifest
from lens import appspace, bridge_stores
from lens.session_manager import session_manager
from lens.bridge_parts.session_runner_parts.session_ops import _record_and_emit_ui_event
from lens.bridge_parts.session_runner_parts.agent_mount import _agent_matches_profile_mount, _mark_agent_profile_mount
from lens.bridge_parts.scaffolds import _instantiate_scaffolds
from lens.log_bridge import install_frontend_log_handler
from lens.bridge_events import emit_change


def _semantic_generate_session_title(provider_id: str, transcript: str) -> str:
    from egregore.core.semantic_function import semantic

    provider, provider_config = _semantic_provider_settings(provider_id)

    @semantic(
        provider=provider,
        provider_config=provider_config,
        temperature=0.2,
        max_tokens=32,
        max_retries=1,
        use_schema_override=False,
    )
    def generate_title(chat_transcript: str) -> str:
        """Generate a concise title for this chat transcript.

        Rules:
        - 3 to 7 words.
        - Name the actual topic or task.
        - Do not use "New session".
        - Do not include quotes or trailing punctuation.
        - Return only the title.

        Transcript:
        {{chat_transcript}}"""
        ...

    return _clean_generated_title(generate_title(transcript))


async def _generate_session_title_meta(
    session_id: str,
    meta: dict[str, Any],
    agent: LensAgent | None = None,
    messages: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if messages is None:
        messages = _messages_for_session_title(session_id, agent)
    transcript = _title_transcript(messages)
    provider = str(meta.get("provider") or "")
    current_title = _session_display_title(session_id, meta, _read_session_ui(session_id))
    if not transcript:
        title = _fallback_title_from_messages(messages)
    else:
        try:
            title = await asyncio.wait_for(
                asyncio.to_thread(
                    _semantic_generate_session_title,
                    provider,
                    transcript,
                ),
                timeout=SESSION_TITLE_SEMANTIC_TIMEOUT_SECONDS,
            )
        except Exception:
            logger.exception("[session-title] semantic generation failed; using fallback")
            title = _fallback_title_from_messages(messages)

    title = _clean_generated_title(title)
    if _is_placeholder_session_title(title):
        if not _is_placeholder_session_title(current_title):
            logger.info(
                "[session-title] keeping existing title for %s after placeholder generation: %r",
                session_id,
                current_title,
            )
            return meta
        logger.info(
            "[session-title] no useful title generated for %s; leaving placeholder alone",
            session_id,
        )
        return meta

    _write_session_ui_title(session_id, title, "semantic")
    logger.info("[session-title] generated %s -> %r", session_id, title)
    return meta


async def _maybe_auto_generate_session_title(
    session_id: str,
    agent: LensAgent | None,
) -> bool:
    meta = _read_session_meta(appspace.SESSIONS_ROOT / session_id)
    if not meta or not _session_title_is_placeholder(session_id, meta):
        return False
    messages = _messages_for_session_title(session_id, agent)
    if not _session_has_title_signal(messages):
        return False
    try:
        await _generate_session_title_meta(session_id, meta, agent, messages=messages)
        return True
    except Exception:
        logger.exception("[session-title] auto generation failed")
        return False


async def _maybe_auto_generate_session_title_and_emit(
    session_id: str,
    agent: LensAgent | None,
    app_handle: AppHandle,
) -> None:
    changed = await _maybe_auto_generate_session_title(session_id, agent)
    if changed:
        emit_change(app_handle, "sessions_changed", {
            "id": session_id,
            "title_generated": True,
        })


async def list_sessions(app_handle: AppHandle) -> SessionListResult:
    """Browse saved sessions for the sidebar. Sorted by updated_at desc."""
    install_frontend_log_handler(app_handle)
    sessions: list[SessionMeta] = []
    auxiliary_by_key: dict[tuple[str, str, str], SessionMeta] = {}
    session_ui_by_id = _read_session_ui_map()
    if appspace.SESSIONS_ROOT.exists():
        for child in appspace.SESSIONS_ROOT.iterdir():
            if not child.is_dir():
                continue
            meta = _read_session_meta(child)
            if meta is None:
                continue
            # Skip stub metas — sessions that only have call_mode/updated_at
            # but no provider/scaffolds. These were created by a now-fixed
            # bug in _set_session_call_mode (writing partial meta before any
            # save_session ran). Listing them in the sidebar lets the user
            # click into an unloadable session, hence the visible symptom of
            # "needs to go to profiles first" + "notes is gone".
            if not meta.get("provider"):
                logger.debug("[session] skipping stub meta in %s", child.name)
                continue
            session = _meta_to_model(child.name, meta, session_ui_by_id, lightweight=True)
            if session.branch_kind == "auxiliary":
                parent = session.parent_id or ""
                target = session.target_branch_id or parent
                aux = session.auxiliary_kind or "auxiliary"
                key = (parent, target, aux)
                previous = auxiliary_by_key.get(key)
                if previous is None or session.updated_at >= previous.updated_at:
                    auxiliary_by_key[key] = session
                continue
            sessions.append(session)
    sessions.extend(auxiliary_by_key.values())
    sessions.sort(key=lambda s: s.updated_at, reverse=True)
    return SessionListResult(
        sessions=sessions,
        current_session_id=session_manager().current_session_id,
    )


async def get_session_details(
    body: SessionDetailsArgs,
    app_handle: AppHandle,
) -> SessionDetailsResult:
    """Return filesystem details for the active or requested session."""
    install_frontend_log_handler(app_handle)
    target_session_id = body.session_id or session_manager().current_session_id
    if not target_session_id:
        return SessionDetailsResult()
    session_dir = appspace.SESSIONS_ROOT / target_session_id
    meta = _read_session_meta(session_dir)
    raw_requests_path = None
    raw_request_count = None
    if meta:
        raw_requests_path = _resolve_session_sidecar_path(
            session_dir,
            meta.get("raw_requests_path") or meta.get("provider_requests_path"),
        )
        raw_request_count = _count_jsonl_records(raw_requests_path)
        meta = _normalise_session_details_meta(meta, target_session_id)
        terminal = _session_terminal_chat_state(target_session_id, meta)
        meta["terminal_chat_state"] = terminal
        meta["latest_event_seq"] = bridge_stores.SESSION_EVENT_STORE.latest_seq(target_session_id)
        meta["tool_event_count"] = bridge_stores.SESSION_EVENT_STORE.count_kinds(
            target_session_id,
            CHAT_TOOL_EVENT_KINDS,
        )
    return SessionDetailsResult(
        session_id=target_session_id,
        directory=str(session_dir),
        exists=session_dir.exists(),
        meta=meta,
        raw_request_count=raw_request_count,
        raw_requests_path=str(raw_requests_path) if raw_requests_path else None,
    )


async def get_lens_ui_projection(
    body: SessionScopedArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    """Return the Lens-owned UI projection derived from committed Pact."""
    install_frontend_log_handler(app_handle)
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        raise ValueError("get_lens_ui_projection requires a session_id")
    return lens_ui_projection_from_artifacts(
        str(session_id),
        sessions_root=appspace.SESSIONS_ROOT,
    )


async def get_lens_ui_projection_window(
    body: LensProjectionWindowArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    """Return a cursor-addressed Pact stream window derived from committed Pact."""
    install_frontend_log_handler(app_handle)
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        raise ValueError("get_lens_ui_projection_window requires a session_id")
    from lens.context_artifact_reader import pact_stream_from_artifacts

    return pact_stream_from_artifacts(
        str(session_id),
        sessions_root=appspace.SESSIONS_ROOT,
        mode="activity_surface",
        anchor_row_id=body.anchor_row_id,
        anchor_seq=body.anchor_seq,
        direction=body.direction,
        limit=body.limit,
    )


async def get_pact_stream(
    body: PactStreamArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    """Return a cursor-addressed Pact stream window."""
    install_frontend_log_handler(app_handle)
    session_id = body.session_id or session_manager().current_session_id
    if not session_id:
        raise ValueError("get_pact_stream requires a session_id")
    from lens.context_artifact_reader import pact_stream_from_artifacts

    return pact_stream_from_artifacts(
        str(session_id),
        sessions_root=appspace.SESSIONS_ROOT,
        mode=body.mode,
        anchor_row_id=body.anchor_row_id,
        anchor_seq=body.anchor_seq,
        direction=body.direction,
        limit=body.limit,
    )


async def list_projects(app_handle: AppHandle) -> ProjectListResult:
    """Browse saved project buckets for the sidebar."""
    install_frontend_log_handler(app_handle)
    return ProjectListResult(projects=_read_projects())


async def create_project(
    body: CreateProjectArgs,
    app_handle: AppHandle,
) -> ProjectMeta:
    """Create a project bucket, or return the existing one by name."""
    install_frontend_log_handler(app_handle)
    project = _ensure_project(body.name)
    project_id = str(project["id"])
    _ensure_project_internal_workspace(project_id, str(project["name"]))
    meta = _project_meta_by_id(project_id) or ProjectMeta(
        id=project_id,
        name=str(project["name"]),
        created_at=int(float(project["created_at"]) * 1000),
        updated_at=int(float(project["updated_at"]) * 1000),
        session_count=0,
    )
    emit_change(app_handle, "projects_changed", {
        "id": meta.id,
        "created": True,
    })
    return meta


async def get_project(
    body: GetProjectArgs,
    app_handle: AppHandle,
) -> ProjectDetail:
    """Return the rich project object used by the bundled Project View."""
    install_frontend_log_handler(app_handle)
    return _read_project_detail(body.project_id)


async def update_project(
    body: UpdateProjectArgs,
    app_handle: AppHandle,
) -> Project:
    """Update project metadata while preserving existing rail/list behavior."""
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    updates: list[str] = []
    values: list[Any] = []
    text_fields = [
        "description",
        "status",
        "color",
        "icon",
        "purpose",
        "instructions",
        "default_profile_id",
        "default_scaffold_profile_id",
    ]
    if _body_has_field(body, "name"):
        name = _normalize_project_name(body.name or "")
        if not name:
            raise RuntimeError("project name cannot be empty")
        updates.append("name = ?")
        values.append(name)
    for field in text_fields:
        if _body_has_field(body, field):
            value = getattr(body, field)
            updates.append(f"{field} = ?")
            if field in {"description", "purpose", "instructions"}:
                values.append(str(value or ""))
            elif field == "status":
                values.append(str(value or "active"))
            else:
                values.append(str(value) if value is not None else None)
    if _body_has_field(body, "trust_policy"):
        policy = body.trust_policy
        updates.append("trust_policy_json = ?")
        values.append(_json_object_text(policy.model_dump() if policy else {}))
    if _body_has_field(body, "metadata"):
        updates.append("metadata_json = ?")
        values.append(_json_object_text(body.metadata or {}))
    if not updates:
        project = _read_project(project_id)
        if project is None:
            raise RuntimeError(f"project not found: {project_id}")
        return project
    now = time.time()
    updates.append("updated_at = ?")
    values.append(now)
    values.append(project_id)
    try:
        with _connect_ui_cache_db() as conn:
            existing = conn.execute(
                "SELECT 1 FROM projects WHERE id = ?",
                (project_id,),
            ).fetchone()
            if existing is None:
                raise RuntimeError(f"project not found: {project_id}")
            conn.execute(
                f"UPDATE projects SET {', '.join(updates)} WHERE id = ?",
                values,
            )
    except Exception:
        logger.exception("[projects] failed to update project %s", project_id)
        raise
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "updated": True,
    })
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    return project


async def add_project_resource(
    body: AddProjectResourceArgs,
    app_handle: AppHandle,
) -> ProjectResource:
    """Attach a repo/folder/file/artifact/url/external record to a project."""
    install_frontend_log_handler(app_handle)
    project_id = _validate_project_id(body.project_id)
    if _read_project(project_id) is None:
        raise RuntimeError(f"project not found: {project_id}")
    resource_id = uuid.uuid4().hex
    now = time.time()
    label = str(body.label or "").strip()
    uri = str(body.uri or "").strip()
    kind = str(body.kind or "").strip()
    if not kind:
        raise RuntimeError("project resource kind cannot be empty")
    if not label:
        raise RuntimeError("project resource label cannot be empty")
    if not uri:
        raise RuntimeError("project resource uri cannot be empty")
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO project_resources (
                    id,
                    project_id,
                    kind,
                    label,
                    uri,
                    path,
                    external_source,
                    external_id,
                    role,
                    trust_level,
                    metadata_json,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    resource_id,
                    project_id,
                    kind,
                    label,
                    uri,
                    body.path,
                    body.external_source,
                    body.external_id,
                    str(body.role or "supporting"),
                    str(body.trust_level or "ask"),
                    _json_object_text(body.metadata),
                    now,
                    now,
                ),
            )
            conn.execute(
                "UPDATE projects SET updated_at = ? WHERE id = ?",
                (now, project_id),
            )
    except Exception:
        logger.exception("[projects] failed to add resource to %s", project_id)
        raise
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "resource_added": resource_id,
    })
    resources = _read_project_resources(project_id)
    for resource in resources:
        if resource.id == resource_id:
            return resource
    raise RuntimeError(f"project resource not found after insert: {resource_id}")


async def update_project_resource(
    body: UpdateProjectResourceArgs,
    app_handle: AppHandle,
) -> ProjectResource:
    """Update a project resource."""
    install_frontend_log_handler(app_handle)
    resource_id = _validate_project_resource_id(body.resource_id)
    updates: list[str] = []
    values: list[Any] = []
    for field in (
        "kind",
        "label",
        "uri",
        "path",
        "external_source",
        "external_id",
        "role",
        "trust_level",
    ):
        if _body_has_field(body, field):
            value = getattr(body, field)
            if field in {"kind", "label", "uri"}:
                value = str(value or "").strip()
                if not value:
                    raise RuntimeError(f"project resource {field} cannot be empty")
            updates.append(f"{field} = ?")
            values.append(value)
    if _body_has_field(body, "metadata"):
        updates.append("metadata_json = ?")
        values.append(_json_object_text(body.metadata or {}))
    if not updates:
        try:
            with _connect_ui_cache_db() as conn:
                row = conn.execute(
                    """
                    SELECT
                        id,
                        project_id,
                        kind,
                        label,
                        uri,
                        path,
                        external_source,
                        external_id,
                        role,
                        trust_level,
                        metadata_json,
                        created_at,
                        updated_at
                    FROM project_resources
                    WHERE id = ?
                    """,
                    (resource_id,),
                ).fetchone()
        except Exception:
            logger.exception("[projects] failed to read resource %s", resource_id)
            raise
        if row is None:
            raise RuntimeError(f"project resource not found: {resource_id}")
        return _project_resource_from_row(row)
    now = time.time()
    updates.append("updated_at = ?")
    values.append(now)
    values.append(resource_id)
    try:
        with _connect_ui_cache_db() as conn:
            existing = conn.execute(
                "SELECT project_id FROM project_resources WHERE id = ?",
                (resource_id,),
            ).fetchone()
            if existing is None:
                raise RuntimeError(f"project resource not found: {resource_id}")
            project_id = str(existing[0])
            conn.execute(
                f"UPDATE project_resources SET {', '.join(updates)} WHERE id = ?",
                values,
            )
            conn.execute(
                "UPDATE projects SET updated_at = ? WHERE id = ?",
                (now, project_id),
            )
            row = conn.execute(
                """
                SELECT
                    id,
                    project_id,
                    kind,
                    label,
                    uri,
                    path,
                    external_source,
                    external_id,
                    role,
                    trust_level,
                    metadata_json,
                    created_at,
                    updated_at
                FROM project_resources
                WHERE id = ?
                """,
                (resource_id,),
            ).fetchone()
    except Exception:
        logger.exception("[projects] failed to update resource %s", resource_id)
        raise
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "resource_updated": resource_id,
    })
    if row is None:
        raise RuntimeError(f"project resource not found: {resource_id}")
    return _project_resource_from_row(row)


async def remove_project_resource(
    body: RemoveProjectResourceArgs,
    app_handle: AppHandle,
) -> bool:
    """Remove a project resource and its direct resource relation edges."""
    install_frontend_log_handler(app_handle)
    resource_id = _validate_project_resource_id(body.resource_id)
    try:
        with _connect_ui_cache_db() as conn:
            existing = conn.execute(
                "SELECT project_id FROM project_resources WHERE id = ?",
                (resource_id,),
            ).fetchone()
            if existing is None:
                return False
            project_id = str(existing[0])
            now = time.time()
            conn.execute(
                """
                DELETE FROM project_resource_relations
                WHERE from_resource_id = ? OR to_resource_id = ?
                """,
                (resource_id, resource_id),
            )
            conn.execute(
                "DELETE FROM project_resources WHERE id = ?",
                (resource_id,),
            )
            conn.execute(
                "UPDATE projects SET updated_at = ? WHERE id = ?",
                (now, project_id),
            )
    except Exception:
        logger.exception("[projects] failed to remove resource %s", resource_id)
        raise
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "resource_removed": resource_id,
    })
    return True


async def set_session_project(
    body: SetSessionProjectArgs,
    app_handle: AppHandle,
) -> SessionMeta:
    """Attach a session to a project, creating the project by name if needed."""
    install_frontend_log_handler(app_handle)
    session_dir = appspace.SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")

    project_id = body.project_id
    project_name_supplied = body.project_name is not None
    if project_name_supplied:
        project_name = _normalize_project_name(body.project_name or "")
        if project_name:
            project = _ensure_project(project_name)
            project_id = str(project["id"])
        else:
            project_id = None

    current_title = _session_display_title(
        body.session_id,
        meta,
        _read_session_ui(body.session_id),
    )
    _set_session_project(body.session_id, project_id, current_title)
    runtime = _runtime_for_optional(body.session_id)
    if runtime is not None and runtime.agent is not None:
        _apply_project_workspace(runtime.agent, body.session_id, seed_cwd=False)
        profile_bundle = _session_profile_bundle(body.session_id)
        if profile_bundle is not None:
            try:
                runtime.agent.update_settings({
                    "instructions": _compose_session_instructions(
                        profile_bundle[1],
                        body.session_id,
                    ),
                })
            except Exception:
                logger.exception("[projects] failed to refresh project instructions for %s", body.session_id)
    emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "project_changed": True,
    })
    emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "session_id": body.session_id,
    })
    return _meta_to_model(body.session_id, meta)


async def save_session(body: SaveSessionArgs, app_handle: AppHandle) -> SaveSessionResult:
    """Force-save the current agent state. Returns the session id (mints
    one if no session is bound yet) and the persisted metadata."""
    target_session_id = body.session_id or session_manager().current_session_id
    runtime = _runtime_for_optional(target_session_id)
    agent = runtime.agent if runtime is not None else (
        session_manager().draft_agent if target_session_id is None else None
    )
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent or new_session first")
    if target_session_id is None:
        target_session_id = uuid.uuid4().hex
        runtime = _runtime_for(target_session_id)
        runtime.agent = agent
        runtime.profile_id = session_manager().active_profile_id
        if session_manager().current_session_id is None:
            _bind_current_runtime(target_session_id)
    profile_id, profile_data = _profile_bundle_for_execution(target_session_id)
    session_dir = appspace.SESSIONS_ROOT / target_session_id
    ensure_manifest(
        appspace.SESSIONS_ROOT,
        target_session_id,
        profile_id=profile_id,
        scaffold_storage_root=str(session_dir / "scaffolds"),
    )
    meta = agent.save_session(session_dir, title=body.title)
    if body.title is not None and body.title.strip():
        _write_session_ui_title(target_session_id, body.title.strip(), "manual")
    if runtime is not None:
        runtime.agent = agent
        runtime.profile_id = profile_id
        runtime.hydration_state = "ready"
        _cache_touch(target_session_id, agent)
    _write_session_profile_snapshot(target_session_id, profile_id, profile_data)
    emit_change(app_handle, "sessions_changed", {"id": target_session_id})
    return SaveSessionResult(
        session_id=target_session_id,
        meta=_meta_to_model(target_session_id, meta),
    )


def _cached_agent_is_bound_to_session_pact(agent: Any, session_id: str) -> bool:
    from lens.egregore_surface import bound_pact_path

    pact_path = appspace.SESSIONS_ROOT / session_id / "pact" / "session.pact"
    if not pact_path.exists():
        return True
    try:
        bound = bound_pact_path(agent._agent)
    except Exception:
        return False
    if not bound:
        return False
    try:
        return bound.resolve() == pact_path.resolve()
    except Exception:
        return str(bound) == str(pact_path)


def _refresh_cached_agent_from_session_pact(agent: Any, session_id: str) -> bool:
    pact_path = appspace.SESSIONS_ROOT / session_id / "pact" / "session.pact"
    if not pact_path.exists():
        return True
    try:
        history = getattr(agent._agent, "history", None)
        load_history = getattr(history, "load_history", None)
        if callable(load_history):
            return bool(load_history(str(pact_path)))
    except Exception:
        logger.exception("[session] failed to refresh cached agent from Pact path=%s", pact_path)
        return False
    try:
        from lens.egregore_surface import raw_context

        ctx = raw_context(agent._agent)
        binder = getattr(ctx, "replace_head", None) or getattr(ctx, "bind_file", None)
        if callable(binder):
            binder(pact_path)
            return True
    except Exception:
        logger.exception("[session] failed to rebind cached context from Pact path=%s", pact_path)
        return False
    return False


async def load_session(body: LoadSessionArgs, app_handle: AppHandle) -> InitResult:
    """Hydrate or select the runtime for a saved session.

    This no longer shuts down the previously selected runtime. A session can
    keep running in the background while the user views or chats in another
    one; module-level mirrors are updated only for commands that are not
    session-scoped yet.
    """
    install_frontend_log_handler(app_handle)
    load_started_at = time.perf_counter()
    session_dir = appspace.SESSIONS_ROOT / body.session_id
    if not (session_dir / "meta.json").exists():
        raise RuntimeError(f"session not found: {body.session_id}")
    if not session_manager().accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")

    runtime = _runtime_for(body.session_id)
    runtime.hydration_state = "hydrating"

    # Hydrate the session under the profile it was saved with.
    saved_meta = _read_session_meta(session_dir) or {}
    session_manifest = ensure_manifest(
        appspace.SESSIONS_ROOT,
        body.session_id,
        profile_id=str(saved_meta.get("profile_id"))
        if saved_meta.get("profile_id")
        else None,
        scaffold_storage_root=str(session_dir / "scaffolds"),
    )
    logger.debug(
        "[session] manifest session=%s agent=%s history=%s",
        session_manifest.session_id,
        session_manifest.agent_id,
        session_manifest.history_id,
    )
    profile_bundle = _session_profile_bundle(body.session_id)
    if profile_bundle is None:
        profile_bundle = _new_chat_profile_bundle()
    effective_profile_id, effective_profile = profile_bundle
    logger.info(
        "[session] hydrating %s with session profile %s (new-chat default remains %s)",
        body.session_id,
        effective_profile_id,
        session_manager().active_profile_id,
    )

    # Cache hit: pointer-swap the agent. Skips the full rebuild — restore
    # of a recently-loaded session goes from seconds to instant. The
    # cached agent already has its scaffolds, history, and IPS state
    # hydrated from the previous load, so all we do is unbind the
    # current one (without shutdown — it's still live in the cache) and
    # bind the cached one.
    cached = runtime.agent or _hydration_cache.get(body.session_id)
    if cached is not None and cached.agent_id != session_manifest.history_id:
        logger.warning(
            "[session] cache identity mismatch for %s: cached_agent=%s manifest_history=%s; forcing cold restore",
            body.session_id,
            cached.agent_id,
            session_manifest.history_id,
        )
        if runtime.agent is cached:
            runtime.agent = None
        _hydration_cache.pop(body.session_id, None)
        cached = None
    if cached is not None and not _cached_agent_is_bound_to_session_pact(cached, body.session_id):
        logger.warning(
            "[session] cache Pact binding mismatch for %s; forcing cold restore",
            body.session_id,
        )
        _cache_evict(body.session_id)
        cached = None
    if cached is not None and not _agent_matches_profile_mount(
        cached,
        effective_profile_id,
        effective_profile,
    ):
        logger.warning(
            "[session] cache profile mount mismatch for %s; forcing cold restore",
            body.session_id,
        )
        _cache_evict(body.session_id)
        cached = None
    if (
        cached is not None
        and not runtime.is_running
        and not _refresh_cached_agent_from_session_pact(cached, body.session_id)
    ):
        logger.warning(
            "[session] cache Pact refresh failed for %s; forcing cold restore",
            body.session_id,
        )
        _cache_evict(body.session_id)
        cached = None
    if cached is not None:
        if session_manager().is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
            raise RuntimeError(f"stale session navigation ignored: {body.session_id}")
        agent_settings = effective_profile.get("agent_settings") or {}
        if agent_settings:
            try:
                cached.update_settings(agent_settings)
            except Exception:
                logger.exception(
                    "Failed to apply agent_settings during cached load_session"
                )
        try:
            cached.update_settings({
                "instructions": _compose_session_instructions(
                    effective_profile,
                    body.session_id,
                ),
            })
            _apply_project_workspace(cached, body.session_id, seed_cwd=False)
        except Exception:
            logger.exception("[projects] failed to refresh project workspace on cached load")
        runtime.agent = cached
        runtime.profile_id = effective_profile_id
        _mark_agent_profile_mount(cached, effective_profile_id, effective_profile)
        runtime.hydration_state = "ready"
        _bind_current_runtime(body.session_id)
        # Refresh recency
        _cache_touch(body.session_id, cached)
        logger.info("[session] cache HIT %s", body.session_id)
        snapshot_started_at = time.perf_counter()
        snapshot = cached.snapshot(fast_usage=True, include_file_tree=False)
        snapshot = _fill_snapshot_tool_calls(body.session_id, snapshot)
        logger.info(
            "[boot-timing] load_session cache snapshot session=%s took=%dms total=%dms",
            body.session_id,
            int((time.perf_counter() - snapshot_started_at) * 1000),
            int((time.perf_counter() - load_started_at) * 1000),
        )
        return InitResult(
            agent_id=cached.agent_id,
            provider=cached.provider,
            scaffolds=cached.scaffold_types,
            snapshot=snapshot,
            session_id=body.session_id,
            active_task_id=runtime.active_task_id,
            running=runtime.is_running,
            profile_id=effective_profile_id,
            profile_bundle=_normalise_profile_bundle(effective_profile_id, effective_profile),
        )

    # Cache miss: do the full restore path for this session only.
    if session_manager().is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")

    # Bind current session before restore, but hydrate using the session's
    # profile bundle rather than the global new-chat default.
    _bind_current_runtime(body.session_id)
    cfgs = effective_profile.get("scaffold_configs") or {}

    def factory(ids: list[str]) -> list[Any]:
        return _instantiate_scaffolds(ids, configs=cfgs, session_id=body.session_id)

    instructions = _compose_session_instructions(effective_profile, body.session_id)
    restore_started_at = time.perf_counter()
    wrapper, meta = LensAgent.restore_session(
        session_dir,
        scaffold_factory=factory,
        instructions_override=instructions,
        agent_id_override=session_manifest.history_id,
    )
    _apply_project_workspace(wrapper, body.session_id, seed_cwd=False)
    agent_settings = effective_profile.get("agent_settings") or {}
    if agent_settings:
        try:
            wrapper.update_settings(agent_settings)
        except Exception:
            logger.exception("Failed to apply agent_settings during load_session")
    _mark_agent_profile_mount(wrapper, effective_profile_id, effective_profile)
    logger.info(
        "[boot-timing] restore_session session=%s took=%dms",
        body.session_id,
        int((time.perf_counter() - restore_started_at) * 1000),
    )
    if session_manager().is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        try:
            await wrapper.shutdown()
        except Exception:
            logger.exception("shutdown of stale loaded session failed")
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")
    runtime.agent = wrapper
    runtime.profile_id = effective_profile_id
    runtime.hydration_state = "ready"
    _bind_current_runtime(body.session_id)
    _cache_touch(body.session_id, wrapper)
    logger.info("[session] loaded %s (provider=%s, scaffolds=%s)",
                body.session_id, meta.get("provider"), meta.get("scaffolds"))

    snapshot_started_at = time.perf_counter()
    snapshot = wrapper.snapshot(fast_usage=True, include_file_tree=False)
    snapshot = _fill_snapshot_tool_calls(body.session_id, snapshot)
    logger.info(
        "[boot-timing] load_session cold snapshot session=%s took=%dms total=%dms",
        body.session_id,
        int((time.perf_counter() - snapshot_started_at) * 1000),
        int((time.perf_counter() - load_started_at) * 1000),
    )
    return InitResult(
        agent_id=wrapper.agent_id,
        provider=wrapper.provider,
        scaffolds=wrapper.scaffold_types,
        snapshot=snapshot,
        session_id=body.session_id,
        active_task_id=runtime.active_task_id,
        running=runtime.is_running,
        profile_id=effective_profile_id,
        profile_bundle=_normalise_profile_bundle(effective_profile_id, effective_profile),
    )


async def clear_current_session(body: NavigationArgs, app_handle: AppHandle) -> InitResult:
    """Select the unsaved draft lane without minting a session.

    New Chat is a navigation event, but not a persistence event: the first
    successful assistant reply is what should create the durable session.
    Still, the backend must hear about the navigation so an older in-flight
    load_session cannot finish late, rebind _current_session_id, and cause the
    next draft send to bleed into that restored session.
    """
    install_frontend_log_handler(app_handle)
    global _active_send_task, _active_send_task_id
    session_manager().accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    if _active_send_task is None or _active_send_task.done():
        if session_manager().draft_agent is not None:
            try:
                await session_manager().draft_agent.shutdown()
            except Exception:
                logger.exception("shutdown of draft agent during clear_current_session failed")
        session_manager().draft_agent = None
        _active_send_task = None
        _active_send_task_id = None
    _bind_current_runtime(None)
    logger.info(
        "[session] selected draft lane (epoch=%s, client=%s)",
        body.navigation_epoch,
        body.navigation_client_id,
    )
    profile_id, profile_data = _new_chat_profile_bundle()
    return InitResult(
        agent_id="",
        provider="",
        scaffolds=[],
        snapshot={},
        session_id=None,
        profile_id=profile_id,
        profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
    )


async def new_session(body: InitArgs, app_handle: AppHandle) -> InitResult:
    """Mint a fresh blank session and bind it as current.

    The previous session runtime is left alone. If it has an active turn, that
    turn keeps running in its own SessionRuntime and its events remain tagged
    with the old session_id. The new session starts cold; first chat lazy-mounts
    an agent from the active profile.

    A stub meta.json is written immediately (provider/scaffolds from the
    active profile) so the new session shows up in the sidebar before
    any chat has occurred. LensAgent.save_session() will overwrite
    the stub with real data on the first auto-save.
    """
    install_frontend_log_handler(app_handle)
    global _active_send_task, _active_send_task_id
    if not session_manager().accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError("stale new-session navigation ignored")
    if _active_send_task is None or _active_send_task.done():
        if session_manager().draft_agent is not None:
            try:
                await session_manager().draft_agent.shutdown()
            except Exception:
                logger.exception("shutdown of draft agent during new_session failed")
        session_manager().draft_agent = None
        _active_send_task = None
        _active_send_task_id = None

    # Stamp the current profile snapshot immediately so a new chat owns
    # its starting profile from birth. The user can still change it before
    # or after the first message; apply_profile stamps the session again.
    # provider/scaffolds in the stub are placeholders so list_sessions
    # doesn't filter the entry out before the real save lands.
    profile_id, profile_data = _new_chat_profile_bundle()
    new_id = uuid.uuid4().hex
    session_dir = appspace.SESSIONS_ROOT / new_id
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    stub_meta = {
        "title": "New session",
        "provider": body.provider or profile_data.get("provider", ""),
        "scaffolds": list(body.scaffolds or profile_data.get("scaffolds") or []),
        "instructions": "",
        "history_path": "history.jsonl",
        "created_at": now,
        "updated_at": now,
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
    }
    try:
        (session_dir / "meta.json").write_text(json.dumps(stub_meta, indent=2))
        if profile_id:
            _write_session_profile_snapshot(new_id, profile_id, profile_data)
        ensure_manifest(
            appspace.SESSIONS_ROOT,
            new_id,
            profile_id=profile_id,
            scaffold_storage_root=str(session_dir / "scaffolds"),
        )
        bridge_stores.SESSION_UI_CACHE.upsert_state(
            new_id,
            active_surface="chat",
            layout={},
            counters={"current_cycle": 0},
            selection={
                "profile_id": profile_id,
                "provider": stub_meta["provider"],
            },
            payload={"title": "New session"},
        )
        if body.project_id:
            _set_session_project(new_id, body.project_id, "New session")
        _record_and_emit_ui_event(
            app_handle,
            {
                "event_id": uuid.uuid4().hex,
                "session_id": new_id,
                "kind": "session_created",
                "turn_id": None,
                "cycle_id": None,
                "timestamp_ms": now,
                "payload": {
                    "title": "New session",
                    "provider": stub_meta["provider"],
                    "scaffolds": stub_meta["scaffolds"],
                },
            },
        )
        _write_session_ui_title(new_id, "New session", "placeholder")
    except Exception:
        logger.exception("Failed to write stub meta for new session %s", new_id)

    runtime = _runtime_for(new_id)
    runtime.agent = None
    runtime.active_task = None
    runtime.active_task_id = None
    runtime.profile_id = profile_id
    runtime.hydration_state = "cold"
    _bind_current_runtime(new_id)
    emit_change(app_handle, "sessions_changed", {"id": new_id, "minted": True})
    logger.info("[session] minted blank %s, awaiting first chat", new_id)
    return InitResult(
        agent_id="",
        provider="",
        scaffolds=[],
        snapshot={},
        session_id=new_id,
        profile_id=profile_id,
        profile_bundle=_normalise_profile_bundle(profile_id, profile_data),
    )


