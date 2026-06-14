from lens.schemas import (
    Project,
    ProjectDetail,
    ProjectResource,
    ProjectResourceRelation,
    ProjectRuntimeLink,
    ProjectWorkLink,
    SessionMeta,
)
from lens.scaffold_cache import _connect_ui_cache_db, _validate_cache_session_id
from lens import appspace, bridge_stores, runtime_registry
from lens.session_manager import session_manager


def _project_resource_from_row(row: Any) -> ProjectResource:
    (
        resource_id,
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
        updated_at,
    ) = row
    return ProjectResource(
        id=str(resource_id),
        project_id=str(project_id),
        kind=str(kind),
        label=str(label),
        uri=str(uri),
        path=str(path) if path else None,
        external_source=str(external_source) if external_source else None,
        external_id=str(external_id) if external_id else None,
        role=str(role or "supporting"),
        trust_level=str(trust_level or "ask"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
    )


def _read_project_resources(project_id: str) -> list[ProjectResource]:
    project_id = _validate_project_id(project_id)
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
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
                WHERE project_id = ?
                ORDER BY role ASC, kind ASC, label COLLATE NOCASE ASC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read resources for %s", project_id)
        raise
    return [_project_resource_from_row(row) for row in rows]


def _project_resource_relation_from_row(row: Any) -> ProjectResourceRelation:
    (
        relation_id,
        project_id,
        from_resource_id,
        to_resource_id,
        relation,
        metadata_json,
        created_at,
    ) = row
    return ProjectResourceRelation(
        id=str(relation_id),
        project_id=str(project_id),
        from_resource_id=str(from_resource_id),
        to_resource_id=str(to_resource_id),
        relation=str(relation),
        created_at=_project_ms(created_at),
        metadata=_json_object(metadata_json),
    )


def _read_project_resource_relations(project_id: str) -> list[ProjectResourceRelation]:
    project_id = _validate_project_id(project_id)
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    id,
                    project_id,
                    from_resource_id,
                    to_resource_id,
                    relation,
                    metadata_json,
                    created_at
                FROM project_resource_relations
                WHERE project_id = ?
                ORDER BY created_at DESC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read resource relations for %s", project_id)
        raise
    return [_project_resource_relation_from_row(row) for row in rows]


def _project_runtime_link_from_row(row: Any) -> ProjectRuntimeLink:
    (
        link_id,
        project_id,
        kind,
        target_id,
        role,
        metadata_json,
        created_at,
        updated_at,
    ) = row
    return ProjectRuntimeLink(
        id=str(link_id),
        project_id=str(project_id),
        kind=str(kind),
        target_id=str(target_id),
        role=str(role or "related"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
    )


def _read_project_runtime_links(project_id: str) -> list[ProjectRuntimeLink]:
    project_id = _validate_project_id(project_id)
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    id,
                    project_id,
                    kind,
                    target_id,
                    role,
                    metadata_json,
                    created_at,
                    updated_at
                FROM project_runtime_links
                WHERE project_id = ?
                ORDER BY updated_at DESC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read runtime links for %s", project_id)
        raise
    return [_project_runtime_link_from_row(row) for row in rows]


def _project_work_link_from_row(row: Any) -> ProjectWorkLink:
    (
        link_id,
        project_id,
        source,
        target_id,
        role,
        metadata_json,
        created_at,
        updated_at,
    ) = row
    return ProjectWorkLink(
        id=str(link_id),
        project_id=str(project_id),
        source=str(source),
        target_id=str(target_id),
        role=str(role or "task"),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        metadata=_json_object(metadata_json),
    )


def _read_project_work_links(project_id: str) -> list[ProjectWorkLink]:
    project_id = _validate_project_id(project_id)
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    id,
                    project_id,
                    source,
                    target_id,
                    role,
                    metadata_json,
                    created_at,
                    updated_at
                FROM project_work_links
                WHERE project_id = ?
                ORDER BY updated_at DESC
                """,
                (project_id,),
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to read work links for %s", project_id)
        raise
    return [_project_work_link_from_row(row) for row in rows]


def _read_project_sessions(project_id: str) -> list[SessionMeta]:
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
        sessions.append(_meta_to_model(child.name, meta, session_ui_by_id))
    sessions.sort(key=lambda item: item.updated_at, reverse=True)
    return sessions


def _read_project_detail(project_id: str) -> ProjectDetail:
    project = _read_project(project_id)
    if project is None:
        raise RuntimeError(f"project not found: {project_id}")
    _ensure_project_internal_workspace(project.id, project.name)
    return ProjectDetail(
        project=project,
        resources=_read_project_resources(project.id),
        resource_relations=_read_project_resource_relations(project.id),
        runtime_links=_read_project_runtime_links(project.id),
        work_links=_read_project_work_links(project.id),
        sessions=_read_project_sessions(project.id),
    )


def _project_workspace_roots(project_id: str | None) -> list[str]:
    """Return filesystem roots a project-backed chat should be able to use."""
    if not project_id:
        return []
    roots: list[str] = []
    seen: set[str] = set()
    try:
        resources = _read_project_resources(project_id)
    except Exception:
        logger.exception("[projects] failed to read workspace roots for %s", project_id)
        return []

    for resource in resources:
        kind = str(getattr(resource, "kind", "") or "").lower()
        if kind not in {"folder", "repo", "workspace"}:
            continue
        if str(getattr(resource, "role", "") or "").lower() == "session_internal":
            continue
        raw = str(getattr(resource, "path", "") or getattr(resource, "uri", "") or "").strip()
        if raw.startswith("file://"):
            raw = raw.removeprefix("file://")
        if not raw:
            continue
        try:
            path = Path(raw).expanduser().resolve(strict=False)
        except Exception:
            path = Path(raw).expanduser()
        text = str(path)
        if text in seen:
            continue
        seen.add(text)
        roots.append(text)
    return roots


def _session_project_id(session_id: str | None) -> str | None:
    if not session_id:
        return None
    ui = _read_session_ui(session_id)
    value = ui.get("project_id") if ui else None
    return str(value) if value else None


def _project_workspace_instruction_block(project_id: str | None) -> str:
    if not project_id:
        return ""
    project = _read_project(project_id)
    roots = _project_workspace_roots(project_id)
    if project is None and not roots:
        return ""
    name = project.name if project is not None else project_id
    lines = [
        '<lens_project_workspace>',
        f'name: {name}',
    ]
    if roots:
        lines.append("folders:")
        lines.extend(f"- {root}" for root in roots)
        lines.append(
            "Use these folders as the project workspace roots. Prefer them for shell cwd, file browsing, and file operations in this session."
        )
        if project_id:
            internal = _project_internal_workspace_dir(project_id)
            lines.append(
                f"Project helper scripts live at {internal / 'scripts'}; project plans index lives at {internal / 'plans' / 'index.md'}."
            )
    else:
        lines.append("folders: none")
    lines.append("</lens_project_workspace>")
    return "\n".join(lines)


def _compose_session_instructions(profile: dict[str, Any], session_id: str | None) -> str:
    base = _compose_agent_instructions(profile)
    project_block = _project_workspace_instruction_block(_session_project_id(session_id))
    if not project_block:
        return base
    return f"{base}\n\n{project_block}"


def _apply_project_workspace(wrapper: Any, session_id: str | None, *, seed_cwd: bool) -> None:
    project_id = _session_project_id(session_id)
    if not project_id:
        return
    roots = _project_workspace_roots(project_id)
    project = _read_project(project_id)
    try:
        store = wrapper._agent.state.store
        store["project_id"] = project_id
        if project is not None:
            store["project_name"] = project.name
        store["project_roots"] = roots
        if seed_cwd and roots and not store.get("cwd"):
            wrapper.set_workspace_cwd(roots[0])
            logger.info("[projects] seeded session %s cwd from project root: %s", session_id, roots[0])
    except Exception:
        logger.exception("[projects] failed to apply project workspace for %s", session_id)


def _set_session_project(
    session_id: str,
    project_id: str | None,
    fallback_title: str | None = None,
) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    title = str(fallback_title or "New session").strip() or "New session"
    try:
        with _connect_ui_cache_db() as conn:
            if project_id is not None:
                exists = conn.execute(
                    "SELECT 1 FROM projects WHERE id = ?",
                    (project_id,),
                ).fetchone()
                if exists is None:
                    raise RuntimeError(f"project not found: {project_id}")
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    project_id,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, 'placeholder', ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    updated_at = excluded.updated_at
                """,
                (session_id, title, project_id, now, now),
            )
            if project_id is not None:
                conn.execute(
                    "UPDATE projects SET updated_at = ? WHERE id = ?",
                    (now, project_id),
                )
        if project_id is not None:
            _ensure_session_internal_workspace(session_id, project_id)
            flush = globals().get("_flush_project_plan_comment_notifications")
            if callable(flush):
                try:
                    flush(project_id)
                except Exception:
                    logger.debug(
                        "[projects] pending plan comment notifications not flushed for %s",
                        project_id,
                        exc_info=True,
                    )
    except Exception:
        logger.exception("[projects] failed to set project for %s", session_id)
        raise


def _set_session_archived(
    session_id: str,
    archived: bool,
    fallback_title: str | None = None,
) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    title = str(fallback_title or "New session").strip() or "New session"
    archived_at = now if archived else None
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    archived_at,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, 'placeholder', ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    archived_at = excluded.archived_at,
                    updated_at = excluded.updated_at
                """,
                (session_id, title, archived_at, now, now),
            )
    except Exception:
        logger.exception("[session-ui] failed to set archived=%s for %s", archived, session_id)
        raise


def _set_auxiliary_children_archived(
    parent_session_id: str,
    archived: bool,
) -> list[str]:
    """Archive/restore auxiliary rows owned by a worker session.

    Auxiliary branches are inspection surfaces for a worker, not independent
    user-facing conversations. They follow the worker lifecycle while keeping
    their own session files available for audit/debugging.
    """
    parent_session_id = _validate_cache_session_id(parent_session_id)
    changed: list[str] = []
    if not appspace.SESSIONS_ROOT.exists():
        return changed
    for child in appspace.SESSIONS_ROOT.iterdir():
        if not child.is_dir() or child.name == parent_session_id:
            continue
        try:
            meta = _read_session_meta(child)
        except Exception:
            logger.debug("[session-ui] skipping unreadable session meta for %s", child.name)
            continue
        if not meta or meta.get("branch_kind") != "auxiliary":
            continue
        parent_id = str(meta.get("parent_id") or "")
        target_id = str(meta.get("target_branch_id") or "")
        parent_branch_id = str(meta.get("parent_branch_id") or "")
        if parent_session_id not in {parent_id, target_id, parent_branch_id}:
            continue
        title = _session_display_title(child.name, meta, _read_session_ui(child.name))
        _set_session_archived(child.name, archived, fallback_title=title)
        changed.append(child.name)
    return changed


def _read_projects() -> list[ProjectMeta]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT
                    p.id,
                    p.name,
                    p.created_at,
                    p.updated_at,
                    p.description,
                    p.status,
                    p.color,
                    p.icon,
                    COUNT(s.session_id) AS session_count
                FROM projects p
                LEFT JOIN session_ui s
                    ON s.project_id = p.id
                    AND s.archived_at IS NULL
                GROUP BY
                    p.id,
                    p.name,
                    p.created_at,
                    p.updated_at,
                    p.description,
                    p.status,
                    p.color,
                    p.icon
                ORDER BY p.updated_at DESC, p.name COLLATE NOCASE ASC
                """
            ).fetchall()
    except Exception:
        logger.exception("[projects] failed to list projects")
        return []
    return [
        ProjectMeta(
            id=str(project_id),
            name=str(name),
            created_at=int(float(created_at) * 1000),
            updated_at=int(float(updated_at) * 1000),
            session_count=int(session_count or 0),
            description=str(description or ""),
            status=str(status or "active"),
            color=str(color) if color else None,
            icon=str(icon) if icon else None,
        )
        for (
            project_id,
            name,
            created_at,
            updated_at,
            description,
            status,
            color,
            icon,
            session_count,
        ) in rows
    ]


def _project_meta_by_id(project_id: str) -> ProjectMeta | None:
    for project in _read_projects():
        if project.id == project_id:
            return project
    return None


def _delete_session_ui(session_id: str) -> bool:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute("DELETE FROM session_ui WHERE session_id = ?", (session_id,))
        return True
    except Exception:
        logger.exception("[session-ui] failed to delete row for %s", session_id)
        return False


def _session_display_title(
    session_id: str,
    meta: dict[str, Any],
    ui: dict[str, Any] | None,
) -> str:
    if ui:
        title = str(ui.get("title") or "").strip()
        if title:
            return title
    return str(meta.get("title") or session_id[:8])


def _pact_current_cycle_for_session(session_id: str) -> int | None:
    pact_path = appspace.SESSIONS_ROOT / session_id / "pact" / "session.pact"
    if not pact_path.exists():
        return None
    try:
        from pactree import file as pact_file

        info = pact_file.open_head_fast(pact_path)
    except Exception as exc:
        try:
            from lens.context_artifact_reader import is_pact_integrity_error
        except Exception:
            is_integrity_error = False
        else:
            is_integrity_error = is_pact_integrity_error(exc)
        if is_integrity_error:
            logger.warning(
                "[sessions] Pact cycle unavailable for %s; using metadata fallback: %s",
                session_id,
                exc,
            )
        else:
            logger.debug("[sessions] failed to read Pact cycle for %s", session_id, exc_info=True)
        return None
    if not isinstance(info, dict):
        return None
    manifest = info.get("manifest")
    if not isinstance(manifest, dict):
        manifest = {}
    head = info.get("head")
    if not isinstance(head, dict):
        head = {}
    for value in (
        head.get("head_cycle"),
        manifest.get("head_count"),
        manifest.get("commit_count"),
    ):
        try:
            if value is not None:
                return max(0, int(value))
        except (TypeError, ValueError):
            continue
    return None


def _session_current_cycle(meta: dict[str, Any], session_id: str | None = None) -> int | None:
    if session_id:
        pact_cycle = _pact_current_cycle_for_session(session_id)
        if pact_cycle is not None:
            return pact_cycle
    pact_cycle_meta = meta.get("pact_cycle")
    if isinstance(pact_cycle_meta, dict):
        for key in ("current", "head_count", "commit_count"):
            try:
                value = pact_cycle_meta.get(key)
                if value is not None:
                    return max(0, int(value))
            except (TypeError, ValueError):
                pass
    for key in ("current_cycle", "current_cycle_number", "cycle"):
        value = meta.get(key)
        if isinstance(value, dict):
            value = value.get("number") or value.get("cycle")
        try:
            if value is not None:
                return max(0, int(value))
        except (TypeError, ValueError):
            pass
    return None


def _normalise_session_details_meta(
    meta: dict[str, Any],
    session_id: str | None,
) -> dict[str, Any]:
    details_meta = dict(meta)
    current_cycle = _session_current_cycle(details_meta, session_id)
    if current_cycle is None:
        return details_meta

    details_meta["current_cycle"] = current_cycle
    details_meta["current_cycle_number"] = current_cycle
    details_meta["cycle"] = current_cycle
    pact_cycle = details_meta.get("pact_cycle")
    if isinstance(pact_cycle, dict):
        details_meta["pact_cycle"] = {**pact_cycle, "current": current_cycle}
    else:
        details_meta["pact_cycle"] = {"current": current_cycle}
    return details_meta


def _timestamp_ms(value: Any) -> int:
    if value in (None, ""):
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
        return int(number * 1000) if 0 < number < 10_000_000_000 else int(number)
    if isinstance(value, str):
        text = value.strip()
        try:
            number = float(text)
        except ValueError:
            pass
        else:
            return int(number * 1000) if 0 < number < 10_000_000_000 else int(number)
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return 0
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp() * 1000)
    return 0


def _meta_to_model(
    session_id: str,
    meta: dict[str, Any],
    session_ui_by_id: dict[str, dict[str, Any]] | None = None,
    *,
    lightweight: bool = False,
) -> SessionMeta:
    runtime = runtime_registry._runtime_registry.get(session_id)
    mcp_runtime = meta.get("mcp_runtime")
    mcp_running = (
        isinstance(mcp_runtime, dict)
        and str(mcp_runtime.get("status") or "").lower() == "running"
    )
    terminal = (
        _session_chat_head_state(meta)
        if lightweight
        else _session_terminal_chat_state(session_id, meta)
    )
    ui = (
        session_ui_by_id.get(session_id)
        if session_ui_by_id is not None
        else _read_session_ui(session_id)
    )
    profile_snapshot = meta.get("profile_snapshot")
    profile_id = meta.get("profile_id")
    chat_head = meta.get("chat_head")
    branch_kind = str(meta.get("branch_kind")) if meta.get("branch_kind") else None
    auxiliary_kind = (
        _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
        if meta.get("auxiliary_kind")
        else None
    )
    title = _session_display_title(session_id, meta, ui)
    if branch_kind == "auxiliary" and auxiliary_kind:
        title = _auxiliary_title(auxiliary_kind)
    return SessionMeta(
        id=session_id,
        title=title,
        provider=meta.get("provider", "?"),
        scaffolds=meta.get("scaffolds", []),
        created_at=_timestamp_ms(meta.get("created_at")),
        updated_at=_timestamp_ms(meta.get("updated_at")),
        current_cycle=_session_current_cycle(meta, None if lightweight else session_id),
        parent_id=str(meta.get("parent_id")) if meta.get("parent_id") else None,
        branch_id=str(meta.get("branch_id")) if meta.get("branch_id") else None,
        parent_branch_id=(
            str(meta.get("parent_branch_id")) if meta.get("parent_branch_id") else None
        ),
        branch_kind=branch_kind,
        auxiliary_kind=auxiliary_kind,
        target_branch_id=(
            str(meta.get("target_branch_id")) if meta.get("target_branch_id") else None
        ),
        fork_ref=dict(meta.get("fork_ref")) if isinstance(meta.get("fork_ref"), dict) else None,
        auxiliary_events=[
            dict(item) for item in meta.get("auxiliary_events", [])
            if isinstance(item, dict)
        ] if isinstance(meta.get("auxiliary_events"), list) else [],
        project_id=str(ui.get("project_id")) if ui and ui.get("project_id") else None,
        is_current=(session_id == session_manager().current_session_id),
        is_running=runtime.is_running if runtime is not None else mcp_running,
        active_task_id=(
            runtime.active_task_id
            if runtime is not None
            else (
                str(mcp_runtime.get("active_task_id"))
                if isinstance(mcp_runtime, dict) and mcp_runtime.get("active_task_id")
                else None
            )
        ),
        hydration_state=(
            runtime.hydration_state
            if runtime is not None
            else (
                str(mcp_runtime.get("status"))
                if isinstance(mcp_runtime, dict) and mcp_runtime.get("status")
                else None
            )
        ),
        provider_request_count=int(meta.get("provider_request_count") or 0),
        provider_request_counts_by_turn={
            str(k): int(v or 0)
            for k, v in (meta.get("provider_request_counts_by_turn") or {}).items()
        }
        if isinstance(meta.get("provider_request_counts_by_turn"), dict)
        else {},
        outbound_ai_request_count=int(meta.get("outbound_ai_request_count") or 0),
        outbound_ai_request_counts_by_turn={
            str(k): int(v or 0)
            for k, v in (meta.get("outbound_ai_request_counts_by_turn") or {}).items()
        }
        if isinstance(meta.get("outbound_ai_request_counts_by_turn"), dict)
        else {},
        awaiting_assistant=bool(terminal.get("awaiting_assistant")),
        terminal_chat_kind=terminal.get("kind"),
        terminal_chat_role=terminal.get("role"),
        terminal_tool_status=terminal.get("tool_status"),
        profile_id=str(profile_id) if isinstance(profile_id, str) and profile_id else None,
        profile_name=(
            str(profile_snapshot.get("name"))
            if isinstance(profile_snapshot, dict) and profile_snapshot.get("name")
            else None
        ),
        agent_id=str(meta.get("agent_id")) if meta.get("agent_id") else None,
        agent_name=str(meta.get("agent_name")) if meta.get("agent_name") else None,
        runtime_source=(
            "mcp"
            if isinstance(mcp_runtime, dict)
            else ("lens" if runtime is not None else None)
        ),
        chat_head=dict(chat_head) if isinstance(chat_head, dict) else None,
        archived_at=(
            int(float(ui.get("archived_at")) * 1000)
            if ui and ui.get("archived_at") is not None
            else None
        ),
    )


def _session_chat_cache_matches_head(session_id: str, meta: dict[str, Any] | None) -> bool:
    chat_head = meta.get("chat_head") if isinstance(meta, dict) else None
    if not isinstance(chat_head, dict):
        chat_head = {}
    expected_count = chat_head.get("message_count")
    expected_head = chat_head.get("head_message_id")
    try:
        state = bridge_stores.SESSION_UI_CACHE.get_state(session_id)
    except Exception:
        logger.exception("[session] failed to read UI cache identity for %s", session_id)
        return False
    payload = state.get("payload") if isinstance(state, dict) else None
    identity = payload.get("chat_cache_identity") if isinstance(payload, dict) else None
    if not isinstance(identity, dict):
        return False
    if identity.get("schema_version") != CHAT_CACHE_SCHEMA_VERSION:
        return False
    actual_count = identity.get("message_count")
    actual_head = identity.get("head_message_id")
    try:
        expected_event_seq = bridge_stores.SESSION_EVENT_STORE.latest_seq(session_id)
    except Exception:
        logger.exception("[session] failed to read latest event seq for %s", session_id)
        expected_event_seq = None
    actual_event_seq = identity.get("latest_event_seq")
    event_seq_matches = (
        expected_event_seq is None
        or actual_event_seq == expected_event_seq
    )
    try:
        tool_event_count = bridge_stores.SESSION_EVENT_STORE.count_kinds(
            session_id,
            CHAT_TOOL_EVENT_KINDS,
        )
    except Exception:
        logger.exception("[session] failed to count tool events for %s", session_id)
        tool_event_count = 0
    try:
        actual_tool_count = int(identity.get("tool_count") or 0)
    except Exception:
        actual_tool_count = 0
    if tool_event_count > 0 and actual_tool_count <= 0:
        return False
    return (
        (expected_count is None or actual_count == expected_count)
        and (expected_head is None or actual_head == expected_head)
        and event_seq_matches
    )


def _fill_snapshot_tool_calls_from_pact(
    session_id: str,
    snapshot: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(snapshot, dict):
        return snapshot
    if snapshot.get("tool_calls"):
        return snapshot
    try:
        artifact = context_explorer_snapshot_from_artifacts(
            session_id,
            "current",
            sessions_root=appspace.SESSIONS_ROOT,
        )
    except Exception:
        logger.exception("[session] failed to hydrate snapshot tool calls from PACT for %s", session_id)
        return snapshot
    tool_calls = artifact.get("tool_calls") if isinstance(artifact, dict) else None
    if not isinstance(tool_calls, list) or not tool_calls:
        return snapshot
    snapshot = dict(snapshot)
    snapshot["tool_calls"] = tool_calls
    logger.info(
        "[session] hydrated %d snapshot tool calls from PACT for %s",
        len(tool_calls),
        session_id,
    )
    return snapshot


def _fill_snapshot_tool_calls(
    session_id: str,
    snapshot: dict[str, Any],
) -> dict[str, Any]:
    snapshot = _fill_snapshot_tool_calls_from_pact(session_id, snapshot)
    return snapshot


def _session_terminal_chat_state(
    session_id: str,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Classify the final durable chat row.

    If the terminal row is a user message or a terminal tool result, the
    assistant still owes the next assistant turn. This is deliberately based on
    the committed Pact row stream; UI cache and chat_head metadata are not
    canonical row authority.
    """

    explicit = (meta or {}).get("terminal_chat_state")
    if isinstance(explicit, dict) and explicit.get("kind") == "concierge":
        return dict(explicit)

    try:
        from lens.context_artifact_reader import pact_stream_from_artifacts

        stream = pact_stream_from_artifacts(
            session_id,
            sessions_root=appspace.SESSIONS_ROOT,
            mode="current_surface",
            direction="before",
            limit=1,
        )
        rows = stream.get("rows") if isinstance(stream, dict) else []
    except Exception as exc:
        try:
            from lens.context_artifact_reader import is_pact_integrity_error
        except Exception:
            is_integrity_error = False
        else:
            is_integrity_error = is_pact_integrity_error(exc)
        if is_integrity_error:
            logger.warning(
                "[session] terminal Pact chat row unavailable for %s; using chat_head fallback: %s",
                session_id,
                exc,
            )
        elif isinstance(exc, FileNotFoundError):
            logger.warning(
                "[session] terminal Pact chat row missing for %s; using chat_head fallback: %s",
                session_id,
                exc,
            )
        else:
            logger.exception("[session] failed to read terminal Pact chat row for %s", session_id)
        return _session_chat_head_state(meta or {})
    if not rows:
        return {"awaiting_assistant": False}

    row = rows[-1]
    if not isinstance(row, dict):
        return {"awaiting_assistant": False}
    payload = row.get("payload") if isinstance(row.get("payload"), dict) else {}
    kind = str(row.get("kind") or "")
    if kind == "message":
        message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
        role = str(message.get("role") or "").lower()
        return {
            "awaiting_assistant": role in {"user", "tool"},
            "kind": "message",
            "role": role or None,
            "row_id": row.get("row_id"),
            "seq": row.get("seq"),
            "source": "pact_stream",
        }

    if kind == "tool_call":
        tool = payload.get("tool_call") if isinstance(payload.get("tool_call"), dict) else {}
        status = str(tool.get("status") or "").lower()
        return {
            "awaiting_assistant": status in {"done", "error"} or not status,
            "kind": "tool_call",
            "tool_status": status or None,
            "row_id": row.get("row_id"),
            "seq": row.get("seq"),
            "source": "pact_stream",
        }

    return {
        "awaiting_assistant": False,
        "kind": kind,
        "row_id": row.get("row_id"),
        "seq": row.get("seq"),
        "source": "pact_stream",
    }


def _session_chat_head_state(meta: dict[str, Any]) -> dict[str, Any]:
    chat_head = meta.get("chat_head")
    if not isinstance(chat_head, dict):
        return {"awaiting_assistant": False}
    role = str(chat_head.get("head_message_role") or "").lower()
    return {
        "awaiting_assistant": role in {"user", "tool"},
        "kind": "message" if role else None,
        "role": role or None,
        "row_id": chat_head.get("head_message_id"),
        "seq": chat_head.get("message_count"),
        "source": "chat_head",
    }


def _session_title_is_placeholder(session_id: str, meta: dict[str, Any]) -> bool:
    ui = _read_session_ui(session_id)
    if ui:
        source = str(ui.get("title_source") or "").strip()
        if source in ("manual", "semantic"):
            return False
        title = str(ui.get("title") or "").strip()
    else:
        title = str(meta.get("title") or "").strip()
        source = ""
    return source in ("", "placeholder", "derived") and (
        not title or title == "New session" or title.startswith("session ")
    )


def _is_placeholder_session_title(title: str) -> bool:
    cleaned = " ".join(str(title or "").split()).strip()
    return (
        not cleaned
        or cleaned == "New session"
        or cleaned.startswith("session ")
    )


def _messages_for_session_title(
    session_id: str,
    agent: LensAgent | None = None,
) -> list[dict[str, Any]]:
    if agent is not None:
        try:
            messages = agent.chat_messages()
            if messages:
                return messages
        except Exception:
            logger.exception("[session-title] failed to read live messages")
    try:
        rows = bridge_stores.SESSION_UI_CACHE.row_window(
            session_id,
            "chat",
            stick_to_end=True,
            before=500,
            after=0,
        )
    except Exception:
        logger.exception("[session-title] failed to read chat rows for %s", session_id)
        return []
    messages: list[dict[str, Any]] = []
    for row in rows:
        if row.kind != "message":
            continue
        payload = row.payload if isinstance(row.payload, dict) else {}
        message = payload.get("message") if isinstance(payload.get("message"), dict) else None
        if message is not None:
            messages.append(message)
    return messages


def _session_has_title_signal(messages: list[dict[str, Any]]) -> bool:
    return any(
        str(message.get("role") or "").lower() in ("user", "assistant")
        and str(message.get("content") or "").strip()
        for message in messages
    )


SESSION_TITLE_TRANSCRIPT_CHAR_LIMIT = 24000
SESSION_TITLE_MESSAGE_CHAR_LIMIT = 1600
SESSION_TITLE_SEMANTIC_TIMEOUT_SECONDS = 18
FAST_SESSION_TITLE_MODELS: dict[str, str] = {
    "anthropic": "claude-haiku-4-5",
    "anthropic-oauth": "claude-haiku-4-5",
    "codex-oauth": "gpt-5.4-mini",
    "gemini": "gemini-2.5-flash-lite",
    "gemini-oauth": "gemini-3.1-flash-lite-preview",
    "google": "gemini-2.5-flash-lite",
    "opencodego": "deepseek-v4-flash",
    "openai": "gpt-4o-mini",
}


def _fast_session_title_provider(provider_id: str) -> str:
    prefix, sep, model = provider_id.partition(":")
    if not sep:
        return provider_id
    fast_model = FAST_SESSION_TITLE_MODELS.get(prefix)
    if not fast_model or model == fast_model:
        return provider_id
    fast_provider = f"{prefix}:{fast_model}"
    logger.info("[session-title] routing title generation through fast model %s -> %s", provider_id, fast_provider)
    return fast_provider


def _title_transcript(messages: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    used = 0
    for message in messages:
        role = str(message.get("role") or "").lower()
        if role not in ("user", "assistant"):
            continue
        text = str(message.get("content") or "").strip()
        if not text:
            continue
        text = " ".join(text.split())
        if len(text) > SESSION_TITLE_MESSAGE_CHAR_LIMIT:
            text = text[:SESSION_TITLE_MESSAGE_CHAR_LIMIT].rstrip()
        line = f"{role}: {text}"
        remaining = SESSION_TITLE_TRANSCRIPT_CHAR_LIMIT - used
        if remaining <= 0:
            break
        if len(line) > remaining:
            parts.append(line[:remaining].rstrip())
            break
        parts.append(line)
        used += len(line) + 1
    return "\n".join(parts)


def _fallback_title_from_messages(messages: list[dict[str, Any]]) -> str:
    for message in messages:
        if str(message.get("role") or "").lower() != "user":
            continue
        text = str(message.get("content") or "").strip()
        if not text:
            continue
        title = " ".join(text.splitlines()[0].split())
        return _clean_generated_title(title)
    return ""


def _clean_generated_title(title: str) -> str:
    cleaned = " ".join(str(title or "").split())
    cleaned = cleaned.strip(" \t\r\n\"'`.,:;!?")
    if not cleaned:
        return ""
    if len(cleaned) > 60:
        cleaned = cleaned[:60].rstrip(" -_/.,:;")
    return cleaned


def _semantic_provider_settings(provider_id: str) -> tuple[str, dict[str, Any]]:
    provider_id = _fast_session_title_provider(provider_id)
    if provider_id.startswith("anthropic-oauth:") and _cc is not None:
        creds = _cc.read_claude_code_credentials() or {}
        token = creds.get("accessToken")
        if token:
            return (
                provider_id.replace("anthropic-oauth:", "anthropic:", 1),
                {"oauth_requested": True, "auth_token": token, "api_key": None},
            )
    if provider_id.startswith("codex-oauth:") and _codex is not None:
        creds = _codex.read_codex_credentials() or {}
        token = creds.get("access_token")
        account_id = creds.get("account_id")
        if token and account_id:
            return (
                provider_id.replace("codex-oauth:", "openai:", 1),
                {
                    "codex_oauth": True,
                    "auth_token": token,
                    "account_id": account_id,
                    "api_key": None,
                },
            )
    if provider_id.startswith("gemini-oauth:") and _gemini is not None:
        creds = _gemini.read_gemini_credentials() or {}
        token = creds.get("access_token")
        if token:
            return (
                provider_id.replace("gemini-oauth:", "gemini:", 1),
                {
                    "gemini_oauth": True,
                    "auth_token": token,
                    "project_id": _gemini.resolve_project_id() or "",
                    "api_key": None,
                },
            )
    return provider_id, {}
