"""Bridge shard loading helpers for the Lens Python bridge."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType
from typing import Any, Iterable, MutableMapping


def load_bridge_shard(
    name: str,
    *,
    package: str,
    host_globals: MutableMapping[str, Any],
) -> ModuleType:
    """Load a bridge shard as a real module and export its symbols.

    The bridge shards still depend on a shared host namespace while the old
    monolith is being unwound. This keeps that compatibility layer explicit
    without compiling and executing source text by hand.
    """

    module_name = f"{package}.bridge_parts.{name}"
    shard_path = Path(__file__).with_name(f"{name}.py")
    spec = importlib.util.spec_from_file_location(module_name, shard_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load bridge shard {module_name!r}")

    module = importlib.util.module_from_spec(spec)
    for key, value in host_globals.items():
        if key.startswith("__"):
            continue
        module.__dict__.setdefault(key, value)

    sys.modules[module_name] = module
    spec.loader.exec_module(module)

    for key, value in module.__dict__.items():
        if key.startswith("__"):
            continue
        host_globals[key] = value

    return module


def sync_bridge_shard_namespaces(
    modules: Iterable[ModuleType],
    *,
    host_globals: MutableMapping[str, Any],
) -> None:
    """Synchronize loaded shards after all bridge symbols are available."""

    shared = {
        key: value
        for key, value in host_globals.items()
        if not key.startswith("__")
    }
    for module in modules:
        module.__dict__.update(shared)
