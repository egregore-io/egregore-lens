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
from abc import ABC
from functools import wraps
from typing import Any, Callable

from pydantic import BaseModel

from lens.json_safety import to_jsonable

#: wire-name (``<namespace>.<method>``) -> bound, ipc-wrapped command.
_REGISTRY: dict[str, Callable[..., Any]] = {}


def register_command(fn: Callable) -> Callable:
    """Mark a :class:`CommandService` method as a command. Bare decorator."""
    fn._command = True  # type: ignore[attr-defined]
    return fn


class CommandService(ABC):
    """Base for every command-exposing service.

    Subclass, set ``name``, decorate methods with ``@register_command`` —
    constructing the instance registers them. No ``register_service`` call.
    """

    name: str

    # --- appspace access for every command (no scattered `from egregore import appspace`) ---
    @property
    def appspace(self) -> Any:
        from egregore import appspace  # lazy: the runtime imports cold; egregore boots on use

        return appspace.current

    @property
    def store(self) -> dict[str, Any]:
        return self.appspace.store

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        if not getattr(cls, "name", None):
            raise TypeError(f"{cls.__name__} must set a `name` (its command namespace)")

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
    return commands


# --- ipc wrapping (ported from the old commands/__init__.py::register_command_wrappers) ---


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
    return globals_ns.get(annotation, annotation)
