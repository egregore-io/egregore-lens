#!/usr/bin/env python3
"""Explicit Gateway-SSE artifact -> real Lens parser -> native PACT gate.

Requires an artifact and a NEW disposable output directory. No Gateway requests,
operator discovery, history repair, input submission, or application reload.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/lens.nexus"))

from lens_nexus_plugin.pact.pact_recorder import PactRecorder
from lens_nexus_plugin.projections.observe import ObserveReader
import aiohttp
import pactree


class ArtifactSocket:
    close_code = 1006

    def __init__(self, artifact, chunks):
        self.bound = {"t": "session.bound", "agentId": artifact["agentId"],
                      "sessionId": artifact["sessionId"]}
        self.chunks = chunks
        self.exhausted = asyncio.Event()

    async def __aiter__(self):
        yield SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(self.bound))
        for chunk in self.chunks:
            for line in chunk.splitlines():
                if line.startswith("data: "):
                    yield SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=line[6:])
        self.exhausted.set()
        await asyncio.Event().wait()

    async def send_json(self, _):
        raise AssertionError("recording cannot send input or controls")


async def phase(root, artifact, name, previous):
    committed = threading.Event()
    recorder = PactRecorder(root)
    recorder.set_on_commit(lambda _: committed.set())
    # Instantiate the real reader without starting its operator-facing sockets.
    # Only its read-only recording receive loop is run against captured SSE.
    with patch("threading.Thread.start"):
        reader = ObserveReader("http://127.0.0.1:19999", {}, "disposable", recorder=recorder,
                               expected_agent_id=artifact["agentId"],
                               expected_session_id=artifact["sessionId"])
    reader._pending_inputs = {"unchanged": {"t": "steer", "text": "not submitted"}}
    before = json.dumps(reader._pending_inputs, sort_keys=True)
    query = parse_qs(urlsplit(reader._ws_url()).query)
    assert query["replay"] == ["retained"]
    assert query.get("after") == (None if previous is None else [previous])
    socket = ArtifactSocket(artifact, artifact[name])
    task = asyncio.create_task(reader._receive_recording_messages(socket))
    try:
        deadline = time.monotonic() + 30
        while not committed.is_set():
            assert time.monotonic() < deadline, "native recording commit deadline"
            assert not reader._recording_stalled, recorder.error("disposable")
            assert not task.done(), "recording ended before native commit"
            await asyncio.sleep(0.02)
        await asyncio.wait_for(socket.exhausted.wait(), 2)
        assert recorder.cursor("disposable") == artifact[name + "Cursor"]
        assert not reader._events and not reader._pending_record_turns
        assert json.dumps(reader._pending_inputs, sort_keys=True) == before
        assert recorder.error("disposable") is None
    finally:
        reader._stop.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        recorder.stop()


async def run(artifact_path, root):
    raw = artifact_path.read_bytes()
    artifact = json.loads(raw)
    assert all(artifact.get(key) for key in
               ("agentId", "sessionId", "fresh", "resumed", "freshCursor", "resumedCursor"))
    root.mkdir(parents=True, exist_ok=False)
    await phase(root, artifact, "fresh", None)
    await phase(root, artifact, "resumed", artifact["freshCursor"])
    # A new reader/writer owner must see exactly the two committed turn receipts.
    handle = pactree.open_handle(root / "disposable/pact/session.pact", branch_id="main")
    try:
        page = handle.extensions(kind="pactree.append.receipt.v1", direction="before", limit=10)
        facts = [row["record"]["payload"] for row in page["rows"]]
        assert [row["checkpoint"] for row in facts] == [artifact["freshCursor"], artifact["resumedCursor"]]
        assert handle.info()["revision"] == 2
        row_ids = [row_id for fact in facts for row_id in fact["row_ids"]]
        assert len(row_ids) == len(set(row_ids)) == 2
    finally:
        handle.close()
    print(json.dumps({"result": "pass", "nativeCommits": 2, "uniqueRows": 2,
                      "artifactSha256": hashlib.sha256(raw).hexdigest()}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact", type=Path)
    parser.add_argument("new_disposable_directory", type=Path)
    arguments = parser.parse_args()
    asyncio.run(run(arguments.artifact, arguments.new_disposable_directory))
