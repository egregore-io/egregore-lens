"""Reject interop envelopes that existing host serialization would alter.

No host limits are raised. Use the actual JSON normalizer and Electron output
guard, including their wrapper depth and environment-configured limits.
"""
import json
from typing import Any

from lens.json_safety import to_jsonable


def is_exact_host_reply(reply: dict[str, Any]) -> bool:
    from lens import electron_bridge as bridge

    normalized = to_jsonable(reply)
    if normalized != reply:
        return False
    envelope = {"type": "response", "id": "interop", "ok": True, "result": normalized}
    compacted = bridge.compact_for_bridge(envelope,
        max_string_chars=bridge.MAX_BRIDGE_STRING_CHARS,
        max_list_items=bridge.MAX_BRIDGE_LIST_ITEMS)
    if compacted != envelope:
        return False
    # Reserve room for the transport's correlation id. Never enter the host's
    # fallback compaction pass; it uses smaller list/string budgets.
    return len(json.dumps(envelope, separators=(",", ":"))) + 1024 <= bridge.MAX_BRIDGE_LINE_CHARS


def is_exact_operation_value(value: Any) -> bool:
    # Result polling and frontend dispatch both place data beneath three wire
    # wrapper levels. This also checks request args before any handler dispatch.
    return is_exact_host_reply({"ok": True, "value": {"state": "completed", "value": value}})
