"""Scaffolds domain — egregore context-scaffolds (standalone, no agent).

The registry / factories / introspection / `_instantiate_scaffolds` live in
``registry.py`` (the scaffold *engine* that sessions use to mount scaffolds onto an
agent). This service exposes the standalone listing commands; the state/invoke
commands (their impls live in `session_ops`, Phase 6) and the scaffold schema/config
commands (in `scaffold_profiles`, Phase 4) join in their phases.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from lens.domains.scaffolds import registry
from lens.runtime.command import CommandService, register_command
from lens.schemas import ProviderListResult, ScaffoldListResult

if TYPE_CHECKING:
    from pytauri import AppHandle


class ScaffoldsService(CommandService):
    name = "scaffolds"

    @register_command
    async def list(self, app_handle: "AppHandle") -> ScaffoldListResult:  # noqa: A003 — wire: scaffolds.list
        return await registry.list_scaffolds(app_handle)

    @register_command
    async def providers(self, app_handle: "AppHandle") -> ProviderListResult:  # wire: scaffolds.providers
        return await registry.list_providers(app_handle)
