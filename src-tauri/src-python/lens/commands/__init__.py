"""Lens command shard helpers."""

from __future__ import annotations

import inspect
from functools import wraps
from typing import Any, Callable

from pydantic import BaseModel

from ..json_safety import to_jsonable


def register_all_commands(*registrars: Callable[[], None]) -> None:
    """Run command registration closures in order.

    The bridge still injects dependencies from `lens.__init__`; this helper is
    the landing zone for moving that dependency wiring out of the entrypoint.
    """
    for register in registrars:
        register()


def register_command_wrappers(
    commands: Any,
    impls: dict[str, Any],
    names: list[str],
) -> None:
    """Register IPC command names that delegate to implementation callables."""
    for name in names:
        if name not in impls or not callable(impls[name]):
            raise RuntimeError(f"missing command implementation: {name}")

        impl = impls[name]
        signature, body_param = _ipc_signature_for_impl(impl)

        @wraps(impl)
        async def _wrapper(
            *args: Any,
            __impl: Any = impl,
            __body_param: str | None = body_param,
            **kwargs: Any,
        ) -> Any:
            if __body_param and __body_param != "body" and "body" in kwargs:
                kwargs[__body_param] = kwargs.pop("body")
            result = __impl(*args, **kwargs)
            if inspect.isawaitable(result):
                result = await result
            if isinstance(result, BaseModel):
                return result
            return to_jsonable(result)

        _wrapper.__name__ = name
        _wrapper.__qualname__ = name
        _wrapper.__signature__ = signature  # type: ignore[attr-defined]
        _wrapper.__annotations__ = {
            param.name: param.annotation
            for param in signature.parameters.values()
            if param.annotation is not inspect.Parameter.empty
        }
        commands.command()(_wrapper)


def _ipc_signature_for_impl(impl: Any) -> tuple[inspect.Signature, str | None]:
    """Return the PyTauri-facing signature for a command implementation.

    Bridge shards are executed under ``from __future__ import annotations``.
    Their ``AppHandle`` annotation therefore arrives as the string
    ``"AppHandle"``, but PyTauri compares that annotation by object identity.
    Resolve those strings before registration, and normalize the single IPC
    payload parameter to the name PyTauri expects: ``body``.
    """

    signature = inspect.signature(impl)
    globals_ns = getattr(impl, "__globals__", {}) or {}
    parameters: list[inspect.Parameter] = []
    body_param: str | None = None
    allowed = {"body", "app_handle", "webview_window", "headers"}

    for parameter in signature.parameters.values():
        annotation = _resolve_signature_annotation(parameter.annotation, globals_ns)
        name = parameter.name
        if name not in allowed:
            if body_param is not None:
                raise RuntimeError(
                    f"{getattr(impl, '__name__', '<command>')} has multiple IPC body parameters"
                )
            body_param = name
            name = "body"
        elif name == "body":
            body_param = name
        parameters.append(parameter.replace(name=name, annotation=annotation))

    return_annotation = _resolve_signature_annotation(signature.return_annotation, globals_ns)
    return signature.replace(
        parameters=parameters,
        return_annotation=return_annotation,
    ), body_param


def _resolve_signature_annotation(annotation: Any, globals_ns: dict[str, Any]) -> Any:
    if not isinstance(annotation, str):
        return annotation
    return globals_ns.get(annotation, annotation)
