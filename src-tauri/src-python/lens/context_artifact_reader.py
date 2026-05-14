"""Artifact-only Context Explorer reads.

This module deliberately does not import or construct LensAgent. Context
Explorer is allowed to read persisted context artifacts; it is not allowed to
restore an agent runtime just to inspect PACT/debug state.
"""

from __future__ import annotations

import json
import logging
import re
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

SNAPSHOT_RE = re.compile(r"^snapshot_(?P<index>\d+)_(?P<stamp>\d+)\.json$")
SNAPSHOT_META_RE = {
    "id": re.compile(r'"id"\s*:\s*"([^"]*)"'),
    "message_cycle": re.compile(r'"message_cycle"\s*:\s*(-?\d+)'),
    "trigger": re.compile(r'"trigger"\s*:\s*"([^"]*)"'),
    "turn_id": re.compile(r'"turn_id"\s*:\s*"([^"]*)"'),
    "timestamp": re.compile(r'"timestamp"\s*:\s*"([^"]*)"'),
    "provider_name": re.compile(r'"provider_name"\s*:\s*"([^"]*)"'),
}


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _read_session_meta(sessions_root: Path, session_id: str) -> dict[str, Any]:
    meta_path = sessions_root / session_id / "meta.json"
    if not meta_path.exists():
        return {}
    try:
        data = _read_json(meta_path)
        return data if isinstance(data, dict) else {}
    except Exception:
        logger.exception("[context-artifact] failed to read session meta: %s", meta_path)
        return {}


def _resolve_sidecar_path(session_dir: Path, raw_path: Any) -> Path | None:
    if not raw_path:
        return None
    try:
        path = Path(str(raw_path)).expanduser()
    except Exception:
        return None
    if not path.is_absolute():
        path = session_dir / path
    return path


def _dedupe(paths: list[Path | None]) -> list[Path]:
    out: list[Path] = []
    seen: set[str] = set()
    for path in paths:
        if path is None:
            continue
        key = str(path)
        if key in seen:
            continue
        seen.add(key)
        out.append(path)
    return out


def _snapshot_base_from_meta(meta: dict[str, Any]) -> Path:
    history_path = meta.get("history_path")
    if history_path:
        try:
            return Path(str(history_path)).expanduser().resolve().parent
        except Exception:
            pass
    return Path.home() / ".local" / "share" / "egregore" / "snapshots" / "default"


def _snapshot_dirs(session_id: str, meta: dict[str, Any]) -> list[Path]:
    base = _snapshot_base_from_meta(meta)
    ids = [
        session_id,
        str(meta.get("history_id") or ""),
        str(meta.get("agent_id") or ""),
    ]
    return _dedupe([base / item for item in ids if item])


def _snapshot_rank(path: Path) -> tuple[int, int, float, str]:
    match = SNAPSHOT_RE.match(path.name)
    index = -1
    stamp = -1
    if match:
        try:
            index = int(match.group("index"))
        except Exception:
            index = -1
        try:
            stamp = int(match.group("stamp"))
        except Exception:
            stamp = -1
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return (index, stamp, mtime, path.name)


def _snapshot_files(session_id: str, meta: dict[str, Any]) -> list[Path]:
    files: list[Path] = []
    for directory in _snapshot_dirs(session_id, meta):
        if not directory.exists():
            continue
        files.extend(path for path in directory.glob("snapshot_*.json") if path.is_file())
    return sorted(_dedupe(files), key=_snapshot_rank)


def _current_artifact_candidates(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
) -> list[Path]:
    session_dir = sessions_root / session_id
    keys = (
        "current_context_path",
        "current_snapshot_path",
        "current_cycle_path",
        "checkpoint_path",
        "latest_snapshot_path",
    )
    candidates = [
        _resolve_sidecar_path(session_dir, meta.get(key))
        for key in keys
    ]
    candidates.extend(
        [
            session_dir / "current_context.json",
            session_dir / "current_cycle.json",
            session_dir / "context_current.json",
        ]
    )
    return [path for path in _dedupe(candidates) if path.exists()]


def _resolve_snapshot_path(
    session_id: str,
    sessions_root: Path,
    selector: int | str,
) -> tuple[Path | None, str, list[str]]:
    warnings: list[str] = []
    meta = _read_session_meta(sessions_root, session_id)
    selector_key = str(selector or "current")

    if selector_key in {"current", "live", "now"}:
        for path in _current_artifact_candidates(session_id, sessions_root, meta):
            return path, "current_artifact", warnings

    snapshots = _snapshot_files(session_id, meta)
    if not snapshots:
        warnings.append("No snapshot artifacts found for session.")
        return None, "missing_artifact", warnings

    if selector_key in {"current", "live", "now", "latest"}:
        return snapshots[-1], "snapshot_artifact", warnings

    try:
        index = int(selector_key)
    except Exception:
        index = -1
    if 0 <= index < len(snapshots):
        return snapshots[index], "snapshot_artifact", warnings

    for path in snapshots:
        meta_item = _read_snapshot_meta_fast(path)
        if meta_item.get("id") == selector_key:
            return path, "snapshot_artifact", warnings

    warnings.append(f"Snapshot selector not found: {selector_key}")
    return snapshots[-1], "snapshot_artifact", warnings


def _normalize_pact_tree(pact_tree: Any) -> dict[str, Any] | None:
    if pact_tree is None:
        return None
    try:
        from egregore.core.context_management.pact.normalizer import normalize_pact_tree
    except Exception:
        logger.debug("[context-artifact] native normalizer unavailable", exc_info=True)
        return _fallback_normalize_pact_tree(pact_tree)
    try:
        normalized = normalize_pact_tree(pact_tree, blob_inline_limit=1024)
        return normalized if isinstance(normalized, dict) else None
    except Exception:
        logger.exception("[context-artifact] PACT normalization failed")
        return _fallback_normalize_pact_tree(pact_tree)


def _materialize_pact_store(pact_store: Any) -> dict[str, Any] | None:
    if not isinstance(pact_store, dict):
        return None
    try:
        from egregore.core.context_management.pact.store import materialize_pact_store
    except Exception:
        logger.debug("[context-artifact] native PACT store materializer unavailable", exc_info=True)
        return None
    try:
        materialized = materialize_pact_store(pact_store)
        return materialized if isinstance(materialized, dict) else None
    except Exception:
        logger.exception("[context-artifact] PACT store materialization failed")
        return None


def _pact_store_projection(pact_store: Any) -> dict[str, Any] | None:
    if not isinstance(pact_store, dict):
        return None
    projection = pact_store.get("current")
    return projection if isinstance(projection, dict) else None


def _fallback_normalize_pact_tree(pact_tree: Any) -> dict[str, Any] | None:
    """Small Python fallback for stats when the native normalizer is unavailable."""
    if not isinstance(pact_tree, dict):
        return None
    nodes = 0
    blobs = 0

    def walk(node: Any) -> None:
        nonlocal nodes, blobs
        if not isinstance(node, dict):
            return
        nodes += 1
        content = node.get("content")
        if isinstance(content, str) and content:
            blobs += 1
        for child in node.get("children", []) or []:
            walk(child)

    walk(pact_tree)
    try:
        original_bytes = len(json.dumps(pact_tree, ensure_ascii=False).encode("utf-8"))
    except Exception:
        original_bytes = 0
    normalized = {
        "schema": "egregore.pact.normalized.fallback.v1",
        "stats": {
            "node_count": nodes,
            "blob_count": blobs,
            "original_bytes": original_bytes,
            "normalized_bytes": 0,
        },
        "nodes": [],
        "blobs": {},
    }
    normalized["stats"]["normalized_bytes"] = len(
        json.dumps(normalized, ensure_ascii=False).encode("utf-8")
    )
    return normalized


def _node_type(node: dict[str, Any]) -> str:
    return str(node.get("nodeType") or node.get("type") or "")


def _find_active_message_turn(node: dict[str, Any]) -> dict[str, Any] | None:
    if _node_type(node) == "^ah":
        return node
    for child in node.get("children", []) or []:
        if isinstance(child, dict):
            found = _find_active_message_turn(child)
            if found is not None:
                return found
    return None


def _historical_message_turns(node: dict[str, Any]) -> list[dict[str, Any]]:
    turns: list[dict[str, Any]] = []
    for child in node.get("children", []) or []:
        if not isinstance(child, dict):
            continue
        node_type = _node_type(child)
        if node_type == "^ah":
            continue
        if node_type == "message_turn":
            turns.append(child)
            continue
        turns.extend(_historical_message_turns(child))
    return turns


def _message_turns_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    if not isinstance(pact_tree, dict):
        return []
    active = _find_active_message_turn(pact_tree)
    historical = _historical_message_turns(pact_tree)
    ordered = list(reversed(historical))
    if isinstance(active, dict):
        ordered.append(active)
    return ordered


def _is_tool_or_scaffold_node(node: dict[str, Any]) -> bool:
    node_type = _node_type(node)
    if node_type in {"tool_call", "scaffold_call", "tool_result", "scaffold_result"}:
        return True
    org = node.get("org")
    if isinstance(org, dict) and org.get("scaffold") == "true":
        return True
    return False


def _extract_turn_text(turn: dict[str, Any]) -> str:
    def visit(node: Any) -> str:
        if not isinstance(node, dict):
            return ""
        if _is_tool_or_scaffold_node(node):
            return ""
        content = node.get("content")
        if isinstance(content, str) and content:
            return content
        for child in node.get("children", []) or []:
            found = visit(child)
            if found:
                return found
        return ""

    return visit(turn)


def _messages_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    now = int(time.time() * 1000)
    messages: list[dict[str, Any]] = []
    for index, turn in enumerate(_message_turns_from_pact(pact_tree)):
        role = str(turn.get("role") or "").lower()
        if role not in {"user", "assistant"}:
            continue
        text = _extract_turn_text(turn)
        if not text:
            continue
        messages.append(
            {
                "id": str(turn.get("id") or f"turn-{index}"),
                "role": role,
                "content": text,
                "timestamp": now,
            }
        )
    return messages


def _message_turn_first_seen_from_snapshots(snapshots: list[Path]) -> dict[str, dict[str, Any]]:
    index: dict[str, dict[str, Any]] = {}
    for snapshot_index, path in enumerate(snapshots):
        try:
            data = _read_json(path)
        except Exception:
            logger.debug("[context-artifact] failed to read snapshot for first-seen: %s", path, exc_info=True)
            continue
        pact_tree = data.get("pact_tree") if isinstance(data, dict) else None
        for position, turn in enumerate(_message_turns_from_pact(pact_tree)):
            turn_id = str(turn.get("id") or "")
            if not turn_id or turn_id in index:
                continue
            index[turn_id] = {
                "message_turn_id": turn_id,
                "role": turn.get("role") if turn.get("role") in {"user", "assistant"} else None,
                "depth": turn.get("depth") or turn.get("pact_depth"),
                "cycle": data.get("message_cycle"),
                "first_seen_cycle": data.get("message_cycle"),
                "first_seen_snapshot": data.get("id"),
                "first_seen_snapshot_index": snapshot_index,
                "first_seen_position": position,
                "timestamp": data.get("timestamp"),
                "parent_id": turn.get("parent_id"),
            }
    return index


def _read_snapshot_meta_fast(path: Path) -> dict[str, Any]:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")[:8192]
    except Exception:
        logger.debug("[context-artifact] failed to read snapshot metadata: %s", path, exc_info=True)
        return {}
    out: dict[str, Any] = {"path": str(path)}
    for key, pattern in SNAPSHOT_META_RE.items():
        match = pattern.search(text)
        if not match:
            continue
        value: Any = match.group(1)
        if key == "message_cycle":
            try:
                value = int(value)
            except Exception:
                pass
        out[key] = value
    if "id" not in out:
        out["id"] = path.stem
    rank = _snapshot_rank(path)
    out.setdefault("index", rank[0])
    return out


def list_rewind_snapshots_from_artifacts(
    session_id: str | None,
    *,
    sessions_root: Path,
) -> list[dict[str, Any]]:
    if not session_id:
        return []
    meta = _read_session_meta(sessions_root, session_id)
    snapshots = _snapshot_files(session_id, meta)
    out: list[dict[str, Any]] = []
    for index, path in enumerate(snapshots):
        item = _read_snapshot_meta_fast(path)
        out.append(
            {
                "index": index,
                "id": str(item.get("id") or path.stem),
                "message_cycle": int(item.get("message_cycle") or 0),
                "trigger": str(item.get("trigger") or ""),
                "turn_id": str(item.get("turn_id") or ""),
                "timestamp": item.get("timestamp"),
                "provider_name": item.get("provider_name"),
            }
        )
    return out


def _request_path_candidates(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
) -> list[Path]:
    session_dir = sessions_root / session_id
    return _dedupe(
        [
            _resolve_sidecar_path(session_dir, meta.get("raw_requests_path")),
            session_dir / "raw_req.jsonl",
            _resolve_sidecar_path(session_dir, meta.get("provider_requests_path")),
            session_dir / "provider_requests.jsonl",
            session_dir / "provider_requests.json",
        ]
    )


def _request_source_path(session_id: str, sessions_root: Path, meta: dict[str, Any]) -> Path | None:
    for path in _request_path_candidates(session_id, sessions_root, meta):
        if path.exists():
            return path
    return None


def _normalize_request_record(item: Any, index: int) -> dict[str, Any]:
    if not isinstance(item, dict):
        return {"version": 1, "request_index": index, "provider_request": {"value": item}}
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


def _read_request_records(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
    *,
    limit: int = 200,
) -> tuple[list[dict[str, Any]], Path | None]:
    path = _request_source_path(session_id, sessions_root, meta)
    if path is None:
        return [], None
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
    return [
        _normalize_request_record(item, start_index + index)
        for index, item in enumerate(raw_items)
    ], path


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
    if path is not None:
        try:
            loaded = _read_json(path)
            snapshot = loaded if isinstance(loaded, dict) else {}
        except Exception:
            logger.exception("[context-artifact] failed to read selected artifact: %s", path)
            warnings.append(f"Failed to read selected artifact: {path}")
            source = "missing_artifact"

    pact_store = snapshot.get("pact_store") if isinstance(snapshot, dict) else None
    pact_tree = snapshot.get("pact_tree") if isinstance(snapshot, dict) else None
    normalized_pact = snapshot.get("normalized_pact") if isinstance(snapshot, dict) else None
    if isinstance(pact_store, dict):
        normalized_pact = _pact_store_projection(pact_store) or normalized_pact
        pact_tree = _materialize_pact_store(pact_store) or pact_tree
    if normalized_pact is None and pact_tree is not None:
        normalized_pact = _normalize_pact_tree(pact_tree)

    records, request_path = _read_request_records(session_id, sessions_root, meta)
    selected_request = _select_request_record(records, selector=selector, snapshot=snapshot)
    provider_request = (
        selected_request.get("provider_request")
        if isinstance(selected_request, dict)
        else None
    )
    if not records:
        warnings.append("No provider request artifact captured for this session.")

    snapshots = _snapshot_files(session_id, meta)
    elapsed_ms = int((time.perf_counter() - started) * 1000)
    logger.info(
        "[context-artifact] session=%s selector=%r source=%s path=%s snapshots=%d elapsed_ms=%d",
        session_id,
        selector,
        source,
        path,
        len(snapshots),
        elapsed_ms,
    )

    return {
        "episode": snapshot.get("message_cycle") or meta.get("current_cycle") or 0,
        "scaffolds": [],
        "history": [],
        "active": None,
        "provider": snapshot.get("provider_name") or meta.get("provider"),
        "messages": _messages_from_pact(pact_tree),
        "message_turn_first_seen": _message_turn_first_seen_from_snapshots(snapshots),
        "usage": {
            "input": int(meta.get("total_input_tokens") or 0),
            "output": int(meta.get("total_output_tokens") or 0),
            "total": int(meta.get("total_tokens") or 0),
            "last_input": 0,
            "last_output": 0,
            "loaded": 0,
            "provider_requests": int(meta.get("provider_request_count") or 0),
            "outbound_ai_requests": int(meta.get("outbound_ai_request_count") or 0),
        },
        "context_debug": {
            "pact": pact_tree,
            "pact_store": pact_store,
            "normalized_pact": normalized_pact,
            "provider_request": provider_request,
            "provider_request_log": records,
            "provider_request_source": {
                "path": str(request_path) if request_path else None,
                "count": len(records),
                "selected_request_index": selected_request.get("request_index")
                if isinstance(selected_request, dict)
                else None,
            },
            "snapshot": {
                "index": _snapshot_rank(path)[0] if path is not None else None,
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
    snapshots = _snapshot_files(session_id, meta)
    first_index: int | None = None
    first_ids: list[str] = []
    first_snapshot: dict[str, Any] | None = None
    birth: dict[str, Any] | None = None

    for snapshot_index, path in enumerate(snapshots):
        try:
            data = _read_json(path)
        except Exception:
            logger.debug("[context-artifact] failed to read snapshot for target resolution: %s", path, exc_info=True)
            continue
        turns = _message_turns_from_pact(data.get("pact_tree"))
        ids = [str(turn.get("id")) for turn in turns if turn.get("id")]
        if target_id not in ids:
            continue
        first_index = snapshot_index
        first_ids = ids
        first_snapshot = data
        for position, turn in enumerate(turns):
            if str(turn.get("id") or "") == target_id:
                birth = {
                    "message_turn_id": target_id,
                    "role": turn.get("role"),
                    "depth": turn.get("depth") or turn.get("pact_depth"),
                    "cycle": data.get("message_cycle"),
                    "first_seen_cycle": data.get("message_cycle"),
                    "first_seen_snapshot": data.get("id"),
                    "first_seen_snapshot_index": snapshot_index,
                    "first_seen_position": position,
                    "timestamp": data.get("timestamp"),
                    "parent_id": turn.get("parent_id"),
                }
                break
        break

    if first_index is None or first_snapshot is None:
        return {
            "target": None,
            "mode": normalized_mode,
            "reason": "message_id_not_found",
            "message_id": target_id,
            "message_turn_ids": [],
            "snapshot_count": len(snapshots),
        }

    target_index = first_index if normalized_mode == "at" else first_index - 1
    target_meta: dict[str, Any] | None = None
    if 0 <= target_index < len(snapshots):
        target_meta = _read_snapshot_meta_fast(snapshots[target_index])

    return {
        "target": target_meta.get("id") if target_meta else None,
        "target_index": target_index if target_meta else None,
        "mode": normalized_mode,
        "message_id": target_id,
        "first_snapshot_id": first_snapshot.get("id"),
        "first_snapshot_index": first_index,
        "first_snapshot_message_cycle": first_snapshot.get("message_cycle"),
        "message_is_latest_in_first_snapshot": bool(first_ids and first_ids[-1] == target_id),
        "message_turn_ids": first_ids,
        "snapshot_count": len(snapshots),
        "reason": None,
        "node_birth": birth,
    }
