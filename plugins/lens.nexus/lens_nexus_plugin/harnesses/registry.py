"""Resolve Lens-owned model adapters without leaking harness policy to core."""

from __future__ import annotations

from lens_nexus_plugin.harnesses import claude, codex, hermes, opencode
from lens_nexus_plugin.harnesses.base import (
    SessionModelAdapter,
    UnsupportedSessionModelAdapter,
)


_ADAPTERS: dict[str, SessionModelAdapter] = {
    "claude": claude.MODEL_ADAPTER,
    "codex": codex.MODEL_ADAPTER,
    "hermes": hermes.MODEL_ADAPTER,
    "opencode": opencode.MODEL_ADAPTER,
}
_UNSUPPORTED = UnsupportedSessionModelAdapter()


def adapter_for_harness(kind: str | None) -> SessionModelAdapter:
    return _ADAPTERS.get(kind or "", _UNSUPPORTED)
