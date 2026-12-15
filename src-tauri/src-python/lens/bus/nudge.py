"""Stdlib-only out-of-process nudge helper for the Lens event bus."""
from __future__ import annotations

import socket
from pathlib import Path


def nudge(data_root: Path) -> bool:
    """Tell a running Lens that a store has new events (best-effort, no data)."""
    path = Path(data_root) / "bus" / "nudge.sock"
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        sock.sendto(b"n", str(path))
        return True
    except OSError:
        return False
    finally:
        sock.close()
