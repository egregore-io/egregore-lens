"""Stable render labels emitted by the Lens bridge.

These are deliberately string enums so the frontend can consume them as plain
JSON without importing Python-specific shapes.
"""

from __future__ import annotations

from enum import Enum


class ChatKind(str, Enum):
    WORKER = "worker_chat"
    PEER = "peer_chat"
    AUXILIARY = "auxiliary_chat"


class RenderKind(str, Enum):
    USER_MESSAGE = "user_message"
    ASSISTANT_MESSAGE = "assistant_message"
    TOOL_REQUEST = "tool_request"
    TOOL_RESPONSE = "tool_response"
    TOOL_SUMMARY = "tool_summary"
    WORKER_CONTEXT_COPY = "worker_context_copy"
    PEER_INGRESS = "peer_ingress"
    PEER_THOUGHT = "peer_thought"
    INTERNAL_THOUGHT = "internal_thought"
    NOTIFICATION = "notification"
    UNKNOWN_XML = "unknown_xml"


class XmlKind(str, Enum):
    INTROSPECTIVE_THOUGHTS = "introspective_thoughts"
    INTERNAL_THOUGHTS = "internal_thoughts"
    NOTIFICATION = "notification"
    WORKER_SYSTEM_PROMPT = "worker_system_prompt"
    WORKER_SCAFFOLDS = "worker_scaffolds"
    CTX = "ctx"
    NONE = "none"
