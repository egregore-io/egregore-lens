"""JSON boundary helpers for Lens IPC.

The Python side can legitimately use sets, tuples, Paths, Pydantic models, and
other ergonomic host objects internally. The Tauri/Electron IPC boundary cannot:
everything crossing it must already be plain JSON-shaped data.
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, is_dataclass
from pathlib import Path
from typing import Any

try:
    from pydantic import BaseModel
except Exception:  # pragma: no cover - pydantic is present in normal Lens runs
    BaseModel = ()  # type: ignore[assignment]


_JSON_PRIMITIVES = (str, int, float, bool, type(None))

# The note the Electron bridge appends where it shortens a string for UI
# transport. One format, so a writer can recognise a shortened buffer coming
# back (T-517: a save once wrote this preview over the whole file).
_TRANSPORT_TRUNCATION_RE = re.compile(
    r"\n\.\.\.\[truncated [0-9,]+ chars for Electron UI transport; backend data unchanged\]"
)


def transport_truncation_marker(dropped_chars: int) -> str:
    return f"\n...[truncated {dropped_chars:,} chars for Electron UI transport; backend data unchanged]"


def count_transport_truncation_markers(text: str) -> int:
    """How many Electron transport truncation notes ``text`` carries."""
    return len(_TRANSPORT_TRUNCATION_RE.findall(text))


class JsonReadyDict(dict):
    """Dict subclass marking an explicitly immutable cached payload whose nested
    values are already strictly JSON-safe.

    Allows ``to_jsonable`` and ``electron_bridge.serialize`` to skip redundant
    O(N) recursive tree walks on large cached responses (T-373). Optionally
    memoizes its compacted JSON wire string atomically as ``(limits_key, json)``
    (invalidated automatically on top-level dict mutation).
    """

    _bridge_encoded_cache: tuple[tuple[int, int, int], str] | None = None

    def _invalidate_bridge_cache(self) -> None:
        self._bridge_encoded_cache = None

    def __setitem__(self, key: Any, value: Any) -> None:
        self._invalidate_bridge_cache()
        super().__setitem__(key, value)

    def __delitem__(self, key: Any) -> None:
        self._invalidate_bridge_cache()
        super().__delitem__(key)

    def clear(self) -> None:
        self._invalidate_bridge_cache()
        super().clear()

    def pop(self, *args: Any) -> Any:
        self._invalidate_bridge_cache()
        return super().pop(*args)

    def update(self, *args: Any, **kwargs: Any) -> None:
        self._invalidate_bridge_cache()
        super().update(*args, **kwargs)


def to_jsonable(value: Any, *, max_depth: int = 24, _depth: int = 0) -> Any:
    """Return a deterministic JSON-shaped copy of ``value``.

    This is deliberately stricter than ``json.dumps(default=str)`` because sets
    should survive as arrays, not as irrecoverable strings like ``"{'a'}"``.
    """
    if type(value) is JsonReadyDict:
        return value
    if _depth > max_depth:
        return str(value)
    if isinstance(value, _JSON_PRIMITIVES):
        return value
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return {
            str(k): to_jsonable(v, max_depth=max_depth, _depth=_depth + 1)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [to_jsonable(v, max_depth=max_depth, _depth=_depth + 1) for v in value]
    if isinstance(value, (set, frozenset)):
        return [
            to_jsonable(v, max_depth=max_depth, _depth=_depth + 1)
            for v in sorted(value, key=repr)
        ]
    if isinstance(value, BaseModel):
        try:
            dumped = value.model_dump()
        except Exception:
            dumped = value.model_dump(mode="json")
        return to_jsonable(dumped, max_depth=max_depth, _depth=_depth + 1)
    if is_dataclass(value) and not isinstance(value, type):
        return to_jsonable(asdict(value), max_depth=max_depth, _depth=_depth + 1)
    if hasattr(value, "model_dump"):
        try:
            return to_jsonable(value.model_dump(), max_depth=max_depth, _depth=_depth + 1)
        except Exception:
            try:
                return to_jsonable(value.model_dump(mode="json"), max_depth=max_depth, _depth=_depth + 1)
            except Exception:
                return str(value)
    try:
        json.dumps(value)
    except TypeError:
        return str(value)
    return value


def json_dumps(value: Any, **kwargs: Any) -> str:
    """Dump after normalizing Python-only containers such as ``set``."""
    return json.dumps(to_jsonable(value), **kwargs)
