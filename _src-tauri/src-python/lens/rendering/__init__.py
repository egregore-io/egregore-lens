"""Lens chat rendering projection helpers."""

from .auxiliary_projection import project_auxiliary_message
from .chat_surface import ChatKind, RenderKind, XmlKind
from .xml_routes import detect_xml_kind, ensure_introspective_wrapper

__all__ = [
    "ChatKind",
    "RenderKind",
    "XmlKind",
    "detect_xml_kind",
    "ensure_introspective_wrapper",
    "project_auxiliary_message",
]
