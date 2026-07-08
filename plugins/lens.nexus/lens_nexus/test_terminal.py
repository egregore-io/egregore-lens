"""TDD for the local-daemon terminal bridge codec + endpoint-manifest reader.

Wire format is byte-for-byte compatible with the Nexus daemon
`core/crates/nexus/src/daemon/terminal_socket.rs`:
frame = [kind:u8][len:u32 big-endian][payload]; kinds AUTH=0x01 INPUT=0x02
RESIZE=0x03 HELLO=0x10 OUTPUT=0x11 ERROR=0x7f; MAX_FRAME_LEN=16 MiB; Resize
payload = cols:u16 BE + rows:u16 BE; Auth/Hello/Error = utf-8 bytes.
"""

import json

import pytest

from lens_nexus.terminal import (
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
    assert safe_session_id("s_hugo") == "s_hugo"


def test_read_manifest(tmp_path):
    (tmp_path / "s_hugo.json").write_text(
        json.dumps(
            {"session_id": "s_hugo", "path": "/tmp/s_hugo.sock", "token": "tok123"}
        )
    )
    ep = read_terminal_endpoint_manifest("s_hugo", manifest_dir=str(tmp_path))
    assert ep == TerminalEndpoint(
        session_id="s_hugo", path="/tmp/s_hugo.sock", token="tok123"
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


def test_manifest_dir_honors_env(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_TERMINAL_MANIFEST_DIR", str(tmp_path))
    assert str(terminal_endpoint_manifest_dir()) == str(tmp_path)
