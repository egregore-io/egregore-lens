"""Small capability checks shared by the desktop host and packaged plugins."""

import os
import signal


def private_file_mode(fd: int) -> None:
    """For new exclusive files only. Windows inherits the parent directory ACL."""
    if hasattr(os, "fchmod"):
        os.fchmod(fd, 0o600)


def kill_process_tree(proc) -> None:
    """Stop an owned POSIX session, or use the child handle on Windows."""
    try:
        if hasattr(os, "killpg") and hasattr(signal, "SIGKILL"):
            os.killpg(proc.pid, signal.SIGKILL)
        elif proc.returncode is None:
            proc.kill()
    except ProcessLookupError:
        pass


def _windows_lock(fd: int, *, release: bool = False) -> None:
    """Lock byte zero, even on an empty file. Preserve the caller's write offset."""
    try:
        import msvcrt
    except ImportError:
        raise OSError("File locking is unavailable on this system.") from None
    mode = msvcrt.LK_UNLCK if release else msvcrt.LK_NBLCK
    position = os.lseek(fd, 0, os.SEEK_CUR)
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, mode, 1)
    finally:
        os.lseek(fd, position, os.SEEK_SET)


def lock_file(fd: int) -> None:
    """Acquire an exclusive nonblocking process lock or raise OSError."""
    try:
        import fcntl
    except ImportError:
        return _windows_lock(fd)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock_file(fd: int) -> None:
    try:
        import fcntl
    except ImportError:
        return _windows_lock(fd, release=True)
    fcntl.flock(fd, fcntl.LOCK_UN)
