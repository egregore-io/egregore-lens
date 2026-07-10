"""JSON-line stdio bridge for the Electron Lens shell — TRANSPORT ONLY.

The Tauri build dispatches commands through pytauri (Rust IPC, ``lens.runtime.app``).
Electron talks to this Python subprocess over stdio: ``{type:"invoke", id, command,
args}`` lines in, ``{type:"response"|"event", ...}`` lines out.

Dispatch and frontend-name resolution are the CANONICAL command surface
(``lens.runtime.command.dispatch`` / ``resolve_wire``), shared with every other
python-side transport. This module is only the Electron-specific bits: the stdio
loop, an ``app_handle`` whose ``emit`` writes event lines, and the UI-payload size
bounding that keeps multi-megabyte blobs out of Electron's V8 heap.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import traceback
from typing import Any

from pydantic import BaseModel

from lens.json_safety import to_jsonable

logger = logging.getLogger(__name__)

MAX_BRIDGE_STRING_CHARS = int(os.getenv("LENS_BRIDGE_MAX_STRING_CHARS", "500000"))
MAX_BRIDGE_LINE_CHARS = int(os.getenv("LENS_BRIDGE_MAX_LINE_CHARS", "12000000"))
MAX_BRIDGE_LIST_ITEMS = int(os.getenv("LENS_BRIDGE_MAX_LIST_ITEMS", "2000"))
MAX_BRIDGE_DEPTH = int(os.getenv("LENS_BRIDGE_MAX_DEPTH", "24"))


class ElectronAppHandle:
    """Stands in for pytauri's AppHandle: commands call ``app_handle.emit`` and we
    forward the event to the Electron main process as a stdout line."""

    def emit(self, event: str, payload: Any) -> None:
        write_line({"type": "event", "event": event, "payload": payload})


async def invoke(message: dict[str, Any], app_handle: ElectronAppHandle) -> None:
    from lens.runtime.command import dispatch

    request_id = message.get("id")
    command = str(message.get("command") or "")
    args = message.get("args") or {}
    try:
        result = await dispatch(command, args, app_handle)
        write_line({"type": "response", "id": request_id, "ok": True, "result": serialize(result)})
    except Exception as exc:
        logger.exception("Electron bridge command failed: %s", command)
        write_line(
            {
                "type": "response",
                "id": request_id,
                "ok": False,
                "error": f"{command}: {exc}" if command else str(exc),
            }
        )


async def read_stdin(app_handle: ElectronAppHandle) -> None:
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if line == "":
            return
        try:
            message = json.loads(line)
        except Exception:
            logger.exception("Bad bridge message: %r", line)
            continue
        if message.get("type") == "invoke":
            asyncio.create_task(invoke(message, app_handle))


async def main() -> None:
    from lens.runtime.app import construct_services
    from lens.runtime.command import _REGISTRY

    # Dev forensics: `kill -USR1 <sidecar pid>` dumps every thread's stack to
    # stderr (→ the Electron log). ptrace is scoped on this box, so py-spy
    # can't attach — this is the only way to see where a wedged/pinned
    # sidecar is spending its time (bit us 2026-07-10: event loop starved,
    # every invoke hung, zero visibility).
    import faulthandler
    import signal
    faulthandler.register(signal.SIGUSR1, all_threads=True)

    construct_services()  # populate the command registry
    logger.info("[electron-bridge] ready — %d commands registered", len(_REGISTRY))
    await read_stdin(ElectronAppHandle())


# ---------------------------------------------------------------------------
# Transport: stdout line encoding + UI-payload bounding (Electron-specific)
# ---------------------------------------------------------------------------

def write_line(payload: dict[str, Any]) -> None:
    compacted = compact_for_bridge(payload)
    encoded = json.dumps(compacted, separators=(",", ":"))
    if len(encoded) > MAX_BRIDGE_LINE_CHARS:
        compacted = compact_for_bridge(
            payload,
            max_string_chars=max(20000, MAX_BRIDGE_STRING_CHARS // 10),
            max_list_items=max(100, MAX_BRIDGE_LIST_ITEMS // 10),
        )
        encoded = json.dumps(compacted, separators=(",", ":"))
    if len(encoded) > MAX_BRIDGE_LINE_CHARS:
        logger.error(
            "Electron bridge dropping oversized payload: type=%s event=%s chars=%s",
            payload.get("type"), payload.get("event"), len(encoded),
        )
        if payload.get("type") == "response":
            fallback: dict[str, Any] = {
                "type": "response", "id": payload.get("id"), "ok": False,
                "error": "Electron bridge response exceeded UI transport limit",
            }
        else:
            fallback = {
                "type": payload.get("type"), "event": payload.get("event"),
                "payload": {"lens_truncated": True, "reason": "electron_bridge_payload_too_large"},
            }
        encoded = json.dumps(fallback, separators=(",", ":"))
    sys.stdout.write(encoded + "\n")
    sys.stdout.flush()


def compact_for_bridge(
    value: Any,
    *,
    max_string_chars: int = MAX_BRIDGE_STRING_CHARS,
    max_list_items: int = MAX_BRIDGE_LIST_ITEMS,
    depth: int = 0,
) -> Any:
    """Bound UI transport payloads before they enter Electron's V8 heap (display guard
    only — never mutates backend state)."""
    if depth > MAX_BRIDGE_DEPTH:
        return {"lens_truncated": True, "reason": "max_bridge_depth"}
    if isinstance(value, BaseModel):
        return compact_for_bridge(value.model_dump(), max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1)
    if isinstance(value, str):
        if len(value) <= max_string_chars:
            return value
        head = value[:max_string_chars]
        return f"{head}\n...[truncated {len(value) - max_string_chars:,} chars for Electron UI transport; backend data unchanged]"
    if isinstance(value, list):
        out = [compact_for_bridge(item, max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1) for item in value[:max_list_items]]
        if len(value) > max_list_items:
            out.append({"lens_truncated": True, "reason": "max_bridge_list_items", "remaining_items": len(value) - max_list_items})
        return out
    if isinstance(value, (tuple, set)):
        return compact_for_bridge(list(value), max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1)
    if isinstance(value, dict):
        return {str(k): compact_for_bridge(v, max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1) for k, v in value.items()}
    if hasattr(value, "model_dump"):
        try:
            return compact_for_bridge(value.model_dump(), max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1)
        except Exception:
            return str(value)
    try:
        json.dumps(value)
    except TypeError:
        return str(value)
    return value


def serialize(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return to_jsonable(value)
    if isinstance(value, (list, tuple)):
        return [serialize(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return [serialize(v) for v in sorted(value, key=repr)]
    if isinstance(value, dict):
        return {k: serialize(v) for k, v in value.items()}
    if hasattr(value, "model_dump"):
        try:
            return serialize(value.model_dump())
        except Exception:
            return str(value)
    try:
        json.dumps(value)
    except TypeError:
        return str(value)
    return value


if __name__ == "__main__":
    # Force-exit via os._exit because read_stdin's blocking
    # run_in_executor(sys.stdin.readline) thread would otherwise hang a clean
    # interpreter shutdown. But the exit code must reflect reality: a startup
    # failure (e.g. egregore not importable) has to be LOUD, not masked as a
    # clean "exited (0)" that leaves the Electron shell guessing.
    exit_code = 0
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    except BaseException:
        traceback.print_exc()
        sys.stderr.flush()
        exit_code = 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(exit_code)
