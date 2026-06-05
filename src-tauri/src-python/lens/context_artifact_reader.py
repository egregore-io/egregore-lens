"""Artifact-only Context Explorer reads.

This module deliberately does not import or construct LensAgent. Context
Explorer is allowed to read persisted context artifacts; it is not allowed to
restore an agent runtime just to inspect PACT/debug state.
"""

from __future__ import annotations

import html
import importlib
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

from lens.appspace import egregore_session_roots
from lens.chat_event_projection import project_chat_rows_from_projection

logger = logging.getLogger(__name__)
_TOOL_CALL_PLACEHOLDER_RE = re.compile(r"^\[Tool Call:\s*[^\]]+\]\s*$")
_INTERNAL_THOUGHT_XML_RE = re.compile(r"<internal_thoughts?(?:\s[^>]*)?>", re.I)
_NOTIFICATION_XML_RE = re.compile(r"<notification(?:\s[^>]*)?>", re.I)
_RUST_TOOL_PROJECTION_AVAILABLE: bool | None = None


def _allow_python_pact_projection_fallback() -> bool:
    return os.environ.get("LENS_ALLOW_PYTHON_PACT_PROJECTION_FALLBACK", "").lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def _missing_lens_ext_mod(exc: BaseException) -> bool:
    current: BaseException | None = exc
    while current is not None:
        if isinstance(current, ModuleNotFoundError) and getattr(current, "name", None) == "lens.ext_mod":
            return True
        current = current.__cause__ or current.__context__
    return False


def _use_python_pact_projection_fallback(exc: BaseException) -> bool:
    return _missing_lens_ext_mod(exc) or _allow_python_pact_projection_fallback()


def is_pact_integrity_error(exc: BaseException) -> bool:
    """Return true for known native Pact read failures on damaged artifacts.

    These files are historical/session artifacts. A bad page checksum should
    not make the Electron UI grind through repeated traceback projection
    failures; callers can fall back to compact metadata/event-cache projections.
    """

    current: BaseException | None = exc
    while current is not None:
        message = str(current)
        if (
            "record checksum mismatch" in message
            or "cannot materialize invalid .pact file" in message
        ):
            return True
        current = current.__cause__ or current.__context__
    return False


def _empty_lens_ui_projection(
    session_id: str,
    *,
    pact_path: Path | None = None,
    warning: str | None = None,
) -> dict[str, Any]:
    warnings = [warning] if warning else []
    return {
        "schema": "lens.ui_projection.v1",
        "session_id": session_id,
        "branch_id": session_id,
        "cycle": None,
        "revision": None,
        "base": None,
        "head": {
            "pact_path": str(pact_path) if pact_path is not None else None,
            "created_at_ms": None,
        },
        "chat_rows": [],
        "tool_rows": [],
        "surfaces": [],
        "context": {
            "message_turn_first_seen": {},
            "indexes": {},
            "warnings": warnings,
        },
        "related_branches": [],
    }


def _show_auxiliary_debug_surfaces() -> bool:
    return os.environ.get("LENS_SHOW_AUXILIARY_DEBUG_SURFACES", "").lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def _load_ext_mod() -> Any:
    """Load the pytauri Rust extension as a real submodule.

    `from lens import ext_mod` routes through lens.__getattr__, which lazily
    loads lens.bridge and asks it for an attribute named ext_mod. The pytauri
    extension is registered as the `lens.ext_mod` submodule instead, so import
    it through importlib to avoid the package-attribute trap.
    """

    return importlib.import_module("lens.ext_mod")


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _rust_tool_rows_from_pact_json(
    pact_tree: Any,
    *,
    row_source: str,
) -> list[dict[str, Any]] | None:
    """Use the Rust projector when the compiled Lens extension is available."""

    global _RUST_TOOL_PROJECTION_AVAILABLE
    if _RUST_TOOL_PROJECTION_AVAILABLE is False:
        return None
    try:
        ext_mod = _load_ext_mod()

        raw = ext_mod.lens_ui_projection_from_json(
            json.dumps(pact_tree),
            None,
            row_source,
        )
        loaded = json.loads(raw)
        rows = loaded.get("tool_rows") if isinstance(loaded, dict) else None
        if isinstance(rows, list):
            _RUST_TOOL_PROJECTION_AVAILABLE = True
            return [row for row in rows if isinstance(row, dict)]
    except Exception:
        if _RUST_TOOL_PROJECTION_AVAILABLE is not False:
            logger.debug("[context-artifact] Rust PACT tool projection unavailable", exc_info=True)
        _RUST_TOOL_PROJECTION_AVAILABLE = False
    return None


def rust_tool_rows_from_pact_file(
    path: Path | str,
    *,
    row_source: str = "pact",
) -> list[dict[str, Any]] | None:
    """Project tool rows directly from a `.pact` file through Rust."""

    try:
        ext_mod = _load_ext_mod()

        raw = ext_mod.lens_ui_projection_from_file(str(path), None, row_source)
        loaded = json.loads(raw)
    except Exception:
        logger.debug("[context-artifact] Rust PACT file projection failed: %s", path, exc_info=True)
        return None
    rows = loaded.get("tool_rows") if isinstance(loaded, dict) else None
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else None


def _trace_rows_from_pact_file(path: Path | str) -> list[dict[str, Any]]:
    try:
        from pactree import file as pact_file

        result = pact_file.query(Path(path), "trace")
    except Exception:
        logger.debug("[context-artifact] failed to read Pact trace rows: %s", path, exc_info=True)
        return []
    rows = result.get("matches") if isinstance(result, dict) else None
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def _pact_node_by_id(path: Path | str, node_id: str) -> dict[str, Any] | None:
    if not node_id:
        return None
    try:
        from pactree import file as pact_file

        result = pact_file.query(Path(path), "node", key=node_id)
    except Exception:
        logger.debug("[context-artifact] failed to read Pact node %s: %s", node_id, path, exc_info=True)
        return None
    rows = result.get("matches") if isinstance(result, dict) else None
    if not isinstance(rows, list):
        return None
    for row in rows:
        if isinstance(row, dict) and str(row.get("id") or "") == node_id:
            return row
    return None


def _trace_produced_node_ids(trace_rows: list[dict[str, Any]]) -> list[str]:
    node_ids: list[str] = []
    seen: set[str] = set()
    for trace in trace_rows:
        events = trace.get("aux", {}).get("events") if isinstance(trace.get("aux"), dict) else []
        if not isinstance(events, list):
            continue
        for event in events:
            if not isinstance(event, dict):
                continue
            refs = event.get("produced_refs")
            if not isinstance(refs, list):
                continue
            for ref in refs:
                if not isinstance(ref, dict):
                    continue
                node_id = str(ref.get("node_id") or "").strip()
                if node_id and node_id not in seen:
                    seen.add(node_id)
                    node_ids.append(node_id)
    return node_ids


def _shell_command_from_result_text(content: Any) -> str | None:
    if not isinstance(content, str) or "<shell" not in content:
        return None
    match = re.search(r"<current_input>(.*?)</current_input>", content, re.S)
    if not match:
        return None
    command = html.unescape(match.group(1)).strip()
    return command or None


def _content_from_pact_node(path: Path | str, node: dict[str, Any]) -> Any:
    if "content" in node:
        return node.get("content")
    content_ref = node.get("content_ref")
    content_id = None
    if isinstance(content_ref, dict):
        content_id = content_ref.get("id")
    elif isinstance(content_ref, str):
        content_id = content_ref
    if not content_id:
        return None
    try:
        from pactree import file as pact_file

        payload = pact_file.content_payload(Path(path), str(content_id))
    except Exception:
        logger.debug(
            "[context-artifact] failed to read Pact content payload %s: %s",
            content_id,
            path,
            exc_info=True,
        )
        return content_ref.get("preview") if isinstance(content_ref, dict) else None
    if isinstance(payload, dict) and "text" in payload:
        return payload.get("text")
    return payload


def _tool_trace_row_from_pair(
    *,
    pact_path: Path | str,
    tool_call_id: str,
    call_node: dict[str, Any] | None,
    result_node: dict[str, Any] | None,
    index: int,
    row_source: str,
) -> dict[str, Any]:
    source_node = call_node or result_node or {}
    result_content = _content_from_pact_node(pact_path, result_node or {}) if result_node else None
    raw_params = source_node.get("parameters")
    params = raw_params if isinstance(raw_params, dict) else _node_content_json(source_node)
    if not params:
        command = _shell_command_from_result_text(result_content)
        if command:
            params = {"command": command}
    name = _tool_name_from_pact_node(source_node, params, result_node)
    status = "running"
    error = None
    if result_node is not None:
        success = result_node.get("success")
        if success is False:
            status = "error"
            error = str(result_node.get("error_message") or result_node.get("error") or "")
        else:
            status = "done"
    row_id = (
        str(call_node.get("id"))
        if isinstance(call_node, dict) and call_node.get("id")
        else str(result_node.get("id"))
        if isinstance(result_node, dict) and result_node.get("id")
        else tool_call_id
    )
    return {
        "id": row_id,
        "kind": "tool_call",
        "name": name,
        "params": params,
        "status": status,
        "result": result_content,
        "error": error or None,
        "timestamp": _node_created_ms(source_node, int(time.time() * 1000) + index),
        "metadata": _node_projection_metadata(source_node),
        "anchorMessageId": str(source_node.get("parent_id") or "") or None,
        "anchorMessageCount": None,
        "toolCallId": tool_call_id or None,
        "sequence": index,
        "rowSource": row_source,
        "pactNodeId": row_id,
        "toolCallNodeId": call_node.get("id") if isinstance(call_node, dict) else None,
        "toolResultNodeId": result_node.get("id") if isinstance(result_node, dict) else None,
    }


def trace_tool_rows_from_pact_file(
    path: Path | str,
    *,
    row_source: str = "pact_trace",
) -> list[dict[str, Any]]:
    """Project durable tool rows from Pact transaction traces, not the current head.

    Managed scaffold retention can delete old call/result pairs from the current
    surface. The trace stream still carries the produced canonical node ids, and
    Pact can fetch those historical nodes by id. Use that path as the display
    row identity source.
    """

    trace_rows = _trace_rows_from_pact_file(path)
    if not trace_rows:
        return []
    calls_by_tool_id: dict[str, dict[str, Any]] = {}
    results_by_tool_id: dict[str, dict[str, Any]] = {}

    for node_id in _trace_produced_node_ids(trace_rows):
        node = _pact_node_by_id(path, node_id)
        if not isinstance(node, dict):
            continue
        node_type = _node_type(node)
        if node_type not in {"tool_call", "scaffold_call", "tool_result", "scaffold_result"}:
            continue
        tool_call_id = _tool_call_id_from_node(node)
        if not tool_call_id:
            continue
        if node_type in {"tool_call", "scaffold_call"}:
            calls_by_tool_id.setdefault(tool_call_id, node)
        else:
            results_by_tool_id.setdefault(tool_call_id, node)

    rows: list[dict[str, Any]] = []
    for index, tool_call_id in enumerate(
        sorted(
            set(calls_by_tool_id) | set(results_by_tool_id),
            key=lambda item: _node_created_ms(
                calls_by_tool_id.get(item) or results_by_tool_id.get(item) or {},
                0,
            ),
        )
    ):
        rows.append(
            _tool_trace_row_from_pair(
                pact_path=path,
                tool_call_id=tool_call_id,
                call_node=calls_by_tool_id.get(tool_call_id),
                result_node=results_by_tool_id.get(tool_call_id),
                index=index,
                row_source=row_source,
            )
        )
    return rows


def _merge_tool_rows_by_identity(*groups: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    order: list[str] = []

    def key_for(row: dict[str, Any]) -> str:
        for key in ("toolCallId", "tool_call_id", "signature", "id"):
            value = row.get(key)
            if isinstance(value, str) and value:
                return f"{key}:{value}"
        return json.dumps(row, sort_keys=True, separators=(",", ":"), default=str)

    for group in groups:
        if not group:
            continue
        for row in group:
            if not isinstance(row, dict):
                continue
            key = key_for(row)
            if key not in merged:
                order.append(key)
                merged[key] = dict(row)
                continue
            existing = merged[key]
            if existing.get("status") == "running" and row.get("status") in {"done", "error"}:
                merged[key] = {**existing, **row}
            elif not existing.get("result") and row.get("result"):
                merged[key] = {**existing, **row}
            else:
                merged[key] = {**row, **existing}
    rows = [merged[key] for key in order]
    rows.sort(key=lambda row: (int(row.get("timestamp") or 0), int(row.get("sequence") or 0)))
    for index, row in enumerate(rows):
        row["sequence"] = index
    return rows


def lens_ui_projection_from_artifacts(
    session_id: str,
    *,
    sessions_root: Path,
    row_source: str = "pact",
) -> dict[str, Any]:
    """Return the Rust Lens projection envelope for a persisted session."""

    started = time.perf_counter()
    meta = _read_session_meta(sessions_root, session_id)
    trace_head, _trace_head_path = _read_trace_head(session_id, sessions_root, meta)
    pact_path = _current_pact_path_from_trace_head(
        trace_head,
        session_id=session_id,
        sessions_root=sessions_root,
    )
    if not pact_path:
        return _empty_lens_ui_projection(
            session_id,
            warning=f"no canonical Pact file found for session {session_id}",
        )

    try:
        ext_mod = _load_ext_mod()
        raw = ext_mod.lens_ui_projection_from_file(str(pact_path), session_id, row_source)
        loaded = json.loads(raw)
        if not isinstance(loaded, dict):
            raise RuntimeError("Rust Lens projection returned a non-object payload")
    except Exception as exc:
        if not _use_python_pact_projection_fallback(exc):
            logger.warning(
                "[lens-projection] native projection unavailable; returning empty UI projection path=%s missing_ext=%s error=%s",
                pact_path,
                _missing_lens_ext_mod(exc),
                exc,
            )
            return _empty_lens_ui_projection(
                session_id,
                pact_path=pact_path,
                warning="native Pact Lens projection unavailable",
            )
        logger.warning(
            "[lens-projection] Rust Lens projection unavailable; using Python artifact fallback path=%s missing_ext=%s",
            pact_path,
            _missing_lens_ext_mod(exc),
        )
        loaded = _python_lens_ui_projection_from_file(
            pact_path,
            session_id=session_id,
            row_source=row_source,
            trace_head=trace_head,
        )
    trace_tool_rows = trace_tool_rows_from_pact_file(pact_path, row_source="pact_trace")
    if trace_tool_rows:
        loaded = dict(loaded)
        loaded["tool_rows"] = _merge_tool_rows_by_identity(
            trace_tool_rows,
            loaded.get("tool_rows") if isinstance(loaded.get("tool_rows"), list) else [],
        )
        context = loaded.get("context") if isinstance(loaded.get("context"), dict) else {}
        indexes = context.get("indexes") if isinstance(context.get("indexes"), dict) else {}
        loaded["context"] = {
            **context,
            "indexes": {
                **indexes,
                "tool_trace_rows": {
                    "source": "pact_trace",
                    "count": len(trace_tool_rows),
                },
            },
        }
    logger.info(
        "[lens-projection] session=%s branch=%s cycle=%s revision=%s messages=%d tools=%d surfaces=%d elapsed_ms=%d",
        session_id,
        loaded.get("branch_id"),
        loaded.get("cycle"),
        loaded.get("revision"),
        len(loaded.get("chat_rows") or []),
        len(loaded.get("tool_rows") or []),
        len(loaded.get("surfaces") or []),
        int((time.perf_counter() - started) * 1000),
    )
    return loaded


def latest_assistant_text_from_artifacts(
    session_id: str,
    *,
    sessions_root: Path,
) -> str | None:
    """Read the newest non-empty assistant text from committed Pact rows."""

    message = latest_assistant_message_from_artifacts(
        session_id,
        sessions_root=sessions_root,
    )
    content = message.get("content") if isinstance(message, dict) else None
    return content if isinstance(content, str) else None


def latest_assistant_message_from_artifacts(
    session_id: str,
    *,
    sessions_root: Path,
) -> dict[str, Any] | None:
    """Read the newest non-empty assistant message from committed Pact rows."""

    projection = lens_ui_projection_from_artifacts(
        session_id,
        sessions_root=sessions_root,
    )
    chat_rows = projection.get("chat_rows") if isinstance(projection, dict) else None
    if not isinstance(chat_rows, list):
        return None
    for row in reversed(chat_rows):
        if not isinstance(row, dict):
            continue
        if str(row.get("role") or "").lower() != "assistant":
            continue
        content = row.get("content")
        if isinstance(content, str) and content.strip():
            return row
    return None


def _python_lens_ui_projection_from_file(
    pact_path: Path,
    *,
    session_id: str,
    row_source: str,
    trace_head: dict[str, Any],
) -> dict[str, Any]:
    """Build a Lens projection from canonical Pact when the Rust extension is absent."""

    pact_tree = _read_pact_artifact(pact_path)
    if not isinstance(pact_tree, dict):
        raise RuntimeError(f"failed to materialize canonical PACT file: {pact_path}")
    pact_projection = None
    pact_ref = trace_head.get("pact_ref") if isinstance(trace_head.get("pact_ref"), dict) else {}
    branch_id = str(
        pact_ref.get("branch_id")
        or trace_head.get("branch_id")
        or session_id
    )
    revision = pact_ref.get("revision")
    cycle = (
        trace_head.get("cycle")
        or trace_head.get("turn_index")
        or trace_head.get("current_cycle")
    )
    surfaces = []
    for scaffold in _scaffolds_from_component_projection(pact_projection):
        component = scaffold.get("component") if isinstance(scaffold.get("component"), dict) else {}
        surfaces.append(
            {
                "id": scaffold.get("id"),
                "kind": f"scaffold:{scaffold.get('type') or 'scaffold'}",
                "title": scaffold.get("summary") or scaffold.get("type") or "scaffold",
                "state": scaffold.get("state") if isinstance(scaffold.get("state"), dict) else {},
                "component": component,
                "projection": {},
            }
        )
    return {
        "schema": "lens.ui_projection.v1",
        "session_id": session_id,
        "branch_id": branch_id,
        "cycle": cycle,
        "revision": revision,
        "base": None,
        "head": {
            "pact_path": str(pact_path),
            "created_at_ms": None,
        },
        "chat_rows": _messages_from_pact(pact_tree),
        "tool_rows": tool_calls_from_pact(pact_tree, row_source=row_source),
        "surfaces": surfaces,
        "context": {
            "message_turn_first_seen": _message_turn_first_seen_from_projection(pact_projection),
            "indexes": {},
            "warnings": ["Rust Lens projection unavailable; used Python artifact fallback."],
        },
        "related_branches": [],
    }


def pact_stream_from_artifacts(
    session_id: str,
    *,
    sessions_root: Path,
    mode: str = "activity_surface",
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
    row_source: str = "pact",
) -> dict[str, Any]:
    """Return a cursor-addressed Pact stream window derived directly from Pact."""

    started = time.perf_counter()
    meta = _read_session_meta(sessions_root, session_id)
    trace_head, _trace_head_path = _read_trace_head(session_id, sessions_root, meta)
    pact_path = _current_pact_path_from_trace_head(
        trace_head,
        session_id=session_id,
        sessions_root=sessions_root,
    )
    if not pact_path:
        projection = _empty_lens_ui_projection(
            session_id,
            warning=f"no canonical Pact file found for session {session_id}",
        )
        return _pact_stream_window_from_rows(
            [],
            session_id=session_id,
            pact_path=sessions_root / session_id / "pact" / "session.pact",
            mode=mode,
            projection=projection,
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=limit,
        )
    try:
        ext_mod = _load_ext_mod()

        raw = ext_mod.pact_stream_from_file(
            str(pact_path),
            session_id,
            mode,
            None,
            None,
            anchor_row_id,
            anchor_seq,
            direction,
            max(1, min(int(limit or 80), 500)),
        )
        loaded = json.loads(raw)
        if isinstance(loaded, dict):
            logger.info(
                "[pact-stream] session=%s mode=%s revision=%s direction=%s rows=%d elapsed_ms=%d",
                session_id,
                loaded.get("mode"),
                (loaded.get("head") or {}).get("revision") if isinstance(loaded.get("head"), dict) else None,
                loaded.get("direction"),
                len(loaded.get("rows") or []),
                int((time.perf_counter() - started) * 1000),
            )
            if str(loaded.get("mode") or mode) == "activity_surface":
                projection = lens_ui_projection_from_artifacts(
                    session_id,
                    sessions_root=sessions_root,
                    row_source=row_source,
                )
                rows = project_chat_rows_from_projection(
                    session_id=session_id,
                    messages=projection.get("chat_rows") if isinstance(projection, dict) else None,
                    tool_calls=projection.get("tool_rows") if isinstance(projection, dict) else None,
                )
                return _pact_stream_window_from_rows(
                    rows,
                    session_id=session_id,
                    pact_path=pact_path,
                    mode=mode,
                    projection=projection,
                    anchor_row_id=anchor_row_id,
                    anchor_seq=anchor_seq,
                    direction=direction,
                    limit=limit,
                )
            return loaded
    except Exception as exc:
        if not _use_python_pact_projection_fallback(exc):
            logger.warning(
                "[pact-stream] native stream unavailable; returning empty stream path=%s missing_ext=%s error=%s",
                pact_path,
                _missing_lens_ext_mod(exc),
                exc,
            )
            projection = _empty_lens_ui_projection(
                session_id,
                pact_path=pact_path,
                warning="native Pact stream unavailable",
            )
            return _pact_stream_window_from_rows(
                [],
                session_id=session_id,
                pact_path=pact_path,
                mode=mode,
                projection=projection,
                anchor_row_id=anchor_row_id,
                anchor_seq=anchor_seq,
                direction=direction,
                limit=limit,
            )
        logger.warning(
            "[context-artifact] Rust Pact stream unavailable; using Python stream fallback path=%s missing_ext=%s",
            pact_path,
            _missing_lens_ext_mod(exc),
        )

    projection = lens_ui_projection_from_artifacts(
        session_id,
        sessions_root=sessions_root,
        row_source=row_source,
    )
    rows = project_chat_rows_from_projection(
        session_id=session_id,
        messages=projection.get("chat_rows") if isinstance(projection, dict) else None,
        tool_calls=projection.get("tool_rows") if isinstance(projection, dict) else None,
    )
    return _pact_stream_window_from_rows(
        rows,
        session_id=session_id,
        pact_path=pact_path,
        mode=mode,
        projection=projection,
        anchor_row_id=anchor_row_id,
        anchor_seq=anchor_seq,
        direction=direction,
        limit=limit,
    )


def _pact_stream_window_from_rows(
    rows: list[dict[str, Any]],
    *,
    session_id: str,
    pact_path: Path,
    mode: str,
    projection: dict[str, Any],
    anchor_row_id: str | None,
    anchor_seq: int | None,
    direction: str,
    limit: int,
) -> dict[str, Any]:
    normalized_rows = sorted(
        [dict(row) for row in rows if isinstance(row, dict)],
        key=lambda row: int(row.get("seq") or 0),
    )
    cycle = projection.get("cycle") if isinstance(projection, dict) else None
    revision = projection.get("revision") if isinstance(projection, dict) else None
    for index, row in enumerate(normalized_rows):
        seq = int(row.get("seq") or index + 1)
        row["seq"] = seq
        row["cursor"] = {
            "row_id": row.get("row_id"),
            "seq": seq,
            "cycle": cycle,
            "revision": revision,
        }
    total = len(normalized_rows)
    clamped_limit = max(1, min(int(limit or 80), 500))
    anchor_index = None
    if anchor_row_id:
        for index, row in enumerate(normalized_rows):
            if row.get("row_id") == anchor_row_id:
                anchor_index = index
                break
    if anchor_index is None and anchor_seq is not None:
        for index, row in enumerate(normalized_rows):
            if int(row.get("seq") or -1) == int(anchor_seq):
                anchor_index = index
                break
    direction_key = str(direction or "before").strip().lower()
    if direction_key in {"after", "down"} and anchor_index is not None:
        start = min(anchor_index + 1, total)
        end = min(start + clamped_limit, total)
    elif direction_key in {"after", "down"}:
        start = 0
        end = min(clamped_limit, total)
    elif direction_key == "around" and anchor_index is not None:
        start = max(anchor_index - clamped_limit // 2, 0)
        end = min(start + clamped_limit, total)
    elif direction_key in {"before", "up"} and anchor_index is not None:
        start = max(anchor_index - clamped_limit, 0)
        end = anchor_index
    else:
        start = max(total - clamped_limit, 0)
        end = total
    window_rows = normalized_rows[start:end]
    first = window_rows[0] if window_rows else None
    last = window_rows[-1] if window_rows else None
    return {
        "schema": "pact.stream.v1",
        "session_id": session_id,
        "branch_id": projection.get("branch_id") if isinstance(projection, dict) else None,
        "cycle": cycle,
        "revision": revision,
        "mode": mode,
        "surface": "chat",
        "direction": direction_key,
        "head": {
            "cycle": cycle,
            "revision": revision,
            "pact_path": str(pact_path),
        },
        "anchor": {
            "row_id": anchor_row_id,
            "seq": anchor_seq,
        },
        "rows": window_rows,
        "cursors": {
            "before": first.get("cursor") if isinstance(first, dict) else None,
            "after": last.get("cursor") if isinstance(last, dict) else None,
        },
        "position": {
            "start_index": start,
            "end_index": max(end - 1, 0) if window_rows else None,
            "total_rows": total,
            "estimated": False,
        },
        "has_before": start > 0,
        "has_after": end < total,
    }


def lens_ui_projection_window_from_artifacts(
    session_id: str,
    *,
    sessions_root: Path,
    anchor_row_id: str | None = None,
    anchor_seq: int | None = None,
    direction: str = "before",
    limit: int = 80,
    row_source: str = "pact",
) -> dict[str, Any]:
    """Compatibility wrapper for callers still using the old projection name."""

    void_row_source = row_source
    del void_row_source
    return pact_stream_from_artifacts(
        session_id,
        sessions_root=sessions_root,
        mode="activity_surface",
        anchor_row_id=anchor_row_id,
        anchor_seq=anchor_seq,
        direction=direction,
        limit=limit,
    )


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


def _trace_head_candidates(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
) -> list[Path]:
    session_dir = sessions_root / session_id
    candidates: list[Path | None] = [
        _resolve_sidecar_path(session_dir, meta.get("head_path")),
        _resolve_sidecar_path(session_dir, meta.get("trace_head_path")),
        _resolve_sidecar_path(session_dir, meta.get("current_trace_head_path")),
        session_dir / "head.json",
    ]
    for key in (
        session_id,
        str(meta.get("history_id") or ""),
        str(meta.get("agent_id") or ""),
    ):
        if not key:
            continue
        for egregore_sessions in egregore_session_roots():
            candidates.append(egregore_sessions / key / "head.json")
    return [path for path in _dedupe(candidates) if path.exists()]


def _read_trace_head(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
) -> tuple[dict[str, Any], Path | None]:
    for path in _trace_head_candidates(session_id, sessions_root, meta):
        try:
            loaded = _read_json(path)
        except Exception:
            logger.exception("[context-artifact] failed to read trace head: %s", path)
            continue
        if isinstance(loaded, dict):
            return loaded, path
    return {}, None


def _read_trace_index(head: dict[str, Any], filename: str) -> Any | None:
    paths = head.get("paths") if isinstance(head.get("paths"), dict) else {}
    indexes_dir = paths.get("indexes_dir")
    if not indexes_dir:
        root_store_path = head.get("root_store_path")
        if root_store_path:
            indexes_dir = str(Path(str(root_store_path)).expanduser().parent / "indexes")
    if not indexes_dir:
        return None
    path = Path(str(indexes_dir)).expanduser() / filename
    if not path.exists():
        return None
    try:
        loaded = _read_json(path)
    except Exception:
        logger.exception("[context-artifact] failed to read trace index: %s", path)
        return None
    if isinstance(loaded, dict) and "payload" in loaded:
        return loaded["payload"]
    return loaded


def _current_pact_path_from_trace_head(
    head: dict[str, Any],
    *,
    session_id: str | None = None,
    sessions_root: Path | None = None,
) -> Path | None:
    current_path = head.get("current_pact_path")
    if not current_path and isinstance(head.get("paths"), dict):
        current_path = head["paths"].get("current_pact_path")
    if not current_path:
        if session_id and sessions_root:
            fallback = sessions_root / session_id / "pact" / "session.pact"
            if fallback.exists():
                return fallback
        raise FileNotFoundError("trace head has no canonical current_pact_path")
    path = Path(str(current_path)).expanduser()
    if not path.exists():
        if session_id and sessions_root:
            fallback = sessions_root / session_id / "pact" / "session.pact"
            if fallback.exists():
                return fallback
        raise FileNotFoundError(f"canonical PACT file does not exist: {path}")
    return path


def _read_current_pact_from_trace_head(head: dict[str, Any]) -> tuple[dict[str, Any] | None, Path | None]:
    path = _current_pact_path_from_trace_head(head)
    if path is None:
        return None, None
    loaded = _read_pact_artifact(path)
    if isinstance(loaded, dict):
        return loaded, path
    return None, None


def _read_pact_artifact(path: Path) -> dict[str, Any] | None:
    """Read the canonical binary `.pact` artifact."""

    if path.suffix != ".pact":
        raise ValueError(f"expected canonical .pact artifact, got {path}")

    try:
        from pactree import file as pact_file

        rows = pact_file.query(path, "node").get("matches")
        if isinstance(rows, list):
            for row in rows:
                if isinstance(row, dict) and _node_type(row) == "root":
                    return row
            if rows and isinstance(rows[0], dict):
                return {"id": "root", "nodeType": "root", "children": rows}
    except Exception:
        logger.debug("[context-artifact] PACT node query failed; falling back to materialize: %s", path, exc_info=True)

    try:
        from pactree.file import materialize

        loaded = materialize(path)
        return loaded if isinstance(loaded, dict) else None
    except Exception as exc:
        if is_pact_integrity_error(exc):
            logger.warning(
                "[context-artifact] invalid PACT file skipped for UI projection: %s error=%s",
                path,
                exc,
            )
        else:
            logger.exception("[context-artifact] failed to materialize PACT file: %s", path)
        raise


def _read_pact_projection_artifact(
    path: Path | None,
    head: dict[str, Any],
) -> dict[str, Any] | None:
    """Read the native projection envelope for a canonical `.pact` file."""

    if path is None or path.suffix != ".pact":
        return None
    pact_ref = head.get("pact_ref") if isinstance(head.get("pact_ref"), dict) else {}
    branch_id = pact_ref.get("branch_id") or head.get("branch_id")
    revision = pact_ref.get("revision")
    try:
        from pactree.file import projection

        loaded = projection(
            path,
            branch_id=str(branch_id) if branch_id else None,
            revision=int(revision) if revision is not None else None,
            blob_inline_limit=4096,
        )
    except Exception:
        logger.exception("[context-artifact] failed to read PACT projection: %s", path)
        return None
    return loaded if isinstance(loaded, dict) else None


def _scaffolds_from_component_projection(projection: Any) -> list[dict[str, Any]]:
    """Project PACT component records into Lens scaffold panel data.

    Component transactions are the authority. This only shapes the current
    component projection for UI panels; it does not persist or repair state.
    """

    if not isinstance(projection, dict):
        return []
    components = projection.get("components")
    if not isinstance(components, list):
        return []
    scaffolds: list[dict[str, Any]] = []
    for component in components:
        if not isinstance(component, dict):
            continue
        kind = str(component.get("kind") or "")
        if not kind.startswith("scaffold:"):
            continue
        component_id = str(component.get("component_id") or "").strip()
        scaffold_type = kind.split(":", 1)[1].strip() or "scaffold"
        state = component.get("state")
        if not isinstance(state, dict):
            state = {}
        projection_payload = component.get("projection")
        summary = ""
        if isinstance(projection_payload, dict):
            content = projection_payload.get("content")
            if isinstance(content, str):
                summary = content.strip().splitlines()[0][:160] if content.strip() else ""
        scaffolds.append(
            {
                "id": component_id or scaffold_type,
                "type": scaffold_type,
                "coord": component_id or scaffold_type,
                "summary": summary or scaffold_type,
                "state": state,
                "component": {
                    "kind": kind,
                    "revision": component.get("revision"),
                    "lifecycle": component.get("lifecycle"),
                    "sizes": component.get("sizes"),
                    "current_state_ref": component.get("current_state_ref"),
                    "current_projection_ref": component.get("current_projection_ref"),
                },
            }
        )
    scaffolds.sort(key=lambda item: (str(item.get("type") or ""), str(item.get("id") or "")))
    return scaffolds


def _scaffolds_from_lens_surfaces(surfaces: Any) -> list[dict[str, Any]]:
    """Adapt Lens surface rows into the existing panel shape."""

    if not isinstance(surfaces, list):
        return []
    scaffolds: list[dict[str, Any]] = []
    for surface in surfaces:
        if not isinstance(surface, dict):
            continue
        kind = str(surface.get("kind") or "")
        if not kind.startswith("scaffold:"):
            continue
        component = surface.get("component") if isinstance(surface.get("component"), dict) else {}
        state = surface.get("state") if isinstance(surface.get("state"), dict) else {}
        projection = surface.get("projection") if isinstance(surface.get("projection"), dict) else {}
        surface_id = str(surface.get("id") or component.get("component_id") or "")
        scaffold_type = kind.split(":", 1)[1].strip() or "scaffold"
        summary = str(surface.get("title") or "").strip()
        if not summary:
            content = projection.get("content")
            summary = content.strip().splitlines()[0][:160] if isinstance(content, str) and content.strip() else scaffold_type
        scaffolds.append(
            {
                "id": surface_id or scaffold_type,
                "type": scaffold_type,
                "coord": surface_id or scaffold_type,
                "summary": summary,
                "state": state,
                "component": component,
            }
        )
    scaffolds.sort(key=lambda item: (str(item.get("type") or ""), str(item.get("id") or "")))
    return scaffolds


def _overseer_from_component_projection(projection: Any) -> dict[str, Any] | None:
    """Return the PACT-owned Overseer component projection, if present."""

    if not isinstance(projection, dict):
        return None
    components = projection.get("components")
    if not isinstance(components, list):
        return None
    overseers: list[dict[str, Any]] = []
    for component in components:
        if not isinstance(component, dict):
            continue
        if str(component.get("kind") or "") != "auxiliary:overseer":
            continue
        projected = component.get("projection")
        state = component.get("state")
        record = {
            "component_id": component.get("component_id"),
            "kind": component.get("kind"),
            "owner": component.get("owner"),
            "revision": component.get("revision"),
            "lifecycle": component.get("lifecycle"),
            "state": state if isinstance(state, dict) else {},
            "projection": projected if isinstance(projected, dict) else {},
            "sizes": component.get("sizes"),
        }
        overseers.append(record)
    if not overseers:
        return None
    overseers.sort(key=lambda item: int(item.get("revision") or 0), reverse=True)
    latest = overseers[0]
    return {
        "schema": "egregore.pact.auxiliary_projection.v1",
        "source": "component_projection",
        "auxiliary_kind": "overseer",
        "component": latest,
        "components": overseers,
        "events": (latest.get("projection") or {}).get("events")
        if isinstance(latest.get("projection"), dict)
        else [],
        "latest": (latest.get("projection") or {}).get("latest")
        if isinstance(latest.get("projection"), dict)
        else None,
    }


def _transaction_trace_candidates(
    session_id: str,
    sessions_root: Path,
    meta: dict[str, Any],
) -> list[Path]:
    session_dir = sessions_root / session_id
    candidates: list[Path | None] = [
        _resolve_sidecar_path(session_dir, meta.get("traces_path")),
        _resolve_sidecar_path(session_dir, meta.get("transaction_traces_path")),
        session_dir / "traces.jsonl",
    ]
    for key in (
        session_id,
        str(meta.get("history_id") or ""),
        str(meta.get("agent_id") or ""),
    ):
        if not key:
            continue
        for egregore_sessions in egregore_session_roots():
            candidates.extend(
                [
                    egregore_sessions / key / "traces.jsonl",
                    egregore_sessions / key / "pact" / "traces.jsonl",
                ]
            )
    return [path for path in _dedupe(candidates) if path.exists()]


def read_transaction_trace_rows(
    session_id: str | None,
    *,
    sessions_root: Path,
    meta: dict[str, Any] | None = None,
    limit: int = 200,
) -> tuple[list[dict[str, Any]], Path | None]:
    if not session_id:
        return [], None
    resolved_meta = meta if meta is not None else _read_session_meta(sessions_root, session_id)
    for path in _transaction_trace_candidates(session_id, sessions_root, resolved_meta):
        rows: list[dict[str, Any]] = []
        try:
            with path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    stripped = line.strip()
                    if not stripped:
                        continue
                    row = json.loads(stripped)
                    if isinstance(row, dict):
                        rows.append(row)
        except Exception:
            logger.exception("[context-artifact] failed to read transaction traces: %s", path)
            continue
        if limit > 0 and len(rows) > limit:
            rows = rows[-limit:]
        return rows, path
    return [], None


def _resolve_snapshot_path(
    session_id: str,
    sessions_root: Path,
    selector: int | str,
) -> tuple[Path | None, str, list[str]]:
    warnings: list[str] = []
    meta = _read_session_meta(sessions_root, session_id)
    selector_key = str(selector or "current")

    if selector_key in {"current", "live", "now"}:
        trace_head, trace_head_path = _read_trace_head(session_id, sessions_root, meta)
        if trace_head:
            return trace_head_path, "trace_head", warnings

    warnings.append(
        "Historical recursive snapshot artifacts are disabled; use transaction traces."
    )
    return None, "missing_artifact", warnings


def _materialize_pact_store(pact_store: Any) -> dict[str, Any] | None:
    if not isinstance(pact_store, dict):
        return None
    schema = str(pact_store.get("schema") or "")
    if schema == "egregore.pact.store.projection.v1" or "base" not in pact_store:
        return None
    try:
        from pactree.store import materialize_pact_store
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


def _turn_depth(node: dict[str, Any]) -> int:
    try:
        return int(node.get("pact_depth") or node.get("depth") or 0)
    except Exception:
        return 0


def _turn_created_ns(node: dict[str, Any]) -> int:
    try:
        return int(node.get("created_at_ns") or 0)
    except Exception:
        return 0


def _message_turn_order_key(node: dict[str, Any]) -> tuple[int, int, int]:
    """Chronological display order for PACT d-depth message turns.

    In PACT, positive depths are the historical context window where larger
    depth is older (`dN ... d2 d1`) and `d0` is the present/active turn. The UI
    transcript should therefore render positive depths descending, with `d0`
    last. Timestamp is only a tie-breaker for malformed artifacts.
    """

    depth = _turn_depth(node)
    created = _turn_created_ns(node)
    if depth > 0:
        return (0, -depth, created)
    if depth == 0:
        return (1, 0, created)
    return (2, depth, created)


def _message_turn_ids_from_projection(projection: Any) -> list[str]:
    if not isinstance(projection, dict):
        return []
    nodes = projection.get("nodes")
    if not isinstance(nodes, dict):
        return []
    turns: list[tuple[tuple[int, int, int], str]] = []
    for node_id, node in nodes.items():
        if not isinstance(node, dict) or str(node.get("componentType") or node.get("nodeType") or "") != "message_turn":
            continue
        turn_id = str(node.get("id") or node_id)
        if turn_id:
            turns.append((_message_turn_order_key(node), turn_id))
    turns.sort(key=lambda item: item[0])
    return [turn_id for _key, turn_id in turns]


def _node_type(node: dict[str, Any]) -> str:
    return str(node.get("componentType") or node.get("nodeType") or node.get("type") or "")


def _find_active_message_turn(node: dict[str, Any]) -> dict[str, Any] | None:
    if _node_type(node) in {"^ah", "active_message"}:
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
    ordered = sorted(historical, key=_message_turn_order_key)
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


def _is_reasoning_node(node: dict[str, Any]) -> bool:
    node_type = _node_type(node)
    if node_type in {"reasoning_content", "reasoning"}:
        return True
    metadata = node.get("metadata")
    if isinstance(metadata, dict):
        kind = str(metadata.get("kind") or metadata.get("type") or "")
        return kind in {"reasoning_content", "reasoning"}
    return False


def _reasoning_visibility(node: dict[str, Any]) -> str:
    for container_key in ("attrs", "metadata"):
        container = node.get(container_key)
        if isinstance(container, dict):
            value = container.get("visibility")
            if isinstance(value, str) and value:
                return value
    value = node.get("visibility")
    return str(value) if value else "displayable"


def _render_reasoning_node(node: dict[str, Any]) -> tuple[str, str] | None:
    if not _is_reasoning_node(node):
        return None
    visibility = _reasoning_visibility(node)
    if visibility == "opaque":
        return "opaque", "provider_reasoning_opaque"
    content = node.get("content")
    if isinstance(content, str) and content.strip():
        return content, "provider_reasoning"
    return None


def _reasoning_nodes(turn: dict[str, Any]) -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = []

    def visit(node: Any) -> None:
        if not isinstance(node, dict):
            return
        if _is_tool_or_scaffold_node(node):
            return
        if node is not turn and _is_reasoning_node(node):
            nodes.append(node)
            return
        for child in node.get("children", []) or []:
            visit(child)

    visit(turn)
    return nodes


def _is_worker_visible_xml_node(node: dict[str, Any]) -> bool:
    node_type = _node_type(node)
    if node_type in {"internal_thought", "internal_thoughts"}:
        return _show_auxiliary_debug_surfaces()
    if node_type == "notification":
        return True
    metadata = node.get("metadata")
    if isinstance(metadata, dict):
        kind = str(metadata.get("kind") or metadata.get("type") or "")
        if kind in {"internal_thought", "internal_thoughts"}:
            return _show_auxiliary_debug_surfaces()
        if kind == "notification":
            return True
    return False


def _extract_node_text(node: Any) -> str:
    if not isinstance(node, dict):
        return ""
    if _is_tool_or_scaffold_node(node) or _is_reasoning_node(node):
        return ""
    content = node.get("content")
    if isinstance(content, str) and content:
        return content
    org = node.get("org")
    if isinstance(org, dict):
        text = org.get("text")
        if isinstance(text, str) and text:
            return text
    for child in node.get("children", []) or []:
        found = _extract_node_text(child)
        if found:
            return found
    return ""


def _wrap_internal_thought(content: str) -> str:
    stripped = content.strip()
    if _INTERNAL_THOUGHT_XML_RE.search(stripped):
        return stripped
    return "<internal_thoughts>\n" + html.escape(stripped) + "\n</internal_thoughts>"


def _wrap_notification(content: str) -> str:
    stripped = content.strip()
    if _NOTIFICATION_XML_RE.search(stripped):
        return stripped
    return "<notification>\n" + html.escape(stripped) + "\n</notification>"


def _render_worker_visible_xml_node(node: dict[str, Any]) -> tuple[str, str, str] | None:
    content = _extract_node_text(node)
    if not content.strip():
        return None
    node_type = _node_type(node)
    if node_type in {"internal_thought", "internal_thoughts"}:
        if not _show_auxiliary_debug_surfaces():
            return None
        return _wrap_internal_thought(content), "internal_thought", "internal_thoughts"
    if node_type == "notification":
        return _wrap_notification(content), "notification", "notification"
    metadata = node.get("metadata")
    kind = ""
    if isinstance(metadata, dict):
        kind = str(metadata.get("kind") or metadata.get("type") or "")
    if kind in {"internal_thought", "internal_thoughts"}:
        if not _show_auxiliary_debug_surfaces():
            return None
        return _wrap_internal_thought(content), "internal_thought", "internal_thoughts"
    if kind == "notification":
        return _wrap_notification(content), "notification", "notification"
    return None


def _worker_visible_xml_nodes(turn: dict[str, Any]) -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = []

    def visit(node: Any) -> None:
        if not isinstance(node, dict):
            return
        if _is_tool_or_scaffold_node(node):
            return
        if node is not turn and _is_worker_visible_xml_node(node):
            nodes.append(node)
            return
        for child in node.get("children", []) or []:
            visit(child)

    visit(turn)
    return nodes


def _extract_turn_text(turn: dict[str, Any]) -> str:
    def visit(node: Any) -> str:
        if not isinstance(node, dict):
            return ""
        if (
            _is_tool_or_scaffold_node(node)
            or _is_reasoning_node(node)
            or (node is not turn and _is_worker_visible_xml_node(node))
        ):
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


def _is_tool_call_placeholder_text(text: str) -> bool:
    return bool(_TOOL_CALL_PLACEHOLDER_RE.match(text.strip()))


def _node_projection_metadata(
    node: dict[str, Any],
    *,
    fallback: dict[str, Any] | None = None,
) -> dict[str, Any]:
    metadata: dict[str, Any] = {}
    if isinstance(fallback, dict):
        metadata.update(fallback)
    raw_metadata = node.get("metadata")
    if isinstance(raw_metadata, dict):
        metadata.update(raw_metadata)
    surface = node.get("surface")
    if isinstance(surface, dict):
        for key in (
            "display_ref",
            "pending_ref",
            "provider_response_id",
            "turn_id",
            "channel",
        ):
            value = surface.get(key)
            if value is not None:
                metadata[key] = value
    attrs = node.get("attrs")
    if isinstance(attrs, dict):
        for key in (
            "display_ref",
            "pending_ref",
            "provider_response_id",
            "turn_id",
            "channel",
        ):
            value = attrs.get(key)
            if value is not None:
                metadata[key] = value
    return metadata


def _messages_from_pact(pact_tree: Any) -> list[dict[str, Any]]:
    now = int(time.time() * 1000)
    messages: list[dict[str, Any]] = []
    for index, turn in enumerate(_message_turns_from_pact(pact_tree)):
        role = str(turn.get("role") or "").lower()
        if role not in {"user", "assistant"}:
            continue
        text = _extract_turn_text(turn)
        metadata = _node_projection_metadata(turn)
        base_timestamp = _node_created_ms(turn, now + index)
        for reasoning_index, node in enumerate(_reasoning_nodes(turn)):
            rendered = _render_reasoning_node(node)
            if rendered is None:
                continue
            reasoning_content, render_kind = rendered
            node_metadata = _node_projection_metadata(node, fallback=metadata)
            messages.append(
                {
                    "id": str(
                        node.get("id")
                        or f"{turn.get('id') or f'turn-{index}'}-reasoning-{reasoning_index}"
                    ),
                    "role": "assistant",
                    "content": reasoning_content,
                    "timestamp": _node_created_ms(node, base_timestamp + reasoning_index + 1),
                    "metadata": node_metadata if isinstance(node_metadata, dict) else {},
                    "render_kind": render_kind,
                    "xml_kind": "none",
                }
            )
        if text and not _is_tool_call_placeholder_text(text):
            messages.append(
                {
                    "id": str(turn.get("id") or f"turn-{index}"),
                    "role": role,
                    "content": text,
                    "timestamp": base_timestamp,
                    "metadata": metadata if isinstance(metadata, dict) else {},
                }
            )
        for xml_index, node in enumerate(_worker_visible_xml_nodes(turn)):
            rendered = _render_worker_visible_xml_node(node)
            if rendered is None:
                continue
            xml_content, render_kind, xml_kind = rendered
            node_metadata = _node_projection_metadata(node, fallback=metadata)
            messages.append(
                {
                    "id": str(
                        node.get("id")
                        or f"{turn.get('id') or f'turn-{index}'}-xml-{xml_index}"
                    ),
                    "role": "assistant",
                    "content": xml_content,
                    "timestamp": _node_created_ms(node, base_timestamp + xml_index + 1),
                    "metadata": node_metadata if isinstance(node_metadata, dict) else {},
                    "chat_kind": "worker_chat",
                    "render_kind": render_kind,
                    "xml_kind": xml_kind,
                }
            )
    return messages


def _turn_has_visible_message(turn: dict[str, Any]) -> bool:
    role = str(turn.get("role") or "").lower()
    if role not in {"user", "assistant"}:
        return False
    text = _extract_turn_text(turn)
    if text and not _is_tool_call_placeholder_text(text):
        return True
    if any(_render_reasoning_node(node) is not None for node in _reasoning_nodes(turn)):
        return True
    return any(_render_worker_visible_xml_node(node) is not None for node in _worker_visible_xml_nodes(turn))


def _visible_anchor_counts_by_turn(
    pact_tree: Any,
) -> tuple[dict[str, tuple[int, str | None]], dict[str, tuple[int, str | None]]]:
    """Map raw PACT turns to visible chat-message anchors.

    PACT can contain tool-only message turns that the chat message projection
    intentionally hides. Tool rows must anchor to the visible transcript index,
    not the raw PACT turn index, or the UI clamps many historical calls into one
    giant group.
    """
    before: dict[str, tuple[int, str | None]] = {}
    after: dict[str, tuple[int, str | None]] = {}
    visible_count = 0
    last_visible_id: str | None = None
    now = int(time.time() * 1000)

    for index, turn in enumerate(_message_turns_from_pact(pact_tree)):
        turn_id = str(turn.get("id") or f"turn-{index}")
        before[turn_id] = (visible_count, last_visible_id)
        role = str(turn.get("role") or "").lower()
        if role in {"user", "assistant"}:
            text = _extract_turn_text(turn)
            base_timestamp = _node_created_ms(turn, now + index)
            for reasoning_index, node in enumerate(_reasoning_nodes(turn)):
                rendered = _render_reasoning_node(node)
                if rendered is None:
                    continue
                visible_count += 1
                last_visible_id = str(
                    node.get("id")
                    or f"{turn_id}-reasoning-{reasoning_index}"
                )
                _node_created_ms(node, base_timestamp + reasoning_index + 1)
            if text and not _is_tool_call_placeholder_text(text):
                visible_count += 1
                last_visible_id = str(turn.get("id") or f"turn-{index}")
            for xml_index, node in enumerate(_worker_visible_xml_nodes(turn)):
                rendered = _render_worker_visible_xml_node(node)
                if rendered is None:
                    continue
                visible_count += 1
                last_visible_id = str(
                    node.get("id")
                    or f"{turn.get('id') or f'turn-{index}'}-xml-{xml_index}"
                )
                # Keep timestamp fallback behavior aligned with _messages_from_pact.
                _node_created_ms(node, base_timestamp + xml_index + 1)
        after[turn_id] = (visible_count, last_visible_id)
    return before, after


def _node_created_ms(node: dict[str, Any], fallback: int) -> int:
    try:
        ns = int(node.get("created_at_ns") or 0)
    except Exception:
        ns = 0
    return ns // 1_000_000 if ns > 0 else fallback


def _node_content_json(node: dict[str, Any]) -> dict[str, Any]:
    content = node.get("content")
    if not isinstance(content, str) or not content.strip():
        return {}
    try:
        loaded = json.loads(content)
    except Exception:
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _tool_call_id_from_node(node: dict[str, Any]) -> str:
    direct = str(node.get("tool_call_id") or "").strip()
    if direct:
        return direct
    attrs = node.get("attrs")
    if isinstance(attrs, dict):
        direct = str(attrs.get("tool_call_id") or "").strip()
        if direct:
            return direct
    tags = node.get("tags")
    if isinstance(tags, str):
        for tag in tags.split(","):
            tag = tag.strip()
            if tag.startswith("tool_id:"):
                return tag.split(":", 1)[1].strip()
    return str(node.get("id") or "").strip()


def _tool_result_payload(result_node: dict[str, Any] | None) -> Any:
    if result_node is None:
        return None
    if "content" in result_node:
        return result_node.get("content")
    if "result" in result_node:
        return result_node.get("result")
    return result_node


def _tool_name_from_pact_node(
    node: dict[str, Any],
    params: dict[str, Any],
    result_node: dict[str, Any] | None,
) -> str:
    attrs = node.get("attrs")
    attrs = attrs if isinstance(attrs, dict) else {}
    for value in (
        node.get("tool_name"),
        node.get("operation_name"),
        node.get("scaffold_type"),
        attrs.get("tool_name"),
        attrs.get("operation_name"),
        attrs.get("scaffold_type"),
        params.get("tool_name"),
        params.get("operation_name"),
        params.get("scaffold_type"),
    ):
        if isinstance(value, str) and value.strip():
            return value.strip()

    result_text = _tool_result_payload(result_node)
    if isinstance(result_text, str):
        match = re.search(r'tool_name="([^"]+)"', result_text)
        if match:
            return match.group(1).strip()
        match = re.match(r"\s*([A-Za-z_][\w.-]*)\s+(?:succeeded|failed)\b", result_text)
        if match:
            return match.group(1).strip()

    if "command" in params:
        return "shell_execute"
    if "path" in params:
        return "file_manager"
    return "tool"


def tool_calls_from_pact(
    pact_tree: Any,
    *,
    row_source: str = "pact",
) -> list[dict[str, Any]]:
    """Project PACT tool/scaffold nodes into chat-renderable ToolCall rows.

    PACT is the canonical conversation source. Message extraction deliberately
    strips tool traffic from prose; this companion projection keeps the same
    traffic as first-class rows so Lens can restore chat/tool UI from PACT
    rather than from transient frontend cache.
    """

    if not isinstance(pact_tree, dict):
        return []

    rust_rows = _rust_tool_rows_from_pact_json(pact_tree, row_source=row_source)
    if rust_rows is not None:
        return rust_rows

    now = int(time.time() * 1000)
    results_by_tool_call_id: dict[str, dict[str, Any]] = {}
    results_by_parent_id: dict[str, dict[str, Any]] = {}

    def pact_child_nodes(node: dict[str, Any]) -> list[dict[str, Any]]:
        children: list[dict[str, Any]] = []
        raw_children = node.get("children")
        if isinstance(raw_children, list):
            children.extend(child for child in raw_children if isinstance(child, dict))

        branches = node.get("branches")
        if isinstance(branches, dict):
            children.extend(branch for branch in branches.values() if isinstance(branch, dict))

        current = node.get("current")
        if isinstance(current, dict):
            children.append(current)

        nodes = node.get("nodes")
        if isinstance(nodes, dict):
            children.extend(child for child in nodes.values() if isinstance(child, dict))

        return children

    def collect_results(node: Any) -> None:
        if not isinstance(node, dict):
            return
        if _node_type(node) in {"tool_result", "scaffold_result"}:
            tool_call_id = _tool_call_id_from_node(node)
            if tool_call_id and tool_call_id not in results_by_tool_call_id:
                results_by_tool_call_id[tool_call_id] = node
            parent_id = str(node.get("parent_id") or "").strip()
            if parent_id and parent_id not in results_by_parent_id:
                results_by_parent_id[parent_id] = node
        for child in pact_child_nodes(node):
            collect_results(child)

    def first_result_for(call_node: dict[str, Any]) -> dict[str, Any] | None:
        for child in call_node.get("children", []) or []:
            if isinstance(child, dict) and _node_type(child) in {
                "tool_result",
                "scaffold_result",
            }:
                return child
        tool_call_id = _tool_call_id_from_node(call_node)
        if tool_call_id:
            result_node = results_by_tool_call_id.get(tool_call_id)
            if result_node is not None:
                return result_node
        node_id = str(call_node.get("id") or "").strip()
        if node_id:
            result_node = results_by_parent_id.get(node_id)
            if result_node is not None:
                return result_node
        return None

    rows: list[dict[str, Any]] = []
    seen_call_nodes: set[str] = set()

    def append_call(
        node: dict[str, Any],
        *,
        anchor_message_id: str | None,
        anchor_message_count: int | None,
    ) -> None:
        node_id = str(node.get("id") or "").strip()
        if node_id and node_id in seen_call_nodes:
            return
        if node_id:
            seen_call_nodes.add(node_id)
        index = len(rows)
        content_params = _node_content_json(node)
        raw_params = node.get("parameters")
        attrs = node.get("attrs")
        attr_params = attrs.get("parameters") if isinstance(attrs, dict) else None
        params = (
            raw_params
            if isinstance(raw_params, dict)
            else attr_params
            if isinstance(attr_params, dict)
            else content_params
        )
        result_node = first_result_for(node)
        tool_call_id = _tool_call_id_from_node(node)
        name = _tool_name_from_pact_node(node, params, result_node)
        rows.append(
            {
                "id": node_id or tool_call_id or f"pact-tool-{index}",
                "kind": "tool_call",
                "name": name,
                "params": params,
                "status": "done" if result_node is not None else "running",
                "result": _tool_result_payload(result_node),
                "timestamp": _node_created_ms(node, now + index),
                "metadata": _node_projection_metadata(node),
                "anchorMessageId": anchor_message_id,
                "anchorMessageCount": anchor_message_count,
                "toolCallId": tool_call_id or None,
                "sequence": index,
                "rowSource": row_source,
            }
        )

    def visit_for_calls(
        node: Any,
        *,
        anchor_message_id: str | None,
        anchor_message_count: int | None,
    ) -> None:
        if not isinstance(node, dict):
            return
        if _node_type(node) in {"tool_call", "scaffold_call"}:
            append_call(
                node,
                anchor_message_id=anchor_message_id,
                anchor_message_count=anchor_message_count,
            )
        for child in pact_child_nodes(node):
            visit_for_calls(
                child,
                anchor_message_id=anchor_message_id,
                anchor_message_count=anchor_message_count,
            )

    collect_results(pact_tree)
    anchor_before, anchor_after = _visible_anchor_counts_by_turn(pact_tree)
    for message_index, turn in enumerate(_message_turns_from_pact(pact_tree)):
        turn_id = str(turn.get("id") or "").strip() or None
        anchor_count, anchor_id = (
            anchor_after.get(turn_id, (None, None))
            if turn_id and _turn_has_visible_message(turn)
            else anchor_before.get(turn_id or "", (None, None))
        )
        visit_for_calls(
            turn,
            anchor_message_id=anchor_id,
            anchor_message_count=anchor_count,
        )
    visit_for_calls(pact_tree, anchor_message_id=None, anchor_message_count=None)
    rows.sort(key=lambda row: (int(row.get("timestamp") or 0), int(row.get("sequence") or 0)))
    rows = _drop_shadow_file_manager_rows(rows)
    rows = _drop_shadow_generic_tool_rows(rows)
    for index, row in enumerate(rows):
        row["sequence"] = index
    return rows


def _drop_shadow_file_manager_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Hide generic file_manager scaffold rows when a specific operation row exists.

    Older PACT branches can contain a structural ``file_manager`` scaffold call
    beside the actual ``file_manager_read``/``file_manager_close`` tool call.
    The structural row has no paired result and renders as a phantom Running or
    Error row. Keep it only when there is no specific file-manager operation for
    the same path.
    """

    specific_paths: list[str] = []
    for row in rows:
        name = str(row.get("name") or "")
        if name == "file_manager" or not name.startswith("file_manager"):
            continue
        params = row.get("params")
        path = _path_from_tool_params(params if isinstance(params, dict) else {})
        if path:
            specific_paths.append(path)

    if not specific_paths:
        return rows

    filtered: list[dict[str, Any]] = []
    for row in rows:
        if str(row.get("name") or "") != "file_manager":
            filtered.append(row)
            continue
        params = row.get("params")
        path = _path_from_tool_params(params if isinstance(params, dict) else {})
        if path and any(_paths_refer_to_same_file(path, specific) for specific in specific_paths):
            continue
        filtered.append(row)
    return filtered


def _drop_shadow_generic_tool_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Hide structural ``tool`` rows duplicated by a concrete tool row.

    Some PACT projections contain both the provider/tool-call node, which only
    knows its type as ``tool``, and the concrete scaffold/tool operation node,
    such as ``internal_notes_append``. The structural row has the same request
    payload and usually no paired result, so it renders as a phantom Running row
    underneath the completed concrete operation. Keep generic rows only when no
    concrete row with the same params exists.
    """

    concrete_param_signatures = {
        _tool_params_signature(row.get("params"))
        for row in rows
        if str(row.get("name") or "") != "tool"
    }
    concrete_param_signatures.discard("")
    if not concrete_param_signatures:
        return rows

    filtered: list[dict[str, Any]] = []
    for row in rows:
        if str(row.get("name") or "") != "tool":
            filtered.append(row)
            continue
        signature = _tool_params_signature(row.get("params"))
        if signature and signature in concrete_param_signatures:
            continue
        filtered.append(row)
    return filtered


def _tool_params_signature(params: Any) -> str:
    if not isinstance(params, dict) or not params:
        return ""
    try:
        return json.dumps(params, sort_keys=True, separators=(",", ":"), default=str)
    except Exception:
        return str(sorted((str(k), str(v)) for k, v in params.items()))


def _path_from_tool_params(params: dict[str, Any]) -> str:
    for key in ("path", "file", "target", "target_path"):
        value = params.get(key)
        if isinstance(value, str) and value.strip():
            return _normalise_tool_path(value)
    return ""


def _normalise_tool_path(path: str) -> str:
    return path.strip().replace("\\", "/").rstrip("/")


def _paths_refer_to_same_file(left: str, right: str) -> bool:
    left = _normalise_tool_path(left)
    right = _normalise_tool_path(right)
    if not left or not right:
        return False
    if left == right:
        return True
    return left.endswith(f"/{right}") or right.endswith(f"/{left}")


def _message_turn_first_seen_from_projection(projection: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(projection, dict):
        return {}
    nodes = projection.get("nodes")
    first_seen = projection.get("first_seen")
    if not isinstance(nodes, dict) or not isinstance(first_seen, dict):
        return {}

    index: dict[str, dict[str, Any]] = {}
    for node_id, node in nodes.items():
        if not isinstance(node, dict) or str(node.get("componentType") or node.get("nodeType") or "") != "message_turn":
            continue
        turn_id = str(node.get("id") or node_id)
        if not turn_id:
            continue
        revision = first_seen.get(turn_id)
        index[turn_id] = {
            "message_turn_id": turn_id,
            "role": node.get("role") if node.get("role") in {"user", "assistant"} else None,
            "depth": node.get("pact_depth") or node.get("depth"),
            "cycle": node.get("attrs", {}).get("cycle") if isinstance(node.get("attrs"), dict) else None,
            "first_seen_revision": revision,
            "first_seen_snapshot": None,
            "first_seen_snapshot_index": None,
            "first_seen_position": None,
            "timestamp": node.get("attrs", {}).get("created_at_iso") if isinstance(node.get("attrs"), dict) else None,
            "parent_id": node.get("parent_id"),
        }
    return index


def _trace_row_has_rewindable_pact_ref(row: dict[str, Any]) -> bool:
    """Whether a transaction row can materialize a PACT state for rewind."""
    candidates = [
        (row.get("commit") or {}).get("pact_ref") if isinstance(row.get("commit"), dict) else None,
        row.get("final_pact_ref"),
        row.get("post_response_ref"),
        row.get("post_response_pact_ref"),
        row.get("post_request_alteration_ref"),
        row.get("mutation_pact_ref"),
        row.get("post_preflight_ref"),
        row.get("post_preflight_pact_ref"),
        row.get("pre_request_ref"),
        row.get("pre_request_pact_ref"),
        row.get("authored_ref"),
    ]
    return any(isinstance(candidate, dict) for candidate in candidates)


def _trace_rewind_metas(session_id: str, *, sessions_root: Path) -> list[dict[str, Any]]:
    meta = _read_session_meta(sessions_root, session_id)
    rows, _path = read_transaction_trace_rows(
        session_id,
        sessions_root=sessions_root,
        meta=meta,
        limit=0,
    )
    out: list[dict[str, Any]] = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        if not _trace_row_has_rewindable_pact_ref(row):
            continue
        events = row.get("events")
        trigger = ""
        if isinstance(events, list) and events:
            trigger = str(events[0])
        out.append(
            {
                "index": index,
                "id": str(row.get("trace_id") or f"trace_{index}"),
                "message_cycle": int(row.get("turn_index") or 0),
                "trigger": trigger or str(row.get("phase") or ""),
                "turn_id": str(row.get("turn_id") or f"turn_{row.get('turn_index') or 0}"),
                "timestamp": row.get("created_at"),
                "provider_name": row.get("provider"),
            }
        )
    return out


def list_rewind_snapshots_from_artifacts(
    session_id: str | None,
    *,
    sessions_root: Path,
) -> list[dict[str, Any]]:
    if not session_id:
        return []
    return _trace_rewind_metas(session_id, sessions_root=sessions_root)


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


_REQUEST_METRIC_KEYS = (
    "request_body_bytes",
    "request_body_chars",
    "request_visible_chars",
    "request_tokens_estimate",
    "request_message_count",
    "request_message_metrics",
    "model",
    "provider",
)

_REQUEST_ACCOUNTING_KEYS = {
    "request_body_bytes",
    "request_body_chars",
    "request_visible_chars",
    "request_tokens_estimate",
    "request_message_count",
    "request_message_metrics",
}


def _merge_outbound_request_metrics(
    records: list[dict[str, Any]],
    meta: dict[str, Any],
) -> list[dict[str, Any]]:
    """Attach send-boundary metrics to raw/redacted request records.

    The raw request sidecar can be redacted or preview-bounded. The outbound
    HTTP counter records the actual serialized egress size in session meta, so
    Context Explorer should use that for token/char accounting while retaining
    the raw sidecar for inspection.
    """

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
        for key in _REQUEST_METRIC_KEYS:
            value = metrics.get(key)
            if value is not None and (
                key in _REQUEST_ACCOUNTING_KEYS or next_record.get(key) is None
            ):
                next_record[key] = value
        if any(metrics.get(key) is not None for key in _REQUEST_ACCOUNTING_KEYS):
            next_record["request_metric_source"] = "outbound_http_payload"
        merged.append(next_record)
    return merged


def _outbound_request_metric_records(
    meta: dict[str, Any],
    *,
    limit: int = 200,
) -> list[dict[str, Any]]:
    """Build metrics-only request rows when exact request sidecars are absent."""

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
        for key in _REQUEST_METRIC_KEYS:
            value = item.get(key)
            if value is not None:
                record[key] = value
        for key in ("at", "turn_id", "method", "host", "path", "turn_count"):
            value = item.get(key)
            if value is not None:
                record[key] = value
        records.append(record)
    return records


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
    if path is not None:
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
        else rust_tool_rows_from_pact_file(pact_path) or tool_calls_from_pact(pact_tree),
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
            "loaded": 0,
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

    birth = _message_turn_first_seen_from_projection(projection).get(target_id)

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
        "node_birth": birth,
    }
