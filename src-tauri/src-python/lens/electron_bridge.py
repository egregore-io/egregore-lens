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


logger = logging.getLogger(__name__)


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


def write_line(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def serialize(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump()
    if isinstance(value, list):
        return [serialize(v) for v in value]
    if isinstance(value, (tuple, set)):
        return [serialize(v) for v in value]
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
            raise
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
                "error": str(exc),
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
    await read_stdin(app_handle)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        os._exit(0)
