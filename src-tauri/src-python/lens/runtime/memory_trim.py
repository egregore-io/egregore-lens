"""Bounded Linux allocator trim and lightweight RSS inspection helpers (T-662).

On Linux/glibc, freeing multi-megabyte Python/Rust/JSON buffers inside background
threads (``BoardScheduler``, PACT reads, MCP tool invocations) leaves released
chunks retained inside glibc arenas until ``malloc_trim(0)`` returns them to the
kernel via ``madvise(MADV_DONTNEED)``.
"""
from __future__ import annotations

import ctypes
import gc
import os
import sys
import threading
import time
from collections.abc import Callable

_TRIM_LOCK = threading.Lock()
_MALLOC_TRIM_FN: Callable[[int], int] | None = None
_MALLOC_TRIM_LOADED = False
_LAST_RSS_TRIM_AT: float | None = None

DEFAULT_RSS_TRIM_THRESHOLD_MB = 130.0
DEFAULT_RSS_TRIM_INTERVAL_S = 30.0


def _load_malloc_trim() -> Callable[[int], int] | None:
    global _MALLOC_TRIM_FN, _MALLOC_TRIM_LOADED
    if _MALLOC_TRIM_LOADED:
        return _MALLOC_TRIM_FN
    _MALLOC_TRIM_LOADED = True
    if sys.platform != "linux":
        return None
    try:
        libc = ctypes.CDLL("libc.so.6")
        fn = libc.malloc_trim
        fn.argtypes = [ctypes.c_size_t]
        fn.restype = ctypes.c_int
        _MALLOC_TRIM_FN = fn
    except (OSError, AttributeError):
        _MALLOC_TRIM_FN = None
    return _MALLOC_TRIM_FN


def current_rss_bytes() -> int | None:
    """Return current process resident set size in bytes on Linux, else None."""
    if sys.platform != "linux":
        return None
    try:
        with open("/proc/self/statm", "r", encoding="ascii") as fh:
            parts = fh.read().split()
        if len(parts) < 2:
            return None
        resident_pages = int(parts[1])
        page_size = os.sysconf("SC_PAGE_SIZE")
        if resident_pages < 0 or page_size <= 0:
            return None
        return resident_pages * page_size
    except (OSError, ValueError):
        return None


def trim_allocator_now() -> bool:
    """Run cyclic GC and ask Linux glibc to return freed arena pages to the OS."""
    gc.collect()
    fn = _load_malloc_trim()
    if fn is None:
        return False
    try:
        fn(0)
        return True
    except Exception:
        return False


def maybe_trim_allocator_if_rss_high(
    *,
    threshold_mb: float = DEFAULT_RSS_TRIM_THRESHOLD_MB,
    min_interval_s: float = DEFAULT_RSS_TRIM_INTERVAL_S,
    now_monotonic: float | None = None,
) -> bool:
    """Trim glibc arenas when process RSS exceeds *threshold_mb*, rate-limited."""
    global _LAST_RSS_TRIM_AT
    rss = current_rss_bytes()
    if rss is None:
        return False
    threshold_bytes = max(1, int(float(threshold_mb) * 1024 * 1024))
    if rss < threshold_bytes:
        return False
    now = time.monotonic() if now_monotonic is None else now_monotonic
    with _TRIM_LOCK:
        if _LAST_RSS_TRIM_AT is not None and (now - _LAST_RSS_TRIM_AT) < max(0.0, float(min_interval_s)):
            return False
        _LAST_RSS_TRIM_AT = now
    return trim_allocator_now()
