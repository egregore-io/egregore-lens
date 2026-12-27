"""Answer a Lens comment in its thread (the Lens reply command, C39).

    python3 -I lens_reply.py --home <Lens data home> <request id> < reply.txt

The reply is read from stdin (plain text, at most 8000 characters). The reply
key is read from this profile's private credential file, never from the
command line or the message. The reply goes to the running Lens for that
exact data home over its user-only socket; when Lens is not running this
fails and nothing is queued or retried. One reply per key: running the same
command again with the same text prints the same receipt.

Standard library only, so any Python 3 can run it; ``-I`` keeps this file's
directory off ``sys.path``.

Exit status: 0 recorded, 1 refused by Lens, 2 Lens not reachable or bad
usage, 3 the local key could not be read.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import socket
import stat
import struct
import sys
from typing import NoReturn

_REQUEST_ID = re.compile(r"[0-9a-f]{32}")
_HEADER = "lens-comment-reply-v1"
_BODY_MAX_BYTES = 64 * 1024
_FRAME_MAX = 128 * 1024
_TIMEOUT_S = 15.0

_EXPLAIN = {
    "invalid_capability": "this reply key is not valid for this Lens profile",
    "expired": "this reply key has expired",
    "revoked": "this reply key was withdrawn (the thread was closed, or the agent was unlinked)",
    "conflict": "a different reply was already recorded with this key",
    "thread_closed": "the thread is closed",
    "busy": "Lens is busy; run the same command again",
    "store_unavailable": "comments are unavailable in this Lens profile",
    "invalid": "Lens could not read this reply",
    "failed": "Lens could not record the reply",
}


def _fail(status: int, text: str) -> NoReturn:
    sys.stderr.write(f"lens-reply: {text}\n")
    sys.exit(status)


def _read_key(home: str, request_id: str) -> bytes:
    path = os.path.join(home, "comment-reply", "credentials", request_id)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        _fail(3, "no reply key for this request in that Lens profile")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o600:
            _fail(3, "the reply key file is not a private file of this user")
        raw = os.read(fd, 4096).decode("ascii", "strict")
    except (OSError, UnicodeDecodeError):
        _fail(3, "the reply key could not be read")
    finally:
        os.close(fd)
    lines = raw.splitlines()
    if len(lines) != 2 or lines[0] != _HEADER:
        _fail(3, "the reply key file is not in the expected format")
    return lines[1].encode("ascii")


def _exchange(path: str, payload: dict) -> dict:
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        st = os.lstat(path)
    except OSError:
        _fail(2, "Lens is not running for this profile; nothing was sent. Run the command again once Lens is open.")
    if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid():
        _fail(2, "the Lens reply socket is not a socket of this user")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(_TIMEOUT_S)
    try:
        try:
            sock.connect(path)
        except OSError:
            _fail(2, "Lens is not running for this profile; nothing was sent. Run the command again once Lens is open.")
        sock.sendall(struct.pack(">I", len(data)) + data)
        header = _recv_exact(sock, 4)
        (size,) = struct.unpack(">I", header)
        if size < 2 or size > _FRAME_MAX:
            _fail(2, "Lens sent an unreadable answer")
        return json.loads(_recv_exact(sock, size).decode("utf-8"))
    except (OSError, ValueError):
        _fail(2, "Lens did not answer; the reply may or may not have been recorded. Run the same command again to find out.")
    finally:
        sock.close()


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    chunks = []
    while size:
        chunk = sock.recv(size)
        if not chunk:
            raise OSError("closed")
        chunks.append(chunk)
        size -= len(chunk)
    return b"".join(chunks)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="lens_reply.py", description="Answer a Lens comment in its thread.")
    parser.add_argument("--home", required=True, help="the Lens data home named in the message")
    parser.add_argument("request_id", help="the request id named in the message")
    args = parser.parse_args(argv)
    if not _REQUEST_ID.fullmatch(args.request_id):
        _fail(2, "that is not a Lens request id")
    if not hasattr(os, "geteuid") or not hasattr(os, "O_NOFOLLOW") or not hasattr(socket, "AF_UNIX"):
        _fail(2, "Local replies require Linux peer credentials.")
    raw = sys.stdin.buffer.read(_BODY_MAX_BYTES + 1)
    if len(raw) > _BODY_MAX_BYTES:
        _fail(2, "the reply is too long")
    try:
        body = raw.decode("utf-8").rstrip("\r\n")
    except UnicodeDecodeError:
        _fail(2, "the reply must be UTF-8 text")
    if not body.strip():
        _fail(2, "the reply is empty; pass it on stdin")
    home = os.path.abspath(args.home)
    key = _read_key(home, args.request_id)
    answer = _exchange(
        os.path.join(home, "comment-reply", "reply.sock"),
        {"v": 1, "request_id": args.request_id, "token": key.decode("ascii"), "body": body},
    )
    if answer.get("ok") is True:
        sys.stdout.write(f"Reply recorded as {answer.get('reply_ref')}.\n")
        return 0
    code = str(answer.get("code") or "failed")
    _fail(1, f"reply refused: {code} ({_EXPLAIN.get(code, 'Lens refused the reply')})")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
