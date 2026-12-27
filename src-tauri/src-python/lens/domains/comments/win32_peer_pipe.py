"""Windows local named-pipe server, client, and caller-identity helpers.

Pure stdlib (``ctypes`` only) so ``lens-cmd`` can run under ``python.exe -I``.
Mirrors the owner-only SDDL pattern from the Nexus daemon and the
``SECURITY_IDENTIFICATION`` client pattern from ``daemon_ipc.py``.
"""
from __future__ import annotations

import asyncio
import ctypes
import hashlib
import json
import logging
import os
import struct
import threading
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

logger = logging.getLogger(__name__)

PIPE_PREFIX = "\\\\.\\pipe\\"
MAX_PIPE_NAME_SUFFIX = 200
FRAME_MAX = 512 * 1024
CLI_RESPONSE_FRAME_MAX = 16 * 1024 * 1024

# Win32 constants
_PIPE_ACCESS_DUPLEX = 0x00000003
_FILE_FLAG_OVERLAPPED = 0x40000000
_FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000
_PIPE_TYPE_BYTE = 0x00000000
_PIPE_READMODE_BYTE = 0x00000000
_PIPE_WAIT = 0x00000000
_PIPE_REJECT_REMOTE_CLIENTS = 0x00000008
_PIPE_MAX_INSTANCES = 16
_PIPE_BUF_SIZE = 65536

_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_OPEN_EXISTING = 3
_SECURITY_SQOS_PRESENT = 0x00100000
_SECURITY_IDENTIFICATION = 0x00010000

_ERROR_IO_PENDING = 997
_ERROR_PIPE_CONNECTED = 535
_ERROR_PIPE_BUSY = 231
_ERROR_BROKEN_PIPE = 109
_ERROR_NO_DATA = 232
_ERROR_PIPE_NOT_CONNECTED = 233
_ERROR_MORE_DATA = 234
_ERROR_ACCESS_DENIED = 5
_WAIT_OBJECT_0 = 0
_WAIT_TIMEOUT = 258
_INFINITE = 0xFFFFFFFF

_TOKEN_QUERY = 0x0008
_TOKEN_USER = 1
_SDDL_REVISION_1 = 1
_TH32CS_SNAPPROCESS = 0x00000002
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


def owner_only_pipe_sddl(user_sid: str) -> str:
    """Protected DACL granting ``GENERIC_ALL`` exclusively to ``user_sid``."""
    if not user_sid or not user_sid.startswith("S-"):
        raise ValueError("Invalid Windows user SID")
    return f"D:P(A;;GA;;;{user_sid})"


def validate_pipe_path(path: str) -> str:
    """Require a single-segment local Windows named pipe ``\\\\.\\pipe\\<name>``."""
    if not isinstance(path, str) or not path.startswith(PIPE_PREFIX):
        raise ValueError("Local Lens IPC pipe path must start with \\\\.\\pipe\\")
    suffix = path[len(PIPE_PREFIX):]
    if (
        not suffix
        or len(suffix) > MAX_PIPE_NAME_SUFFIX
        or "\\" in suffix
        or "/" in suffix
        or "\x00" in suffix
        or ":" in suffix
        or suffix in (".", "..")
        or ".." in suffix
    ):
        raise ValueError("Local Lens IPC pipe name must be a single local segment")
    return path


def pipe_name_for_home(home: str | Path) -> str:
    """Deterministic single-segment pipe name scoped to one canonical Lens data home."""
    raw = os.path.normcase(os.path.abspath(os.path.expanduser(str(home))))
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]
    return validate_pipe_path(f"{PIPE_PREFIX}egregore-lens-reply-{digest}")


def filter_ancestors_by_creation_time(
    start_pid: int,
    parent_by_pid: dict[int, int],
    created_by_pid: dict[int, int],
    *,
    max_depth: int = 64,
) -> list[tuple[int, str]]:
    """Walk ``start_pid``'s parent chain, stopping on cycles or PID-reuse inversions.

    Windows does not clear ``ParentProcessId`` when a parent exits, so if a newer
    unrelated process reuses an exited parent's PID, ``child_created < parent_created``
    catches the stale edge and refuses to follow it.
    """
    chain: list[tuple[int, str]] = []
    seen: set[int] = set()
    cur = int(start_pid)
    while cur > 0 and cur not in seen and len(chain) < max_depth:
        seen.add(cur)
        cur_created = created_by_pid.get(cur)
        if cur_created is None or cur_created <= 0:
            break
        chain.append((cur, str(cur_created)))
        parent = parent_by_pid.get(cur, 0)
        if parent <= 0 or parent == cur or parent in seen:
            break
        parent_created = created_by_pid.get(parent)
        if parent_created is None or parent_created <= 0 or cur_created < parent_created:
            break
        cur = parent
    return chain


def _read_exact_overlapped(k: Any, handle: int, count: int, deadline: float) -> bytes:
    from ctypes import wintypes

    buf = bytearray()
    while len(buf) < count:
        remaining_s = deadline - time.monotonic()
        if remaining_s <= 0:
            raise TimeoutError("read deadline exceeded")
        chunk_size = count - len(buf)
        raw = ctypes.create_string_buffer(chunk_size)
        io_event = k.CreateEventW(None, True, False, None)
        if not io_event:
            raise ctypes.WinError(ctypes.get_last_error())
        ov = _Overlapped()
        ov.hEvent = io_event
        read_bytes = wintypes.DWORD(0)
        try:
            ok = k.ReadFile(handle, raw, chunk_size, ctypes.byref(read_bytes), ctypes.byref(ov))
            if not ok:
                err = ctypes.get_last_error()
                if err == _ERROR_IO_PENDING:
                    wait_ms = max(1, int(remaining_s * 1000))
                    rc = k.WaitForSingleObject(io_event, wait_ms)
                    if rc == _WAIT_TIMEOUT:
                        k.CancelIoEx(handle, ctypes.byref(ov))
                        k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(read_bytes), True)
                        raise TimeoutError("read deadline exceeded")
                    if not k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(read_bytes), False):
                        raise EOFError("pipe read failed")
                elif err in (_ERROR_BROKEN_PIPE, _ERROR_NO_DATA, _ERROR_PIPE_NOT_CONNECTED):
                    raise EOFError("pipe closed")
                elif err != _ERROR_MORE_DATA:
                    raise ctypes.WinError(err)
                else:
                    if not k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(read_bytes), False):
                        raise EOFError("pipe read failed")
            if read_bytes.value == 0:
                raise EOFError("pipe closed")
            buf.extend(raw.raw[:read_bytes.value])
        finally:
            k.CloseHandle(io_event)
    return bytes(buf)


def _write_all_overlapped(k: Any, handle: int, data: bytes, deadline: float) -> None:
    from ctypes import wintypes

    view = memoryview(data)
    offset = 0
    while offset < len(data):
        remaining_s = deadline - time.monotonic()
        if remaining_s <= 0:
            raise TimeoutError("write deadline exceeded")
        chunk = view[offset:].tobytes()
        io_event = k.CreateEventW(None, True, False, None)
        if not io_event:
            raise ctypes.WinError(ctypes.get_last_error())
        ov = _Overlapped()
        ov.hEvent = io_event
        written = wintypes.DWORD(0)
        try:
            ok = k.WriteFile(handle, chunk, len(chunk), ctypes.byref(written), ctypes.byref(ov))
            if not ok:
                err = ctypes.get_last_error()
                if err == _ERROR_IO_PENDING:
                    wait_ms = max(1, int(remaining_s * 1000))
                    rc = k.WaitForSingleObject(io_event, wait_ms)
                    if rc == _WAIT_TIMEOUT:
                        k.CancelIoEx(handle, ctypes.byref(ov))
                        k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(written), True)
                        raise TimeoutError("write deadline exceeded")
                    if not k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(written), False):
                        raise OSError("pipe write failed")
                elif err in (_ERROR_BROKEN_PIPE, _ERROR_NO_DATA, _ERROR_PIPE_NOT_CONNECTED):
                    raise ConnectionError("Lens closed the connection unexpectedly.")
                else:
                    raise ctypes.WinError(err)
            offset += int(written.value)
        finally:
            k.CloseHandle(io_event)


def _flush_pipe_bounded(k: Any, handle: int, deadline: float) -> None:
    """Best-effort bounded ``FlushFileBuffers`` cancelled via ``CancelIoEx`` on timeout."""
    remaining_s = deadline - time.monotonic()
    if remaining_s <= 0:
        return
    wait_s = min(1.0, remaining_s)
    done = threading.Event()
    flush_lock = threading.Lock()
    state = {"closed": False}

    def _do_flush() -> None:
        try:
            with flush_lock:
                if state["closed"]:
                    return
            k.FlushFileBuffers(handle)
        except OSError:
            pass
        finally:
            done.set()

    t = threading.Thread(target=_do_flush, name="lens-win32-pipe-flush", daemon=True)
    t.start()
    if not done.wait(timeout=wait_s):
        with flush_lock:
            state["closed"] = True
        try:
            k.CancelIoEx(handle, None)
        except OSError:
            pass
        t.join(timeout=0.5)
    else:
        with flush_lock:
            state["closed"] = True


def _win32_client_kernel32() -> Any:
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    k.CreateFileW.restype = wintypes.HANDLE
    k.WaitNamedPipeW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
    k.WaitNamedPipeW.restype = wintypes.BOOL
    k.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    k.CreateEventW.restype = wintypes.HANDLE
    k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k.WaitForSingleObject.restype = wintypes.DWORD
    k.GetOverlappedResult.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Overlapped), ctypes.POINTER(wintypes.DWORD), wintypes.BOOL]
    k.GetOverlappedResult.restype = wintypes.BOOL
    k.CancelIoEx.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Overlapped)]
    k.CancelIoEx.restype = wintypes.BOOL
    k.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(_Overlapped)]
    k.ReadFile.restype = wintypes.BOOL
    k.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(_Overlapped)]
    k.WriteFile.restype = wintypes.BOOL
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    k.CloseHandle.restype = wintypes.BOOL
    return k


def _open_windows_named_pipe_handle(k: Any, path: str, deadline: float, *, overlapped: bool) -> int:
    validate_pipe_path(path)
    invalid_handle = ctypes.c_void_p(-1).value
    flags = _SECURITY_SQOS_PRESENT | _SECURITY_IDENTIFICATION
    if overlapped:
        flags |= _FILE_FLAG_OVERLAPPED
    while True:
        handle = k.CreateFileW(
            path,
            _GENERIC_READ | _GENERIC_WRITE,
            0,
            None,
            _OPEN_EXISTING,
            flags,
            None,
        )
        if handle != invalid_handle and handle is not None:
            return handle
        err = ctypes.get_last_error()
        if err == _ERROR_PIPE_BUSY and time.monotonic() < deadline:
            remaining_ms = max(10, min(200, int((deadline - time.monotonic()) * 1000)))
            k.WaitNamedPipeW(path, remaining_ms)
            continue
        raise ctypes.WinError(err)


def open_windows_named_pipe(path: str, timeout: float = 5.0):
    """Open a local Windows named pipe with ``SECURITY_IDENTIFICATION`` (no impersonation)."""
    if os.name != "nt":
        raise OSError("Windows named pipes are only available on Windows")
    import msvcrt

    deadline = time.monotonic() + max(0.2, float(timeout))
    k = _win32_client_kernel32()
    handle = _open_windows_named_pipe_handle(k, path, deadline, overlapped=False)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDWR | getattr(os, "O_BINARY", 0))
    except BaseException:
        k.CloseHandle(handle)
        raise
    try:
        return os.fdopen(fd, "r+b", buffering=0)
    except BaseException:
        os.close(fd)
        raise


def win32_named_pipe_round_trip(
    path: str,
    frame: bytes,
    *,
    timeout: float = 30.0,
    max_response: int = CLI_RESPONSE_FRAME_MAX,
) -> dict[str, Any]:
    """Send one length-prefixed JSON frame over a local Windows named pipe with full I/O timeout."""
    if os.name != "nt":
        raise OSError("Windows named pipes are only available on Windows")
    deadline = time.monotonic() + max(0.2, float(timeout))
    k = _win32_client_kernel32()
    handle = _open_windows_named_pipe_handle(k, path, deadline, overlapped=True)
    try:
        try:
            _write_all_overlapped(k, handle, frame, deadline)
            header = _read_exact_overlapped(k, handle, 4, deadline)
            (length,) = struct.unpack(">I", header)
            if length == 0 or length > max_response:
                raise ValueError("Invalid response length from Lens local endpoint")
            raw = _read_exact_overlapped(k, handle, length, deadline)
        except EOFError as exc:
            raise ConnectionError("Lens closed the connection unexpectedly.") from exc
    finally:
        k.CloseHandle(handle)
    payload = json.loads(raw.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("Invalid JSON response from Lens local endpoint")
    return payload


def win32_pipe_server_pid(pipe_path: str, timeout: float = 0.5) -> int | None:
    """Return the server process PID owning ``pipe_path``, via ``GetNamedPipeServerProcessId``."""
    if os.name != "nt":
        return None
    from ctypes import wintypes

    validate_pipe_path(pipe_path)
    invalid_handle = ctypes.c_void_p(-1).value
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.GetNamedPipeServerProcessId.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG)]
    kernel32.GetNamedPipeServerProcessId.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    deadline = time.monotonic() + max(0.1, float(timeout))
    handle = None
    while True:
        candidate = kernel32.CreateFileW(
            pipe_path,
            _GENERIC_READ | _GENERIC_WRITE,
            0,
            None,
            _OPEN_EXISTING,
            _SECURITY_SQOS_PRESENT | _SECURITY_IDENTIFICATION,
            None,
        )
        if candidate != invalid_handle and candidate is not None:
            handle = candidate
            break
        err = ctypes.get_last_error()
        if err == _ERROR_PIPE_BUSY and time.monotonic() < deadline:
            time.sleep(0.02)
            continue
        return None
    try:
        server_pid = wintypes.ULONG(0)
        if not kernel32.GetNamedPipeServerProcessId(handle, ctypes.byref(server_pid)):
            return None
        return int(server_pid.value) if server_pid.value > 0 else None
    finally:
        kernel32.CloseHandle(handle)


def _win32_process_creation_filetime(kernel32: Any, pid: int) -> int | None:
    from ctypes import wintypes

    handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return None
    try:
        c_time = wintypes.FILETIME()
        e_time = wintypes.FILETIME()
        k_time = wintypes.FILETIME()
        u_time = wintypes.FILETIME()
        if not kernel32.GetProcessTimes(
            handle,
            ctypes.byref(c_time),
            ctypes.byref(e_time),
            ctypes.byref(k_time),
            ctypes.byref(u_time),
        ):
            return None
        return (int(c_time.dwHighDateTime) << 32) | int(c_time.dwLowDateTime)
    finally:
        kernel32.CloseHandle(handle)


def win32_process_exe(pid: int) -> str | None:
    """Return full executable path for ``pid`` using ``QueryFullProcessImageNameW``."""
    if os.name != "nt" or pid <= 0:
        return None
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.LPWSTR,
        ctypes.POINTER(wintypes.DWORD),
    ]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return None
    try:
        buf_len = wintypes.DWORD(32768)
        buf = ctypes.create_unicode_buffer(buf_len.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
            return None
        return buf.value
    finally:
        kernel32.CloseHandle(handle)


def win32_ancestors(start_pid: int) -> list[tuple[int, str]]:
    """Return ``[(pid, creation_filetime_str), ...]`` walking parents safely against PID reuse."""
    if os.name != "nt" or start_pid <= 0:
        return []
    from ctypes import wintypes

    class _ProcessEntry32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    invalid_handle = ctypes.c_void_p(-1).value
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessEntry32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessEntry32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetProcessTimes.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
    ]
    kernel32.GetProcessTimes.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    snap = kernel32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if snap == invalid_handle or not snap:
        return []
    parent_by_pid: dict[int, int] = {}
    try:
        entry = _ProcessEntry32W()
        entry.dwSize = ctypes.sizeof(_ProcessEntry32W)
        ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            parent_by_pid[int(entry.th32ProcessID)] = int(entry.th32ParentProcessID)
            ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)

    created_by_pid: dict[int, int] = {}
    cur = int(start_pid)
    seen: set[int] = set()
    while cur > 0 and cur not in seen and len(seen) < 64:
        seen.add(cur)
        ct = _win32_process_creation_filetime(kernel32, cur)
        if ct is not None:
            created_by_pid[cur] = ct
        nxt = parent_by_pid.get(cur, 0)
        if nxt <= 0 or nxt == cur:
            break
        cur = nxt

    return filter_ancestors_by_creation_time(start_pid, parent_by_pid, created_by_pid)


def _current_process_user_sid() -> str:
    from ctypes import wintypes

    class _SidAndAttributes(ctypes.Structure):
        _fields_ = [("Sid", ctypes.c_void_p), ("Attributes", wintypes.DWORD)]

    class _TokenUser(ctypes.Structure):
        _fields_ = [("User", _SidAndAttributes)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi32.OpenProcessToken.restype = wintypes.BOOL
    advapi32.GetTokenInformation.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    advapi32.GetTokenInformation.restype = wintypes.BOOL
    advapi32.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
    advapi32.ConvertSidToStringSidW.restype = wintypes.BOOL

    token = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), _TOKEN_QUERY, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        needed = wintypes.DWORD(0)
        advapi32.GetTokenInformation(token, _TOKEN_USER, None, 0, ctypes.byref(needed))
        if needed.value == 0:
            raise ctypes.WinError(ctypes.get_last_error())
        buf = ctypes.create_string_buffer(needed.value)
        if not advapi32.GetTokenInformation(token, _TOKEN_USER, buf, needed, ctypes.byref(needed)):
            raise ctypes.WinError(ctypes.get_last_error())
        token_user = ctypes.cast(buf, ctypes.POINTER(_TokenUser)).contents
        sid_ptr = wintypes.LPWSTR()
        if not advapi32.ConvertSidToStringSidW(token_user.User.Sid, ctypes.byref(sid_ptr)):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            return sid_ptr.value or ""
        finally:
            kernel32.LocalFree(ctypes.cast(sid_ptr, ctypes.c_void_p))
    finally:
        kernel32.CloseHandle(token)


class _SecurityAttributes(ctypes.Structure):
    _fields_ = [
        ("nLength", ctypes.c_uint32),
        ("lpSecurityDescriptor", ctypes.c_void_p),
        ("bInheritHandle", ctypes.c_int32),
    ]


class _Overlapped(ctypes.Structure):
    _fields_ = [
        ("Internal", ctypes.c_size_t),
        ("InternalHigh", ctypes.c_size_t),
        ("Offset", ctypes.c_uint32),
        ("OffsetHigh", ctypes.c_uint32),
        ("hEvent", ctypes.c_void_p),
    ]


class Win32PeerPipeServer:
    """Owner-only, first-instance Windows named pipe server rejecting remote clients."""

    def __init__(
        self,
        pipe_name: str,
        loop: asyncio.AbstractEventLoop,
        handler: Callable[[dict[str, Any], int], Awaitable[dict[str, Any]]],
        *,
        max_connections: int = 16,
        read_deadline_s: float = 5.0,
    ) -> None:
        self.pipe_name = validate_pipe_path(pipe_name)
        self._loop = loop
        self._handler = handler
        self._max_connections = max(1, int(max_connections))
        self._read_deadline_s = float(read_deadline_s)
        self._active = 0
        self._active_lock = threading.Lock()
        self._stop_flag = threading.Event()
        self._stop_event: int | None = None
        self._thread: threading.Thread | None = None
        self._sd: ctypes.c_void_p = ctypes.c_void_p(0)
        self._kernel32: Any = None
        self._advapi32: Any = None
        self._started = False

    @property
    def alive(self) -> bool:
        return self._started and self._thread is not None and self._thread.is_alive() and not self._stop_flag.is_set()

    def _init_win32(self) -> None:
        from ctypes import wintypes

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        a = ctypes.WinDLL("advapi32", use_last_error=True)
        k.CreateNamedPipeW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.POINTER(_SecurityAttributes),
        ]
        k.CreateNamedPipeW.restype = wintypes.HANDLE
        k.ConnectNamedPipe.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Overlapped)]
        k.ConnectNamedPipe.restype = wintypes.BOOL
        k.DisconnectNamedPipe.argtypes = [wintypes.HANDLE]
        k.DisconnectNamedPipe.restype = wintypes.BOOL
        k.FlushFileBuffers.argtypes = [wintypes.HANDLE]
        k.FlushFileBuffers.restype = wintypes.BOOL
        k.GetNamedPipeClientProcessId.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG)]
        k.GetNamedPipeClientProcessId.restype = wintypes.BOOL
        k.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
        k.CreateEventW.restype = wintypes.HANDLE
        k.SetEvent.argtypes = [wintypes.HANDLE]
        k.SetEvent.restype = wintypes.BOOL
        k.WaitForMultipleObjects.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE), wintypes.BOOL, wintypes.DWORD]
        k.WaitForMultipleObjects.restype = wintypes.DWORD
        k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k.WaitForSingleObject.restype = wintypes.DWORD
        k.GetOverlappedResult.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Overlapped), ctypes.POINTER(wintypes.DWORD), wintypes.BOOL]
        k.GetOverlappedResult.restype = wintypes.BOOL
        k.CancelIoEx.argtypes = [wintypes.HANDLE, ctypes.POINTER(_Overlapped)]
        k.CancelIoEx.restype = wintypes.BOOL
        k.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(_Overlapped)]
        k.ReadFile.restype = wintypes.BOOL
        k.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(_Overlapped)]
        k.WriteFile.restype = wintypes.BOOL
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        k.CloseHandle.restype = wintypes.BOOL
        k.LocalFree.argtypes = [ctypes.c_void_p]
        k.LocalFree.restype = ctypes.c_void_p
        a.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(wintypes.ULONG),
        ]
        a.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL
        self._kernel32 = k
        self._advapi32 = a

    def _create_instance(self, first: bool) -> int:
        invalid_handle = ctypes.c_void_p(-1).value
        open_mode = _PIPE_ACCESS_DUPLEX | _FILE_FLAG_OVERLAPPED
        if first:
            open_mode |= _FILE_FLAG_FIRST_PIPE_INSTANCE
        pipe_mode = _PIPE_TYPE_BYTE | _PIPE_READMODE_BYTE | _PIPE_WAIT | _PIPE_REJECT_REMOTE_CLIENTS
        sa = _SecurityAttributes(
            nLength=ctypes.sizeof(_SecurityAttributes),
            lpSecurityDescriptor=self._sd.value,
            bInheritHandle=0,
        )
        handle = self._kernel32.CreateNamedPipeW(
            self.pipe_name,
            open_mode,
            pipe_mode,
            _PIPE_MAX_INSTANCES,
            _PIPE_BUF_SIZE,
            _PIPE_BUF_SIZE,
            0,
            ctypes.byref(sa),
        )
        if handle == invalid_handle or not handle:
            err = ctypes.get_last_error()
            if first and err == _ERROR_ACCESS_DENIED:
                raise PermissionError(
                    f"Another process already owns the Lens reply pipe {self.pipe_name}"
                )
            raise ctypes.WinError(err)
        return handle

    def start(self) -> None:
        if os.name != "nt":
            raise OSError("Windows named pipe server requires Windows")
        self._init_win32()
        sid = _current_process_user_sid()
        sddl = owner_only_pipe_sddl(sid)
        sd_ptr = ctypes.c_void_p(0)
        if not self._advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl, _SDDL_REVISION_1, ctypes.byref(sd_ptr), None
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        self._sd = sd_ptr
        try:
            self._stop_event = self._kernel32.CreateEventW(None, True, False, None)
            if not self._stop_event:
                raise ctypes.WinError(ctypes.get_last_error())
            # Claim the pipe name exclusively as the FIRST instance before starting accept thread.
            first_handle = self._create_instance(first=True)
        except BaseException:
            self._cleanup_resources()
            raise
        self._started = True
        self._thread = threading.Thread(
            target=self._accept_loop,
            args=(first_handle,),
            name="lens-win32-reply-pipe",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_flag.set()
        if self._stop_event and self._kernel32 is not None:
            self._kernel32.SetEvent(self._stop_event)
        thread = self._thread
        if thread is not None:
            thread.join(timeout=2.5)
        self._thread = None
        self._started = False
        self._cleanup_resources()

    def _cleanup_resources(self) -> None:
        if self._stop_event and self._kernel32 is not None:
            self._kernel32.CloseHandle(self._stop_event)
            self._stop_event = None
        if self._sd and self._sd.value and self._kernel32 is not None:
            self._kernel32.LocalFree(self._sd)
            self._sd = ctypes.c_void_p(0)

    def _accept_loop(self, initial_handle: int) -> None:
        from ctypes import wintypes

        k = self._kernel32
        handle: int | None = initial_handle
        while not self._stop_flag.is_set():
            if handle is None:
                try:
                    handle = self._create_instance(first=False)
                except OSError as exc:
                    if not self._stop_flag.is_set():
                        logger.warning("[comments] win32 pipe instance creation failed: %s", exc)
                        time.sleep(0.05)
                    continue
            io_event = k.CreateEventW(None, True, False, None)
            if not io_event:
                k.CloseHandle(handle)
                handle = None
                continue
            ov = _Overlapped()
            ov.hEvent = io_event
            connected = False
            try:
                ok = k.ConnectNamedPipe(handle, ctypes.byref(ov))
                if ok:
                    connected = True
                else:
                    err = ctypes.get_last_error()
                    if err == _ERROR_PIPE_CONNECTED:
                        connected = True
                    elif err == _ERROR_IO_PENDING:
                        wait_arr = (wintypes.HANDLE * 2)(self._stop_event, io_event)
                        rc = k.WaitForMultipleObjects(2, wait_arr, False, _INFINITE)
                        if rc == _WAIT_OBJECT_0 + 1:
                            transferred = wintypes.DWORD(0)
                            if k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(transferred), False):
                                connected = True
                        else:
                            k.CancelIoEx(handle, ctypes.byref(ov))
                            transferred = wintypes.DWORD(0)
                            k.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(transferred), True)
            finally:
                k.CloseHandle(io_event)

            if not connected or self._stop_flag.is_set():
                k.CloseHandle(handle)
                handle = None
                continue

            conn_handle = handle
            handle = None
            t = threading.Thread(
                target=self._serve_connection,
                args=(conn_handle,),
                name="lens-win32-reply-conn",
                daemon=True,
            )
            t.start()
        if handle is not None:
            k.CloseHandle(handle)

    def _read_exact_overlapped(self, handle: int, count: int, deadline: float) -> bytes:
        return _read_exact_overlapped(self._kernel32, handle, count, deadline)

    def _write_all_overlapped(self, handle: int, data: bytes, timeout_s: float = 10.0) -> None:
        deadline = time.monotonic() + timeout_s
        _write_all_overlapped(self._kernel32, handle, data, deadline)
        _flush_pipe_bounded(self._kernel32, handle, deadline)

    def _send_json(self, handle: int, payload: dict[str, Any], timeout_s: float = 10.0) -> None:
        encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        frame = struct.pack(">I", len(encoded)) + encoded
        self._write_all_overlapped(handle, frame, timeout_s=timeout_s)

    def _serve_connection(self, handle: int) -> None:
        from ctypes import wintypes

        k = self._kernel32
        admitted = False
        try:
            client_pid = wintypes.ULONG(0)
            if not k.GetNamedPipeClientProcessId(handle, ctypes.byref(client_pid)) or client_pid.value == 0:
                return
            pid = int(client_pid.value)
            busy = False
            with self._active_lock:
                if self._active >= self._max_connections:
                    busy = True
                else:
                    self._active += 1
                    admitted = True
            if busy:
                # Never perform pipe I/O while holding `_active_lock`.
                self._send_json(handle, {"ok": False, "code": "busy"}, timeout_s=2.0)
                return
            deadline = time.monotonic() + self._read_deadline_s
            try:
                header = self._read_exact_overlapped(handle, 4, deadline)
                (size,) = struct.unpack(">I", header)
                if size < 2 or size > FRAME_MAX:
                    self._send_json(handle, {"ok": False, "code": "invalid"}, timeout_s=2.0)
                    return
                body = self._read_exact_overlapped(handle, size, deadline)
                request = json.loads(body.decode("utf-8"))
            except (TimeoutError, EOFError):
                return
            except (ValueError, UnicodeDecodeError, struct.error, OSError):
                try:
                    self._send_json(handle, {"ok": False, "code": "invalid"}, timeout_s=2.0)
                except (TimeoutError, OSError):
                    pass
                return
            fut = asyncio.run_coroutine_threadsafe(self._handler(request, pid), self._loop)
            try:
                response = fut.result(timeout=35.0)
            except Exception as exc:  # noqa: BLE001
                logger.warning("[comments] win32 pipe request failed (%s)", type(exc).__name__)
                response = {"ok": False, "code": "failed"}
            self._send_json(handle, response)
        except (TimeoutError, OSError):
            pass
        finally:
            if admitted:
                with self._active_lock:
                    self._active -= 1
            try:
                k.DisconnectNamedPipe(handle)
            except OSError:
                pass
            k.CloseHandle(handle)
