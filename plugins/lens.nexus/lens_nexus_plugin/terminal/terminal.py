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
import logging
import os
import signal
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from lens_nexus.config import nexus_home

logger = logging.getLogger(__name__)

# Frame kinds — must match terminal_socket.rs.
FRAME_AUTH = 0x01
FRAME_INPUT = 0x02
FRAME_RESIZE = 0x03
FRAME_HELLO = 0x10
FRAME_OUTPUT = 0x11
FRAME_ERROR = 0x7F

MAX_FRAME_LEN = 16 * 1024 * 1024
# Keep each emitted base64 chunk strictly below electron_bridge's
# MAX_BRIDGE_STRING_CHARS (500,000) so bridge string truncation never slices a
# base64 payload mid-stream and corrupts renderer decoding.
# 196,608 raw bytes (192 KiB, multiple of 3) encodes to exactly 262,144 chars.
MAX_OUTPUT_RAW_BYTES = 196_608
ATTACH_DIAL_TIMEOUT_SEC = 5.0


def _emit_output_chunks(
    emit_next: Callable[[dict], None],
    payload: bytes,
    *,
    attach_id: str,
    max_raw_bytes: int = MAX_OUTPUT_RAW_BYTES,
) -> None:
    if not payload:
        return
    if len(payload) <= max_raw_bytes:
        emit_next(
            {
                "kind": "output",
                "chunk": base64.b64encode(payload).decode("ascii"),
            }
        )
        return
    parts = 0
    for offset in range(0, len(payload), max_raw_bytes):
        part = payload[offset : offset + max_raw_bytes]
        emit_next(
            {
                "kind": "output",
                "chunk": base64.b64encode(part).decode("ascii"),
            }
        )
        parts += 1
    logger.info(
        "Split large terminal output frame (%d bytes) into %d bridge-safe chunks",
        len(payload),
        parts,
    )
    try:
        from lens.trace_context import emit_lens_nexus_event

        emit_lens_nexus_event(
            event="terminal.output.chunked",
            level="info",
            component="lens.nexus.terminal",
            outcome="ok",
            summary=f"Split large terminal output frame ({len(payload)} bytes) into {parts} bridge-safe chunks",
            data={
                "attachId": attach_id,
                "rawBytes": len(payload),
                "parts": parts,
                "maxRawBytes": max_raw_bytes,
            },
        )
    except Exception:
        pass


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


def local_agent_terminals_supported() -> bool:
    """Whether Lens can open the terminal of an agent on this computer.

    It speaks to the daemon over a Unix socket, or hosts the agent's own
    program in a pty; Windows has neither here. The terminal of an agent on a
    linked computer comes over the Gateway and does not ask this.
    """
    return os.name == "posix"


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


class _DeferredReader:
    """One local reader lifetime; readiness never writes to or resizes its terminal."""

    def __init__(self) -> None:
        self._task: asyncio.Task | None = None
        self._closed = False
        self._close_task: asyncio.Task | None = None
        self._initial_output = asyncio.Event()
        self._initial_error: str | None = None

    async def start(self) -> None:
        if self._closed:
            raise RuntimeError("Terminal attachment is closed.")
        if self._task is None:
            self._task = asyncio.create_task(self._read_loop())
        try:
            await asyncio.wait_for(self._initial_output.wait(), 5)
        except TimeoutError as error:
            raise RuntimeError("Terminal did not provide its current screen within 5 seconds.") from error
        if self._closed:
            raise RuntimeError(self._initial_error or "Terminal attachment is closed.")
        if self._initial_error:
            raise RuntimeError(self._initial_error)

    async def close(self) -> None:
        if self._close_task is None:
            self._retire()
            self._close_task = asyncio.create_task(self._close())
        # Closing the pane can cancel its IPC caller. The already-owned reader/CLI cleanup
        # still completes, without reviving a stream or sending terminal input.
        await asyncio.shield(self._close_task)

    async def _close(self) -> None:
        raise NotImplementedError

    async def _read_loop(self) -> None:
        raise NotImplementedError

    def _output_ready(self) -> None:
        self._initial_output.set()

    def _read_failed(self, message: str) -> None:
        if not self._initial_output.is_set():
            self._initial_error = message
        self._initial_output.set()

    def _retire(self) -> None:
        self._closed = True
        self._read_failed("Terminal stream closed before its current screen arrived.")


class TerminalAttach(_DeferredReader):
    """One live attach to a daemon terminal socket for a single agent session.

    Dials the UDS and sends ``Auth(token)`` + ``Hello(session_id)``. ``start``
    arms the reader after renderer subscription, then confirms initial output.
    The reader emits ordered ``output``/``error``/``exit`` events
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
        super().__init__()
        self.attach_id = attach_id
        self._reader = reader
        self._writer = writer
        self._emit = emit
        self._seq = 0

    @classmethod
    async def open(
        cls,
        endpoint: TerminalEndpoint,
        emit: EmitFn,
        attach_id: str,
        *,
        timeout: float = ATTACH_DIAL_TIMEOUT_SEC,
    ) -> "TerminalAttach":
        writer: asyncio.StreamWriter | None = None

        async def _dial() -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
            nonlocal writer
            reader, sock_writer = await asyncio.open_unix_connection(endpoint.path)
            writer = sock_writer
            sock_writer.write(encode_auth(endpoint.token))
            sock_writer.write(encode_hello(endpoint.session_id))
            await sock_writer.drain()
            return reader, sock_writer

        try:
            reader, sock_writer = await asyncio.wait_for(_dial(), timeout=timeout)
        except asyncio.TimeoutError:
            if writer is not None:
                try:
                    writer.close()
                except Exception:  # noqa: BLE001
                    pass
            raise TimeoutError(
                f"timed out after {timeout:.1f}s dialing terminal socket"
            ) from None
        except BaseException:
            if writer is not None:
                try:
                    writer.close()
                except Exception:  # noqa: BLE001
                    pass
            raise
        self = cls(attach_id, reader, sock_writer, emit)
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
                if kind == FRAME_OUTPUT and payload:
                    _emit_output_chunks(self._next, payload, attach_id=self.attach_id)
                    self._output_ready()
                elif kind == FRAME_RESIZE:
                    # Daemon -> client on attach: the pty's authoritative size. The
                    # renderer sizes its grid to THIS (never the pane fit) so cursor
                    # addressing from the harness TUI lands on the right cells.
                    cols, rows = decode_resize(payload)
                    self._next({"kind": "resize", "cols": cols, "rows": rows})
                elif kind == FRAME_ERROR:
                    self._read_failed(payload.decode("utf-8", "replace"))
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
            self._read_failed(str(err))
            self._next({"kind": "error", "message": str(err)})
        finally:
            self._retire()
            self._next({"kind": "exit"})

    async def write_input(self, data: bytes) -> None:
        self._writer.write(encode_input(data))
        await self._writer.drain()

    async def write_resize(self, cols: int, rows: int) -> None:
        self._writer.write(encode_resize(cols, rows))
        await self._writer.drain()

    async def _close(self) -> None:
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


# -- subprocess-hosted terminal (per-harness policy) ---------

#: Agent-identity env that must NOT leak into a hosted CLI: `nexus attach` is
#: operator/self-gated, and an inherited agent key (e.g. a bus session's
#: NEXUS_CLIENT_KEY) makes the CLI auth as that agent and get refused — bit
#: us live probing attach as "implementer".
_AGENT_IDENTITY_ENV = ("NEXUS_CLIENT_KEY", "NEXUS_NAME", "NEXUS_AGENT", "NEXUS_PROJECT")


def subprocess_env() -> dict[str, str]:
    """Process env minus agent identity — the hosted CLI runs as the operator."""
    return {k: v for k, v in os.environ.items() if k not in _AGENT_IDENTITY_ENV}


class SubprocessTerminalAttach(_DeferredReader):
    """A local pty hosting a CLI (codex policy: `nexus attach <name>` / `nexus pty-attach`).

    Emits output/error/exit events (base64 chunks) and applies wrapper PTY
    viewport geometry via TIOCSWINSZ + SIGWINCH. Unlike `TerminalAttach`
    (which relays stream-ordered daemon `FRAME_RESIZE` frames), this wrapper
    never fabricates synthetic `resize` events on local ioctl/SIGWINCH because
    wrapper geometry is not proof of ordered inner-daemon acknowledgement.
    """

    def __init__(self, attach_id: str, emit: EmitFn) -> None:
        super().__init__()
        self.attach_id = attach_id
        self._emit = emit
        self._seq = 0
        self._pid: int | None = None
        self._fd: int | None = None

    @classmethod
    async def spawn(
        cls,
        command: list[str],
        emit: EmitFn,
        attach_id: str,
        *,
        cols: int | None = None,
        rows: int | None = None,
    ) -> "SubprocessTerminalAttach":
        self = cls(attach_id, emit)
        if not local_agent_terminals_supported():
            raise RuntimeError("This terminal is unavailable on this computer.")
        has_size = cols is not None and rows is not None
        if has_size and (not (0 < cols <= 65535) or not (0 < rows <= 65535)):
            raise ValueError(f"invalid terminal size: {cols}x{rows}")
        try:
            import fcntl
            import pty
            import termios
        except ImportError:
            raise RuntimeError("This terminal is unavailable on this computer.") from None

        pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                if has_size:
                    fcntl.ioctl(
                        0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0)
                    )
                os.execvpe(command[0], command, subprocess_env())
            except OSError:
                os._exit(127)
        self._pid, self._fd = pid, fd
        if has_size:
            try:
                fcntl.ioctl(
                    fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0)
                )
            except OSError:
                pass
        os.set_blocking(fd, False)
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
                _emit_output_chunks(self._next, chunk, attach_id=self.attach_id)
                self._output_ready()
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 — loud, never a silent blank pane
            self._read_failed(str(err))
            self._next({"kind": "error", "message": str(err)})
        finally:
            self._retire()
            loop.remove_reader(self._fd)
            self._try_reap_child()
            self._next({"kind": "exit"})

    def _try_reap_child(self) -> bool:
        if self._pid is None:
            return True
        try:
            reaped, _ = os.waitpid(self._pid, os.WNOHANG)
        except ChildProcessError:
            self._pid = None
            return True
        if reaped:
            self._pid = None
            return True
        return False

    async def _stop_child(self) -> None:
        # An unreaped child PID remains reserved. Reap before signalling, and never signal a
        # stale numeric PID after natural reader exit or another close has retired it.
        if self._try_reap_child():
            return
        pid = self._pid
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        for _ in range(50):
            if self._try_reap_child():
                return
            await asyncio.sleep(.01)
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            await asyncio.to_thread(os.waitpid, pid, 0)
        except ChildProcessError:
            pass
        if self._pid == pid:
            self._pid = None

    async def write_input(self, data: bytes) -> None:
        os.write(self._fd, data)

    async def write_resize(self, cols: int, rows: int) -> None:
        if self._closed or self._fd is None:
            return
        if not (0 < cols <= 65535) or not (0 < rows <= 65535):
            raise ValueError(f"invalid terminal size: {cols}x{rows}")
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
        # Do not emit a synthetic `resize` event here: wrapper TIOCSWINSZ /
        # SIGWINCH only updates the local wrapper viewport and is not an
        # ordered daemon resize acknowledgement ahead of unread child output.

    async def _close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        await self._stop_child()
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass


class RemoteTerminalHandshakeError(RuntimeError):
    """Gateway WS terminal handshake rejection carrying HTTP status."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _valid_terminal_dim(value: object) -> bool:
    return type(value) is int and 0 < value <= 65535


class RemoteTerminalAttach(_DeferredReader):
    """Interactive remote headed terminal attach bridged over Nexus Gateway WS.

    Connects to ``WS /api/v1/agent-sessions/:sessionId/terminal?node=...&agentId=...``
    and bridges S->C ``hello``/``output``/``resize``/``exit``/``error`` into the
    exact same ``nexus:terminal`` event channel used by local attaches.
    """

    def __init__(
        self,
        attach_id: str,
        session_id: str,
        http_session: object,
        ws: object,
        emit: EmitFn,
        on_exit: Callable[[str, "RemoteTerminalAttach"], None] | None = None,
    ) -> None:
        super().__init__()
        self.attach_id = attach_id
        self._session_id = session_id
        self._http_session = http_session
        self._ws = ws
        self._emit = emit
        self._on_exit = on_exit
        self._exit_emitted = False
        self._seq = 0

    @classmethod
    async def open(
        cls,
        ws_url: str,
        *,
        headers: dict[str, str],
        protocols: tuple[str, ...],
        session_id: str,
        emit: EmitFn,
        attach_id: str,
        on_exit: Callable[[str, "RemoteTerminalAttach"], None] | None = None,
    ) -> "RemoteTerminalAttach":
        import aiohttp
        from lens_nexus.outbound_guard import open_aiohttp_session, open_ws_connect

        http_session = open_aiohttp_session(ws_url, headers=headers)
        try:
            ws = await open_ws_connect(
                http_session,
                ws_url,
                headers=headers,
                protocols=protocols,
                heartbeat=20.0,
            )
        except aiohttp.WSServerHandshakeError as error:
            await http_session.close()
            raise RemoteTerminalHandshakeError(
                error.status,
                error.message or f"Remote terminal rejected ({error.status})",
            ) from error
        except Exception:
            await http_session.close()
            raise
        return cls(attach_id, session_id, http_session, ws, emit, on_exit=on_exit)

    def _next(self, event: dict) -> None:
        self._seq += 1
        self._emit({"attachId": self.attach_id, "seq": self._seq, **event})

    def _emit_exit_once(self, exit_event: dict) -> None:
        if self._exit_emitted:
            return
        self._exit_emitted = True
        self._retire()
        if self._on_exit is not None:
            try:
                self._on_exit(self.attach_id, self)
            except Exception:  # noqa: BLE001
                pass
        self._next(exit_event)

    async def _close_transport(self) -> None:
        ws = self._ws
        http_session = self._http_session
        try:
            if ws is not None:
                try:
                    await ws.close()
                except Exception:  # noqa: BLE001
                    pass
        finally:
            if http_session is not None:
                try:
                    await http_session.close()
                except Exception:  # noqa: BLE001
                    pass

    async def _read_loop(self) -> None:
        import aiohttp

        exit_event: dict = {"kind": "exit"}
        try:
            while True:
                msg = await self._ws.receive()
                if msg.type in (
                    aiohttp.WSMsgType.CLOSE,
                    aiohttp.WSMsgType.CLOSING,
                    aiohttp.WSMsgType.CLOSED,
                ):
                    if not self._initial_output.is_set():
                        self._read_failed("Remote terminal closed before initial output.")
                    break
                if msg.type == aiohttp.WSMsgType.ERROR:
                    err_msg = "Remote terminal websocket error."
                    self._read_failed(err_msg)
                    self._next({"kind": "error", "message": err_msg})
                    break
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                try:
                    frame = json.loads(msg.data)
                except (TypeError, ValueError):
                    continue
                if not isinstance(frame, dict):
                    continue
                kind = frame.get("t")
                if kind == "hello":
                    sid = frame.get("sessionId")
                    if isinstance(sid, str) and sid and sid != self._session_id:
                        raise RuntimeError("Remote terminal session mismatch.")
                    cols, rows = frame.get("cols"), frame.get("rows")
                    if _valid_terminal_dim(cols) and _valid_terminal_dim(rows):
                        self._next({"kind": "resize", "cols": cols, "rows": rows})
                elif kind == "output":
                    chunk = frame.get("chunk")
                    if isinstance(chunk, str) and chunk:
                        raw = base64.b64decode(chunk, validate=True)
                        if raw:
                            _emit_output_chunks(self._next, raw, attach_id=self.attach_id)
                            self._output_ready()
                elif kind == "resize":
                    cols, rows = frame.get("cols"), frame.get("rows")
                    if _valid_terminal_dim(cols) and _valid_terminal_dim(rows):
                        self._next({"kind": "resize", "cols": cols, "rows": rows})
                elif kind == "error":
                    message = str(frame.get("message") or "Remote terminal error.")
                    self._read_failed(message)
                    self._next({"kind": "error", "message": message})
                elif kind == "exit":
                    exit_code = frame.get("code")
                    if exit_code is None:
                        exit_code = frame.get("exitCode")
                    sig = frame.get("signal")
                    if isinstance(exit_code, int) and not isinstance(exit_code, bool):
                        exit_event["exitCode"] = exit_code
                    if isinstance(sig, int) and not isinstance(sig, bool):
                        exit_event["signal"] = sig
                    if not self._initial_output.is_set():
                        exit_message = frame.get("message")
                        self._read_failed(
                            str(exit_message)
                            if isinstance(exit_message, str) and exit_message
                            else "Remote terminal exited."
                        )
                    break
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001
            self._read_failed(str(err))
            self._next({"kind": "error", "message": str(err)})
        finally:
            # Emit exit and retire backend registration synchronously before
            # awaiting transport close so a caller cancelling on start failure
            # cannot swallow the matching exit event, while guaranteeing physical
            # transport close even if the exit notifier raises.
            try:
                self._emit_exit_once(exit_event)
            finally:
                await self._close_transport()

    async def write_input(self, data: bytes) -> None:
        if self._closed or self._ws is None or getattr(self._ws, "closed", False):
            return
        await self._ws.send_json(
            {"t": "input", "chunk": base64.b64encode(data).decode("ascii")}
        )

    async def write_resize(self, cols: int, rows: int) -> None:
        if self._closed or self._ws is None or getattr(self._ws, "closed", False):
            return
        if not _valid_terminal_dim(cols) or not _valid_terminal_dim(rows):
            raise ValueError(f"invalid terminal size: {cols}x{rows}")
        await self._ws.send_json({"t": "resize", "cols": cols, "rows": rows})

    async def _close(self) -> None:
        if (
            not self._exit_emitted
            and self._ws is not None
            and not getattr(self._ws, "closed", False)
        ):
            try:
                await asyncio.wait_for(self._ws.send_json({"t": "detach"}), timeout=0.5)
            except Exception:  # noqa: BLE001
                pass
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        await self._close_transport()
