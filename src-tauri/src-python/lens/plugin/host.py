"""BackendHost — what a plugin backend's ``register(host)`` receives.

Contract §3.2 (FROZEN). The host is the plugin's ONLY door to the kernel:
- ``command(fn)``: wire name is DERIVED (``<ns>.<fn.__name__>``) — a foreign
  namespace is inexpressible, not merely validated.
- ``storage`` / ``storage_dir``: private, scoped to the plugin id.
- ``lanes``: the Lens event bus, gated by ``lanes`` / ``laneUses``.
- ``sidecar(id)``: handles for the plugin's OWN sidecars.
- ``kernel``: capability-gated read access to kernel services.

Command fns keep the existing CommandService anatomy (pydantic ``body``,
``app_handle``, pydantic result) — plugin commands are indistinguishable from
domain commands on the wire.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
import threading
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.platform_support import private_file_mode
from lens.plugin.gate import PluginGateError
from lens.runtime.command import _REGISTRY, _REGISTRY_LOCK, _ipc_wrap

if TYPE_CHECKING:
    from lens.bus import LaneBus
    from lens.plugin.data.api import DataLayer, PluginDataAPI
    from lens.plugin.interop import InteropBroker
    from lens.plugin.manifest import PluginManifest
    from lens.plugin.sidecar import SidecarHandle, SidecarSupervisor

logger = logging.getLogger(__name__)

class PluginCommandError(RuntimeError):
    """Raise from a plugin command for a renderer-facing failure. ``kind``
    routes presentation: user | config | upstream (unknown exceptions map to
    "internal" on the same surfaceUserAction path)."""

    def __init__(self, message: str, kind: str = "user"):
        self.kind = kind
        super().__init__(message)


def _data_root() -> Path:
    override = os.environ.get("LENS_DATA_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".local" / "share" / "egregore-lens"


def _ensure_private_dir_no_symlink(directory: Path) -> None:
    if directory.is_symlink():
        raise ValueError(f"refusing symlink plugin storage directory {directory}")
    if directory.exists() and not directory.is_dir():
        raise ValueError(f"refusing non-directory plugin storage path {directory}")
    directory.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        os.chmod(directory, 0o700)


_STORAGE_LOCKS_GUARD = threading.Lock()
_STORAGE_LOCKS: dict[Path, threading.RLock] = {}


def _storage_lock_for(path: Path) -> threading.RLock:
    # Normalize parent directory without dereferencing a symlink leaf so distinct
    # `_Storage` instances targeting the same `storage.json` always share one RLock.
    key = path.parent.resolve(strict=False) / path.name
    with _STORAGE_LOCKS_GUARD:
        lock = _STORAGE_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _STORAGE_LOCKS[key] = lock
        return lock


class _Storage:
    """Plugin-scoped KV, JSON-file backed (wave-1; swap for a store later
    without contract change — get/set/delete/update is the frozen surface).

    Protected by a per-path RLock (shared across instances targeting the same
    storage file) and atomic 0600 writes (0700 parent dir, refusing symlinks on
    writes) so plugin secrets (bearer, cookies, CSRF, MCP env/headers) and
    concurrent read-modify-write updates are safe in one place.
    """

    def __init__(self, path: Path):
        self._path = path
        self._lock = _storage_lock_for(path)

    def _read_unlocked(self) -> dict[str, Any]:
        if self._path.parent.is_symlink() or self._path.is_symlink():
            logger.error("refusing symlink in plugin storage %s", self._path)
            return {}
        if not self._path.is_file():
            return {}
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, json.JSONDecodeError):
            logger.error("plugin storage unreadable at %s", self._path)
            return {}

    def _write_unlocked(self, data: dict[str, Any]) -> None:
        _ensure_private_dir_no_symlink(self._path.parent)
        if self._path.is_symlink():
            raise ValueError(f"refusing symlink plugin storage file {self._path}")
        encoded = json.dumps(data, indent=1)
        fd, tmp_name = tempfile.mkstemp(
            prefix=".storage-", suffix=".tmp", dir=str(self._path.parent)
        )
        tmp_path = Path(tmp_name)
        try:
            private_file_mode(fd)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(encoded)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, self._path)
            if os.name == "posix":
                os.chmod(self._path, 0o600)
        except BaseException:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def get(self, key: str, default: Any = None) -> Any:
        with self._lock:
            return self._read_unlocked().get(key, default)

    def set(self, key: str, value: Any) -> None:
        with self._lock:
            data = self._read_unlocked()
            data[key] = value
            self._write_unlocked(data)

    def update(
        self,
        key: str,
        updater: Callable[[Any], Any],
        default: Any = None,
    ) -> Any:
        """Atomically read-modify-write one key under the storage lock."""
        with self._lock:
            data = self._read_unlocked()
            current = data.get(key, default)
            updated = updater(current)
            data[key] = updated
            self._write_unlocked(data)
            return updated

    def delete(self, key: str) -> None:
        with self._lock:
            data = self._read_unlocked()
            if key in data:
                del data[key]
                self._write_unlocked(data)


class KernelReads:
    """Read-only kernel access (contract §3.2 + C25). Writes go through
    commands. One capability ↔ one door — plugins never import `lens.*`."""

    def __init__(self, host: "BackendHost"):
        self._host = host

    @property
    def appspace(self) -> Any:
        self._host.require_capability("kernel:sessions:read")
        from lens.appspace import configure_egregore_appspace

        return configure_egregore_appspace()



def assert_plugin_namespace(namespace: str, plugin_id: str) -> None:
    """C4 I4 door: a plugin namespace enters the wire-name space through
    :func:`lens.runtime.command.register_wire_domain` — kernel collisions and
    malformed segments are gate errors, never silent shadowing."""
    from lens.runtime.command import _EXTRA_DOMAINS, register_wire_domain

    if namespace in _EXTRA_DOMAINS:
        return  # re-registration of the same plugin namespace is idempotent
    try:
        register_wire_domain(namespace, owner=f"plugin {plugin_id}")
    except ValueError as err:
        raise PluginGateError(
            plugin_id, "namespace",
            str(err),
            "Pick a namespace that is a valid lowercase segment and does not "
            "collide with a kernel service domain",
        ) from err


_SHUTDOWNS: list[tuple["BackendHost", Callable[[], Awaitable[None]]]] = []


async def shut_down_backends() -> None:
    """Lens closes: every backend finishes what it asked to finish, each within its own limit."""
    for (host, _), result in zip(
        ending := list(_SHUTDOWNS),
        await asyncio.gather(*(shutdown() for _, shutdown in ending), return_exceptions=True),
    ):
        if isinstance(result, Exception):
            logger.warning("shutdown of %s failed (%s)", host.plugin_id, type(result).__name__)


class BackendHost:
    def __init__(
        self,
        manifest: "PluginManifest",
        supervisor: "SidecarSupervisor | None" = None,
        interop: "InteropBroker | None" = None,
        lane_bus: "LaneBus | None" = None,
        data_layer: "DataLayer | None" = None,
    ):
        self.manifest = manifest
        self.plugin_id = manifest.id
        assert_plugin_namespace(manifest.namespace, manifest.id)
        self.namespace = manifest.namespace
        self.capabilities: frozenset[str] = frozenset(manifest.capabilities)
        self._supervisor = supervisor
        self._interop = interop
        self._lane_bus = lane_bus
        self._lanes: PluginLanes | None = None
        self._data_layer = data_layer
        self._data_api: PluginDataAPI | None = None
        self._data_registered = False
        self._tools: dict[str, tuple[Callable[..., Any], Callable[..., Any] | None]] = {}
        self.kernel = KernelReads(self)

    def export_operation(self, contract: str, version: int, operation: str, fn: Callable) -> None:
        """Bind a declared backend export. Handler receives (JSON args, context).

        context.cancelled is cooperative; work must observe it when practical.
        This does not register a foreign backend namespace command.
        """
        if self._interop is None:
            raise PluginGateError(self.plugin_id, "interop", "interop host is not attached", "Load the plugin through the manifest loader")
        self._interop.bind_backend(self.plugin_id, contract, version, operation, fn)

    async def receive_project_message(
        self, integration_id: str, *, kind: str, source: str, sender_id: str,
        message_id: str, body: str, app_handle: Any,
        channel: str | None = None,
    ) -> bool:
        """Inbound half of the C35 project integration's comment delivery port.

        Only the provider backend has this door. The manifest supplies its
        ownership and eligible link kinds; the comments store resolves the thread.
        """
        integrations = self.manifest.contributes.project_integrations
        if not any(item.id == integration_id and item.fleet and kind in item.fleet.kinds
                   for item in integrations):
            return False
        from lens.domains.projects.action_item_updates import file_ticket_update, parse_ticket_update_envelope

        if parse_ticket_update_envelope(body) is not None:
            return await file_ticket_update(
                provider_id=self.plugin_id, integration_id=integration_id, kind=kind, source=source,
                sender_id=sender_id, message_id=message_id, body=body, app_handle=app_handle,
                channel=channel,
            )
        from lens.domains.comments.delivery import file_thread_reply

        return await file_thread_reply(
            provider_id=self.plugin_id, integration_id=integration_id, kind=kind, source=source,
            sender_id=sender_id, message_id=message_id, body=body, app_handle=app_handle,
        )

    # -- capabilities ------------------------------------------------------
    def require_capability(self, capability: str) -> None:
        if capability not in self.capabilities:
            raise PluginGateError(
                self.plugin_id, "capabilities",
                f'uses "{capability}" without declaring it',
                f'Add "{capability}" to capabilities in lens-plugin.json',
            )

    # -- commands ----------------------------------------------------------
    def command(self, fn: Callable) -> None:
        """Register ``fn`` as ``<ns>.<fn.__name__>`` — namespace derived,
        unforgeable. Keeps the CommandService anatomy (body/app_handle)."""
        wire = f"{self.namespace}.{fn.__name__}"
        wrapped = _ipc_wrap(wire, fn)
        with _REGISTRY_LOCK:
            if wire in _REGISTRY:
                raise PluginGateError(
                    self.plugin_id, f"command {fn.__name__}",
                    f'wire "{wire}" is already registered',
                    "Rename the function — one handler per wire",
                )
            _REGISTRY[wire] = wrapped

    # -- MCP agent tools -------------------------------------------
    def tool(
        self,
        tool_id: str,
        fn: Callable[..., Any],
        *,
        scope_resolver: Callable[..., Any] | None = None,
    ) -> None:
        """Bind a manifest-declared ``contributes.agentTools`` handler.

        The handler receives ``(arguments, caller, app_handle)`` where ``caller``
        is a host-verified :class:`lens.plugin.tool_permissions.PluginToolCaller`
        (never parsed from LLM arguments). ``scope_resolver``, when provided,
        receives ``(arguments, caller)`` and returns the resolved resource scope
        and execution fence under ``mcp:<namespace>/...`` for audit attribution
        and resource consistency checks.
        """
        self.require_capability("mcp:tools")
        declared_ids = {t.id for t in self.manifest.contributes.agent_tools}
        if tool_id not in declared_ids:
            raise PluginGateError(
                self.plugin_id,
                f'tool("{tool_id}")',
                f'agent tool "{tool_id}" is not declared in contributes.agentTools',
                f'Declare id "{tool_id}" in lens-plugin.json#contributes.agentTools',
            )
        if tool_id in self._tools:
            raise PluginGateError(
                self.plugin_id,
                f'tool("{tool_id}")',
                f'agent tool "{tool_id}" is already bound',
                "Bind each declared agentTool id once",
            )
        self._tools[tool_id] = (fn, scope_resolver)

    @property
    def bound_tools(self) -> dict[str, tuple[Callable[..., Any], Callable[..., Any] | None]]:
        return dict(self._tools)

    # -- storage -----------------------------------------------------------
    @property
    def storage_dir(self) -> Path:
        self.require_capability("storage")
        path = _data_root() / "plugins" / self.plugin_id
        path.mkdir(parents=True, exist_ok=True)
        return path

    @property
    def storage(self) -> _Storage:
        return _Storage(self.storage_dir / "storage.json")

    # -- plugin data layer (contract C24, capability storage:data) ----------
    @property
    def data(self) -> "PluginDataAPI":
        """Typed Host Data Layer API (C24). Gated by ``storage:data``; never
        exposes raw SQLite connections, SQL strings, or ``.db`` file paths."""
        self.require_capability("storage:data")
        if self._data_api is None:
            from lens.plugin.data.api import default_data_layer
            from lens.plugin.data.declarations import parse_manifest_data

            layer = self._data_layer or default_data_layer(_data_root())
            if self.manifest.data is not None and not self._data_registered:
                decl = parse_manifest_data(
                    self.plugin_id,
                    self.manifest.data,
                    self.manifest.capabilities,
                    self.manifest.requires,
                    kernel_range=self.manifest.kernel or "",
                )
                if decl is not None:
                    layer.register_manifest_data(decl)
                self._data_registered = True
            self._data_api = layer.for_plugin(self.plugin_id)
        return self._data_api

    # -- folder spaces (contract C23) ---------------------------------------
    def space(self, slug: str) -> Path:
        """A kernel-provisioned data folder (C23 I2). Gated twice: the slug
        must be declared in the manifest's ``dataSpaces`` (I1) and spaces are
        storage, so the ``storage`` capability must be declared too. The
        kernel owns WHERE; the contents are the plugin's own (I3) — UNLESS
        the declaration names a content type, which grants the kernel the
        REVERSE read (declared `pact-sessions` spaces are
        what platform-wide session search sweeps)."""
        if not any(space.slug == slug for space in self.manifest.data_spaces):
            raise PluginGateError(
                self.plugin_id, f'space("{slug}")',
                "folder space is not declared",
                f'Add {{"slug": "{slug}"}} to dataSpaces in lens-plugin.json',
            )
        self.require_capability("storage")
        path = _data_root() / "plugins" / self.plugin_id / "spaces" / slug
        path.mkdir(parents=True, exist_ok=True)
        return path

    # -- provided libraries (manifest `uses`) --------------------------------
    @property
    def pact(self) -> Any:
        """LENS'S OWN pactree engine, handed over on request (manifest
        `uses: ["pact"]`). Not kernel internals — a shared library provision:
        the plugin stays decoupled from `lens.*` while running the SAME
        engine version the kernel writes with (version drift between writer
        and reader is a real .pact corruption class). A plugin that does not
        declare it may still bundle its own pactree."""
        if "pact" not in self.manifest.uses:
            raise PluginGateError(
                self.plugin_id, "pact",
                "provided library is not declared",
                'Add "pact" to uses in lens-plugin.json',
            )
        import pactree
        import pactree.components
        import pactree.context.base

        return pactree

    # -- lanes: the Lens event bus --------------------------------
    @property
    def lanes(self) -> "PluginLanes":
        """The plugin's door to the Lens event bus. Publishing and subscribing
        are gated by the manifest's ``lanes`` and ``laneUses``."""
        if self._lanes is None:
            from lens.bus import default_bus

            self._lanes = PluginLanes(self.plugin_id, self._lane_bus or default_bus(), host=self)
        return self._lanes

    # -- sidecars ----------------------------------------------------------
    def sidecar(self, sidecar_id: str) -> "SidecarHandle":
        self.require_capability("sidecar")
        if self._supervisor is None:
            raise PluginGateError(
                self.plugin_id, f'sidecar("{sidecar_id}")',
                "no sidecar supervisor attached",
                "Declare the sidecar in lens-plugin.json (the loader attaches"
                " the supervisor)",
            )
        return self._supervisor.handle(sidecar_id)

    # -- bus transport (contract §3.2, capability bus:transport) ------------
    def register_bus_transport(self, transport: Any) -> None:
        self.require_capability("bus:transport")
        from lens.plugin import bus_bridge

        bus_bridge.register_transport(self.plugin_id, transport)

    # -- active-agent inventory seat (usage-monitoring.md, events:fleet) ---
    def register_active_agent_inventory(self, provider: Callable[[str, Any], Any]) -> None:
        self.require_capability("events:fleet")
        from lens.plugin import agent_inventory

        agent_inventory.register_provider(self.plugin_id, provider)
        self._inventory_registered = True

    # -- lifecycle ----------------------------------------------------------
    def on_shutdown(self, shutdown: Callable[[], Awaitable[None]]) -> None:
        """Called once when Lens closes. Lens ends the process soon after, so it must keep itself short."""
        _SHUTDOWNS.append((self, shutdown))

    def dispose(self) -> None:
        _SHUTDOWNS[:] = [entry for entry in _SHUTDOWNS if entry[0] is not self]
        if getattr(self, "_inventory_registered", False):
            from lens.plugin import agent_inventory

            agent_inventory.unregister_provider(self.plugin_id)
            self._inventory_registered = False
        if self._lanes is not None:
            self._lanes.dispose()


class PluginLanes:
    """``host.lanes``: publish declared changes, set now-lane values, and
    subscribe to lanes the plugin lists in ``laneUses`` (or owns)."""

    def __init__(self, plugin_id: str, bus: "LaneBus", *, host: "BackendHost | None" = None) -> None:
        self._plugin_id = plugin_id
        self._bus = bus
        self._host = host
        self._unsubscribes: list[Callable[[], None]] = []

    def publish(self, lane: str, event_type: str, payload: Any, *, key: str | None = None,
                cause: str | None = None, corr: str | None = None, actor: dict[str, str] | None = None,
                src: dict[str, Any] | None = None, conn: Any = None, via_user: bool = False,
                tombstone: bool = False) -> Any:
        return self._bus.publish(self._plugin_id, lane, event_type, payload, key=key, cause=cause,
                                 corr=corr, actor=actor, src=src, conn=conn, via_user=via_user,
                                 tombstone=tombstone)

    def tombstones_since(self, lane: str, after_seq: int) -> dict[str, Any]:
        """Deletions on one of the plugin's own lanes after ``after_seq`` (resume)."""
        decl = self._bus.registry.lane(lane)
        if decl is None or decl.plugin_id != self._plugin_id:
            raise PluginGateError(self._plugin_id, f'lanes.tombstones_since("{lane}")', "is not a lane this plugin declares",
                                  "Read tombstones only for lanes declared in this plugin's lanes")
        return self._bus.tombstones_since(lane, after_seq)

    def committed(self, lane: str | None = None) -> None:
        self._bus.committed(lane)

    def set_now(self, lane: str, event_type: str, key: str, value: Any, *, actor: dict[str, str] | None = None,
                cause: str | None = None, corr: str | None = None) -> Any:
        return self._bus.set_now(self._plugin_id, lane, event_type, key, value, actor=actor, cause=cause, corr=corr)

    def bind_store(self, lane: str, path: Path) -> None:
        """Bind one of the plugin's own event lanes to the SQLite file holding its data."""
        decl = self._bus.registry.lane(lane)
        if decl is None or decl.plugin_id != self._plugin_id:
            raise PluginGateError(self._plugin_id, f'lanes.bind_store("{lane}")', "is not a lane this plugin declares",
                                  "Bind only lanes declared in this plugin's lanes")
        self._bus.bind_store(lane, path)

    def bind_data_store(self, lane: str, slug: str) -> None:
        """Bind one of the plugin's own event lanes to its declared ``BackendHost.data`` store
        without exposing the backing filesystem path to the plugin."""
        if self._host is None:
            raise PluginGateError(
                self._plugin_id,
                f'lanes.bind_data_store("{lane}", "{slug}")',
                "no BackendHost attached",
                "Load the plugin through the manifest loader",
            )
        handle = self._host.data.relational(slug)
        meta = handle._engine.get_store_meta(handle.store_id)
        self.bind_store(lane, meta.db_path)

    def subscribe(self, lane: str, handler: Callable[[Any], None], *, on_gap: Callable[[str], None] | None = None) -> Callable[[], None]:
        unsubscribe, _ack = self._bus.subscribe(self._plugin_id, lane, handler, on_gap=on_gap)
        self._unsubscribes.append(unsubscribe)
        return unsubscribe

    def dispose(self) -> None:
        for unsubscribe in self._unsubscribes:
            try:
                unsubscribe()
            except Exception:
                logger.exception("lane unsubscribe failed for %s", self._plugin_id)
        self._unsubscribes.clear()
