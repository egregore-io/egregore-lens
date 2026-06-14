"""Small XML-ish route detection for chat rows."""

from __future__ import annotations

import re

from .chat_surface import XmlKind


_XML_ROUTES: tuple[tuple[re.Pattern[str], XmlKind], ...] = (
    (re.compile(r"<introspective-thoughts?(?:\s[^>]*)?>", re.I), XmlKind.INTROSPECTIVE_THOUGHTS),
    (re.compile(r"<internal_thoughts?(?:\s[^>]*)?>", re.I), XmlKind.INTERNAL_THOUGHTS),
    (re.compile(r"<notification(?:\s[^>]*)?>", re.I), XmlKind.NOTIFICATION),
    (re.compile(r"<worker_system_prompt(?:\s[^>]*)?>", re.I), XmlKind.WORKER_SYSTEM_PROMPT),
    (re.compile(r"<worker_scaffolds(?:\s[^>]*)?>", re.I), XmlKind.WORKER_SCAFFOLDS),
    (re.compile(r"<ctx(?:\s[^>]*)?>", re.I), XmlKind.CTX),
)


def detect_xml_kind(content: str) -> str:
    stripped = content.lstrip()
    for pattern, kind in _XML_ROUTES:
        if pattern.search(stripped):
            return kind.value
    return XmlKind.NONE.value


def has_xmlish_content(content: str) -> bool:
    return bool(re.search(r"<[A-Za-z][\w:-]*(?:\s[^>]*)?>", content.lstrip()))


def ensure_introspective_wrapper(content: str, *, ingress: bool) -> str:
    if re.search(r"<introspective-thoughts?(?:\s[^>]*)?>", content, re.I):
        return content
    source = ' from="wake-context"' if ingress else ""
    return (
        f"<introspective-thoughts{source}>\n"
        f"{content.strip()}\n"
        "</introspective-thoughts>"
    )
