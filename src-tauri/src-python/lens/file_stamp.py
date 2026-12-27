"""What says that a file is still the one that was read."""
from __future__ import annotations

import os


def file_stamp(info: os.stat_result) -> str:
    """Compare only stamps taken in the same way: all by path, or all from the open file."""
    return ":".join(str(value) for value in (
        info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
    ))


def same_file_state(named: os.stat_result, opened: os.stat_result) -> bool:
    """Whether a path and an open file show the same state.

    Without the last field: on Windows it is the creation time by path, and the time of the last
    change from the open file. A change in between has another stamp at the next look by path.
    """
    return all(getattr(named, field) == getattr(opened, field)
               for field in ("st_dev", "st_ino", "st_size", "st_mtime_ns"))
