from lens.schemas import Project, ProjectTrustPolicy
from lens.scaffold_cache import _connect_ui_cache_db, _validate_cache_session_id
from lens import appspace
from lens.bridge_events import emit_change


def _read_session_meta(session_dir: Path) -> dict[str, Any] | None:
    meta_path = session_dir / "meta.json"
    if not meta_path.exists():
        return None
    try:
        return json.loads(meta_path.read_text())
    except Exception:
        logger.exception("Failed to read session meta at %s", meta_path)
        return None


_OVERSEER_WAKE_KINDS = {
    "initial_tool_hop_evaluation",
    "periodic_tool_hop_evaluation",
    "tool_failure_evaluation",
    "manual_introspection",
    "introspection",
}


def _normalise_auxiliary_kind(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return "auxiliary"
    lowered = raw.lower()
    if lowered in _OVERSEER_WAKE_KINDS or lowered.endswith("_tool_hop_evaluation"):
        return "overseer"
    return lowered


def _auxiliary_title(auxiliary_kind: str) -> str:
    if auxiliary_kind == "overseer":
        return "Overseer activity"
    return f"{auxiliary_kind.replace('_', ' ').title()} activity"


def _auxiliary_branch_session_id(
    parent_session_id: str,
    auxiliary_kind: str,
    target_branch_id: str | None = None,
) -> str:
    target = target_branch_id or parent_session_id
    seed = f"auxiliary:{parent_session_id}:{target}:{auxiliary_kind}"
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:32]


def _ensure_auxiliary_branch_session(
    app_handle: AppHandle,
    *,
    parent_session_id: str,
    auxiliary_kind: str,
    trigger_id: str,
    reason: str | None = None,
    target_branch_id: str | None = None,
    fork_ref: dict[str, Any] | None = None,
) -> str:
    """Create the read-only inspection branch record for an auxiliary wake.

    The PACT projection for the branch is owned by Egregore, but Lens still
    needs a durable session row immediately so the rail and `Inspect` action
    can address the auxiliary branch by id while the wake is in flight.
    """

    wake_kind = str((fork_ref or {}).get("wake_kind") or "").strip() or None
    auxiliary_kind = _normalise_auxiliary_kind(auxiliary_kind)
    trigger_id = (trigger_id or uuid.uuid4().hex).strip()
    branch_session_id = _auxiliary_branch_session_id(
        parent_session_id,
        auxiliary_kind,
        target_branch_id,
    )
    parent_dir = appspace.SESSIONS_ROOT / parent_session_id
    parent_meta = _read_session_meta(parent_dir) or {}
    session_dir = appspace.SESSIONS_ROOT / branch_session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    existing_meta = _read_session_meta(session_dir) or {}
    now = int(time.time() * 1000)
    title = existing_meta.get("title") or _auxiliary_title(auxiliary_kind)
    parent_profile_id = (
        parent_meta.get("profile_id")
        if isinstance(parent_meta.get("profile_id"), str)
        else None
    )
    default_profile_id, default_profile = _new_chat_profile_bundle()
    profile_id = parent_profile_id or default_profile_id
    profile_data = (
        _session_profile_bundle(parent_session_id)[1]
        if _session_profile_bundle(parent_session_id) is not None
        else default_profile
    )
    parent_branch_id = (
        str(parent_meta.get("branch_id"))
        if parent_meta.get("branch_id")
        else parent_session_id
    )
    event_record = {
        "trigger_id": trigger_id,
        "task_id": (fork_ref or {}).get("task_id") if isinstance(fork_ref, dict) else None,
        "reason": reason,
        "wake_kind": wake_kind,
        "hop": (fork_ref or {}).get("hop") if isinstance(fork_ref, dict) else None,
        "tool_count": (fork_ref or {}).get("tool_count") if isinstance(fork_ref, dict) else None,
        "updated_at": now,
    }
    existing_events = existing_meta.get("auxiliary_events")
    auxiliary_events = [
        item for item in existing_events
        if isinstance(item, dict) and item.get("trigger_id") != trigger_id
    ] if isinstance(existing_events, list) else []
    auxiliary_events.append(event_record)
    auxiliary_events = auxiliary_events[-200:]

    meta = {
        **existing_meta,
        "title": title,
        "provider": existing_meta.get("provider")
        or parent_meta.get("provider")
        or profile_data.get("provider", ""),
        "scaffolds": existing_meta.get("scaffolds")
        or parent_meta.get("scaffolds")
        or profile_data.get("scaffolds")
        or [],
        "instructions": existing_meta.get("instructions", ""),
        "history_path": existing_meta.get("history_path", "history.jsonl"),
        "created_at": existing_meta.get("created_at", now),
        "updated_at": now,
        "parent_id": parent_session_id,
        "branch_id": branch_session_id,
        "parent_branch_id": parent_branch_id,
        "branch_kind": "auxiliary",
        "auxiliary_kind": auxiliary_kind,
        "target_branch_id": target_branch_id or parent_branch_id,
        "fork_ref": fork_ref or existing_meta.get("fork_ref") or {},
        "auxiliary_events": auxiliary_events,
        "auxiliary_trigger_id": trigger_id,
        "auxiliary_reason": reason or existing_meta.get("auxiliary_reason"),
        "provider_request_count": existing_meta.get("provider_request_count", 0),
        "provider_request_counts_by_turn": existing_meta.get(
            "provider_request_counts_by_turn", {}
        ),
        "outbound_ai_request_count": existing_meta.get("outbound_ai_request_count", 0),
        "outbound_ai_request_counts_by_turn": existing_meta.get(
            "outbound_ai_request_counts_by_turn", {}
        ),
        "outbound_ai_request_log": existing_meta.get("outbound_ai_request_log", []),
    }
    if profile_id:
        meta["profile_id"] = profile_id
        meta["profile_snapshot"] = _normalise_profile_bundle(profile_id, profile_data)
    try:
        (session_dir / "meta.json").write_text(json.dumps(meta, indent=2))
        (session_dir / str(meta["history_path"])).touch(exist_ok=True)
        _write_session_ui_title(branch_session_id, str(title), "placeholder")
        parent_ui = _read_session_ui(parent_session_id)
        parent_project_id = parent_ui.get("project_id") if parent_ui else None
        if parent_project_id:
            _set_session_project(branch_session_id, str(parent_project_id), str(title))
        emit_change(
            app_handle,
            "sessions_changed",
            {
                "id": branch_session_id,
                "parent_id": parent_session_id,
                "branch_kind": "auxiliary",
                "auxiliary_kind": auxiliary_kind,
            },
        )
    except Exception:
        logger.exception(
            "[aux-branch] failed to reserve %s branch for parent=%s",
            auxiliary_kind,
            parent_session_id,
        )
        raise
    logger.info(
        "[aux-branch] reserved branch=%s parent=%s kind=%s trigger=%s events=%d",
        branch_session_id,
        parent_session_id,
        auxiliary_kind,
        trigger_id,
        len(auxiliary_events),
    )
    return branch_session_id


def _path_mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _resolve_auxiliary_peer_session_dir(
    lens_session_id: str,
    meta: dict[str, Any],
) -> Path | None:
    """Find the Egregore-owned peer session behind a Lens aux inspection row."""

    fork_ref = meta.get("fork_ref") if isinstance(meta.get("fork_ref"), dict) else {}
    candidates: list[Path] = []
    for key in ("peer_session_id", "peer_branch_id", "branch_session_id"):
        raw = fork_ref.get(key) or meta.get(key)
        if isinstance(raw, str) and raw.strip():
            candidates.append(appspace.EGREGORE_SESSIONS_ROOT / raw.strip())

    parent = (
        str(meta.get("target_branch_id") or "")
        or str(meta.get("parent_id") or "")
        or str(meta.get("parent_branch_id") or "")
    )
    auxiliary_kind = _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
    if parent and appspace.EGREGORE_SESSIONS_ROOT.exists():
        candidates.extend(appspace.EGREGORE_SESSIONS_ROOT.glob(f"{parent}{auxiliary_kind}peer-*"))
        candidates.extend(appspace.EGREGORE_SESSIONS_ROOT.glob(f"{parent}*peer-*"))

    # A cold row might already have the same id as the Egregore peer session.
    candidates.append(appspace.EGREGORE_SESSIONS_ROOT / lens_session_id)

    seen: set[str] = set()
    existing: list[Path] = []
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        if candidate.is_dir() and (candidate / "pact" / "current.pact").exists():
            existing.append(candidate)
    if not existing:
        return None
    existing.sort(key=lambda path: _path_mtime(path / "pact" / "current.pact"), reverse=True)
    return existing[0]


def _summarise_review_notice(text: str, limit: int = 12_000) -> str:
    if len(text) <= limit:
        return text
    return (
        text[:limit].rstrip()
        + "\n\n<!-- Lens truncated this auxiliary wake context for display. "
        + f"{len(text) - limit:,} characters remain in the peer PACT branch. -->"
    )


def _format_auxiliary_decision_text(text: str) -> str:
    stripped = text.strip()
    if not stripped.startswith("{"):
        return text
    try:
        payload = json.loads(stripped)
    except Exception:
        return text
    if not isinstance(payload, dict):
        return text

    parts: list[str] = []
    thoughts = payload.get("thoughts_to_add")
    if isinstance(thoughts, list):
        for item in thoughts:
            if not isinstance(item, dict):
                continue
            thought = item.get("thought")
            if thought:
                parts.append(
                    "<introspective-thoughts>\n"
                    + str(thought).strip()
                    + "\n</introspective-thoughts>"
                )

    interventions = payload.get("interventions")
    if isinstance(interventions, list):
        for item in interventions:
            if not isinstance(item, dict):
                continue
            message = item.get("message")
            if message:
                parts.append(f"**Intervention:** {message}")
            item_payload = item.get("payload")
            if isinstance(item_payload, dict):
                thought = item_payload.get("thought")
                if thought:
                    parts.append(
                        "<introspective-thoughts>\n"
                        + str(thought).strip()
                        + "\n</introspective-thoughts>"
                    )
                notification = item_payload.get("notification")
                if notification:
                    parts.append(
                        "<internal_thoughts>\n"
                        + str(notification).strip()
                        + "\n</internal_thoughts>"
                    )

    notes = payload.get("notes_to_add")
    if isinstance(notes, list) and notes:
        rendered_notes = []
        for item in notes[:8]:
            if isinstance(item, dict) and item.get("message"):
                rendered_notes.append(f"- {item.get('message')}")
        if rendered_notes:
            parts.append("**Notes added**\n" + "\n".join(rendered_notes))

    goals = payload.get("goals_to_add_or_update")
    if isinstance(goals, list) and goals:
        rendered_goals = []
        for item in goals[:8]:
            if isinstance(item, dict) and item.get("message"):
                goal_id = item.get("goal_id") or "goal"
                rendered_goals.append(f"- `{goal_id}`: {item.get('message')}")
        if rendered_goals:
            parts.append("**Goals touched**\n" + "\n".join(rendered_goals))

    return "\n\n".join(parts) if parts else text


def _is_auxiliary_boundary_message(message: dict[str, Any]) -> bool:
    metadata = message.get("metadata")
    aux = metadata.get("aux") if isinstance(metadata, dict) else None
    ui_surface = aux.get("ui_surface") if isinstance(aux, dict) else None
    if ui_surface in {
        "overseer_ingress",
        "peer_ingress",
        "overseer_thought",
        "peer_thought",
        "overseer_intervention",
        "peer_intervention",
    }:
        return True
    content = str(message.get("content") or "").lstrip().lower()
    return "<introspective-thought" in content


def _auxiliary_messages_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    messages = _artifact_messages_from_pact(pact_tree)
    first_auxiliary_index = next(
        (
            index
            for index, message in enumerate(messages)
            if isinstance(message, dict) and _is_auxiliary_boundary_message(message)
        ),
        len(messages),
    )

    out: list[dict[str, Any]] = []
    for index, message in enumerate(messages):
        item = project_auxiliary_message(
            message,
            before_auxiliary_boundary=index < first_auxiliary_index,
        )
        content = str(item.get("content") or "")
        if item.get("role") == "user" and content.lstrip().startswith("# Review Notice"):
            content = _summarise_review_notice(content)
        elif item.get("role") == "assistant":
            content = _format_auxiliary_decision_text(content)
        item["content"] = content
        item = project_auxiliary_message(
            item,
            before_auxiliary_boundary=index < first_auxiliary_index,
        )
        out.append(item)
    return out


def _auxiliary_tool_calls_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    """Extract auxiliary tool traffic as chat tool rows.

    The normal chat extractor intentionally skips tool_call/tool_result nodes.
    Auxiliary inspection is different: the peer branch is the Overseer's own
    transcript, so its tool calls are first-class rows.
    """
    return tool_calls_from_pact(pact_tree, row_source="auxiliary_pact")


def _read_pact_artifact(path: Path) -> dict[str, Any] | None:
    """Read the canonical binary `.pact` artifact."""

    if path.suffix != ".pact":
        raise ValueError(f"expected canonical .pact artifact, got {path}")

    from pactree.file import materialize

    loaded = materialize(path)
    return loaded if isinstance(loaded, dict) else None


def _auxiliary_branch_snapshot_from_session(session_id: str) -> dict[str, Any]:
    session_dir = appspace.SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    peer_dir = _resolve_auxiliary_peer_session_dir(session_id, meta)
    warnings: list[str] = []
    messages: list[dict[str, Any]] = []
    tool_calls: list[dict[str, Any]] = []
    peer_meta: dict[str, Any] = {}
    if peer_dir is None:
        warnings.append("No Egregore peer PACT branch was found for this auxiliary row.")
    else:
        peer_meta = _read_session_meta(peer_dir) or {}
        pact_path = peer_dir / "pact" / "current.pact"
        try:
            pact_tree = _read_pact_artifact(pact_path)
            if isinstance(pact_tree, dict):
                messages = _auxiliary_messages_from_pact(pact_tree)
                tool_calls = _auxiliary_tool_calls_from_pact(pact_tree)
        except Exception:
            logger.exception("[aux-branch] failed to read peer PACT branch: %s", pact_path)
            warnings.append(f"Failed to read peer PACT branch: {pact_path}")

    context_debug = {
        "source": "auxiliary_branch",
        "lens_session_id": session_id,
        "peer_session_id": peer_dir.name if peer_dir is not None else None,
        "peer_session_dir": str(peer_dir) if peer_dir is not None else None,
        "target_branch_id": meta.get("target_branch_id") or meta.get("parent_id"),
        "auxiliary_kind": _normalise_auxiliary_kind(meta.get("auxiliary_kind")),
        "auxiliary_events": meta.get("auxiliary_events") if isinstance(meta.get("auxiliary_events"), list) else [],
        "warnings": warnings,
    }
    return {
        "episode": int(peer_meta.get("current_turn_index") or meta.get("current_cycle") or 0),
        "scaffolds": [],
        "history": [],
        "active": None,
        "provider": meta.get("provider") or peer_meta.get("provider"),
        "messages": messages,
        "tool_calls": tool_calls,
        "context_debug": context_debug,
    }


def _resolve_session_sidecar_path(session_dir: Path, raw_path: Any) -> Path | None:
    if not raw_path:
        return None
    try:
        path = Path(str(raw_path)).expanduser()
    except Exception:
        return None
    if not path.is_absolute():
        path = session_dir / path
    return path


def _count_jsonl_records(path: Path | None) -> int | None:
    if path is None or not path.exists():
        return None
    try:
        with path.open("r", encoding="utf-8") as handle:
            return sum(1 for line in handle if line.strip())
    except Exception:
        logger.exception("Failed to count JSONL records at %s", path)
        return None


def _dedupe_paths(paths: list[Path | None]) -> list[Path]:
    out: list[Path] = []
    seen: set[str] = set()
    for path in paths:
        if path is None:
            continue
        marker = str(path)
        if marker in seen:
            continue
        seen.add(marker)
        out.append(path)
    return out


def _context_request_path_candidates(
    session_id: str,
    meta: dict[str, Any] | None = None,
) -> list[Path]:
    session_dir = appspace.SESSIONS_ROOT / session_id
    meta = meta if isinstance(meta, dict) else (_read_session_meta(session_dir) or {})
    return _dedupe_paths(
        [
            _resolve_session_sidecar_path(session_dir, meta.get("raw_requests_path")),
            session_dir / "raw_req.jsonl",
            _resolve_session_sidecar_path(session_dir, meta.get("provider_requests_path")),
            session_dir / "provider_requests.jsonl",
            session_dir / "provider_requests.json",
        ]
    )


def _context_request_source_path(session_id: str) -> Path | None:
    meta = _read_session_meta(appspace.SESSIONS_ROOT / session_id) or {}
    for path in _context_request_path_candidates(session_id, meta):
        if path.exists():
            return path
    return None


def _normalize_context_request_record(item: Any, index: int) -> dict[str, Any]:
    if not isinstance(item, dict):
        return {
            "version": 1,
            "request_index": index,
            "provider_request": {"value": item},
        }
    if "provider_request" in item:
        record = dict(item)
        record.setdefault("request_index", index)
        return record
    return {
        "version": 1,
        "request_index": index,
        "cycle": item.get("cycle") or item.get("episode"),
        "episode": item.get("episode") or item.get("cycle"),
        "provider_request": item,
    }


_CONTEXT_REQUEST_METRIC_KEYS = (
    "request_body_bytes",
    "request_body_chars",
    "request_visible_chars",
    "request_tokens_estimate",
    "request_message_count",
    "request_message_metrics",
    "model",
    "provider",
)

_CONTEXT_REQUEST_ACCOUNTING_KEYS = {
    "request_body_bytes",
    "request_body_chars",
    "request_visible_chars",
    "request_tokens_estimate",
    "request_message_count",
    "request_message_metrics",
}


def _merge_context_outbound_request_metrics(
    records: list[dict[str, Any]],
    meta: dict[str, Any],
) -> list[dict[str, Any]]:
    raw_log = meta.get("outbound_ai_request_log") or []
    if not isinstance(raw_log, list) or not raw_log:
        return records

    by_index: dict[int, dict[str, Any]] = {}
    ordered: list[dict[str, Any]] = []
    for fallback_index, item in enumerate(raw_log):
        if not isinstance(item, dict):
            continue
        ordered.append(item)
        try:
            count = int(item.get("count") or 0)
        except Exception:
            count = 0
        if count > 0:
            by_index[count - 1] = item

    merged: list[dict[str, Any]] = []
    for fallback_index, record in enumerate(records):
        try:
            request_index = int(record.get("request_index"))
        except Exception:
            request_index = fallback_index
        metrics = by_index.get(request_index)
        if metrics is None and fallback_index < len(ordered):
            metrics = ordered[fallback_index]
        if not metrics:
            merged.append(record)
            continue
        next_record = dict(record)
        for key in _CONTEXT_REQUEST_METRIC_KEYS:
            value = metrics.get(key)
            if value is not None and (
                key in _CONTEXT_REQUEST_ACCOUNTING_KEYS or next_record.get(key) is None
            ):
                next_record[key] = value
        if any(metrics.get(key) is not None for key in _CONTEXT_REQUEST_ACCOUNTING_KEYS):
            next_record["request_metric_source"] = "outbound_http_payload"
        merged.append(next_record)
    return merged


def _context_outbound_request_metric_records(
    meta: dict[str, Any],
    *,
    limit: int = 200,
) -> list[dict[str, Any]]:
    raw_log = meta.get("outbound_ai_request_log") or []
    if not isinstance(raw_log, list) or not raw_log:
        return []
    if limit > 0 and len(raw_log) > limit:
        start_index = len(raw_log) - limit
        raw_items = raw_log[-limit:]
    else:
        start_index = 0
        raw_items = raw_log

    records: list[dict[str, Any]] = []
    for fallback_index, item in enumerate(raw_items):
        if not isinstance(item, dict):
            continue
        try:
            count = int(item.get("count") or 0)
        except Exception:
            count = 0
        request_index = count - 1 if count > 0 else start_index + fallback_index
        record: dict[str, Any] = {
            "version": 1,
            "request_index": request_index,
            "request_metric_source": "outbound_http_payload",
            "provider_request": None,
        }
        for key in _CONTEXT_REQUEST_METRIC_KEYS:
            value = item.get(key)
            if value is not None:
                record[key] = value
        for key in ("at", "turn_id", "method", "host", "path", "turn_count"):
            value = item.get(key)
            if value is not None:
                record[key] = value
        records.append(record)
    return records


def _read_context_request_records(session_id: str, *, limit: int = 200) -> list[dict[str, Any]]:
    meta = _read_session_meta(appspace.SESSIONS_ROOT / session_id) or {}
    path = _context_request_source_path(session_id)
    if path is None or not path.exists():
        return _context_outbound_request_metric_records(meta, limit=limit)
    try:
        if path.suffix == ".jsonl":
            raw_items: list[Any] = []
            with path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    stripped = line.strip()
                    if stripped:
                        raw_items.append(json.loads(stripped))
        else:
            loaded = json.loads(path.read_text())
            raw_items = loaded if isinstance(loaded, list) else [loaded]

        if limit > 0 and len(raw_items) > limit:
            start_index = len(raw_items) - limit
            raw_items = raw_items[-limit:]
        else:
            start_index = 0
        records = [
            _normalize_context_request_record(item, start_index + index)
            for index, item in enumerate(raw_items)
        ]
        return _merge_context_outbound_request_metrics(records, meta)
    except Exception:
        logger.exception("[context-explorer] failed to read raw requests: %s", path)
        return []


def _request_cycle_value(record: dict[str, Any]) -> int | None:
    for key in ("cycle", "episode", "message_cycle"):
        value = record.get(key)
        if isinstance(value, int):
            return value
        try:
            if value is not None:
                return int(value)
        except Exception:
            pass
    return None


def _select_context_request_record(
    records: list[dict[str, Any]],
    *,
    selector: int | str,
    snapshot: dict[str, Any],
) -> dict[str, Any] | None:
    if not records:
        return None
    normalized = str(selector or "current")
    if normalized not in {"current", "live", "now"}:
        debug = snapshot.get("context_debug") if isinstance(snapshot, dict) else None
        snap_meta = debug.get("snapshot") if isinstance(debug, dict) else None
        target_cycle = None
        if isinstance(snap_meta, dict):
            target_cycle = snap_meta.get("message_cycle")
        if target_cycle is None:
            target_cycle = snapshot.get("episode") if isinstance(snapshot, dict) else None
        try:
            target_cycle_int = int(target_cycle) if target_cycle is not None else None
        except Exception:
            target_cycle_int = None
        if target_cycle_int is not None:
            exact = [
                record for record in records
                if _request_cycle_value(record) == target_cycle_int
            ]
            if exact:
                return exact[-1]
            earlier = [
                record for record in records
                if (
                    _request_cycle_value(record) is not None
                    and _request_cycle_value(record) <= target_cycle_int
                )
            ]
            if earlier:
                return earlier[-1]
    return records[-1]


def _attach_raw_requests_to_context_debug(
    snapshot: dict[str, Any],
    *,
    session_id: str,
    selector: int | str,
) -> None:
    debug = snapshot.setdefault("context_debug", {})
    if not isinstance(debug, dict):
        return
    records = _read_context_request_records(session_id)
    if records:
        selected = _select_context_request_record(
            records,
            selector=selector,
            snapshot=snapshot,
        )
        provider_request = selected.get("provider_request") if isinstance(selected, dict) else None
        if provider_request is not None and debug.get("provider_request") in (None, {}, []):
            debug["provider_request"] = provider_request
        debug["provider_request_log"] = records
        source_path = _context_request_source_path(session_id)
        debug["provider_request_source"] = {
            "path": str(source_path) if source_path else None,
            "count": len(records),
            "selected_request_index": selected.get("request_index")
            if isinstance(selected, dict)
            else None,
        }

    session_dir = appspace.SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    traces, trace_path = read_transaction_trace_rows(
        session_id,
        sessions_root=appspace.SESSIONS_ROOT,
        meta=meta,
    )
    debug["transaction_traces"] = traces
    debug["transaction_trace_source"] = {
        "path": str(trace_path) if trace_path else None,
        "count": len(traces),
    }


def _read_session_ui(session_id: str) -> dict[str, Any] | None:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            row = conn.execute(
                """
                SELECT title, title_source, project_id, archived_at, created_at, updated_at
                FROM session_ui
                WHERE session_id = ?
                """,
                (session_id,),
            ).fetchone()
    except Exception:
        logger.exception("[session-ui] failed to read sqlite row for %s", session_id)
        return None
    if row is None:
        return None
    title, title_source, project_id, archived_at, created_at, updated_at = row
    return {
        "title": title,
        "title_source": title_source,
        "project_id": project_id,
        "archived_at": archived_at,
        "created_at": created_at,
        "updated_at": updated_at,
    }


def _read_session_ui_map() -> dict[str, dict[str, Any]]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT session_id, title, title_source, project_id, archived_at, created_at, updated_at
                FROM session_ui
                """
            ).fetchall()
    except Exception:
        logger.exception("[session-ui] failed to read sqlite title map")
        return {}
    out: dict[str, dict[str, Any]] = {}
    for session_id, title, title_source, project_id, archived_at, created_at, updated_at in rows:
        out[str(session_id)] = {
            "title": title,
            "title_source": title_source,
            "project_id": project_id,
            "archived_at": archived_at,
            "created_at": created_at,
            "updated_at": updated_at,
        }
    return out


def _write_session_ui_title(session_id: str, title: str, source: str) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    cleaned = _clean_generated_title(title) if source == "semantic" else str(title).strip()
    if not cleaned:
        cleaned = "New session"
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    title = excluded.title,
                    title_source = excluded.title_source,
                    updated_at = excluded.updated_at
                """,
                (session_id, cleaned, source, now, now),
            )
    except Exception:
        logger.exception("[session-ui] failed to write title for %s", session_id)
        raise


def _normalize_project_name(name: str) -> str:
    return " ".join(str(name or "").split()).strip()


def _project_ms(value: Any) -> int:
    try:
        return int(float(value or 0) * 1000)
    except (TypeError, ValueError):
        return 0


def _json_object(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    if not value:
        return {}
    try:
        decoded = json.loads(str(value))
    except Exception:
        return {}
    return dict(decoded) if isinstance(decoded, dict) else {}


def _json_object_text(value: dict[str, Any] | None) -> str:
    return json.dumps(value or {}, separators=(",", ":"), sort_keys=True)


def _validate_project_id(project_id: str) -> str:
    cleaned = str(project_id or "").strip()
    if not cleaned or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,96}", cleaned):
        raise RuntimeError("invalid project id")
    return cleaned


def _validate_project_resource_id(resource_id: str) -> str:
    cleaned = str(resource_id or "").strip()
    if not cleaned or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,96}", cleaned):
        raise RuntimeError("invalid project resource id")
    return cleaned


def _project_id_from_name(name: str) -> str:
    normalized = _normalize_project_name(name)
    slug = "".join(
        ch.lower() if ch.isalnum() else "-"
        for ch in normalized
    ).strip("-")
    slug = "-".join(part for part in slug.split("-") if part)
    return slug[:48] or uuid.uuid4().hex


_PROJECT_INTERNAL_SUBDIRS = (
    "artifacts",
    "notes",
    "inbox",
    "plans",
    "reports",
    "docs",
    "ui",
    "scripts",
    "logs",
)


def _project_internal_workspace_dir(project_id: str) -> Path:
    return appspace.LENS_DATA_HOME / "projects" / _validate_project_id(project_id)


def _ensure_project_internal_workspace(project_id: str, name: str) -> None:
    """Create the Lens-owned project home and attach it as an internal resource."""
    project_id = _validate_project_id(project_id)
    project_dir = _project_internal_workspace_dir(project_id)
    try:
        project_dir.mkdir(parents=True, exist_ok=True)
        for child in _PROJECT_INTERNAL_SUBDIRS:
            (project_dir / child).mkdir(exist_ok=True)
    except Exception:
        logger.exception(
            "[projects] failed to create internal workspace for %s at %s",
            project_id,
            project_dir,
        )
        raise

    now = time.time()
    path_text = str(project_dir.resolve(strict=False))
    uri = project_dir.resolve(strict=False).as_uri()
    project_name = _normalize_project_name(name) or "Project"
    label = f"{project_name} home"
    metadata = {
        "lens_internal": True,
        "purpose": "project_workspace",
        "project_name": project_name,
        "subdirs": list(_PROJECT_INTERNAL_SUBDIRS),
    }
    try:
        with _connect_ui_cache_db() as conn:
            existing = conn.execute(
                """
                SELECT id, label, uri, path, role, trust_level, metadata_json
                FROM project_resources
                WHERE project_id = ?
                  AND (path = ? OR (kind = 'folder' AND role = 'internal'))
                ORDER BY created_at ASC
                LIMIT 1
                """,
                (project_id, path_text),
            ).fetchone()
            if existing is None:
                conn.execute(
                    """
                    INSERT INTO project_resources (
                        id,
                        project_id,
                        kind,
                        label,
                        uri,
                        path,
                        role,
                        trust_level,
                        metadata_json,
                        created_at,
                        updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        uuid.uuid4().hex,
                        project_id,
                        "folder",
                        label,
                        uri,
                        path_text,
                        "internal",
                        "trusted",
                        _json_object_text(metadata),
                        now,
                        now,
                    ),
                )
                conn.execute(
                    "UPDATE projects SET updated_at = ? WHERE id = ?",
                    (now, project_id),
                )
            else:
                (
                    existing_id,
                    existing_label,
                    existing_uri,
                    existing_path,
                    existing_role,
                    existing_trust,
                    existing_metadata_json,
                ) = existing
                if (
                    str(existing_label or "") == label
                    and str(existing_uri or "") == uri
                    and str(existing_path or "") == path_text
                    and str(existing_role or "") == "internal"
                    and str(existing_trust or "") == "trusted"
                    and _json_object(existing_metadata_json) == metadata
                ):
                    return
                conn.execute(
                    """
                    UPDATE project_resources
                    SET
                        label = ?,
                        uri = ?,
                        path = ?,
                        role = 'internal',
                        trust_level = 'trusted',
                        metadata_json = ?,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        label,
                        uri,
                        path_text,
                        _json_object_text(metadata),
                        now,
                        str(existing_id),
                    ),
                )
    except Exception:
        logger.exception(
            "[projects] failed to attach internal workspace resource for %s",
            project_id,
        )
        raise


def _ensure_project(name: str) -> dict[str, Any]:
    normalized = _normalize_project_name(name)
    if not normalized:
        raise RuntimeError("project name cannot be empty")
    now = time.time()
    project_id = _project_id_from_name(normalized)
    try:
        with _connect_ui_cache_db() as conn:
            existing = conn.execute(
                "SELECT id, name, created_at, updated_at FROM projects WHERE name = ? COLLATE NOCASE",
                (normalized,),
            ).fetchone()
            if existing is None:
                suffix = 2
                candidate_id = project_id
                while conn.execute(
                    "SELECT 1 FROM projects WHERE id = ?",
                    (candidate_id,),
                ).fetchone() is not None:
                    candidate_id = f"{project_id}-{suffix}"
                    suffix += 1
                conn.execute(
                    """
                    INSERT INTO projects (id, name, created_at, updated_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (candidate_id, normalized, now, now),
                )
                return {
                    "id": candidate_id,
                    "name": normalized,
                    "created_at": now,
                    "updated_at": now,
                }
            project_id, project_name, created_at, updated_at = existing
            return {
                "id": project_id,
                "name": project_name,
                "created_at": created_at,
                "updated_at": updated_at,
            }
    except Exception:
        logger.exception("[projects] failed to ensure project %r", normalized)
        raise


def _project_from_row(row: Any) -> Project:
    (
        project_id,
        name,
        created_at,
        updated_at,
        description,
        status,
        color,
        icon,
        purpose,
        instructions,
        default_profile_id,
        default_scaffold_profile_id,
        trust_policy_json,
        metadata_json,
    ) = row
    return Project(
        id=str(project_id),
        name=str(name),
        description=str(description or ""),
        status=str(status or "active"),
        color=str(color) if color else None,
        icon=str(icon) if icon else None,
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
        purpose=str(purpose or ""),
        instructions=str(instructions or ""),
        default_profile_id=str(default_profile_id) if default_profile_id else None,
        default_scaffold_profile_id=(
            str(default_scaffold_profile_id)
            if default_scaffold_profile_id
            else None
        ),
        trust_policy=ProjectTrustPolicy(**_json_object(trust_policy_json)),
        metadata=_json_object(metadata_json),
    )


def _read_project(project_id: str) -> Project | None:
    project_id = _validate_project_id(project_id)
    try:
        with _connect_ui_cache_db() as conn:
            row = conn.execute(
                """
                SELECT
                    id,
                    name,
                    created_at,
                    updated_at,
                    description,
                    status,
                    color,
                    icon,
                    purpose,
                    instructions,
                    default_profile_id,
                    default_scaffold_profile_id,
                    trust_policy_json,
                    metadata_json
                FROM projects
                WHERE id = ?
                """,
                (project_id,),
            ).fetchone()
    except Exception:
        logger.exception("[projects] failed to read project %s", project_id)
        raise
    return _project_from_row(row) if row is not None else None
