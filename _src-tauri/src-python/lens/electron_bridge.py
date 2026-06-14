"""JSON-line bridge for the Electron Lens shell.

The Tauri build calls these command functions through pytauri. Electron
uses this small stdio bridge instead: the main process sends
`{type:"invoke", id, command, args}` lines, and this process returns
responses plus event lines for token/snapshot/pubsub traffic.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import sys
from typing import Any

from pydantic import BaseModel

import lens
from .json_safety import to_jsonable


logger = logging.getLogger(__name__)

MAX_BRIDGE_STRING_CHARS = int(os.getenv("LENS_BRIDGE_MAX_STRING_CHARS", "500000"))
MAX_BRIDGE_LINE_CHARS = int(os.getenv("LENS_BRIDGE_MAX_LINE_CHARS", "12000000"))
MAX_BRIDGE_LIST_ITEMS = int(os.getenv("LENS_BRIDGE_MAX_LIST_ITEMS", "2000"))
MAX_BRIDGE_DEPTH = int(os.getenv("LENS_BRIDGE_MAX_DEPTH", "24"))


class ElectronAppHandle:
    def emit(self, event: str, payload: Any) -> None:
        write_line({"type": "event", "event": event, "payload": payload})


class ElectronEmitter:
    @staticmethod
    def emit_str(app_handle: ElectronAppHandle, event: str, payload: str) -> None:
        try:
            decoded = json.loads(payload)
        except Exception:
            decoded = payload
        app_handle.emit(event, decoded)

    @staticmethod
    def emit_payload(app_handle: ElectronAppHandle, event: str, payload: Any) -> None:
        # Dict payloads skip the dumps->loads round trip emit_str needs;
        # write_line encodes exactly once on the way to stdout.
        app_handle.emit(event, payload)


def sync_profile_projection_for_electron_startup() -> None:
    """Repair Lens -> Egregore profile mirrors before Electron serves invokes.

    Electron launches a long-lived Python bridge directly. If a saved Lens
    profile was created before profile projection included dependent provider
    and scaffold records, the runtime can see the profile id while native
    Egregore profile resolution still falls back or fails. Tauri command
    handlers hit the same profile manager on writes; Electron also needs this
    startup reconciliation for already-saved profiles.
    """

    from lens.profile_manager import DEFAULT_PROFILE_MANAGER

    manager = DEFAULT_PROFILE_MANAGER
    for scaffold_profile_id in manager.scaffold_profile_ids():
        data = manager.read_scaffold_profile(scaffold_profile_id)
        if data is None:
            continue
        manager.sync_scaffold_profile(scaffold_profile_id, data)
    for profile_id in manager.profile_ids():
        data = manager.read_profile(profile_id)
        if data is None:
            continue
        manager.sync_agent_profile(profile_id, data)


def write_line(payload: dict[str, Any]) -> None:
    compacted = compact_for_bridge(payload)
    encoded = json.dumps(compacted, separators=(",", ":"))
    if len(encoded) > MAX_BRIDGE_LINE_CHARS:
        logger.warning(
            "Electron bridge payload too large after first compaction: type=%s event=%s chars=%s",
            payload.get("type"),
            payload.get("event"),
            len(encoded),
        )
        compacted = compact_for_bridge(
            payload,
            max_string_chars=max(20000, MAX_BRIDGE_STRING_CHARS // 10),
            max_list_items=max(100, MAX_BRIDGE_LIST_ITEMS // 10),
        )
        encoded = json.dumps(compacted, separators=(",", ":"))
    if len(encoded) > MAX_BRIDGE_LINE_CHARS:
        logger.error(
            "Electron bridge dropping oversized payload: type=%s event=%s chars=%s limit=%s",
            payload.get("type"),
            payload.get("event"),
            len(encoded),
            MAX_BRIDGE_LINE_CHARS,
        )
        if payload.get("type") == "response":
            fallback = {
                "type": "response",
                "id": payload.get("id"),
                "ok": False,
                "error": "Electron bridge response exceeded UI transport limit",
            }
        else:
            fallback = {
                "type": payload.get("type"),
                "event": payload.get("event"),
                "payload": {
                    "lens_truncated": True,
                    "reason": "electron_bridge_payload_too_large",
                    "encoded_chars": len(encoded),
                },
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
    """Bound UI transport payloads before they enter Electron's V8 heap.

    This is deliberately a bridge/display guard. It does not mutate the
    backend history, snapshots, or scaffold state; it only prevents stdout JSON
    lines from carrying multi-megabyte scaffold/tool blobs into Electron.
    """
    if depth > MAX_BRIDGE_DEPTH:
        return {"lens_truncated": True, "reason": "max_bridge_depth"}
    if isinstance(value, BaseModel):
        return compact_for_bridge(
            value.model_dump(),
            max_string_chars=max_string_chars,
            max_list_items=max_list_items,
            depth=depth + 1,
        )
    if isinstance(value, str):
        if len(value) <= max_string_chars:
            return value
        head = value[:max_string_chars]
        return (
            f"{head}\n...[truncated {len(value) - max_string_chars:,} chars "
            "for Electron UI transport; canonical backend data is unchanged]"
        )
    if isinstance(value, list):
        limited = value[:max_list_items]
        out = [
            compact_for_bridge(
                item,
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                depth=depth + 1,
            )
            for item in limited
        ]
        if len(value) > max_list_items:
            out.append(
                {
                    "lens_truncated": True,
                    "reason": "max_bridge_list_items",
                    "remaining_items": len(value) - max_list_items,
                }
            )
        return out
    if isinstance(value, (tuple, set)):
        return compact_for_bridge(
            list(value),
            max_string_chars=max_string_chars,
            max_list_items=max_list_items,
            depth=depth + 1,
        )
    if isinstance(value, dict):
        return {
            str(k): compact_for_bridge(
                v,
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                depth=depth + 1,
            )
            for k, v in value.items()
        }
    if hasattr(value, "model_dump"):
        try:
            return compact_for_bridge(
                value.model_dump(),
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                depth=depth + 1,
            )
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
    if isinstance(value, list):
        return [serialize(v) for v in value]
    if isinstance(value, tuple):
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


def resolve_command(command: str) -> Any:
    """Resolve commands exported directly by lens or registered in shards.

    Tauri dispatches through pytauri's command handler. Electron uses this
    JSON-line bridge, so it must consult the same command registry instead of
    only looking for module-level functions.
    """
    try:
        return getattr(lens, command)
    except AttributeError:
        bridge = lens.bridge
        registry = getattr(getattr(bridge, "commands", None), "_registered_commands", {})
        fn = registry.get(command) if isinstance(registry, dict) else None
        if fn is None:
            # lens.__getattr__ raises AttributeError(name), which the invoke
            # wrapper would render as the unhelpful "command: command".
            raise AttributeError(f"unknown bridge command '{command}'") from None
        return fn


def build_kwargs(
    command: str,
    args: dict[str, Any],
    app_handle: ElectronAppHandle,
    fn: Any | None = None,
) -> dict[str, Any]:
    fn = fn or resolve_command(command)
    kwargs: dict[str, Any] = {}
    for name, param in inspect.signature(fn).parameters.items():
        if name == "app_handle":
            kwargs[name] = app_handle
            continue
        if name == "body":
            annotation = param.annotation
            if isinstance(annotation, str):
                annotation = getattr(lens, annotation)
            kwargs[name] = annotation(**args)
            continue
        if name in args:
            kwargs[name] = args[name]
    return kwargs


async def invoke(message: dict[str, Any], app_handle: ElectronAppHandle) -> None:
    request_id = message.get("id")
    command = str(message.get("command") or "")
    args = message.get("args") or {}
    try:
        fn = resolve_command(command)
        result = await fn(**build_kwargs(command, args, app_handle, fn))
        write_line(
            {
                "type": "response",
                "id": request_id,
                "ok": True,
                "result": serialize(result),
            }
        )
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
    app_handle = ElectronAppHandle()
    lens.Emitter = ElectronEmitter
    bridge = lens.bridge
    bridge.Emitter = ElectronEmitter
    try:
        bridge.log_bridge.Emitter = ElectronEmitter
    except Exception:
        pass
    try:
        sync_profile_projection_for_electron_startup()
    except Exception:
        logger.exception("Electron profile projection startup sync failed")
    await read_stdin(app_handle)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        os._exit(0)
