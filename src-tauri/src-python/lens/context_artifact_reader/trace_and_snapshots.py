from __future__ import annotations

import html
import json
import logging
import re
import time
from pathlib import Path
from typing import Any

from lens.appspace import egregore_session_roots

logger = logging.getLogger(__name__)
_TOOL_CALL_PLACEHOLDER_RE = re.compile(r"^\[Tool Call:\s*[^\]]+\]\s*$")
_INTERNAL_THOUGHT_XML_RE = re.compile(r"<internal_thoughts?(?:\s[^>]*)?>", re.I)
_NOTIFICATION_XML_RE = re.compile(r"<notification(?:\s[^>]*)?>", re.I)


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
        # egregore-v2 sessions write NO trace head; the session-bound pact file is
        # the canonical store. Resolve to it directly.
        session_pact = sessions_root / session_id / "pact" / "session.pact"
        if session_pact.exists():
            return session_pact, "session_pact", warnings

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


def _safe_int(value: Any, fallback: int = 0) -> int:
    try:
        return int(value)
    except Exception:
        return fallback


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


def _is_media_node(node: dict[str, Any]) -> bool:
    node_type = _node_type(node)
    if node_type in {"media_content", "image_content"}:
        return True
    media_kind = node.get("media_kind")
    if isinstance(media_kind, str) and media_kind.strip():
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
    if _is_tool_or_scaffold_node(node) or _is_reasoning_node(node) or _is_media_node(node):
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
            or _is_media_node(node)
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


def _turn_text_component_ids(turn: dict[str, Any]) -> list[str]:
    """Ids of the text-bearing components inside a message turn.

    These are the SAME component ids live StreamChunk views carry, so
    hydrated pact rows cover leftover live rows by exact identity instead
    of leaving them to dangle at the end of the transcript.
    """
    ids: list[str] = []

    def visit(node: Any) -> None:
        if not isinstance(node, dict):
            return
        if (
            _is_tool_or_scaffold_node(node)
            or _is_reasoning_node(node)
            or _is_media_node(node)
            or (node is not turn and _is_worker_visible_xml_node(node))
        ):
            return
        content = node.get("content")
        node_id = node.get("id")
        if isinstance(content, str) and content and node_id:
            ids.append(str(node_id))
        for child in node.get("children", []) or []:
            visit(child)

    visit(turn)
    return ids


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


def _media_external_ref(node: dict[str, Any]) -> tuple[str | None, dict[str, Any]]:
    external_refs = node.get("external_refs")
    if not isinstance(external_refs, list):
        return None, {}
    for ref in external_refs:
        if not isinstance(ref, dict):
            continue
        role = str(ref.get("role") or "")
        kind = str(ref.get("kind") or "")
        if role and role != "media_source":
            continue
        data = ref.get("data") if isinstance(ref.get("data"), dict) else {}
        if kind == "egregore.appspace.media" or data:
            uri = ref.get("uri")
            return (uri if isinstance(uri, str) and uri else None), data
    return None, {}


def _path_from_file_url(url: str | None) -> str | None:
    if not isinstance(url, str) or not url.startswith("file://"):
        return None
    try:
        from urllib.parse import unquote, urlparse

        parsed = urlparse(url)
        return unquote(parsed.path) if parsed.path else None
    except Exception:
        return url.removeprefix("file://") or None


def _media_ref_from_node(node: dict[str, Any]) -> dict[str, Any] | None:
    if not _is_media_node(node):
        return None
    uri, external_data = _media_external_ref(node)
    url = node.get("url")
    media_kind = node.get("media_kind") or external_data.get("media_kind")
    mime_type = node.get("mime_type") or external_data.get("mime_type")
    label = node.get("label") or external_data.get("label")
    stored_path = external_data.get("stored_path")
    source_path = external_data.get("path")
    path = stored_path or _path_from_file_url(url if isinstance(url, str) else None)
    node_id = str(node.get("id") or "").strip()
    ref: dict[str, Any] = {
        "media_kind": str(media_kind or "image"),
        "source": "pact",
    }
    if node_id:
        ref["id"] = node_id
        ref["component_id"] = node_id
    if isinstance(mime_type, str) and mime_type:
        ref["mime_type"] = mime_type
    if isinstance(label, str) and label:
        ref["label"] = label
    if isinstance(url, str) and url:
        ref["url"] = url
    if isinstance(uri, str) and uri:
        ref["uri"] = uri
    if isinstance(path, str) and path:
        ref["path"] = path
    if isinstance(stored_path, str) and stored_path:
        ref["stored_path"] = stored_path
    if isinstance(source_path, str) and source_path:
        ref["source_path"] = source_path
    for key in ("bytes", "sha256"):
        value = external_data.get(key)
        if value is not None:
            ref[key] = value
    return ref if ("url" in ref or "path" in ref or "uri" in ref) else None


def _media_refs_from_turn(turn: dict[str, Any]) -> list[dict[str, Any]]:
    refs: list[tuple[tuple[int, int, str], dict[str, Any]]] = []

    def visit(node: Any) -> None:
        if not isinstance(node, dict):
            return
        ref = _media_ref_from_node(node)
        if ref is not None:
            refs.append(
                (
                    (
                        _safe_int(node.get("offset")),
                        _turn_created_ns(node),
                        str(node.get("id") or ""),
                    ),
                    ref,
                )
            )
            return
        for child in node.get("children", []) or []:
            visit(child)

    visit(turn)
    return [ref for _key, ref in sorted(refs, key=lambda item: item[0])]


def _media_ref_identity(ref: dict[str, Any]) -> str:
    for key in ("id", "component_id", "uri", "url", "path", "stored_path"):
        value = ref.get(key)
        if isinstance(value, str) and value:
            return f"{key}:{value}"
    return json.dumps(ref, sort_keys=True, separators=(",", ":"), default=str)


def _dedupe_media_refs(refs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for ref in refs:
        if not isinstance(ref, dict):
            continue
        key = _media_ref_identity(ref)
        if key in seen:
            continue
        seen.add(key)
        out.append(ref)
    return out


def _merge_media_refs_into_metadata(
    metadata: dict[str, Any],
    media_refs: list[dict[str, Any]],
) -> dict[str, Any]:
    if not media_refs:
        return metadata
    out = dict(metadata)
    for key in ("attachments", "media_refs"):
        existing = out.get(key)
        existing_refs = existing if isinstance(existing, list) else []
        out[key] = _dedupe_media_refs([*existing_refs, *media_refs])
    return out


def _turn_media_refs_by_id(pact_tree: Any) -> dict[str, list[dict[str, Any]]]:
    refs_by_turn: dict[str, list[dict[str, Any]]] = {}
    for turn in _message_turns_from_pact(pact_tree):
        turn_id = str(turn.get("id") or "").strip()
        if not turn_id:
            continue
        refs = _media_refs_from_turn(turn)
        if refs:
            refs_by_turn[turn_id] = refs
    return refs_by_turn


def attach_pact_media_refs_to_messages(
    messages: list[Any] | None,
    pact_tree: Any,
) -> list[Any]:
    if not isinstance(messages, list):
        return [] if messages is None else messages
    refs_by_turn = _turn_media_refs_by_id(pact_tree)
    if not refs_by_turn:
        return messages
    out: list[Any] = []
    for raw in messages:
        if not isinstance(raw, dict):
            out.append(raw)
            continue
        message_id = str(raw.get("id") or "").strip()
        refs = refs_by_turn.get(message_id)
        if not refs:
            out.append(raw)
            continue
        metadata = raw.get("metadata") if isinstance(raw.get("metadata"), dict) else {}
        out.append({**raw, "metadata": _merge_media_refs_into_metadata(metadata, refs)})
    return out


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
        media_refs = _media_refs_from_turn(turn)
        # In-turn rows get ORDINAL timestamps anchored to the turn. The UI
        # transcript sorts by timestamp; real per-node times invert canonical
        # order (the turn/text node is minted before reasoning streams), which
        # rendered the reply above its own thinking.
        reasoning_rows = 0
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
                    "timestamp": base_timestamp + reasoning_rows,
                    "metadata": node_metadata if isinstance(node_metadata, dict) else {},
                    "render_kind": render_kind,
                    "xml_kind": "none",
                }
            )
            reasoning_rows += 1
        if (text or media_refs) and (not text or not _is_tool_call_placeholder_text(text)):
            row_metadata = dict(metadata) if isinstance(metadata, dict) else {}
            component_ids = _turn_text_component_ids(turn)
            if component_ids and "stream_refs" not in row_metadata:
                # Streamed component ids: lets the UI cover leftover live
                # rows by exact identity when re-entering a session.
                row_metadata["stream_refs"] = component_ids
            row_metadata = _merge_media_refs_into_metadata(row_metadata, media_refs)
            messages.append(
                {
                    "id": str(turn.get("id") or f"turn-{index}"),
                    "role": role,
                    "content": text,
                    "timestamp": base_timestamp + reasoning_rows,
                    "metadata": row_metadata,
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


from .pact_projection import (  # noqa: E402
    _dedupe,
    _read_current_pact_from_trace_head,
    _read_pact_projection_artifact,
    _read_session_meta,
    _read_trace_head,
    _read_trace_index,
    _resolve_sidecar_path,
    _rust_tool_rows_from_pact_json,
    _show_auxiliary_debug_surfaces,
)
