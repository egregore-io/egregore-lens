"""The Lens plugin system — backend host, manifest, loader.

Contract: internal/design/plugin-contracts-v1.md (SETTLED v1). A plugin is a
self-contained folder: ``lens-plugin.json`` + optional backend package +
optional frontend entry + assets. This package implements the BACKEND planes:
manifest validation (gate error contract), the BackendHost, capability
enforcement, the sidecar supervisor, and the bundled-plugin loader that
replaces hand-wiring in ``runtime/app.py``.
"""
from __future__ import annotations

import importlib
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.plugin.gate import PluginGateError
    from lens.plugin.host import BackendHost, PluginCommandError
    from lens.plugin.loader import load_bundled_plugins
    from lens.plugin.manifest import PluginManifest, load_manifest
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens.plugin.tools import PluginToolError, PluginToolRegistry, default_tool_registry

_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "BackendHost": ("lens.plugin.host", "BackendHost"),
    "PluginCommandError": ("lens.plugin.host", "PluginCommandError"),
    "PluginGateError": ("lens.plugin.gate", "PluginGateError"),
    "PluginManifest": ("lens.plugin.manifest", "PluginManifest"),
    "PluginToolCaller": ("lens.plugin.tool_permissions", "PluginToolCaller"),
    "PluginToolError": ("lens.plugin.tools", "PluginToolError"),
    "PluginToolRegistry": ("lens.plugin.tools", "PluginToolRegistry"),
    "default_tool_registry": ("lens.plugin.tools", "default_tool_registry"),
    "load_bundled_plugins": ("lens.plugin.loader", "load_bundled_plugins"),
    "load_manifest": ("lens.plugin.manifest", "load_manifest"),
}

__all__ = [
    "BackendHost",
    "PluginCommandError",
    "PluginGateError",
    "PluginManifest",
    "PluginToolCaller",
    "PluginToolError",
    "PluginToolRegistry",
    "default_tool_registry",
    "load_bundled_plugins",
    "load_manifest",
]


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    module_name, attr_name = target
    value = getattr(importlib.import_module(module_name), attr_name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
