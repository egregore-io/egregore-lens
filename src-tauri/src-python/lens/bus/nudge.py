"""Stdlib-only out-of-process nudge helper for the Lens event bus."""
from __future__ import annotations

import errno
import logging
import socket
from pathlib import Path

logger = logging.getLogger("lens.bus.nudge")


def nudge(data_root: Path) -> bool:
    """Tell a running Lens that a store has new events (best-effort, no data)."""
    af_unix = getattr(socket, "AF_UNIX", None)
    if af_unix is None:
        return False
    path = Path(data_root) / "bus" / "nudge.sock"
    sock = socket.socket(af_unix, socket.SOCK_DGRAM)
    try:
        sock.sendto(b"n", str(path))
        return True
    except OSError as exc:
        # ENOENT/ECONNREFUSED are normal when Lens is not running (CLI-only invocations).
        if exc.errno not in (errno.ENOENT, errno.ECONNREFUSED):
            logger.warning("[bus.nudge.send_failed] nudge send failed for %s: %s", path, exc)
        return False
    finally:
        sock.close()
