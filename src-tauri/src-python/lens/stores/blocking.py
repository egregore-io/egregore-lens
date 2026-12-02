"""Shared bounded thread pool for offloading blocking SQLite/filesystem reads.

Using a single module-level ``ThreadPoolExecutor`` instead of ``asyncio.to_thread``
keeps worker threads bounded across the process and avoids creating (and leaking)
per-event-loop default executors when callers run short-lived loops.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
import contextvars
import functools
from typing import Any, TypeVar

_T = TypeVar("_T")
_EXECUTOR = ThreadPoolExecutor(max_workers=8, thread_name_prefix="lens-io")


async def run_blocking(fn: Callable[..., _T], *args: Any, **kwargs: Any) -> _T:
    """Run ``fn(*args, **kwargs)`` on the shared bounded I/O thread pool."""
    loop = asyncio.get_running_loop()
    ctx = contextvars.copy_context()
    call = functools.partial(ctx.run, fn, *args, **kwargs)
    return await loop.run_in_executor(_EXECUTOR, call)
