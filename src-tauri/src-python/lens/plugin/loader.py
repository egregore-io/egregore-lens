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
import threading
import time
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

# Core Lens modules bundled and supervised with Lens (not optional
# plugin-store integrations). Always loaded; never user-disableable.
CORE_MODULE_PLUGIN_IDS: frozenset[str] = frozenset({"lens.nexus"})

_DEADLOCK_ERROR_TYPE: type[BaseException] | None = getattr(
    getattr(importlib, "_bootstrap", None), "_DeadlockError", None
)


class _TransientPluginImportError(ImportError):
    """Raised when a plugin backend hits a transient import lock/partial-init
    error so lazy loading can retry instead of marking the plugin FAILED for
    the whole session."""


def _is_transient_import_error(exc: BaseException) -> bool:
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, _TransientPluginImportError):
            return True
        if _DEADLOCK_ERROR_TYPE is not None and isinstance(cur, _DEADLOCK_ERROR_TYPE):
            return True
        if isinstance(cur, ImportError):
            msg = str(cur).lower()
            if "deadlock" in msg or "partially initialized module" in msg:
                return True
        cur = cur.__cause__ or cur.__context__
    return False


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

    @property
    def is_core_module(self) -> bool:
        return self.plugin_id in CORE_MODULE_PLUGIN_IDS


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
    data_layer.adopt_legacy_stores_at_startup()
    InteropService(interop)
    PluginToolsService(tool_registry)
    registry = PluginRegistry(interop=interop, tools=tool_registry, data_layer=data_layer)
    if not root.is_dir():
        interop.reconcile(set())
        tool_registry.reconcile(set())
        logger.info("no bundled plugins dir at %s", root)
        return registry
    # The id's last segment IS the wire namespace — globally unique across
    # installed plugins (reviewer's audit: lens.alpha + other.alpha must not
    # both load).
    namespaces: dict[str, str] = {}
    for plugin_dir in sorted(root.iterdir()):
        if not plugin_dir.is_dir():
            continue
        if not (plugin_dir / MANIFEST_FILENAME).exists():
            continue  # not a plugin folder
        try:
            loaded = _load_one(plugin_dir, namespaces, interop, tool_registry, lane_bus, data_layer)
        except _TransientPluginImportError:
            try:
                loaded = _load_one(plugin_dir, namespaces, interop, tool_registry, lane_bus, data_layer)
            except _TransientPluginImportError as err:
                loaded = LoadedPlugin(
                    plugin_id=plugin_dir.name,
                    manifest=None,
                    error=f"backend registration raised: {err}",
                )
        if loaded.ok and loaded.manifest is not None:
            namespaces[loaded.manifest.namespace] = loaded.plugin_id
            if loaded.is_core_module:
                _emit_core_module_loaded(loaded.plugin_id, loaded.manifest.version)
        registry.plugins.append(loaded)
    loaded_ids = {p.plugin_id for p in registry.plugins if p.manifest is not None}
    interop.reconcile(loaded_ids)
    interop.grant_bundled_manifest_defaults(loaded_ids)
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


class LazyBundledPlugins:
    """Manifest-indexed lazy loader for bundled plugins (bridge-first boot).

    Reads only each plugin's ``lens-plugin.json`` up front (< 5 ms total) and
    registers a per-namespace lazy loader with ``lens.runtime.command`` so each
    plugin's Python backend imports only when first invoked or during background
    warmup after the Electron bridge is already serving RPCs.
    """

    def __init__(
        self,
        plugin_dirs: list[tuple[str, Path]],
        *,
        interop: InteropBroker,
        tool_registry: PluginToolRegistry,
        lane_bus: "LaneBus",
        data_layer: "DataLayer",
    ) -> None:
        self._plugin_dirs = plugin_dirs
        self._interop = interop
        self._tool_registry = tool_registry
        self._lane_bus = lane_bus
        self._data_layer = data_layer
        self._lock = threading.RLock()
        self._namespaces: dict[str, str] = {}
        self._loaded_dirs: set[Path] = set()
        self._reconciled = False
        self.registry = PluginRegistry(
            interop=interop,
            tools=tool_registry,
            data_layer=data_layer,
        )

    @property
    def namespaces(self) -> list[str]:
        return [ns for ns, _ in self._plugin_dirs]

    def load_plugin_dir(self, plugin_dir: Path) -> LoadedPlugin | None:
        with self._lock:
            if plugin_dir in self._loaded_dirs:
                return None
            loaded = _load_one(
                plugin_dir,
                self._namespaces,
                self._interop,
                self._tool_registry,
                self._lane_bus,
                self._data_layer,
            )
            self._loaded_dirs.add(plugin_dir)
            if loaded.ok and loaded.manifest is not None:
                self._namespaces[loaded.manifest.namespace] = loaded.plugin_id
                if loaded.is_core_module:
                    _emit_core_module_loaded(loaded.plugin_id, loaded.manifest.version)
            self.registry.plugins.append(loaded)
            return loaded

    def reconcile_once(self) -> None:
        with self._lock:
            if self._reconciled:
                return
            all_loaded = len(self._loaded_dirs) >= len(self._plugin_dirs)
            loaded_ids = {p.plugin_id for p in self.registry.plugins if p.manifest is not None}
            self._interop.reconcile(loaded_ids)
            self._interop.grant_bundled_manifest_defaults(loaded_ids)
            self._tool_registry.reconcile(
                {p.plugin_id for p in self.registry.plugins if p.ok and p.manifest is not None}
            )
            for plugin in self.registry.plugins:
                if plugin.ok:
                    for lane in self._lane_bus.registry.unmet_uses(plugin.plugin_id):
                        logger.warning(
                            "[plugin-gate] %s: lens-plugin.json#laneUses lists %s, which no loaded plugin declares."
                            " Install its owner or remove the lane",
                            plugin.plugin_id,
                            lane,
                        )
            if all_loaded:
                self._reconciled = True
            ok_ids = [p.plugin_id for p in self.registry.plugins if p.ok]
            failed_ids = [p.plugin_id for p in self.registry.plugins if not p.ok]
            logger.info(
                "plugins loaded: %s%s",
                ", ".join(ok_ids) or "(none)",
                f" — FAILED: {', '.join(failed_ids)}" if failed_ids else "",
            )

    def load_all(self) -> PluginRegistry:
        for _, plugin_dir in self._plugin_dirs:
            self.load_plugin_dir(plugin_dir)
        self.reconcile_once()
        return self.registry


def register_lazy_bundled_plugins(
    plugins_root: Path | None = None,
    *,
    interop: InteropBroker | None = None,
    tool_registry: PluginToolRegistry | None = None,
    lane_bus: "LaneBus | None" = None,
    data_layer: "DataLayer | None" = None,
) -> LazyBundledPlugins:
    """Scan plugin manifests only and register per-namespace lazy loaders."""
    from lens.bus import default_bus
    from lens.plugin.data.api import default_data_layer
    from lens.plugin.interop_commands import default_broker
    from lens.plugin.tools import default_tool_registry
    from lens.runtime.command import (
        ensure_domain_loaded,
        normalize_domain_name,
        register_lazy_domain,
    )

    root = plugins_root or _default_plugins_root()
    interop = interop or default_broker()
    tool_registry = tool_registry or default_tool_registry()
    lane_bus = lane_bus or default_bus()
    data_layer = data_layer or default_data_layer()
    data_layer.adopt_legacy_stores_at_startup()

    discovered: list[tuple[str, Path]] = []
    if root.is_dir():
        for plugin_dir in sorted(root.iterdir()):
            if not plugin_dir.is_dir():
                continue
            manifest_path = plugin_dir / MANIFEST_FILENAME
            if not manifest_path.exists():
                continue
            try:
                manifest = load_manifest(plugin_dir)
                ns = manifest.namespace
            except Exception:
                # Let eager/warmup load surface the exact PluginGateError loudly.
                ns = normalize_domain_name(plugin_dir.name)
            discovered.append((ns, plugin_dir))

    coordinator = LazyBundledPlugins(
        discovered,
        interop=interop,
        tool_registry=tool_registry,
        lane_bus=lane_bus,
        data_layer=data_layer,
    )
    for ns, plugin_dir in discovered:
        register_lazy_domain(
            ns,
            lambda p=plugin_dir: coordinator.load_plugin_dir(p),
        )

    def _load_plugins_domain() -> None:
        # Interop bootstrap & tool listing must see every bundled plugin's
        # manifest leases and registered tools, even if called before
        # background warmup reaches them.
        for ns, _ in discovered:
            ensure_domain_loaded(ns)
        coordinator.reconcile_once()

        from lens.plugin.interop_commands import InteropService
        from lens.plugin.tool_commands import PluginToolsService

        InteropService(interop)
        PluginToolsService(tool_registry)

    register_lazy_domain("plugins", _load_plugins_domain)
    if not discovered:
        coordinator.reconcile_once()
    return coordinator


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
        from lens.plugin.data.declarations import LENS_KERNEL_VERSION, is_kernel_compatible

        if manifest.kernel and not is_kernel_compatible(manifest.kernel, LENS_KERNEL_VERSION):
            if data_layer is not None:
                try:
                    data_layer.set_plugin_state(manifest.id, "disabled")
                except Exception:
                    pass
            raise PluginGateError(
                manifest.id,
                "lens-plugin.json#kernel",
                f'kernel range "{manifest.kernel}" is incompatible with Lens kernel {LENS_KERNEL_VERSION}',
                f'Update plugin for Lens kernel {LENS_KERNEL_VERSION} (existing plugin data preserved)',
            )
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
                kernel_range=manifest.kernel or "",
            )
            if data_decl is not None:
                data_layer.register_manifest_data(data_decl)
                data_registered = True
        if interop is not None:
            # Bundled plugins ship inside content-addressed release directories whose
            # path changes on every Lens build; key them by stable bundled id so
            # user-approved interop grants survive upgrades while operation/schema
            # fingerprinting in InteropBroker._prune_grants() still revokes changed contracts.
            interop.install(manifest, f"bundled:{manifest.id}")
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
    except _TransientPluginImportError as err:
        if lane_bus is not None and manifest is not None:
            lane_bus.registry.unregister(manifest.id)
        if tool_registry is not None and manifest is not None:
            tool_registry.unregister_plugin(manifest.id)
        logger.warning(
            "[plugin-gate] %s: transient import failure (will retry): %s",
            plugin_id,
            err,
        )
        raise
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
        if _is_transient_import_error(err):
            if lane_bus is not None and manifest is not None:
                lane_bus.registry.unregister(manifest.id)
            if tool_registry is not None and manifest is not None:
                tool_registry.unregister_plugin(manifest.id)
            logger.warning(
                "[plugin-gate] %s: transient import failure during registration (will retry): %s",
                plugin_id,
                err,
            )
            raise _TransientPluginImportError(str(err)) from err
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
    module = None
    retry_delays = (0.01, 0.03, 0.05)
    for attempt in range(len(retry_delays) + 1):
        try:
            module = importlib.import_module(module_path)
            break
        except Exception as err:
            if _is_transient_import_error(err):
                if attempt < len(retry_delays):
                    time.sleep(retry_delays[attempt])
                    continue
                raise _TransientPluginImportError(
                    f'transient import failure loading "{module_path}": {err}'
                ) from err
            if isinstance(err, ImportError):
                raise PluginGateError(
                    manifest.id, f"{MANIFEST_FILENAME}#backend.module",
                    f'module "{module_path}" not importable ({err})',
                    f"Ensure the package exists inside the plugin folder"
                    f" ({plugin_dir}/{module_path.split('.')[0]}/)",
                ) from err
            raise
    assert module is not None
    register = getattr(module, "register", None)
    if not callable(register):
        raise PluginGateError(
            manifest.id, f"{module_path}",
            "backend module has no register(host) function",
            "Export `def register(host: BackendHost) -> None`",
        )
    register(host)


def _emit_core_module_loaded(plugin_id: str, version: str) -> None:
    logger.info("core Lens module loaded: %s (%s)", plugin_id, version)
    try:
        from lens import trace_context

        trace_context.emit_lens_nexus_event(
            event="lens.core.module_loaded",
            level="info",
            component="lens.core",
            outcome="ok",
            summary=f"core Lens module {plugin_id} ({version}) loaded",
            data={"moduleId": plugin_id, "version": version},
        )
    except Exception:
        logger.debug("could not emit lens.core.module_loaded for %s", plugin_id, exc_info=True)
