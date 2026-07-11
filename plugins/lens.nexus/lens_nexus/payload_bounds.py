"""Bounded Nexus projection payloads shared by observe and PACT recording.

Nexus remains the full live stream store. Lens transports a bounded preview
through React and the recorder process; oversized values carry an explicit
marker instead of multiplying the same blob across JSON decoding, mutation
snapshots, multiprocessing buffers, child batches, and PACT staging.
"""

from __future__ import annotations

from typing import Any

MAX_TURN_ROWS = 500
TEXT_PREVIEW_CHARS = 512 * 1024
TOOL_FIELD_PREVIEW_CHARS = 128 * 1024
TURN_PREVIEW_CHARS = 2 * 1024 * 1024
IDENTITY_CHARS = 4096
_MIN_ROW_PAYLOAD_CHARS = 512


def bounded_text(value: str, limit: int) -> str:
    if len(value) <= limit:
        return value
    marker = f"\n… [Lens preview truncated; original {len(value)} chars in Nexus]"
    keep = max(0, limit - len(marker))
    return value[:keep] + marker


def bounded_row(
    row: dict[str, Any],
    *,
    text_limit: int = TEXT_PREVIEW_CHARS,
    tool_field_limit: int = TOOL_FIELD_PREVIEW_CHARS,
) -> dict[str, Any]:
    snapshot = dict(row)
    for key in ("id", "messageId", "mid", "from", "role"):
        value = snapshot.get(key)
        if isinstance(value, str):
            snapshot[key] = bounded_text(value, IDENTITY_CHARS)
    text = snapshot.get("text")
    if isinstance(text, str):
        snapshot["text"] = bounded_text(text, text_limit)

    tool = row.get("tool")
    if isinstance(tool, dict):
        bounded_tool = dict(tool)
        for key in ("id", "name", "status"):
            value = bounded_tool.get(key)
            if isinstance(value, str):
                bounded_tool[key] = bounded_text(value, IDENTITY_CHARS)
        args = bounded_tool.get("args")
        if isinstance(args, str):
            bounded_tool["args"] = bounded_text(args, tool_field_limit)
        elif isinstance(args, (dict, list)):
            bounded_tool["args"] = _bounded_json(args, tool_field_limit)
        result = bounded_tool.get("result")
        if isinstance(result, str):
            bounded_tool["result"] = bounded_text(result, tool_field_limit)
        snapshot["tool"] = bounded_tool
    return snapshot


def bounded_turn_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if len(rows) > MAX_TURN_ROWS:
        raise ValueError(
            f"completed turn has {len(rows)} rows; maximum is {MAX_TURN_ROWS}"
        )
    per_row = max(_MIN_ROW_PAYLOAD_CHARS, TURN_PREVIEW_CHARS // max(1, len(rows)))
    return [
        bounded_row(
            row,
            text_limit=min(TEXT_PREVIEW_CHARS, per_row),
            tool_field_limit=min(
                TOOL_FIELD_PREVIEW_CHARS,
                max(_MIN_ROW_PAYLOAD_CHARS // 2, per_row // 2),
            ),
        )
        for row in rows
    ]


def _bounded_json(value: Any, budget: int, depth: int = 0) -> Any:
    if isinstance(value, str):
        return bounded_text(value, budget)
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth >= 4:
        return bounded_text(str(value), budget)
    if isinstance(value, list):
        values = value[:64]
        each = max(64, budget // max(1, len(values)))
        bounded = [_bounded_json(item, each, depth + 1) for item in values]
        if len(value) > len(values):
            bounded.append(f"… [{len(value) - len(values)} items omitted]")
        return bounded
    if isinstance(value, dict):
        items = list(value.items())[:64]
        each = max(64, budget // max(1, len(items)))
        bounded = {
            bounded_text(str(key), 256): _bounded_json(item, each, depth + 1)
            for key, item in items
        }
        if len(value) > len(items):
            bounded["__lens_omitted_keys__"] = len(value) - len(items)
        return bounded
    return bounded_text(str(value), budget)
