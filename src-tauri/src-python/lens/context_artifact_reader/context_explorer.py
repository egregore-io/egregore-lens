from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


def _read_request_records(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
    *,
    limit: int = 200,
) -> tuple[list[dict[str, Any]], Path | None]:
    path = _request_source_path(session_id, sessions_root, meta)
    if path is None:
        return _outbound_request_metric_records(meta, limit=limit), None
    try:
        if path.suffix == ".jsonl":
            raw_items: list[Any] = []
            with path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    stripped = line.strip()
                    if stripped:
                        raw_items.append(json.loads(stripped))
        else:
            loaded = _read_json(path)
            raw_items = loaded if isinstance(loaded, list) else [loaded]
    except Exception:
        logger.exception("[context-artifact] failed to read raw requests: %s", path)
        return [], path

    if limit > 0 and len(raw_items) > limit:
        start_index = len(raw_items) - limit
        raw_items = raw_items[-limit:]
    else:
        start_index = 0
    records = [
        _normalize_request_record(item, start_index + index)
        for index, item in enumerate(raw_items)
    ]
    return _merge_outbound_request_metrics(records, meta), path


def _request_cycle(record: dict[str, Any]) -> int | None:
    for key in ("cycle", "episode", "message_cycle"):
        value = record.get(key)
        try:
            if value is not None:
                return int(value)
        except Exception:
            pass
    return None


def _select_request_record(
    records: list[dict[str, Any]],
    *,
    selector: int | str,
    snapshot: dict[str, Any],
) -> dict[str, Any] | None:
    if not records:
        return None
    selector_key = str(selector or "current")
    if selector_key not in {"current", "live", "now"}:
        target_cycle = snapshot.get("message_cycle")
        try:
            target_cycle_int = int(target_cycle) if target_cycle is not None else None
        except Exception:
            target_cycle_int = None
        if target_cycle_int is not None:
            exact = [record for record in records if _request_cycle(record) == target_cycle_int]
            if exact:
                return exact[-1]
            earlier = [
                record for record in records
                if _request_cycle(record) is not None and _request_cycle(record) <= target_cycle_int
            ]
            if earlier:
                return earlier[-1]
    return records[-1]


def _pact_revision(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return int(value)
    except Exception:
        return None


def _pact_ref_revision(value: Any) -> int | None:
    if not isinstance(value, dict):
        return None
    return _pact_revision(value.get("revision"))


def _trace_revision_window(trace: dict[str, Any]) -> tuple[int | None, int | None]:
    replay = trace.get("replay_trace") if isinstance(trace.get("replay_trace"), dict) else {}
    from_revision = _pact_revision(
        replay.get("from_rev")
        or replay.get("from_revision")
        or replay.get("before_revision")
    )
    to_revision = _pact_revision(
        replay.get("to_rev")
        or replay.get("to_revision")
        or replay.get("after_revision")
    )
    if from_revision is None:
        for key in ("pre_request_ref", "pre_request_pact_ref", "authored_ref"):
            from_revision = _pact_ref_revision(trace.get(key))
            if from_revision is not None:
                break
    if to_revision is None:
        candidates = [
            (trace.get("commit") or {}).get("pact_ref")
            if isinstance(trace.get("commit"), dict)
            else None,
            trace.get("final_pact_ref"),
            trace.get("post_response_ref"),
            trace.get("post_response_pact_ref"),
            trace.get("post_request_alteration_ref"),
            trace.get("mutation_pact_ref"),
            trace.get("post_preflight_ref"),
            trace.get("post_preflight_pact_ref"),
        ]
        for candidate in candidates:
            to_revision = _pact_ref_revision(candidate)
            if to_revision is not None:
                break
    if from_revision is None and to_revision is not None:
        from_revision = max(to_revision - 1, 0)
    return from_revision, to_revision


def _ordered_unique(values: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        if not value or value in seen:
            continue
        seen.add(value)
        out.append(value)
    return out


def _trace_produced_message_ids(trace: dict[str, Any]) -> list[str]:
    ids: list[str] = []
    aux = trace.get("aux") if isinstance(trace.get("aux"), dict) else {}
    events = aux.get("events")
    if isinstance(events, list):
        for event in events:
            if not isinstance(event, dict):
                continue
            refs = event.get("produced_refs")
            if not isinstance(refs, list):
                continue
            for ref in refs:
                if not isinstance(ref, dict):
                    continue
                component_id = ref.get("component_id") or ref.get("node_id") or ref.get("id")
                if component_id:
                    ids.append(str(component_id))

    replay = trace.get("replay_trace") if isinstance(trace.get("replay_trace"), dict) else {}
    ops = replay.get("ops")
    if isinstance(ops, list):
        for op in ops:
            if not isinstance(op, dict) or str(op.get("op") or "") != "insert_component":
                continue
            component = op.get("component")
            if not isinstance(component, dict):
                continue
            component_type = str(component.get("componentType") or component.get("nodeType") or "")
            if component_type != "message_turn":
                continue
            component_id = component.get("id") or op.get("component_id") or op.get("node_id")
            if component_id:
                ids.append(str(component_id))
    return _ordered_unique(ids)


def _message_order_from_pact_projection(projected: Any) -> list[str]:
    if not isinstance(projected, dict):
        return []
    branch = projected.get("branch")
    candidates = [branch.get("message_order")] if isinstance(branch, dict) else []
    candidates.append(projected.get("message_order"))
    for candidate in candidates:
        if isinstance(candidate, list):
            return [str(item) for item in candidate if item]
    return []


def _rewind_targets_from_handle_traces(
    handle: Any,
) -> tuple[list[str], dict[str, dict[str, int | None]]]:
    project = handle.project()
    message_order = _message_order_from_pact_projection(project)
    message_ids = set(message_order)
    traces = handle.traces()
    if not isinstance(traces, list):
        traces = []
    targets: dict[str, dict[str, int | None]] = {}
    for trace in traces:
        if not isinstance(trace, dict):
            continue
        from_revision, to_revision = _trace_revision_window(trace)
        if to_revision is None:
            continue
        for produced_id in _trace_produced_message_ids(trace):
            if message_ids and produced_id not in message_ids:
                continue
            if produced_id in targets:
                continue
            targets[produced_id] = {
                "before": from_revision,
                "at": to_revision,
            }
    return message_order, targets


def _revision_from_target_record(record: dict[str, Any], key: str) -> int | None:
    if key == "before":
        candidate_keys = ("before", "before_target", "before_revision", "from_revision", "before_ref")
    else:
        candidate_keys = ("at", "at_target", "at_revision", "to_revision", "at_ref")
    for candidate_key in candidate_keys:
        revision = _pact_revision(record.get(candidate_key))
        if revision is not None:
            return revision
        revision = _pact_ref_revision(record.get(candidate_key))
        if revision is not None:
            return revision
    target = record.get("target") if key == "at" else None
    revision = _pact_revision(target)
    if revision is not None:
        return revision
    return _pact_ref_revision(target)


def _rewind_targets_from_handle_api(
    handle: Any,
) -> tuple[list[str], dict[str, dict[str, int | None]]] | None:
    rewind_targets = getattr(handle, "rewind_targets", None)
    if not callable(rewind_targets):
        return None
    try:
        envelope = rewind_targets()
    except Exception:
        logger.debug("[context-artifact] failed to read Pact rewind targets", exc_info=True)
        return None
    if not isinstance(envelope, dict):
        return None
    rows: list[Any] | None = None
    for key in ("targets", "rows", "messages", "message_targets"):
        value = envelope.get(key)
        if isinstance(value, list):
            rows = value
            break
    if rows is None:
        return None
    message_order: list[str] = []
    targets: dict[str, dict[str, int | None]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        message_id = row.get("message_id") or row.get("message_turn_id") or row.get("id")
        if not message_id:
            continue
        turn_id = str(message_id)
        message_order.append(turn_id)
        before_revision = _revision_from_target_record(row, "before")
        at_revision = _revision_from_target_record(row, "at")
        if before_revision is None and at_revision is None:
            continue
        targets[turn_id] = {
            "before": before_revision,
            "at": at_revision,
        }
    return message_order, targets


def _resolve_rewind_target_from_pact_handle(
    path: Path,
    target_id: str,
    *,
    mode: str,
    session_id: str,
    sessions_root: Path,
) -> dict[str, Any] | None:
    handle = _open_read_handle(path)
    if handle is None:
        return None
    try:
        resolved = _rewind_targets_from_handle_api(handle)
        if resolved is None:
            resolved = _rewind_targets_from_handle_traces(handle)
    except Exception:
        logger.debug(
            "[context-artifact] failed to resolve rewind target from Pact handle: %s",
            path,
            exc_info=True,
        )
        return None
    finally:
        _close_pact_read_handle(handle)

    message_order, targets = resolved
    snapshot_count = len(_trace_rewind_metas(session_id, sessions_root=sessions_root))
    if target_id not in message_order:
        return {
            "target": None,
            "mode": mode,
            "reason": "message_id_not_found",
            "message_id": target_id,
            "message_turn_ids": message_order,
            "snapshot_count": snapshot_count,
        }

    target_index = message_order.index(target_id)
    target_record = targets.get(target_id)
    target = target_record.get(mode) if target_record else None
    if target is None:
        return {
            "target": None,
            "target_index": target_index,
            "mode": mode,
            "message_id": target_id,
            "message_is_latest_in_first_snapshot": bool(message_order and message_order[-1] == target_id),
            "message_turn_ids": message_order,
            "snapshot_count": snapshot_count,
            "reason": "message_turn_has_no_rewind_revision",
        }

    return {
        "target": target,
        "target_index": target_index,
        "mode": mode,
        "message_id": target_id,
        "first_snapshot_id": None,
        "first_snapshot_index": None,
        "first_snapshot_message_cycle": None,
        "message_is_latest_in_first_snapshot": bool(message_order and message_order[-1] == target_id),
        "message_turn_ids": message_order,
        "snapshot_count": snapshot_count,
        "reason": None,
    }


def _string_fragments(value: Any, *, depth: int = 0) -> list[str]:
    if depth > 8:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, (int, float, bool)) or value is None:
        return []
    if isinstance(value, list):
        out: list[str] = []
        for item in value:
            out.extend(_string_fragments(item, depth=depth + 1))
        return out
    if isinstance(value, dict):
        out = []
        for key in (
            "content",
            "text",
            "delta",
            "title",
            "preview",
            "name",
            "role",
            "tool_call_name",
            "input",
            "output",
        ):
            if key in value:
                out.extend(_string_fragments(value.get(key), depth=depth + 1))
        return out
    return []


def _estimate_loaded_tokens(
    lens_projection: dict[str, Any] | None,
    pact_tree: Any,
    pact_projection: Any,
) -> int:
    fragments: list[str] = []
    if isinstance(lens_projection, dict):
        fragments.extend(_string_fragments(lens_projection.get("chat_rows")))
        fragments.extend(_string_fragments(lens_projection.get("tool_rows")))
        fragments.extend(_string_fragments(lens_projection.get("surfaces")))
    if not fragments:
        fragments.extend(_string_fragments(pact_projection))
    if not fragments:
        fragments.extend(_string_fragments(pact_tree))
    chars = sum(len(fragment) for fragment in fragments if fragment)
    return max(1, (chars + 3) // 4) if chars > 0 else 0


def _resolve_current_pact_path_for_rewind(
    session_id: str,
    sessions_root: Path,
    path: Path | None,
    source: str,
    trace_head: dict[str, Any],
) -> Path | None:
    if path is not None and source == "session_pact" and path.suffix == ".pact":
        return path
    if source == "trace_head" and trace_head:
        try:
            return _current_pact_path_from_trace_head(
                trace_head,
                session_id=session_id,
                sessions_root=sessions_root,
            )
        except Exception:
            logger.debug(
                "[context-artifact] failed to resolve current Pact path for rewind",
                exc_info=True,
            )
    return None


def context_explorer_snapshot_from_artifacts(
    session_id: str | None,
    selector: int | str = "current",
    *,
    sessions_root: Path,
) -> dict[str, Any]:
    if not session_id:
        return {
            "episode": 0,
            "scaffolds": [],
            "history": [],
            "active": None,
            "messages": [],
            "context_debug": {
                "pact": None,
                "normalized_pact": None,
                "provider_request": None,
                "provider_request_log": [],
                "source": "missing_artifact",
                "warnings": ["No session id is selected."],
            },
        }

    started = time.perf_counter()
    meta = _read_session_meta(sessions_root, session_id)
    path, source, warnings = _resolve_snapshot_path(session_id, sessions_root, selector)
    snapshot: dict[str, Any] = {}
    trace_head: dict[str, Any] = {}
    trace_indexes: dict[str, Any] = {}
    if path is not None and source == "trace_head":
        try:
            loaded = _read_json(path)
            snapshot = loaded if isinstance(loaded, dict) else {}
            if source == "trace_head":
                trace_head = snapshot
        except Exception:
            logger.exception("[context-artifact] failed to read selected artifact: %s", path)
            warnings.append(f"Failed to read selected artifact: {path}")
            source = "missing_artifact"

    pact_store = snapshot.get("pact_store") if isinstance(snapshot, dict) else None
    pact_tree = None
    pact_path = None
    pact_projection = None
    lens_projection: dict[str, Any] | None = None
    normalized_pact = None
    if source == "trace_head" and isinstance(trace_head, dict):
        pact_tree, pact_path = _read_current_pact_from_trace_head(trace_head)
        pact_projection = _read_pact_projection_artifact(pact_path, trace_head)
        try:
            if pact_path is not None:
                lens_projection = lens_ui_projection_from_artifacts(
                    session_id,
                    sessions_root=sessions_root,
                )
        except Exception:
            logger.debug(
                "[context-artifact] Rust Lens projection unavailable for Context Explorer",
                exc_info=True,
            )
        trace_indexes = {
            "message_turns": _read_trace_index(trace_head, "message_turns.json"),
            "tool_pairs": _read_trace_index(trace_head, "tool_pairs.json"),
            "transactions": _read_trace_index(trace_head, "transactions.json"),
            "first_seen": _read_trace_index(trace_head, "first_seen.json"),
        }
        normalized_pact = {
            "source": "trace_indexes",
            "head": {
                "trace_id": trace_head.get("trace_id"),
                "transaction_index": trace_head.get("transaction_index"),
                "turn_index": trace_head.get("turn_index"),
                "pact_ref": trace_head.get("pact_ref"),
                "current_pact_path": str(pact_path) if pact_path else None,
            },
            "indexes": trace_indexes,
            "branch_projection": pact_projection.get("branch")
            if isinstance(pact_projection, dict)
            else None,
        }
        if pact_tree is None:
            warnings.append("Trace head found but no current PACT could be materialized.")
        if pact_projection is None:
            warnings.append("Trace head found but no native PACT projection could be materialized.")
    elif source == "session_pact" and path is not None:
        # egregore-v2: no trace head, but session.pact is the canonical store.
        # Build the same fields the trace-head path builds, from the pact file
        # directly. Trace-index-derived fields (trace_indexes, normalized_pact,
        # episode) stay empty — those only exist with a trace head.
        pact_path = path
        pact_tree = _read_pact_artifact(path)
        pact_projection = _read_pact_projection_artifact(path, {})
        try:
            lens_projection = lens_ui_projection_from_artifacts(
                session_id,
                sessions_root=sessions_root,
            )
        except Exception:
            logger.debug(
                "[context-artifact] Lens projection unavailable for session_pact path",
                exc_info=True,
            )
        if pact_tree is None and pact_projection is None and lens_projection is None:
            warnings.append("session.pact found but no PACT view could be materialized.")
    elif isinstance(pact_store, dict):
        normalized_pact = _pact_store_projection(pact_store)
        pact_tree = _materialize_pact_store(pact_store)
    elif isinstance(snapshot, dict) and snapshot.get("pact_tree") is not None:
        warnings.append("Recursive pact_tree artifact ignored; expected pact_store.")
    else:
        warnings.append("No Rust PACT trace head/store found in selected context artifact.")

    records, request_path = _read_request_records(session_id, sessions_root, meta)
    transaction_traces, transaction_trace_path = read_transaction_trace_rows(
        session_id,
        sessions_root=sessions_root,
        meta=meta,
    )
    selected_request = _select_request_record(records, selector=selector, snapshot=snapshot)
    provider_request = (
        selected_request.get("provider_request")
        if isinstance(selected_request, dict)
        else None
    )
    if not records:
        warnings.append("No provider request artifact captured for this session.")

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    logger.info(
        "[context-artifact] session=%s selector=%r source=%s path=%s trace_rows=%d elapsed_ms=%d",
        session_id,
        selector,
        source,
        path,
        len(transaction_traces),
        elapsed_ms,
    )

    loaded_tokens = _estimate_loaded_tokens(lens_projection, pact_tree, pact_projection)
    usage_source = "projection_estimate" if loaded_tokens > 0 else "unavailable"

    return {
        "episode": trace_head.get("turn_index") or 0,
        "scaffolds": _scaffolds_from_lens_surfaces(lens_projection.get("surfaces"))
        if isinstance(lens_projection, dict)
        else _scaffolds_from_component_projection(pact_projection),
        "history": [],
        "active": None,
        "provider": trace_head.get("provider") or meta.get("provider"),
        "messages": lens_projection.get("chat_rows")
        if isinstance(lens_projection, dict)
        else _messages_from_pact(pact_tree),
        "tool_calls": lens_projection.get("tool_rows")
        if isinstance(lens_projection, dict)
        else tool_calls_from_pact(pact_tree),
        "message_turn_first_seen": (
            (lens_projection.get("context") or {}).get("message_turn_first_seen")
            if isinstance(lens_projection, dict) and isinstance(lens_projection.get("context"), dict)
            else _message_turn_first_seen_from_projection(normalized_pact)
        ),
        "usage": {
            "input": int(meta.get("total_input_tokens") or 0),
            "output": int(meta.get("total_output_tokens") or 0),
            "total": int(meta.get("total_tokens") or 0),
            "last_input": 0,
            "last_output": 0,
            "loaded": loaded_tokens,
            "loaded_estimated": loaded_tokens > 0,
            "source": usage_source,
            "provider_requests": int(meta.get("provider_request_count") or 0),
            "outbound_ai_requests": int(meta.get("outbound_ai_request_count") or 0),
        },
        "context_debug": {
            "pact": pact_tree,
            "pact_store": pact_store,
            "normalized_pact": normalized_pact,
            "component_projection": pact_projection,
            "lens_projection": {
                "schema": lens_projection.get("schema"),
                "branch_id": lens_projection.get("branch_id"),
                "cycle": lens_projection.get("cycle"),
                "revision": lens_projection.get("revision"),
                "chat_rows": len(lens_projection.get("chat_rows") or []),
                "tool_rows": len(lens_projection.get("tool_rows") or []),
                "surfaces": len(lens_projection.get("surfaces") or []),
                "related_branches": len(lens_projection.get("related_branches") or []),
            }
            if isinstance(lens_projection, dict)
            else None,
            "component_transactions": pact_projection.get("component_transactions")
            if isinstance(pact_projection, dict)
            else [],
            "overseer": _overseer_from_component_projection(pact_projection),
            "provider_request": provider_request,
            "provider_request_log": records,
            "trace_head": trace_head,
            "trace_indexes": trace_indexes,
            "provider_request_source": {
                "path": str(request_path) if request_path else None,
                "count": len(records),
                "selected_request_index": selected_request.get("request_index")
                if isinstance(selected_request, dict)
                else None,
            },
            "transaction_traces": transaction_traces,
            "transaction_trace_source": {
                "path": str(transaction_trace_path) if transaction_trace_path else None,
                "count": len(transaction_traces),
            },
            "snapshot": {
                "index": None,
                "id": snapshot.get("id"),
                "message_cycle": snapshot.get("message_cycle"),
                "trigger": snapshot.get("trigger"),
                "turn_id": snapshot.get("turn_id"),
                "timestamp": snapshot.get("timestamp"),
                "provider_name": snapshot.get("provider_name"),
                "path": str(path) if path else None,
            },
            "source": source,
            "warnings": warnings,
            "elapsed_ms": elapsed_ms,
        },
    }


def resolve_rewind_target_for_message_from_artifacts(
    session_id: str | None,
    message_id: str,
    *,
    mode: str,
    sessions_root: Path,
) -> dict[str, Any]:
    normalized_mode = "at" if mode == "at" else "before"
    target_id = str(message_id or "").strip()
    if not session_id or not target_id:
        return {
            "target": None,
            "mode": normalized_mode,
            "message_id": target_id,
            "reason": "missing_session_or_message_id",
        }

    meta = _read_session_meta(sessions_root, session_id)
    path, source, _warnings = _resolve_snapshot_path(session_id, sessions_root, "current")
    snapshot: dict[str, Any] = {}
    trace_head: dict[str, Any] = {}
    if path is not None:
        try:
            loaded = _read_json(path)
            snapshot = loaded if isinstance(loaded, dict) else {}
            if source == "trace_head":
                trace_head = snapshot
        except Exception:
            logger.debug("[context-artifact] failed to read current artifact for target resolution: %s", path, exc_info=True)
    pact_path = _resolve_current_pact_path_for_rewind(
        session_id,
        sessions_root,
        path,
        source,
        trace_head,
    )
    if pact_path is not None:
        resolved = _resolve_rewind_target_from_pact_handle(
            pact_path,
            target_id,
            mode=normalized_mode,
            session_id=session_id,
            sessions_root=sessions_root,
        )
        if resolved is not None:
            return resolved
    if trace_head:
        pact_tree, _pact_path = _read_current_pact_from_trace_head(trace_head)
        projection = {
            "message_order": _read_trace_index(trace_head, "message_turns.json"),
            "first_seen": _read_trace_index(trace_head, "first_seen.json"),
        }
    else:
        pact_store = snapshot.get("pact_store") if isinstance(snapshot, dict) else None
        projection = _pact_store_projection(pact_store)
        pact_tree = _materialize_pact_store(pact_store)
    turns = _message_turns_from_pact(pact_tree)
    ids = [str(turn.get("id")) for turn in turns if turn.get("id")]
    if not ids:
        ids = _message_turn_ids_from_projection(projection)

    if target_id not in ids:
        return {
            "target": None,
            "mode": normalized_mode,
            "reason": "message_id_not_found",
            "message_id": target_id,
            "message_turn_ids": ids,
            "snapshot_count": len(_trace_rewind_metas(session_id, sessions_root=sessions_root)),
        }

    return {
        "target": None,
        "target_index": None,
        "mode": normalized_mode,
        "message_id": target_id,
        "first_snapshot_id": None,
        "first_snapshot_index": None,
        "first_snapshot_message_cycle": None,
        "message_is_latest_in_first_snapshot": bool(ids and ids[-1] == target_id),
        "message_turn_ids": ids,
        "snapshot_count": len(_trace_rewind_metas(session_id, sessions_root=sessions_root)),
        "reason": "rewind_target_requires_rust_store_history",
    }


from .pact_projection import (  # noqa: E402
    _overseer_from_component_projection,
    _close_pact_read_handle,
    _current_pact_path_from_trace_head,
    _open_read_handle,
    _read_current_pact_from_trace_head,
    _read_json,
    _read_pact_artifact,
    _read_pact_projection_artifact,
    _read_session_meta,
    _read_trace_index,
    _scaffolds_from_component_projection,
    _scaffolds_from_lens_surfaces,
    lens_ui_projection_from_artifacts,
)
from .trace_and_snapshots import (  # noqa: E402
    _materialize_pact_store,
    _merge_outbound_request_metrics,
    _message_turn_first_seen_from_projection,
    _message_turn_ids_from_projection,
    _message_turns_from_pact,
    _messages_from_pact,
    _normalize_request_record,
    _outbound_request_metric_records,
    _pact_store_projection,
    _request_source_path,
    _resolve_snapshot_path,
    _trace_rewind_metas,
    read_transaction_trace_rows,
    tool_calls_from_pact,
)
