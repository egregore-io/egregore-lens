"""Project peer/auxiliary PACT messages into Lens render rows."""

from __future__ import annotations

from typing import Any

from .chat_surface import ChatKind, RenderKind, XmlKind
from .xml_routes import detect_xml_kind, ensure_introspective_wrapper, has_xmlish_content


def project_auxiliary_message(
    message: dict[str, Any],
    *,
    before_auxiliary_boundary: bool = False,
) -> dict[str, Any]:
    item = dict(message)
    content = str(item.get("content") or "")
    role = str(item.get("role") or "").lower()
    ui_surface = _ui_surface(item)

    if before_auxiliary_boundary:
        if role in {"user", "assistant"}:
            return _with_render(
                item,
                chat_kind=ChatKind.PEER,
                render_kind=RenderKind.WORKER_CONTEXT_COPY,
                xml_kind=detect_xml_kind(content),
            )
        return _with_render(
            item,
            chat_kind=ChatKind.PEER,
            render_kind=_conversation_render_kind(role),
            xml_kind=detect_xml_kind(content),
        )

    render_kind = _render_kind_for_auxiliary(
        content=content,
        role=role,
        ui_surface=ui_surface,
    )
    if render_kind == RenderKind.PEER_INGRESS:
        item["content"] = ensure_introspective_wrapper(content, ingress=True)
    elif render_kind == RenderKind.PEER_THOUGHT:
        item["content"] = ensure_introspective_wrapper(content, ingress=False)

    return _with_render(
        item,
        chat_kind=ChatKind.PEER,
        render_kind=render_kind,
        xml_kind=detect_xml_kind(str(item.get("content") or "")),
    )


def _ui_surface(message: dict[str, Any]) -> Any:
    metadata = message.get("metadata")
    aux = metadata.get("aux") if isinstance(metadata, dict) else None
    return aux.get("ui_surface") if isinstance(aux, dict) else None


def _render_kind_for_auxiliary(
    *,
    content: str,
    role: str,
    ui_surface: Any,
) -> RenderKind:
    if ui_surface in {"overseer_ingress", "peer_ingress"}:
        return RenderKind.PEER_INGRESS
    if ui_surface in {"overseer_thought", "peer_thought"}:
        return RenderKind.PEER_THOUGHT
    if ui_surface == "overseer_intervention":
        return RenderKind.PEER_THOUGHT
    if ui_surface == "worker_context_copy":
        return RenderKind.WORKER_CONTEXT_COPY

    stripped = content.lstrip().lower()
    xml_kind = detect_xml_kind(content)
    if role == "user":
        return RenderKind.PEER_INGRESS
    if role == "assistant":
        if xml_kind == XmlKind.INTERNAL_THOUGHTS.value:
            return RenderKind.INTERNAL_THOUGHT
        return RenderKind.PEER_THOUGHT
    if xml_kind == XmlKind.INTROSPECTIVE_THOUGHTS.value:
        return RenderKind.PEER_THOUGHT
    if xml_kind == XmlKind.INTERNAL_THOUGHTS.value:
        return RenderKind.INTERNAL_THOUGHT
    if has_xmlish_content(stripped):
        return RenderKind.UNKNOWN_XML
    return RenderKind.WORKER_CONTEXT_COPY


def _conversation_render_kind(role: str) -> RenderKind:
    if role == "user":
        return RenderKind.USER_MESSAGE
    if role == "assistant":
        return RenderKind.ASSISTANT_MESSAGE
    if role == "tool":
        return RenderKind.TOOL_RESPONSE
    return RenderKind.UNKNOWN_XML


def _with_render(
    item: dict[str, Any],
    *,
    chat_kind: ChatKind,
    render_kind: RenderKind,
    xml_kind: str,
) -> dict[str, Any]:
    item["chat_kind"] = chat_kind.value
    item["render_kind"] = render_kind.value
    item["xml_kind"] = xml_kind
    return item
