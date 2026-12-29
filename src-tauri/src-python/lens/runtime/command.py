"""The lens command registry — the canonical command surface.

A command service inherits :class:`CommandService`, sets ``name`` (its command
namespace), and decorates command methods with :func:`register_command`.
*Constructing* the service registers its commands into ``_REGISTRY`` under
``<name>.<method>``. Frontends (pytauri, MCP, electron) all dispatch from
``_REGISTRY`` via the ``to_*`` adapters — one surface, many frontends.

The base also hands every command the appspace (``self.appspace`` / ``self.store``)
so commands reach state/runtime/sessions without scattered imports or accessor
wrappers. ``self.store`` is *access*, not a substitute for coordination logic
(navigation staleness, mid-turn changes) — that stays in real methods.
"""

from __future__ import annotations

import asyncio
import inspect
import re
import sys
import threading
from abc import ABC
from functools import wraps
from typing import Any, Callable

from pydantic import BaseModel

from lens.json_safety import to_jsonable

#: wire-name (``<namespace>.<method>``) -> bound, ipc-wrapped command.
_REGISTRY: dict[str, Callable[..., Any]] = {}
_REGISTRY_LOCK = threading.RLock()

#: domain-name -> one-shot lazy constructor (bridge-first boot).
_LAZY_DOMAIN_LOADERS: dict[str, Callable[[], None]] = {}
_LAZY_LOCK = threading.RLock()
#: Single re-entrant lock serializing all lazy domain imports & service init.
#: Prevents concurrent worker threads from racing inside Python's per-module
#: _ModuleLock machinery (which raises _DeadlockError / half-initialized modules).
_LAZY_LOAD_LOCK = threading.RLock()


def normalize_domain_name(domain: str) -> str:
    """Canonical domain key shared by lazy loaders and plugin lane owners (`-` -> `_`)."""
    return domain.rsplit(".", 1)[-1].replace("-", "_")


def register_lazy_domain(domain: str, loader: Callable[[], None]) -> None:
    """Register a one-shot lazy domain loader invoked on first command dispatch."""
    key = normalize_domain_name(domain)
    with _LAZY_LOCK:
        _LAZY_DOMAIN_LOADERS[key] = loader


def clear_lazy_domains() -> None:
    with _LAZY_LOCK:
        _LAZY_DOMAIN_LOADERS.clear()


def ensure_domain_loaded(domain: str) -> bool:
    """Load ``domain`` if a lazy loader is still pending; serialized & idempotent.

    All lazy domain loads run under one re-entrant lock (``_LAZY_LOAD_LOCK``) so
    nested domain loads (e.g. ``plugins`` loading bundled plugin namespaces)
    re-enter safely while concurrent RPC threads never import shared packages
    like ``lens.schemas`` in opposite orders. If ``loader()`` raises, the domain
    remains registered so subsequent callers retry cleanly.
    """
    key = normalize_domain_name(domain)
    with _LAZY_LOCK:
        if key not in _LAZY_DOMAIN_LOADERS:
            return False
    with _LAZY_LOAD_LOCK:
        with _LAZY_LOCK:
            loader = _LAZY_DOMAIN_LOADERS.get(key)
        if loader is None:
            return False
        loader()
        with _LAZY_LOCK:
            _LAZY_DOMAIN_LOADERS.pop(key, None)
        return True


def _needs_lazy_load(name: str) -> bool:
    """True if ``name`` may belong to a domain whose lazy loader has not yet finished.

    Crucially checks ``_LAZY_DOMAIN_LOADERS`` even when ``name`` already appears
    in ``_REGISTRY``: ``CommandService.__new__`` inserts wires before
    ``__init__`` and post-init hooks finish, so callers must still wait on the
    domain's lock until its loader finishes and removes itself from
    ``_LAZY_DOMAIN_LOADERS``.
    """
    with _LAZY_LOCK:
        if not _LAZY_DOMAIN_LOADERS:
            return False
        target_wire = _RENAME_ALIASES.get(name, name)
        if "." in target_wire:
            domain = normalize_domain_name(target_wire.split(".", 1)[0])
            if domain in _LAZY_DOMAIN_LOADERS:
                return True
        pending = set(_LAZY_DOMAIN_LOADERS)
    resolved = _name_index().get(name)
    if resolved is None:
        return True
    if "." in resolved and normalize_domain_name(resolved.split(".", 1)[0]) in pending:
        return True
    return False


def ensure_command_loaded(name: str) -> None:
    """Ensure the domain owning ``name`` (or fallback remaining domains) has finished loading."""
    with _LAZY_LOCK:
        if not _LAZY_DOMAIN_LOADERS:
            return
    target_wire = _RENAME_ALIASES.get(name, name)
    if "." in target_wire:
        domain = target_wire.split(".", 1)[0]
        ensure_domain_loaded(domain)
        if name in _name_index():
            return
    else:
        resolved = _name_index().get(name)
        if resolved is not None and "." in resolved:
            ensure_domain_loaded(resolved.split(".", 1)[0])
            if name in _name_index():
                return
    # Fallback for un-namespaced bare command names or alias-only domains.
    with _LAZY_LOCK:
        remaining = list(_LAZY_DOMAIN_LOADERS.keys())
    for domain in remaining:
        ensure_domain_loaded(domain)
        resolved = _name_index().get(name)
        if resolved is not None:
            if "." in resolved:
                ensure_domain_loaded(resolved.split(".", 1)[0])
            return

# --- wire-naming contract (C4, docs/contracts/wire-naming.md) ---------------
# A wire name exists only as ``<registered-domain>.<method>``. Domains are a
# closed set: the kernel services below, plus domains admitted through
# :func:`register_wire_domain` (plugins via their manifest namespace, tests
# explicitly). An unknown or malformed domain is a hard error at class
# definition — a bare name can never be REGISTERED.

_WIRE_SEGMENT_RE = re.compile(r"^[a-z][a-z0-9_]*$")

KERNEL_DOMAINS: frozenset[str] = frozenset({
    "agents", "analytics", "bus", "context", "display_shape", "health", "logs",
    "profile", "projects", "scaffolds", "sessions", "themes", "usage",
    "workspace", "plugins", "comments", "lanes",
})

#: domains admitted beyond the kernel set (plugin namespaces, test fixtures).
_EXTRA_DOMAINS: set[str] = set()


def register_wire_domain(domain: str, *, owner: str) -> None:
    """Admit ``domain`` to the wire-name space (C4 I4 door).

    Kernel collisions and malformed segments are hard errors — a plugin or
    test may never shadow a kernel service domain.
    """
    if not _WIRE_SEGMENT_RE.match(domain or ""):
        raise ValueError(
            f'wire-naming contract: domain "{domain}" (owner: {owner}) is '
            f"malformed — must match {_WIRE_SEGMENT_RE.pattern}"
        )
    if domain in KERNEL_DOMAINS:
        raise ValueError(
            f'wire-naming contract: domain "{domain}" (owner: {owner}) '
            f"collides with a kernel service domain"
        )
    _EXTRA_DOMAINS.add(domain)


def _registered_domains() -> frozenset[str]:
    return KERNEL_DOMAINS | _EXTRA_DOMAINS


def register_command(fn: Callable) -> Callable:
    """Mark a :class:`CommandService` method as a command. Bare decorator."""
    fn._command = True  # type: ignore[attr-defined]
    return fn


#: Process-local command store used before Egregore boots; merged into
#: ``egregore.appspace.current.store`` on first ``configure_egregore_appspace()``.
_LAZY_STORE: dict[str, Any] = {}


def _sync_lazy_store_to_egregore() -> None:
    if not _LAZY_STORE:
        return
    from egregore import appspace as egregore_appspace

    current = getattr(egregore_appspace, "current", None)
    if current is not None and isinstance(getattr(current, "store", None), dict):
        current.store.update(_LAZY_STORE)
        _LAZY_STORE.clear()


class CommandService(ABC):
    """Base for every command-exposing service.

    Subclass, set ``name``, decorate methods with ``@register_command`` —
    constructing the instance registers them. No ``register_service`` call.
    """

    name: str

    # --- appspace access for every command (no scattered `from egregore import appspace`) ---
    @property
    def appspace(self) -> Any:
        from lens.appspace import configure_egregore_appspace

        return configure_egregore_appspace()

    @property
    def store(self) -> dict[str, Any]:
        import lens.appspace as lens_appspace

        if lens_appspace.is_egregore_configured():
            eg_appspace = sys.modules.get("egregore.appspace") or sys.modules.get("egregore.core.appspace")
            current = getattr(eg_appspace, "current", None) if eg_appspace is not None else None
            if current is not None and isinstance(getattr(current, "store", None), dict):
                return current.store
        lens_appspace.register_on_egregore_configured(_sync_lazy_store_to_egregore)
        return _LAZY_STORE

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        if not getattr(cls, "name", None):
            raise TypeError(f"{cls.__name__} must set a `name` (its command namespace)")
        # C4 I1: the registration door. Unknown/malformed domains never register.
        if not _WIRE_SEGMENT_RE.match(cls.name):
            raise TypeError(
                f'wire-naming contract: {cls.__module__}.{cls.__name__} domain '
                f'"{cls.name}" is malformed — must match {_WIRE_SEGMENT_RE.pattern}'
            )
        if cls.name not in _registered_domains():
            raise TypeError(
                f'wire-naming contract: {cls.__module__}.{cls.__name__} domain '
                f'"{cls.name}" is not a registered wire domain — add it to '
                f"KERNEL_DOMAINS if it is a kernel service, or admit it with "
                f'register_wire_domain("{cls.name}", owner=...) if not'
            )

    def __new__(cls, *args: Any, **kwargs: Any) -> "CommandService":
        self = super().__new__(cls)
        entries = [
            (f"{cls.name}.{attr}", _ipc_wrap(f"{cls.name}.{attr}", getattr(self, attr)))
            for attr, _member in inspect.getmembers(cls, lambda o: getattr(o, "_command", False))
        ]
        with _REGISTRY_LOCK:
            for wire, wrapped in entries:
                # setdefault: the app singleton registers first; for_root/test instances don't clobber.
                _REGISTRY.setdefault(wire, wrapped)
        return self


def to_pytauri(commands: Any) -> Any:
    """Bind every registered command into a pytauri ``Commands`` registry."""
    for fn in _REGISTRY.values():
        commands.command()(fn)
    for alias, wire in _name_index().items():
        if alias == wire:
            continue
        fn = _REGISTRY.get(wire)
        if fn is not None:
            commands.command()(_alias_wrap(alias, fn))
    return commands


# --- frontend-name resolution + python-side dispatch ------------------------
# Shared by every PYTHON-side transport (electron bridge, mcp, tests). The Tauri
# build dispatches through pytauri's Rust handler instead, but the NAME problem is
# shared: the frontend still sends bare/old command names (``new_session``,
# ``list_scaffolds``) while wires are namespaced (``sessions.new_session``,
# ``scaffolds.list``). Settle that contract here, once, not per-transport.

#: Transitional rename map (migration renames only); other commands map by their
#: unique method name. Goal end-state: the frontend sends wire names and this empties.
_RENAME_ALIASES: dict[str, str] = {
    # scaffolds / profiles / display-shape
    "list_scaffolds": "scaffolds.list",
    "list_providers": "scaffolds.providers",
    "list_profiles": "profile.list",
    "get_profile": "profile.get",
    "rename_profile": "profile.rename",
    "index_display_shape": "display_shape.index",
    "get_display_window": "display_shape.window",
    "record_layout_measurements": "display_shape.measure",
    "hydrate_pact_viewport": "display_shape.hydrate",
    # themes (appearance load)
    "list_themes": "themes.discover",
    "read_theme_css": "themes.read_css",
    "read_snippet_css": "themes.read_snippet",
    # context explorer / rewind snapshots — list_rewind_snapshots runs on the
    # startup navigation path; unresolved it threw and emptied the left rail.
    "get_context": "context.live",
    "get_context_explorer_snapshot": "context.snapshot",
    "list_rewind_snapshots": "context.rewinds",
}

_NAME_INDEX: dict[str, str] = {}
_NAME_INDEX_SIZE = -1
_NAME_INDEX_KEYS: frozenset[str] = frozenset()


def _name_index() -> dict[str, str]:
    """frontend command name -> wire. Rebuilt whenever the set of registered wires changes."""
    global _NAME_INDEX, _NAME_INDEX_SIZE, _NAME_INDEX_KEYS
    with _REGISTRY_LOCK:
        if _NAME_INDEX_SIZE == len(_REGISTRY) and _NAME_INDEX_KEYS == _REGISTRY.keys():
            return _NAME_INDEX
        wires = list(_REGISTRY)
        wire_set = frozenset(wires)
        index: dict[str, str] = {}
        by_method: dict[str, list[str]] = {}
        for wire in wires:
            index[wire] = wire  # namespaced names dispatch directly
            by_method.setdefault(wire.split(".", 1)[1], []).append(wire)
        for method, method_wires in by_method.items():
            if len(method_wires) == 1:
                index.setdefault(method, method_wires[0])  # unique bare method name
        for old, new in _RENAME_ALIASES.items():
            if new in wire_set:
                index[old] = new
        _NAME_INDEX, _NAME_INDEX_SIZE, _NAME_INDEX_KEYS = index, len(wires), wire_set
        return _NAME_INDEX


def resolve_wire(name: str) -> str:
    """Resolve a frontend command name (bare/old/namespaced) to a registry wire."""
    with _REGISTRY_LOCK:
        wire = _name_index().get(name)
        if wire is None or wire not in _REGISTRY:
            raise KeyError(f"unknown command {name!r}")
        return wire


def _kwargs_for(fn: Callable, args: dict[str, Any], app_handle: Any) -> dict[str, Any]:
    """Build the IPC-wrapped callable's kwargs from raw invoke args: the normalized
    ``body`` param becomes its request schema, ``app_handle`` is passed through."""
    kwargs: dict[str, Any] = {}
    signature = getattr(fn, "__signature__", None) or inspect.signature(fn)
    for pname, param in signature.parameters.items():
        if pname == "app_handle":
            kwargs["app_handle"] = app_handle
        elif pname == "body":
            annotation = param.annotation
            kwargs["body"] = (
                annotation(**args)
                if isinstance(annotation, type) and issubclass(annotation, BaseModel)
                else args
            )
    return kwargs


async def dispatch(name: str, args: dict[str, Any], app_handle: Any) -> Any:
    """Run a command by frontend name with raw args. The canonical python-side entry."""
    if _needs_lazy_load(name):
        await asyncio.to_thread(ensure_command_loaded, name)
    with _REGISTRY_LOCK:
        fn = _REGISTRY[resolve_wire(name)]
    result = fn(**_kwargs_for(fn, args, app_handle))
    if inspect.isawaitable(result):
        result = await result
    return result


# --- ipc wrapping (ported from the old command-wrapper registration) ---


def _ipc_wrap(wire: str, impl: Callable) -> Callable:
    """Wrap a bound command method into the pytauri-facing IPC callable."""
    signature, body_param = _ipc_signature_for_impl(impl, wire)

    @wraps(impl)
    async def _wrapper(
        *args: Any,
        __impl: Callable = impl,
        __body: str | None = body_param,
        **kwargs: Any,
    ) -> Any:
        if __body and __body != "body" and "body" in kwargs:
            kwargs[__body] = kwargs.pop("body")
        if kwargs.get("app_handle") is not None:
            from lens.log_bridge import install_frontend_log_handler

            install_frontend_log_handler(kwargs["app_handle"])
        result = __impl(*args, **kwargs)
        if inspect.isawaitable(result):
            result = await result
        if isinstance(result, BaseModel):
            return result
        return to_jsonable(result)

    _wrapper.__name__ = wire
    _wrapper.__qualname__ = wire
    _wrapper.__signature__ = signature  # type: ignore[attr-defined]
    _wrapper.__annotations__ = {
        p.name: p.annotation
        for p in signature.parameters.values()
        if p.annotation is not inspect.Parameter.empty
    }
    return _wrapper


def _alias_wrap(alias: str, fn: Callable) -> Callable:
    """PyTauri-facing compatibility alias with the target command's IPC shape."""

    @wraps(fn)
    async def _wrapper(*args: Any, __fn: Callable = fn, **kwargs: Any) -> Any:
        result = __fn(*args, **kwargs)
        if inspect.isawaitable(result):
            result = await result
        return result

    _wrapper.__name__ = alias
    _wrapper.__qualname__ = alias
    _wrapper.__signature__ = getattr(fn, "__signature__", inspect.signature(fn))  # type: ignore[attr-defined]
    _wrapper.__annotations__ = dict(getattr(fn, "__annotations__", {}))
    return _wrapper


def _ipc_signature_for_impl(impl: Callable, wire: str) -> tuple[inspect.Signature, str | None]:
    """PyTauri-facing signature: resolve string annotations, normalize the body param."""
    signature = inspect.signature(impl)  # bound method -> `self` already excluded
    globals_ns = (
        getattr(impl, "__globals__", None)
        or getattr(getattr(impl, "__func__", None), "__globals__", {})
        or {}
    )
    parameters: list[inspect.Parameter] = []
    body_param: str | None = None
    allowed = {"body", "app_handle", "webview_window", "headers"}

    for parameter in signature.parameters.values():
        annotation = _resolve_annotation(parameter.annotation, globals_ns)
        name = parameter.name
        if name not in allowed:
            if body_param is not None:
                raise RuntimeError(f"{wire} has multiple IPC body parameters")
            body_param = name
            name = "body"
        elif name == "body":
            body_param = name
        parameters.append(parameter.replace(name=name, annotation=annotation))

    return_annotation = _resolve_annotation(signature.return_annotation, globals_ns)
    return signature.replace(parameters=parameters, return_annotation=return_annotation), body_param


def _resolve_annotation(annotation: Any, globals_ns: dict[str, Any]) -> Any:
    if not isinstance(annotation, str):
        return annotation
    normalized = annotation.strip()
    if (
        len(normalized) >= 2
        and normalized[0] == normalized[-1]
        and normalized[0] in {"'", '"'}
    ):
        normalized = normalized[1:-1]
    if normalized == "AppHandle":
        if "AppHandle" in globals_ns:
            return globals_ns["AppHandle"]
        try:
            from pytauri import AppHandle

            return AppHandle
        except (ImportError, RuntimeError):
            return annotation
    return globals_ns.get(normalized, annotation)
