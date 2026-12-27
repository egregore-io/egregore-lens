"""Native Windows publication for the workspace editor. No permissive fallback."""

import ctypes
import errno
import os
import stat
from ctypes import wintypes as w


def _call(dll, name, args, result=w.BOOL):
    function = getattr(ctypes.WinDLL(dll, use_last_error=True), name)
    function.argtypes = args
    function.restype = result
    return function


def _create(path, access, mode, flags, security=None):
    create = _call("kernel32", "CreateFileW", [
        w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE,
    ], w.HANDLE)
    # Share read/write/delete. Do not follow a substituted reparse point.
    handle = create(path, access, 7 if security is None else 0, security, mode, flags | 0x00200000, None)
    if handle == w.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    return handle


def _descriptor(handle, flags):
    import msvcrt
    try:
        return msvcrt.open_osfhandle(handle, os.O_BINARY | flags)
    except BaseException:
        _call("kernel32", "CloseHandle", [w.HANDLE])(handle)
        raise


def open_source(path, *, writable=False):
    access = 0x80000000 | (0x40000000 if writable else 0)  # GENERIC_READ / WRITE
    fd = _descriptor(_create(path, access, 3, 0), os.O_RDWR if writable else os.O_RDONLY)
    try:
        if os.fstat(fd).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise OSError(errno.ELOOP, "Open the file this link points to")
        return fd
    except BaseException:
        os.close(fd)
        raise


class _SecurityAttributes(ctypes.Structure):
    _fields_ = [("length", w.DWORD), ("descriptor", w.LPVOID), ("inherit", w.BOOL)]


def _check_identity(current, expected, message):
    if (not stat.S_ISREG(current.st_mode) or not os.path.samestat(current, expected)
            or current.st_nlink != 1 or current.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise OSError(message)


def _source_dacl(source, expected):
    import msvcrt

    # Keep the checked file open through both calls. A rename must never
    # substitute another file's permissions between validation and creation.
    get = _call("advapi32", "GetKernelObjectSecurity", [
        w.HANDLE, w.DWORD, w.LPVOID, w.DWORD, ctypes.POINTER(w.DWORD),
    ])
    fd = open_source(source)
    try:
        _check_identity(os.fstat(fd), expected, "The original file changed")
        handle = msvcrt.get_osfhandle(fd)
        size = w.DWORD()
        get(handle, 4, None, 0, ctypes.byref(size))  # DACL_SECURITY_INFORMATION
        if not size.value:
            raise ctypes.WinError(ctypes.get_last_error())
        descriptor = ctypes.create_string_buffer(size.value)
        if not get(handle, 4, descriptor, len(descriptor), ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        return descriptor
    finally:
        os.close(fd)


def sibling(source, prefix, expected):
    """Create with the source DACL before writing any bytes, even in a shared folder."""
    descriptor = _source_dacl(source, expected)
    protect = _call("advapi32", "SetSecurityDescriptorControl", [w.LPVOID, w.WORD, w.WORD])
    if not protect(descriptor, 0x1000, 0x1000):  # SE_DACL_PROTECTED
        raise ctypes.WinError(ctypes.get_last_error())
    security = _SecurityAttributes(ctypes.sizeof(_SecurityAttributes), ctypes.addressof(descriptor), False)
    path = os.path.join(os.path.dirname(source), prefix + os.urandom(12).hex())
    handle = _create(path, 0x40000000, 1, 0, ctypes.byref(security))  # GENERIC_WRITE, CREATE_NEW
    try:
        return _descriptor(handle, os.O_WRONLY), path
    except BaseException:
        os.unlink(path)
        raise


def publish_copy(staged, dest, identity, selected, expected):
    _check_identity(os.lstat(selected), expected, "The original file changed")
    _check_identity(os.lstat(staged), identity, "The staged file changed")
    os.rename(staged, dest)  # Windows refuses an existing destination.


def replace(staged, path, identity, expected):
    _check_identity(os.lstat(staged), identity, "The staged file changed")
    # ReplaceFile merges the target DACL, encryption, compression and streams.
    # Carry over ordinary DOS attributes explicitly, without ignoring merge errors.
    # os.access(W_OK) on Windows only checks the read-only bit. Require
    # actual write access to the existing file, without truncating it.
    fd = open_source(path, writable=True)
    try:
        target = os.fstat(fd)
        _check_identity(target, expected, "The file changed while saving")
    finally:
        os.close(fd)
    attributes = target.st_file_attributes
    if attributes & (stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_READONLY):
        raise OSError("The file is now a link or read-only")
    mask = (stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_SYSTEM | stat.FILE_ATTRIBUTE_ARCHIVE
            | stat.FILE_ATTRIBUTE_NOT_CONTENT_INDEXED | stat.FILE_ATTRIBUTE_TEMPORARY)
    if not _call("kernel32", "SetFileAttributesW", [w.LPCWSTR, w.DWORD])(
            staged, attributes & mask or stat.FILE_ATTRIBUTE_NORMAL):
        raise ctypes.WinError(ctypes.get_last_error())
    publish = _call("kernel32", "ReplaceFileW", [
        w.LPCWSTR, w.LPCWSTR, w.LPCWSTR, w.DWORD, w.LPVOID, w.LPVOID,
    ])
    if not publish(path, staged, None, 0, None, None):
        raise ctypes.WinError(ctypes.get_last_error())
