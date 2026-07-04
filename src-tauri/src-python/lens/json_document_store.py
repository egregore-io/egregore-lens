"""Shared object-JSON sidecar read/write helpers."""

from __future__ import annotations

import json
import logging
import uuid
from copy import deepcopy
from pathlib import Path
from typing import Any, Literal

logger = logging.getLogger(__name__)

MalformedPolicy = Literal["default", "none", "raise"]


def _default_copy(default: dict[str, Any] | None) -> dict[str, Any] | None:
    return deepcopy(default) if isinstance(default, dict) else None


def read_object(
    path: str | Path,
    *,
    default: dict[str, Any] | None = None,
    malformed_policy: MalformedPolicy = "default",
    log_context: str = "json-document",
) -> dict[str, Any] | None:
    """Read a JSON object document with explicit missing/malformed policy."""

    document_path = Path(path)
    if not document_path.exists():
        return _default_copy(default)
    try:
        loaded = json.loads(document_path.read_text(encoding="utf-8"))
    except Exception:
        if malformed_policy == "raise":
            raise
        logger.warning("[%s] ignoring malformed JSON document %s", log_context, document_path, exc_info=True)
        return None if malformed_policy == "none" else _default_copy(default)
    if isinstance(loaded, dict):
        return dict(loaded)
    if malformed_policy == "raise":
        raise ValueError(f"JSON document must be an object: {document_path}")
    logger.warning("[%s] ignoring non-object JSON document %s", log_context, document_path)
    return None if malformed_policy == "none" else _default_copy(default)


def write_object(
    path: str | Path,
    payload: dict[str, Any],
    *,
    indent: int | None = 2,
    sort_keys: bool = True,
    newline: bool = True,
    atomic: bool = True,
) -> None:
    """Write a JSON object document with consistent formatting."""

    if not isinstance(payload, dict):
        raise TypeError("JSON document payload must be an object")
    document_path = Path(path)
    document_path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=indent, sort_keys=sort_keys)
    if newline:
        text += "\n"
    if not atomic:
        document_path.write_text(text, encoding="utf-8")
        return
    tmp_path = document_path.with_name(f".{document_path.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp_path.write_text(text, encoding="utf-8")
        tmp_path.replace(document_path)
    finally:
        try:
            tmp_path.unlink()
        except FileNotFoundError:
            pass
