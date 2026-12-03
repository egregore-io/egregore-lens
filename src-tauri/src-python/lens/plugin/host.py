"""BackendHost — what a plugin backend's ``register(host)`` receives.

Contract §3.2 (FROZEN). The host is the plugin's ONLY door to the kernel:
- ``command(fn)``: wire name is DERIVED (``<ns>.<fn.__name__>``) — a foreign
  namespace is inexpressible, not merely validated.
- ``storage`` / ``storage_dir``: private, scoped to the plugin id.
- ``subscribe`` / ``emit``: capability-gated event streams.
- ``sidecar(id)``: handles for the plugin's OWN sidecars.
- ``kernel``: capability-gated read access to kernel services.

Command fns keep the existing CommandService anatomy (pydantic ``body``,
``app_handle``, pydantic result) — plugin commands are indistinguishable from
domain commands on the wire.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.plugin.gate import PluginGateError
from lens.runtime.command import _REGISTRY, _ipc_wrap

if TYPE_CHECKING:
    from lens.plugin.interop import InteropBroker
    from lens.plugin.manifest import PluginManifest
    from lens.plugin.sidecar import SidecarHandle, SidecarSupervisor

logger = logging.getLogger(__name__)

#: capability → event streams it grants (contract §5)
_STREAM_CAPABILITY = {
    "session": "events:session",
    "turn": "events:turn",
    "nav": "events:nav",
    "fleet": "events:fleet",
}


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


class _Storage:
    """Plugin-scoped KV, JSON-file backed (wave-1; swap for a store later
    without contract change — get/set/delete is the frozen surface)."""

    def __init__(self, path: Path):
        self._path = path

    def _read(self) -> dict[str, Any]:
        if not self._path.is_file():
            return {}
        try:
            return json.loads(self._path.read_text())
        except (OSError, json.JSONDecodeError):
            logger.error("plugin storage unreadable at %s", self._path)
            return {}

    def get(self, key: str, default: Any = None) -> Any:
        return self._read().get(key, default)

    def set(self, key: str, value: Any) -> None:
        data = self._read()
        data[key] = value
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(json.dumps(data, indent=1))

    def delete(self, key: str) -> None:
        data = self._read()
        if key in data:
            del data[key]
            self._path.write_text(json.dumps(data, indent=1))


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


class BackendHost:
    def __init__(
        self,
        manifest: "PluginManifest",
        supervisor: "SidecarSupervisor | None" = None,
        interop: "InteropBroker | None" = None,
    ):
        self.manifest = manifest
        self.plugin_id = manifest.id
        assert_plugin_namespace(manifest.namespace, manifest.id)
        self.namespace = manifest.namespace
        self.capabilities: frozenset[str] = frozenset(manifest.capabilities)
        self._supervisor = supervisor
        self._interop = interop
        self._subscriptions: list[tuple[str, Callable]] = []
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
        if wire in _REGISTRY:
            raise PluginGateError(
                self.plugin_id, f"command {fn.__name__}",
                f'wire "{wire}" is already registered',
                "Rename the function — one handler per wire",
            )
        _REGISTRY[wire] = _ipc_wrap(wire, fn)

    # -- MCP agent tools (T-781) -------------------------------------------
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

    # -- folder spaces (contract C23) ---------------------------------------
    def space(self, slug: str) -> Path:
        """A kernel-provisioned data folder (C23 I2). Gated twice: the slug
        must be declared in the manifest's ``dataSpaces`` (I1) and spaces are
        storage, so the ``storage`` capability must be declared too. The
        kernel owns WHERE; the contents are the plugin's own (I3) — UNLESS
        the declaration names a content type, which grants the kernel the
        REVERSE read (Owner 2026-07-11: declared `pact-sessions` spaces are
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

    # -- events ------------------------------------------------------------
    def subscribe(self, stream: str, handler: Callable) -> Callable[[], None]:
        capability = _STREAM_CAPABILITY.get(stream)
        if capability is None:
            raise PluginGateError(
                self.plugin_id, f'subscribe("{stream}")',
                "unknown event stream",
                f"Use one of: {', '.join(sorted(_STREAM_CAPABILITY))}",
            )
        self.require_capability(capability)
        entry = (stream, handler)
        self._subscriptions.append(entry)
        _stream_subscribers.setdefault(stream, []).append(handler)

        def _unsubscribe() -> None:
            if entry in self._subscriptions:
                self._subscriptions.remove(entry)
            handlers = _stream_subscribers.get(stream, [])
            if handler in handlers:
                handlers.remove(handler)

        return _unsubscribe

    def emit(self, stream: str, payload: Any) -> None:
        """Emit onto the plugin's OWN prefix (``<ns>.<stream>``). Gated like
        ``subscribe`` — emitting a stream kind requires its events capability
        (beatrice's audit: fleet = read + emit-own, BOTH gated)."""
        capability = _STREAM_CAPABILITY.get(stream)
        if capability is None:
            raise PluginGateError(
                self.plugin_id, f'emit("{stream}")',
                "unknown event stream",
                f"Use one of: {', '.join(sorted(_STREAM_CAPABILITY))}",
            )
        self.require_capability(capability)
        wire_stream = f"{self.namespace}.{stream}"
        for handler in _stream_subscribers.get(wire_stream, []):
            try:
                handler(payload)
            except Exception:  # subscriber bugs never take the emitter down
                logger.exception(
                    "subscriber failed on %s (emitted by %s)",
                    wire_stream, self.plugin_id,
                )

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
    def dispose(self) -> None:
        if getattr(self, "_inventory_registered", False):
            from lens.plugin import agent_inventory

            agent_inventory.unregister_provider(self.plugin_id)
            self._inventory_registered = False
        for stream, handler in list(self._subscriptions):
            handlers = _stream_subscribers.get(stream, [])
            if handler in handlers:
                handlers.remove(handler)
        self._subscriptions.clear()


#: kernel-side stream fan-out: kernel emitters call publish(); plugin
#: subscriptions land here. Streams: session/turn/nav/fleet + <ns>.<stream>.
_stream_subscribers: dict[str, list[Callable]] = {}


def publish(stream: str, payload: Any) -> None:
    """Kernel-side entry: fan a kernel event out to plugin subscribers."""
    for handler in list(_stream_subscribers.get(stream, [])):
        try:
            handler(payload)
        except Exception:
            logger.exception("plugin subscriber failed on %s", stream)
