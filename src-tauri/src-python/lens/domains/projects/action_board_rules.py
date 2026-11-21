"""Input rules shared by the Action Board product verbs (tracks, task links).

Plain text only. Lengths count Unicode code points. Control characters are
Unicode category Cc (U+0000-U+001F, U+007F-U+009F); multi-line fields allow
newline and tab and nothing else from that category.
"""
from __future__ import annotations

import unicodedata
from typing import Any

ID_MAX = 128
MULTILINE_ALLOWED = frozenset({"\n", "\t"})


def has_control_character(value: str, allowed: frozenset[str] = frozenset()) -> bool:
    return any(unicodedata.category(ch) == "Cc" and ch not in allowed for ch in value)


def _encodable(value: str, label: str) -> str:
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise RuntimeError(f"{label} is not valid text") from exc
    return value


def single_line_text(value: Any, label: str, *, max_len: int, required: bool) -> str:
    """Single-line text with surrounding spaces trimmed; no control characters at all."""
    if not isinstance(value, str):
        raise RuntimeError(f"{label} must be text")
    if has_control_character(_encodable(value, label)):
        raise RuntimeError(f"{label} contains control characters")
    text = value.strip()
    if required and not text:
        raise RuntimeError(f"{label} cannot be empty")
    if len(text) > max_len:
        raise RuntimeError(f"{label} exceeds {max_len} characters")
    return text


def multiline_text(value: Any, label: str, *, max_len: int) -> str:
    """Verbatim plain text; newline and tab are the only control characters allowed."""
    if not isinstance(value, str):
        raise RuntimeError(f"{label} must be text")
    text = _encodable(value, label)
    if len(text) > max_len:
        raise RuntimeError(f"{label} exceeds {max_len} characters")
    if has_control_character(text, MULTILINE_ALLOWED):
        raise RuntimeError(f"{label} contains control characters")
    return text


def entity_id(value: Any, label: str) -> str:
    """An existing record id as given by a caller (1-128 code points, trimmed)."""
    text = str(value or "").strip() if isinstance(value, (str, type(None))) else ""
    if not text:
        raise RuntimeError(f"{label} cannot be empty")
    if len(text) > ID_MAX or has_control_character(text):
        raise RuntimeError(f"invalid {label}")
    return _encodable(text, label)
