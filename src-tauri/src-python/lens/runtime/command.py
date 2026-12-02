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

import inspect
import re
import sys
from abc import ABC
from functools import wraps
from typing import Any, Callable

from pydantic import BaseModel

from lens.json_safety import to_jsonable

#: wire-name (``<namespace>.<method>``) -> bound, ipc-wrapped command.
_REGISTRY: dict[str, Callable[..., Any]] = {}

# --- wire-naming contract (C4, docs/contracts/wire-naming.md) ---------------
# A wire name exists only as ``<registered-domain>.<method>``. Domains are a
# closed set: the kernel services below, plus domains admitted through
# :func:`register_wire_domain` (plugins via their manifest namespace, tests
# explicitly). An unknown or malformed domain is a hard error at class
# definition — a bare name can never be REGISTERED.

_WIRE_SEGMENT_RE = re.compile(r"^[a-z][a-z0-9_]*$")

KERNEL_DOMAINS: frozenset[str] = frozenset({
    "agents", "bus", "context", "display_shape", "health", "logs",
    "profile", "projects", "scaffolds", "sessions", "themes", "usage",
    "workspace", "plugins", "comments",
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
        for key, value in list(_LAZY_STORE.items()):
            current.store.setdefault(key, value)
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

        if lens_appspace.is_egregore_configured() or "egregore.core.appspace" in sys.modules:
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
        for attr, _member in inspect.getmembers(cls, lambda o: getattr(o, "_command", False)):
            wire = f"{cls.name}.{attr}"
            # setdefault: the app singleton registers first; for_root/test instances don't clobber.
            _REGISTRY.setdefault(wire, _ipc_wrap(wire, getattr(self, attr)))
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


def _name_index() -> dict[str, str]:
    """frontend command name -> wire. Rebuilt only when the registry grows."""
    global _NAME_INDEX, _NAME_INDEX_SIZE
    if _NAME_INDEX_SIZE == len(_REGISTRY):
        return _NAME_INDEX
    index: dict[str, str] = {}
    by_method: dict[str, list[str]] = {}
    for wire in _REGISTRY:
        index[wire] = wire  # namespaced names dispatch directly
        by_method.setdefault(wire.split(".", 1)[1], []).append(wire)
    for method, wires in by_method.items():
        if len(wires) == 1:
            index.setdefault(method, wires[0])  # unique bare method name
    for old, new in _RENAME_ALIASES.items():
        if new in _REGISTRY:
            index[old] = new
    _NAME_INDEX, _NAME_INDEX_SIZE = index, len(_REGISTRY)
    return index


def resolve_wire(name: str) -> str:
    """Resolve a frontend command name (bare/old/namespaced) to a registry wire."""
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
        if "app_handle" in kwargs:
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
