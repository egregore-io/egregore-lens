"""Egregore Lens Python bridge package.

The Tauri entrypoint is kept intentionally small. The heavy bridge runtime
loads lazily from `lens.bridge` when the host asks for `main()`.
"""

from __future__ import annotations

from importlib import import_module
from typing import Any


def main() -> int:
    from .bridge import main as bridge_main

    return bridge_main()


def __getattr__(name: str) -> Any:
    bridge = import_module(".bridge", __name__)
    if name == "bridge":
        return bridge
    try:
        return getattr(bridge, name)
    except AttributeError:
        raise AttributeError(name) from None
