"""TDD for the local-daemon terminal bridge codec + endpoint-manifest reader.

Wire format is byte-for-byte compatible with the Nexus daemon
`core/crates/nexus/src/daemon/terminal_socket.rs`:
frame = [kind:u8][len:u32 big-endian][payload]; kinds AUTH=0x01 INPUT=0x02
RESIZE=0x03 HELLO=0x10 OUTPUT=0x11 ERROR=0x7f; MAX_FRAME_LEN=16 MiB; Resize
payload = cols:u16 BE + rows:u16 BE; Auth/Hello/Error = utf-8 bytes.
"""

import json

import pytest

from lens_nexus_plugin.terminal import (
    FRAME_AUTH,
    FRAME_HELLO,
    FRAME_INPUT,
    FRAME_OUTPUT,
    FRAME_RESIZE,
    MAX_FRAME_LEN,
    TerminalEndpoint,
    decode_resize,
    encode_auth,
    encode_frame,
    encode_hello,
    encode_input,
    encode_resize,
    read_terminal_endpoint_manifest,
    safe_session_id,
    terminal_endpoint_manifest_dir,
)


def test_encode_frame_wire_format():
    # [kind=0x01][len=3 BE][b"tok"]
    assert encode_frame(FRAME_AUTH, b"tok") == b"\x01\x00\x00\x00\x03tok"


def test_encode_auth_hello_input():
    assert encode_auth("tok") == b"\x01\x00\x00\x00\x03tok"
    assert encode_hello("s1") == b"\x10\x00\x00\x00\x02s1"
    assert encode_input(b"ls\n") == b"\x02\x00\x00\x00\x03ls\n"


def test_encode_resize_big_endian():
    # cols=80 -> 0x0050, rows=24 -> 0x0018
    assert encode_resize(80, 24) == b"\x03\x00\x00\x00\x04\x00\x50\x00\x18"


def test_decode_resize_roundtrip():
    payload = encode_resize(120, 40)[5:]  # strip [kind][len]
    assert decode_resize(payload) == (120, 40)


def test_decode_resize_rejects_wrong_length():
    with pytest.raises(ValueError):
        decode_resize(b"\x00\x01\x02")


def test_encode_frame_rejects_oversized():
    with pytest.raises(ValueError):
        encode_frame(FRAME_OUTPUT, b"\x00" * (MAX_FRAME_LEN + 1))


def test_safe_session_id_matches_daemon():
    # daemon maps '/', ':', '.' -> '-'
    assert safe_session_id("current:f4.21/9") == "current-f4-21-9"
    assert safe_session_id("s_integrator") == "s_integrator"


def test_read_manifest(tmp_path):
    (tmp_path / "s_integrator.json").write_text(
        json.dumps(
            {"session_id": "s_integrator", "path": "/tmp/s_integrator.sock", "token": "tok123"}
        )
    )
    ep = read_terminal_endpoint_manifest("s_integrator", manifest_dir=str(tmp_path))
    assert ep == TerminalEndpoint(
        session_id="s_integrator", path="/tmp/s_integrator.sock", token="tok123"
    )


def test_read_manifest_applies_safe_session_id(tmp_path):
    (tmp_path / "current-abc.json").write_text(
        json.dumps(
            {"session_id": "current:abc", "path": "/tmp/x.sock", "token": "t"}
        )
    )
    ep = read_terminal_endpoint_manifest("current:abc", manifest_dir=str(tmp_path))
    assert ep is not None and ep.path == "/tmp/x.sock"


def test_read_manifest_missing_returns_none(tmp_path):
    assert read_terminal_endpoint_manifest("nope", manifest_dir=str(tmp_path)) is None


def test_read_manifest_rejects_mismatched_session_id(tmp_path):
    # stale/crossed manifest: file for s_integrator but session_id says s_other
    (tmp_path / "s_integrator.json").write_text(
        json.dumps({"session_id": "s_other", "path": "/tmp/x.sock", "token": "t"})
    )
    assert read_terminal_endpoint_manifest("s_integrator", manifest_dir=str(tmp_path)) is None


def test_read_manifest_rejects_missing_session_id(tmp_path):
    (tmp_path / "s_integrator.json").write_text(
        json.dumps({"path": "/tmp/x.sock", "token": "t"})
    )
    assert read_terminal_endpoint_manifest("s_integrator", manifest_dir=str(tmp_path)) is None


def test_manifest_dir_honors_env(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_TERMINAL_MANIFEST_DIR", str(tmp_path))
    assert str(terminal_endpoint_manifest_dir()) == str(tmp_path)


# --- Step 3: attach lifecycle against a fake daemon UDS ---------------------

import asyncio  # noqa: E402
import base64  # noqa: E402

from lens_nexus_plugin.terminal import (  # noqa: E402
    FRAME_INPUT,
    FRAME_RESIZE,
    TerminalAttach,
    read_frame,
)


async def _wait_until(pred, timeout=1.0):
    loop = asyncio.get_event_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if pred():
            return
        await asyncio.sleep(0.005)
    raise AssertionError("condition not met within timeout")


def test_terminal_manifest_follows_local_gateway_home(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "isolated"))
    monkeypatch.delenv("NEXUS_TERMINAL_MANIFEST_DIR", raising=False)
    assert terminal_endpoint_manifest_dir() == tmp_path / "isolated" / "terminal-endpoints"


def test_attach_handshake_output_exit(tmp_path):
    async def scenario():
        sock = str(tmp_path / "t.sock")
        got = {}

        async def handle(reader, writer):
            got["auth"] = await read_frame(reader)
            got["hello"] = await read_frame(reader)
            writer.write(encode_frame(FRAME_OUTPUT, b"hello "))
            writer.write(encode_frame(FRAME_OUTPUT, b"world\r\n"))
            await writer.drain()
            await asyncio.sleep(0.2)

        server = await asyncio.start_unix_server(handle, path=sock)
        emitted = []
        ep = TerminalEndpoint(session_id="s1", path=sock, token="tok")
        attach = await TerminalAttach.open(ep, emitted.append, attach_id="a1")
        await attach.start()

        await _wait_until(
            lambda: len([e for e in emitted if e["kind"] == "output"]) == 2
        )
        assert got["auth"] == (FRAME_AUTH, b"tok")
        assert got["hello"] == (FRAME_HELLO, b"s1")
        outs = [e for e in emitted if e["kind"] == "output"]
        assert [base64.b64decode(o["chunk"]) for o in outs] == [b"hello ", b"world\r\n"]
        assert [o["seq"] for o in outs] == [1, 2]
        assert all(o["attachId"] == "a1" for o in outs)

        await attach.close()
        exits = [e for e in emitted if e["kind"] == "exit"]
        assert len(exits) == 1 and exits[0]["seq"] >= 3
        server.close()
        await server.wait_closed()

    asyncio.run(scenario())


def test_attach_emits_daemon_declared_size_before_snapshot_output(tmp_path):
    """The daemon declares the pty's authoritative size (a Resize frame) ahead of the
    screen-snapshot Output on attach; the read loop must surface it, ordered first, so
    the renderer sizes its grid before painting."""

    async def scenario():
        sock = str(tmp_path / "t3.sock")

        async def handle(reader, writer):
            await read_frame(reader)  # auth
            await read_frame(reader)  # hello
            writer.write(encode_resize(123, 41))
            writer.write(encode_frame(FRAME_OUTPUT, b"\x1b[H\x1b[2Jsnapshot"))
            await writer.drain()
            await asyncio.sleep(0.2)

        server = await asyncio.start_unix_server(handle, path=sock)
        emitted = []
        ep = TerminalEndpoint(session_id="s1", path=sock, token="tok")
        attach = await TerminalAttach.open(ep, emitted.append, attach_id="a3")
        await attach.start()

        await _wait_until(
            lambda: any(e["kind"] == "output" for e in emitted)
        )
        kinds = [e["kind"] for e in emitted]
        assert kinds.index("resize") < kinds.index("output")
        resize = next(e for e in emitted if e["kind"] == "resize")
        assert (resize["cols"], resize["rows"]) == (123, 41)

        await attach.close()
        server.close()
        await server.wait_closed()

    asyncio.run(scenario())


def test_attach_input_and_resize_reach_daemon(tmp_path):
    async def scenario():
        sock = str(tmp_path / "t2.sock")
        frames = []
        done = asyncio.Event()

        async def handle(reader, writer):
            await read_frame(reader)  # auth
            await read_frame(reader)  # hello
            frames.append(await read_frame(reader))  # input
            frames.append(await read_frame(reader))  # resize
            done.set()

        server = await asyncio.start_unix_server(handle, path=sock)
        ep = TerminalEndpoint(session_id="s1", path=sock, token="tok")
        attach = await TerminalAttach.open(ep, lambda e: None, attach_id="a2")

        await attach.write_input(b"echo hi\n")
        await attach.write_resize(100, 30)
        await asyncio.wait_for(done.wait(), 1.0)

        assert frames[0] == (FRAME_INPUT, b"echo hi\n")
        assert frames[1][0] == FRAME_RESIZE
        assert decode_resize(frames[1][1]) == (100, 30)

        await attach.close()
        server.close()
        await server.wait_closed()

    asyncio.run(scenario())


def test_attach_open_times_out_when_dial_hangs(monkeypatch, tmp_path):
    async def hanging_open_unix_connection(_path):
        await asyncio.sleep(10)

    monkeypatch.setattr(asyncio, "open_unix_connection", hanging_open_unix_connection)
    ep = TerminalEndpoint(session_id="s1", path=str(tmp_path / "hung.sock"), token="tok")

    async def scenario():
        with pytest.raises(TimeoutError, match="timed out"):
            await TerminalAttach.open(ep, lambda _e: None, attach_id="a_hang", timeout=0.05)

    asyncio.run(scenario())


def test_large_output_frame_chunks_below_bridge_string_limit(monkeypatch, tmp_path):
    """Frames >375 KB previously base64-encoded past electron_bridge's 500,000-char
    limit, getting truncated to 500,079 chars and dropped by renderer atob().
    Verify large frames split into bridge-safe valid base64 chunks and round-trip."""
    from lens.electron_bridge import MAX_BRIDGE_STRING_CHARS, compact_for_bridge
    from lens_nexus_plugin.terminal.terminal import MAX_OUTPUT_RAW_BYTES

    logged: list[dict] = []
    monkeypatch.setattr("lens.trace_context.emit_lens_nexus_event", lambda **kw: logged.append(kw))

    big_payload = bytes(i % 251 for i in range(600_000))
    assert len(base64.b64encode(big_payload)) > MAX_BRIDGE_STRING_CHARS

    async def scenario():
        sock = str(tmp_path / "t_big.sock")

        async def handle(reader, writer):
            await read_frame(reader)  # auth
            await read_frame(reader)  # hello
            writer.write(encode_frame(FRAME_OUTPUT, big_payload))
            await writer.drain()
            await asyncio.sleep(0.2)

        server = await asyncio.start_unix_server(handle, path=sock)
        emitted = []
        ep = TerminalEndpoint(session_id="s_big", path=sock, token="tok")
        attach = await TerminalAttach.open(ep, emitted.append, attach_id="a_big")
        await attach.start()

        expected_parts = (len(big_payload) + MAX_OUTPUT_RAW_BYTES - 1) // MAX_OUTPUT_RAW_BYTES
        await _wait_until(
            lambda: len([e for e in emitted if e["kind"] == "output"]) == expected_parts
        )
        outs = [e for e in emitted if e["kind"] == "output"]
        assert len(outs) == expected_parts == 4
        assert [o["seq"] for o in outs] == [1, 2, 3, 4]
        reconstructed = bytearray()
        for o in outs:
            sanitized = compact_for_bridge(o)
            chunk = sanitized["chunk"]
            assert len(chunk) < MAX_BRIDGE_STRING_CHARS
            assert "truncated" not in chunk
            reconstructed.extend(base64.b64decode(chunk, validate=True))
        assert bytes(reconstructed) == big_payload

        await attach.close()
        server.close()
        await server.wait_closed()

    asyncio.run(scenario())
    assert any(
        ev.get("event") == "terminal.output.chunked"
        and ev.get("data", {}).get("rawBytes") == 600_000
        and ev.get("data", {}).get("parts") == 4
        for ev in logged
    )
