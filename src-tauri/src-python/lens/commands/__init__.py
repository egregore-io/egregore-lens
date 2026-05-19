"""Lens command shard helpers."""

from __future__ import annotations

import inspect
from functools import wraps
from typing import Any, Callable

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

        @wraps(impl)
        async def _wrapper(*args: Any, __impl: Any = impl, **kwargs: Any) -> Any:
            result = __impl(*args, **kwargs)
            if inspect.isawaitable(result):
                result = await result
            return to_jsonable(result)

        _wrapper.__name__ = name
        _wrapper.__qualname__ = name
        _wrapper.__signature__ = inspect.signature(impl)  # type: ignore[attr-defined]
        _wrapper.__annotations__ = getattr(impl, "__annotations__", {}).copy()
        commands.command()(_wrapper)
