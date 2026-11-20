"""Disposable real Electron/interop host for the TypeScript integration test.

Only fixture installation is direct. Every subsequent operation uses the
production InteropService registry, Electron scheduler, and stdout serializer.
No runtime app, providers, Gateway, or installed plugin services are started.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

# Exercise the production four-worker limit even when a developer's shell has
# unrelated Electron tuning. read_stdin constructs the real InvokeScheduler.
os.environ["LENS_BRIDGE_MAX_INVOKE_CONCURRENCY"] = "4"

from lens.electron_bridge import ElectronAppHandle, read_stdin, write_line
from lens.plugin.host import BackendHost
from lens.plugin.interop import InteropBroker, OperationContext
from lens.plugin.interop_commands import InteropService
from lens.plugin.manifest import PluginManifest


def manifests() -> tuple[dict, dict]:
    input_schema = {
        "type": "object",
        "properties": {"value": {"type": "string", "maxLength": 4096}},
        "required": ["value"],
        "additionalProperties": False,
    }
    output_schema = {
        "type": "object",
        "properties": {
            "value": {"type": "string", "maxLength": 4096},
            "caller": {"type": "string", "maxLength": 128},
            "via": {"type": "string", "enum": ["frontend", "backend"]},
        },
        "required": ["value", "caller", "via"],
        "additionalProperties": False,
    }
    operations = [
        {
            "id": operation,
            "title": operation.title(),
            "description": "Return the explicitly supplied fixture value",
            "effect": "read",
            "permission": {
                "title": "Read fixture values",
                "description": "Permit this consumer to read fixture values",
            },
            "inputSchema": input_schema,
            "outputSchema": output_schema,
            "handler": handler,
        }
        for operation, handler in (
            ("echo", "frontend"), ("held", "frontend"), ("backend", "backend")
        )
    ]
    consumer = {
        "id": "fixture.consumer",
        "name": "Fixture consumer",
        "version": "1.0.0",
        "contributes": {},
        "capabilities": ["plugins:discover", "plugins:invoke"],
        "interop": {
            "dependencies": [{
                "pluginId": "fixture.provider",
                "contractId": "fixture.echo",
                "majorVersion": 1,
                "feature": "Read fixture values",
                "reason": "Verify the actual cross-language host boundary",
                "required": False,
                "operations": ["echo", "held", "backend"],
            }],
        },
    }
    provider = {
        "id": "fixture.provider",
        "name": "Fixture provider",
        "version": "1.0.0",
        "contributes": {},
        "capabilities": [],
        "interop": {
            "exports": [{
                "contractId": "fixture.echo",
                "majorVersion": 1,
                "title": "Fixture values",
                "operations": operations,
            }],
        },
    }
    return consumer, provider


async def echo_backend(args: dict, context: OperationContext) -> dict:
    if context.cancelled.is_set():
        raise asyncio.CancelledError
    return {"value": args["value"], "caller": context.caller_id, "via": "backend"}


async def main() -> None:
    # Never permit a missing test environment to touch the real Lens store.
    root = Path(os.environ["LENS_DATA_HOME"])
    if not root.is_absolute():
        raise ValueError("The integration fixture requires an absolute LENS_DATA_HOME")
    consumer, provider = manifests()
    broker = InteropBroker(root / "plugin-interop" / "authority.sqlite3")
    try:
        for manifest in (consumer, provider):
            broker.install(manifest, "fixture-install:" + manifest["id"])
        host = BackendHost(PluginManifest.model_validate(provider), interop=broker)
        host.export_operation("fixture.echo", 1, "backend", echo_backend)
        InteropService(broker)
        write_line({
            "type": "event",
            "event": "fixture.ready",
            "payload": {"consumer": consumer, "provider": provider, "workers": 4},
        })
        await read_stdin(ElectronAppHandle())
    finally:
        # read_stdin closes/joins its scheduler on EOF. Join any still-owned
        # backend tasks before closing SQLite; no child process is launched.
        pending = [item.task for item in broker.invocations.values()
                   if item.task is not None and not item.task.done()]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        broker.close()


if __name__ == "__main__":
    asyncio.run(main())
