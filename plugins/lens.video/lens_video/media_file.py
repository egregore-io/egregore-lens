"""A media copy on disk: a short head with its length and type, then the bytes as they came."""
import shutil
import struct
import time
from pathlib import Path

# The last eight bytes were left empty at first. They hold what a length needs beyond 32 bits.
_HEAD = struct.Struct(">I16sQ")
HEAD_SIZE = _HEAD.size


def pack_head(size: int, mime: str) -> bytes:
    return _HEAD.pack(size & 0xFFFFFFFF, mime.encode(), size >> 32)


def unpack_head(data: bytes) -> tuple[int, str]:
    low, mime, high = _HEAD.unpack(data)
    return high << 32 | low, mime.rstrip(b"\0").decode()


def _amount(size: int) -> str:
    return f"{size / 1e9:.1f} GB" if size >= 1e9 else f"{max(1, round(size / 1e6))} MB"


def require_room(folder: Path, size: int) -> None:
    free = shutil.disk_usage(folder).free
    if size > free:
        raise ValueError(f"Not enough free disk space: {_amount(size)} needed, {_amount(free)} free.")


def abandoned(folder: Path, pattern: str) -> list[Path]:
    """What an import or export left behind when Lens was closed in the middle of it."""
    before = time.time() - 86400
    return [path for path in folder.glob(pattern) if not path.is_symlink() and path.stat().st_mtime < before]
