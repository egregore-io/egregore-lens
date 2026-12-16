"""The bundled-plugin loader — replaces hand-wiring in ``runtime/app.py``.

Scans the bundled plugins root (``<repo>/plugins`` or
``LENS_BUNDLED_PLUGINS_DIR``), validates each manifest through the gate,
loads declared python backends, and calls ``register(host)``.

Failure isolation: a plugin that fails the gate or throws at registration
fails ALONE and LOUDLY — the error is logged with the gate error contract and
recorded on the plugin record (surfaces render it); the kernel and sibling
plugins are untouched.
"""

from __future__ import annotations

import importlib
import logging
import os
import sys
from dataclasses import dataclass, field
from typing import TYPE_CHECKING
from pathlib import Path

from lens.plugin.gate import PluginGateError
from lens.plugin.host import BackendHost
from lens.plugin.manifest import MANIFEST_FILENAME, PluginManifest, load_manifest
from lens.plugin.sidecar import SidecarSupervisor
from lens.plugin.interop import InteropBroker, InteropError
from lens.plugin.tools import PluginToolRegistry
from lens.runtime.command import _REGISTRY

if TYPE_CHECKING:
    from lens.bus import LaneBus
    from lens.plugin.data.api import DataLayer

logger = logging.getLogger(__name__)


@dataclass
class LoadedPlugin:
    plugin_id: str
    manifest: PluginManifest | None
    host: BackendHost | None = None
    supervisor: SidecarSupervisor | None = None
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None


@dataclass
class PluginRegistry:
    plugins: list[LoadedPlugin] = field(default_factory=list)
    interop: InteropBroker | None = None
    tools: PluginToolRegistry | None = None
    data_layer: "DataLayer | None" = None

    def get(self, plugin_id: str) -> LoadedPlugin | None:
        for plugin in self.plugins:
            if plugin.plugin_id == plugin_id:
                return plugin
        return None


def _default_plugins_root() -> Path:
    override = os.environ.get("LENS_BUNDLED_PLUGINS_DIR")
    if override:
        return Path(override).expanduser()
    # loader.py -> plugin -> lens -> src-python -> src-tauri -> <repo>
    return Path(__file__).resolve().parents[4] / "plugins"


def load_bundled_plugins(
    plugins_root: Path | None = None,
    *,
    interop: InteropBroker | None = None,
    tool_registry: PluginToolRegistry | None = None,
    lane_bus: "LaneBus | None" = None,
    data_layer: "DataLayer | None" = None,
) -> PluginRegistry:
    from lens.bus import default_bus
    from lens.plugin.data.api import default_data_layer
    from lens.plugin.interop_commands import InteropService, default_broker
    from lens.plugin.tool_commands import PluginToolsService
    from lens.plugin.tools import default_tool_registry

    root = plugins_root or _default_plugins_root()
    interop = interop or default_broker()
    tool_registry = tool_registry or default_tool_registry()
    lane_bus = lane_bus or default_bus()
    data_layer = data_layer or default_data_layer()
    InteropService(interop)
    PluginToolsService(tool_registry)
    registry = PluginRegistry(interop=interop, tools=tool_registry, data_layer=data_layer)
    if not root.is_dir():
        interop.reconcile(set())
        tool_registry.reconcile(set())
        logger.info("no bundled plugins dir at %s", root)
        return registry
    # The id's last segment IS the wire namespace — globally unique across
    # installed plugins (beatrice's audit: lens.alpha + other.alpha must not
    # both load).
    namespaces: dict[str, str] = {}
    for plugin_dir in sorted(root.iterdir()):
        if not plugin_dir.is_dir():
            continue
        if not (plugin_dir / MANIFEST_FILENAME).exists():
            continue  # not a plugin folder
        loaded = _load_one(plugin_dir, namespaces, interop, tool_registry, lane_bus, data_layer)
        if loaded.ok and loaded.manifest is not None:
            namespaces[loaded.manifest.namespace] = loaded.plugin_id
        registry.plugins.append(loaded)
    interop.reconcile({p.plugin_id for p in registry.plugins if p.manifest is not None})
    tool_registry.reconcile({p.plugin_id for p in registry.plugins if p.ok and p.manifest is not None})
    for plugin in registry.plugins:
        if plugin.ok:
            for lane in lane_bus.registry.unmet_uses(plugin.plugin_id):
                logger.warning(
                    "[plugin-gate] %s: lens-plugin.json#laneUses lists %s, which no loaded plugin declares."
                    " Install its owner or remove the lane", plugin.plugin_id, lane,
                )
    loaded = [p.plugin_id for p in registry.plugins if p.ok]
    failed = [p.plugin_id for p in registry.plugins if not p.ok]
    logger.info(
        "plugins loaded: %s%s",
        ", ".join(loaded) or "(none)",
        f" — FAILED: {', '.join(failed)}" if failed else "",
    )
    return registry


def _load_one(
    plugin_dir: Path,
    namespaces: dict[str, str] | None = None,
    interop: InteropBroker | None = None,
    tool_registry: PluginToolRegistry | None = None,
    lane_bus: "LaneBus | None" = None,
    data_layer: "DataLayer | None" = None,
) -> LoadedPlugin:
    plugin_id = plugin_dir.name
    manifest = None
    data_registered = False
    try:
        manifest = load_manifest(plugin_dir)
        if lane_bus is not None:
            from lens.bus.declarations import parse_manifest_lanes

            lanes, uses = parse_manifest_lanes(manifest.id, manifest.lanes, manifest.lane_uses)
            lane_bus.registry.register(manifest.id, lanes, uses)
        if data_layer is not None and manifest.data is not None:
            from lens.plugin.data.declarations import parse_manifest_data

            data_decl = parse_manifest_data(
                manifest.id,
                manifest.data,
                manifest.capabilities,
                manifest.requires,
            )
            if data_decl is not None:
                data_layer.register_manifest_data(data_decl)
                data_registered = True
        if interop is not None:
            interop.install(manifest, str(plugin_dir.resolve()))
        taken = (namespaces or {}).get(manifest.namespace)
        if taken is not None:
            raise PluginGateError(
                manifest.id, "lens-plugin.json#id",
                f'namespace "{manifest.namespace}" is already owned by'
                f' plugin "{taken}" (the id\'s last segment is the wire'
                " namespace and must be globally unique)",
                "Rename the plugin id's last segment",
            )
        supervisor = SidecarSupervisor(manifest) if manifest.sidecars else None
        host = BackendHost(
            manifest,
            supervisor=supervisor,
            interop=interop,
            lane_bus=lane_bus,
            data_layer=data_layer,
        )
        host._data_registered = data_registered
        if manifest.backend is not None and manifest.backend.kind == "python":
            _register_python_backend(plugin_dir, manifest, host)
        if tool_registry is not None and manifest.contributes.agent_tools:
            tool_registry.register_plugin_tools(
                manifest,
                bound_tools=host.bound_tools,
                command_registry=_REGISTRY,
            )
        if interop is not None:
            interop.check_backend_bindings(manifest.id)
            if not any(op["handler"] == "frontend" for ex in (manifest.interop or {}).get("exports", []) for op in ex["operations"]):
                interop.activate(manifest.id)
        if supervisor is not None and "onBoot:sidecars" in manifest.activation:
            supervisor.start_all()
    except (PluginGateError, InteropError) as err:
        _lanes_failed(lane_bus, manifest, str(err))
        if data_layer is not None and manifest is not None and data_registered:
            data_layer.set_plugin_state(manifest.id, "disabled")
        if interop is not None and manifest is not None and manifest.id in interop.installed:
            interop.set_unavailable(manifest.id, "failed")
        if tool_registry is not None and manifest is not None:
            tool_registry.unregister_plugin(manifest.id)
        logger.error("%s", err)
        return LoadedPlugin(
            plugin_id=manifest.id if manifest is not None else plugin_id,
            manifest=manifest, error=str(err)
        )
    except Exception as err:  # plugin bugs fail the PLUGIN, not the bridge
        _lanes_failed(lane_bus, manifest, f"backend registration raised: {err}")
        if data_layer is not None and manifest is not None and data_registered:
            data_layer.set_plugin_state(manifest.id, "disabled")
        if interop is not None and manifest is not None and manifest.id in interop.installed:
            interop.set_unavailable(manifest.id, "failed")
        if tool_registry is not None and manifest is not None:
            tool_registry.unregister_plugin(manifest.id)
        logger.exception(
            "[plugin-gate] %s: backend registration raised", plugin_id
        )
        return LoadedPlugin(
            plugin_id=manifest.id if manifest is not None else plugin_id, manifest=manifest,
            error=f"backend registration raised: {err}",
        )
    _core_plugin_event(lane_bus, "plugin.loaded", {"pluginId": manifest.id, "version": manifest.version})
    return LoadedPlugin(
        plugin_id=manifest.id, manifest=manifest,
        host=host, supervisor=supervisor,
    )


def _core_plugin_event(lane_bus: "LaneBus | None", event_type: str, payload: dict) -> None:
    if lane_bus is None:
        return
    from lens.bus.core_events import publish_core

    # The bus never takes plugin loading down: publish_core logs, never raises.
    publish_core("lens.core/plugins", event_type, payload, by="lens.loader", lane_bus=lane_bus)


def _lanes_failed(lane_bus: "LaneBus | None", manifest: PluginManifest | None, error: str) -> None:
    if lane_bus is None or manifest is None:
        return
    lane_bus.registry.unregister(manifest.id)
    _core_plugin_event(lane_bus, "plugin.failed", {"pluginId": manifest.id, "error": error[:2048]})


def _register_python_backend(
    plugin_dir: Path, manifest: PluginManifest, host: BackendHost
) -> None:
    # The plugin folder is self-contained: its root is importable, so
    # "lens_nexus.backend" lives at plugins/lens.nexus/lens_nexus/backend.py.
    root = str(plugin_dir)
    if root not in sys.path:
        sys.path.insert(0, root)
    module_path = manifest.backend.module  # validated non-null by the gate
    try:
        module = importlib.import_module(module_path)
    except ImportError as err:
        raise PluginGateError(
            manifest.id, f"{MANIFEST_FILENAME}#backend.module",
            f'module "{module_path}" not importable ({err})',
            f"Ensure the package exists inside the plugin folder"
            f" ({plugin_dir}/{module_path.split('.')[0]}/)",
        ) from err
    register = getattr(module, "register", None)
    if not callable(register):
        raise PluginGateError(
            manifest.id, f"{module_path}",
            "backend module has no register(host) function",
            "Export `def register(host: BackendHost) -> None`",
        )
    register(host)
