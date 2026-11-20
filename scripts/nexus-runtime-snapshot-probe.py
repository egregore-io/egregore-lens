#!/usr/bin/env python3
"""Explicit disposable-server acceptance gate using Lens's portable WS reader.

Required inherited environment: NEXUS_PROBE_GATEWAY_URL, NEXUS_PROBE_BEARER,
NEXUS_PROBE_AGENT_ID, NEXUS_PROBE_ARTIFACT, NEXUS_PROBE_EXPECTED_PHASE.
The server must hold the selected artifact phase stable for two connections.
No operator discovery, writes, conversation attachment or provider calls.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/lens.nexus"))

from lens_nexus.config import NexusAuth, normalize_gateway_url
from lens_nexus.transport.runtime_snapshots import RuntimeSnapshotStream


class ProbeFailure(Exception):
    pass


async def read_once(gateway, agent, bearer, expected):
    stream = RuntimeSnapshotStream(gateway, agent, auth=NexusAuth(bearer=bearer, gateway=gateway))
    result = asyncio.get_running_loop().create_future()

    def receive(event):
        if result.done():
            return
        if event["kind"] == "disconnected":
            result.set_exception(ProbeFailure("reader disconnected before canonical hydration"))
        elif event["kind"] == "frame":
            frame = event["frame"]
            if frame["t"] != "runtime.snapshot":
                result.set_exception(ProbeFailure("canonical runtime is unavailable"))
                return
            row = next((r for r in frame["runtimes"] if r["runtimeId"] == expected["runtimeId"]), None)
            if row is None:
                result.set_exception(ProbeFailure("expected runtime absent from snapshot"))
                return
            for field in ("runtimeId", "agentId", "harness", "active", "presence", "modelReport"):
                if row.get(field) != expected[field]:
                    result.set_exception(ProbeFailure(f"canonical {field} differs from artifact"))
                    return
            result.set_result(frame["subscriptionId"])

    task = asyncio.create_task(stream.run(receive))
    try:
        done, _ = await asyncio.wait((task, result), timeout=15, return_when=asyncio.FIRST_COMPLETED)
        if result not in done:
            raise ProbeFailure("reader ended or exceeded 15s hydration deadline")
        return result.result()
    finally:
        stream.invalidate()
        result.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def main():
    values = {key: os.environ.get(f"NEXUS_PROBE_{key}", "") for key in
              ("GATEWAY_URL", "BEARER", "AGENT_ID", "ARTIFACT", "EXPECTED_PHASE")}
    if not all(values.values()):
        raise ProbeFailure("required probe environment is missing")
    url = urlsplit(values["GATEWAY_URL"])
    if url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
        raise ProbeFailure("Gateway must be a loopback base URL without embedded credentials")
    gateway = normalize_gateway_url(values["GATEWAY_URL"])
    if values["EXPECTED_PHASE"] not in ("fresh", "newer", "stopped"):
        raise ProbeFailure("unknown expected artifact phase")
    raw = Path(values["ARTIFACT"]).read_bytes()
    expected = json.loads(raw)["expected"][values["EXPECTED_PHASE"]]
    if expected["agentId"] != values["AGENT_ID"] or not isinstance(expected.get("modelReport"), dict):
        raise ProbeFailure("artifact owner/report does not match requested probe")
    subscriptions = []
    for _ in range(2):
        subscriptions.append(await read_once(gateway, values["AGENT_ID"], values["BEARER"], expected))
    if subscriptions[0] == subscriptions[1]:
        raise ProbeFailure("reconnect reused a subscription identity")
    print(json.dumps({"result": "pass", "connections": 2, "exactReport": True,
                      "reportRevision": expected["modelReport"]["reportRevision"],
                      "artifactSha256": hashlib.sha256(raw).hexdigest()}))


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        # Never print arbitrary exception text: transport/config failures may contain credentials.
        print(str(error) if isinstance(error, ProbeFailure) else "probe failed: invalid input or transport", file=sys.stderr)
        sys.exit(1)
