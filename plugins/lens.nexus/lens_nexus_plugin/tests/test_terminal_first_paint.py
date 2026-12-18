"""Initial screen delivery is held until the exact renderer attachment is ready.

Uses private sockets/processes only: no live daemon, Gateway, vendor or PTY input.
"""
import asyncio
import base64
import os
import sys

from lens_nexus_plugin.terminal import (
    FRAME_AUTH, FRAME_HELLO, FRAME_OUTPUT, TerminalAttach, TerminalEndpoint,
    encode_frame, encode_resize, read_frame,
)
from lens_nexus_plugin.terminal.terminal import SubprocessTerminalAttach


def test_current_screen_waits_for_ready_and_preserves_size_snapshot_delta_order(tmp_path):
    async def scenario():
        emitted = []
        sent = asyncio.Event()
        peer_closed = asyncio.Event()
        received = []
        snapshot = b"\x1b[H\x1b[2JAGENT HEADER\r\nCURRENT BODY\r\n? for shortcuts"

        async def peer(reader, writer):
            try:
                received.append(await read_frame(reader))
                received.append(await read_frame(reader))
                writer.write(encode_resize(120, 38))
                writer.write(encode_frame(FRAME_OUTPUT, snapshot))
                writer.write(encode_frame(FRAME_OUTPUT, b"\x1b[38;1Hstatus delta"))
                await writer.drain()
                sent.set()
                assert await read_frame(reader) is None, "view attachment must not type or resize"
            finally:
                writer.close()
                await writer.wait_closed()
                peer_closed.set()

        path = str(tmp_path / "initial.sock")
        server = await asyncio.start_unix_server(peer, path=path)
        attach = None
        try:
            attach = await TerminalAttach.open(TerminalEndpoint("s_initial", path, "fixture"), emitted.append, "initial")
            await asyncio.wait_for(sent.wait(), 1)
            await asyncio.sleep(.025)
            assert emitted == [], "initial size/snapshot escaped before the renderer knew its attach ID"
            await attach.start()
            await attach.start()  # idempotent, never a duplicate initial paint
            for _ in range(100):
                if len(emitted) >= 3:
                    break
                await asyncio.sleep(.005)
            assert [e["kind"] for e in emitted] == ["resize", "output", "output"]
            assert (emitted[0]["cols"], emitted[0]["rows"]) == (120, 38)
            assert base64.b64decode(emitted[1]["chunk"]) == snapshot
            assert [e["seq"] for e in emitted] == [1, 2, 3]
            assert all(e["attachId"] == "initial" for e in emitted)
        finally:
            if attach:
                await attach.close()
            await asyncio.wait_for(peer_closed.wait(), 1)
            server.close()
            await server.wait_closed()
        assert received == [(FRAME_AUTH, b"fixture"), (FRAME_HELLO, b"s_initial")]

    asyncio.run(scenario())


def test_hosted_cli_screen_also_waits_for_ready_and_close_does_not_submit():
    async def scenario():
        emitted = []
        attach = await SubprocessTerminalAttach.spawn(
            [sys.executable, "-I", "-S", "-c", "import os,time; os.write(1,b'INITIAL CLI SCREEN\\r\\n'); time.sleep(30)"],
            emitted.append, "cli-initial",
        )
        pid = attach._pid
        try:
            await asyncio.sleep(.1)
            assert emitted == [], "hosted CLI screen escaped before renderer readiness"
            await attach.start()
            for _ in range(100):
                if emitted:
                    break
                await asyncio.sleep(.005)
            assert b"INITIAL CLI SCREEN" in base64.b64decode(emitted[0]["chunk"])
        finally:
            await attach.close()
            try:
                assert attach._pid is None, "closing the viewer must reap its owned CLI child"
            finally:
                if pid:
                    try:
                        await asyncio.to_thread(os.waitpid, pid, 0)
                    except ChildProcessError:
                        pass

    asyncio.run(scenario())


def test_size_or_error_without_initial_output_never_confirms_readiness(tmp_path):
    from lens_nexus_plugin.terminal.terminal import FRAME_ERROR
    import pytest

    async def scenario(error):
        path = str(tmp_path / ("failure.sock" if error else "empty.sock"))
        emitted = []
        received = []

        async def peer(reader, writer):
            received.extend([await read_frame(reader), await read_frame(reader)])
            writer.write(encode_resize(120, 38))
            if error:
                writer.write(encode_frame(FRAME_ERROR, b"fixture authentication refused"))
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_unix_server(peer, path=path)
        attach = await TerminalAttach.open(TerminalEndpoint("s_initial", path, "fixture"), emitted.append, "failed")
        try:
            with pytest.raises(RuntimeError, match="refused|closed"):
                await attach.start()
            assert not any(e["kind"] == "output" for e in emitted)
        finally:
            await attach.close()
            server.close()
            await server.wait_closed()
        assert received == [(FRAME_AUTH, b"fixture"), (FRAME_HELLO, b"s_initial")]

    for error in [False, True]:
        asyncio.run(scenario(error))


def test_closed_unstarted_attach_never_emits_or_revives(tmp_path):
    import pytest

    async def scenario():
        path = str(tmp_path / "closed.sock")
        peer_closed = asyncio.Event()
        emitted = []

        async def peer(reader, writer):
            try:
                await read_frame(reader)
                await read_frame(reader)
                writer.write(encode_frame(FRAME_OUTPUT, b"not subscribed"))
                await writer.drain()
                await reader.read()
            except ConnectionError:
                pass  # closing before reading pending server bytes may reset the socket
            finally:
                writer.close()
                try:
                    await writer.wait_closed()
                except ConnectionError:
                    pass
                peer_closed.set()

        server = await asyncio.start_unix_server(peer, path=path)
        attach = await TerminalAttach.open(TerminalEndpoint("s_initial", path, "fixture"), emitted.append, "closed")
        await attach.close()
        await attach.close()
        with pytest.raises(RuntimeError, match="closed"):
            await attach.start()
        await asyncio.wait_for(peer_closed.wait(), 1)
        assert emitted == []
        server.close()
        await server.wait_closed()

    asyncio.run(scenario())


def test_cancelled_close_still_reaps_owned_unstarted_cli(tmp_path):
    import signal
    import pytest

    async def scenario():
        ready = tmp_path / "ready"
        attach = await SubprocessTerminalAttach.spawn(
            [sys.executable, "-I", "-S", "-c",
             "import signal,time,sys; from pathlib import Path; signal.signal(signal.SIGTERM,signal.SIG_IGN); Path(sys.argv[1]).touch(); time.sleep(30)", str(ready)],
            lambda _event: None, "cancelled-close",
        )
        pid = attach._pid
        try:
            for _ in range(100):
                if ready.exists():
                    break
                await asyncio.sleep(.01)
            assert ready.exists()
            closing = asyncio.create_task(attach.close())
            await asyncio.sleep(.02)
            closing.cancel()
            with pytest.raises(asyncio.CancelledError):
                await closing
            await asyncio.wait_for(attach.close(), 2)
            assert attach._pid is None
            with pytest.raises(RuntimeError, match="closed"):
                await attach.start()
        finally:
            await attach.close()
            if pid:
                try:
                    child, _ = os.waitpid(pid, os.WNOHANG)
                    if not child:
                        os.kill(pid, signal.SIGKILL)
                        await asyncio.to_thread(os.waitpid, pid, 0)
                except ChildProcessError:
                    pass

    asyncio.run(scenario())


def test_subprocess_terminal_applies_wrapper_winsize_without_authoritative_resize_events():
    async def scenario():
        emitted = []
        attach = await SubprocessTerminalAttach.spawn(
            [
                sys.executable,
                "-I",
                "-S",
                "-c",
                "import os, time; s = os.get_terminal_size(0); os.write(1, f'{s.columns}x{s.lines}\\r\\n'.encode()); time.sleep(30)",
            ],
            emitted.append,
            "cli-sized",
            cols=110,
            rows=34,
        )
        pid = attach._pid
        try:
            await asyncio.sleep(0.05)
            assert emitted == [], "initial output must wait for start()"
            await attach.start()
            for _ in range(100):
                if any(e["kind"] == "output" for e in emitted):
                    break
                await asyncio.sleep(0.005)
            outputs = b"".join(
                base64.b64decode(e["chunk"]) for e in emitted if e["kind"] == "output"
            )
            assert b"110x34" in outputs

            await attach.write_resize(132, 42)
            assert os.get_terminal_size(attach._fd) == os.terminal_size((132, 42))
            # Wrapper TIOCSWINSZ / SIGWINCH is local viewport geometry only,
            # never a fabricated authoritative daemon resize boundary.
            assert [e for e in emitted if e["kind"] == "resize"] == []
        finally:
            await attach.close()
            if pid:
                try:
                    await asyncio.to_thread(os.waitpid, pid, 0)
                except ChildProcessError:
                    pass

    asyncio.run(scenario())


def test_subprocess_terminal_holds_old_dimension_output_without_premature_resize_event(tmp_path):
    """T-961 control: when a wrapped CLI holds old-dimension output and delays/omits
    inner resize acknowledgement, write_resize must not emit a synthetic resize event
    ahead of the old-dimension output."""
    async def scenario():
        emitted = []
        release_flag = tmp_path / "release"
        ready_flag = tmp_path / "ready"
        child_script = "\n".join(
            [
                "import os, signal, sys, time",
                "from pathlib import Path",
                "signal.signal(signal.SIGWINCH, signal.SIG_IGN)",
                "os.write(1, b'INITIAL\\r\\n')",
                "Path(sys.argv[1]).touch()",
                "deadline = time.monotonic() + 5",
                "while not Path(sys.argv[2]).exists() and time.monotonic() < deadline:",
                "    time.sleep(0.01)",
                "os.write(1, b'OLD-DIM-ROW\\r\\n')",
                "time.sleep(30)",
            ]
        )
        attach = await SubprocessTerminalAttach.spawn(
            [sys.executable, "-I", "-S", "-c", child_script, str(ready_flag), str(release_flag)],
            emitted.append,
            "cli-delayed-ack",
        )
        pid = attach._pid
        try:
            await attach.start()
            for _ in range(100):
                if ready_flag.exists():
                    break
                await asyncio.sleep(0.01)
            assert ready_flag.exists()

            # Host requests a resize while inner process has not acknowledged and still
            # has old-dimension output pending.
            await attach.write_resize(132, 42)
            assert os.get_terminal_size(attach._fd) == os.terminal_size((132, 42))
            assert [e for e in emitted if e["kind"] == "resize"] == []

            release_flag.touch()
            for _ in range(100):
                joined = b"".join(
                    base64.b64decode(e["chunk"]) for e in emitted if e["kind"] == "output"
                )
                if b"OLD-DIM-ROW" in joined:
                    break
                await asyncio.sleep(0.01)
            joined = b"".join(
                base64.b64decode(e["chunk"]) for e in emitted if e["kind"] == "output"
            )
            assert b"OLD-DIM-ROW" in joined
            assert [e for e in emitted if e["kind"] == "resize"] == []
        finally:
            await attach.close()
            if pid:
                try:
                    await asyncio.to_thread(os.waitpid, pid, 0)
                except ChildProcessError:
                    pass

    asyncio.run(scenario())
