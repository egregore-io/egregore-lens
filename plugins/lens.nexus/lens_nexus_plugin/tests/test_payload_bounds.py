from __future__ import annotations

from lens_nexus_plugin.pact.payload_bounds import (
    MAX_TURN_ROWS,
    TURN_PREVIEW_CHARS,
    bounded_turn_rows,
)


def _payload_chars(value) -> int:
    if isinstance(value, str):
        return len(value)
    if isinstance(value, dict):
        return sum(len(str(key)) + _payload_chars(item) for key, item in value.items())
    if isinstance(value, list):
        return sum(_payload_chars(item) for item in value)
    return len(str(value))


def test_large_tool_replay_is_bounded_without_losing_row_identity() -> None:
    large = "x" * (1024 * 1024)
    rows = [
        {
            "id": f"tool:{index}",
            "role": "tool",
            "when": index,
            "text": "",
            "tool": {
                "id": f"call_{index}",
                "name": "write",
                "status": "done",
                "args": large,
                "result": large,
            },
        }
        for index in range(MAX_TURN_ROWS)
    ]

    bounded = bounded_turn_rows(rows)

    assert len(bounded) == MAX_TURN_ROWS
    assert [row["id"] for row in bounded] == [row["id"] for row in rows]
    assert _payload_chars(bounded) <= TURN_PREVIEW_CHARS + 400_000
    assert "preview truncated" in bounded[0]["tool"]["args"]
    assert "preview truncated" in bounded[-1]["tool"]["result"]
