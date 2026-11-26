"""Local-daemon terminal bridge: frame codec + endpoint-manifest reader.

Lens is a local, same-user desktop app, so the Nexus plugin backend dials the
Nexus daemon's ``terminal_socket`` UDS directly (no gateway). This module owns
the wire codec + the endpoint-manifest reader; the attach lifecycle (dial,
Auth/Hello handshake, read loop) builds on top.

Wire format is byte-for-byte compatible with the daemon
``core/crates/nexus/src/daemon/terminal_socket.rs``:
frame = ``[kind:u8][len:u32 big-endian][payload]``; ``MAX_FRAME_LEN`` = 16 MiB;
``Auth``/``Hello``/``Error`` payloads are utf-8 bytes; ``Input``/``Output`` are
raw bytes; ``Resize`` payload is ``cols:u16 BE + rows:u16 BE``.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import signal
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from lens_nexus.config import nexus_home

# Frame kinds — must match terminal_socket.rs.
FRAME_AUTH = 0x01
FRAME_INPUT = 0x02
FRAME_RESIZE = 0x03
FRAME_HELLO = 0x10
FRAME_OUTPUT = 0x11
FRAME_ERROR = 0x7F

MAX_FRAME_LEN = 16 * 1024 * 1024


def encode_frame(kind: int, payload: bytes) -> bytes:
    """``[kind:u8][len:u32 big-endian][payload]``."""
    if len(payload) > MAX_FRAME_LEN:
        raise ValueError(
            f"terminal frame too large: {len(payload)} > {MAX_FRAME_LEN}"
        )
    return bytes((kind,)) + len(payload).to_bytes(4, "big") + payload


def encode_auth(token: str) -> bytes:
    return encode_frame(FRAME_AUTH, token.encode("utf-8"))


def encode_hello(session_id: str) -> bytes:
    return encode_frame(FRAME_HELLO, session_id.encode("utf-8"))


def encode_input(data: bytes) -> bytes:
    return encode_frame(FRAME_INPUT, data)


def encode_resize(cols: int, rows: int) -> bytes:
    payload = cols.to_bytes(2, "big") + rows.to_bytes(2, "big")
    return encode_frame(FRAME_RESIZE, payload)


def decode_resize(payload: bytes) -> tuple[int, int]:
    if len(payload) != 4:
        raise ValueError("resize frame must be 4 bytes")
    cols = int.from_bytes(payload[0:2], "big")
    rows = int.from_bytes(payload[2:4], "big")
    return cols, rows


def safe_session_id(session_id: str) -> str:
    """Mirror the daemon's manifest-filename transform: '/', ':', '.' -> '-'."""
    return "".join("-" if ch in "/:." else ch for ch in session_id)


def terminal_endpoint_manifest_dir() -> Path:
    override = os.environ.get("NEXUS_TERMINAL_MANIFEST_DIR", "").strip()
    if override:
        return Path(override)
    return nexus_home() / "terminal-endpoints"


@dataclass(frozen=True)
class TerminalEndpoint:
    session_id: str
    path: str
    token: str


def read_terminal_endpoint_manifest(
    session_id: str, manifest_dir: str | None = None
) -> TerminalEndpoint | None:
    """Read ``<dir>/{safe_session}.json`` -> endpoint, or ``None`` if absent.

    ``None`` means the daemon is not currently exposing a terminal socket for
    that session (no PTY-backed runtime); the caller raises the loud error.
    """
    base = Path(manifest_dir) if manifest_dir else terminal_endpoint_manifest_dir()
    path = base / f"{safe_session_id(session_id)}.json"
    try:
        raw = path.read_text()
    except (FileNotFoundError, NotADirectoryError):
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    # Mirror the daemon's strict validation (terminal_socket.rs:175): the
    # manifest's session_id must be present AND equal the requested session
    # (raw id, not the safe filename). Reject stale/malformed/crossed manifests
    # loudly — this path is the authority for local UDS attach.
    sid = data.get("session_id")
    if not isinstance(sid, str) or sid != session_id:
        return None
    sock = data.get("path")
    token = data.get("token")
    if not isinstance(sock, str) or not sock or not isinstance(token, str):
        return None
    return TerminalEndpoint(session_id=session_id, path=sock, token=token)


async def read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes] | None:
    """Read one ``[kind:u8][len:u32 BE][payload]`` frame; ``None`` on clean EOF."""
    try:
        header = await reader.readexactly(5)
    except asyncio.IncompleteReadError:
        return None
    kind = header[0]
    length = int.from_bytes(header[1:5], "big")
    if length > MAX_FRAME_LEN:
        raise ValueError(f"terminal frame too large: {length}")
    payload = await reader.readexactly(length) if length else b""
    return kind, payload


# emit is synchronous — it mirrors pytauri/electron ``app_handle.emit(event, payload)``.
EmitFn = Callable[[dict], None]


class TerminalAttach:
    """One live attach to a daemon terminal socket for a single agent session.

    Dials the UDS, sends ``Auth(token)`` + ``Hello(session_id)``, then runs a
    background reader that emits ordered ``output``/``error``/``exit`` events
    (base64 raw PTY bytes). ``write_input``/``write_resize`` push frames back;
    ``close`` cancels the reader and closes the socket.
    """

    def __init__(
        self,
        attach_id: str,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        emit: EmitFn,
    ) -> None:
        self.attach_id = attach_id
        self._reader = reader
        self._writer = writer
        self._emit = emit
        self._seq = 0
        self._task: asyncio.Task | None = None

    @classmethod
    async def open(
        cls, endpoint: TerminalEndpoint, emit: EmitFn, attach_id: str
    ) -> "TerminalAttach":
        reader, writer = await asyncio.open_unix_connection(endpoint.path)
        writer.write(encode_auth(endpoint.token))
        writer.write(encode_hello(endpoint.session_id))
        await writer.drain()
        self = cls(attach_id, reader, writer, emit)
        self._task = asyncio.create_task(self._read_loop())
        return self

    def _next(self, event: dict) -> None:
        self._seq += 1
        self._emit({"attachId": self.attach_id, "seq": self._seq, **event})

    async def _read_loop(self) -> None:
        try:
            while True:
                frame = await read_frame(self._reader)
                if frame is None:
                    break
                kind, payload = frame
                if kind == FRAME_OUTPUT:
                    self._next(
                        {
                            "kind": "output",
                            "chunk": base64.b64encode(payload).decode("ascii"),
                        }
                    )
                elif kind == FRAME_RESIZE:
                    # Daemon -> client on attach: the pty's authoritative size. The
                    # renderer sizes its grid to THIS (never the pane fit) so cursor
                    # addressing from the harness TUI lands on the right cells.
                    cols, rows = decode_resize(payload)
                    self._next({"kind": "resize", "cols": cols, "rows": rows})
                elif kind == FRAME_ERROR:
                    self._next(
                        {
                            "kind": "error",
                            "message": payload.decode("utf-8", "replace"),
                        }
                    )
                # remaining kinds are client->daemon only; ignore inbound.
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 — surface loudly, never silent
            self._next({"kind": "error", "message": str(err)})
        finally:
            self._next({"kind": "exit"})

    async def write_input(self, data: bytes) -> None:
        self._writer.write(encode_input(data))
        await self._writer.drain()

    async def write_resize(self, cols: int, rows: int) -> None:
        self._writer.write(encode_resize(cols, rows))
        await self._writer.drain()

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        try:
            self._writer.close()
        except Exception:  # noqa: BLE001
            pass


# -- subprocess-hosted terminal (per-harness policy, Owner 2026-07-11) ---------

#: Agent-identity env that must NOT leak into a hosted CLI: `nexus attach` is
#: operator/self-gated, and an inherited agent key (e.g. a bus session's
#: NEXUS_CLIENT_KEY) makes the CLI auth as that agent and get refused — bit
#: us live 2026-07-10 probing attach as "remy".
_AGENT_IDENTITY_ENV = ("NEXUS_CLIENT_KEY", "NEXUS_NAME", "NEXUS_AGENT", "NEXUS_PROJECT")


def subprocess_env() -> dict[str, str]:
    """Process env minus agent identity — the hosted CLI runs as the operator."""
    return {k: v for k, v in os.environ.items() if k not in _AGENT_IDENTITY_ENV}


class SubprocessTerminalAttach:
    """A local pty hosting a CLI (codex policy: `nexus attach <name>`).

    Same emit surface as TerminalAttach (output/error/exit events, base64
    chunks; resize applied via TIOCSWINSZ), so the renderer cannot tell the
    lanes apart.
    """

    def __init__(self, attach_id: str, emit: EmitFn) -> None:
        self.attach_id = attach_id
        self._emit = emit
        self._seq = 0
        self._pid: int | None = None
        self._fd: int | None = None
        self._task: asyncio.Task | None = None

    @classmethod
    async def spawn(
        cls, command: list[str], emit: EmitFn, attach_id: str
    ) -> "SubprocessTerminalAttach":
        self = cls(attach_id, emit)
        if os.name != "posix":
            raise RuntimeError("This Nexus terminal requires a POSIX pseudo-terminal.")
        import pty

        pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                os.execvpe(command[0], command, subprocess_env())
            except OSError:
                os._exit(127)
        self._pid, self._fd = pid, fd
        os.set_blocking(fd, False)
        self._task = asyncio.create_task(self._read_loop())
        return self

    def _next(self, event: dict) -> None:
        self._seq += 1
        self._emit({"attachId": self.attach_id, "seq": self._seq, **event})

    async def _read_loop(self) -> None:
        loop = asyncio.get_running_loop()
        ready = asyncio.Event()
        loop.add_reader(self._fd, ready.set)
        try:
            while True:
                await ready.wait()
                ready.clear()
                try:
                    chunk = os.read(self._fd, 65536)
                except BlockingIOError:
                    continue
                except OSError:
                    break  # pty closed — child exited
                if not chunk:
                    break
                self._next(
                    {"kind": "output", "chunk": base64.b64encode(chunk).decode("ascii")}
                )
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 — loud, never a silent blank pane
            self._next({"kind": "error", "message": str(err)})
        finally:
            loop.remove_reader(self._fd)
            self._next({"kind": "exit"})

    async def write_input(self, data: bytes) -> None:
        os.write(self._fd, data)

    async def write_resize(self, cols: int, rows: int) -> None:
        import fcntl
        import termios

        fcntl.ioctl(
            self._fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0)
        )
        if self._pid:
            try:
                os.kill(self._pid, signal.SIGWINCH)
            except ProcessLookupError:
                pass

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        if self._pid:
            try:
                os.kill(self._pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
