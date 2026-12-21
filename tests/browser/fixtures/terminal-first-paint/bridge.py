"""Private native fixture; no live Nexus home, agent, Gateway, credentials or vendor launch.

Replays a sanitized captured screen via the product TerminalAttach class. The early mode
reproduces f7cf4developer's reader-before-IPC-result ordering. The deferred mode uses C18 readiness.
"""
import asyncio
import base64
import json
import os
from pathlib import Path
import sys
import uuid

from lens_nexus_plugin.terminal import (
    FRAME_AUTH, FRAME_HELLO, FRAME_INPUT, FRAME_OUTPUT, FRAME_RESIZE,
    TerminalAttach, TerminalEndpoint, encode_frame, encode_resize, read_frame,
)


def emit(value):
    print(json.dumps(value), flush=True)


async def main():
    root, captured = Path(sys.argv[1]), Path(sys.argv[2])
    root.mkdir(parents=True, exist_ok=True)
    lines = captured.read_text().splitlines()
    # Coherent screen serialization from the sanitized text capture. No query/input escapes.
    snapshot = "\x1b[2J\x1b[H" + "\r\n".join(lines) + "\x1b[36;3H"
    attachments = {}
    peers = set()
    latest_tail = b"? for shortcuts     recorded status delta"
    counters = {"clientFrameKinds": [], "inputCount": 0, "resizeCount": 0, "early": 0, "deferred": 0}

    async def peer(reader, writer):
        try:
            auth, hello = await read_frame(reader), await read_frame(reader)
            assert auth == (FRAME_AUTH, b"private-fixture-token")
            assert hello == (FRAME_HELLO, b"s_private_fixture")
            counters["clientFrameKinds"].extend([auth[0], hello[0]])
            peers.add(writer)
            writer.write(encode_resize(120, 38))
            writer.write(encode_frame(FRAME_OUTPUT, snapshot.encode() + b"\x1b[38;1H" + latest_tail))
            await writer.drain()
            await asyncio.sleep(.25)
            writer.write(encode_frame(FRAME_OUTPUT, b"\x1b[38;1H" + latest_tail))
            await writer.drain()
            while frame := await read_frame(reader):
                counters["clientFrameKinds"].append(frame[0])
                counters["inputCount"] += int(frame[0] == FRAME_INPUT)
                counters["resizeCount"] += int(frame[0] == FRAME_RESIZE)
        except ConnectionError:
            pass
        finally:
            peers.discard(writer)
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionError:
                pass

    path = root / "terminal.sock"
    server = await asyncio.start_unix_server(peer, path=str(path))

    async def invoke(request):
        nonlocal latest_tail
        identity = request["id"]
        try:
            verb, args = request["verb"], request.get("args", {})
            if verb == "terminal_attach":
                attach_id = uuid.uuid4().hex
                attach = await TerminalAttach.open(TerminalEndpoint("s_private_fixture", str(path), "private-fixture-token"), lambda frame: emit({"type":"terminal","frame":frame}), attach_id)
                attachments[attach_id] = attach
                if request.get("mode") == "early":
                    counters["early"] += 1
                    await attach.start()
                    await asyncio.sleep(.08)  # the first snapshot predates the IPC result
                else:
                    counters["deferred"] += 1
                result = {"attachId":attach_id}
            elif verb == "terminal_start":
                await attachments[args["attachId"]].start()
                result = {"ok":True}
            elif verb == "terminal_detach":
                attach = attachments.pop(args["attachId"], None)
                if attach:
                    await attach.close()
                result = {"ok":True}
            elif verb in {"terminal_input", "terminal_resize"}:
                raise AssertionError("native view must never type or resize")
            elif verb == "burst":
                latest_tail = b"burst delivered"
                frame = encode_frame(FRAME_OUTPUT, b"\x00" * 300_000 + b"\x1b[38;1H\x1b[2K" + latest_tail)
                for writer in list(peers):
                    if not writer.is_closing():
                        writer.write(frame)
                        await writer.drain()
                result = {"bytes":300_000}
            elif verb == "stats":
                result = {**counters, "attachments":len(attachments), "pythonPid":os.getpid()}
            else:
                raise ValueError("unexpected fixture verb")
            emit({"type":"result","id":identity,"result":result})
        except Exception as error:
            emit({"type":"result","id":identity,"error":str(error)})

    pending = set()
    try:
        while line := await asyncio.to_thread(sys.stdin.readline):
            task = asyncio.create_task(invoke(json.loads(line)))
            pending.add(task)
            task.add_done_callback(pending.discard)
    finally:
        for attach in attachments.values():
            await attach.close()
        server.close()
        await server.wait_closed()
        await asyncio.gather(*pending, return_exceptions=True)


asyncio.run(main())
