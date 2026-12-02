"""The Lens plugin system — backend host, manifest, loader.

Contract: internal/design/plugin-contracts-v1.md (SETTLED v1). A plugin is a
self-contained folder: ``lens-plugin.json`` + optional backend package +
optional frontend entry + assets. This package implements the BACKEND planes:
manifest validation (gate error contract), the BackendHost, capability
enforcement, the sidecar supervisor, and the bundled-plugin loader that
replaces hand-wiring in ``runtime/app.py``.
"""

from lens.plugin.gate import PluginGateError
from lens.plugin.host import BackendHost, PluginCommandError
from lens.plugin.loader import load_bundled_plugins
from lens.plugin.manifest import PluginManifest, load_manifest
from lens.plugin.tool_permissions import PluginToolCaller
from lens.plugin.tools import PluginToolError, PluginToolRegistry, default_tool_registry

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
