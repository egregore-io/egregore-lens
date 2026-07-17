from __future__ import annotations

import html
import json
import logging
import re
import time
from pathlib import Path
from typing import Any

from lens.appspace import egregore_session_roots
from lens.chat_event_projection import project_chat_rows_from_projection
from lens.session_meta import SessionMetaStore

logger = logging.getLogger(__name__)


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


def _open_pact_read_handle(path: Path | str, branch_id: str | None = None) -> Any | None:
    from pactree import file as pact_file

    open_handle = getattr(pact_file, "open_handle", None)
    if not callable(open_handle):
        return None
    if branch_id is None:
        return open_handle(Path(path))
    try:
        return open_handle(Path(path), branch_id)
    except TypeError:
        # Older pactree builds open head-branch handles only (no branch_id
        # parameter); fall back rather than failing the read entirely.
        logger.debug(
            "[context-artifact] pactree open_handle lacks branch_id support; opening head branch: %s",
            path,
        )
        return open_handle(Path(path))


def _close_pact_read_handle(handle: Any) -> None:
    close = getattr(handle, "close", None)
    if not callable(close):
        return
    try:
        close()
    except Exception:
        logger.debug("[context-artifact] failed to close Pact read handle", exc_info=True)


def _read_handle_capabilities(handle: Any) -> set[str]:
    info = getattr(handle, "info", None)
    if not callable(info):
        return set()
    try:
        raw = info()
    except Exception:
        logger.debug("[context-artifact] failed to read Pact handle capabilities", exc_info=True)
        return set()
    capabilities = raw.get("capabilities") if isinstance(raw, dict) else None
    if not isinstance(capabilities, list):
        return set()
    return {str(capability) for capability in capabilities if isinstance(capability, str)}


def _open_read_handle(
    path: Path | str,
    *,
    require: str | None = None,
    branch_id: str | None = None,
) -> Any | None:
    try:
        handle = _open_pact_read_handle(path, branch_id)
    except Exception:
        logger.debug("[context-artifact] failed to open Pact read handle: %s", path, exc_info=True)
        return None
    if handle is None:
        return None
    if require and not callable(getattr(handle, require, None)):
        _close_pact_read_handle(handle)
        return None
    capabilities = _read_handle_capabilities(handle)
    if require and capabilities and require not in capabilities:
        _close_pact_read_handle(handle)
        return None
    return handle


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _trace_rows_from_pact_file(
    path: Path | str,
    *,
    handle: Any | None = None,
) -> list[dict[str, Any]]:
    opened_here = handle is None
    if handle is None:
        handle = _open_read_handle(path, require="traces")
    if handle is not None:
        try:
            rows = handle.traces()
        except Exception:
            logger.debug("[context-artifact] failed to read Pact trace rows: %s", path, exc_info=True)
            return []
        finally:
            if opened_here:
                _close_pact_read_handle(handle)
        return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []
    return []


def _pact_node_by_id(
    path: Path | str,
    node_id: str,
    *,
    handle: Any | None = None,
) -> dict[str, Any] | None:
    if not node_id:
        return None
    opened_here = handle is None
    if handle is None:
        handle = _open_read_handle(path, require="component")
    if handle is not None:
        try:
            node = handle.component(node_id)
        except Exception:
            logger.debug("[context-artifact] failed to read Pact component %s: %s", node_id, path, exc_info=True)
            return None
        finally:
            if opened_here:
                _close_pact_read_handle(handle)
        return node if isinstance(node, dict) else None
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
                node_id = str(ref.get("node_id") or ref.get("component_id") or "").strip()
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


def _content_from_pact_node(
    path: Path | str,
    node: dict[str, Any],
    *,
    handle: Any | None = None,
) -> Any:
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
    opened_here = handle is None
    if handle is None:
        handle = _open_read_handle(path, require="content_payload")
    if handle is not None:
        try:
            payload = handle.content_payload(str(content_id))
        except Exception:
            logger.debug(
                "[context-artifact] failed to read Pact content payload %s: %s",
                content_id,
                path,
                exc_info=True,
            )
            return content_ref.get("preview") if isinstance(content_ref, dict) else None
        finally:
            if opened_here:
                _close_pact_read_handle(handle)
        if isinstance(payload, dict) and "text" in payload:
            return payload.get("text")
        return payload
    return content_ref.get("preview") if isinstance(content_ref, dict) else None


def _tool_trace_row_from_pair(
    *,
    pact_path: Path | str,
    handle: Any | None,
    tool_call_id: str,
    call_node: dict[str, Any] | None,
    result_node: dict[str, Any] | None,
    index: int,
    row_source: str,
) -> dict[str, Any]:
    source_node = call_node or result_node or {}
    result_content = (
        _content_from_pact_node(pact_path, result_node or {}, handle=handle)
        if result_node
        else None
    )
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

    handle = _open_read_handle(path)
    try:
        trace_rows = _trace_rows_from_pact_file(path, handle=handle)
        if not trace_rows:
            return []
        calls_by_tool_id: dict[str, dict[str, Any]] = {}
        results_by_tool_id: dict[str, dict[str, Any]] = {}

        for node_id in _trace_produced_node_ids(trace_rows):
            node = _pact_node_by_id(path, node_id, handle=handle)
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
                    handle=handle,
                    tool_call_id=tool_call_id,
                    call_node=calls_by_tool_id.get(tool_call_id),
                    result_node=results_by_tool_id.get(tool_call_id),
                    index=index,
                    row_source=row_source,
                )
            )
        return rows
    finally:
        if handle is not None:
            _close_pact_read_handle(handle)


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
    agent_id: str | None = None,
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

    loaded = _python_lens_ui_projection_from_file(
        pact_path,
        session_id=session_id,
        branch_id=agent_id,
        row_source=row_source,
        trace_head=trace_head,
    )
    loaded = _attach_pact_media_refs_to_projection(loaded, pact_path)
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


def _attach_pact_media_refs_to_projection(
    loaded: dict[str, Any],
    pact_path: Path,
) -> dict[str, Any]:
    chat_rows = loaded.get("chat_rows")
    if not isinstance(chat_rows, list) or not chat_rows:
        return loaded
    try:
        pact_tree = _read_pact_artifact(pact_path)
    except Exception as exc:
        if not is_pact_integrity_error(exc):
            logger.debug(
                "[lens-projection] failed to augment chat rows with PACT media refs path=%s",
                pact_path,
                exc_info=True,
            )
        return loaded
    augmented = attach_pact_media_refs_to_messages(chat_rows, pact_tree)
    if augmented == chat_rows:
        return loaded
    return {**loaded, "chat_rows": augmented}


def _component_records_from_branch(branch: Any) -> list[dict[str, Any]]:
    if not isinstance(branch, dict):
        return []
    raw_components = branch.get("components")
    records: list[dict[str, Any]] = []
    if isinstance(raw_components, dict):
        for component_id, component in raw_components.items():
            if not isinstance(component, dict):
                continue
            record = dict(component)
            record.setdefault("id", str(component_id))
            record.setdefault("component_id", str(component_id))
            records.append(record)
    elif isinstance(raw_components, list):
        for component in raw_components:
            if not isinstance(component, dict):
                continue
            record = dict(component)
            component_id = str(record.get("component_id") or record.get("id") or "").strip()
            if component_id:
                record.setdefault("component_id", component_id)
            records.append(record)
    return records


def _component_projection_from_handle_project(project: Any) -> dict[str, Any] | None:
    if not isinstance(project, dict):
        return None
    branch = project.get("branch")
    if not isinstance(branch, dict):
        return None
    records = _component_records_from_branch(branch)
    if not records:
        return None
    first_seen = branch.get("first_seen")
    if not isinstance(first_seen, dict):
        tree = branch.get("tree") if isinstance(branch.get("tree"), dict) else {}
        first_seen = tree.get("first_seen") if isinstance(tree.get("first_seen"), dict) else {}
    nodes: dict[str, dict[str, Any]] = {}
    for record in records:
        component_id = str(record.get("id") or record.get("component_id") or "").strip()
        if component_id:
            nodes[component_id] = record

    def visit_tree(node: Any) -> None:
        if not isinstance(node, dict):
            return
        node_id = str(node.get("id") or node.get("component_id") or "").strip()
        if node_id:
            nodes.setdefault(node_id, node)
        for child in node.get("children") or []:
            visit_tree(child)

    tree = branch.get("tree") if isinstance(branch.get("tree"), dict) else {}
    if isinstance(tree.get("root"), dict):
        visit_tree(tree.get("root"))
    else:
        visit_tree(tree)
    return {
        "components": records,
        "nodes": nodes,
        "first_seen": first_seen,
    }


def _child_ids_for_component(
    component: dict[str, Any],
    *,
    children_by_parent: dict[str, list[dict[str, Any]]],
) -> list[str]:
    raw_child_ids = component.get("child_ids")
    if isinstance(raw_child_ids, list):
        return [str(child_id) for child_id in raw_child_ids if str(child_id or "").strip()]
    component_id = str(component.get("id") or component.get("component_id") or "")
    children = children_by_parent.get(component_id, [])
    children.sort(
        key=lambda child: (
            int(child.get("offset") or 0),
            int(child.get("creation_index") or 0),
            str(child.get("id") or child.get("component_id") or ""),
        )
    )
    return [str(child.get("id") or child.get("component_id") or "") for child in children]


def _pact_tree_from_handle_project(project: Any) -> dict[str, Any] | None:
    if not isinstance(project, dict):
        return None
    branch = project.get("branch")
    if not isinstance(branch, dict):
        return None
    records = _component_records_from_branch(branch)
    if not records:
        tree = branch.get("tree")
        return tree if isinstance(tree, dict) and tree else None
    by_id: dict[str, dict[str, Any]] = {}
    children_by_parent: dict[str, list[dict[str, Any]]] = {}
    for record in records:
        component_id = str(record.get("id") or record.get("component_id") or "").strip()
        if not component_id:
            continue
        by_id[component_id] = record
        parent_id = str(record.get("parent_id") or "").strip()
        if parent_id:
            children_by_parent.setdefault(parent_id, []).append(record)
    tree = branch.get("tree") if isinstance(branch.get("tree"), dict) else {}
    if tree.get("id") and tree.get("componentType"):
        return tree
    root = tree.get("root") if isinstance(tree.get("root"), dict) else {}
    root_id = str(
        tree.get("root_id")
        or root.get("id")
        or next(
            (
                record.get("id") or record.get("component_id")
                for record in records
                if str(record.get("componentType") or record.get("type") or "") == "root"
            ),
            "",
        )
    ).strip()
    if not root_id or root_id not in by_id:
        return root if isinstance(root, dict) and root else None

    def build(component_id: str, seen: set[str]) -> dict[str, Any]:
        component = dict(by_id[component_id])
        if component_id in seen:
            component["children"] = []
            return component
        next_seen = {*seen, component_id}
        children: list[dict[str, Any]] = []
        for child_id in _child_ids_for_component(component, children_by_parent=children_by_parent):
            if child_id in by_id:
                children.append(build(child_id, next_seen))
        component["children"] = children
        return component

    return build(root_id, set())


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
    branch_id: str | None = None,
    row_source: str,
    trace_head: dict[str, Any],
) -> dict[str, Any]:
    """Build a Lens projection from canonical Pact when the Rust extension is absent."""

    handle = _open_read_handle(pact_path, require="project")
    handle_project = None
    try:
        if handle is not None:
            handle_project = _project_pact_handle(handle, branch_id)
    finally:
        if handle is not None:
            _close_pact_read_handle(handle)
    pact_projection = _component_projection_from_handle_project(handle_project)
    pact_tree = _pact_tree_from_handle_project(handle_project)
    if not isinstance(pact_tree, dict):
        pact_tree = _read_pact_artifact(pact_path)
    if not isinstance(pact_tree, dict):
        raise RuntimeError(f"failed to materialize canonical PACT file: {pact_path}")
    pact_ref = trace_head.get("pact_ref") if isinstance(trace_head.get("pact_ref"), dict) else {}
    projected_branch_id = str(
        (handle_project or {}).get("branch_id")
        or pact_ref.get("branch_id")
        or trace_head.get("branch_id")
        or branch_id
        or session_id
    )
    revision = (handle_project or {}).get("revision") or pact_ref.get("revision")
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
        "branch_id": projected_branch_id,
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
    agent_id: str | None = None,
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
    if str(mode or "activity_surface").strip().lower() == "activity_surface":
        if _is_pactbin2_file(pact_path):
            try:
                return _activity_window_from_message_surface(
                    session_id,
                    pact_path=pact_path,
                    agent_id=agent_id,
                    anchor_row_id=anchor_row_id,
                    anchor_seq=anchor_seq,
                    direction=direction,
                    limit=limit,
                    row_source=row_source,
                )
            except Exception as exc:
                if not _message_surface_unavailable(exc):
                    raise
                logger.warning(
                    "[pact-stream] indexed message_surface unavailable; using bounded compatibility projection path=%s error=%s",
                    pact_path,
                    exc,
                )
        # Chat consumers (ui_hydration, terminal chat state, get_messages) need
        # lens UI rows (kind=message/tool_call with hydrated payloads). The raw
        # engine stream only carries node/activity rows, so activity_surface
        # windows are built from the projection row-builder instead.
        projection = lens_ui_projection_from_artifacts(
            session_id,
            sessions_root=sessions_root,
            agent_id=agent_id,
            row_source=row_source,
        )
        rows = project_chat_rows_from_projection(
            session_id=session_id,
            messages=projection.get("chat_rows") if isinstance(projection, dict) else None,
            tool_calls=projection.get("tool_rows") if isinstance(projection, dict) else None,
        )
        logger.info(
            "[pact-stream] session=%s mode=activity_surface source=projection rows=%d elapsed_ms=%d",
            session_id,
            len(rows),
            int((time.perf_counter() - started) * 1000),
        )
        return _pact_stream_window_from_rows(
            rows,
            session_id=session_id,
            pact_path=pact_path,
            mode=mode,
            projection=projection if isinstance(projection, dict) else {},
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=limit,
        )
    try:
        handle = _open_read_handle(pact_path, require="stream", branch_id=agent_id)
        if handle is None:
            raise RuntimeError("Pact read handle stream capability unavailable")
        raw = handle.stream(
            mode=mode,
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=max(1, min(int(limit or 80), 500)),
        )
        loaded = json.loads(raw) if isinstance(raw, str) else raw
        if isinstance(loaded, dict):
            if not loaded.get("session_id"):
                loaded = {**loaded, "session_id": session_id}
            logger.info(
                "[pact-stream] session=%s mode=%s revision=%s direction=%s rows=%d elapsed_ms=%d",
                session_id,
                loaded.get("mode"),
                (loaded.get("head") or {}).get("revision") if isinstance(loaded.get("head"), dict) else None,
                loaded.get("direction"),
                len(loaded.get("rows") or []),
                int((time.perf_counter() - started) * 1000),
            )
            return loaded
        raise RuntimeError("read-handle stream returned a non-object payload")
    except Exception as exc:
        logger.warning(
            "[pact-stream] read-handle stream unavailable; returning empty stream path=%s error=%s",
            pact_path,
            exc,
        )
    finally:
        if "handle" in locals() and handle is not None:
            _close_pact_read_handle(handle)
    projection = _empty_lens_ui_projection(
        session_id,
        pact_path=pact_path,
        warning="Pact read-handle stream unavailable",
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


def _is_pactbin2_file(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            return handle.read(8) == b"PACTBIN2"
    except OSError:
        return False


def _message_surface_unavailable(exc: BaseException) -> bool:
    message = str(exc).lower()
    return (
        "message_surface" in message
        and any(token in message for token in ("unknown", "unsupported", "invalid mode"))
    )


def _activity_window_from_message_surface(
    session_id: str,
    *,
    pact_path: Path,
    agent_id: str | None,
    anchor_row_id: str | None,
    anchor_seq: int | None,
    direction: str,
    limit: int,
    row_source: str,
) -> dict[str, Any]:
    """Shape one indexed PACTBIN2 message window into Lens chat rows.

    Pactree owns turn selection/cursors and returns hydrated canonical turn
    subtrees. Lens projects only those bounded turns; it never materializes the
    complete ContextTree merely to paginate a transcript.
    """

    handle = _open_read_handle(pact_path, require="stream", branch_id=agent_id)
    if handle is None:
        raise RuntimeError("PACTBIN2 read handle stream capability unavailable")
    try:
        raw = handle.stream(
            mode="message_surface",
            anchor_row_id=anchor_row_id,
            anchor_seq=anchor_seq,
            direction=direction,
            limit=max(1, min(int(limit or 80), 500)),
        )
        page = json.loads(raw) if isinstance(raw, str) else raw
    finally:
        _close_pact_read_handle(handle)
    if not isinstance(page, dict) or page.get("schema") != "pact.stream.v1":
        raise RuntimeError("PACTBIN2 message_surface returned an unsupported stream")

    projected_rows: list[dict[str, Any]] = []
    for page_index, raw_row in enumerate(page.get("rows") or []):
        if not isinstance(raw_row, dict):
            continue
        turn = raw_row.get("payload")
        if not isinstance(turn, dict) or turn.get("componentType") != "message_turn":
            continue
        turn_tree = {
            "id": f"viewport:{turn.get('id') or page_index}",
            "componentType": "root",
            "children": [turn],
        }
        turn_rows = project_chat_rows_from_projection(
            session_id=session_id,
            messages=_messages_from_pact(turn_tree),
            tool_calls=tool_calls_from_pact(turn_tree, row_source=row_source),
        )
        turn_seq = raw_row.get("seq")
        try:
            turn_seq_int = int(turn_seq)
        except (TypeError, ValueError):
            turn_seq_int = page_index
        for local_index, row in enumerate(turn_rows, start=1):
            projected_rows.append(
                {
                    **row,
                    "seq": turn_seq_int * 1_000 + local_index,
                    "cursor": raw_row.get("cursor"),
                }
            )

    head = page.get("head") if isinstance(page.get("head"), dict) else {}
    position = (
        page.get("position") if isinstance(page.get("position"), dict) else {}
    )
    return {
        **page,
        "schema": "pact.stream.v1",
        "session_id": page.get("session_id") or session_id,
        "branch_id": page.get("branch_id") or agent_id or session_id,
        "mode": "activity_surface",
        "engine_mode": "message_surface",
        "surface": "chat",
        "head": {**head, "pact_path": str(pact_path)},
        "rows": projected_rows,
        "position": {
            **position,
            "unit": "message_turn",
        },
        "fallback_used": False,
    }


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
    return SessionMetaStore(sessions_root).read_safe(
        session_id,
        log_context="context-artifact",
    )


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
    if current_path:
        path = Path(str(current_path)).expanduser()
        if path.exists():
            return path
    # egregore-v2 sessions have no trace head artifact at all — the
    # session-bound pact file is the canonical store.
    if session_id and sessions_root is not None:
        fallback = Path(sessions_root) / str(session_id) / "pact" / "session.pact"
        if fallback.exists():
            return fallback
        if not current_path:
            return None
    if not current_path:
        raise FileNotFoundError("trace head has no canonical current_pact_path")
    raise FileNotFoundError(f"canonical PACT file does not exist: {current_path}")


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

    handle = _open_read_handle(path, require="project")
    try:
        if handle is not None:
            projected = handle.project()
            loaded = _pact_tree_from_handle_project(projected)
            if isinstance(loaded, dict):
                return loaded
    finally:
        if handle is not None:
            _close_pact_read_handle(handle)

    try:
        # pactree removed file.materialize; the materialized tree read is
        # ContextTree.from_file(...).to_pact() ({id, componentType, children}).
        from pactree import ContextTree

        loaded = ContextTree.from_file(path).to_pact()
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


def _project_pact_handle(handle: Any, branch_id: str | None = None) -> Any:
    project = getattr(handle, "project", None)
    if not callable(project):
        return None
    if branch_id:
        return project(branch_id=branch_id)
    return project()


def _read_pact_projection_artifact(
    path: Path | None,
    head: dict[str, Any],
) -> dict[str, Any] | None:
    """Read the projection envelope for a canonical `.pact` file."""

    if path is None or path.suffix != ".pact":
        return None
    pact_ref = head.get("pact_ref") if isinstance(head.get("pact_ref"), dict) else {}
    branch_id = pact_ref.get("branch_id") or head.get("branch_id")
    revision = pact_ref.get("revision")
    if revision is None:
        handle = _open_read_handle(path, require="project")
        try:
            if handle is not None:
                loaded = handle.project()
                return loaded if isinstance(loaded, dict) else None
        finally:
            if handle is not None:
                _close_pact_read_handle(handle)
    try:
        from pactree import file as pact_file

        loaded = pact_file.open(
            path,
            branch_id=str(branch_id) if branch_id else None,
            revision=int(revision) if revision is not None else None,
        )
    except Exception:
        logger.exception("[context-artifact] failed to read PACT projection: %s", path)
        return None
    return loaded if isinstance(loaded, dict) else None


def _scaffold_kind_from_component(component: dict[str, Any]) -> str:
    kind = str(component.get("kind") or "").strip()
    if kind.startswith("scaffold:"):
        return kind
    tags = component.get("tags")
    if isinstance(tags, list):
        for tag in tags:
            raw = str(tag or "").strip()
            if not raw.startswith("scaffold:"):
                continue
            parts = raw.split(":")
            if len(parts) >= 2 and parts[1].strip():
                return f"scaffold:{parts[1].strip()}"
            return "scaffold:scaffold"
    aux = component.get("aux")
    if isinstance(aux, dict) and str(aux.get("scaffold") or "").lower() == "true":
        scaffold_type = str(
            component.get("scaffold_type")
            or component.get("componentType")
            or component.get("type")
            or "scaffold"
        ).strip()
        return f"scaffold:{scaffold_type or 'scaffold'}"
    return ""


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
        kind = _scaffold_kind_from_component(component)
        if not kind:
            continue
        component_id = str(component.get("component_id") or component.get("id") or "").strip()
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


from .trace_and_snapshots import (  # noqa: E402
    attach_pact_media_refs_to_messages,
    _message_turn_first_seen_from_projection,
    _messages_from_pact,
    _node_content_json,
    _node_created_ms,
    _node_projection_metadata,
    _node_type,
    _tool_call_id_from_node,
    _tool_name_from_pact_node,
    tool_calls_from_pact,
)
