"""Sessions bridge shard.

Loaded by lens.bridge into the bridge global namespace during the
transition from the original monolith to domain service modules.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from lens.context_artifact_reader import (
    _messages_from_pact as _artifact_messages_from_pact,
    context_explorer_snapshot_from_artifacts,
    lens_ui_projection_from_artifacts,
    lens_ui_projection_window_from_artifacts,
    read_transaction_trace_rows,
    tool_calls_from_pact,
)
from lens.rendering import project_auxiliary_message

logger = logging.getLogger(__name__)

CHAT_CACHE_SCHEMA_VERSION = 3
CHAT_TOOL_EVENT_KINDS = ["tool_start", "tool_end", "tool_event", "tool_error"]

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
    parent_dir = SESSIONS_ROOT / parent_session_id
    parent_meta = _read_session_meta(parent_dir) or {}
    session_dir = SESSIONS_ROOT / branch_session_id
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
        _emit_change(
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
            candidates.append(EGREGORE_SESSIONS_ROOT / raw.strip())

    parent = (
        str(meta.get("target_branch_id") or "")
        or str(meta.get("parent_id") or "")
        or str(meta.get("parent_branch_id") or "")
    )
    auxiliary_kind = _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
    if parent and EGREGORE_SESSIONS_ROOT.exists():
        candidates.extend(EGREGORE_SESSIONS_ROOT.glob(f"{parent}{auxiliary_kind}peer-*"))
        candidates.extend(EGREGORE_SESSIONS_ROOT.glob(f"{parent}*peer-*"))

    # A cold row might already have the same id as the Egregore peer session.
    candidates.append(EGREGORE_SESSIONS_ROOT / lens_session_id)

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
    session_dir = SESSIONS_ROOT / session_id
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
    session_dir = SESSIONS_ROOT / session_id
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
    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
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
    meta = _read_session_meta(SESSIONS_ROOT / session_id) or {}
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

    session_dir = SESSIONS_ROOT / session_id
    meta = _read_session_meta(session_dir) or {}
    traces, trace_path = read_transaction_trace_rows(
        session_id,
        sessions_root=SESSIONS_ROOT,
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


_PROJECT_INTERNAL_SUBDIRS = ("artifacts", "notes", "inbox")


def _project_internal_workspace_dir(project_id: str) -> Path:
    return LENS_DATA_HOME / "projects" / _validate_project_id(project_id)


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
    if not SESSIONS_ROOT.exists():
        return sessions
    for child in SESSIONS_ROOT.iterdir():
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
    if not SESSIONS_ROOT.exists():
        return changed
    for child in SESSIONS_ROOT.iterdir():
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
    pact_path = SESSIONS_ROOT / session_id / "pact" / "session.pact"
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
    runtime = _runtime_registry.get(session_id)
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
        is_current=(session_id == _current_session_id),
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
        state = SESSION_UI_CACHE.get_state(session_id)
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
        expected_event_seq = SESSION_EVENT_STORE.latest_seq(session_id)
    except Exception:
        logger.exception("[session] failed to read latest event seq for %s", session_id)
        expected_event_seq = None
    actual_event_seq = identity.get("latest_event_seq")
    event_seq_matches = (
        expected_event_seq is None
        or actual_event_seq == expected_event_seq
    )
    try:
        tool_event_count = SESSION_EVENT_STORE.count_kinds(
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
            sessions_root=SESSIONS_ROOT,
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

    try:
        from lens.context_artifact_reader import pact_stream_from_artifacts

        stream = pact_stream_from_artifacts(
            session_id,
            sessions_root=SESSIONS_ROOT,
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
        rows = SESSION_UI_CACHE.row_window(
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
    meta = _read_session_meta(SESSIONS_ROOT / session_id)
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
        _emit_change(app_handle, "sessions_changed", {
            "id": session_id,
            "title_generated": True,
        })


async def list_sessions(app_handle: AppHandle) -> SessionListResult:
    """Browse saved sessions for the sidebar. Sorted by updated_at desc."""
    install_frontend_log_handler(app_handle)
    sessions: list[SessionMeta] = []
    auxiliary_by_key: dict[tuple[str, str, str], SessionMeta] = {}
    session_ui_by_id = _read_session_ui_map()
    if SESSIONS_ROOT.exists():
        for child in SESSIONS_ROOT.iterdir():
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
        current_session_id=_current_session_id,
    )


async def get_session_details(
    body: SessionDetailsArgs,
    app_handle: AppHandle,
) -> SessionDetailsResult:
    """Return filesystem details for the active or requested session."""
    install_frontend_log_handler(app_handle)
    target_session_id = body.session_id or _current_session_id
    if not target_session_id:
        return SessionDetailsResult()
    session_dir = SESSIONS_ROOT / target_session_id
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
        meta["latest_event_seq"] = SESSION_EVENT_STORE.latest_seq(target_session_id)
        meta["tool_event_count"] = SESSION_EVENT_STORE.count_kinds(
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
    session_id = body.session_id or _current_session_id
    if not session_id:
        raise ValueError("get_lens_ui_projection requires a session_id")
    return lens_ui_projection_from_artifacts(
        str(session_id),
        sessions_root=SESSIONS_ROOT,
    )


async def get_lens_ui_projection_window(
    body: LensProjectionWindowArgs,
    app_handle: AppHandle,
) -> dict[str, Any]:
    """Return a cursor-addressed Pact stream window derived from committed Pact."""
    install_frontend_log_handler(app_handle)
    session_id = body.session_id or _current_session_id
    if not session_id:
        raise ValueError("get_lens_ui_projection_window requires a session_id")
    from lens.context_artifact_reader import pact_stream_from_artifacts

    return pact_stream_from_artifacts(
        str(session_id),
        sessions_root=SESSIONS_ROOT,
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
    session_id = body.session_id or _current_session_id
    if not session_id:
        raise ValueError("get_pact_stream requires a session_id")
    from lens.context_artifact_reader import pact_stream_from_artifacts

    return pact_stream_from_artifacts(
        str(session_id),
        sessions_root=SESSIONS_ROOT,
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
    _emit_change(app_handle, "projects_changed", {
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
    _emit_change(app_handle, "projects_changed", {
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
    _emit_change(app_handle, "projects_changed", {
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
    _emit_change(app_handle, "projects_changed", {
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
    _emit_change(app_handle, "projects_changed", {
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
    session_dir = SESSIONS_ROOT / body.session_id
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
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "project_changed": True,
    })
    _emit_change(app_handle, "projects_changed", {
        "id": project_id,
        "session_id": body.session_id,
    })
    return _meta_to_model(body.session_id, meta)


async def save_session(body: SaveSessionArgs, app_handle: AppHandle) -> SaveSessionResult:
    """Force-save the current agent state. Returns the session id (mints
    one if no session is bound yet) and the persisted metadata."""
    global _current_session_id
    target_session_id = body.session_id or _current_session_id
    runtime = _runtime_for_optional(target_session_id)
    agent = runtime.agent if runtime is not None else (
        _draft_agent if target_session_id is None else None
    )
    if agent is None:
        raise RuntimeError("agent not initialized — call init_agent or new_session first")
    if target_session_id is None:
        target_session_id = uuid.uuid4().hex
        runtime = _runtime_for(target_session_id)
        runtime.agent = agent
        runtime.profile_id = _active_profile_id
        if _current_session_id is None:
            _bind_current_runtime(target_session_id)
    profile_id, profile_data = _profile_bundle_for_execution(target_session_id)
    session_dir = SESSIONS_ROOT / target_session_id
    ensure_manifest(
        SESSIONS_ROOT,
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
    _emit_change(app_handle, "sessions_changed", {"id": target_session_id})
    return SaveSessionResult(
        session_id=target_session_id,
        meta=_meta_to_model(target_session_id, meta),
    )


def _cached_agent_is_bound_to_session_pact(agent: Any, session_id: str) -> bool:
    pact_path = SESSIONS_ROOT / session_id / "pact" / "session.pact"
    if not pact_path.exists():
        return True
    try:
        ctx = getattr(agent._agent.context, "_context", agent._agent.context)
        bound = getattr(ctx, "_pact_file_path", None)
    except Exception:
        return False
    if not bound:
        return False
    try:
        return Path(str(bound)).expanduser().resolve() == pact_path.resolve()
    except Exception:
        return str(bound) == str(pact_path)


def _refresh_cached_agent_from_session_pact(agent: Any, session_id: str) -> bool:
    pact_path = SESSIONS_ROOT / session_id / "pact" / "session.pact"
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
        ctx = getattr(agent._agent.context, "_context", agent._agent.context)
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
    session_dir = SESSIONS_ROOT / body.session_id
    if not (session_dir / "meta.json").exists():
        raise RuntimeError(f"session not found: {body.session_id}")
    if not _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError(f"stale session navigation ignored: {body.session_id}")

    global _current_session_id
    runtime = _runtime_for(body.session_id)
    runtime.hydration_state = "hydrating"

    # Hydrate the session under the profile it was saved with.
    saved_meta = _read_session_meta(session_dir) or {}
    session_manifest = ensure_manifest(
        SESSIONS_ROOT,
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
        _active_profile_id,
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
        if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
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
    if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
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
    if _is_stale_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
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
    global _draft_agent, _active_send_task, _active_send_task_id
    _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id)
    if _active_send_task is None or _active_send_task.done():
        if _draft_agent is not None:
            try:
                await _draft_agent.shutdown()
            except Exception:
                logger.exception("shutdown of draft agent during clear_current_session failed")
        _draft_agent = None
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
    any chat has occurred. agent_wrapper.save_session() will overwrite
    the stub with real data on the first auto-save.
    """
    install_frontend_log_handler(app_handle)
    global _draft_agent, _active_send_task, _active_send_task_id
    if not _accept_frontend_navigation(body.navigation_epoch, body.navigation_client_id):
        raise RuntimeError("stale new-session navigation ignored")
    if _active_send_task is None or _active_send_task.done():
        if _draft_agent is not None:
            try:
                await _draft_agent.shutdown()
            except Exception:
                logger.exception("shutdown of draft agent during new_session failed")
        _draft_agent = None
        _active_send_task = None
        _active_send_task_id = None

    # Stamp the current profile snapshot immediately so a new chat owns
    # its starting profile from birth. The user can still change it before
    # or after the first message; apply_profile stamps the session again.
    # provider/scaffolds in the stub are placeholders so list_sessions
    # doesn't filter the entry out before the real save lands.
    profile_id, profile_data = _new_chat_profile_bundle()
    new_id = uuid.uuid4().hex
    session_dir = SESSIONS_ROOT / new_id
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
            SESSIONS_ROOT,
            new_id,
            profile_id=profile_id,
            scaffold_storage_root=str(session_dir / "scaffolds"),
        )
        SESSION_UI_CACHE.upsert_state(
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
    _emit_change(app_handle, "sessions_changed", {"id": new_id, "minted": True})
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
        parent_dir = SESSIONS_ROOT / body.parent_session_id
        parent_meta = _read_session_meta(parent_dir) or {}
        if not parent_meta:
            raise RuntimeError(f"parent session not found: {body.parent_session_id}")
        parent_ui = _read_session_ui(body.parent_session_id)
        parent_project_id = parent_ui.get("project_id") if parent_ui else None

    session_dir = SESSIONS_ROOT / branch_session_id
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
    _emit_change(app_handle, "sessions_changed", {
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
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = body.title.strip()
    if not title:
        raise RuntimeError("title cannot be empty")
    _write_session_ui_title(body.session_id, title, "manual")
    _emit_change(app_handle, "sessions_changed", {"id": body.session_id})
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
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    runtime = _runtime_for_optional(body.session_id)
    agent = runtime.agent if runtime is not None else None
    await _generate_session_title_meta(body.session_id, meta, agent)
    _emit_change(app_handle, "sessions_changed", {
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
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = _session_display_title(body.session_id, meta, _read_session_ui(body.session_id))
    _set_session_archived(body.session_id, body.archived, fallback_title=title)
    auxiliary_ids: list[str] = []
    if meta.get("branch_kind") != "auxiliary":
        auxiliary_ids = _set_auxiliary_children_archived(body.session_id, body.archived)
    _emit_change(app_handle, "sessions_changed", {
        "id": body.session_id,
        "archived": body.archived,
        "auxiliary_ids": auxiliary_ids,
    })
    _emit_change(app_handle, "projects_changed", {
        "session_id": body.session_id,
        "archived": body.archived,
        "auxiliary_ids": auxiliary_ids,
    })
    return _meta_to_model(body.session_id, meta)
